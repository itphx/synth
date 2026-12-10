/**
 * StorageContext — единая точка сборки слоя хранения (ADR-096, шаг W2.3).
 *
 * Делает шов реальным: домен (composition root — `server/app/deps.ts`,
 * `backend/app/deps.ts`) получает порты из одного места, а не собирает
 * конкретные классы по-отдельности. Сейчас доступны два backend'а:
 *   - `file`   — файловые реализации (JSON + атомарная запись, ADR-005);
 *   - `memory` — in-memory реализации (герметичные тесты, без ФС).
 *
 * Каждый вызов фабрики создаёт **новые** экземпляры (никаких модульных
 * синглтонов) — это важно для герметичных тестов.
 */

import { join } from 'node:path';
import type { AgentDefinition, ModelConfig, ModelGroup, PostgresSslMode, PostgresStorageConfig, ProviderConfig, SecurityTlsConfig, SynthConfig, TlsRuntimeSettings } from '@itphx/synth-shared';
import {
  DEFAULT_POSTGRES_STARTUP_WAIT_MS,
  normalizePostgresSslMode,
  readTlsRuntimeSettings,
  resolveDeprecatedDegradedMode,
  resolvePostgresConfig,
  resolvePostgresPassword,
  resolveSecretKey,
  resolveStorageBackend,
  resolveStorageFallbackDir,
  resolveStorageRecovery,
} from '@itphx/synth-shared';
import { STORAGE_UNAVAILABLE_EXIT_CODE } from '../server/restart.js';
import { MODEL_REMOVALS_SUBDIR, type RemovedModelRecord } from './model-removals.js';
import type {
  AnalyticsRollupRepository,
  AuthorityDecisionJournal,
  AuthorityPolicyRepository,
  BackgroundRunRepository,
  BlobRefRepository,
  BlobStore,
  ContextFileRepository,
  DedupRepository,
  DefaultsRepository,
  DictionaryRepository,
  DocumentRepository,
  EventApiKeyRepository,
  EventBindingRepository,
  EventJournalRepository,
  EventRouteRepository,
  ExternalCredentialRepository,
  CredentialAuditRepository,
  IdentityClaimRepository,
  JobRepository,
  MaintenanceAuditRepository,
  PluginAuditRepository,
  PluginLockRepository,
  QuestionRepository,
  SecurityAuditRepository,
  EgressRequestLogRepository,
  McpRegistryRepository,
  MemoryFactRepository,
  MemoryIndexRepository,
  PackRepository,
  PendingApprovalRepository,
  PipelineRepository,
  PipelineRunRepository,
  ProfileRepository,
  ProjectPipelineRepository,
  ProjectRepository,
  ProtectedPathsRepository,
  ScheduleRepository,
  SecretPatternRepository,
  ServiceKeyRepository,
  SessionRepository,
  SettingsRepository,
  SkillBundleRepository,
  SkillRepository,
  SSHKeyRepository,
  TimerFiringRepository,
  TimerRepository,
  // PROP-145 (шаг 1a): единый слой секретов (vault).
  VaultSecretRepository,
  WebhookDeliveryRepository,
  WebhookRepository,
  WorktreeRepository,
  // PROP-154 (Ф2): per-user настройки UI.
  UserSettingsRepository,
} from './ports/index.js';

// ── Файловые реализации ────────────────────────────────────────────────
import { FileStore } from './file-store.js';
import { JsonStore } from './json-store.js';
import { ProjectStore } from './project-store.js';
import { FileProfileStore } from './profile-store.js';
import { RuntimeSettingsStore } from './runtime-settings.js';
import { DefaultsStore } from './defaults-store.js';
import { SecretPatternStore } from '../engine/gateway/secret-pattern-store.js';
import type { SecretPattern } from '../engine/gateway/secret-pattern-store.js';
import { DEFAULT_PATTERNS } from '../engine/gateway/secret-detector.js';
import { ProtectedPathsStore } from '../engine/security/protected-paths-store.js';
import { loadProtectedPaths } from '../engine/security/protected-paths.js';
import type { ProtectedPathsPolicy } from '../engine/security/protected-paths.js';
import { DictionaryStore } from '../engine/router/dictionary-store.js';
import { McpRegistryStore } from './mcp-registry-store.js';
import { ServiceApiKeyStore } from './service-api-key-store.js';
import { EventApiKeyStore } from './event-api-key-store.js';
import { EventBindingStore } from './event-binding-store.js';
import { EventJournalStore } from './event-journal-store.js';
import { RouteRuleStore } from './route-rule-store.js';
import { IdentityClaimStore } from './identity-claim-store.js';
import { WebhookStore } from './webhook-store.js';
import { WebhookDeliveryStore } from './webhook-delivery-store.js';
import { ScheduleStore } from './schedule-store.js';
import { JobStore } from './job-store.js';
import { MaintenanceAuditStore } from './maintenance-audit-store.js';
import { FilePluginAuditStore } from './file-plugin-audit-store.js';
import { FilePluginLockStore, defaultPluginLockPath } from './file-plugin-lock-store.js';
import { SecurityAuditStore } from './security-audit-store.js';
// ADR-105 (Ф1): внешние доступы (OAuth-креды к коннекторам) —
// `{dataDir}/secrets/oauth/credentials.json` (в `secrets/` — чтобы обычный
// бэкап без `--with-secrets` их не захватывал, ADR-105 §10).
import { ExternalCredentialStore } from './external-credential-store.js';
// PROP-145 (шаг 1a): единый слой секретов (vault) — шардинг по скоупу
// (`{dataDir}/vault/instance.json`, `{dataDir}/vault/project/<id>.json`).
import { VaultSecretStore } from './vault-secret-store.js';
// ADR-105 (Ф4): журнал операций со слоем доступов — `{dataDir}/audit/credentials.jsonl`.
import { FileCredentialAuditStore } from './file-credential-audit-store.js';
import { FileAuthorityPolicyStore } from './file-authority-policy-store.js';
import { FileAuthorityDecisionJournal } from './file-authority-decision-journal.js';
import { applyStartupProxyConfig } from '../security/proxy-startup.js';
import { EgressRequestLogStore } from './egress-request-log-store.js';
import { AnalyticsRollupStore } from './analytics-rollup-store.js';
import { FileDedupStore, MemoryDedupStore } from '../engine/events/dedup-store.js';
import { SkillStore } from './skill-store.js';
import { SkillBundleStore } from './skill-bundle-store.js';
import { FilePipelineStore } from './file-pipeline-store.js';
import { FilePackStore } from './file-pack-store.js';
import { FileProjectPipelineStore } from './file-project-pipeline-store.js';
import { FilePipelineRunStore } from './file-pipeline-run-store.js';
// PROP-047 §2.1 (предпосылка A): порты памяти — факты и индексы с чанками.
import { FileMemoryFactStore } from './file-memory-fact-store.js';
import { FileMemoryIndexStore } from './file-memory-index-store.js';
// Этап 1 roadmap 0.13: вопросы пользователю (блок 1.3) и единый реестр
// фоновых прогонов (блок 1.2).
import { FileQuestionStore } from './file-question-store.js';
import { FileBackgroundRunStore } from './file-background-run-store.js';
// Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree (ADR-114).
import { FileWorktreeStore } from './file-worktree-store.js';
// ADR-029: ожидания подтверждения прав — отдельный стор (документ сессии не
// трогается: гонка lost update с точечной записью истории, ADR-118 §4).
import { FilePendingApprovalStore } from './file-pending-approval-store.js';
// PROP-141 (Часть B): реестр таймеров/будильников (`timers.json`) и
// append-only история срабатываний (`timers/firings.jsonl`).
import { FileTimerStore } from './file-timer-store.js';
import { FileTimerFiringStore } from './file-timer-firing-store.js';
// PROP-154 (Ф2): файловый стор per-user настроек UI (`{dataDir}/user-settings/<userId>.json`).
import { FileUserSettingsStore } from './user-settings-store.js';
import { ContextConfig } from '../engine/context/config.js';
import { SSHKeyStore } from './ssh-key-store.js';
import { FileBlobStore } from './file-blob-store.js';
// ADR-115/ADR-116: корень blob-хранилища — `{dataDir}/blobs` (+ переезд логов).
import { blobRootPath, prepareBlobRoot } from './blob-root.js';
// ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища (дедуп/GC).
import { FileBlobRefRepository } from './file-blob-ref-repository.js';
import type { LeaderFactoryOptions, Mutex, MutexFactoryOptions } from './mutex.js';
import type { SchedulerLeader } from '../engine/scheduler/leader.js';
import { setStorageDegradedState } from '../engine/permission/storage-state.js';
// A2 «Живой обрыв связи с БД»: единый шов состояния связи (ошибка пула →
// `disconnected`; восстановление фиксирует фоновая проба).
import { describeStorageError, markDisconnected } from './storage-runtime-state.js';

// ── In-memory реализации ───────────────────────────────────────────────
import {
  MemoryAnalyticsRollupRepository,
  MemoryAuthorityDecisionJournal,
  MemoryAuthorityPolicyRepository,
  MemoryBackgroundRunRepository,
  MemoryBlobStore,
  MemoryBlobRefRepository,
  MemoryContextFileRepository,
  MemoryDefaultsRepository,
  MemoryDictionaryRepository,
  MemoryDocumentRepository,
  MemoryEventApiKeyRepository,
  MemoryEventBindingRepository,
  MemoryEventJournalRepository,
  MemoryEventRouteRepository,
  MemoryExternalCredentialRepository,
  MemoryCredentialAuditRepository,
  MemoryIdentityClaimRepository,
  MemoryJobRepository,
  MemoryMaintenanceAuditRepository,
  MemoryFactRepository as MemoryFactRepositoryImpl,
  MemoryIndexRepository as MemoryIndexRepositoryImpl,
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
  MemoryDedupRepository,
  // PROP-145 (шаг 1a): единый слой секретов (vault) — in-memory реализация.
  MemoryVaultSecretRepository,
  MemoryWorktreeRepository,
  MemoryPendingApprovalRepository,
  MemoryTimerRepository,
  MemoryTimerFiringRepository,
  // PROP-154 (Ф2): per-user настройки UI — in-memory реализация.
  MemoryUserSettingsRepository,
} from './memory/index.js';

/** Физический backend хранения (`storage.backend` в конфиге). */
export type StorageBackendKind = 'file' | 'memory' | 'postgres';

/**
 * ADR-097: backend-специфичные примитивы межпроцессной координации
 * (advisory-локи БД). Предоставляется backend'ом, у которого есть механизм
 * блокировки за пределами общего FS (сейчас — только `postgres`); file/memory
 * `locks` не задают, и домен использует `FileMutex`/`FileLeader` напрямую.
 */
