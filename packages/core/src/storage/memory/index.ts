/**
 * Barrel in-memory реализаций портов хранения (ADR-096, шаг W2.2).
 *
 * Второй backend за единым слоем хранения (после файлового): чистая реализация
 * без модулей ФС (`fs`/`path`), состояние — в памяти процесса. Используется в
 * тестах (контрактный suite) и будущим режимом `storage.backend: 'memory'`.
 */

export { MemorySessionRepository, MemoryProjectRepository, MemoryProfileRepository } from './sessions.js';

export {
  MemorySettingsRepository,
  MemoryDefaultsRepository,
  MemorySecretPatternRepository,
  MemoryProtectedPathsRepository,
  MemoryDictionaryRepository,
} from './settings.js';

export {
  MemoryEventBindingRepository,
  MemoryEventRouteRepository,
  MemoryEventJournalRepository,
  MemoryEventApiKeyRepository,
  MemoryIdentityClaimRepository,
  MemoryDedupRepository,
  MemoryMcpRegistryRepository,
  MemoryServiceKeyRepository,
} from './events.js';

export { MemoryWebhookRepository, MemoryWebhookDeliveryRepository } from './webhooks.js';
// ADR-105 (Ф1): внешние доступы (OAuth-креды к коннекторам).
export { MemoryExternalCredentialRepository } from './external-credentials.js';
// ADR-105 (Ф4): журнал операций со слоем доступов (append-only).
export { MemoryCredentialAuditRepository } from './credential-audit.js';
// PROP-145 (шаг 1a): единый слой секретов (vault) — in-memory реализация.
export { MemoryVaultSecretRepository } from './vault-secrets.js';

export { MemoryScheduleRepository, MemoryJobRepository } from './scheduler.js';

export { MemoryMaintenanceAuditRepository } from './audit.js';
// ADR-090: журнал аудита плагинов (отдельный порт, не security-аудит).
export { MemoryPluginAuditRepository } from './plugin-audit.js';
// PROP-068 §4.4 / ADR-090: lock-файл плагинов.
export { MemoryPluginLockRepository } from './plugin-lock.js';
export { MemorySecurityAuditRepository, MemoryEgressRequestLogRepository } from './security-audit.js';
// ADR-106: порты Authority-слоя (политика инстанса + журнал решений).
export { MemoryAuthorityPolicyRepository } from './authority-policy.js';
export { MemoryAuthorityDecisionJournal } from './authority-decision-journal.js';
export { MemoryAnalyticsRollupRepository } from './analytics-rollup.js';

export {
  MemorySkillRepository,
  MemorySkillBundleRepository,
  MemoryContextFileRepository,
  MemoryBlobStore,
  MemorySSHKeyRepository,
  // ADR-051/ADR-100 + ADR-086 §5: пайплайны и реестр установок пакетов.
  MemoryPipelineRepository,
  MemoryPackRepository,
} from './content.js';

// ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища (дедуп/GC).
export { MemoryBlobRefRepository } from './blob-refs.js';

// ADR-101 (Pipeline Engine): спецификации пайплайнов, прогоны и журнал выполнения.
export { MemoryProjectPipelineRepository, MemoryPipelineRunRepository } from './pipelines.js';

// ADR-096 (W2.4): конфигурационные словари (провайдеры/модели/агенты) — общий generic-порт.
export { MemoryDocumentRepository } from './document-repository.js';

// PROP-047 §2.1 (предпосылка A): порты памяти — факты и индексы с чанками.
export { MemoryFactRepository } from './facts.js';
export { MemoryIndexRepository } from './indexes.js';

// Этап 1 roadmap 0.13: вопросы пользователю (блок 1.3) и единый реестр
// фоновых прогонов (блок 1.2).
export { MemoryQuestionRepository } from './questions.js';
export { MemoryBackgroundRunRepository } from './background-runs.js';
// Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree (ADR-114).
export { MemoryWorktreeRepository } from './worktrees.js';
// ADR-029: ожидания подтверждения прав (отдельный стор, не документ сессии).
export { MemoryPendingApprovalRepository } from './pending-approvals.js';
// PROP-141 (Часть B): реестр таймеров/будильников и история их срабатываний.
export { MemoryTimerRepository, MemoryTimerFiringRepository } from './timers.js';
// PROP-154 (Ф2): per-user настройки UI (закреплённые сессии/избранные проекты/сортировка дерева).
export { MemoryUserSettingsRepository } from './user-settings.js';
