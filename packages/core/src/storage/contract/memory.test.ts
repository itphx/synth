import { describe, expect, it } from 'vitest';

import {
  describeAnalyticsRollupRepository,
  describeAuthorityDecisionJournal,
  describeAuthorityPolicyRepository,
  describeBackgroundRunRepository,
  describeBlobStore,
  describeBlobRefRepository,
  describeContextFileRepository,
  describeCredentialAuditRepository,
  describeDefaultsRepository,
  describeDedupRepository,
  describeDictionaryRepository,
  describeDocumentRepository,
  describeEventApiKeyRepository,
  describeEventBindingRepository,
  describeEventJournalRepository,
  describeEventRouteRepository,
  describeExternalCredentialRepository,
  describeVaultSecretRepository,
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
  describeTimerFiringRepository,
  describeTimerRepository,
  describeWebhookDeliveryRepository,
  describeWebhookRepository,
  describeWorktreeRepository,
} from './index.js';
import {
  MemoryAnalyticsRollupRepository,
  MemoryAuthorityDecisionJournal,
  MemoryAuthorityPolicyRepository,
  MemoryBackgroundRunRepository,
  MemoryBlobStore,
  MemoryBlobRefRepository,
  MemoryContextFileRepository,
  MemoryCredentialAuditRepository,
  MemoryDefaultsRepository,
  MemoryDedupRepository,
  MemoryDictionaryRepository,
  MemoryDocumentRepository,
  MemoryEventApiKeyRepository,
  MemoryEventBindingRepository,
  MemoryEventJournalRepository,
  MemoryEventRouteRepository,
  MemoryExternalCredentialRepository,
  MemoryVaultSecretRepository,
  MemoryIdentityClaimRepository,
  MemoryJobRepository,
  MemoryMaintenanceAuditRepository,
  MemoryFactRepository,
  MemoryIndexRepository,
  MemoryPluginAuditRepository,
  MemoryPluginLockRepository,
  MemoryQuestionRepository,
  MemorySecurityAuditRepository,
  MemoryEgressRequestLogRepository,
  MemoryMcpRegistryRepository,
  MemoryPackRepository,
  MemoryPipelineRepository,
  MemoryPipelineRunRepository,
  MemoryProfileRepository,
  MemoryProjectPipelineRepository,
  MemoryProjectRepository,
  MemoryProtectedPathsRepository,
  MemoryScheduleRepository,
  MemorySecretPatternRepository,
  MemoryServiceKeyRepository,
  MemorySessionRepository,
  MemorySettingsRepository,
  MemorySkillBundleRepository,
  MemorySkillRepository,
  MemorySSHKeyRepository,
  MemoryWebhookDeliveryRepository,
  MemoryWebhookRepository,
  MemoryWorktreeRepository,
  MemoryPendingApprovalRepository,
  MemoryTimerRepository,
  MemoryTimerFiringRepository,
} from '../memory/index.js';

/**
 * Контрактный прогон in-memory реализаций портов (ADR-096, W2.2) — те же
 * `describeXxxRepository`, что и `contract/file.test.ts`. Общие проверки обязаны
 * проходить на обеих реализациях; файловые детали (tmp-каталоги, права,
 * атомарность) в общие функции не входят.
 */