export interface StorageLocks {
  /** Мьютекс для namespaced-имени (PG: session-level advisory-lock). */
  createMutex(options: MutexFactoryOptions): Mutex;
  /** Лидер-выбор планировщика для namespaced-имени (PG: удерживаемый advisory-lock). */
  createLeader(options: LeaderFactoryOptions): SchedulerLeader;
}

/**
 * ADR-097/ADR-091: снимок здоровья backend'а хранения — диагностика
 * `synth doctor` и admin-API. Для `postgres` — реальный пробный запрос
 * (`latencyMs`) и версия схемы БД; файловые backend'ы шов не задают.
 */
export interface StorageHealth {
  /** Проба прошла успешно (соединение живо). */
  ok: boolean;
  /** Задержка пробного запроса, мс. */
  latencyMs?: number;
  /** Версия схемы backend'а (postgres: `synth_schema_migrations`); `null` — нет схемы. */
  schemaVersion?: number | null;
  /** Ожидаемая (поддержанная драйвером) версия схемы. */
  expectedSchemaVersion?: number;
  /** Текст ошибки, если проба не удалась. */
  error?: string;
}

/**
 * ADR-097/ADR-092: план/применение миграций схемы **backend'а** (postgres).
 * Отдельный контур от файлового `meta.json` (ADR-092) — версия живёт в БД.
 */
export interface StorageSchemaMigrationResult {
  /** Текущая версия схемы (`null` — таблица миграций/схема отсутствует). */
  current: number | null;
  /** Ожидаемая (целевая) версия. */
  expected: number;
  /** Версии, ожидающие применения (по возрастанию). */
  pending: number[];
  /** Применённые в этом вызове версии (пусто при `dryRun`). */
  applied: number[];
}

/**
 * ADR-097: режим работы со схемой БД при сборке контекста (`postgres`):
 * `apply` (дефолт) — применить недостающие миграции; `assert` — проверить
 * актуальность (fail-closed, DBA-режим); `skip` — не трогать схему
 * (диагностика `synth doctor` и CLI-команды, которые управляют миграциями сами).
 */
export type PostgresSchemaMode = 'apply' | 'assert' | 'skip';

/**
 * ADR-098 (W5): снимок пробного подключения к недоступному backend'у
 * (диагностика деградированного режима — `/api/v2/storage/status`).
 */
export interface StorageBackendProbe {
  /** Соединение установлено. */
  ok: boolean;
  /** Задержка пробного запроса, мс. */
  latencyMs?: number;
  /** Текст ошибки, если соединения нет. */
  error?: string;
}

/**
 * ADR-098 (W5) → A1 «Старт без БД»: деградированный режим хранилища.
 *
 * Возникает **только** в явном режиме восстановления (`synth serve --recovery` /
 * env `SYNTH_STORAGE_RECOVERY=1`, решение владельца 2026-11-29): сервис
 * поднимается на файловом хранилище в `fallbackDir`, **строго read-only**
 * (мутации отклоняются, `503 STORAGE_DEGRADED_READONLY`). Доступ — только
 * администраторам (managed) / единственному владельцу (standalone).
 *
 * Штатный путь при недоступности БД так больше **не** работает (неявный
 * `fallback-file` убран): сборка ждёт БД (`postgres.startupWaitMs`) и падает
 * `StorageUnavailableError` (exit 69), процесс поднимает супервизор.
 *
 * Авто-возврата к БД нет: `StorageContext` замкнут в deps, живая подмена
 * рискованна. Возврат — рестарт после восстановления соединения; проверка
 * соединения — `probe` (`GET /api/v2/storage/status`).
 */
export interface StorageDegradedInfo {
  /** Всегда `true` (маркер состояния). */
  active: true;
  /** Backend, который оказался недоступен. */
  backend: StorageBackendKind;
  /** Каталог файлового контекста (отдельный от dataDir!). */
  fallbackDir: string;
  /** Человекочитаемая причина недоступности backend'а (`recovery-mode` в recovery). */
  reason: string;
  /** Момент входа в режим (ISO). */
  since: string;
  /**
   * A1: режим восстановления включён **явно** (`--recovery`/env). `true` —
   * read-only файловый контекст для диагностики; `false`/не задано — прежнее
   * значение ADR-098 (такой контекст штатно больше не собирается).
   */
  recovery?: boolean;
  /** Пробное подключение к исходному backend'у (для диагностики возврата). */
  probe?: () => Promise<StorageBackendProbe>;
}

/**
 * Собранный слой хранения: домен получает порты (а не конкретные классы).
 * Поле `kind` — какой backend собран (для диагностики/предупреждений).
 */
export interface StorageContext {
  kind: StorageBackendKind;
  /**
   * ADR-098 (W5): сервис работает на файловом фоллбеке, т.к. выбранный backend
   * (`postgres`) недоступен. Задано только в деградированном режиме.
   */
  degraded?: StorageDegradedInfo;
  /**
   * ADR-097: освобождение ресурсов backend'а (пул соединений и т.п.).
   * Опционально: `memory` его не задаёт (ресурсов процесса нет), драйвер БД
   * удерживает соединение в контексте и закрывает его здесь; файловый backend
   * задаёт `close` ради сброса производного файла-кэша меты сессий (в памяти
   * ресурсов нет). Домен зовёт `close()` на graceful shutdown (`synth serve`).
   */
  close?(): Promise<void>;
  /**
   * ADR-097: примитивы координации БД (advisory-локи). Не задано для
   * file/memory — домен тогда использует файловые `FileMutex`/`FileLeader`.
   */
  locks?: StorageLocks;
  /**
   * ADR-097/ADR-091: диагностика backend'а (probe БД + версия схемы). Не задано
   * для file/memory — контур `doctor` тогда работает по файловому каталогу.
   */
  health?(): Promise<StorageHealth>;
  /**
   * ADR-097/ADR-092: миграции схемы backend'а (`postgres`) — план (`dryRun`) или
   * применение. Не задано для file/memory (там `meta.json`/`runMigrations` core).
   */
  schemaMigrations?(opts?: { dryRun?: boolean }): Promise<StorageSchemaMigrationResult>;
  /**
   * ADR-097: удаление схемы backend'а (`postgres`) — `synth uninstall --purge-db`.
   * По умолчанию данные БД не трогаются; вызывается только по явному флагу.
   */
  purgeSchema?(): Promise<void>;
  sessions: SessionRepository;
  projects: ProjectRepository;
  profiles: ProfileRepository;
  settings: SettingsRepository;
  defaults: DefaultsRepository;
  secretPatterns: SecretPatternRepository;
  protectedPaths: ProtectedPathsRepository;
  dictionaries: DictionaryRepository;
  /** Конфигурационные словари (ADR-096, W2.4): `providers`/`models`/`agents`. */
  providers: DocumentRepository<ProviderConfig>;
  models: DocumentRepository<ModelConfig>;
  agents: DocumentRepository<AgentDefinition>;
  /**
   * ADR-156: модель-группы (балансиры «одна логическая модель — несколько
   * пар `provider+model`») — документы под ключом-id: файловый backend
   * `{dataDir}/model-groups/<id>.json`, PostgreSQL — `documents(kind='model-group')`
   * (новая DDL не нужна: `kind` — свободный текст, `documents` уже принимает
   * любые виды документов).
   */
  modelGroups: DocumentRepository<ModelGroup>;
  /**
   * Tombstone удалённых моделей (`storage/model-removals.ts`): синхронизация
   * каталога (`POST /models/fetch`) не воссоздаёт удалённое вручную.
   */
  modelRemovals: DocumentRepository<RemovedModelRecord>;
  mcpRegistry: McpRegistryRepository;
  serviceKeys: ServiceKeyRepository;
  eventApiKeys: EventApiKeyRepository;
  eventBindings: EventBindingRepository;
  eventRoutes: EventRouteRepository;
  eventJournal: EventJournalRepository;
  identityClaims: IdentityClaimRepository;
  webhooks: WebhookRepository;
  webhookDeliveries: WebhookDeliveryRepository;
  schedules: ScheduleRepository;
  jobs: JobRepository;
  maintenanceAudit: MaintenanceAuditRepository;
  /**
   * ADR-090: журнал аудита плагинов (append-only). Отдельный порт, а не
   * расширение `securityAudit`: семантика «событие расширения» ≠ «изменение
   * политики».
   */
  pluginAudit: PluginAuditRepository;
  /**
   * PROP-068 §4.4 / ADR-090: lock-файл плагинов (`plugins.lock.json`) —
   * **источник истины** для update/uninstall (провенанс: источник, pin,
   * content-hash, доверие, вердикт скана).
   */
  pluginLock: PluginLockRepository;
  /** Аудит изменений egress/security-политик (append-only). */
  securityAudit: SecurityAuditRepository;
  /** Журнал внешних запросов (append-only, retention-прунер). */
  egressRequests: EgressRequestLogRepository;
  /** ADR-102: пред-агрегированные суточные роллапы аналитики. */
  analyticsRollups: AnalyticsRollupRepository;
  dedup: DedupRepository;
  skills: SkillRepository;
  skillBundles: SkillBundleRepository;
  contextFiles: ContextFileRepository;
  sshKeys: SSHKeyRepository;
  /**
   * ADR-105 (Ф1): внешние доступы к коннекторам (OAuth-креды). Порт хранит
   * метаданные и зашифрованные токены; plaintext наружу не отдаётся.
   */
  externalCredentials: ExternalCredentialRepository;
  /**
   * PROP-145 (шаг 1a): **единый слой секретов** (vault) — запись с материалом
   * (`enc:v1:…`/`hash:sha256:…`), видом (`kind`) и скоупом `instance | project`.
   * Порт отдаёт наружу только метаданные с маской; значение — только
   * `reveal()` для потребителя. Реализовано файловым шардингом по скоупу
   * (`{dataDir}/vault/{instance.json,project/<id>.json}`) и in-memory; PG-порт —
   * шаг 1b.
   */
  secrets: VaultSecretRepository;
  /**
   * ADR-105 (Ф4): append-only журнал операций со слоем доступов
   * (`issue`/`refresh`/`revoke`/`bind`/`use`). Секретов и id сессий/
   * пользователей в записях нет — только id доступа, провайдер, операция и
   * исход.
   */
  credentialAudit: CredentialAuditRepository;
  blobs: BlobStore;
  /**
   * ADR-115/ADR-116: учёт ссылок на объекты blob-хранилища. Байты лежат на
   * томе (`blobs`), а ссылки — в общем хранилище: по ним дедуп (по
   * содержимому) и детерминированный GC (ссылок не осталось → объект можно
   * удалять).
   */
  blobRefs: BlobRefRepository;
  /** ADR-051/ADR-100: определения и экземпляры пайплайнов. */
  pipelines: PipelineRepository;
  /** ADR-086 §5: реестр установок пакетов расширений. */
  packs: PackRepository;
  /**
   * ADR-101: спецификации пайплайнов (черновик + опубликованные версии).
   * Не путать с `pipelines` выше — legacy-декларации ADR-100 (заменяются на Э3).
   */
  projectPipelines: ProjectPipelineRepository;
  /** ADR-101: прогоны пайплайнов и журнал выполнения (append-only). */
  pipelineRuns: PipelineRunRepository;
  /**
   * ADR-106 Ф0: политика полномочий инстанса (потолок инстанса). Реализована
   * файловым/ин-памяти/драйвером PostgreSQL (`authority_policy`, миграция 014).
   */
  authorityPolicy?: AuthorityPolicyRepository;
  /**
   * ADR-106 Ф1: append-only журнал решений Authority-слоя
   * (`{dataDir}/audit/authority.jsonl`; PostgreSQL — `authority_decisions`).
   */
  authorityDecisions?: AuthorityDecisionJournal;
  /**
   * PROP-047 §2.1 (предпосылка A): факты памяти — утверждения с провенансом и
   * жизненным циклом (`candidate`/`active`/`superseded`/`retracted`).
   * Реализовано файловым (`{dataDir}/memory/facts.json`), in-memory и
   * драйвером PostgreSQL (`memory_facts`, миграция 017).
   */
  memoryFacts: MemoryFactRepository;
  /**
   * PROP-047 §2.1 (предпосылка A): индексы памяти и их чанки (корпус для
   * retrieval). Реализовано файловым (`{dataDir}/memory/indexes.json` +
   * `memory/chunks/<id>/g<generation>.json`), in-memory и драйвером PostgreSQL
   * (`memory_indexes`/`memory_chunks`, миграция 017).
   */
  memoryIndexes: MemoryIndexRepository;
  /**
   * Этап 1 roadmap 0.13 (блок 1.3): персистентные вопросы пользователю
   * (`ask_user`). Реализовано файловым (`{dataDir}/questions.json`),
   * in-memory и драйвером PostgreSQL (`questions`, миграция 021).
   */
  questions: QuestionRepository;
  /**
   * Этап 1 roadmap 0.13 (блок 1.2): единый реестр фоновых прогонов —
   * фоновые саб-агенты (PROP-096) и шелл-процессы (PROP-097). Реализовано
   * файловым (`{dataDir}/processes/registry.json`), in-memory и драйвером
   * PostgreSQL (`background_runs`, миграция 021).
   */
  backgroundRuns: BackgroundRunRepository;
  /**
   * Этап 1 roadmap 0.13 (блок 1.4): инвентарь git-worktree — per-session
   * рабочий каталог (ADR-114). Реализовано файловым
   * (`{dataDir}/worktrees.json`), in-memory и драйвером PostgreSQL
   * (`documents`, `kind='worktree'` — без новой миграции).
   */
  worktrees: WorktreeRepository;
  /**
   * ADR-029: ожидания подтверждения прав — **отдельный стор**, а не поле
   * документа сессии: запись в документ сессии — полная перезапись истории,
   * а результаты параллельных тулов пишутся точечно (`appendMessage`,
   * ADR-118) → полная запись затирала бы их (гонка lost update).
   * Реализовано файловым (`{dataDir}/pending-approvals.json`), in-memory и
   * драйвером PostgreSQL (таблица `pending_approvals`).
   */
  pendingApprovals: PendingApprovalRepository;
  /**
   * PROP-141 (Часть B): реестр таймеров/будильников. Реализовано файловым
   * (`{dataDir}/timers.json`), in-memory и драйвером PostgreSQL (таблица
   * `timers`).
   */
  timers: TimerRepository;
  /**
   * PROP-141 (Часть B): append-only история срабатываний таймеров.
   * Реализовано файловым (`{dataDir}/timers/firings.jsonl`), in-memory и
   * драйвером PostgreSQL (таблица `timer_firings`).
   */
  timerFirings: TimerFiringRepository;
  /**
   * PROP-154 (Ф2): per-user настройки UI — закреплённые сессии, избранные
   * проекты и режим сортировки дерева (`{dataDir}/user-settings/<userId>.json`,
   * PG `user_settings`, миграция 049). Запись — только сам пользователь.
   */
  userSettings: UserSettingsRepository;
}

