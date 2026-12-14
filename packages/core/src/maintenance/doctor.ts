// ADR-091, раздел «Проверка»: команда `synth doctor` — health инстанса,
// целостность данных, доступность мастер-ключа/секретов, провайдеры и модели,
// write-доступ к `dataDir` и состояние миграций.
//
// После `restore` проверка обязательна, поэтому doctor работает по явному
// `--data-dir` и **преимущественно read-only**: единственная запись — пробный
// файл `{dataDir}/.doctor-probe` (создать → удалить) для проверки доступа.
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SYNTH_VERSION, hasVaultMaterial, isVaultHashMaterial } from '@itphx/synth-shared';
import type { AgentDefinition, ObfuscationConfig, ProviderConfig, SSHKey, VaultSecret } from '@itphx/synth-shared';
import { resolveObfuscationConfig } from '@itphx/synth-shared';
import { checkInstanceCompatibility, readInstanceMeta } from '../storage/instance-meta.js';
import { isEncrypted, masterKeyFilePath, readMasterKeyFile } from '../security/crypto.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import type { SSHKeyRepository } from '../storage/ports/ssh-key-repository.js';
import type { SecurityAuditRepository } from '../storage/ports/security-audit-repository.js';
import type { StorageBackendKind, StorageHealth, StorageStartupReport } from '../storage/storage-context.js';
// A1 «Старт без БД»: отчёт о последнем ожидании БД в этом процессе — попадает в
// `detail` проверки `db-connection` (сколько попыток было и сколько ждали).
import { getLastStorageStartupReport } from '../storage/storage-context.js';
// PROP-145 (фаза 5a): проверка/лечение `ssh-keys-vault` — тот же шов, что у
// `synth doctor --fix` и стартовой миграции (второй копии правил переноса нет).
import {
  countLegacySshKeys,
  isSshKeySecretRefWriter,
  migrateSshKeysToVault,
} from '../security/ssh-keys-migrate.js';
// PROP-145 (фаза 4b): TTL-чистка авто-секретов обфускации — проверка
// `vault-auto-capture` (та же функция, что у обслуживания: второй копии правила нет).
import {
  pruneAutoCapturedSecrets,
} from '../security/vault-gc.js';
// PROP-145 (закрытие долга фазы 4b): обратный индекс «сессия → ссылки на vault»
// для TTL-чистки авто-секретов (`Session.obfuscationRefs`, только метаданные).
import { collectSessionSecretRefs, type SessionSecretRefSource } from '../security/vault-refs.js';
// PROP-145 (фаза 5b): signing-секреты подписок — проверка `webhooks-vault` и
// лечение `--fix` (тот же шов миграции, что у старта инстанса).
import {
  countLegacyWebhooks,
  isWebhookSecretRefWriter,
  migrateWebhookSecretsToVault,
} from '../security/webhook-secrets-migrate.js';
// PROP-145 (фаза 5c): раскладка `{dataDir}/secrets` «файл ↔ vault» — проверка
// `secrets-inventory`. Классификация — чистая функция (значения не читаются).
import {
  classifySecretsInventory,
  type SecretsInventoryLegacyHint,
} from '../security/secrets-inventory.js';
import { INSTANCE_SECRET_SCOPE_REF } from '../security/instance-secrets.js';
import type { WebhookRepository, WebhookSecretPlacement } from '../storage/ports/webhook-repository.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';
// Этап «модель агента авторитетна»: проверка `agent-model-prefix` — записи
// агентов и имена провайдеров читаются через порты документов (ADR-096).
import type { DocumentRepository } from '../storage/ports/document-repository.js';
// ADR-155 п. 9: непарные tool-пары в истории сессий (история как протокол).
import { inspectToolPairs, type SessionHistorySource } from './tool-pairs.js';
// ADR-155 п. 9: лечение разрывов — `synth doctor --fix` (понижение роли и
// tombstone в хвост, без перестановок; порядок и `ord` не меняются).
import { countDemoted, repairToolPairs } from './tool-pairs-repair.js';
import type { SessionManager } from '../sessions/manager.js';
// ADR-160 Ф7 (S13 п4): скан существующих фактов памяти на секреты.
import { detectSecrets } from '../engine/gateway/secret-detector.js';
import type { MemoryFactRepository } from '../storage/ports/memory-fact-repository.js';
// PROP-145 (шаг 3a): единый эвристический шов «в `config.env` лежит секрет» —
// тот же, что у миграции `POST /api/v2/mcp/registry/migrate-env`.
import { findPlaintextMcpEnvKeys } from './mcp-plaintext-env.js';

/**
 * Статус отдельной проверки (ADR-091). `skipped` — проверка неприменима к
 * выбранному backend'у хранения (напр. файловые проверки при `storage.backend=postgres`).
 */
export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skipped';

/** Результат одной проверки инстанса (ADR-091). */
export interface DoctorCheck {
  /** Стабильный id проверки, напр. `data-dir`. */
  id: string;
  /** Человекочитаемое название. */
  title: string;
  status: DoctorStatus;
  /** Подробность (факты: пути, счётчики, фактические права). */
  detail?: string;
  /** Что сделать при `warn`/`fail`. */
  hint?: string;
}

/** Итог `synth doctor` (ADR-091). */
export interface DoctorResult {
  /** `false`, если хотя бы одна проверка завершилась `fail`. */
  ok: boolean;
  checks: DoctorCheck[];
  dataDir: string;
  /** `SYNTH_VERSION` запущенного пакета. */
  version: string;
}

/** Опции прогона проверок (ADR-091). */
export interface DoctorOptions {
  /** Каталог данных инстанса (явный `--data-dir`). */
  dataDir: string;
  /** Результат `resolveSecretKey(synth, env)` (env > config, пусто — файл). */
  secretKey?: string;
  /** Окружение процесса (источник `SYNTH_SECRET_KEY` для отчёта). */
  env?: NodeJS.ProcessEnv;
  /** `synth.security.secretKey`, если задан в config. */
  configSecretKey?: string;
  /**
   * ADR-096: физический backend хранения (`storage.backend`); по умолчанию
   * `file`. При `postgres` файловые проверки помечаются `skipped`, добавляются
   * `db-connection`/`db-schema`.
   */
  storageBackend?: StorageBackendKind;
  /**
   * ADR-097: read-only проба БД (`postgres`) — соединение (latency) и версия
   * схемы. Реализуется драйвером (`StorageContext.health`). Не задана, а
   * backend=`postgres` — проверка `db-connection` падает с понятной причиной.
   */
  dbHealth?: () => Promise<StorageHealth>;
  /**
   * PROP-145 (шаг 1c-1): порт секретов (vault) — чтобы проверить материал
   * записей (формат и расшифровку текущим мастер-ключом). Не задан (нет
   * `StorageContext.secrets` — напр. вызов без слоя хранения) — проверка
   * `vault-secrets` показывается как `skipped`, а не как `fail`.
   */
  secrets?: VaultSecretRepository;
  /**
   * PROP-145 (фаза 4b): порт реестра MCP — источник ссылок на секреты
   * (`auth.kind: 'secret'`, `config.envSecrets`). Нужен проверке
   * `vault-auto-capture`: запись, на которую ссылается коннектор, не удаляется.
   * Не задан — проверка `skipped` (доказать отсутствие ссылок нечем).
   */
  mcpRegistry?: McpRegistryRepository;
  /**
   * PROP-145 (закрытие долга фазы 4b): источник метаданных сессий для проверки
   * `vault-auto-capture` — `SessionManager` (`listSessions`) либо порт
   * `SessionRepository` (`listLight`). Из него собирается обратный индекс
   * «на какой секрет ссылается сессия» (`Session.obfuscationRefs`): такую
   * запись TTL-чистка не удаляет. Не задан — реестр MCP остаётся единственным
   * проверяемым источником ссылок.
   */
  sessions?: SessionSecretRefSource;
  /**
   * PROP-145 (фаза 4b): журнал security-политик — запись `scope:'vault'`,
   * `action:'remove'` об удалённых авто-секретах. Не задан — удаление без записи.
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * PROP-145 (фаза 4b): эффективная секция `security.obfuscation` — TTL
   * авто-секретов. Не задана — дефолт схемы (30 суток).
   */
  obfuscationConfig?: Partial<ObfuscationConfig>;
  /**
   * Только отчёт: ничего не менять (`synth doctor --dry-run`, ADR-091 — doctor
   * преимущественно read-only). Относится к проверке `vault-auto-capture`:
   * без флага проведённая чистка и есть обслуживание, о котором doctor отчитывается.
   */
  dryRun?: boolean;
  /**
   * PROP-145 (фаза 5a): порт SSH-ключей (`StorageContext.sshKeys`) — источник
   * факта «материал ключа ещё в записи, а не в vault». Не задан (нет слоя
   * хранения в этом режиме либо хранилище деградировано) — проверка
   * `ssh-keys-vault` показывается как `skipped`, а не как `fail`.
   */
  sshKeys?: SSHKeyRepository;
  /**
   * PROP-145 (фаза 5b): порт подписок webhooks (`StorageContext.webhooks`) —
   * источник факта «signing-секрет ещё в записи подписки, а не в vault».
   * Не задан (нет слоя хранения в этом режиме либо хранилище деградировано) —
   * проверки `webhooks-vault` и `secrets-inventory` показываются как `skipped`.
   */
  webhooks?: WebhookRepository;
  /**
   * ADR-155 п. 9: источник истории сессий для проверки `tool-pairs` (непарные
   * `tool`-пары — история как протокол). Собирается из порта сессий
   * (`createSessionRepositoryHistorySource`), файлы в обход порта не читаются.
   * Не задан — проверка `skipped` (диагностировать историю нечем).
   */
  sessionHistory?: SessionHistorySource;
  /**
   * Этап «модель агента авторитетна»: порт сторов агентов
   * (`StorageContext.agents`) — записи для проверки `agent-model-prefix`.
   * Не задан — проверка `skipped`.
   */
  agents?: DocumentRepository<AgentDefinition>;
  /**
   * Этап «модель агента авторитетна»: порт сторов провайдеров
   * (`StorageContext.providers`) — **только имена** (префикс модели агента
   * опознаётся как имя провайдера каталога). Не задан — `agent-model-prefix`
   * показывается как `skipped`.
   */
  providers?: DocumentRepository<ProviderConfig>;
  /**
   * ADR-160 Ф7 (S13 п4): порт фактов памяти (`StorageContext.memoryFacts`) —
   * источник для проверки `memory-secrets` (скан фактов на секреты). Не задан —
   * проверка `skipped`.
   */
  memoryFacts?: MemoryFactRepository;
}