describe('контрактные тесты in-memory реализаций портов', () => {
  describeSessionRepository('MemorySessionRepository → SessionRepository', async () => ({
    repo: new MemorySessionRepository(),
  }));
  describeSessionSearchContract('MemorySessionRepository → SessionRepository.searchMessages', async () => ({
    repo: new MemorySessionRepository(),
  }));

  describeProjectRepository('MemoryProjectRepository → ProjectRepository', async () => ({
    repo: new MemoryProjectRepository(),
  }));

  describeProfileRepository('MemoryProfileRepository → ProfileRepository', async () => ({
    repo: new MemoryProfileRepository(),
  }));

  describeSettingsRepository('MemorySettingsRepository → SettingsRepository', async () => ({
    repo: new MemorySettingsRepository(),
  }));

  describeEventBindingRepository('MemoryEventBindingRepository → EventBindingRepository', async () => ({
    repo: new MemoryEventBindingRepository(),
  }));

  describeEventRouteRepository('MemoryEventRouteRepository → EventRouteRepository', async () => ({
    repo: new MemoryEventRouteRepository(),
  }));

  describeEventJournalRepository('MemoryEventJournalRepository → EventJournalRepository', async () => ({
    repo: new MemoryEventJournalRepository(),
  }));

  describeEventApiKeyRepository('MemoryEventApiKeyRepository → EventApiKeyRepository', async () => ({
    repo: new MemoryEventApiKeyRepository(),
  }));

  describeIdentityClaimRepository('MemoryIdentityClaimRepository → IdentityClaimRepository', async () => ({
    repo: new MemoryIdentityClaimRepository(),
  }));

  describeDedupRepository('MemoryDedupRepository → DedupRepository', async () => ({
    repo: new MemoryDedupRepository(),
  }));

  describeScheduleRepository('MemoryScheduleRepository → ScheduleRepository', async () => ({
    repo: new MemoryScheduleRepository(),
  }));

  describeJobRepository('MemoryJobRepository → JobRepository', async () => ({
    repo: new MemoryJobRepository(),
  }));

  describeMaintenanceAuditRepository(
    'MemoryMaintenanceAuditRepository → MaintenanceAuditRepository',
    async () => ({ repo: new MemoryMaintenanceAuditRepository() }),
  );

  describePluginAuditRepository(
    'MemoryPluginAuditRepository → PluginAuditRepository',
    async () => ({ repo: new MemoryPluginAuditRepository() }),
  );

  describePluginLockRepository(
    'MemoryPluginLockRepository → PluginLockRepository',
    async () => ({ repo: new MemoryPluginLockRepository() }),
  );

  // ADR-106: порты Authority-слоя (политика инстанса + журнал решений).
  describeAuthorityPolicyRepository(
    'MemoryAuthorityPolicyRepository → AuthorityPolicyRepository',
    async () => ({ repo: new MemoryAuthorityPolicyRepository() }),
  );

  describeAuthorityDecisionJournal(
    'MemoryAuthorityDecisionJournal → AuthorityDecisionJournal',
    async () => ({ repo: new MemoryAuthorityDecisionJournal() }),
  );

  describeSecurityAuditRepository(
    'MemorySecurityAuditRepository → SecurityAuditRepository',
    async () => ({ repo: new MemorySecurityAuditRepository() }),
  );

  describeEgressRequestLogRepository(
    'MemoryEgressRequestLogRepository → EgressRequestLogRepository',
    async () => ({ repo: new MemoryEgressRequestLogRepository() }),
  );

  describeAnalyticsRollupRepository(
    'MemoryAnalyticsRollupRepository → AnalyticsRollupRepository',
    async () => ({ repo: new MemoryAnalyticsRollupRepository() }),
  );

  describeServiceKeyRepository('MemoryServiceKeyRepository → ServiceKeyRepository', async () => ({
    repo: new MemoryServiceKeyRepository(),
  }));

  describeSSHKeyRepository('MemorySSHKeyRepository → SSHKeyRepository', async () => ({
    repo: new MemorySSHKeyRepository(),
  }));

  // PROP-145 (фаза 5a): тот же порт ключей, но с портом секретов — материал
  // живёт в vault, в записи остаётся ссылка `secretRef`.
  describeSshKeyVaultRepository(
    'MemorySSHKeyRepository + MemoryVaultSecretRepository → материал в vault',
    async () => {
      const secrets = new MemoryVaultSecretRepository();
      return { repo: new MemorySSHKeyRepository(secrets), secrets };
    },
  );

  describeWebhookRepository('MemoryWebhookRepository → WebhookRepository', async () => ({
    repo: new MemoryWebhookRepository(),
  }));

  describeWebhookDeliveryRepository('MemoryWebhookDeliveryRepository → WebhookDeliveryRepository', async () => ({
    repo: new MemoryWebhookDeliveryRepository(),
  }));

  // ADR-105 (Ф1): внешние доступы (OAuth-креды к коннекторам).
  describeExternalCredentialRepository(
    'MemoryExternalCredentialRepository → ExternalCredentialRepository',
    async () => ({ repo: new MemoryExternalCredentialRepository() }),
  );

  // PROP-145 (шаг 1a): единый слой секретов (vault) — карта `(scope, scopeId, id)`;
  // ключ шифрования эфемерный, поэтому материалы для ротации — любые валидные.
  describeVaultSecretRepository(
    'MemoryVaultSecretRepository → VaultSecretRepository',
    async () => ({
      repo: new MemoryVaultSecretRepository(),
      rotateKeys: {
        oldKey: Buffer.alloc(32, 3).toString('base64'),
        newKey: Buffer.alloc(32, 5).toString('base64'),
      },
    }),
  );

  // ADR-105 (Ф4): журнал операций со слоем доступов.
  describeCredentialAuditRepository(
    'MemoryCredentialAuditRepository → CredentialAuditRepository',
    async () => ({ repo: new MemoryCredentialAuditRepository() }),
  );

  describeMcpRegistryRepository('MemoryMcpRegistryRepository → McpRegistryRepository', async () => ({
    repo: new MemoryMcpRegistryRepository(),
  }));

  describeSkillRepository('MemorySkillRepository → SkillRepository', async () => ({
    repo: new MemorySkillRepository(),
  }));

  describeSkillBundleRepository('MemorySkillBundleRepository → SkillBundleRepository', async () => ({
    repo: new MemorySkillBundleRepository(),
  }));

  describeDictionaryRepository('MemoryDictionaryRepository → DictionaryRepository', async () => ({
    repo: new MemoryDictionaryRepository(),
  }));

  // ADR-096 (W2.4): конфигурационные словари (провайдеры/модели/агенты).
  describeDocumentRepository<{ name: string; enabled: boolean }>(
    'MemoryDocumentRepository → DocumentRepository',
    async () => ({ repo: new MemoryDocumentRepository<{ name: string; enabled: boolean }>() }),
    (key) => ({ name: key, enabled: true }),
  );

  describeContextFileRepository('MemoryContextFileRepository → ContextFileRepository', async () => ({
    repo: new MemoryContextFileRepository(),
  }));

  describeSecretPatternRepository('MemorySecretPatternRepository → SecretPatternRepository', async () => ({
    repo: new MemorySecretPatternRepository(),
  }));

  describeProtectedPathsRepository('MemoryProtectedPathsRepository → ProtectedPathsRepository', async () => ({
    repo: new MemoryProtectedPathsRepository(),
  }));

  describeBlobStore('MemoryBlobStore → BlobStore', async () => ({
    repo: new MemoryBlobStore(),
  }));

  // ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища.
  describeBlobRefRepository('MemoryBlobRefRepository → BlobRefRepository', async () => ({
    repo: new MemoryBlobRefRepository(),
  }));

  describeDefaultsRepository('MemoryDefaultsRepository → DefaultsRepository', async () => ({
    repo: new MemoryDefaultsRepository(),
  }));

  // ADR-051/ADR-100: пайплайны (определения + экземпляры).
  describePipelineRepository('MemoryPipelineRepository → PipelineRepository', async () => ({
    repo: new MemoryPipelineRepository(),
  }));

  // ADR-086 §5: реестр установок пакетов расширений.
  describePackRepository('MemoryPackRepository → PackRepository', async () => ({
    repo: new MemoryPackRepository(),
  }));

  // ADR-101: спецификации пайплайнов (черновик + опубликованные версии).
  describeProjectPipelineRepository(
    'MemoryProjectPipelineRepository → ProjectPipelineRepository',
    async () => ({
      repo: new MemoryProjectPipelineRepository(),
    }),
  );

  // ADR-101: прогоны пайплайнов и журнал выполнения (append-only).
  describePipelineRunRepository('MemoryPipelineRunRepository → PipelineRunRepository', async () => ({
    repo: new MemoryPipelineRunRepository(),
    pipelines: new MemoryProjectPipelineRepository(),
  }));

  // PROP-047 §2.1 (предпосылка A): порты памяти — факты и индексы с чанками.
  describeMemoryFactRepository('MemoryFactRepository → MemoryFactRepository', async () => ({
    repo: new MemoryFactRepository(),
  }));

  describeMemoryIndexRepository('MemoryIndexRepository → MemoryIndexRepository', async () => ({
    repo: new MemoryIndexRepository(),
  }));

  // Этап 1 roadmap 0.13 (блок 1.3): вопросы пользователю.
  describeQuestionRepository('MemoryQuestionRepository → QuestionRepository', async () => ({
    repo: new MemoryQuestionRepository(),
  }));

  // Этап 1 roadmap 0.13 (блок 1.2): реестр фоновых прогонов.
  describeBackgroundRunRepository(
    'MemoryBackgroundRunRepository → BackgroundRunRepository',
    async () => ({ repo: new MemoryBackgroundRunRepository() }),
  );

  // Этап 1 roadmap 0.13 (блок 1.4): инвентарь worktree.
  describeWorktreeRepository('MemoryWorktreeRepository → WorktreeRepository', async () => ({
    repo: new MemoryWorktreeRepository(),
  }));

  // ADR-029: ожидания подтверждения прав (отдельный стор).
  describePendingApprovalRepository(
    'MemoryPendingApprovalRepository → PendingApprovalRepository',
    async () => ({ repo: new MemoryPendingApprovalRepository() }),
  );

  // PROP-141 (Часть B): реестр таймеров/будильников и история срабатываний.
  describeTimerRepository('MemoryTimerRepository → TimerRepository', async () => ({
    repo: new MemoryTimerRepository(),
  }));

  describeTimerFiringRepository(
    'MemoryTimerFiringRepository → TimerFiringRepository',
    async () => ({ repo: new MemoryTimerFiringRepository() }),
  );
});