/** Параметры сборки слоя хранения (общие для file/memory). */
export interface StorageContextConfig {
  dataDir: string;
  /** ADR-076: мастер-ключ секретов at-rest (env > config > файл в dataDir). */
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
  /** `events.dedupStore`: 'memory' (дефолт) | 'file'. */
  dedupStore?: 'memory' | 'file';
  /** `scheduler.crossProcessLocks` — сериализация мутаций ScheduleStore. */
  scheduleCrossProcess?: boolean;
  /** Каталог системных словарей (по умолчанию — `dictionaries/` пакета core). */
  systemDictionariesDir?: string;
  /** Корень пользовательских промптов/ролей (по умолчанию `{dataDir}/context`). */
  contextUserDataDir?: string;
  /** `commands.bundlesPath` — каталог instance-bundles (like-for-like с deps). */
  bundlesPath?: string;
  /** Каталог встроенных промптов (`StandaloneConfig.systemPromptsDir`). */
  systemPromptsDir?: string;
  /**
   * ADR-097: параметры PostgreSQL (используются при `kind: 'postgres'`); пароль
   * сюда НЕ входит — отдельное поле `postgresPassword` (инвариант 13).
   */
  postgres?: PostgresStorageConfig;
  /**
   * ADR-099: доверие TLS/CA (`security.tls`) — источник CA/mTLS для
   * `storage.postgres.sslmode=verify-full` (прокидывается драйверу БД).
   */
  security?: { tls?: SecurityTlsConfig };
  /**
   * ADR-099: runtime bootstrap-настройки TLS (`{dataDir}/security-tls.json`) —
   * per-host клиентские профили для БД и исходящих запросов. Читаются до
   * подключения к PostgreSQL.
   */
  tlsRuntime?: TlsRuntimeSettings;
  /** ADR-097: пароль PostgreSQL (env/файл, не config.yaml). */
  postgresPassword?: string;
  /** ADR-097: режим работы со схемой БД при сборке (см. `PostgresSchemaMode`). */
  postgresSchemaMode?: PostgresSchemaMode;
  /**
   * ADR-098 (задел W5) — **устарело** (A1 «Старт без БД», решение владельца
   * 2026-11-29). Неявный `fallback-file` из штатного пути убран: поле
   * сохранено только для совместимости вызовов и **игнорируется** — при явно
   * заданном значении (`fallback-file` или `halt`) пишется однократное
   * предупреждение. При недоступности БД после ожидания
   * (`postgres.startupWaitMs`) сборка бросает `StorageUnavailableError`.
   */
  degradedMode?: 'fallback-file' | 'halt';
  /**
   * ADR-098 → A1 «Старт без БД»: каталог файлового контекста в **явном режиме
   * восстановления** (`recovery: true`). Не задан — `{dataDir}/fallback`
   * (`resolveStorageFallbackDir`).
   */
  fallbackDir?: string;
  /**
   * A1 «Старт без БД»: **явный** режим восстановления (read-only). Контекст
   * строится как файловый в `fallbackDir`, состояние помечается деградированным
   * с признаком `recovery: true` (guard блокирует мутации — 503, `/health` и
   * `GET /api/v2/storage/status` показывают режим, `probe` проверяет исходную БД).
   *
   * Включается только явно (`synth serve --recovery` / env
   * `SYNTH_STORAGE_RECOVERY=1`) и действует лишь для `kind: 'postgres'` — для
   * файлового backend'а восстанавливать нечего (предупреждение, без изменений).
   */
  recovery?: boolean;
  /**
   * A1 «Старт без БД»: инъекция «заснуть на N мс» для прогрева ожидания БД
   * (`сборка → sleep → повтор`). Продакшн — реальный `setTimeout`; тесты
   * подменяют функцию и не тратят реальное время.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * ADR-090: путь к lock-файлу плагинов. По умолчанию —
   * `{dataDir}/plugin/plugins.lock.json`; при home-модели (ADR-079) —
   * `<home>/plugin/plugins.lock.json` (путь задаёт composition root).
   */
  pluginLockPath?: string;
}

/**
 * ADR-097/ADR-078: выбранный внешний backend недоступен (нет пакета-драйвера
 * или он не экспортирует фабрику). Ошибка «внешняя зависимость недоступна» —
 * потребитель показывает понятное сообщение, а не сырой трейс `import()`.
 */
