/**
 * Контрактный suite портов хранения (ADR-096, W2.1).
 *
 * Каждая функция `describeXxxRepository(name, make)` — компактный «паспорт»
 * порта: ключевые операции (создание/чтение/список/удаление/идемпотентность) и
 * инварианты, обязательные для ЛЮБОЙ реализации (`delete` отсутствующего — не
 * ошибка; `list` на пустом — `[]`; порядок сортировки; уникальность label).
 * Тот же набор позже прогоняется на memory/БД-реализациях.
 *
 * `make()` возвращает готовую реализацию и опциональный `dispose`.
 */

export { describeSessionRepository } from './principals.js';
// Поиск по истории сессии (`SessionRepository.searchMessages`) — контракт порта.
export { describeSessionSearchContract } from './session-search.contract.js';
export { describeProjectRepository } from './principals.js';
export { describeProfileRepository } from './principals.js';
export { describeSettingsRepository } from './principals.js';

export { describeEventBindingRepository } from './events.js';
export { describeEventRouteRepository } from './events.js';
export { describeEventJournalRepository } from './events.js';
export { describeEventApiKeyRepository } from './events.js';
export { describeIdentityClaimRepository } from './events.js';
export { describeDedupRepository } from './events.js';

export { describeScheduleRepository } from './scheduler.js';
export { describeJobRepository } from './scheduler.js';
export { describeMaintenanceAuditRepository } from './maintenance.js';
// ADR-090: журнал аудита плагинов (отдельный порт).
export { describePluginAuditRepository } from './plugin-audit-repository.contract.js';
// PROP-068 §4.4 / ADR-090: lock-файл плагинов.
export { describePluginLockRepository } from './plugin-lock-repository.contract.js';
// ADR-106: порты Authority-слоя (политика инстанса + журнал решений).
export {
  describeAuthorityPolicyRepository,
  describeAuthorityDecisionJournal,
} from './authority-policy-repository.contract.js';
export {
  describeSecurityAuditRepository,
  describeEgressRequestLogRepository,
} from './audit.js';
export { describeAnalyticsRollupRepository } from './analytics.js';

export { describeServiceKeyRepository } from './secrets.js';
export { describeSSHKeyRepository } from './secrets.js';
// PROP-145 (фаза 5a): SSH-ключи с портом секретов — материал в vault, в записи
// `secretRef` (паспорт связки «порт ключей + порт секретов»).
export { describeSshKeyVaultRepository } from './ssh-key-vault.contract.js';
export type { SshKeyVaultRepository } from './ssh-key-vault.contract.js';
export { describeWebhookRepository } from './secrets.js';
export { describeWebhookDeliveryRepository } from './secrets.js';
// ADR-105 (Ф1): внешние доступы (OAuth-креды к коннекторам).
export { describeExternalCredentialRepository } from './external-credential-repository.contract.js';
// ADR-105 (Ф4): журнал операций со слоем доступов (append-only).
export { describeCredentialAuditRepository } from './credential-audit-repository.contract.js';
// PROP-145 (шаг 1a): единый слой секретов (vault) — скоуп в ключе.
export { describeVaultSecretRepository } from './vault-secret-repository.contract.js';

export { describeMcpRegistryRepository } from './content.js';
// ADR-116: порт скиллов больше не отдаёт файловых путей (listFiles вместо root).
export { describeSkillRepository } from './skill-repository.contract.js';
export { describeSkillBundleRepository } from './content.js';
export { describeDictionaryRepository } from './content.js';
export { describeDocumentRepository } from './content.js';
export { describeContextFileRepository } from './content.js';
export { describeSecretPatternRepository } from './content.js';
export { describeProtectedPathsRepository } from './content.js';

export { describeBlobStore } from './misc.js';
export { describeDefaultsRepository } from './misc.js';

// ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища (дедуп/GC).
export { describeBlobRefRepository } from './blob-ref-repository.contract.js';

// ADR-051/ADR-100 (пайплайны) и ADR-086 §5 (реестр установок пакетов).
export { describePipelineRepository } from './pipeline-repository.contract.js';
export { describePackRepository } from './pack-repository.contract.js';

// ADR-101 (Pipeline Engine): спецификации пайплайнов, прогоны и журнал выполнения.
export { describeProjectPipelineRepository } from './project-pipeline-repository.contract.js';
export { describePipelineRunRepository } from './pipeline-run-repository.contract.js';

// PROP-047 §2.1 (предпосылка A): порты памяти — факты и индексы с чанками.
export { describeMemoryFactRepository, describeMemoryIndexRepository } from './memory.js';

// Этап 1 roadmap 0.13: вопросы пользователю (блок 1.3) и единый реестр
// фоновых прогонов (блок 1.2).
export { describeQuestionRepository } from './question-repository.contract.js';
export { describeBackgroundRunRepository } from './background-run-repository.contract.js';

// Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree (ADR-114).
export { describeWorktreeRepository } from './worktree-repository.contract.js';

// ADR-029: ожидания подтверждения прав (отдельный стор).
export { describePendingApprovalRepository } from './pending-approval-repository.contract.js';

// PROP-141 (Часть B): таймеры/будильники и история их срабатываний.
export {
  describeTimerRepository,
  describeTimerFiringRepository,
} from './timer-repository.contract.js';

export { createTmpDir, makeSession, makeMessage, makeProject, makeProfile } from './helpers.js';