/** Специфика memory-реализаций: изоляция экземпляров и замороженные дефолты. */
describe('memory-реализации: изоляция экземпляров', () => {
  it('два репозитория сессий не делят данные', async () => {
    const a = new MemorySessionRepository();
    const b = new MemorySessionRepository();
    await a.save({ id: 's1' } as never);
    expect(await b.load('s1')).toBeNull();
    expect(await b.list()).toEqual([]);
    expect(await a.exists('s1')).toBe(true);
  });

  it('два репозитория настроек не делят данные', async () => {
    const a = new MemorySettingsRepository();
    const b = new MemorySettingsRepository();
    await a.setWorkspace('/ws-a');
    expect(await b.getWorkspace()).toBeUndefined();
  });

  it('два репозитория webhooks не делят данные', async () => {
    const a = new MemoryWebhookRepository();
    const b = new MemoryWebhookRepository();
    await a.create({ label: 'hook', url: 'https://example.com/hook' }, 'admin');
    expect(await b.list()).toEqual([]);
  });

  it('данные клонируются: мутация возвращённого объекта не влияет на стор', async () => {
    const repo = new MemorySessionRepository();
    await repo.save({ id: 's1', title: 'original' } as never);
    const loaded = await repo.load('s1');
    (loaded as { title?: string }).title = 'mutated';
    expect((await repo.load('s1'))?.title).toBe('original');
  });

  it('два репозитория пайплайнов не делят данные', async () => {
    const a = new MemoryPipelineRepository();
    const b = new MemoryPipelineRepository();
    await a.saveDefinition({
      id: 'p1',
      name: 'p1',
      steps: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(await b.listDefinitions()).toEqual([]);
    expect(await b.getDefinition('p1')).toBeNull();
  });

  it('два реестра пакетов не делят данные', async () => {
    const a = new MemoryPackRepository();
    const b = new MemoryPackRepository();
    await a.save({
      name: 'pack',
      version: '1.0.0',
      kind: 'pack',
      status: 'active',
      requiresApproval: false,
      provides: { agents: [], skills: [], mcp: [], pipelines: [] },
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(await b.list()).toEqual([]);
    expect(await b.get('pack')).toBeNull();
  });
});