export class StorageBackendUnavailableError extends Error {
  readonly code = 'STORAGE_BACKEND_UNAVAILABLE';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'StorageBackendUnavailableError';
    if (options && options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

/**
 * ADR-098 (W5): выбранный backend (`postgres`) недоступен, а политика
 * `storage.degradedMode='halt'` запрещает файловый фоллбек — старт остановлен.
 * Ошибка с внятным текстом (что не так и что делать), а не сырой трейс драйвера.
 */
export class StorageUnavailableError extends Error {
  readonly code = 'STORAGE_UNAVAILABLE';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'StorageUnavailableError';
    if (options && options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

/**
 * Проверка «хранилище недоступно» по коду/имени ошибки (A1).
 *
 * Сравнение по `code`/`name`, а не по `instanceof`: ошибка может прийти из
 * другого экземпляра модуля (динамический `import()` драйвера), и `instanceof`
 * тогда ложно не срабатывает. Единая точка — ею пользуются CLI core и
 * managed backend при маппинге в exit-код 69 (`STORAGE_UNAVAILABLE_EXIT_CODE`).
 */
export function isStorageUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const name = (err as { name?: unknown }).name;
  return code === 'STORAGE_UNAVAILABLE' || name === 'StorageUnavailableError';
}

/**
 * Конфиг, передаваемый драйверу `@itphx/synth-storage-postgres` — форма драйвера
 * (ADR-097): `connectionString` либо `pool.{host, database}`. Резолвер
 * `resolvePostgresConfig` отдаёт «плоскую» форму (`dsn`/`host`/…), поэтому
 * `createPostgresStorage` мапит её в этот контракт (иначе драйвер не получал бы
 * способа подключения и падал на валидации).
 */
export interface PostgresStorageDriverConfig {
  /** Каталог данных инстанса (`{dataDir}`) — для секретов/файловых нужд драйвера. */
  dataDir: string;
  /** Строка подключения `postgres://…` (из `storage.postgres.dsn`/`SYNTH_POSTGRES_DSN`); приоритетнее `pool`. */
  connectionString?: string;
  /** Параметры пула, если `connectionString` не задана. */
  pool?: {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    /** Максимальный размер пула (`storage.postgres.poolMax`). */
    max?: number;
    /**
     * ADR-099/ADR-097: TLS-режим (`storage.postgres.sslmode`, нормализованный;
     * `verify-ca` → `verify-full`). Не задан — используется legacy `ssl`.
     */
    sslmode?: PostgresSslMode;
    /** Legacy-флаг TLS (`storage.postgres.ssl`; когда `sslmode` не задан). */
    ssl?: boolean;
  };
  /**
   * ADR-099: доверие TLS/CA (`security.tls`) — CA/mTLS для `verify-full`.
   * Единый источник доверия (тот же, что для исходящих https-запросов).
   */
  tls?: SecurityTlsConfig;
  /** ADR-099: runtime bootstrap-настройки TLS (per-host mTLS, CA/reject). */
  tlsRuntime?: TlsRuntimeSettings;
  /** Env для резолва `security.tls` (ADR-023). */
  env?: NodeJS.ProcessEnv;
  /** Схема БД (namespace таблиц). */
  schema?: string;
  /**
   * A2 «Живой обрыв связи с БД»: шов «ошибка пула → состояние хранилища».
   * Ядро передаёт сюда `markDisconnected` (драйвер остаётся односторонним:
   * он не импортирует core, а только вызывает колбэк). Диагностические
   * контексты (`schemaMode: 'skip'`) его не получают — они не должны влиять
   * на состояние живого инстанса.
   */
  onConnectionError?: (err: unknown) => void;
  /** Пароль БД (инвариант 13: не из config.yaml; env/файл). */
  password?: string;
  /**
   * ADR-097: режим работы со схемой при сборке контекста (`apply`/`assert`/`skip`).
   * `skip` — только подключение (диагностика/CLI, управляющие миграциями сами).
   */
  schemaMode?: PostgresSchemaMode;
  /**
   * ADR-097: инъекция синхронных данных core в драйвер — sync-геттеры
   * портов (`secretPatterns`/`protectedPaths`/`dictionaries`) не могут ждать I/O
   * или ленивый `import()`. Core собирает значения у себя (ассеты/реестры) и
   * передаёт драйверу вместо обхода его `exports`-карты.
   */
  coreSync?: PostgresCoreSyncDeps;
}

/** Синхронные данные core, инъектируемые в драйвер (форма — `PortDeps` драйвера). */
export interface PostgresCoreSyncDeps {
  /** Дефолтные паттерны детекции секретов (`DEFAULT_PATTERNS`, `RegExp.source` → строка). */
  secretPatterns: SecretPattern[];
  /** Системный base политики защищённых путей (`loadProtectedPaths`, без override). */
  protectedPathsBase: ProtectedPathsPolicy;
  /** Системный источник словарей (`DictionaryStore`). */
  systemDictionaries: DictionaryRepository;
}

/** Локальный тип фабрики драйвера (пакет опционален и не резолвится на этапе типов). */
interface PostgresStorageDriverModule {
  createPostgresStorage(config: PostgresStorageDriverConfig): Promise<StorageContext>;
  /** Каталог-заглушка пользовательских словарей драйвера (общий с его `resolveCoreSyncDeps`). */
  POSTGRES_EMPTY_USER_DICTIONARIES_SUBDIR?: string;
}

/**
 * ADR-097: имя пакета-драйвера. Аннотация `string` намеренная — путь не должен
 * резолвиться TypeScript'ом на этапе типов (пакет опционален), `import()`
 * выполняется только в рантайме.
 */
const POSTGRES_DRIVER_PACKAGE: string = '@itphx/synth-storage-postgres';

/**
 * Blob-хранилище файлового backend'а (ADR-115/ADR-116).
 *
 * Корень — `{dataDir}/blobs`, а не `dataDir`: у порта относительные пути, и
 * `processes/<id>.log` больше не делит каталог с реестром фоновых прогонов
 * (`{dataDir}/processes/registry.json`). Подготовка корня (создание + переезд
 * логов старой раскладки) — идемпотентная синхронная функция в `blob-root.ts`.
 */
function createBlobStore(dataDir: string): FileBlobStore {
  prepareBlobRoot(dataDir);
  return new FileBlobStore({ root: blobRootPath(dataDir) });
}

/**
 * Файловый backend: те же реализации и аргументы, что собирал
 * `packages/core/src/server/app/deps.ts` (побайтово то же поведение).
 */
export function createFileStorage(config: StorageContextConfig): StorageContext {
  const dataDir = config.dataDir;
  const contextUserDataDir = config.contextUserDataDir ?? join(dataDir, 'context');
  const sessions = new FileStore({ dataDir });
  // PROP-145 (шаг 1a/фаза 5a): единый слой секретов (vault) — один экземпляр на
  // контекст: его получает и порт `secrets`, и хранилище SSH-ключей (материал
  // ключа живёт в vault, в записи — `secretRef`).
  const secretsStore = new VaultSecretStore({
    dataDir,
    secretKey: config.secretKey,
    env: config.env,
  });
  return {
    kind: 'file',
    /**
     * Освобождение ресурсов файлового backend'а — это сброс производного
     * файла-кэша меты сессий (`{dataDir}/cache/session-meta.json`): в памяти
     * ресурсов нет, но отложенную (дебаунс) запись на graceful shutdown надо
     * дописать, иначе последние изменения кэша уходят с процессом. Ошибки
     * записи глотаются внутри `flushMetaCache` (кэш производный).
     */
    close: async () => {
      await sessions.flushMetaCache();
    },
    sessions,
    projects: new ProjectStore({ dataDir }),
    profiles: new FileProfileStore({ dataDir }),
    settings: new RuntimeSettingsStore({ dataDir }),
    defaults: new DefaultsStore({ dataDir }),
    secretPatterns: new SecretPatternStore({ dataDir }),
    protectedPaths: new ProtectedPathsStore({ dataDir }),
    // Словари: системные — из пакета core (или заданного каталога), пользовательские —
    // `{dataDir}/dictionaries` (позиционный ctor `(userDataDir, systemDir?)`).
    dictionaries: new DictionaryStore(dataDir, config.systemDictionariesDir),
    // ADR-096 (W2.4): провайдеры/модели/агенты — «ключ → JSON-документ».
    providers: new JsonStore<ProviderConfig>({ dataDir, subdir: 'providers' }),
    models: new JsonStore<ModelConfig>({ dataDir, subdir: 'models' }),
    agents: new JsonStore<AgentDefinition>({ dataDir, subdir: 'agents' }),
    // ADR-156: модель-группы — тот же документный порт, свой подкаталог.
    modelGroups: new JsonStore<ModelGroup>({ dataDir, subdir: 'model-groups' }),
    // Tombstone удалённых моделей — тот же документный порт, отдельный подкаталог.
    modelRemovals: new JsonStore<RemovedModelRecord>({ dataDir, subdir: MODEL_REMOVALS_SUBDIR }),
    mcpRegistry: new McpRegistryStore({ dataDir }),
    serviceKeys: new ServiceApiKeyStore({ dataDir }),
    eventApiKeys: new EventApiKeyStore({ dataDir }),
    eventBindings: new EventBindingStore({ dataDir }),
    eventRoutes: new RouteRuleStore({ dataDir }),
    eventJournal: new EventJournalStore({ dataDir }),
    identityClaims: new IdentityClaimStore({ dataDir }),
    webhooks: new WebhookStore({
      dataDir,
      secretKey: config.secretKey,
      env: config.env,
      // PROP-145 (фаза 5b): signing-секрет подписки живёт в vault, в записи —
      // `secretRef` + `secretPrefix` (материал извлекаем: нужен HMAC).
      secrets: secretsStore,
    }),
    webhookDeliveries: new WebhookDeliveryStore({ dataDir }),
    schedules: new ScheduleStore({
      dataDir,
      crossProcess: config.scheduleCrossProcess,
      // PROP-141: бэкфилл `projectId` у легаси-расписаний с целью
      // `bound`/`queue` — проект берётся у сессии-цели (порт сессий).
      resolveSessionProject: async (sessionId) =>
        (await sessions.loadLight(sessionId))?.projectId,
    }),
    jobs: new JobStore({ dataDir }),
    maintenanceAudit: new MaintenanceAuditStore({ dataDir }),
    // ADR-090: журнал аудита плагинов (`audit/plugins.jsonl`).
    pluginAudit: new FilePluginAuditStore({ dataDir }),
    // PROP-068 §4.4 / ADR-090: lock-файл плагинов. Путь задаётся
    // раскладкой (`<home>/plugin/plugins.lock.json` при home-модели), без
    // home — `{dataDir}/plugin/plugins.lock.json`.
    pluginLock: new FilePluginLockStore({
      path: config.pluginLockPath ?? defaultPluginLockPath(dataDir),
    }),
    securityAudit: new SecurityAuditStore({ dataDir }),
    egressRequests: new EgressRequestLogStore({ dataDir }),
    analyticsRollups: new AnalyticsRollupStore({ dataDir }),
    // ADR-051/ADR-089: источник дедупа — in-process (default) или файловый межпроцессный.
    dedup: config.dedupStore === 'file' ? new FileDedupStore({ dataDir }) : new MemoryDedupStore(),
    skills: new SkillStore({ dataDir }),
    skillBundles: new SkillBundleStore({ dataDir, bundlesPath: config.bundlesPath }),
    contextFiles: new ContextConfig({
      userDataDir: contextUserDataDir,
      systemPromptsDir: config.systemPromptsDir,
    }),
    sshKeys: new SSHKeyStore({
      dataDir,
      secretKey: config.secretKey,
      env: config.env,
      // PROP-145 (фаза 5a): материал SSH-ключа живёт в vault, в записи — secretRef.
      secrets: secretsStore,
    }),
    // ADR-105 (Ф1): доступы к внешним сервисам — `secrets/oauth/credentials.json`
    // (шифрование мастер-ключом, 0600).
    externalCredentials: new ExternalCredentialStore({
      dataDir,
      secretKey: config.secretKey,
      env: config.env,
    }),
    // ADR-105 (Ф4): журнал операций со слоем доступов (`audit/credentials.jsonl`).
    credentialAudit: new FileCredentialAuditStore({ dataDir }),
    // PROP-145 (шаг 1a): единый слой секретов (vault) — шардинг по скоупу
    // (`vault/instance.json`, `vault/project/<projectId>.json`, 0600/0700).
    secrets: secretsStore,
    // ADR-115/ADR-116: байты на томе — собственный корень `{dataDir}/blobs`;
    // все пути порта относительные (`attachments/…`, `processes/…`, `skills/…`).
    // `prepareBlobRoot` идемпотентно создаёт каталог и переносит логи фоновых
    // процессов старой раскладки (`{dataDir}/processes/<id>.log`).
    blobs: createBlobStore(dataDir),
    // ADR-115/ADR-116: ссылки на объекты blob-хранилища (`blob-refs.json`).
    blobRefs: new FileBlobRefRepository({ dataDir }),
    // ADR-051/ADR-100: пайплайны — определения (`pipelines/definitions.json`)
    // и экземпляры (`pipelines/instances.json`).
    pipelines: new FilePipelineStore({ dataDir }),
    // ADR-086 §5: реестр установок пакетов расширений (`packs.json`).
    packs: new FilePackStore({ dataDir }),
    // ADR-101: спецификации пайплайнов (`pipelines/pipelines.json` +
    // `pipelines/versions.json`) и прогоны (`pipelines/runs.json` +
    // append-only `pipelines/run-events.jsonl`).
    projectPipelines: new FileProjectPipelineStore({ dataDir }),
    pipelineRuns: new FilePipelineRunStore({ dataDir }),
    // ADR-106: политика полномочий инстанса (`authority/policy.json`) и
    // append-only журнал решений (`audit/authority.jsonl`).
    authorityPolicy: new FileAuthorityPolicyStore({ dataDir }),
    authorityDecisions: new FileAuthorityDecisionJournal({ dataDir }),
    // PROP-047 §2.1: порты памяти — факты (`memory/facts.json`) и индексы с
    // чанками (`memory/indexes.json` + `memory/chunks/<id>/g<generation>.json`).
    memoryFacts: new FileMemoryFactStore({ dataDir }),
    memoryIndexes: new FileMemoryIndexStore({ dataDir }),
    // Этап 1 roadmap 0.13: вопросы пользователю (`questions.json`) и единый
    // реестр фоновых прогонов (`processes/registry.json`).
    questions: new FileQuestionStore({ dataDir }),
    backgroundRuns: new FileBackgroundRunStore({ dataDir }),
    // Этап 1 roadmap 0.13 (блок 1.4): инвентарь worktree
    // (`worktrees.json`).
    worktrees: new FileWorktreeStore({ dataDir }),
    // ADR-029: ожидания подтверждения прав (`pending-approvals.json`) —
    // отдельный стор: документ сессии не трогаем.
    pendingApprovals: new FilePendingApprovalStore({ dataDir }),
    // PROP-141 (Часть B): реестр таймеров/будильников (`timers.json`) и
    // append-only история срабатываний (`timers/firings.jsonl`).
    timers: new FileTimerStore({ dataDir }),
    timerFirings: new FileTimerFiringStore({ dataDir }),
    // PROP-154 (Ф2): per-user настройки UI (`user-settings/<userId>.json`).
    userSettings: new FileUserSettingsStore({ dataDir }),
  };
}

/**
 * In-memory backend: чистая сборка без модулей ФС (`fs`/`path`), состояние — в
 * памяти процесса. `dedupStore` неактуален — дедуп всегда in-process.
 */
export function createMemoryStorage(config: Partial<StorageContextConfig> = {}): StorageContext {
  void config;
  // PROP-145 (фаза 5a): хранилище SSH-ключей получает тот же in-memory порт
  // секретов, что и `secrets` — паритет с файловым и SQL-бэкендами.
  const secretsStore = new MemoryVaultSecretRepository();
  return {
    kind: 'memory',
    sessions: new MemorySessionRepository(),
    projects: new MemoryProjectRepository(),
    profiles: new MemoryProfileRepository(),
    settings: new MemorySettingsRepository(),
    defaults: new MemoryDefaultsRepository(),
    secretPatterns: new MemorySecretPatternRepository(),
    protectedPaths: new MemoryProtectedPathsRepository(),
    dictionaries: new MemoryDictionaryRepository(),
    providers: new MemoryDocumentRepository<ProviderConfig>(),
    models: new MemoryDocumentRepository<ModelConfig>(),
    agents: new MemoryDocumentRepository<AgentDefinition>(),
    // ADR-156: паритет с файловым/SQL backend'ами.
    modelGroups: new MemoryDocumentRepository<ModelGroup>(),
    modelRemovals: new MemoryDocumentRepository<RemovedModelRecord>(),
    mcpRegistry: new MemoryMcpRegistryRepository(),
    serviceKeys: new MemoryServiceKeyRepository(),
    eventApiKeys: new MemoryEventApiKeyRepository(),
    eventBindings: new MemoryEventBindingRepository(),
    eventRoutes: new MemoryEventRouteRepository(),
    eventJournal: new MemoryEventJournalRepository(),
    identityClaims: new MemoryIdentityClaimRepository(),
    // PROP-145 (фаза 5b): тот же in-memory порт секретов — паритет с файловым и
    // SQL-бэкендами (signing-секрет подписки в vault, в записи — ссылка).
    webhooks: new MemoryWebhookRepository(secretsStore),
    webhookDeliveries: new MemoryWebhookDeliveryRepository(),
    schedules: new MemoryScheduleRepository(),
    jobs: new MemoryJobRepository(),
    maintenanceAudit: new MemoryMaintenanceAuditRepository(),
    pluginAudit: new MemoryPluginAuditRepository(),
    pluginLock: new MemoryPluginLockRepository(),
    securityAudit: new MemorySecurityAuditRepository(),
    egressRequests: new MemoryEgressRequestLogRepository(),
    analyticsRollups: new MemoryAnalyticsRollupRepository(),
    dedup: new MemoryDedupRepository(),
    skills: new MemorySkillRepository(),
    skillBundles: new MemorySkillBundleRepository(),
    contextFiles: new MemoryContextFileRepository(),
    sshKeys: new MemorySSHKeyRepository(secretsStore),
    externalCredentials: new MemoryExternalCredentialRepository(),
    credentialAudit: new MemoryCredentialAuditRepository(),
    // PROP-145 (шаг 1a): единый слой секретов (vault) — эфемерный ключ.
    secrets: secretsStore,
    blobs: new MemoryBlobStore(),
    // ADR-115/ADR-116: ссылки на объекты blob-хранилища.
    blobRefs: new MemoryBlobRefRepository(),
    pipelines: new MemoryPipelineRepository(),
    packs: new MemoryPackRepository(),
    projectPipelines: new MemoryProjectPipelineRepository(),
    pipelineRuns: new MemoryPipelineRunRepository(),
    // ADR-106: порты Authority-слоя (политика + журнал решений).
    authorityPolicy: new MemoryAuthorityPolicyRepository(),
    authorityDecisions: new MemoryAuthorityDecisionJournal(),
    // PROP-047 §2.1: порты памяти — факты и индексы с чанками.
    memoryFacts: new MemoryFactRepositoryImpl(),
    memoryIndexes: new MemoryIndexRepositoryImpl(),
    // Этап 1 roadmap 0.13: вопросы пользователю и единый реестр фоновых
    // прогонов.
    questions: new MemoryQuestionRepository(),
    backgroundRuns: new MemoryBackgroundRunRepository(),
    // Этап 1 roadmap 0.13 (блок 1.4): инвентарь worktree.
    worktrees: new MemoryWorktreeRepository(),
    // ADR-029: ожидания подтверждения прав (отдельный стор).
    pendingApprovals: new MemoryPendingApprovalRepository(),
    // PROP-141 (Часть B): реестр таймеров/будильников и история срабатываний.
    timers: new MemoryTimerRepository(),
    timerFirings: new MemoryTimerFiringRepository(),
    // PROP-154 (Ф2): per-user настройки UI — эфемерная карта (ключ `userId`).
    userSettings: new MemoryUserSettingsRepository(),
  };
}

/**
 * ADR-096: диспетчер backend'а по `storage.backend`. Синхронный — только для
 * `file`/`memory` (обратная совместимость тестов). `postgres` требует
 * асинхронной сборки (динамический `import()` драйвера) — используйте
 * `createStorageContextAsync`. Домен должен вызывать async-версию.
 *
 * @deprecated используйте `createStorageContextAsync` (единый асинхронный каскад).
 */
export function createStorageContext(
  kind: StorageBackendKind,
  config: StorageContextConfig,
): StorageContext {
  if (kind === 'memory') return createMemoryStorage(config);
  if (kind === 'file') return createFileStorage(config);
  if (kind === 'postgres') {
    throw new StorageBackendUnavailableError(
      "createStorageContext('postgres', …) синхронно недоступен — используйте createStorageContextAsync().",
    );
  }
  // Fail-closed: неизвестный backend (опечатка в значении) не подменяется файловым.
  throw new StorageUnavailableError(
    `storage.backend="${String(kind)}" не поддерживается — ожидается 'file' | 'memory' | 'postgres'.`,
  );
}

/**
 * ADR-097: сборка PostgreSQL-backend через динамический `import()` опционального
 * пакета-драйвера. Пакет не резолвится на этапе типов (см. `POSTGRES_DRIVER_PACKAGE`).
 * Нет пакета/`pg` — понятная ошибка `StorageBackendUnavailableError` (ADR-078),
 * а не сырой трейс `import()`.
 */
export async function createPostgresStorage(config: StorageContextConfig): Promise<StorageContext> {
  let mod: PostgresStorageDriverModule;
  try {
    mod = (await import(POSTGRES_DRIVER_PACKAGE)) as PostgresStorageDriverModule;
  } catch (err) {
    throw new StorageBackendUnavailableError(
      `storage.backend='postgres' недоступен: не удалось загрузить драйвер ` +
        `'${POSTGRES_DRIVER_PACKAGE}'. Установите пакет (npm i ${POSTGRES_DRIVER_PACKAGE} pg) ` +
        `или выберите другой backend ('file'/'memory').`,
      { cause: err },
    );
  }

  if (!mod || typeof mod.createPostgresStorage !== 'function') {
    throw new StorageBackendUnavailableError(
      `storage.backend='postgres': драйвер '${POSTGRES_DRIVER_PACKAGE}' ` +
        `не экспортирует createPostgresStorage().`,
    );
  }

  // Маппинг «плоской» resolved-формы (dsn/host/…) в контракт драйвера
  // (`connectionString` / `pool`): пароль — только из env/файла (инвариант 13).
  const pg = config.postgres;
  const pool: NonNullable<PostgresStorageDriverConfig['pool']> = {};
  if (pg?.host) pool.host = pg.host;
  if (pg?.port !== undefined) pool.port = pg.port;
  if (pg?.user) pool.user = pg.user;
  if (pg?.database) pool.database = pg.database;
  if (pg?.poolMax !== undefined) pool.max = pg.poolMax;
  const sslmode = pg?.sslmode !== undefined ? normalizePostgresSslMode(pg.sslmode) : undefined;
  if (sslmode !== undefined) pool.sslmode = sslmode;
  if (pg?.ssl !== undefined) pool.ssl = pg.ssl;
  if (config.postgresPassword) pool.password = config.postgresPassword;

  const driverConfig: PostgresStorageDriverConfig = {
    dataDir: config.dataDir,
    ...(pg?.dsn ? { connectionString: pg.dsn } : {}),
    ...(Object.keys(pool).length > 0 ? { pool } : {}),
    ...(pg?.schema ? { schema: pg.schema } : {}),
    // ADR-099: единый источник доверия TLS (CA/mTLS) — прокидка в драйвер.
    ...(config.security?.tls ? { tls: config.security.tls } : {}),
    ...(config.tlsRuntime ? { tlsRuntime: config.tlsRuntime } : {}),
    ...(config.env ? { env: config.env } : {}),
    ...(config.postgresPassword ? { password: config.postgresPassword } : {}),
    ...(config.postgresSchemaMode ? { schemaMode: config.postgresSchemaMode } : {}),
    // A2 «Живой обрыв связи с БД»: ошибка простаивающего клиента пула → состояние
    // хранилища (иначе `pg.Pool` без слушателя `'error'` роняет процесс).
    // Диагностические контексты (`schemaMode: 'skip'`: doctor, CLI-миграции,
    // `probe` восстановления) состояние живого инстанса не трогают.
    ...(config.postgresSchemaMode === 'skip'
      ? {}
      : {
          onConnectionError: (err: unknown) => {
            markDisconnected(describeStorageError(err));
          },
        }),
    // ADR-097: core собирает sync-данные портов (ассеты/реестры) сам и
    // инъектирует их драйверу — тот не обходит `exports`-карту core.
    coreSync: buildPostgresCoreSyncDeps(mod, config),
  };
  return mod.createPostgresStorage(driverConfig);
}

/**
 * ADR-097: собрать синхронные данные core для драйвера (инъекция).
 *
 * Sync-геттеры портов драйвера (`secretPatterns`/`protectedPaths`/`dictionaries`)
 * работают на горячем пути и не могут ждать I/O: core отдаёт готовые значения
 * (дефолтные паттерны детекции, системный base защищённых путей, системный
 * источник словарей) вместо обхода `exports`-карты со стороны драйвера.
 */
function buildPostgresCoreSyncDeps(
  mod: PostgresStorageDriverModule,
  config: StorageContextConfig,
): PostgresCoreSyncDeps {
  const emptyUserDictionariesSubdir =
    mod.POSTGRES_EMPTY_USER_DICTIONARIES_SUBDIR ?? 'storage-postgres/no-user-dictionaries';
  return {
    secretPatterns: DEFAULT_PATTERNS.map((pattern) => ({
      type: pattern.type,
      regex: typeof pattern.regex === 'string' ? pattern.regex : pattern.regex.source,
    })),
    protectedPathsBase: loadProtectedPaths({ overridePath: '' }),
    systemDictionaries: new DictionaryStore(
      join(config.dataDir, emptyUserDictionariesSubdir),
      config.systemDictionariesDir,
    ),
  };
}

/**
 * ADR-098 (W5): коды ошибок хранения, при которых файловый фоллбек **запрещён**
 * (fail-closed) — см. матрицу у `createPostgresStorageWithStartupWait`.
 */
const FAIL_CLOSED_STORAGE_CODES: ReadonlySet<string> = new Set([
  'STORAGE_POSTGRES_CONFIG_INVALID',
  'STORAGE_POSTGRES_DEPENDENCY_MISSING',
  'STORAGE_BACKEND_UNAVAILABLE',
  'STORAGE_POSTGRES_SCHEMA_TOO_NEW',
]);

/** Классы ошибок хранения, при которых фоллбек запрещён (страховка по `name`). */
const FAIL_CLOSED_STORAGE_NAMES: ReadonlySet<string> = new Set([
  'PostgresStorageConfigError',
  'PostgresStorageDependencyError',
  'StorageBackendUnavailableError',
]);

/** Код ошибки «схема БД отстаёт от драйвера» (лечится `synth migrate`). */
const SCHEMA_OUTDATED_CODE = 'STORAGE_POSTGRES_SCHEMA_OUTDATED';

function storageErrorCodeOf(err: unknown): string | undefined {
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Ошибка конфигурации/зависимости/«схема новее» — фоллбек на пустой файл запрещён. */
function isFailClosedStorageError(err: unknown): boolean {
  const code = storageErrorCodeOf(err);
  if (code !== undefined && FAIL_CLOSED_STORAGE_CODES.has(code)) return true;
  const name = err instanceof Error ? err.name : undefined;
  return name !== undefined && FAIL_CLOSED_STORAGE_NAMES.has(name);
}

/** Схема БД отстаёт от драйвера (`STORAGE_POSTGRES_SCHEMA_OUTDATED`). */
function isSchemaOutdatedError(err: unknown): boolean {
  return storageErrorCodeOf(err) === SCHEMA_OUTDATED_CODE;
}

// ── A1 «Старт без БД»: ожидание БД, exit 69, явный recovery ─────────────────

/**
 * Пауза между попытками подключения к БД на старте (A1 «Старт без БД»).
 *
 * Ряд backoff: 500 → 1000 → 2000 → 4000 → 8000 мс, дальше потолок 8 с. Значения
 * — ровно те, что в решении владельца 2026-11-29: короткий первый шаг, чтобы
 * «БД поднялась за секунду» не стоила простоя, и потолок 8 с, чтобы не жечь
 * бюджет ожидания одним сном.
 */
export const STORAGE_STARTUP_BACKOFF_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000];

/** Пауза перед попыткой `attempt + 1` (аргумент — номер **упавшей** попытки, с 1). */
export function storageStartupBackoffMs(failedAttempt: number): number {
  const index = Math.max(0, failedAttempt - 1);
  const last = STORAGE_STARTUP_BACKOFF_MS.length - 1;
  return STORAGE_STARTUP_BACKOFF_MS[Math.min(index, last)]!;
}

/**
 * Сколько всего попыток уложится в бюджет `budgetMs` при данном backoff
 * (`budgetMs = 0` — ровно одна попытка, без ожидания). Значение нужно заранее:
 * лог пишет «попытка N/M», и M должно быть известно до первой ошибки.
 */
export function computeStorageStartupAttempts(budgetMs: number): number {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return 1;
  let attempts = 1;
  let waited = 0;
  for (;;) {
    const delay = storageStartupBackoffMs(attempts);
    if (waited + delay > budgetMs) return attempts;
    waited += delay;
    attempts += 1;
  }
}

/** Бюджет ожидания из конфига: неотрицательное целое, иначе дефолт (60 с). */
function normalizeStartupWaitMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_POSTGRES_STARTUP_WAIT_MS;
  }
  return Math.floor(value);
}

/** Продакшн-«сон» ожидания БД (тесты инъектируют свой через `config.sleep`).
 *
 * Таймер намеренно **не** `unref`-ится (A1, дефект D2 живой приёмки): пока
 * приложение ещё не собрано, других хэндлов у процесса нет, и `unref` позволял
 * event loop опустеть посреди ожидания — процесс выходил кодом **0** без
 * диагностики, а супервизор считал это штатным завершением. */
function defaultStartupSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Человекочитаемая длительность ожидания: `0 с`, `1.5 с`, `55500` → `55.5 с`. */
function formatWaitSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 с';
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} с`;
}

/**
 * A1 «Старт без БД»: отчёт о последнем ожидании БД в этом процессе — для
 * диагностики (`synth doctor`, проверка `db-connection`): сколько попыток было и
 * сколько времени старт ждал. Живёт в модуле, как и состояние доступности
 * хранилища (`engine/permission/storage-state.ts`): одна сборка приложения —
 * один отчёт; CLI-команда видит отчёт **своего** старта.
 */
export interface StorageStartupReport {
  /** Backend, для которого ждали доступность. */
  backend: StorageBackendKind;
  /** Сколько попыток подключения было сделано. */
  attempts: number;
  /** Суммарное ожидание между попытками, мс. */
  waitedMs: number;
  /** Бюджет ожидания из конфига, мс (`postgres.startupWaitMs`). */
  budgetMs: number;
  /** Сборка удалась (БД ответила). */
  ok: boolean;
  /** Контекст собран в явном режиме восстановления (read-only). */
  recovery?: boolean;
  /** Момент записи отчёта (ISO). */
  at: string;
}

let lastStorageStartup: StorageStartupReport | null = null;

/** Последний отчёт об ожидании БД (`null` — ожидания в этом процессе не было). */
export function getLastStorageStartupReport(): StorageStartupReport | null {
  return lastStorageStartup;
}

/** Сброс отчёта (герметичные тесты). */
export function resetStorageStartupReport(): void {
  lastStorageStartup = null;
}

function publishStorageStartupReport(report: Omit<StorageStartupReport, 'at'>): void {
  lastStorageStartup = { ...report, at: new Date().toISOString() };
}

/**
 * Устаревший ключ `storage.degradedMode` (A1: неявный fallback убран). Пишем
 * **одну** строку на процесс: значение больше не управляет поведением, но
 * оператор должен узнать, что ключ в config.yaml ничего не делает.
 */
let deprecatedDegradedModeWarned = false;

function warnDeprecatedDegradedModeOnce(mode: 'fallback-file' | 'halt' | undefined): void {
  if (mode === undefined || deprecatedDegradedModeWarned) return;
  deprecatedDegradedModeWarned = true;
  console.warn(
    `[storage] storage.degradedMode='${mode}' устарел и игнорируется: неявный файловый ` +
      'fallback убран (A1 «Старт без БД»). При недоступности БД сервис ждёт её ' +
      '`storage.postgres.startupWaitMs` и завершается с кодом 69 (процесс поднимает ' +
      'супервизор). Для диагностики/выгрузки данных используйте `synth serve --recovery` ' +
      '(env SYNTH_STORAGE_RECOVERY=1).',
  );
}

/** Сброс «предупредили один раз» (герметичные тесты). */
export function resetDeprecatedDegradedModeWarning(): void {
  deprecatedDegradedModeWarned = false;
}

/** SQLSTATE сервера, при которых старт имеет смысл подождать (роль/гранты ещё не созданы). */
const RETRYABLE_SQLSTATE: ReadonlySet<string> = new Set(['28P01', '28000', '42501']);

/** SQLSTATE деградационного класса: сеть (`08*`) и остановка сервера (`57P01-03`) + auth. */
function isRetryableSqlState(code: string): boolean {
  return (
    code.startsWith('08') ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    RETRYABLE_SQLSTATE.has(code)
  );
}

/**
 * Найти SQLSTATE в цепочке `cause` (драйвер мапит сырую ошибку `pg` в доменный
 * класс и сохраняет оригинал в `cause`) — `28P01`/`42501` приходят именно так:
 * класс `PostgresQueryError`, а вид отказа виден только в причине.
 */
function findSqlState(err: unknown, depth = 0): string | undefined {
  if (depth > 5 || !err || typeof err !== 'object') return undefined;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  return findSqlState((err as { cause?: unknown }).cause, depth + 1);
}

/**
 * A1 «Старт без БД»: ошибка «отказ БД», после которой имеет смысл подождать и
 * повторить попытку.
 *
 * Ретраятся **только** деградационные классы: `PostgresConnectionError`
 * (сеть/класс `08`/`57P0x`) и auth-ошибки **сервера** (`28P01`/`28000`/`42501` —
 * роль/гранты могут появиться после инициализации БД). Конфиг/зависимость/
 * «схема новее» — fail-closed и падают сразу (`isFailClosedStorageError`),
 * «схема отстаёт»/прочие SQL-ошибки — тоже без повторов (ожидание их не лечит).
 */
function isRetryableStorageError(err: unknown): boolean {
  const code = storageErrorCodeOf(err);
  if (code === POSTGRES_CONNECTION_CODE) return true;
  if (code === POSTGRES_QUERY_CODE) {
    const sqlState = findSqlState(err);
    return sqlState !== undefined && RETRYABLE_SQLSTATE.has(sqlState);
  }
  // Доменный класс без кода (или ошибка другого слоя) — смотрим на SQLSTATE.
  const sqlState = findSqlState(err);
  return sqlState !== undefined && isRetryableSqlState(sqlState);
}

/** Код ошибки драйвера «сбой соединения с БД» (`PostgresConnectionError`). */
const POSTGRES_CONNECTION_CODE = 'STORAGE_POSTGRES_CONNECTION';

/** Код ошибки драйвера «прочий сбой SQL» (`PostgresQueryError`; сюда попадают auth-SQLSTATE). */
const POSTGRES_QUERY_CODE = 'STORAGE_POSTGRES_QUERY';

/** Причина деградации в явном режиме восстановления (`/health`, `storage/status`). */
export const STORAGE_RECOVERY_REASON = 'recovery-mode';

/** Каталог файлового контекста: явный `fallbackDir` → `{dataDir}/fallback`. */
function resolveFallbackDir(config: StorageContextConfig): string {
  return config.fallbackDir && config.fallbackDir !== ''
    ? config.fallbackDir
    : join(config.dataDir, 'fallback');
}

/** Опции политики ожидания БД (`createStorageWithStartupWait`). */
export interface StorageStartupWaitOptions {
  /** Backend, который собираем (для отчёта/текста ошибки). */
  backend: StorageBackendKind;
  /** Бюджет ожидания, мс (`0` — одна попытка). */
  budgetMs: number;
  /** Одна попытка сборки (в проде — `createPostgresStorage`). */
  create: () => Promise<StorageContext>;
  /** «Заснуть на N мс» (тесты передают свою функцию — без реального времени). */
  sleep?: (ms: number) => Promise<void>;
  /** Куда писать диагностику (по умолчанию — `console`). */
  log?: (line: string, level: 'error' | 'warn' | 'info') => void;
}

function defaultStartupLog(line: string, level: 'error' | 'warn' | 'info'): void {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}

/**
 * A1 «Старт без БД»: политика ожидания БД на старте (`createStorageWithStartupWait`).
 *
 * ── Матрица «тип ошибки → поведение» (решение владельца 2026-11-29) ───────────
 *
 * | Тип ошибки (класс / код)                                      | Поведение |
 * |---------------------------------------------------------------|-----------|
 * | `PostgresConnectionError` (`…CONNECTION`; сеть, `08*`, `57P0x`) | ретрай с backoff до бюджета |
 * | auth-ошибка сервера (`28P01`/`28000`/`42501` → `…QUERY`)       | ретрай с backoff до бюджета |
 * | `PostgresStorageConfigError` (`…CONFIG_INVALID`)               | fail-closed, **сразу** |
 * | `PostgresStorageDependencyError` (`…DEPENDENCY_MISSING`)       | fail-closed, **сразу** |
 * | `StorageBackendUnavailableError` (`…BACKEND_UNAVAILABLE`)      | fail-closed, **сразу** |
 * | `PostgresStorageSchemaError` `…SCHEMA_TOO_NEW`                 | fail-closed, **сразу** |
 * | `PostgresStorageSchemaError` `…SCHEMA_OUTDATED`                | без ретрая, подсказка `synth migrate` |
 * | прочие (`…QUERY`/`…LOCK_TIMEOUT`)                              | без ретрая |
 *
 * **Неявного файлового фоллбека здесь больше нет** (A1): после исчерпания
 * бюджета сборка бросает `StorageUnavailableError` (`STORAGE_UNAVAILABLE`), и
 * процесс завершается кодом 69 — его поднимает супервизор (systemd `Restart=on-failure`,
 * Docker `restart: unless-stopped`, `scripts/dev.sh`). Read-only файловый режим
 * остался **только** явным (`recovery: true` → `createPostgresRecoveryStorage`).
 *
 * Политика чиста от способа подключения — принимает `create`, поэтому проверяется
 * без реальной БД; сумма пауз считается **по backoff'у**, а не по стенным часам,
 * — тест с фейковым `sleep` проверяет и число попыток, и сумму задержек без
 * реального ожидания.
 */
export async function createStorageWithStartupWait(
  opts: StorageStartupWaitOptions,
): Promise<StorageContext> {
  const budgetMs = normalizeStartupWaitMs(opts.budgetMs);
  const sleep = opts.sleep ?? defaultStartupSleep;
  const log = opts.log ?? defaultStartupLog;
  const maxAttempts = computeStorageStartupAttempts(budgetMs);
  let attempt = 0;
  let waitedMs = 0;

  for (;;) {
    attempt += 1;
    try {
      const context = await opts.create();
      publishStorageStartupReport({
        backend: opts.backend,
        attempts: attempt,
        waitedMs,
        budgetMs,
        ok: true,
      });
      if (attempt > 1) {
        log(
          `[storage] БД доступна с попытки ${attempt} (ожидание ${formatWaitSeconds(waitedMs)})`,
          'info',
        );
      }
      return context;
    } catch (err) {
      const rawReason = err instanceof Error ? err.message : String(err);

      // Fail-closed: конфиг/зависимость/«схема новее» — ожидание бессмысленно.
      if (isFailClosedStorageError(err)) {
        publishStorageStartupReport({
          backend: opts.backend,
          attempts: attempt,
          waitedMs,
          budgetMs,
          ok: false,
        });
        log(
          '[storage] ✗ fail-closed: конфигурация/зависимость/схема хранилища неисправна — ' +
            'старт остановлен (ожидание БД не применяется)',
          'error',
        );
        log(`[storage]   причина: ${rawReason}`, 'error');
        throw new StorageUnavailableError(
          `Не удалось собрать PostgreSQL-хранилище (storage.backend='postgres'): ` +
            `ошибка конфигурации/зависимости/схемы — старт остановлен (fail-closed). ` +
            `Проверьте способ подключения/креды, установите драйвер (\`pg\`) либо выровняйте ` +
            `схему БД, затем перезапустите. Причина: ${rawReason}`,
          { cause: err },
        );
      }

      const reason = isSchemaOutdatedError(err)
        ? `${rawReason} — подсказка: примените миграции схемы (synth migrate) и перезапустите сервис.`
        : rawReason;

      // Не деградационный класс (схема отстаёт, произвольный SQL-сбой) — ждать нечего.
      if (!isRetryableStorageError(err)) {
        publishStorageStartupReport({
          backend: opts.backend,
          attempts: attempt,
          waitedMs,
          budgetMs,
          ok: false,
        });
        log(`[storage] ✗ сборка PostgreSQL-хранилища не удалась: ${reason}`, 'error');
        throw new StorageUnavailableError(
          `Не удалось собрать PostgreSQL-хранилище (storage.backend='postgres'): ${reason}. ` +
            'Ожидание БД не применяется к этому классу ошибок. ' +
            'Проверьте БД (synth doctor) и перезапустите сервис.',
          { cause: err },
        );
      }

      if (attempt >= maxAttempts) {
        publishStorageStartupReport({
          backend: opts.backend,
          attempts: attempt,
          waitedMs,
          budgetMs,
          ok: false,
        });
        log(
          `[storage] БД недоступна после ${formatWaitSeconds(waitedMs)} ` +
            `(${attempt} ${pluralAttempts(attempt)}): ${reason}`,
          'error',
        );
        throw new StorageUnavailableError(
          `PostgreSQL недоступен (storage.backend='postgres'): старт ждал БД ` +
            `${formatWaitSeconds(budgetMs)} (${attempt} ${pluralAttempts(attempt)}) и ` +
            `сдался — процесс завершается с кодом ${STORAGE_UNAVAILABLE_EXIT_CODE}. ` +
            `Проверьте доступность БД/сеть/креды (synth doctor, docker compose ps, ` +
            `journalctl --user -u synth -n 50), затем перезапустите. Для аварийной ` +
            `read-only диагностики: synth serve --recovery. Причина: ${reason}`,
          { cause: err },
        );
      }

      const delay = storageStartupBackoffMs(attempt);
      log(`[storage] попытка ${attempt}/${maxAttempts} — ${reason}`, 'error');
      log(`[storage]   повтор через ${delay} мс (бюджет ${formatWaitSeconds(budgetMs)})`, 'warn');
      await sleep(delay);
      waitedMs += delay;
    }
  }
}