/** Опции CLI-команды `synth doctor` (ADR-091). */
export interface DoctorCommandOptions extends DoctorOptions {
  /** Вывод в JSON вместо человекочитаемого. */
  json?: boolean;
  /** Канал вывода (по умолчанию `console.log`). */
  log?: (msg: string) => void;
  /**
   * PROP-145 (фаза 5a/5b): `--fix` — выполнить перенос материала SSH-ключей и
   * signing-секретов подписок webhooks в vault **до** прогона проверок (лечение
   * проверок `ssh-keys-vault` и `webhooks-vault`). Без флага doctor остаётся
   * диагностикой и только предупреждает.
   */
  fix?: boolean;
  /**
   * PROP-145 (фаза 5a/5b): `--fix --purge-legacy` — после сверки с vault удалить
   * legacy-материал (по умолчанию остаётся резервом до проверки человеком).
   */
  purgeLegacy?: boolean;
  /**
   * ADR-155 п. 9: менеджер сессий — запись результата чистки tool-пар
   * (`repairToolPairs`). Не задан (нематериализуемый backend в этом режиме) —
   * шаг чистки пропускается, проверка `tool-pairs` остаётся диагностикой.
   */
  sessionManager?: SessionManager;
}

/** Имя пробного файла проверки доступа на запись. */
const PROBE_FILENAME = '.doctor-probe';
/** Возраст файла-лока, после которого он считается потенциально стухшим. */
const STALE_LOCK_MS = 10 * 60 * 1000;

/** Формат прав в восьмеричном виде (`0644`). */
function _octal(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

/** Файл существует и не пуст. */
async function _fileNonEmpty(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/** Рекурсивный подсчёт `.json`-файлов в каталоге (нет каталога → 0). */
async function _countJsonFiles(dir: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) {
      count += await _countJsonFiles(join(dir, entry.name));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      count += 1;
    }
  }
  return count;
}

/** Разбор плоского каталога JSON-записей: всего файлов и список битых id. */
async function _inspectJsonDir(dir: string): Promise<{ total: number; broken: string[] }> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { total: 0, broken: [] };
  }
  const broken: string[] = [];
  let total = 0;
  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    total += 1;
    try {
      JSON.parse(await readFile(join(dir, name), 'utf-8'));
    } catch {
      broken.push(name.replace(/\.json$/, ''));
    }
  }
  return { total, broken };
}

/** Проверка 1: каталог данных существует, создаётся и доступен на запись. */
async function _checkDataDir(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'data-dir', title: 'Каталог данных' };
  try {
    await mkdir(dataDir, { recursive: true });
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      detail: `${dataDir}: ${err instanceof Error ? err.message : String(err)}`,
      hint: 'проверьте путь и права на каталог данных',
    };
  }

  const probePath = join(dataDir, PROBE_FILENAME);
  try {
    await writeFile(probePath, 'doctor', 'utf-8');
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      detail: `${dataDir}: нет доступа на запись (${err instanceof Error ? err.message : String(err)})`,
      hint: 'выдайте процессу права на запись в каталог данных',
    };
  }
  // Удаление за собой обязательно; ошибку удаления проглатываем (read-only режим).
  await unlink(probePath).catch(() => {});
  return { ...base, status: 'ok', detail: dataDir };
}

/** Проверка 2: совместимость схемы данных (ADR-092). */
async function _checkSchema(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'schema', title: 'Схема данных' };
  const compatibility = await checkInstanceCompatibility(dataDir);
  const detail = `схема ${compatibility.currentVersion} (ожидается ${compatibility.expectedVersion})`;
  if (compatibility.status === 'too-new') {
    return {
      ...base,
      status: 'fail',
      detail,
      hint: 'обновите Synth — данные новее версии пакета',
    };
  }
  if (compatibility.status === 'pending') {
    return {
      ...base,
      status: 'warn',
      detail,
      hint: 'synth migrate',
    };
  }
  return { ...base, status: 'ok', detail };
}

/** Проверка 3: доступность мастер-ключа секретов at-rest (ADR-076). */
async function _checkMasterKey(opts: DoctorOptions): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'master-key', title: 'Мастер-ключ' };
  const keyPath = masterKeyFilePath(opts.dataDir);
  const sshCount = await _countJsonFiles(join(opts.dataDir, 'secrets', 'ssh-keys'));

  const hasEnvKey = !!opts.env?.SYNTH_SECRET_KEY?.trim();
  const hasConfigKey = !!opts.configSecretKey?.trim();
  const hasExplicitKey = !!opts.secretKey?.trim();
  const hasFileKey = await _fileNonEmpty(keyPath);

  // Печатаем только источник, не значение ключа.
  let source: string | null = null;
  if (hasEnvKey) source = 'env SYNTH_SECRET_KEY';
  else if (hasConfigKey) source = 'config security.secretKey';
  else if (hasExplicitKey) source = 'явный ключ';
  else if (hasFileKey) source = `файл ${keyPath}`;

  if (!source) {
    if (sshCount > 0) {
      return {
        ...base,
        status: 'fail',
        detail: `есть ${sshCount} зашифрованных SSH-ключ(ей), но мастер-ключ не найден`,
        hint: 'задайте SYNTH_SECRET_KEY/security.secretKey или восстановите secrets/master.key',
      };
    }
    return { ...base, status: 'ok', detail: 'не требуется (нет зашифрованных секретов)' };
  }

  // Файловый ключ есть — проверим, что материал валиден (base64/hex, 32 Б).
  if (!hasEnvKey && !hasConfigKey && !hasExplicitKey && hasFileKey) {
    try {
      await readMasterKeyFile(opts.dataDir);
    } catch (err) {
      return {
        ...base,
        status: 'fail',
        detail: `${keyPath}: ${err instanceof Error ? err.message : String(err)}`,
        hint: 'восстановите secrets/master.key или задайте SYNTH_SECRET_KEY',
      };
    }
    // PROP-145 (шаг 2c): при сетевом хранилище (`storage.backend=postgres`)
    // файл ключа лежит в каталоге данных, который в контейнере обычно эфемерен:
    // после рестарта pod создаст новый `master.key`, и все записи (vault,
    // SSH-ключи, внешние доступы, вебхуки, БД) станут нерасшифровываемыми.
    // Для файлового backend тот же файл — штатный источник: поведение не
    // меняется (`ok`).
    if (opts.storageBackend === 'postgres') {
      return {
        ...base,
        status: 'warn',
        detail: `источник: ${source}`,
        hint: 'задайте SYNTH_SECRET_KEY/security.secretKey: файл в контейнере эфемерен, при рестарте под создаст новый ключ',
      };
    }
  }

  return { ...base, status: 'ok', detail: `источник: ${source}` };
}

/** Проверка 4: права каталога `secrets` (0700) и файлов ключей (0600). */
async function _checkSecretsPermissions(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'secrets-permissions',
    title: 'Права на секреты',
  };
  const dir = join(dataDir, 'secrets');
  let dirStat;
  try {
    dirStat = await stat(dir);
  } catch {
    return { ...base, status: 'ok', detail: 'нет каталога secrets' };
  }
  if (!dirStat.isDirectory()) {
    return { ...base, status: 'warn', detail: `${dir} — не каталог` };
  }

  const issues: string[] = [];
  const dirMode = dirStat.mode & 0o777;
  if (dirMode !== 0o700) issues.push(`каталог: ${_octal(dirMode)}`);

  for (const name of ['master.key', 'api-key']) {
    try {
      const info = await stat(join(dir, name));
      const mode = info.mode & 0o777;
      if (mode !== 0o600) issues.push(`${name}: ${_octal(mode)}`);
    } catch {
      // Файла нет — проверять нечего.
    }
  }

  if (issues.length > 0) {
    return {
      ...base,
      status: 'warn',
      detail: issues.join(', '),
      hint: 'ожидается каталог 0700 и файлы 0600 (chmod 700 secrets && chmod 600 secrets/*)',
    };
  }
  return { ...base, status: 'ok', detail: 'каталог 0700, файлы 0600' };
}

