import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, vi } from 'vitest';
import type { ProviderConfig } from '@itphx/synth-shared';

// Схема создаётся + применяются миграции на каждый `make()` под параллельной
// нагрузкой — первый тест может не уложиться в дефолтные 5 c.
vi.setConfig({ testTimeout: 30000 });

import {
  createTmpDir,
  describeAnalyticsRollupRepository,
  describeAuthorityDecisionJournal,
  describeAuthorityPolicyRepository,
  describeBackgroundRunRepository,
  describeBlobStore,
  describeBlobRefRepository,
  describeContextFileRepository,
  describeDefaultsRepository,
  describeDedupRepository,
  describeDictionaryRepository,
  describeDocumentRepository,
  describeEventApiKeyRepository,
  describeEventBindingRepository,
  describeEventJournalRepository,
  describeEventRouteRepository,
  describeIdentityClaimRepository,
  describeJobRepository,
  describeMaintenanceAuditRepository,
  describeMemoryFactRepository,
  describeMemoryIndexRepository,
  describePluginAuditRepository,
  describePluginLockRepository,
  describeQuestionRepository,
  describeSecurityAuditRepository,
  describeEgressRequestLogRepository,
  describeExternalCredentialRepository,
  describeVaultSecretRepository,
  describeCredentialAuditRepository,
  describeMcpRegistryRepository,
  describePackRepository,
  describePipelineRepository,
  describePendingApprovalRepository,
  describePipelineRunRepository,
  describeProfileRepository,
  describeProjectPipelineRepository,
  describeProjectRepository,
  describeProtectedPathsRepository,
  describeScheduleRepository,
  describeSecretPatternRepository,
  describeServiceKeyRepository,
  describeSessionRepository,
  describeSessionSearchContract,
  describeSettingsRepository,
  describeSkillBundleRepository,
  describeSkillRepository,
  describeSSHKeyRepository,
  describeSshKeyVaultRepository,
  type SshKeyVaultRepository,
  describeTimerFiringRepository,
  describeTimerRepository,
  describeWebhookDeliveryRepository,
  describeWebhookRepository,
  describeWorktreeRepository,
} from './index.js';
import type { StorageContext } from '../storage-context.js';

/**
 * Контрактный прогон доменных портов на PostgreSQL-драйвере
 * (ADR-097, волна 3b-lifecycle) — рядом с `file.test.ts`/`memory.test.ts`.
 *
 * Гейт по env `SYNTH_TEST_POSTGRES_DSN`: без него весь файл `describe.skip`
 * (герметичный запуск без БД). С DSN каждый `make()` создаёт **уникальную схему**
 * (`synth_test_<random>`) и уникальный временный `dataDir` (для FS/package-bound
 * портов), прогоняет миграции и собирает `StorageContext` драйвера
 * (`createPostgresStorage`). Контрактный suite `dispose` не вызывает, поэтому
 * освобождение ресурсов делает `afterEach`: `ctx.close()` (пул соединений) +
 * `DROP SCHEMA … CASCADE` + удаление tmp-каталога.
 *
 * Драйвер тянется **динамическим** `import()` по строке-константе (как
 * `storage-context.ts` в core): `@itphx/synth-storage-postgres` — опциональная
 * зависимость, статический импорт сломал бы typecheck core без собранного драйвера.
 *
 * Все доменные порты реализованы: контрактные блоки проходят
 * против живой БД; FS/package-bound порты (`skills`/`contextFiles`/`blobs`) —
 * файловые реализации внутри драйвера.
 */

const DSN = process.env.SYNTH_TEST_POSTGRES_DSN;
const describePg = DSN ? describe : describe.skip;

/** Аннотация `string` намеренная — `import()` не резолвится на этапе типов (опциональный пакет). */
const POSTGRES_DRIVER_PACKAGE: string = '@itphx/synth-storage-postgres';

/**
 * Прогрев драйвера на уровне модуля (только при живом DSN — без него весь
 * файл пропускается): `loadDriver()` ниже вызывается из тестов, и без
 * прогрева загрузка модуля ложится на бюджет первого теста контракта
 * (под нагрузкой — десятки секунд вместо миллисекунд). Top-level await не
 * подчиняется `testTimeout`/`hookTimeout`. `.catch()` обязателен: драйвер
 * опционален, его отсутствие не должно ронять файл (код под тестом
 * классифицирует это как ошибку зависимости — fail-closed).
 */