/** Сборка PostgreSQL-хранилища с ожиданием БД (обёртка политики ретраев). */
async function createPostgresStorageWithStartupWait(
  config: StorageContextConfig,
): Promise<StorageContext> {
  warnDeprecatedDegradedModeOnce(config.degradedMode);

  if (config.recovery === true) {
    return createPostgresRecoveryStorage(config);
  }

  return createStorageWithStartupWait({
    backend: 'postgres',
    budgetMs: config.postgres?.startupWaitMs ?? DEFAULT_POSTGRES_STARTUP_WAIT_MS,
    create: () => createPostgresStorage(config),
    ...(config.sleep ? { sleep: config.sleep } : {}),
  });
}


/** Склонение слова «попытка» для текста ошибки/лога. */
function pluralAttempts(count: number): string {
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return 'попыток';
  if (mod10 === 1) return 'попытка';
  if (mod10 >= 2 && mod10 <= 4) return 'попытки';
  return 'попыток';
}

/**
 * A1 «Старт без БД»: **явный** режим восстановления (`--recovery` /
 * `SYNTH_STORAGE_RECOVERY=1`). Файловый контекст в `fallbackDir` (отдельный
 * каталог — не `dataDir`, чтобы не смешивать с реальными данными), состояние
 * помечено деградированным с `recovery: true`:
 * - `createStorageDegradedGuard` блокирует мутации (`503 STORAGE_DEGRADED_READONLY`)
 *   и не-администраторов (`503 STORAGE_DEGRADED`) — семантика ADR-098 сохранена;
 * - `/health` отдаёт `storage: {degraded:true, recovery:true, backend:'file-fallback', …}`;
 * - `GET /api/v2/storage/status` пробует исходный PG-конфиг (`probe`) и
 *   подсказывает «поднимите БД и выйдите из recovery».
 *
 * Автоматически этот режим не выбирается никогда: только явный флаг/env.
 */