/** Короткий список для `detail`: первые `max` значений + «и ещё N». */
function _limitList(values: string[], max = 10): string {
  if (values.length <= max) return values.join(', ');
  return `${values.slice(0, max).join(', ')}, и ещё ${values.length - max}`;
}

/** Адрес записи vault для отчёта (`instance/<имя>` / `project/<id>/<имя>`) — без значения. */
function _vaultAddress(secret: VaultSecret): string {
  const scope = secret.scope === 'instance' ? 'instance' : `project/${secret.projectId ?? ''}`;
  return `${scope}/${secret.name}`;
}

/**
 * Итог проверки vault (PROP-145): сама проверка doctor + структурированные
 * факты, которые нужны вкладке «Секреты» (`GET /api/v2/secrets/status`).
 *
 * Один источник истины: и `synth doctor`, и HTTP-статус получают один и тот же
 * результат одной функции — второй копии правила «какой материал дефектный» нет.
 */
export interface VaultSecretsInspection {
  /** Проверка для отчёта `synth doctor` (`id: 'vault-secrets'`). */
  check: DoctorCheck;
  /** Адреса записей с незашифрованным материалом (`instance/<имя>`, `project/<id>/<имя>`). */
  plaintextFindings: string[];
  /** Число записей по скоупам (PROP-145: шарды `instance` и `project`). */
  counts: { instance: number; projects: number };
}

/**
 * PROP-145 (шаг 1c-1): целостность единого слоя секретов (vault) — материал
 * каждой записи зашифрован (`enc:v1:`) либо необратим (`hash:sha256:`), и каждая
 * запись расшифровывается текущим мастер-ключом (ADR-091 — проверка секретов).
 *
 * Значения секретов в отчёт не попадают (только адрес записи и код причины),
 * лечение несовпадения ключа — `synth secrets rotate`. Нет порта (нет
 * `StorageContext.secrets`) — `skipped`, а не `fail`: проверка неприменима, а не
 * «секреты битые».
 *
 * Экспортируется: HTTP-статус вкладки «Секреты» (PROP-145 шаг 2b) переиспользует
 * эту же проверку вместо своей копии логики.
 */
export async function inspectVaultSecrets(
  secrets: VaultSecretRepository | undefined,
): Promise<VaultSecretsInspection> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'vault-secrets', title: 'Секреты (vault)' };
  const emptyCounts = { instance: 0, projects: 0 };
  if (!secrets) {
    return {
      check: { ...base, status: 'skipped', detail: 'порт секретов недоступен в этом режиме' },
      plaintextFindings: [],
      counts: emptyCounts,
    };
  }

  let records: VaultSecret[];
  try {
    records = await secrets.listRawAll();
  } catch (err) {
    // Данные не читаются (нет соединения с БД, повреждён каталог) — это не
    // «битые секреты», а неприменимость проверки (целостность смотрит data-integrity/db-*).
    return {
      check: {
        ...base,
        status: 'skipped',
        detail: `не удалось прочитать: ${err instanceof Error ? err.message : String(err)}`,
      },
      plaintextFindings: [],
      counts: emptyCounts,
    };
  }

  const counts = {
    instance: records.filter((secret) => secret.scope === 'instance').length,
    projects: records.filter((secret) => secret.scope === 'project').length,
  };
  if (records.length === 0) {
    return {
      check: { ...base, status: 'ok', detail: 'записей нет' },
      plaintextFindings: [],
      counts,
    };
  }

  const plaintext: string[] = [];
  const unreadable: string[] = [];
  for (const secret of records) {
    const address = _vaultAddress(secret);
    // ADR-151: запись создана без значения (`pending`) — проверять нечего: это
    // не дефект, а ожидающее состояние (значение впишет человек).
    if (!hasVaultMaterial(secret.material)) continue;
    const material = secret.material as string;
    // `hash` необратим: расшифровки нет — проверяется только формат материала.
    if (secret.kind === 'hash') {
      if (!isVaultHashMaterial(material)) plaintext.push(address);
      continue;
    }
    if (!isEncrypted(material)) {
      plaintext.push(address);
      continue;
    }
    const ref = { scope: secret.scope, projectId: secret.projectId };
    try {
      // Значение наружу не печатается — важен только факт успешной расшифровки.
      await secrets.reveal(ref, secret.id);
      if (secret.refreshEnc !== undefined && secret.refreshEnc !== '') {
        await secrets.revealRefresh(ref, secret.id);
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Запись удалили между чтением и расшифровкой — не дефект секретов.
      if (code === 'not_found') continue;
      unreadable.push(`${address}: ${code ?? 'decrypt_failed'}`);
    }
  }

  if (plaintext.length > 0) {
    return {
      check: {
        ...base,
        status: 'fail',
        detail: `материал не зашифрован (ожидается enc:v1: либо hash:sha256:), записей ${plaintext.length}: ${_limitList(plaintext)}`,
        hint: 'synth secrets rotate',
      },
      plaintextFindings: plaintext,
      counts,
    };
  }
  if (unreadable.length > 0) {
    return {
      check: {
        ...base,
        status: 'fail',
        detail: `не расшифровывается текущим мастер-ключом, записей ${unreadable.length}: ${_limitList(unreadable)}`,
        hint: 'synth secrets rotate',
      },
      plaintextFindings: plaintext,
      counts,
    };
  }
  return {
    check: {
      ...base,
      status: 'ok',
      detail: `записей: ${records.length}, материал зашифрован, расшифровка ключом инстанса`,
    },
    plaintextFindings: plaintext,
    counts,
  };
}

/** Проверка doctor «Секреты (vault)» — тонкая обёртка над `inspectVaultSecrets`. */
async function _checkVaultSecrets(
  secrets: VaultSecretRepository | undefined,
): Promise<DoctorCheck> {
  return (await inspectVaultSecrets(secrets)).check;
}

/**
 * PROP-145 (фаза 5a): проверка `ssh-keys-vault` — материал SSH-ключей в едином
 * слое секретов, а не в самом записи ключа.
 *
 * Что считается состоянием:
 * - `ok` — ключей нет либо у всех есть `secretRef` (материал в vault);
 * - `warn` — есть legacy-записи (`privateKey` зашифрован в самой записи). Ключи
 *   работают (чтение прежним путём), но материал лежит в документе ключа и в его
 *   бэкапе; лечение — `synth doctor --fix` (`migrateSshKeysToVault`, идемпотентно);
 * - `skipped` — нет портов (нет слоя хранения в этом режиме) либо записи не читаются
 *   (деградированное хранилище/нет соединения): доказать состояние нечем, а
 *   выдавать «битые ключи» без данных — вводить в заблуждение.
 *
 * В отчёт идут только счётчики: имён и значений ключей нет (ADR-091: doctor не
 * раскрывает секреты даже в диагностике).
 */