if (DSN) {
  await import(POSTGRES_DRIVER_PACKAGE).catch(() => undefined);
}

/** Минимальный локальный контракт драйвера (типы пакета не резолвятся статически). */
interface PostgresDriverModule {
  createPostgresStorage(config: Record<string, unknown>): Promise<StorageContext>;
  /** Отдельное соединение — для `DROP SCHEMA … CASCADE` при очистке. */
  createPostgresConnection(config: Record<string, unknown>): { dropSchema(schema?: string): Promise<void> };
}

let driverPromise: Promise<PostgresDriverModule> | null = null;

async function loadDriver(): Promise<PostgresDriverModule> {
  if (!driverPromise) {
    driverPromise = import(POSTGRES_DRIVER_PACKAGE) as unknown as Promise<PostgresDriverModule>;
  }
  return driverPromise;
}

/** Уникальная схема прогона (каждый `make()` — независимое состояние). */
function uniqueSchema(): string {
  return `synth_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/**
 * Мастер-ключ порта секретов в этом прогоне (base64 32 байта, PROP-145):
 * фиксирован, чтобы контракт мог проверить ротацию (старый → новый ключ).
 */
const VAULT_SECRET_KEY = Buffer.alloc(32, 5).toString('base64');

// Контрактный suite не вызывает `dispose` — освобождаем ресурсы в `afterEach`.
let activeDisposers: Array<() => Promise<void>> = [];

/** Опции контекста: известный мастер-ключ нужен портам, где контракт проверяет ротацию. */
interface MakeContextOptions {
  /** ADR-076: мастер-ключ секретов at-rest (иначе генерируется в `{dataDir}`). */
  secretKey?: string;
}

async function makeContext(
  opts: MakeContextOptions = {},
): Promise<{ ctx: StorageContext; dispose: () => Promise<void> }> {
  const driver = await loadDriver();
  const schema = uniqueSchema();
  const { dir, dispose: disposeDir } = await createTmpDir('synth-pg-contract-');

  let ctx: StorageContext;
  try {
    ctx = await driver.createPostgresStorage({
      dataDir: dir,
      connectionString: DSN,
      schema,
      ...(opts.secretKey !== undefined ? { secretKey: opts.secretKey } : {}),
    });
  } catch (err) {
    await disposeDir().catch(() => undefined);
    throw err;
  }

  const dispose = async (): Promise<void> => {
    const close = ctx.close;
    if (close) await close().catch(() => undefined);
    await driver
      .createPostgresConnection({ connectionString: DSN, schema })
      .dropSchema(schema)
      .catch(() => undefined);
    await disposeDir().catch(() => undefined);
  };

  activeDisposers.push(dispose);
  return { ctx, dispose };
}

/** `make()` контракта: уникальный контекст драйвера + один из его портов. */
async function makePort<K extends keyof StorageContext>(
  port: K,
  opts: MakeContextOptions = {},
): Promise<{ repo: StorageContext[K]; dispose: () => Promise<void> }> {
  const { ctx, dispose } = await makeContext(opts);
  return { repo: ctx[port], dispose };
}

describePg('контрактные тесты PostgreSQL-драйвера (уникальная схема + миграции)', () => {
  afterEach(async () => {
    const pending = activeDisposers;
    activeDisposers = [];
    await Promise.allSettled(pending.map((d) => d()));
  });

  afterAll(async () => {
    const pending = activeDisposers;
    activeDisposers = [];
    await Promise.allSettled(pending.map((d) => d()));
  });

  describeSessionRepository('PG → SessionRepository', () => makePort('sessions'));
  describeSessionSearchContract('PG → SessionRepository.searchMessages', () => makePort('sessions'));
  describeProjectRepository('PG → ProjectRepository', () => makePort('projects'));
  describeProfileRepository('PG → ProfileRepository', () => makePort('profiles'));
  describeSettingsRepository('PG → SettingsRepository', () => makePort('settings'));

  describeEventBindingRepository('PG → EventBindingRepository', () => makePort('eventBindings'));
  describeEventRouteRepository('PG → EventRouteRepository', () => makePort('eventRoutes'));
  describeEventJournalRepository('PG → EventJournalRepository', () => makePort('eventJournal'));
  describeEventApiKeyRepository('PG → EventApiKeyRepository', () => makePort('eventApiKeys'));
  describeIdentityClaimRepository('PG → IdentityClaimRepository', () => makePort('identityClaims'));
  describeDedupRepository('PG → DedupRepository', () => makePort('dedup'));

  describeScheduleRepository('PG → ScheduleRepository', () => makePort('schedules'));
  describeJobRepository('PG → JobRepository', () => makePort('jobs'));
  describeMaintenanceAuditRepository('PG → MaintenanceAuditRepository', () => makePort('maintenanceAudit'));
  // ADR-090: журнал аудита плагинов (отдельный порт, не security-аудит).
  describePluginAuditRepository('PG → PluginAuditRepository', () => makePort('pluginAudit'));
  // PROP-068 §4.4 / ADR-090: lock-файл плагинов.
  describePluginLockRepository('PG → PluginLockRepository', () => makePort('pluginLock'));
  describeSecurityAuditRepository('PG → SecurityAuditRepository', () => makePort('securityAudit'));
  describeEgressRequestLogRepository('PG → EgressRequestLogRepository', () => makePort('egressRequests'));
  describeAnalyticsRollupRepository('PG → AnalyticsRollupRepository', () => makePort('analyticsRollups'));

  describeServiceKeyRepository('PG → ServiceKeyRepository', () => makePort('serviceKeys'));
  describeSSHKeyRepository('PG → SSHKeyRepository', () => makePort('sshKeys'));
  // PROP-145 (фаза 5a): материал ключа — в `vault_secrets` (миграция 041), в строке
  // `ssh_keys` остаётся `secret_ref` (миграция 044). Мастер-ключ фиксирован: он же
  // шифрует и vault, и legacy-колонки.
  describeSshKeyVaultRepository('PG → SSH-ключи с портом секретов (vault)', async () => {
    const { ctx, dispose } = await makeContext({ secretKey: VAULT_SECRET_KEY });
    return {
      repo: ctx.sshKeys as unknown as SshKeyVaultRepository,
      secrets: ctx.secrets,
      dispose,
    };
  });
  describeWebhookRepository('PG → WebhookRepository', () => makePort('webhooks'));
  describeWebhookDeliveryRepository('PG → WebhookDeliveryRepository', () => makePort('webhookDeliveries'));

  describeMcpRegistryRepository('PG → McpRegistryRepository', () => makePort('mcpRegistry'));
  // ADR-116: instance-скиллы — метаданные в SQL (`instance_skills`, миграция 026),
  // содержимое — в blob-сторе (файловом внутри драйвера): контракт без путей.
  describeSkillRepository('PG → SkillRepository', () => makePort('skills'));
  describeSkillBundleRepository('PG → SkillBundleRepository', () => makePort('skillBundles'));
  describeDictionaryRepository('PG → DictionaryRepository', () => makePort('dictionaries'));

  // ADR-096 (W2.4): конфигурационные словари (провайдеры/модели/агенты) — один порт-провайдер.
  describeDocumentRepository<ProviderConfig>(
    'PG → DocumentRepository (providers)',
    () => makePort('providers'),
    (key) => ({ name: key } as unknown as ProviderConfig),
  );

  describeContextFileRepository('PG → ContextFileRepository', () => makePort('contextFiles'));
  describeSecretPatternRepository('PG → SecretPatternRepository', () => makePort('secretPatterns'));
  describeProtectedPathsRepository('PG → ProtectedPathsRepository', () => makePort('protectedPaths'));

  describeBlobStore('PG → BlobStore (file-backed)', () => makePort('blobs'));
  describeDefaultsRepository('PG → DefaultsRepository', () => makePort('defaults'));

  // ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища — таблица
  // `blob_refs` (миграция 024); SQL-реализация, не файловая.
  describeBlobRefRepository('PG → BlobRefRepository', () => makePort('blobRefs'));

  // ADR-105 (Ф1): внешние доступы к коннекторам (таблица `external_credentials`,
  // миграция 011; шифрование токенов — core-хелперами, мастер-ключ в `{dataDir}`).
  describeExternalCredentialRepository('PG → ExternalCredentialRepository', () =>
    makePort('externalCredentials'),
  );

  // ADR-106 (Ф0/Ф1): порты Authority-слоя — политика полномочий инстанца
  // (таблица `authority_policy`) и append-only журнал решений
  // (`authority_decisions`); миграция 014.
  describeAuthorityPolicyRepository('PG → AuthorityPolicyRepository', async () => {
    const { ctx, dispose } = await makeContext();
    const repo = ctx.authorityPolicy;
    if (!repo) throw new Error('Порт authorityPolicy не подключён драйвером PostgreSQL');
    return { repo, dispose };
  });

  describeAuthorityDecisionJournal('PG → AuthorityDecisionJournal', async () => {
    const { ctx, dispose } = await makeContext();
    const repo = ctx.authorityDecisions;
    if (!repo) throw new Error('Порт authorityDecisions не подключён драйвером PostgreSQL');
    return { repo, dispose };
  });

  // ADR-105 (Ф4): журнал операций со слоем доступов (таблица
  // `credential_audit`, миграция 016).
  describeCredentialAuditRepository('PG → CredentialAuditRepository', () =>
    makePort('credentialAudit'),
  );

  // ADR-051/ADR-100 + ADR-086 §5 + ADR-116: реестр установок пакетов и
  // legacy-пайплайны инстанса — SQL (таблицы `pack_installations` /
  // `pipeline_definitions` / `pipeline_instances`, миграция 025).
  describePipelineRepository('PG → PipelineRepository', () => makePort('pipelines'));
  describePackRepository('PG → PackRepository', () => makePort('packs'));

  // ADR-101 (Pipeline Engine): спецификации пайплайнов, прогоны и журнал.
  describeProjectPipelineRepository('PG → ProjectPipelineRepository', () =>
    makePort('projectPipelines'),
  );
  describePipelineRunRepository('PG → PipelineRunRepository', async () => {
    const { ctx, dispose } = await makeContext();
    return { repo: ctx.pipelineRuns, pipelines: ctx.projectPipelines, dispose };
  });

  // PROP-047 §2.1 (предпосылка A): порты памяти — факты, индексы и чанки
  // (`memory_facts`/`memory_indexes`/`memory_chunks`, миграция 017).
  describeMemoryFactRepository('PG → MemoryFactRepository', () => makePort('memoryFacts'));
  describeMemoryIndexRepository('PG → MemoryIndexRepository', () => makePort('memoryIndexes'));

  // Этап 1 roadmap 0.13 (блок 1.3): вопросы пользователю (таблица `questions`).
  describeQuestionRepository('PG → QuestionRepository', () => makePort('questions'));

  // Этап 1 roadmap 0.13 (блок 1.2): реестр фоновых прогонов (таблица
  // `background_runs`).
  describeBackgroundRunRepository('PG → BackgroundRunRepository', () => makePort('backgroundRuns'));

  // Этап 1 roadmap 0.13 (блок 1.4): инвентарь worktree (ADR-114; generic
  // таблица `documents`, `kind='worktree'` — без новой миграции).
  describeWorktreeRepository('PG → WorktreeRepository', () => makePort('worktrees'));

  // ADR-029: ожидания подтверждения прав (таблица `pending_approvals`,
  // миграция 035) — отдельный стор, не документ сессии.
  describePendingApprovalRepository('PG → PendingApprovalRepository', () =>
    makePort('pendingApprovals'));

  // PROP-145 (шаг 1b): единый слой секретов (vault) — SQL-порт поверх таблицы
  // `vault_secrets` (миграция 041). Мастер-ключ задаётся явно: контракт
  // проверяет ротацию, а ключ, сгенерированный в `{dataDir}/secrets/master.key`,
  // снаружи неизвестен.
  describeVaultSecretRepository('PG → VaultSecretRepository', async () => {
    const { ctx, dispose } = await makeContext({ secretKey: VAULT_SECRET_KEY });
    return {
      repo: ctx.secrets,
      dispose,
      rotateKeys: {
        oldKey: VAULT_SECRET_KEY,
        // Второй ключ — тот же формат (base64 32 байта), но другое значение.
        newKey: Buffer.alloc(32, 7).toString('base64'),
      },
    };
  });

  // PROP-141 (Часть B): реестр таймеров/будильников (таблица `timers`) и
  // append-only история их срабатываний (`timer_firings`) — миграция 037.
  describeTimerRepository('PG → TimerRepository', () => makePort('timers'));
  describeTimerFiringRepository('PG → TimerFiringRepository', () =>
    makePort('timerFirings'));
});