function createPostgresRecoveryStorage(config: StorageContextConfig): StorageContext {
  const fallbackDir = resolveFallbackDir(config);
  const budgetMs = normalizeStartupWaitMs(config.postgres?.startupWaitMs);
  publishStorageStartupReport({
    backend: 'postgres',
    attempts: 0,
    waitedMs: 0,
    budgetMs,
    ok: false,
    recovery: true,
  });

  console.error('[storage] ══════════════════════════════════════════════════════════════════');
  console.error('[storage] ⚠️  РЕЖИМ ВОССТАНОВЛЕНИЯ (read-only) — БД не используется');
  console.error(`[storage]   файловый каталог: ${fallbackDir}`);
  console.error('[storage]   мутации отклоняются (503 STORAGE_DEGRADED_READONLY), доступ — администраторам');
  console.error('[storage]   проверка БД: GET /api/v2/storage/status');
  console.error('[storage]   выход: поднимите БД (synth doctor) и перезапустите без --recovery');
  console.error('[storage] ══════════════════════════════════════════════════════════════════');

  // Файловое хранилище в отдельном каталоге (не dataDir!) — чтобы не смешивать
  // с реальными данными (split-brain).
  const fallback = createFileStorage({ ...config, dataDir: fallbackDir });
  return {
    ...fallback,
    degraded: {
      active: true,
      recovery: true,
      backend: 'postgres',
      fallbackDir,
      reason: STORAGE_RECOVERY_REASON,
      since: new Date().toISOString(),
      probe: () => probePostgresBackend(config),
    },
  };
}