async function _checkSshKeysVault(opts: DoctorOptions): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'ssh-keys-vault',
    title: 'SSH-ключи (vault)',
  };
  if (!opts.sshKeys || !opts.secrets) {
    return {
      ...base,
      status: 'skipped',
      detail: 'порты SSH-ключей/секретов недоступны в этом режиме',
    };
  }

  let records: SSHKey[];
  try {
    records = await opts.sshKeys.listRaw();
  } catch (err) {
    // Нет соединения с БД/повреждён каталог — это не «битые ключи», а
    // неприменимость проверки (целостность смотрит data-integrity/db-*).
    return {
      ...base,
      status: 'skipped',
      detail: `не удалось прочитать: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (records.length === 0) {
    return { ...base, status: 'ok', detail: 'ключей нет' };
  }
  const legacy = countLegacySshKeys(records);
  if (legacy === 0) {
    return { ...base, status: 'ok', detail: `ключей: ${records.length}, все с secretRef` };
  }

  // Считаем только признак ссылки: наличие legacy-материала в записи — деталь
  // раскладки backend'а (in-memory `listRaw` материал не отдаёт вовсе), а для
  // оператора важно одно — ключи ещё не в vault. Нерабочие записи (ни ссылки, ни
  // материала) перечислит сам перенос в `errors` с машинным кодом причины.
  return {
    ...base,
    status: 'warn',
    detail: `ключей: ${records.length}, материал не в vault: ${legacy}`,
    hint: 'synth doctor --fix (идемпотентно переносит материал в vault)',
  };
}

/**
 * PROP-145 (фаза 5a): лечение проверки `ssh-keys-vault` (`synth doctor --fix`).
 *
 * Идёт **до** прогона проверок, чтобы отчёт показывал фактическое состояние
 * (после успешного переноса проверка `ok`). Перенос идемпотентен, значения в лог
 * не попадают: печатаются счётчики, а по ошибкам — имя ключа и машинный код
 * причины (`no_material`/`decrypt_failed`/…). Сбой шага не роняет doctor: он
 * попадает одной строкой в лог (диагностика ниже покажет состояние).
 */
async function _fixSshKeysVault(
  opts: DoctorOptions & { purgeLegacy?: boolean | undefined },
  log: (msg: string) => void,
): Promise<void> {
  const sshKeys = opts.sshKeys;
  const secrets = opts.secrets;
  if (!sshKeys || !secrets) return;
  if (!isSshKeySecretRefWriter(sshKeys)) {
    log('SSH-ключи: порт хранилища не умеет записывать ссылку на vault — перенос пропущен');
    return;
  }

  const dryRun = opts.dryRun === true;
  try {
    const report = await migrateSshKeysToVault({
      sshKeys,
      secrets,
      dryRun,
      purgeLegacy: opts.purgeLegacy === true,
    });
    const head = dryRun ? 'dry-run: будет перенесено' : 'перенесено';
    const errors = report.errors.length > 0
      ? `, ошибок ${report.errors.length}: ${report.errors
        .map((error) => `${error.keyName} (${error.code})`)
        .join(', ')}`
      : '';
    const purged = report.purged > 0 ? `, удалён legacy-материал: ${report.purged}` : '';
    log(
      `SSH-ключи: ${head} ${report.migrated} из ${report.legacy} legacy`
        + ` (всего ${report.total}, уже в vault: ${report.skipped}${purged}${errors})`,
    );
    if (dryRun && report.migrated > 0) {
      log('SSH-ключи: запись не выполнялась (--dry-run)');
    }
  } catch (err) {
    // Best-effort: значения в текст ошибки не попадают (порт их и не содержит),
    // но даже имя класса ошибки достаточно для диагноза.
    log(
      `SSH-ключи: перенос не выполнен (${
        err instanceof Error ? err.message : String(err)
      }) — synth doctor покажет состояние`,
    );
  }
}

/**
 * PROP-145 (фаза 5b): проверка `webhooks-vault` — signing-секрет подписки в
 * едином слое секретов, а не в самой записи подписки.
 *
 * Что считается состоянием:
 * - `ok` — подписок нет либо у всех есть `secretRef` (значение в vault);
 * - `warn` — есть подписки без `secretRef` (секрет `enc:v1:…` в
 *   `webhooks/subscriptions.json` либо `secret_enc` в БД). Подписи работают
 *   (legacy-чтение сохранено), но материал лежит в документе/таблице и в бэкапе;
 *   лечение — `synth doctor --fix` (`migrateWebhookSecretsToVault`, идемпотентно);
 * - `skipped` — нет портов (нет слоя хранения в этом режиме), порт не отдаёт
 *   раскладку секретов либо записи не читаются (деградированное хранилище):
 *   выдать «секрет не в vault» без данных значило бы вводить в заблуждение.
 *
 * Наружу уходят только счётчики: ни меток подписок, ни значений (ADR-091: doctor
 * не раскрывает секреты даже в диагностике).
 */
async function _checkWebhooksVault(opts: DoctorOptions): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'webhooks-vault',
    title: 'Webhooks (vault)',
  };
  if (!opts.webhooks || !opts.secrets) {
    return {
      ...base,
      status: 'skipped',
      detail: 'порты подписок/секретов недоступны в этом режиме',
    };
  }
  // Раскладку отдаёт внутренняя операция хранилища (как `listRaw` у других
  // портов); доменный контракт `WebhookRepository` её не содержит.
  if (!isWebhookSecretRefWriter(opts.webhooks)) {
    return {
      ...base,
      status: 'skipped',
      detail: 'порт подписок не отдаёт раскладку секретов — перенос невозможен',
    };
  }

  let placements: WebhookSecretPlacement[];
  try {
    placements = await opts.webhooks.listSecretPlacements();
  } catch (err) {
    // Нет соединения с БД/повреждён каталог — это не «секреты утекли», а
    // неприменимость проверки (целостность смотрят data-integrity/db-*).
    return {
      ...base,
      status: 'skipped',
      detail: `не удалось прочитать: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (placements.length === 0) {
    return { ...base, status: 'ok', detail: 'подписок нет' };
  }
  const legacy = countLegacyWebhooks(placements);
  if (legacy === 0) {
    return { ...base, status: 'ok', detail: `подписок: ${placements.length}, все с secretRef` };
  }
  return {
    ...base,
    status: 'warn',
    detail: `подписок: ${placements.length}, signing-секрет не в vault: ${legacy}`,
    hint: 'synth doctor --fix (идемпотентно переносит signing-секреты в vault)',
  };
}

/**
 * PROP-145 (фаза 5b): лечение проверки `webhooks-vault` (`synth doctor --fix`).
 *
 * Идёт **до** прогона проверок, чтобы отчёт показывал фактическое состояние
 * (после успешного переноса проверка `ok`). Перенос идемпотентен, значения в лог
 * не попадают: печатаются счётчики, а по ошибкам — метка подписки и машинный код
 * причины (`no_secret`/`decrypt_failed`/…). Сбой шага не роняет doctor.
 */
async function _fixWebhooksVault(
  opts: DoctorOptions & { purgeLegacy?: boolean | undefined },
  log: (msg: string) => void,
): Promise<void> {
  const webhooks = opts.webhooks;
  const secrets = opts.secrets;
  if (!webhooks || !secrets) return;
  if (!isWebhookSecretRefWriter(webhooks)) {
    log('Webhooks: порт подписок не отдаёт раскладку секретов — перенос пропущен');
    return;
  }

  const dryRun = opts.dryRun === true;
  try {
    const report = await migrateWebhookSecretsToVault({
      webhooks,
      secrets,
      dryRun,
      purgeLegacy: opts.purgeLegacy === true,
    });
    const head = dryRun ? 'будет перенесено' : 'перенесено';
    const errors = report.errors.length > 0
      ? `, ошибок ${report.errors.length}: ${report.errors
        .map((error) => `${error.label || error.subscriptionId} (${error.code})`)
        .join(', ')}`
      : '';
    const purged = report.purged > 0 ? `, удалён legacy-секрет: ${report.purged}` : '';
    log(
      `Webhooks: ${head} ${report.migrated} из ${report.legacy} legacy`
        + ` (всего ${report.total}, уже в vault: ${report.skipped}${purged}${errors})`,
    );
    if (dryRun && report.migrated > 0) {
      log('Webhooks: запись не выполнялась (--dry-run)');
    }
  } catch (err) {
    // Best-effort: значения в текст ошибки не попадают (порт их и не содержит).
    log(
      `Webhooks: перенос не выполнен (${
        err instanceof Error ? err.message : String(err)
      }) — synth doctor покажет состояние`,
    );
  }
}

/**
 * ADR-155 п. 9: лечение проверки `tool-pairs` (`synth doctor --fix`).
 *
 * Чистит «серединные» разрывы tool-пар в историях: служебные записи внутри
 * открытого батча и осиротевшие/дублирующие `tool`-результаты понижаются до
 * `role: INFO` (вне LLM-истории, но в ленте остаются), недостающим результатам
 * хвостового блока дописывается tombstone. **Порядок и `ord` не меняются** —
 * ремонт правит роль/тип и дописывает в конец (обоснование — шапка
 * `maintenance/tool-pairs.ts`).
 *
 * Идёт **до** прогона проверок: отчёт после лечения показывает фактическое
 * состояние (`tool-pairs` → `ok`/`warn`). Идемпотентно; `--dry-run` печатает
 * только план. Сбой шага не роняет doctor — одна строка в лог, диагностика ниже
 * покажет состояние.
 */
async function _fixToolPairs(opts: DoctorCommandOptions, log: (msg: string) => void): Promise<void> {
  const { sessionManager, sessionHistory } = opts;
  if (!sessionManager || !sessionHistory) {
    // Нематериализуемый backend/нет источника списка — чистить нечего и нечем.
    return;
  }

  const dryRun = opts.dryRun === true;
  try {
    const report = await repairToolPairs({ sessionManager, sessionHistory, dryRun });
    const head = dryRun ? 'к починке' : 'починено';
    const notes: string[] = [];
    notes.push(`понижено записей: ${countDemoted(report.stats)}`);
    notes.push(`дописано tombstone: ${report.stats.appendedTombstones}`);
    // Нефиксируемое честно остаётся в отчёте: такие истории лечит отправка.
    if (report.stats.unfixable > 0) notes.push(`нефиксируемо: ${report.stats.unfixable}`);
    if (report.failed > 0) notes.push(`ошибок: ${report.failed}`);
    if (report.truncated) notes.push('список сессий обрезан бюджетом');
    log(`Пары tool-вызовов: сессий ${head} ${report.repaired} из ${report.checked} (${notes.join(', ')})`);
    if (dryRun && report.repaired > 0) {
      log('Пары tool-вызовов: запись не выполнялась (--dry-run)');
    }
  } catch (err) {
    log(
      `Пары tool-вызовов: чистка не выполнена (${
        err instanceof Error ? err.message : String(err)
      }) — synth doctor покажет состояние`,
    );
  }
}

/** Файл подписок файлового backend'а (для отчёта о legacy-раскладке). */
const WEBHOOKS_FILE = 'webhooks/subscriptions.json';
/**
 * Legacy-факты подписок для инвентаря секретов (только признак, без значений).
 *
 * Файл подписок живёт вне `secrets/`, поэтому «должен переехать» из имён файлов
 * каталога не выводится: факт берётся у порта (та же раскладка, что у
 * `webhooks-vault`). Нет порта/раскладка не читается — фактов нет: инвентарь
 * покажет раскладку `secrets/`, а состояние подписок — проверка `webhooks-vault`.
 */
async function _webhookLegacyHints(
  webhooks: WebhookRepository | undefined,
): Promise<SecretsInventoryLegacyHint[]> {
  if (!webhooks || !isWebhookSecretRefWriter(webhooks)) return [];
  try {
    const placements = await webhooks.listSecretPlacements();
    if (countLegacyWebhooks(placements) === 0) return [];
    return [{ file: WEBHOOKS_FILE, code: 'webhook-no-secret-ref' }];
  } catch {
    return [];
  }
}

/** Имена файлов в каталоге рекурсивно (пути — через `/`; нет каталога — пусто). */
async function _collectFiles(dir: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await _collectFiles(join(dir, entry.name), relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }
  return files;
}

/**
 * PROP-145 (фаза 5c): проверка `secrets-inventory` — раскладка каталога
 * `{dataDir}/secrets`: что уже покрыто vault, что остаётся файлом осознанно и
 * что ещё должно переехать.
 *
 * Что считается состоянием:
 * - `ok` — legacy пусто: все секреты PROP-145 либо в vault (файл —
 *   материализация), либо в списке осознанных исключений (`master.key`,
 *   `api-key`, `postgres-password`, `executor-token`, `tls/**`,
 *   `oauth/<provider>.client_secret`);
 * - `warn` — есть «должны переехать» (перечень имён в `detail`); лечение —
 *   `synth doctor --fix` (вебхуки/SSH-ключи) и bootstrap при следующем старте
 *   (файловые токены `metrics-token`/`plugin-token`/пароли прокси);
 * - `skipped` — каталога `secrets` нет либо порт секретов недоступен (покрытие
 *   vault доказать нечем).
 *
 * В отчёт попадают **только имена файлов и группы**: содержимое не читается ни на
 * одном шаге (ADR-091).
 */
async function _checkSecretsInventory(opts: DoctorOptions): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'secrets-inventory',
    title: 'Раскладка секретов (файлы/vault)',
  };
  const dir = join(opts.dataDir, 'secrets');
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) {
      return { ...base, status: 'skipped', detail: `${dir} — не каталог` };
    }
  } catch {
    return { ...base, status: 'skipped', detail: 'каталога secrets нет' };
  }
  if (!opts.secrets) {
    return {
      ...base,
      status: 'skipped',
      detail: 'порт секретов недоступен в этом режиме',
    };
  }

  let vaultNames: string[];
  try {
    const metas = await opts.secrets.list(INSTANCE_SECRET_SCOPE_REF);
    vaultNames = metas.map((meta) => meta.name);
  } catch (err) {
    return {
      ...base,
      status: 'skipped',
      detail: `не удалось прочитать vault: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const files = await _collectFiles(dir);
  const inventory = classifySecretsInventory({
    files,
    vaultNames,
    legacy: await _webhookLegacyHints(opts.webhooks),
  });

  const total = inventory.covered.length + inventory.exceptions.length + inventory.legacy.length;
  if (inventory.legacy.length === 0) {
    return {
      ...base,
      status: 'ok',
      detail: `файлов: ${total}, в vault: ${inventory.covered.length}, `
        + `исключений: ${inventory.exceptions.length} — legacy нет`,
    };
  }
  return {
    ...base,
    status: 'warn',
    detail: `должны переехать (${inventory.legacy.length}): `
      + _limitList(inventory.legacy.map((item) => item.file)),
    hint: 'synth doctor --fix (вебхуки/SSH-ключи) либо старт инстанса — bootstrap переносит файловые токены в vault',
  };
}

/**
 * PROP-145 (фаза 4b): проверка `vault-auto-capture` — авто-секреты обфускации
 * и их TTL-чистка.
 *
 * Авто-захват создаёт записи vault без действия человека, поэтому у них есть
 * срок жизни: просроченные (`lastUsedAt ?? createdAt` старше TTL) и никому не
 * нужные (нет ссылок ни из реестра MCP, ни из сессий — `obfuscationRefs` через
 * `collectSessionSecretRefs`) удаляются. Без `dryRun` проверка **сама
 * выполняет** чистку и отчитывается счётчиком `removed`; с `dryRun` (`synth
 * doctor --dry-run`) — только «будет удалено» (`warn`, чтобы отличать от
 * выполненной чистки).
 *
 * Наружу уходят только счётчики (`total`/`expired`/`removed`) — значений и имён
 * нет. Нет порта секретов или реестра MCP — `skipped`: доказать, что запись не
 * используется, нечем, а «удалить на всякий случай» нельзя (doctor не ломает
 * данные из-за отсутствующего порта). То же — если источник сессий задан, но
 * метаданные не читаются: без индекса ссылок чистка не выполняется (fail-closed).
 */
async function _checkVaultAutoCapture(opts: DoctorOptions): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'vault-auto-capture',
    title: 'Авто-секреты обфускации',
  };
  if (!opts.secrets || !opts.mcpRegistry) {
    return {
      ...base,
      status: 'skipped',
      detail: 'порты vault/реестра MCP недоступны в этом режиме',
    };
  }

  const ttlDays = resolveObfuscationConfig(opts.obfuscationConfig).autoCaptureTtlDays;
  const dryRun = opts.dryRun === true;

  // Ссылки из сессий (`obfuscationRefs`): без индекса не удаляем — иначе TTL
  // вычистил бы запись, плейсхолдер которой живёт в истории старой сессии.
  let sessionRefs: Set<string> | undefined;
  if (opts.sessions) {
    try {
      sessionRefs = await collectSessionSecretRefs(opts.sessions);
    } catch (err) {
      return {
        ...base,
        status: 'skipped',
        detail: `не удалось прочитать метаданные сессий: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const result = await pruneAutoCapturedSecrets({
    secrets: opts.secrets,
    mcpRegistry: opts.mcpRegistry,
    audit: opts.securityAudit ?? null,
    ttlDays,
    dryRun,
    ...(sessionRefs ? { sessionRefs } : {}),
  });

  if (result.total === 0) {
    return { ...base, status: 'ok', detail: 'авто-записей нет' };
  }
  if (ttlDays === 0) {
    return {
      ...base,
      status: 'ok',
      detail: `авто-записей: ${result.total}, TTL отключён (autoCaptureTtlDays=0)`,
    };
  }
  if (result.expired === 0) {
    return {
      ...base,
      status: 'ok',
      detail: `авто-записей: ${result.total}, просроченных нет (TTL ${ttlDays} сут.)`,
    };
  }
  if (dryRun) {
    return {
      ...base,
      status: 'warn',
      detail: `авто-записей: ${result.total}, будет удалено: ${result.expired} (TTL ${ttlDays} сут.)`,
      hint: 'удаление выполняет synth doctor без --dry-run',
    };
  }
  return {
    ...base,
    status: 'ok',
    detail: `авто-записей: ${result.total}, удалено просроченных: ${result.removed} (TTL ${ttlDays} сут.)`,
  };
}

/** Запись файлового реестра MCP в том виде, в каком её надо проверить. */
interface McpRegistryEnvProbe {
  name: string;
  config?: { env?: Record<string, unknown> };
}

/**
 * PROP-145 (шаг 3a): проверка `mcp-plaintext-env` — в файловом реестре MCP
 * (`{dataDir}/mcp/registry.json`) остались **plaintext-секреты** в `config.env`.
 *
 * Это `warn`, а не `fail`: секреты работают, но лежат открытым текстом в
 * документе реестра (и в бэкапе). Лечение — перенос в vault: ссылки
 * `config.envSecrets` (`POST /api/v2/secrets` + `POST /api/v2/mcp/registry/migrate-env`).
 *
 * Наружу уходят только `server/KEY` (без значений). При `storage.backend=postgres`
 * реестр живёт в БД — проверка `skipped`: значений через порт doctor не читает.
 */
async function _checkMcpPlaintextEnv(
  dataDir: string,
  storageBackend: StorageBackendKind | undefined,
): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'mcp-plaintext-env',
    title: 'MCP: секреты в env',
  };
  if (storageBackend === 'postgres') {
    return {
      ...base,
      status: 'skipped',
      detail: 'реестр в БД: проверка значений через порт не делается — backend=postgres',
    };
  }

  let raw: string;
  try {
    raw = await readFile(join(dataDir, 'mcp', 'registry.json'), 'utf-8');
  } catch {
    // Нет файла — реестр ещё не создавался (или пуст): проверять нечего.
    return { ...base, status: 'ok', detail: 'файлового реестра нет' };
  }

  let entries: McpRegistryEnvProbe[] = [];
  try {
    const parsed = JSON.parse(raw) as { entries?: unknown };
    if (Array.isArray(parsed.entries)) entries = parsed.entries as McpRegistryEnvProbe[];
  } catch (err) {
    // Битый JSON — дефект целостности (проверка `data-integrity`), а не секретов.
    return {
      ...base,
      status: 'skipped',
      detail: `реестр не разобран: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const findings: string[] = [];
  for (const entry of entries) {
    for (const key of findPlaintextMcpEnvKeys(entry?.config)) {
      findings.push(`${entry.name}/${key}`);
    }
  }

  if (findings.length === 0) {
    return { ...base, status: 'ok', detail: 'plaintext-секретов в env нет' };
  }
  return {
    ...base,
    status: 'warn',
    detail: `секреты в env без vault (${findings.length}): ${_limitList(findings)}`,
    hint: 'перенесите в vault: POST /api/v2/secrets + envSecrets '
      + '(или POST /api/v2/mcp/registry/migrate-env)',
  };
}

/**
 * PROP-145 (шаг 3b): проверка `provider-plaintext-key` — в документе провайдера
 * (`{dataDir}/providers/<name>.json`) остался **plaintext API-ключ** (`apiKey`)
 * без ссылки на vault (`apiKeyRef`).
 *
 * Это `warn`, а не `fail`: ключ работает (legacy-чтение сохранено), но лежит
 * открытым текстом в документе и в бэкапе. Лечение — идемпотентная миграция
 * `POST /api/v2/providers/migrate-keys` (значение уезжает в vault, в файле
 * остаётся только ссылка).
 *
 * Наружу уходят только **имена провайдеров** (значение ключа не читается в
 * отчёт). При `storage.backend=postgres` документы живут в БД — проверка
 * `skipped`: файловых ключей там нет.
 */
async function _checkProviderPlaintextKeys(
  dataDir: string,
  storageBackend: StorageBackendKind | undefined,
): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'provider-plaintext-key',
    title: 'Провайдеры: ключи в открытом виде',
  };
  if (storageBackend === 'postgres') {
    return {
      ...base,
      status: 'skipped',
      detail: 'каталог в БД: файловых ключей нет — backend=postgres',
    };
  }

  const dir = join(dataDir, 'providers');
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch {
    // Каталога нет — провайдеров ещё не заводили: проверять нечего.
    return { ...base, status: 'ok', detail: 'каталога провайдеров нет' };
  }

  const findings: string[] = [];
  for (const file of names) {
    let parsed: { name?: unknown; apiKey?: unknown; apiKeyRef?: { secretId?: unknown } } | null;
    try {
      parsed = JSON.parse(await readFile(join(dir, file), 'utf-8')) as typeof parsed;
    } catch {
      // Битый JSON — дефект целостности (проверка `data-integrity`), не ключей.
      continue;
    }
    const apiKey = typeof parsed?.apiKey === 'string' ? parsed.apiKey.trim() : '';
    if (apiKey === '') continue;
    // Ссылка на vault есть — значение в файле осталось историческим (не defect).
    const hasRef = typeof parsed?.apiKeyRef?.secretId === 'string'
      && parsed.apiKeyRef.secretId.trim() !== '';
    if (hasRef) continue;
    const name = typeof parsed?.name === 'string' && parsed.name.trim() !== ''
      ? parsed.name.trim()
      : file.replace(/\.json$/, '');
    findings.push(name);
  }

  if (findings.length === 0) {
    return { ...base, status: 'ok', detail: 'plaintext-ключей провайдеров нет' };
  }
  return {
    ...base,
    status: 'warn',
    detail: `plaintext-ключ в файле провайдера (${findings.length}): ${_limitList(findings)}`,
    hint: 'перенесите ключи в vault: POST /api/v2/providers/migrate-keys',
  };
}

/**
 * Этап «модель агента авторитетна»: проверка `agent-model-prefix` — в
 * `AgentDefinition.model` остался **id каталога** (`<provider>/<model>`) вместо
 * имени модели.
 *
 * Селект моделей в старом UI подставлял `ModelConfig.id`, и запись агента
 * получила `openai/gpt-4o-mini`. Нормализация на чтении
 * (`engine/agents/normalize.ts`) снимает префикс только когда он совпадает с
 * записанным `provider`; при **пустом** `provider` префикс остаётся и пара
 * агента теперь не резолвится (`agent_model_unknown` — раньше ход молча
 * уходил моделью сессии).
 *
 * Doctor только **диагностирует** (без автофикса): выбор провайдера — решение
 * человека, а не миграция (угадать его по префиксу значило бы переписать
 * политику агента молча).
 */
async function _checkAgentModelPrefix(
  agentsPort: DocumentRepository<AgentDefinition> | undefined,
  providersPort: DocumentRepository<ProviderConfig> | undefined,
): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'agent-model-prefix',
    title: 'Агенты: id каталога в модели',
  };
  if (!agentsPort || !providersPort) {
    return {
      ...base,
      status: 'skipped',
      detail: 'нет портов агентов/провайдеров',
    };
  }

  let agents: AgentDefinition[];
  let providers: ProviderConfig[];
  try {
    [agents, providers] = await Promise.all([agentsPort.list(), providersPort.list()]);
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      detail: `стор агентов/провайдеров не читается: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const providerNames = new Set(
    providers.map((provider) => (provider?.name ?? '').trim().toLowerCase()).filter(Boolean),
  );
  if (providerNames.size === 0) {
    // Провайдеров ещё нет — префикс нечем опознать: проверять нечего.
    return { ...base, status: 'ok', detail: 'провайдеров нет' };
  }

  const suspects: string[] = [];
  for (const agent of agents) {
    const model = (agent?.model ?? '').trim();
    const slash = model.indexOf('/');
    // Префикс — только ведущий сегмент (`<provider>/<модель…>`).
    if (slash <= 0) continue;
    const prefix = model.slice(0, slash).trim().toLowerCase();
    if (!providerNames.has(prefix)) continue;
    // Провайдер записан и совпадает с префиксом — `normalizeAgentModel`
    // снимает его при чтении: запись рабочая, дефекта нет.
    if ((agent?.provider ?? '').trim().toLowerCase() === prefix) continue;
    suspects.push((agent?.id ?? '').trim() || '?');
  }

  if (suspects.length === 0) {
    return { ...base, status: 'ok', detail: `агентов: ${agents.length}, id каталога в модели нет` };
  }
  return {
    ...base,
    status: 'warn',
    detail: `id каталога в поле модели агента (${suspects.length}): ${_limitList(suspects)}`,
    hint: 'уточните провайдера или пересохраните агента',
  };
}

/**
 * ADR-160 Ф7 (S13 п4): проверка `memory-secrets` — скан существующих фактов
 * памяти на секреты (паттерн-детект).
 *
 * В отчёт попадает только число фактов с находками: ни текстов, ни значений
 * (ADR-091/инвариант 13). Это `warn`: данные читаются, но секрет в памяти лежит
 * открытым текстом (в портале/экспорте/бэкапе). Нет порта/чтение не удалось —
 * `skipped` (как у остальных проверок поверх портов).
 */
async function _checkMemorySecrets(
  memoryFacts: MemoryFactRepository | undefined,
): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'memory-secrets',
    title: 'Память: секреты в фактах',
  };
  if (!memoryFacts) {
    return {
      ...base,
      status: 'skipped',
      detail: 'порт фактов памяти недоступен в этом режиме',
    };
  }

  const facts: Array<{ text?: string }> = [];
  try {
    const PAGE = 1000;
    let offset = 0;
    for (;;) {
      const page = await memoryFacts.list({ limit: PAGE, offset });
      facts.push(...page);
      if (page.length < PAGE) break;
      offset += page.length;
      if (facts.length > 1_000_000) break;
    }
  } catch (err) {
    return {
      ...base,
      status: 'skipped',
      detail: `не удалось прочитать факты: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const withSecrets = facts.filter(
    (fact) => typeof fact.text === 'string' && detectSecrets(fact.text).length > 0,
  ).length;
  if (withSecrets === 0) {
    return { ...base, status: 'ok', detail: `фактов: ${facts.length}, секретов не обнаружено` };
  }
  return {
    ...base,
    status: 'warn',
    detail: `фактов с секретами: ${withSecrets} из ${facts.length}`,
    hint: 'удалите или перепишите факты с секретами (значения в отчёт не выводятся)',
  };
}

/** Проверка 5: целостность JSON-записей и сводка по каталогам данных. */
async function _checkDataIntegrity(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = {
    id: 'data-integrity',
    title: 'Целостность данных',
  };
  const sessions = await _inspectJsonDir(join(dataDir, 'sessions'));
  const projects = await _inspectJsonDir(join(dataDir, 'projects'));
  const providers = await _countJsonFiles(join(dataDir, 'providers'));
  const models = await _countJsonFiles(join(dataDir, 'models'));
  const agents = await _countJsonFiles(join(dataDir, 'agents'));

  const summary =
    `сессий: ${sessions.total}, проектов: ${projects.total}, ` +
    `провайдеров: ${providers}, моделей: ${models}, агентов: ${agents}`;

  const broken = [...sessions.broken, ...projects.broken];
  if (broken.length > 0) {
    return {
      ...base,
      status: 'fail',
      detail: `${summary}; битых файлов (${broken.length}): ${broken.join(', ')}`,
      hint: 'восстановите повреждённые записи из бэкапа (synth restore)',
    };
  }
  return { ...base, status: 'ok', detail: summary };
}

/** Проверка 6: наличие хотя бы одного провайдера и одной модели. */
async function _checkProviders(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'providers', title: 'Провайдеры и модели' };
  const providers = await _countJsonFiles(join(dataDir, 'providers'));
  const models = await _countJsonFiles(join(dataDir, 'models'));
  const detail = `провайдеров: ${providers}, моделей: ${models}`;

  if (providers === 0 || models === 0) {
    return {
      ...base,
      status: 'warn',
      detail,
      hint: 'добавьте провайдера/модель (docs/LLM_PROVIDERS.md)',
    };
  }
  return { ...base, status: 'ok', detail };
}

/** Проверка 7: возраст файловых локов (`{dataDir}/scheduler/*.lock`). */
async function _checkLocks(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'locks', title: 'Файловые локи' };
  const dir = join(dataDir, 'scheduler');
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return { ...base, status: 'ok' };
  }

  let count = 0;
  const stale: string[] = [];
  for (const name of entries) {
    if (!name.endsWith('.lock')) continue;
    count += 1;
    try {
      const info = await stat(join(dir, name));
      const ageMs = Date.now() - info.mtimeMs;
      if (ageMs > STALE_LOCK_MS) stale.push(`${name} (${Math.round(ageMs / 60000)} мин)`);
    } catch {
      // Лок исчез между readdir и stat — не проблема.
    }
  }

  if (stale.length > 0) {
    return {
      ...base,
      status: 'warn',
      detail: `возможен стухший лок: ${stale.join(', ')}`,
      hint: 'убедитесь, что процесс-владелец не работает; лок снимется сам (stale takeover)',
    };
  }
  return { ...base, status: 'ok', ...(count > 0 ? { detail: `локов: ${count}` } : {}) };
}

/** Помечает проверку неприменимой к текущему backend'у (ADR-091/ADR-096). */
function _skippedCheck(id: string, title: string, detail = 'неприменимо (backend=postgres)'): DoctorCheck {
  return { id, title, status: 'skipped', detail };
}

/**
 * A1 «Старт без БД»: человекочитаемый отрывок об ожидании БД на старте (для
 * `detail` проверки `db-connection`). `null` — в этом процессе ожидания не было
 * (например, `synth doctor` собирает хранилище в режиме `skip`, без ожидания) —
 * тогда отчёт просто не добавляется.
 */
function _describeStorageStartup(report: StorageStartupReport | null): string | null {
  if (!report) return null;
  const waited = report.waitedMs > 0 ? `${(report.waitedMs / 1000).toFixed(1)} с` : '0 с';
  if (report.recovery) return 'старт в режиме восстановления (--recovery), БД не используется';
  const outcome = report.ok ? 'успешно' : 'без соединения';
  return `старт ${outcome}: попыток ${report.attempts}, ожидание ${waited} из ${Math.round(report.budgetMs / 1000)} с`;
}

/**
 * Проверка БД: реальное подключение (probe) + задержка. `postgres` — единственный
 * backend с `health()`; ошибка/исключение пробы → `fail`.
 */