/** ADR-098 (W5): пробное подключение к исходному postgres-backend'у (диагностика). */
async function probePostgresBackend(config: StorageContextConfig): Promise<StorageBackendProbe> {
  try {
    const ctx = await createPostgresStorage({ ...config, postgresSchemaMode: 'skip' });
    try {
      const health = ctx.health ? await ctx.health() : { ok: true };
      return { ok: health.ok, latencyMs: health.latencyMs, error: health.error };
    } finally {
      await ctx.close?.();
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * ADR-096: единый **асинхронный** каскад сборки слоя хранения. `file`/`memory` —
 * существующие синхронные фабрики, `postgres` — динамическая загрузка драйвера.
 * Именно эту функцию должен вызывать домен (composition root).
 *
 * A1 «Старт без БД» (решение владельца 2026-11-29): при недоступности `postgres`
 * сборка **ждёт** БД (`postgres.startupWaitMs`, backoff 500→8000 мс) и затем
 * бросает `StorageUnavailableError` (exit 69). Неявного файлового фоллбека здесь
 * больше нет; `storage.degradedMode` игнорируется (однократный warn).
 * Read-only файловый контекст — только явный `recovery: true`.
 * Диагностический режим `postgresSchemaMode: 'skip'` (doctor/CLI-миграции) ожидание
 * не применяет — ошибка подключения пробрасывается наверх, а runtime-состояние
 * деградации не трогается.
 *
 * При сборке **основного** контекста публикует состояние деградации в ось
 * доступности тулов (`setStorageDegradedState`).
 */
export async function createStorageContextAsync(
  kind: StorageBackendKind,
  config: StorageContextConfig,
): Promise<StorageContext> {
  // ADR-099: bootstrap-настройки TLS читаются **до** подключения к PostgreSQL
  // (настройки доверия нужны самому подключению). Явно переданные — приоритетнее.
  if (kind === 'postgres' && config.tlsRuntime === undefined) {
    const runtime = readTlsRuntimeSettings(config.dataDir);
    if (runtime) config = { ...config, tlsRuntime: runtime };
  }
  if (config.recovery === true && kind !== 'postgres') {
    // Восстанавливать файловый/memory backend нечего: режим относится к БД.
    console.warn(
      `[storage] --recovery/SYNTH_STORAGE_RECOVERY указаны, а storage.backend='${kind}' — ` +
        'режим восстановления неприменим и игнорируется',
    );
  }
  if (kind === 'postgres' && config.postgresSchemaMode === 'skip') {
    // Диагностика (`synth doctor`, управление миграциями): ошибку не маскируем.
    return createPostgresStorage(config);
  }

  const context = await createStorageContextWithDegradation(kind, config);
  setStorageDegradedState(
    context.degraded
      ? {
          degraded: true,
          fallbackDir: context.degraded.fallbackDir,
          reason: context.degraded.reason,
          ...(context.degraded.recovery ? { recovery: true } : {}),
        }
      : null,
  );
  return context;
}

/** Сборка контекста по backend'у (postgres — ожидание БД/recovery, A1). */
async function createStorageContextWithDegradation(
  kind: StorageBackendKind,
  config: StorageContextConfig,
): Promise<StorageContext> {
  switch (kind) {
    case 'memory':
      return createMemoryStorage(config);
    case 'file':
      return createFileStorage(config);
    case 'postgres':
      return createPostgresStorageWithStartupWait(config);
    default:
      // Fail-closed: невалидный `storage.backend` не уводится на файловый backend.
      throw new StorageUnavailableError(
        `storage.backend="${String(kind)}" не поддерживается — ожидается 'file' | 'memory' | 'postgres'.`,
      );
  }
}

/** Опции `buildStorageContext` — сборка слоя из конфига инстанса (CLI/backend). */
export interface BuildStorageContextOptions {
  dataDir: string;
  /** Полный конфиг инстанса (источник `storage.*`). */
  config: SynthConfig;
  env?: NodeJS.ProcessEnv;
  /** ADR-079: home-каталог (для резолва `{dataDir}`/фоллбека). */
  home?: string | null;
  /** ADR-076: мастер-ключ (иначе резолвится из config/env). */
  secretKey?: string;
  dedupStore?: 'memory' | 'file';
  scheduleCrossProcess?: boolean;
  systemPromptsDir?: string;
  bundlesPath?: string;
  contextUserDataDir?: string;
  systemDictionariesDir?: string;
  /** ADR-097: режим работы со схемой БД при сборке (`postgres`). */
  postgresSchemaMode?: PostgresSchemaMode;
  /**
   * A1: бюджет ожидания БД на старте, мс — переопределяет
   * `storage.postgres.startupWaitMs`. `0` — не ждать (один попытка).
   *
   * Нужен обслуживающим командам (`synth storage migrate`, диагностика): им
   * важен быстрый отказ, а не ретраи — 60-секундное ожидание там бессмысленно и
   * ломает интерактивный сценарий.
   */
  postgresStartupWaitMs?: number;
  /**
   * A1 «Старт без БД»: явный режим восстановления (read-only файловый контекст).
   * Не задан — резолвится из env `SYNTH_STORAGE_RECOVERY`
   * (`resolveStorageRecovery`).
   */
  recovery?: boolean;
  /**
   * ADR-090: путь к lock-файлу плагинов (`plugins.lock.json`). Задаёт
   * composition root — при home-модели это `<home>/plugin/plugins.lock.json`
   * (иначе порт смотрел бы в `{dataDir}/plugin/…`, и CLI с `--home` разошёлся
   * бы с сервером).
   */
  pluginLockPath?: string;
}

/**
 * ADR-096: собрать слой хранения из конфига инстанса — resolved backend +
 * параметры PG + пароль (env/файл) + режим восстановления (A1). Общий хелпер для
 * мест без `StandaloneConfig` (CLI-команды, `chat.ts`, maintenance), чтобы не
 * дублировать резолвинг. Домен должен предпочитать этот хелпер / `createStorageContextAsync`.
 */
export async function buildStorageContext(
  opts: BuildStorageContextOptions,
): Promise<StorageContext> {
  const env = opts.env ?? process.env;
  const kind = resolveStorageBackend(opts.config, env);
  const postgres = resolvePostgresConfig(opts.config, env);
  // A1: обслуживающие команды задают свой бюджет (`0` — не ждать).
  const postgresResolved =
    opts.postgresStartupWaitMs === undefined
      ? postgres
      : { ...postgres, startupWaitMs: opts.postgresStartupWaitMs };
  const storage = await createStorageContextAsync(kind, {
    dataDir: opts.dataDir,
    secretKey: opts.secretKey ?? resolveSecretKey(opts.config, env),
    env,
    postgres: postgresResolved,
    postgresPassword: resolvePostgresPassword({ dataDir: opts.dataDir }, env),
    // ADR-099: единый источник доверия TLS (CA/mTLS) для `sslmode=verify-full`.
    ...(opts.config.security?.tls ? { security: { tls: opts.config.security.tls } } : {}),
    // ADR-099: bootstrap-настройки читаются до подключения к PostgreSQL.
    ...(() => {
      const runtime = readTlsRuntimeSettings(opts.dataDir);
      return runtime ? { tlsRuntime: runtime } : {};
    })(),
    ...(opts.postgresSchemaMode ? { postgresSchemaMode: opts.postgresSchemaMode } : {}),
    // A1 «Старт без БД»: явный recovery (флаг/аргумент) > env `SYNTH_STORAGE_RECOVERY`.
    ...((opts.recovery ?? resolveStorageRecovery(env)) ? { recovery: true } : {}),
    // Устаревший ключ: передаём только если он **явно** задан — внутри сборки он
    // больше не влияет на поведение, но даёт однократное предупреждение.
    ...(() => {
      const mode = resolveDeprecatedDegradedMode(opts.config, env);
      return mode ? { degradedMode: mode } : {};
    })(),
    fallbackDir: resolveStorageFallbackDir(opts.config, env, opts.home ?? null),
    dedupStore: opts.dedupStore,
    scheduleCrossProcess: opts.scheduleCrossProcess,
    systemPromptsDir: opts.systemPromptsDir,
    bundlesPath: opts.bundlesPath,
    contextUserDataDir: opts.contextUserDataDir,
    systemDictionariesDir: opts.systemDictionariesDir,
    ...(opts.pluginLockPath ? { pluginLockPath: opts.pluginLockPath } : {}),
  });
  // ADR-099: CLI/обслуживание — после создания storage применяем прокси
  // (config ← runtime) до дальнейших исходящих запросов. В серверных точках
  // (`createStandaloneApp`/`createBackendStorage`) тот же шаг выполняется явно.
  await applyStartupProxyConfig(
    storage.settings,
    { proxy: opts.config.proxy },
    env,
    { dataDir: opts.dataDir },
  );
  return storage;
}