async function _checkDbConnection(getHealth: () => Promise<StorageHealth>): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'db-connection', title: 'Подключение к БД' };
  const startupNote = _describeStorageStartup(getLastStorageStartupReport());
  try {
    const health = await getHealth();
    if (!health.ok) {
      return {
        ...base,
        status: 'fail',
        detail: health.error ? `ошибка: ${health.error}` : 'БД недоступна',
        hint:
          'проверьте storage.postgres (host/port/database), пароль и доступность сервера БД; ' +
          'на старте сервис ждёт БД до storage.postgres.startupWaitMs, затем завершается кодом 69 ' +
          '(аварийная диагностика — synth serve --recovery)',
      };
    }
    const latency = health.latencyMs !== undefined ? `, ${health.latencyMs} мс` : '';
    return {
      ...base,
      status: 'ok',
      detail:
        `соединение установлено${latency}` + (startupNote ? `; ${startupNote}` : ''),
    };
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
      hint: 'проверьте storage.postgres и доступность сервера БД',
    };
  }
}

/**
 * Проверка схемы БД (ADR-097): сравнение версии БД с ожидаемой драйвером.
 * Схема новее → `fail` (понижение версии не мигрирует назад); отстаёт/нет → `warn`
 * (`synth migrate`); нет соединения — `skipped` (не вводим в заблуждение).
 */
async function _checkDbSchema(getHealth: () => Promise<StorageHealth>): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'db-schema', title: 'Схема БД' };
  const health = await getHealth();
  if (!health.ok) {
    return { ...base, status: 'skipped', detail: 'пропущено: нет соединения с БД' };
  }
  const current = health.schemaVersion ?? null;
  const expected = health.expectedSchemaVersion;
  const detail = `схема ${current === null ? 'не инициализирована' : current}${
    expected !== undefined ? ` (ожидается ${expected})` : ''
  }`;
  if (current === null) {
    return { ...base, status: 'warn', detail, hint: 'synth migrate' };
  }
  if (expected !== undefined && current > expected) {
    return {
      ...base,
      status: 'fail',
      detail,
      hint: 'схема БД новее драйвера — обновите Synth (понижение версии не мигрирует назад)',
    };
  }
  if (expected !== undefined && current < expected) {
    return { ...base, status: 'warn', detail, hint: 'synth migrate' };
  }
  return { ...base, status: 'ok', detail };
}

/** Проверка 8: версия пакета и версия данных (`meta.json`). */
async function _checkVersion(dataDir: string): Promise<DoctorCheck> {
  const base: Pick<DoctorCheck, 'id' | 'title'> = { id: 'version', title: 'Версия' };
  const meta = await readInstanceMeta(dataDir);
  const instanceVersion = meta?.instanceVersion?.trim();
  if (!instanceVersion) {
    return { ...base, status: 'ok', detail: `пакет ${SYNTH_VERSION}; meta.json без instanceVersion` };
  }
  if (instanceVersion === SYNTH_VERSION) {
    return { ...base, status: 'ok', detail: `пакет ${SYNTH_VERSION} совпадает с данными` };
  }
  // Не `warn`: версия пакета может быть новее данных (миграция — отдельная проверка).
  return {
    ...base,
    status: 'ok',
    detail: `пакет ${SYNTH_VERSION}, данные ${instanceVersion}`,
  };
}

/**
 * Прогоняет проверки инстанса (ADR-091). Строго read-only, кроме пробного файла
 * `{dataDir}/.doctor-probe` (создать → удалить). Каждая проверка независима:
 * исключение внутри превращается в `fail` с текстом ошибки, остальные выполняются.
 */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const postgres = opts.storageBackend === 'postgres';
  // Проба БД выполняется один раз и переиспользуется проверками `db-*`.
  let healthPromise: Promise<StorageHealth> | undefined;
  const getHealth = (): Promise<StorageHealth> => {
    if (!healthPromise) {
      healthPromise = opts.dbHealth
        ? opts.dbHealth()
        : Promise.resolve({ ok: false, error: 'проба БД не сконфигурирована' });
    }
    return healthPromise;
  };

  const specs: Array<{ id: string; title: string; run: () => Promise<DoctorCheck> }> = [
    { id: 'data-dir', title: 'Каталог данных', run: () => _checkDataDir(opts.dataDir) },
  ];
  if (postgres) {
    // ADR-091/ADR-097: при backend=postgres данные в БД — файловые проверки
    // неприменимы (`skipped`), вместо них проба соединения и версия схемы БД.
    specs.push(
      { id: 'db-connection', title: 'Подключение к БД', run: () => _checkDbConnection(getHealth) },
      { id: 'db-schema', title: 'Схема БД', run: () => _checkDbSchema(getHealth) },
      { id: 'master-key', title: 'Мастер-ключ', run: () => _checkMasterKey(opts) },
      {
        id: 'secrets-permissions',
        title: 'Права на секреты',
        run: () => _checkSecretsPermissions(opts.dataDir),
      },
      {
        id: 'vault-secrets',
        title: 'Секреты (vault)',
        run: () => _checkVaultSecrets(opts.secrets),
      },
      // PROP-145 (фаза 5a): материал SSH-ключей — в vault (`secretRef`), не в записи.
      {
        id: 'ssh-keys-vault',
        title: 'SSH-ключи (vault)',
        run: () => _checkSshKeysVault(opts),
      },
      // PROP-145 (фаза 5b): signing-секреты подписок — в vault (`secretRef`).
      {
        id: 'webhooks-vault',
        title: 'Webhooks (vault)',
        run: () => _checkWebhooksVault(opts),
      },
      // PROP-145 (фаза 5c): раскладка `{dataDir}/secrets` — что в vault, что
      // остаётся файлом осознанно, что должно переехать (только имена).
      {
        id: 'secrets-inventory',
        title: 'Раскладка секретов (файлы/vault)',
        run: () => _checkSecretsInventory(opts),
      },
      // PROP-145 (фаза 4b): авто-секреты обфускации — TTL-чистка (`--dry-run` — только отчёт).
      {
        id: 'vault-auto-capture',
        title: 'Авто-секреты обфускации',
        run: () => _checkVaultAutoCapture(opts),
      },
      // PROP-145 (шаг 3a): plaintext-секреты в `config.env` файлового реестра MCP.
      {
        id: 'mcp-plaintext-env',
        title: 'MCP: секреты в env',
        run: () => _checkMcpPlaintextEnv(opts.dataDir, opts.storageBackend),
      },
      // PROP-145 (шаг 3b): plaintext API-ключи провайдеров в файлах каталога.
      {
        id: 'provider-plaintext-key',
        title: 'Провайдеры: ключи в открытом виде',
        run: () => _checkProviderPlaintextKeys(opts.dataDir, opts.storageBackend),
      },
      { id: 'schema', title: 'Схема данных', run: async () => _skippedCheck('schema', 'Схема данных') },
      {
        id: 'data-integrity',
        title: 'Целостность данных',
        run: async () => _skippedCheck('data-integrity', 'Целостность данных'),
      },
      // ADR-155 п. 9: непарные tool-пары в истории (история — протокол) —
      // проверка не зависит от backend'а хранения (идёт через порт сессий).
      {
        id: 'tool-pairs',
        title: 'Пары tool-вызовов в истории',
        run: () => inspectToolPairs(opts.sessionHistory),
      },
      // Этап «модель агента авторитетна»: `model = <provider>/<model>` в записи
      // агента — пара не резолвится; проверка идёт через порты документов.
      {
        id: 'agent-model-prefix',
        title: 'Агенты: id каталога в модели',
        run: () => _checkAgentModelPrefix(opts.agents, opts.providers),
      },
      // ADR-160 Ф7 (S13 п4): скан фактов памяти на секреты (только счётчик).
      {
        id: 'memory-secrets',
        title: 'Память: секреты в фактах',
        run: () => _checkMemorySecrets(opts.memoryFacts),
      },
      {
        id: 'providers',
        title: 'Провайдеры и модели',
        run: async () => _skippedCheck('providers', 'Провайдеры и модели'),
      },
      { id: 'locks', title: 'Файловые локи', run: async () => _skippedCheck('locks', 'Файловые локи') },
      { id: 'version', title: 'Версия', run: async () => _skippedCheck('version', 'Версия') },
    );
  } else {
    specs.push(
      { id: 'schema', title: 'Схема данных', run: () => _checkSchema(opts.dataDir) },
      { id: 'master-key', title: 'Мастер-ключ', run: () => _checkMasterKey(opts) },
      {
        id: 'secrets-permissions',
        title: 'Права на секреты',
        run: () => _checkSecretsPermissions(opts.dataDir),
      },
      {
        id: 'vault-secrets',
        title: 'Секреты (vault)',
        run: () => _checkVaultSecrets(opts.secrets),
      },
      // PROP-145 (фаза 5a): материал SSH-ключей — в vault (`secretRef`), не в записи.
      {
        id: 'ssh-keys-vault',
        title: 'SSH-ключи (vault)',
        run: () => _checkSshKeysVault(opts),
      },
      // PROP-145 (фаза 5b): signing-секреты подписок — в vault (`secretRef`).
      {
        id: 'webhooks-vault',
        title: 'Webhooks (vault)',
        run: () => _checkWebhooksVault(opts),
      },
      // PROP-145 (фаза 5c): раскладка `{dataDir}/secrets` — что в vault, что
      // остаётся файлом осознанно, что должно переехать (только имена).
      {
        id: 'secrets-inventory',
        title: 'Раскладка секретов (файлы/vault)',
        run: () => _checkSecretsInventory(opts),
      },
      // PROP-145 (фаза 4b): авто-секреты обфускации — TTL-чистка (`--dry-run` — только отчёт).
      {
        id: 'vault-auto-capture',
        title: 'Авто-секреты обфускации',
        run: () => _checkVaultAutoCapture(opts),
      },
      // PROP-145 (шаг 3a): plaintext-секреты в `config.env` файлового реестра MCP.
      {
        id: 'mcp-plaintext-env',
        title: 'MCP: секреты в env',
        run: () => _checkMcpPlaintextEnv(opts.dataDir, opts.storageBackend),
      },
      // PROP-145 (шаг 3b): plaintext API-ключи провайдеров в файлах каталога.
      {
        id: 'provider-plaintext-key',
        title: 'Провайдеры: ключи в открытом виде',
        run: () => _checkProviderPlaintextKeys(opts.dataDir, opts.storageBackend),
      },
      {
        id: 'data-integrity',
        title: 'Целостность данных',
        run: () => _checkDataIntegrity(opts.dataDir),
      },
      // ADR-155 п. 9: непарные tool-пары в истории (история — протокол).
      {
        id: 'tool-pairs',
        title: 'Пары tool-вызовов в истории',
        run: () => inspectToolPairs(opts.sessionHistory),
      },
      // Этап «модель агента авторитетна»: id каталога в поле модели агента.
      {
        id: 'agent-model-prefix',
        title: 'Агенты: id каталога в модели',
        run: () => _checkAgentModelPrefix(opts.agents, opts.providers),
      },
      // ADR-160 Ф7 (S13 п4): скан фактов памяти на секреты (только счётчик).
      {
        id: 'memory-secrets',
        title: 'Память: секреты в фактах',
        run: () => _checkMemorySecrets(opts.memoryFacts),
      },
      { id: 'providers', title: 'Провайдеры и модели', run: () => _checkProviders(opts.dataDir) },
      { id: 'locks', title: 'Файловые локи', run: () => _checkLocks(opts.dataDir) },
      { id: 'version', title: 'Версия', run: () => _checkVersion(opts.dataDir) },
    );
  }

  for (const spec of specs) {
    try {
      checks.push(await spec.run());
    } catch (err) {
      checks.push({
        id: spec.id,
        title: spec.title,
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    ok: checks.every((c) => c.status !== 'fail'),
    checks,
    dataDir: opts.dataDir,
    version: SYNTH_VERSION,
  };
}

/** Иконка статуса для человекочитаемого вывода. */
const STATUS_ICON: Record<DoctorStatus, string> = { ok: '✓', warn: '⚠', fail: '✗', skipped: '−' };

/** Рендерит результат: человекочитаемый вывод (✓/⚠/✗ + hint) либо JSON. */
export function renderDoctorResult(result: DoctorResult, opts?: { json?: boolean }): string {
  if (opts?.json) {
    return JSON.stringify(result, null, 2);
  }

  const lines: string[] = [`Инстанс Synth ${result.version} · ${result.dataDir}`];
  for (const check of result.checks) {
    const detail = check.detail ? ` — ${check.detail}` : '';
    lines.push(`${STATUS_ICON[check.status]} ${check.title}${detail}`);
    if (check.hint) lines.push(`    → ${check.hint}`);
  }

  const warn = result.checks.filter((c) => c.status === 'warn').length;
  const fail = result.checks.filter((c) => c.status === 'fail').length;
  const skipped = result.checks.filter((c) => c.status === 'skipped').length;
  const summary = result.ok ? 'Инстанс в порядке' : 'Обнаружены проблемы';
  const skippedPart = skipped > 0 ? `, skipped: ${skipped}` : '';
  lines.push('', `${summary} (warn: ${warn}, fail: ${fail}${skippedPart})`);
  return lines.join('\n');
}

/**
 * Тело CLI-команды `synth doctor` (ADR-091): прогон проверок и вывод.
 *
 * С `--fix` **до** прогона выполняется лечение: перенос материала SSH-ключей и
 * signing-секретов подписок webhooks в vault (PROP-145, фазы 5a/5b) и чистка
 * «серединных» разрывов tool-пар в историях сессий (ADR-155 п. 9). Doctor остаётся
 * диагностикой, лечение — явный флаг, и отчёт после него показывает фактическое
 * состояние (проверки → `ok`). `--dry-run` печатает только план.
 *
 * @returns код выхода процесса (1 — есть `fail`, иначе 0).
 */
export async function runDoctorCommand(opts: DoctorCommandOptions): Promise<number> {
  const log = opts.log ?? ((msg: string) => console.log(msg));
  if (opts.fix === true) {
    await _fixSshKeysVault({ ...opts, purgeLegacy: opts.purgeLegacy === true }, log);
    await _fixWebhooksVault({ ...opts, purgeLegacy: opts.purgeLegacy === true }, log);
    await _fixToolPairs(opts, log);
  }
  const result = await runDoctor(opts);
  log(renderDoctorResult(result, { json: opts.json }));
  return result.ok ? 0 : 1;
}
