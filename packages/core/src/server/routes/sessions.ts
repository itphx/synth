import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { SessionManager, EventBus, QueueProcessorManager, ChatOrchestrator, ContextOptimizer, RequestSessionService } from '../../index.js';
import type { SessionTree } from '../../sessions/manager.js';
import { sessionMcpUpdateSchema } from '@itphx/synth-shared';
import type { Message, Project, Session, SessionMeta, AttachmentsConfig, StickyNotesLimits } from '@itphx/synth-shared';
import type { ProfileStore } from '@itphx/synth-shared';
import { DEFAULT_AGENT_ID } from '../../index.js';
import {
  serializeSession,
  redactSessionSecretValues,
  SUMMARY_SERIALIZE_OPTS,
} from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
// PROP-145 (закрытие долга): DTO `GET /:id/secrets` — один шов для core и backend
// (плейсхолдеры с источником + значения только по `?with_secrets=1`).
import { buildSessionSecretsPayload, wantsSessionSecretValues } from '../session-secrets.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import { isRemoteRef, toLocalId, toRemoteRef, toRemote, remoteErrorToHttp } from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { requireScope } from '../service-scope.js';
import type { AgentModelPairResolution } from '../../engine/orchestrator/routing.js';
// ACL моделей: общий резолвер доступа (роли/пользователи/группы) — один на
// приём промпта, установку пары в настройки, тул `task` и движок.
import { findForbiddenModelAccess, type ModelAccessGate, type ModelAccessOwnerSubject, type ModelAccessPrincipalSnapshot, type ModelPairRef } from '../../models/model-access.js';
// ADR-156: модель-группы (балансиры) — тип резолва для `deps.resolveModelGroupVariant`.
import type { ModelGroupResolution } from '../../models/model-groups.js';
// п.13: ограничения проекта (allowlist агента/модели) — тот же резолвер, что у
// движка и фильтров каталога (`resolveProjectConstraints`).
import {
  isAgentAllowedInProject,
  isModelAllowedInProject,
  resolveProjectConstraints,
  type ProjectLlmConstraints,
} from '../../models/project-llm.js';
import type { ScopeGuardFactory } from '../service-scope.js';
import { createSessionAccessGuard, createSessionAccessPredicate } from '../session-access-guard.js';
import type { ArchiveBlocker } from '../../sessions/archive-preflight.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
import type { SessionAccessKind } from '../session-access-guard.js';
import { createSessionModeGuard } from '../session-mode-guard.js';
// F-P2 (security-аудит): security-поля сессии — вторая привилегия, отдельная от
// доступа к ресурсу (правило — на границе, инвариант 16).
import { createSessionSecurityFieldsGuard } from '../session-security-fields-guard.js';
import { deriveSessionParticipants } from '../../engine/authority/participants.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
// ADR-149: бюджет автовосстановления прерванных ходов (сброс — ручной
// повтор через `POST /:id/recovery/retry`).
import type { RecoveryBudgetConfig } from '../../sessions/recovery.js';
import type { MemoryFactRepository } from '../../storage/ports/memory-fact-repository.js';
import type { MemoryIndexRepository } from '../../storage/ports/memory-index-repository.js';
// Этап 1 roadmap 0.13 (блок 3): «вопрос пользователю» (`ask_user`) — сервис
// нужен типу зависимостей; сами роуты вынесены в `sessions-questions.ts`
// (ADR-095 шаг S1).
import type { QuestionService } from '../../engine/question/service.js';
import type { WorktreeService } from '../../engine/worktree/service.js';
// ADR-126 §4: сниппеты (`#`) — раскрытие в приёме промпта (до очереди).
import type { SnippetService } from '../../engine/snippets/service.js';
// ADR-126 §6 / ADR-153 §2: машинные коды отказа ссылки на секрет (тип текста группы).
import type { SecretReferenceErrorCode } from '../../engine/input-surface/secret-references.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { warning } from '../../logger.js';
// ADR-111 §detach: авто-перевод блокирующих прогонов в фон при steer.
import { autoDetachOnSteer } from '../../engine/background/auto-detach.js';
import type { ActiveRunDetachReason, ActiveRunDetachResult } from '../../engine/background/active-runs.js';
// ADR-115: вложения сообщений — сервис (blob-хранилище + лимиты) и роуты загрузки/раздачи.
import {
  AttachmentService,
  type AttachmentThumbnailProvider,
} from '../../engine/attachments/service.js';
import { createAttachmentRoutes } from './attachments.js';
import { createSessionTodoRoutes } from './session-todos.js';
import { createSessionQuestionsRoutes } from './sessions-questions.js';
import { createSessionNotesRoutes } from './sessions-notes.js';
import { createSessionReferencesRoutes } from './sessions-references.js';
import { createSessionLifecycleRoutes } from './sessions-lifecycle.js';
import { createSessionOptimizationRoutes } from './sessions-optimization.js';
import { createSessionPermissionsRoutes } from './sessions-permissions.js';
import { createSessionCompactRoutes } from './sessions-compact.js';
import { createSessionRecoveryRoutes } from './sessions-recovery.js';
import { createSessionMessagesRoutes, createSessionViewStateRoutes } from './sessions-messages.js';
import { createSessionPromptRoutes } from './sessions-prompt.js';
// ADR-095 шаг S11: CRUD сессии, сводки и «Стоп» — под-фабрики
// `routes/sessions-crud.ts` (четыре монтирования: группы роутов были разделены
// другими под-фабриками, порядок регистрации сохранён).
import {
  createSessionAbortRoutes,
  createSessionCrudRoutes,
  createSessionStatsRoutes,
  createSessionSummaryRoutes,
} from './sessions-crud.js';
// Таблицы allow-правил (журнал решений) и константы пагинации списка уехали
// вместе с роутами в модуль шага S11; реэкспорт сохраняет прежние точки импорта
// (константы фабрики и тест `sessions-permission-audit.test.ts`).
export {
  addedAllowRules,
  DEFAULT_SESSIONS_LIMIT,
  MAX_SESSIONS_LIMIT,
  NO_PROJECT_FILTER,
  revokedAllowRules,
} from './sessions-crud.js';
export type { AddedAllowRule, AllowRuleDelta, RevokedAllowRule } from './sessions-crud.js';
// PROP-132: откат контекста терминала из истории — живёт в модуле приёма
// сообщения (шаг S10); реэкспорт сохраняет прежнюю точку импорта для тестов.
export { dropTerminalContextFromHistory } from './sessions-prompt.js';
// ADR-126 §5: реестр скриптов проекта (`!`-запуск) — HTTP-контур в контуре сессии.
import { createSessionScriptRoutes } from './session-scripts.js';
import type { SessionScriptRouteMessages } from './session-scripts.js';
import type { ScriptService } from '../../engine/scripts/service.js';
import type { CommandAuditLog } from '../../engine/security/command-audit.js';
import type { PermissionConfig } from '@itphx/synth-shared';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { BlobStore } from '../../storage/ports/blob-store.js';
// ADR-111/ADR-113: реестр фоновых прогонов — «Стоп» останавливает и дочерние
// прогоны (решение 2026-10-28).
import type { BackgroundRunService } from '../../engine/background/service.js';
import type { Part } from '@itphx/synth-shared';
// ADR-106 Ф3 / ADR-005: HTTP-ответ на подтверждение (`permission_reply` без WS)
// принимает решение через тот же реестр подтверждений.
import type { ApprovalRegistry } from '../../engine/permission/approval.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { AuthorityPrincipal } from '@itphx/synth-shared';
// PROP-141 (Часть D): единая модель переноса сессии между проектами —
// сервис (единственный шов: блокеры, согласие, порядок эффектов).
import type { SessionMoveService } from '../../sessions/move-service.js';

const LOCAL_USER_ID = 'local';


/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно, как в providers.ts). */
export interface SessionRoutesAuth {
  requireAuth: Middleware;
}

export interface SessionRoutesDeps {
  sessionManager: SessionManager;
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  orchestrator: ChatOrchestrator;
  /**
   * ADR-111 §detach: авто-перевод блокирующих прогонов в фон при
   * вмешательстве пользователя (steer/interrupt, включая прерывание без
   * текста). Причина — `'message'` (см. текст результата). Шов для тестов; по
   * умолчанию — `autoDetachOnSteer` с живым мастер-выключателем оркестратора
   * (`background.enabled`).
   */
  autoDetachOnSteer?: (req: {
    sessionId: string;
    enabled: boolean;
    reason?: ActiveRunDetachReason;
  }) => Promise<ActiveRunDetachResult>;
  contextOptimizer?: ContextOptimizer;
  projectStore?: ProjectStoreLike;
  /**
   * Рабочий каталог по умолчанию (`env SYNTH_DEFAULT_WORKSPACE` → config →
   * `{dataDir}/workspaces/default`). Фоллбек для сессии **без проекта**:
   * `!`-запуск в оркестраторе резолвит декларации из него же, поэтому реестр
   * скриптов (`GET /:id/scripts`) обязан смотреть туда же — иначе скрипт
   * запускается, а автокомплит его не видит.
   */
  defaultWorkingDir?: string;
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (`execution.remote`).
   *
   * Задан — `PATCH /:id { settings: { executorProfile } }` проверяет
   * существование профиля в каталоге (иначе `400 VALIDATION_ERROR`). Не задан
   * (inline/instance-пул) — проверка существования пропускается, значение
   * сохраняется как раньше. Потолки (`project.executor.allowedProfiles` /
   * `agentDefinition.allowedProfiles`) проверяет binding хода: запрещённый
   * профиль не выбирается (fail-closed, откат на `defaultProfile`).
   */
  executionProfileCatalog?: ExecutionProfileCatalog;
  /**
   * PROP-135 (браузерный контур): каталог браузерных профилей
   * (`execution.remote.browserProfiles`; пусто → `[browserProfile]`) —
   * валидация `settings.browserProfile` (PATCH /:id). Не задан — проверка
   * существования пропускается.
   */
  browserProfileCatalog?: ExecutionProfileCatalog;
  profilesStore?: ProfileStore;
  /**
   * Гибрид. ВАЖНО: если поле НЕ передано (undefined) — все remote/hybrid-ветки
   * полностью отключены (managed backend). Если передано, но возвращает null —
   * прежнее поведение core (502 REMOTE_UNAVAILABLE и т.п.).
   */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * ADR-089: единый funnel создания сессий. Задан — `POST /` идёт через
   * `requestSessionService.request` (эмит `session_requested`, единые правила);
   * не задан — прежний прямой `SessionManager.createSession` (fallback).
   */
  requestSessionService?: RequestSessionService;
  /**
   * ADR-102: сборщик аналитики — меры `activity` (`aborts`) из роутов сессий.
   * Не задан — запись не выполняется.
   */
  analytics?: AnalyticsRecorder;
  /**
   * ADR-107: память сессии — `GET /:id/memory` (вкладка «Память»).
   * Не задан — эндпоинт отвечает `provider.active:false`, `readiness:'unavailable'`.
   */
  memory?: {
    facts: MemoryFactRepository;
    indexes: MemoryIndexRepository;
    isPluginActive: () => boolean;
  };
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
   *
   * Не задан — вопросы в этой сборке не работают: `GET /:id/questions`
   * отвечает 503, `POST .../answer|cancel` — 503.
   */
  questionService?: QuestionService;
  /**
   * ADR-155 (аддендум B1): продолжение хода после ответа на вопрос.
   *
   * Ответ на вопрос будёт ход только тогда, когда его кто-то ждёт (waiter
   * резолвера в начале хода). После рестарта возможна ситуация «человек
   * ответил, а процессора у сессии нет» — тогда вызов `question` остаётся
   * открытым, и ответ не дойдёт до модели. Шов проверяет это и поднимает ход
   * штатным funnel'ом очереди (`createQuestionAnswerContinuation` в
   * `engine/question/answer-continuation.ts`). Не задан — поведение прежнее.
   */
  resumeAfterQuestion?: (sessionId: string) => Promise<boolean>;
  /**
   * Единый реестр фоновых прогонов (ADR-111/ADR-113).
   *
   * «Стоп» (`POST /:id/abort`) его **не** использует: прерывается только
   * активный ход (решение 2026-10-31), фоновые прогоны живут и останавливаются
   * отдельно (`POST /api/v2/processes/:id/stop`, «Стоп» дочерней сессии).
   * Опция остаётся в контракте фабрики — проводка сборки (`deps.ts`) общая.
   */
  backgroundService?: BackgroundRunService;
  /**
   * ADR-114: сервис worktree — привязка сессии к worktree
   * (`PATCH /api/v2/sessions/:id { worktreeId }`).
   *
   * Не задан — поле `worktreeId` в PATCH игнорируется (привязка недоступна).
   */
  worktreeService?: WorktreeService;
  /**
   * PROP-141 (Часть D): единая модель переноса сессии между проектами.
   *
   * Сервис — единственный шов: проверка блокеров, разбор согласия
   * (`move_consent`), детерминированный порядок эффектов и перенос поддерева
   * сессий. Не задан (деградированный инстанс) — смена проекта выполняется
   * прежним путём (под локом, без проверки привязанного состояния).
   */
  moveService?: SessionMoveService;
  /**
   * ADR-149: бюджет автовосстановления прерванных ходов (env > runtime >
   * config > дефолт), собранный boot-контуром (`resolveRecoveryBudgetFrom`).
   *
   * Нужен только для производного поля DTO `status.recovery_exhausted`:
   * «исчерпан» — по тому же `evaluateRecovery`, что и в boot-плане (единый
   * источник истины). Не задан (герметичные тесты/частичный мок) — флаг `false`.
   */
  recoveryBudget?: RecoveryBudgetConfig;
  /**
   * ADR-115: вложения сообщений — blob-хранилище, учёт ссылок и лимиты
   * (`POST /:id/attachments`, `GET /:id/attachments/:partId`,
   * `attachments` в теле промпта).
   *
   * Не задан — контур вложений не монтируется, поле `attachments` в промпте
   * даёт `400 VALIDATION_ERROR` (молча терять вложение нельзя).
   */
  attachments?: {
    blobs: BlobStore;
    blobRefs?: BlobRefRepository;
    /**
     * Настройки вложений: статический снимок **или** резолвер (runtime-настройки
     * из админки применяются на каждый вызов, ADR-115).
     */
    config: AttachmentsConfig | (() => AttachmentsConfig);
    /**
     * ADR-115: провайдер серверных миниатюр (`?variant=thumb`). Задан —
     * `AttachmentService.upload` генерирует миниатюру асинхронно.
     */
    thumbnails?: AttachmentThumbnailProvider;
  };
  /**
   * ADR-106 Ф3: реестр подтверждений — ответ на запрос подтверждения
   * (`POST /:id/permissions/:approvalId`) принимает только носитель
   * покрывающего гранта. Не задан — слой Authority выключен/в shadow,
   * поведение прежнее (ответ принимается по факту доступа к сессии).
   */
  approvalRegistry?: ApprovalRegistry;
  /**
   * Проверка доступности пары провайдер/модель **до постановки в очередь**
   * (`POST /:id/prompt`). Не задана — проверка выключена (обратная
   * совместимость и герметичные тесты). `undefined` из метода — записи в
   * каталоге нет, не блокируем (каталог может быть неполным/удалённым).
   */
  llmAvailability?: {
    isProviderEnabled?: (name: string) => boolean | undefined;
    isModelEnabled?: (provider: string, model: string) => boolean | undefined;
    /**
     * Резолв пары «провайдер+модель» по каталогу/реестру — **та же** функция
     * движка (`resolveAgentModelPair`). Нужна, чтобы приём проверял пару
     * **эффективного агента**: она авторитетна и идёт ровно этой моделью (а не
     * парой сессии/тела). Не задана — пара агента на приёме не проверяется.
     */
    resolvePair?: (pair: { provider?: string; model?: string }) => AgentModelPairResolution;
  };
  /**
   * Шов **ACL моделей** (`ModelConfig.access`) — тот же объект, что у
   * WS-канала, списка каталога и движка (`ModelAccessGate`).
   *
   * Зачем отдельная опция, а не `llmAvailability`: там вопрос «включена ли
   * модель администратором» (инстансная настройка), здесь — «доступна ли она
   * этому пользователю» (ACL). Не задана — проверка выключена (поведение
   * прежних версий и герметичные тесты); `undefined`/`null` из `lookup` —
   * записи в каталоге нет, не блокируем.
   *
   * Принципал выводится **здесь** (`resolveSessionModelAccessPrincipal`), а не
   * вызывающим: проверяется владелец сессии, а не запросивший, — иначе ADMIN в
   * чужой сессии получил бы «202, а потом отказ» на ходе.
   */
  modelAccess?: ModelAccessGate;
  /**
   * ADR-156: резолв варианта **модель-группы** (балансира) — проверка на приёме
   * сообщения (`POST /:id/prompt`), что у группы есть хоть один живой вариант.
   *
   * Зачем до очереди: иначе сообщение встало бы в очередь, а ход упал бы в
   * движке готовым `model_group_exhausted` (то же правило, что у проверок
   * `PROVIDER_DISABLED`/`MODEL_DISABLED`/ACL выше). Не задан — проверки нет
   * (поведение прежних версий и герметичные тесты).
   */
  resolveModelGroupVariant?: (
    args: { groupId: string; session: SessionMeta },
  ) => Promise<ModelGroupResolution> | ModelGroupResolution;
  /**
   * ADR-157: проверка **hard**-бюджета (стоимость/токены) на приёме сообщения.
   *
   * `null` — принято, ошибка (`BudgetExhaustedError`) — отказ `429
   * BUDGET_EXHAUSTED` с `details{scope, period, limit, used, currency?}`, в
   * очередь не попадает ничего. Тот же шов спрашивают WS-канал, cron/таймеры и
   * фоновые уведомления — свой правило-обход не заводится. Не задана — проверки
   * нет (поведение прежних версий и герметичные тесты).
   */
  budgetAdmission?: (sessionId: string, message?: Message) => Promise<Error | null>;
  /**
   * ADR-126 §4: сервис сниппетов (`#`) — раскрытие `#токен` в **пользовательском**
   * тексте на входе промпта (до очереди и до LLM).
   *
   * Не задан — раскрытия нет (текст уходит как есть).
   */
  snippetService?: SnippetService;
  /**
   * ADR-126 §4: абсолютный рабочий каталог проекта по id — для project-уровня
   * сниппетов. Резолв — тот же, что в snippet-routes (относительный workspace
   * — от `workspacesRoot`, абсолютный — как есть).
   */
  resolveProjectWorkspace?: (projectId: string) => Promise<string | undefined>;
  /**
   * ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск) — HTTP-контур
   * `/api/v2/sessions/:id/scripts*` (список/детали/запуск).
   *
   * Не задан — контура нет (деградированное хранилище: фоновые процессы не
   * создаются — запускать некуда).
   */
  scriptService?: ScriptService;
  /**
   * ADR-126 §5: правила прав инстанса — fallback для правила
   * `permission.rules.script` (собственные правила сессии важнее).
   */
  permissionConfig?: PermissionConfig;
  /**
   * ADR-136: журнал исполнений команд — запись `script.run` (только
   * метаданные: имя скрипта, cwd, число аргументов, origin).
   */
  commandAudit?: CommandAuditLog;
  /**
   * Журнал security-аудита (`scope:'permission'`): правка сессионных
   * allow-правил через `PATCH /:id { settings.permission }` пишет `revoke`
   * (снятые правила — в `before`, `after: null`) и `allow` (выданные — в
   * `after` с `via:'api'`, `before: null`). Актор — запросивший пользователь.
   *
   * Не задан (деградированный инстанс/тесты) — записи нет.
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * ADR-126 §6 / ADR-153 §2: порт секретов (vault) — резолв ссылок `&имя` на
   * приёме промпта (`POST /:id/prompt`). Не задан — поверхность `&` не работает:
   * текст уходит как есть (фича не подключена, обратная совместимость).
   *
   * Значение секрета резолвер **не читает**: только метаданные
   * (`VaultSecretRepository.findByName`) и шов `canUseSecret`.
   */
  vaultSecrets?: VaultSecretRepository;
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) для решений
   * `canUseSecret` при резолве ссылок `&имя` (цель `secret` × действие `use`).
   * Не задан — решение остаётся базовым.
   */
  secretAuthority?: SecretUseAuthorityGate;
}

/** Локализуемые сообщения: backend передаёт t(), core — русские литералы по умолчанию. */
export interface SessionRouteMessages {
  sessionNotFound: (c: Context) => string;
  /** `GET /:id/messages/:messageId` — сообщения с таким id в сессии нет (404). */
  messageNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `SESSION_ARCHIVED` — write в архивную сессию вне whitelist guard'а. */
  archived: (c: Context) => string;
  /** PROP-154 (Ф1): 409 `ARCHIVE_BLOCKED` — preflight нашёл живые привязки (перечень в `details`). */
  archiveBlocked: (c: Context, reasons: string[]) => string;
  contentRequired: (c: Context) => string;
  queueFull: (c: Context, max: number) => string;
  /** ADR-104: превышен лимит инъекций на ход (`mode: 'steer'`/`'interrupt'`). */
  steerLimitExceeded: (c: Context, max: number) => string;
  /** ADR-115: `attachments` в теле промпта — не массив непустых строк. */
  invalidAttachments: (c: Context) => string;
  /** ADR-115: указанные пути объектов не найдены/невалидны (перечень). */
  attachmentsInvalid: (c: Context, paths: string[]) => string;
  /** ADR-115: контур вложений не подключён (`deps.attachments` не задан). */
  attachmentsUnavailable: (c: Context) => string;
  /** ADR-115: вложения выключены администратором (`attachments.enabled=false`). */
  attachmentsDisabled: (c: Context) => string;
  /** ADR-115: семейство MIME выключено в `attachments.modalities`. */
  attachmentsModalityDisabled: (c: Context, mime: string) => string;
  /** ADR-115: вложений больше, чем `attachments.maxFilesPerMessage`. */
  attachmentsLimitExceeded: (c: Context, max: number) => string;
  /** ADR-115: превышена квота сессии `attachments.maxBytesPerSession`. */
  tooLarge: (c: Context) => string;
  /** ADR-111 §detach: неизвестный `type` в теле перевода в фон (400 `VALIDATION_ERROR`). */
  detachInvalidType?: (c: Context) => string;
  /** ADR-111 §detach: перевод в фон в этой сборке не поддержан (400 `DETACH_UNSUPPORTED`). */
  detachUnsupported?: (c: Context) => string;
  /** Невалидный ответ на подтверждение: неизвестный `action` или пустой `approvalId` (400). */
  permissionInvalid: (c: Context) => string;
  /** Отказ реестра подтверждений (403 `APPROVAL_DENIED`): ответ не принят. */
  permissionDenied: (c: Context, reason: string) => string;
  /**
   * ADR-155 (аддендум B2): ответ на восстановленное ожидание некуда применить —
   * открытого вызова в истории уже нет (409 `APPROVAL_NOT_REPLAYABLE`).
   */
  permissionNotReplayable?: (c: Context) => string;
  /**
   * ADR-155 (аддендум B2): решение не удалось сохранить durable (500
   * `APPROVAL_NOT_RECORDED`) — отвечать «принято» нельзя.
   */
  permissionNotRecorded?: (c: Context) => string;
  /** Заметки с таким id в сессии нет (404 `NOT_FOUND`). */
  noteNotFound: (c: Context) => string;
  /** Лимит заметок сессии исчерпан (409 `LIMIT_EXCEEDED`), `max` — предел инстанса. */
  noteLimitReached: (c: Context, max: number) => string;
  /** Текст заметки длиннее `maxChars` (400 `VALIDATION_ERROR`), `max` — предел инстанса. */
  noteTooLong: (c: Context, max: number) => string;
  /** Провайдер отключён администратором (400 `PROVIDER_DISABLED`). */
  providerDisabled: (c: Context, provider: string) => string;
  /** Модель отключена администратором (400 `MODEL_DISABLED`). */
  modelDisabled: (c: Context, provider: string, model: string) => string;
  /**
   * Пара доступна в каталоге, но недоступна пользователю (403 `MODEL_FORBIDDEN`):
   * ACL модели (`ModelConfig.access`). Не задано — дефолтный русский текст.
   */
  modelForbidden?: (c: Context, provider: string, model: string) => string;
  /**
   * Пара модели **агента** не разрешилась по каталогу (400 `MODEL_NOT_IN_CATALOG`):
   * модель не найдена / есть у нескольких провайдеров / у провайдера нет модели.
   * `agent` — роль агента, `pair` — заданная половина пары для текста.
   */
  agentModelNotInCatalog?: (c: Context, agent: string, pair: string) => string;
  /**
   * ADR-126 §2: `@user` недоступен/неизвестен (400 `VALIDATION_ERROR`).
   * Перечень проблемных id — в `details.user_ids`.
   */
  unknownMentionUsers?: (c: Context, userIds: string[]) => string;
  /** ADR-126 §2: поле `mentions` в теле промпта невалидно по форме. */
  invalidMentions?: (c: Context) => string;
  /** ADR-126 §2: `@file` не разрешён/не прочитан (400 `VALIDATION_ERROR`). */
  invalidFileMentions?: (c: Context, paths: string[], reasons: string[]) => string;
  /**
   * ADR-126 §6 / ADR-153 §2: ссылка на секрет (`&имя`) не разрешилась
   * (400 с машинным кодом `SECRET_REFERENCE_*`). `code` — машинный код,
   * `name` — имя записи; значения секрета в тексте нет и быть не может.
   */
  secretReferenceDenied?: (
    c: Context,
    code: SecretReferenceErrorCode,
    name: string,
  ) => string;
  /**
   * PROP-132: поле `context` тела промпта невалидно (400 `VALIDATION_ERROR`).
   * `reason` — понятная причина отказа от разбора контекста.
   */
  terminalContextInvalid?: (c: Context, reason: string) => string;
  /**
   * PROP-132: контекст терминала вместе с `mode=interrupt` (400
   * `VALIDATION_ERROR`) — контекст нельзя вклинить перед interrupt-сообщением.
   */
  terminalContextWithInterrupt?: (c: Context) => string;
  /**
   * Пользовательский ввод в дочернюю сессию саб-агента запрещён
   * (403 `SUBAGENT_INPUT_BLOCKED`).
   */
  subagentInputBlocked?: (c: Context) => string;
  /**
   * ADR-149: ручной повтор восстановления, пока сессия занята
   * (409 `LOCKED`).
   */
  recoveryLocked?: (c: Context) => string;
  /**
   * F-P1 (security-аудит): `parentId` в `POST /` ссылается на чужой ресурс —
   * родительская сессия не найдена (400 `VALIDATION_ERROR`).
   */
  parentNotFound: (c: Context) => string;
}

/**
 * Минимум сессии, нужный для решения о раскрытии значений секретов
 * (`ownerId`/`userId`).
 *
 * Полный документ не требуется: приём сообщения работает на метаданных
 * (ADR-148), а политика раскрытия смотрит только владельца. Тип — общий для
 * `resolveCanRevealSecrets` и опции `canRevealSecrets`, чтобы правило не
 * расходилось между чтением сессии и ответом `202` на приём сообщения.
 */
export type SessionSecretsSubject = Pick<Session, 'ownerId' | 'userId'>;

export interface SessionRoutesOptions {
  /** PROP-154 (Ф1): preflight архивации сессии — живые привязки (таймеры/расписания/процессы/терминалы). Пустой массив — можно архивировать. */
  archivePreflight?: (sessionId: string) => Promise<ArchiveBlocker[]>;
  /** PROP-154 (Ф2): per-user стор для `POST /:id/pin` (toggle закрепления). */
  userSettings?: UserSettingsRepository;
  /** userId запроса. Core — 'local'; backend — user.id. */
  resolveUserId?: (c: Context) => string | Promise<string>;
  /**
   * ADR-140 Ф2: **группы** пользователя запроса (снимок claim'а IdP).
   *
   * Группы кладутся в принципал хода **при приёме ввода** (ADR-106 Ф4) —
   * снимок: пересчёт в середине хода недопустим. Отдаёт `undefined`/пусто —
   * групп нет (fail-closed, гранты по группам не применяются).
   *
   * Core standalone — опция не задана (групп нет). Backend — `groupsOf(user)`.
   */
  resolveUserGroups?: (c: Context) => readonly string[] | undefined;
  /**
   * Роли пользователя запроса (роли инстанса, `GlobalRole`) — нужны проверке
   * **ACL моделей** (`ModelConfig.access`): `403 MODEL_FORBIDDEN`, если пара
   * `provider/model` недоступна этому пользователю (плюс `ADMIN`/`LEAD` —
   * bypass).
   *
   * Не задана — дефолт: локальный пользователь standalone — `ADMIN` (инвариант
   * 19: в single-user инстансе человек — администратор, иначе ACL мог бы
   * запереть единственного пользователя), остальные — без ролей (fail-closed).
   * Backend передаёт роли из IdP (`user.roles`).
   */
  resolveUserRoles?: (c: Context) => readonly string[] | undefined;
  /**
   * ADR-126 §6 / ADR-153 §2: **роли** пользователя запроса для шва
   * `canUseSecret` при резолве ссылок `&имя` (backend передаёт роли из IdP).
   *
   * Не задана — дефолт: локальный пользователь standalone — `ADMIN` (инвариант 19,
   * тот же дефолт, что у кэша значений обфускации), остальные — без ролей
   * (fail-closed: инстансный секрет требует сквозного доступа).
   */
  resolveSecretRoles?: (c: Context) => readonly string[] | undefined;
  /** Владелец при создании сессии. По умолчанию — resolveUserId(). */
  resolveOwner?: (c: Context) => string | Promise<string>;
  /** Передавать владельца в forkSession. Core — false; backend — true. */
  forkWithOwner?: boolean;
  /** Доступ к содержимому сессии (status/prompt/stats). Core — local-owner; backend — owner|ADMIN. */
  canAccess?: (session: Session, c: Context, userId: string) => boolean | Promise<boolean>;
  /** author пользовательских сообщений. Core — 'local'; backend — username. */
  resolveAuthor?: (c: Context) => string | Promise<string>;
  /** Публиковать session.renamed при смене title. Core — true; backend — false. */
  publishRenamed?: boolean;
  /** Публиковать session.deleted ДО удаления. Core — true; backend — false. */
  publishDeletedBefore?: boolean;
  /** EventHub-хуки (backend): подписка/отписка. */
  onSessionCreated?: (userId: string, sessionId: string) => void | Promise<void>;
  onSessionDeleted?: (userId: string, sessionId: string) => void | Promise<void>;
  onSessionForked?: (userId: string, sessionId: string) => void | Promise<void>;
  /** Доп. middleware на POST /:id/prompt (rate limiter). */
  promptMiddleware?: Middleware[];
  /** Доп. middleware на POST /:id/fork (rate limiter; backend). */
  forkMiddleware?: Middleware[];
  /** Доп. middleware на POST /:id/messages/merge (rate limiter; backend). */
  mergeMiddleware?: Middleware[];
  messages?: Partial<SessionRouteMessages>;
  /**
   * ADR-126 §5: тексты HTTP-контура скриптов (`/sessions/:id/scripts*`) —
   * backend передаёт i18n-функции, core — русские литералы по умолчанию.
   */
  scriptMessages?: Partial<SessionScriptRouteMessages>;
  /**
   * Instance-wide лимиты заметок сессии (`context.stickyNotes`): максимум
   * заметок и символов в заметке. Резолвер читается при каждой операции с
   * заметкой — runtime-настройка админки применяется без рестарта.
   * Не задан — константы схемы 50/2000.
   */
  getStickyNoteLimits?: () => StickyNotesLimits;
  /**
   * Агент по умолчанию для новой сессии без `settings.agentRole` (runtime-настройка
   * «Агенты»). По умолчанию — `DEFAULT_AGENT_ID` ('assistant' при первом развёртывании).
   */
  resolveDefaultAgent?: () => string | Promise<string>;
  /**
   * ADR-089: сквозной обзор (ADMIN/LEAD) — `GET /` возвращает все сессии.
   * `undefined`/`false` — прежнее поведение (только свои).
   */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /**
   * ADR-089: проекты, участником которых является пользователь (owner или
   * `members`) — для видимости проектных сессий в списке. Не задан — только свои.
   */
  resolveMemberProjectIds?: (c: Context, userId: string) => Promise<string[]> | string[];
  /**
   * ADR-089: доп. проверка доступа к сессии по id (например, участие в проекте).
   * Вызывается, когда `opts.canAccess` не дал положительный ответ. `access`
   * различает чтение/мутацию (backend: VIEWER-участник читает, но не мутирует).
   */
  resolveCanAccessExtra?: (
    session: Session,
    c: Context,
    userId: string,
    access: SessionAccessKind,
  ) => boolean | Promise<boolean>;
  /**
   * Регистрировать ли собственный prefix-guard доступа к сессии (по умолчанию —
   * да). Backend ставит `false` и вешает ОДИН guard на весь ресурс `/api/v2/sessions`
   * сам (чтобы покрыть и backend-only маршруты export/debug/optimization/notes той
   * же семантикой) — иначе получилось бы два источника правил.
   */
  registerAccessGuard?: boolean;
  /**
   * ADR-052 (этап I): фабрика scope-guard'а для service-key. По умолчанию —
   * `requireScope` из core (нет service-key в контексте → пропускает).
   */
  scopeGuard?: ScopeGuardFactory;
  /**
   * ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`,
   * созданный до фикса резолвера внешней идентичности) при чтении — список
   * сессий (`GET /`) и доступ по id. Managed не задаёт (id реальные).
   */
  localOwnerResolver?: LocalOwnerResolver;
  /**
   * ADR-036: право видеть РЕАЛЬНЫЕ значения секретов в обычном чтении сессии
   * (`GET /`, `GET /:id`, `GET /:id/messages` → `messages[].metadata.secrets`).
   *
   * Значения секретов — привилегия читателя, а не «свойство ответа»: по
   * умолчанию (политика не задана) реальные значения видит только ВЛАДЕЛЕЦ
   * сессии (`ownerId ?? userId` === текущий пользователь) — fail-closed.
   * Standalone (один локальный пользователь, `resolveUserId` → `local`)
   * поведение прежнее: владелец видит свои значения.
   *
   * Backend задаёт правило явно: владелец сессии + `ADMIN` (значения). Роль
   * аудита (`AUDITOR`) значения НЕ раскрывает — она отсекается `resolveAuditor`
   * ниже (ADR-151, аудит F-4). Остальным читателям (участник проекта, `LEAD`
   * без владения, `AUDITOR`) значения вычищаются.
   */
  canRevealSecrets?: (c: Context, session: SessionSecretsSubject) => boolean | Promise<boolean>;
  /**
   * ADR-151 (аудит F-4): роль аудита инстанса (`AUDITOR`) у пользователя запроса.
   *
   * Аудит **наблюдает** за политикой, но не получает материал: карта обфускации
   * сессии (`GET /:id/secrets`) отдаёт ему маски, а раскрытие значений
   * (`?with_secrets=1`) и реальные значения в чтении сессии — нет. Проверка
   * стоит в ОДНОЙ точке (`resolveCanRevealSecrets`), поэтому правило не
   * дублируется между чтением сессии и маршрутом карты.
   *
   * Backend передаёт `hasRole(c, 'AUDITOR')`; core (standalone, один локальный
   * пользователь) опцию не задаёт — ролей аудита там нет.
   */
  resolveAuditor?: (c: Context) => boolean | Promise<boolean>;
  /**
   * Принципал, отвечающий на запрос подтверждения (ADR-106 Ф3) — **аутентифицированный**
   * пользователь запроса, а не присланный клиентом. Backend передаёт роли
   * пользователя, core — локального пользователя с ролью `ADMIN`.
   */
  resolvePermissionResponder?: (c: Context) => AuthorityPrincipal | Promise<AuthorityPrincipal>;
  /**
   * F-P1b (security-аудит): право пользователя на **проект** из тела запроса
   * (`POST /` — создание сессии в проекте, `PATCH /:id` — перенос, ADR-142).
   *
   * Уровень доступа — «редактирование контента проекта» (владелец проекта /
   * участник `EDITOR`): сессия получает рабочую директорию проекта
   * (`project.workspace`), то есть её file/shell/git-тулы пишут в дерево
   * проекта — чтения недостаточно (инвариант 21). Backend передаёт
   * `canEditProjectContent`, core (standalone) опцию не задаёт — проверки прав
   * нет, поведение прежнее (один локальный пользователь).
   */
  canEditProject?: (c: Context, project: Project, userId: string) => boolean | Promise<boolean>;
}

const DEFAULT_MESSAGES: SessionRouteMessages = {
  sessionNotFound: () => 'Сессия не найдена',
  messageNotFound: () => 'Сообщение не найдено',
  forbidden: () => 'Доступ к сессии запрещён',
  /** PROP-154 (Ф1): 409 — write в архивную сессию вне whitelist (форк/разархивация/перенос). */
  archived: () => 'Сессия в архиве — изменения запрещены',
  /** PROP-154 (Ф1): 409 — preflight архивации нашёл живые привязки (перечень в `details.reasons`). */
  archiveBlocked: (_c: Context, reasons: string[]) =>
    `Архивация заблокирована: ${reasons.join('; ')}`,
  contentRequired: () => 'Контент обязателен',
  queueFull: (_c: Context, max: number) => `Очередь сообщений заполнена (макс. ${max})`,
  steerLimitExceeded: (_c: Context, max: number) =>
    `Достигнут лимит вмешательств в ход (макс. ${max} сообщений на ход)`,
  invalidAttachments: () => 'Поле attachments должно быть массивом непустых путей объектов',
  attachmentsInvalid: (_c: Context, paths: string[]) =>
    `Вложения не найдены или недопустимы: ${paths.join(', ')}`,
  attachmentsUnavailable: () => 'Вложения не поддерживаются в этой сборке',
  attachmentsDisabled: () => 'Вложения отключены администратором',
  attachmentsModalityDisabled: (_c: Context, mime: string) =>
    `Категория вложений для типа ${mime} отключена в настройках`,
  attachmentsLimitExceeded: (_c: Context, max: number) =>
    `Слишком много вложений в сообщении (макс. ${max})`,
  tooLarge: () => 'Суммарный объём вложений сессии превышает допустимый',
  detachInvalidType: () => 'Неизвестный тип блокирующего прогона (ожидается subagent или process)',
  detachUnsupported: () => 'Перевод идущего прогона в фон в этой сборке не поддерживается',
  permissionInvalid: () => 'Невалидный ответ на подтверждение: ожидается action = allow | deny | hold',
  permissionDenied: (_c: Context, reason: string) => `Подтверждение не принято: ${reason}`,
  permissionNotReplayable: () =>
    'Подтверждение некуда применить: вызов уже закрыт — повторите действие в новом сообщении',
  permissionNotRecorded: () =>
    'Решение не сохранено (хранилище ожиданий недоступно) — повторите ответ',
  noteNotFound: () => 'Заметка не найдена',
  noteLimitReached: (_c: Context, max: number) => `Достигнут лимит заметок сессии (макс. ${max})`,
  noteTooLong: (_c: Context, max: number) => `Текст заметки слишком длинный (макс. ${max} символов)`,
  providerDisabled: (_c: Context, provider: string) =>
    `Провайдер «${provider}» отключён — выберите другую модель`,
  modelDisabled: (_c: Context, provider: string, model: string) =>
    `Модель ${provider}/${model} отключена — выберите другую модель`,
  modelForbidden: (_c: Context, provider: string, model: string) =>
    `Модель ${provider}/${model} недоступна этому пользователю — выберите другую модель`,
  agentModelNotInCatalog: (_c: Context, agent: string, pair: string) =>
    `Модель агента «${agent}» не найдена в каталоге (${pair}) — выберите модель в настройках агента`,
  unknownMentionUsers: (_c: Context, userIds: string[]) =>
    `Упомянутые пользователи недоступны: ${userIds.join(', ')}`,
  invalidMentions: () => 'Поле mentions должно быть массивом упоминаний корректной формы',
  invalidFileMentions: (_c: Context, paths: string[], reasons: string[]) =>
    `Не удалось прочитать файлы: ${paths.map((path, index) => `${path} (${reasons[index] ?? 'error'})`).join(', ')}`,
  secretReferenceDenied: (_c: Context, code: SecretReferenceErrorCode, name: string) => {
    // Тексты — по машинному коду; значения секрета нет (ADR-153 §4).
    switch (code) {
      case 'SECRET_REFERENCE_NOT_FOUND':
        return `Секрет «${name}» не найден`;
      case 'SECRET_REFERENCE_NOT_INITIALIZED':
        return `У секрета «${name}» не задано значение`;
      case 'SECRET_REFERENCE_REVOKED':
        return `Секрет «${name}» отозван`;
      case 'SECRET_REFERENCE_EXPIRED':
        return `Срок действия секрета «${name}» истёк`;
      case 'SECRET_REFERENCE_KEY_NOT_FOUND':
        return `Ключ не найден в записи «${name}»`;
      case 'SECRET_REFERENCE_NOT_KV':
        return `Секрет «${name}» не имеет ключей (это не kv-секрет)`;
      case 'SECRET_REFERENCE_UNAVAILABLE':
        return 'Хранилище секретов недоступно';
      default:
        return `Секрет «${name}» недоступен`;
    }
  },
  terminalContextInvalid: (_c: Context, reason: string) => reason,
  terminalContextWithInterrupt: () =>
    'Контекст терминала нельзя отправлять вместе с mode=interrupt',
  subagentInputBlocked: () =>
    'Ввод пользователя в дочернюю сессию саб-агента запрещён — указания передаёт родительский агент',
  recoveryLocked: () => 'Сессия занята — повтор восстановления невозможен',
  parentNotFound: () => 'Родительская сессия не найдена',
};

/** ADR-115: медиа-части сообщения (для учёта квоты сессии и ссылок на объекты). */
function mediaPartsOf(parts: Part[]): Array<{ blobPath: string; size: number }> {
  const result: Array<{ blobPath: string; size: number }> = [];
  for (const part of parts) {
    if (part.type !== 'image' && part.type !== 'audio' && part.type !== 'video' && part.type !== 'file') {
      continue;
    }
    const data = part.data as { blobPath?: unknown; size?: unknown };
    if (typeof data?.blobPath !== 'string') continue;
    result.push({
      blobPath: data.blobPath,
      size: typeof data.size === 'number' ? data.size : 0,
    });
  }
  return result;
}

/**
 * ADR-115: зафиксировать ссылки сообщения на объекты вложений (`blob_refs`).
 * Best-effort: сбой учёта не отменяет принятое сообщение (GC потом увидит
 * объект сиротой только по TTL — данные не теряются).
 */
async function registerAttachmentRefs(
  blobRefs: BlobRefRepository | undefined,
  messageId: string,
  parts: Part[],
): Promise<void> {
  if (!blobRefs) return;
  try {
    for (const media of mediaPartsOf(parts)) {
      await blobRefs.add({ blobPath: media.blobPath, ownerKind: 'message', ownerId: messageId });
    }
  } catch {
    // учёт ссылок — производная: сообщение уже принято
  }
}

/**
 * ADR-104: идёт ли сейчас ход сессии (есть чему вмешиваться).
 *
 * `status.blocked` ставит процессор очереди на время хода, `isRunning` —
 * живой процессор сессии. Оба признака нужны: между фазами процессора флаг
 * `blocked` может быть ещё не выставлен.
 */
function isTurnActive(session: Pick<Session, 'id' | 'status'>, queueManager: QueueProcessorManager): boolean {
  return !!session.status?.blocked || queueManager.isRunning(session.id);
}

/**
 * Hono не принимает spread массива middleware в app.post (перегрузки — фиксированные
 * кортежи), поэтому guard + promptMiddleware собираются в один middleware.
 * Порядок сохраняется: requireAuth → promptMiddleware → handler.
 */
function chainMiddleware(middlewares: Middleware[]): Middleware {
  return async (c, next) => {
    let lastIndex = -1;
    // Короткое замыкание middleware (например, 429 rate limiter) надо вернуть в
    // Hono через замыкание, а не через `return next()`: промежуточные middleware
    // (requireAuth) не пробрасывают возврат next() — иначе ответ терялся, а запрос
    // падал в handler/500 («Context is not finalized»).
    let shortCircuit: Response | undefined;
    const dispatch = async (index: number): Promise<Response | void> => {
      if (index <= lastIndex) throw new Error('next() called multiple times');
      lastIndex = index;
      const mw = middlewares[index];
      if (!mw) {
        await next();
        return shortCircuit;
      }
      const res = await mw(c, (() => dispatch(index + 1)) as () => Promise<void>);
      if (res instanceof Response && !shortCircuit) shortCircuit = res;
      return shortCircuit;
    };
    return dispatch(0);
  };
}

/** Преобразовать RemoteError в HTTP-ответ API v2; не-RemoteError → undefined (пробросить дальше). */
function mapRemoteError(c: Context, err: unknown): Response | undefined {
  const http = remoteErrorToHttp(err);
  if (!http) return undefined;
  return c.json(
    { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
    http.status as 400 | 401 | 404 | 409 | 500 | 502,
  );
}

/**
 * API сессий (ADR-017/ADR-033/ADR-040/ADR-042). Общая реализация для core (standalone)
 * и backend (managed): core использует дефолты (один пользователь `local`, гибрид
 * через getRemoteClient), backend параметризует RBAC, owner/author, EventHub-хуки
 * и отключает remote-ветки (getRemoteClient не передаётся).
 */
export function createSessionRoutes(
  auth: SessionRoutesAuth,
  deps: SessionRoutesDeps,
  opts: SessionRoutesOptions = {},
): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, queueManager, processMessage, orchestrator } = deps;
  const agentRegistry = orchestrator.agentRegistry;

  /**
   * ADR-111 §detach: авто-перевод блокирующих прогонов в фон при
   * **вмешательстве** пользователя (steer/interrupt). Сообщение в очередь
   * занятой сессии перевода не делает — оно просто ждёт завершения хода.
   *
   * Мастер-выключатель (`background.enabled`) читается **живым** геттером
   * оркестратора: runtime-настройка действует без рестарта. Ошибка перевода не
   * пробрасывается — приём сообщения важнее (причина уходит в лог).
   */
  const detachBlockingRuns = async (sessionId: string): Promise<void> => {
    const enabled = typeof orchestrator.isBackgroundEnabled === 'function'
      ? orchestrator.isBackgroundEnabled()
      : true;
    try {
      if (deps.autoDetachOnSteer) {
        await deps.autoDetachOnSteer({ sessionId, enabled, reason: 'message' });
        return;
      }
      // Реестра активных прогонов нет (минимальный оркестратор в тестах/иной
      // сборке) — переводить нечего.
      if (!orchestrator.activeRuns) return;
      await autoDetachOnSteer({ orchestrator, sessionId, enabled, eventBus, reason: 'message' });
    } catch (err) {
      warning('ROUTES', `авто-detach при вмешательстве не удался: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const resolveClient = (): RemoteBackendClient | undefined => deps.getRemoteClient?.() ?? undefined;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;

  /**
   * Гибрид (ADR-042): выполнить панельный запрос к удалённой сессии.
   *
   * Возвращает готовый Response (ответ или ошибка удалённой стороны) либо
   * `null` — запрос локальный. Ветка активна только при переданном
   * `getRemoteClient` (managed backend его не передаёт, поведение прежнее).
   * `run` получает **локальный** id (без `remote:`); `map` переписывает id
   * ответа в `remote:` (инвариант 7).
   */
  const forwardRemoteSession = async (
    c: Context,
    id: string,
    run: (client: RemoteBackendClient, localId: string) => Promise<unknown>,
    map?: (result: unknown) => unknown,
    status: 200 | 201 | 202 | 204 = 200,
  ): Promise<Response | null> => {
    if (!hasRemoteGetter || !isRemoteRef(id)) return null;
    const remoteClient = resolveClient();
    if (!remoteClient) {
      return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
    }
    try {
      const result = await run(remoteClient, toLocalId(id));
      if (status === 204) return c.body(null, 204);
      return c.json((map ? map(result) : result) as never, status);
    } catch (err) {
      const mapped = mapRemoteError(c, err);
      if (mapped) return mapped;
      throw err;
    }
  };

  const resolveUserId = opts.resolveUserId ?? (() => LOCAL_USER_ID);
  /**
   * ADR-140 Ф2: группы пользователя запроса (снимок claim'а IdP). Фабрика
   * кладёт их в принципал хода **при приёме ввода** — дальше группы не
   * пересчитываются (снимок, ADR-106 Ф4). Не задана — групп нет (fail-closed).
   */
  const resolveUserGroups = opts.resolveUserGroups ?? (() => [] as readonly string[]);
  /**
   * Роли пользователя запроса для ACL моделей. Не заданы — ролей нет; локальный
   * владелец standalone получает `ADMIN` внутри резолвера принципала
   * (`resolveSessionModelAccessPrincipal`, инвариант 19), поэтому единственного
   * пользователя ACL запереть не может даже без этой опции.
   */
  const resolveUserRoles = opts.resolveUserRoles ?? (() => undefined);
  const resolveOwner = opts.resolveOwner ?? resolveUserId;
  const forkWithOwner = opts.forkWithOwner ?? false;
  const resolveAuthor = opts.resolveAuthor ?? (() => LOCAL_USER_ID);
  const resolveDefaultAgent = opts.resolveDefaultAgent ?? (() => DEFAULT_AGENT_ID);
  const publishRenamed = opts.publishRenamed ?? true;
  const publishDeletedBefore = opts.publishDeletedBefore ?? true;
  const promptMiddleware = opts.promptMiddleware ?? [];
  const forkMiddleware = opts.forkMiddleware ?? [];
  const mergeMiddleware = opts.mergeMiddleware ?? [];
  const messages: SessionRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  // Лимиты заметок (`context.stickyNotes`) резолвит их под-фабрика
  // (`sessions-notes.ts`, ADR-095 шаг S2): дефолт 50/2000 — там же.
  /**
   * Принципал ответа на подтверждение по умолчанию (standalone): единственный
   * локальный пользователь, роль `ADMIN` (как и весь core-режим). Backend
   * передаёт реального пользователя и его роли (`opts.resolvePermissionResponder`).
   */
  const defaultPermissionResponder = async (c: Context): Promise<AuthorityPrincipal> => ({
    kind: 'user',
    id: (await resolveUserId(c)) || LOCAL_USER_ID,
    roles: ['ADMIN'],
    groups: [...(resolveUserGroups(c) ?? [])],
  });
  // ADR-052 (этап I): scope-гейты service-key.
  const scoped = opts.scopeGuard ?? requireScope;

  /**
   * Снимок «кто обращается» для ACL моделей.
   *
   * Применяется только если это **владелец** сессии (проверка внутри
   * `resolveSessionModelAccessPrincipal`): ACL моделей — про владельца, а не
   * про запросившего.
   */
  const modelAccessSnapshot = async (c: Context): Promise<ModelAccessPrincipalSnapshot> => ({
    userId: (await resolveUserId(c)) || LOCAL_USER_ID,
    roles: resolveUserRoles(c),
    groups: resolveUserGroups(c),
  });

  /**
   * Единый шов принуждения ACL моделей на HTTP: `null` — доступ есть, иначе готовый
   * ответ `403 MODEL_FORBIDDEN` с `details{provider, model}`.
   *
   * Почему ответ, а не исключение: три точки входа (приём промпта, создание
   * сессии, установка пары в настройки) отвечают одинаково — текст, код, `details`.
   * Опция `modelAccess` не задана — проверки нет (поведение прежних версий).
   */
  const ensureModelAccess = async (
    c: Context,
    subject: ModelAccessOwnerSubject,
    pairs: readonly ModelPairRef[],
  ): Promise<Response | null> => {
    const gate = deps.modelAccess;
    if (!gate || pairs.length === 0) return null;
    const forbidden = await findForbiddenModelAccess({
      gate,
      session: subject,
      snapshot: await modelAccessSnapshot(c),
      pairs,
    });
    if (!forbidden) return null;
    const provider = forbidden.provider ?? '';
    const model = forbidden.model ?? '';
    return c.json({
      error: {
        code: 'MODEL_FORBIDDEN',
        message: messages.modelForbidden?.(c, provider, model)
          ?? `Модель ${provider}/${model} недоступна этому пользователю — выберите другую модель`,
        details: { provider, model },
      },
    }, 403);
  };

  /**
   * п.13: ограничения проекта (`project.llm.allowedAgents`/`allowedModels`).
   *
   * `null` — значение допустимо (или проект ограничений не задал), иначе
   * готовый ответ `403 AGENT_FORBIDDEN`/`MODEL_FORBIDDEN` с `details`.
   *
   * Проверяются только **явно заданные** значения запроса: дефолты проекта
   * валидируются при записи проекта (и входят в собственные списки), а
   * недостающая половина пары резолвится каталогом — отказ здесь подменил бы
   * диагностику `MODEL_NOT_IN_CATALOG`.
   *
   * Шов **один** на создание и `PATCH` (инвариант 16: проверка на границе, а не
   * россыпью в обработчиках); движок спрашивает тот же резолвер
   * (`resolveProjectConstraints`) — правило не расходится.
   */
  const ensureProjectLlmConstraints = async (
    c: Context,
    args: {
      projectId: string | undefined;
      agentRole?: string | undefined;
      provider?: string | undefined;
      model?: string | undefined;
    },
  ): Promise<Response | null> => {
    if (!args.projectId || !deps.projectStore) return null;
    const project = await deps.projectStore.load(args.projectId).catch(() => null);
    const constraints: ProjectLlmConstraints | undefined = resolveProjectConstraints(project);
    if (!constraints) return null;

    const agent = args.agentRole?.trim();
    if (agent && !isAgentAllowedInProject(constraints, agent)) {
      return c.json({
        error: {
          code: 'AGENT_FORBIDDEN',
          message: `Агент "${agent}" не разрешён в проекте — выберите другого`,
          details: { projectId: args.projectId, agent },
        },
      }, 403);
    }

    if (!isModelAllowedInProject(constraints, args.provider, args.model)) {
      const provider = args.provider?.trim() ?? '';
      const model = args.model?.trim() ?? '';
      return c.json({
        error: {
          code: 'MODEL_FORBIDDEN',
          message: `Модель ${provider}/${model} не разрешена в проекте — выберите другую`,
          details: { projectId: args.projectId, provider, model },
        },
      }, 403);
    }

    return null;
  };

  /**
   * ADR-126 §2: рабочий каталог сессии для `@file` — привязанный git-worktree
   * (ADR-114) или workspace проекта.
   *
   * Путь проекта резолвится тем же правилом, что и в snippet-routes
   * (`resolveProjectWorkspace` из сборки), иначе относительный workspace
   * смотрелся бы относительно cwd процесса.
   */
  const resolveSessionWorkspace = async (
    session: Pick<Session, 'projectId' | 'worktree'>,
  ): Promise<string | undefined> => {
    const worktreeDir = session.worktree?.directory?.trim();
    if (worktreeDir) return worktreeDir;
    const projectWorkspace = await resolveProjectWorkspaceOnly(session);
    // Сессия без проекта: тот же фоллбек, что у `_resolveWorkingDir`
    // оркестратора (`!` резолвит `.synth/scripts` из default workspace).
    return projectWorkspace ?? deps.defaultWorkingDir;
  };

  /**
   * ADR-126 §4: проектные сниппеты — **всегда** workspace проекта, а не
   * worktree сессии (решение владельца 2026-11-14). Сниппет — уровень проекта,
   * а не ветки; trust и редактор в панели «Проект» смотрят на тот же каталог.
   */
  const resolveProjectWorkspaceOnly = async (
    session: Pick<Session, 'projectId'>,
  ): Promise<string | undefined> => {
    const projectId = session.projectId;
    if (!projectId) return undefined;
    if (deps.resolveProjectWorkspace) {
      const resolved = await deps.resolveProjectWorkspace(projectId).catch(() => undefined);
      if (resolved) return resolved;
    }
    const project = await deps.projectStore?.load(projectId).catch(() => null);
    return project?.workspace;
  };

  /**
   * ADR-071/безопасность: доступ к локальной сессии. Standalone — однопользовательский
   * режим (владелец `local`); легаси-сессии без владельца считаются доступными,
   * чтобы не ломать существующие данные. Backend переопределяет через opts.canAccess.
   * ADR-089: `opts.resolveCanAccessExtra` (напр. участник проекта / LEAD) даёт доступ
   * по id, если базовый `canAccess` отказал.
   */
  const canAccessSession = createSessionAccessPredicate({
    canAccess: opts.canAccess,
    resolveCanAccessExtra: opts.resolveCanAccessExtra,
    localUserId: LOCAL_USER_ID,
    localOwnerResolver: opts.localOwnerResolver,
  });

  /**
   * Авторизация сессий как инвариант на префиксе: guard вешается один раз до
   * маршрутов и покрывает все `:id`-маршруты (включая будущие). `requireAuth`
   * идёт в той же цепочке ДО guard'а — иначе `resolveUserId` не имел бы
   * пользователя. Remote-ref (`remote:<uuid>`) пропускается: проверка — на
   * удалённой стороне (ADR-042).
   *
   * ADR-148 (этап 2): загрузчик сессии — **метаданные без истории**
   * (`getSessionMeta`). Правила доступа читают только атрибуты записи сессии
   * (`ownerId`/`userId`/`projectId`), поэтому результат проверки не меняется, а
   * стоимость перестаёт зависеть от длины истории: сегодня `getSession` здесь
   * читал весь документ на КАЖДЫЙ `:id`-запрос (замеры: `/questions` и
   * `/permissions` 16 с на сессии из 3829 сообщений — сам обработчик историю не
   * читает вовсе, платил только guard).
   */
  const sessionAccessGuard = createSessionAccessGuard({
    param: 'id',
    resolveSession: (id) => sessionManager.getSessionMeta(id),
    resolveUserId,
    isAllowed: async (session, c, userId, access) => {
      if ((await opts.resolveElevated?.(c)) ?? false) return true;
      return canAccessSession(session, c, userId, access);
    },
    messages: { sessionNotFound: messages.sessionNotFound, forbidden: messages.forbidden, archived: messages.archived },
    skipForId: (id) => hasRemoteGetter && isRemoteRef(id),
    // `POST /sessions/:id/view` и `POST /sessions/:id/dismiss-error` пишут
    // durable-метки **просмотра** (`viewedTurnKey` / `dismissedErrorTurnKey`), но
    // право на обе — чтение сессии (человек, открывший чат, отмечает; в т.ч.
    // VIEWER проекта): guard иначе дал бы write по HTTP-методу и 403 у читателя.
    // Инвариант «любой клиент снимает метку у всех» без этого не выполняется:
    // читатель проекта не смог бы погасить плашку ошибки ни у себя, ни у других.
    forceReadAccess: (path) => /\/(view|dismiss-error)\/?$/.test(path),
    // PROP-154 (Ф1): whitelist write в архивную сессию — форк (ребёнок активный),
    // разархивация (снятие самой метки) и `PATCH` на **сам** ресурс
    // (`PATCH /:id` — перенос `projectId`/`project_id`, в т.ч. `null` = «в проект
    // по умолчанию»; тело в guard'е не читается — «архивная без projectId»
    // решает хендлер по набору ключей). Сравнение — с концом пути и id сессии,
    // без арифметики сегментов: счёт сегментов зависел от монтажного префикса и
    // на `/sessions` пропускал `PATCH /:id/<подресурс>` (например `/:id/view`).
    //
    // View-state-метки исключены **методо-зависимо** (`POST`, а не «любой метод
    // на этом пути»): архивная проверка в guard'е идёт по HTTP-методу, поэтому
    // whitelist обязан различать `POST /:id/view` (отметка просмотра — разрешена)
    // и, скажем, `PATCH /:id/view` (не разрешена). Без этого у архивной сессии
    // цвет названия в дереве не снимался бы никогда: `POST /:id/view` упирался в
    // `409 SESSION_ARCHIVED`, хотя `dismiss-error` пропускался — асимметрия при
    // том, что обе пишут только durable-метку в `status` (не историю/имя/проект).
    allowArchivedWrite: (path, method, sessionId) => {
      const p = path.replace(/\/+$/, '');
      const m = method.toUpperCase();
      // view-state-метки (отметка просмотра, снятие плашки ошибки) — архив не
      // преграда: это не правка замороженного содержимого, а durable-метка чтения.
      if (m === 'POST' && /\/(view|dismiss-error)$/.test(p)) return true;
      return /\/(fork|archive|unarchive)$/.test(p)
        || (m === 'PATCH' && (p === '' ? false : p.endsWith(`/${sessionId}`)));
    },
  });
  if (opts.registerAccessGuard !== false) {
    app.use('/:id', auth.requireAuth);
    app.use('/:id', sessionAccessGuard);
    app.use('/:id/*', auth.requireAuth);
    app.use('/:id/*', sessionAccessGuard);
  }

  /**
   * ADR-115: контур вложений — монтируется **внутрь** приложения сессий, то есть
   * под тем же prefix-guard'ом (вид доступа `read`/`write` решает он, инвариант 16).
   * Сервис собирается здесь: blob-порт + учёт ссылок + резолвер настроек
   * (runtime из админки применяется на каждый вызов, без рестарта).
   */
  const resolveAttachmentConfig = (): AttachmentsConfig => {
    const source = deps.attachments!.config;
    return typeof source === 'function' ? source() : source;
  };
  const attachmentService = deps.attachments
    ? new AttachmentService({
        blobs: deps.attachments.blobs,
        config: resolveAttachmentConfig,
        ...(deps.attachments.thumbnails ? { thumbnails: deps.attachments.thumbnails } : {}),
      })
    : undefined;
  if (attachmentService) {
    app.route(
      '/',
      createAttachmentRoutes(
        { sessionManager, service: attachmentService, config: resolveAttachmentConfig },
        { messages: { sessionNotFound: messages.sessionNotFound } },
      ),
    );
  }

  /**
   * ADR-130: список задач сессии (ToDo) — точечные HTTP-операции
   * (`/api/v2/sessions/:id/todos*`). Монтируется **внутрь** приложения
   * сессий, то есть под тем же prefix-guard'ом (вид доступа `read`/`write`
   * решает он, инвариант 16). Логика — в доменном сервисе
   * (`engine/todo/service.ts`), тот же, что у инструментов `todo_*`.
   * Гибрид (ADR-042/ADR-130): для `remote:`-сессии запрос форвардится на
   * удалённый backend (права/валидация — там).
   */
  app.route(
    '/',
    createSessionTodoRoutes({
      requireAuth: auth.requireAuth,
      sessionManager,
      eventBus: deps.eventBus,
      getRemoteClient: () => resolveClient() ?? null,
    }),
  );

  /**
   * ADR-126 §5: реестр скриптов проекта (`!`-запуск) — HTTP-контур
   * (`/api/v2/sessions/:id/scripts*`). Монтируется **внутрь** приложения
   * сессий, то есть под тем же prefix-guard'ом (вид доступа `read`/`write`
   * решает он, инвариант 16). Логика запуска — в доменном сервисе
   * (`engine/scripts/service.ts`), тот же, что у тулов `script_list`/
   * `script_run`.
   *
   * Сервиса нет (деградированное хранилище: фоновые процессы не создаются) —
   * контура нет: маршруты не монтируются вовсе (404, как у `/processes`).
   *
   * Гибрид (ADR-042/ADR-126 §5): для `remote:`-сессии запрос форвардится на
   * удалённый backend (права/валидация — там).
   */
  if (deps.scriptService) {
    app.route(
      '/',
      createSessionScriptRoutes(
        {
          requireAuth: auth.requireAuth,
          sessionManager,
          scriptService: deps.scriptService,
          // Рабочий каталог сессии — worktree или workspace проекта (там
          // лежат декларации `.synth/scripts`).
          resolveWorkingDir: resolveSessionWorkspace,
          getRemoteClient: () => resolveClient() ?? null,
          ...(deps.permissionConfig ? { permissionConfig: deps.permissionConfig } : {}),
          ...(deps.commandAudit ? { commandAudit: deps.commandAudit } : {}),
        },
        {
          messages: opts.scriptMessages,
        },
      ),
    );
  }

  /**
   * ADR-106 Ф4 (шаг C): смена режима сессии — **вторая** привилегия, отдельная
   * от доступа к сессии (доступ решает prefix-guard выше). Guard решает, чей это
   * режим: одиночная сессия — общий режим (прежнее поведение), многопользовательская
   * — режим только того, кто его выставил (`modeByPrincipal`), иначе смена
   * режима одним участником меняла бы решения для ходов другого.
   *
   * Проверка — на границе (инвариант 16): обработчик только применяет решение.
   */
  const sessionModeGuard = createSessionModeGuard({
    param: 'id',
    // ADR-148: guard'у нужны только атрибуты доступа (`ownerId`/`userId`/
    // `participants`/`projectId`) — метаданные без истории.
    resolveSession: (id) => sessionManager.getSessionMeta(id),
    resolveUserId,
    resolveParticipants: async (session) => {
      if (!session.projectId || !deps.projectStore) {
        return deriveSessionParticipants(session, null);
      }
      const project = await deps.projectStore.load(session.projectId).catch(() => null);
      return deriveSessionParticipants(session, project);
    },
    resolveElevated: async (c) => (await opts.resolveElevated?.(c)) ?? false,
    messages: { sessionNotFound: messages.sessionNotFound, forbidden: messages.forbidden },
    skipForId: (id) => hasRemoteGetter && isRemoteRef(id),
  });

  /**
   * F-P2 (security-аудит, HIGH): security-поля сессии — **вторая** привилегия,
   * отдельная от доступа к сессии. Prefix-guard пропускает `PATCH /:id` по
   * write-доступу (участник проекта OWNER/EDITOR), но `settings.permission`,
   * `settings.mcpToolSettings`, `settings.executorProfile` и
   * `settings.browserProfile` меняют политику **исполнения**: их правка чужим
   * участником снимает подтверждения и периметр у ходов владельца (и, через
   * живое наследование ADR-029, у потомков сессии).
   *
   * Правило: владелец сессии, сессия без владельца либо сквозной доступ
   * (ADMIN/LEAD). Блокируется только **фактическое изменение** значения — UI
   * присылает `settings` снимком, и «эхо» неизменённого `permission` не должно
   * давать 403 (см. `session-security-fields-guard.ts`).
   */
  const sessionSecurityFieldsGuard = createSessionSecurityFieldsGuard({
    param: 'id',
    // ADR-148: правилу нужны атрибуты записи (`ownerId`/`userId`/`settings`) —
    // метаданные без истории.
    resolveSession: (id) => sessionManager.getSessionMeta(id),
    resolveUserId,
    resolveElevated: async (c) => (await opts.resolveElevated?.(c)) ?? false,
    messages: { forbidden: messages.forbidden },
    skipForId: (id) => hasRemoteGetter && isRemoteRef(id),
  });

  /**
   * F-P1 (security-аудит, HIGH): `parentId` — идентификатор **чужого ресурса**,
   * приходящий в ТЕЛЕ запроса, поэтому prefix-guard (`/:id`) его не видит.
   *
   * Последствия отсутствия проверки: (1) создав сессию с `parentId` любой чужой
   * сессии, автор получает её `settings.permission` в свои эффективные правила
   * (живое наследование ADR-029); (2) одобрение инструмента «Разрешить в
   * сессии» в такой сессии дописывает правило **в чужую** родительскую сессию
   * (оркестратор). Поэтому проверка — здесь, на границе: id из запроса
   * проверяется ДО использования (инвариант 16).
   *
   * Правило доступа к родителю — то же, что у `:id`-маршрутов (единый
   * `canAccessSession`), вид доступа — **`write`**: ребёнок пишет гранты в
   * родителя. Сквозной доступ (ADMIN/LEAD) — как и везде. Remote-ref
   * (`remote:<uuid>`) пропускается: доступ проверит удалённая сторона.
   *
   * `null` — доступ есть, `Response` — отказ (400 «родителя нет», 403 «нет
   * доступа»).
   */
  const ensureParentAccess = async (
    c: Context,
    parentId: string,
    owner: string,
  ): Promise<Response | null> => {
    if (hasRemoteGetter && isRemoteRef(parentId)) return null;
    // Метаданные без истории (ADR-148): проверке нужны только атрибуты записи.
    const parent = await sessionManager.getSessionMeta(parentId);
    if (!parent) {
      // Чужой/несуществующий id неразличимы — 400 «родительская сессия не
      // найдена» (существование чужой сессии не подтверждаем отдельным кодом).
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.parentNotFound(c) } }, 400);
    }
    if ((await opts.resolveElevated?.(c)) ?? false) return null;
    if (await canAccessSession(parent, c, owner, 'write')) return null;
    return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  };

  /**
   * F-P1b (security-аудит, HIGH): `projectId` — идентификатор **чужого ресурса**,
   * приходящий в ТЕЛЕ запроса, поэтому prefix-guard (`/:id`) его не видит.
   *
   * Последствия отсутствия проверки: (1) `POST /` с чужим `projectId` создаёт
   * сессию в чужом проекте, а её рабочая директория — `project.workspace`
   * (`orchestrator._resolveProjectWorkspace`), то есть file/shell/git-тулы
   * сессии начинают работать в чужом дереве; (2) `PATCH /:id { projectId }`
   * (перенос между проектами, ADR-142) отправлял сессию в проект, на который у
   * пользователя нет прав. Поэтому проверка — здесь, на границе, ДО
   * использования id (инвариант 16).
   *
   * Правило доступа — **редактирование контента проекта** (владелец проекта /
   * участник `EDITOR`), плюс сквозной доступ ADMIN/LEAD (`opts.resolveElevated`).
   * Участник `VIEWER` получает 403 — осознанное следствие инварианта 21 «read не
   * расширяет права на изменение»: ходы сессии пишут в workspace проекта.
   *
   * Remote-ref (`remote:<uuid>`) пропускается: доступ проверит удалённая сторона.
   * `opts.canEditProject` не задан (standalone, один локальный пользователь) —
   * проверки прав нет, поведение прежнее.
   *
   * `null` — доступ есть; `Response` — отказ (400 «проекта нет», 403 «нет доступа»).
   */
  const ensureProjectEditAccess = async (
    c: Context,
    projectId: string | undefined,
    userId: string,
    checkOpts: { rejectArchived?: boolean } = {},
  ): Promise<Response | null> => {
    if (!projectId) return null;
    if (hasRemoteGetter && isRemoteRef(projectId)) return null;
    // Хранилища проектов нет (сборка без проектов) — проверять нечего.
    if (!deps.projectStore) return null;
    const project = await deps.projectStore.load(projectId);
    if (!project) {
      // Чужой/несуществующий проект неразличимы — 400 «проект не найден» (тот
      // же код, что у переноса сессии): существование чужого проекта отдельным
      // кодом не подтверждаем.
      return c.json({ error: { code: 'PROJECT_NOT_FOUND', message: 'Проект не найден' } }, 400);
    }
    const elevated = (await opts.resolveElevated?.(c)) ?? false;
    if (!elevated && opts.canEditProject && (await opts.canEditProject(c, project, userId)) !== true) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    }
    // PROP-154 (Ф1): архивный проект — read-only, поэтому **новая сессия** в нём
    // не создаётся (её file/shell/git-тулы писали бы в замороженное дерево).
    // Проверка — только для создания (`rejectArchived`): перенос сессии между
    // проектами остаётся разрешённым (whitelist read-only сессии/проекта).
    if (checkOpts.rejectArchived && project.archivedAt !== undefined) {
      return c.json(
        { error: { code: 'PROJECT_ARCHIVED', message: 'Проект в архиве — изменения запрещены' } },
        409,
      );
    }
    return null;
  };

  /**
   * F-P1c (security-аудит): `source_session_id` — тоже идентификатор чужого
   * ресурса в **теле** запроса (`POST /:id/messages/merge`,
   * `POST /:id/references`). Prefix-guard проверяет только целевую сессию из
   * пути, а источник читается без проверки — так можно было скопировать
   * сообщения любой сессии в свою (и получить ссылку на чужие сообщения).
   *
   * Правило доступа к источнику — **чтение** (владелец, участник проекта с
   * правом чтения, `ADMIN`/`LEAD`): содержимое источника только читается.
   * `remote:` — проверяет удалённая сторона; несуществующий источник — `404`.
   */
  const ensureSourceSessionAccess = async (
    c: Context,
    sourceSessionId: string,
    userId: string,
  ): Promise<Response | null> => {
    if (hasRemoteGetter && isRemoteRef(sourceSessionId)) return null;
    const source = await sessionManager.getSessionMeta(sourceSessionId);
    if (!source) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if ((await opts.resolveElevated?.(c)) ?? false) return null;
    if (await canAccessSession(source, c, userId, 'read')) return null;
    return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  };

  /**
   * ADR-036: право раскрыть реальные значения секретов читателю сессии.
   *
   * Политика задаётся backend'ом (`opts.canRevealSecrets`); дефолт — только
   * владелец сессии (fail-closed). Проверка — здесь, в ОДНОЙ точке: обработчики
   * только форматируют ответ по решению (инвариант 16 — правило не дублируется
   * между guard'ом и обработчиком).
   *
   * ADR-151 (аудит F-4): роль `AUDITOR` значения не раскрывает даже когда
   * политика бэкенда её пропускает — аудит видит, что секреты есть (маски), но
   * не материал. Владельца запрет не касается: свои значения он видит всегда,
   * роли лишь добавляют права, а не отнимают их.
   */
  const resolveCanRevealSecrets = async (
    c: Context,
    session: SessionSecretsSubject,
    userId?: string,
  ): Promise<boolean> => {
    const owner = session.ownerId ?? session.userId;
    if (owner) {
      const uid = userId ?? (await resolveUserId(c));
      if (owner === uid) return true;
      // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) — локальный.
      if (opts.localOwnerResolver && (await opts.localOwnerResolver.isLocalOwner(owner))) {
        if (await opts.localOwnerResolver.isLocalOwner(uid)) return true;
      }
    }
    // Роль аудита: наблюдение без раскрытия (ADR-151, F-4). Проверка — до
    // политики бэкенда, иначе `AUDITOR` попал бы в неё как «полный читатель».
    if (opts.resolveAuditor && (await opts.resolveAuditor(c))) return false;
    if (opts.canRevealSecrets) return (await opts.canRevealSecrets(c, session)) === true;
    return false;
  };

  /**
   * ADR-151 (аудит F-4): право читать САМУ карту обфускации (плейсхолдеры и
   * маски) — владелец, политика бэкенда (`ADMIN`) либо роль аудита.
   *
   * Отдельно от `resolveCanRevealSecrets` именно потому, что это разные
   * привилегии: аудит состав карты видит, значения — нет. Правило маски/значения
   * одно (`decideSessionSecretsAccess` в `server/session-secrets.ts`).
   */
  const resolveCanReadSecretMasks = async (
    c: Context,
    session: Session,
    userId?: string,
  ): Promise<boolean> => {
    if (await resolveCanRevealSecrets(c, session, userId)) return true;
    return opts.resolveAuditor ? (await opts.resolveAuditor(c)) === true : false;
  };

  /**
   * ADR-036: сериализация сессии ДЛЯ ОТВЕТА — реальные значения секретов
   * (`messages[].metadata.secrets`) отдаются только читателю с правом
   * раскрытия; остальным — тот же разговор без значений (ключи-плейсхолдеры
   * остаются, клиент показывает «значение скрыто»).
   *
   * Очистка — на КОПИИ ответа: сохранённая сессия не мутируется.
   */
  const serializeForReader = async (
    c: Context,
    session: Session,
    userId?: string,
    serializeOpts?: Pick<
      SerializeSessionOptions,
      'includeMessages' | 'includePromptStates' | 'contextOptimizer' | 'pendingApprovals'
    >,
  ) => {
    const canReveal = await resolveCanRevealSecrets(c, session, userId);
    return serializeSession(session, {
      agentRegistry,
      redactSecrets: !canReveal,
      // ADR-149: `status.recovery` + `status.recovery_exhausted` — из
      // метаданных сессии и бюджета (история не читается).
      ...(deps.recoveryBudget ? { recoveryBudget: deps.recoveryBudget } : {}),
      ...serializeOpts,
    });
  };

  // ===========================================================================
  // ADR-095 шаг S11: CRUD сессии и «Стоп» — под-фабрики
  // `routes/sessions-crud.ts` (`createSessionCrudRoutes`).
  //
  // Монтируются **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа к ресурсу в обработчиках нет). Дословно
  // прежними остались: проекция `allowedProjects` до RBAC и до порта
  // (`checkServiceProjectProjection`, ADR-052), проверки `parentId`/`projectId`
  // из тела (инвариант 32: швы `ensureParentAccess`/`ensureProjectEditAccess`),
  // создание через funnel `RequestSessionService` с публикацией `session.created`
  // (инварианты 15/18), security-поля `PATCH` за route-level guard'ом
  // (`session-security-fields-guard.ts`, инвариант 33), перенос между проектами
  // через `SessionMoveService` (ADR-142), сводки без истории (`SUMMARY_SERIALIZE_OPTS`,
  // ADR-148) и порядок публикаций `renamed → updated → moved → worktree.updated`.
  //
  // Четыре под-фабрики вместо одной — потому что группы роутов в файле были
  // разделены другими монтированиями (`optimization`, `notes`, `prompt`,
  // `messages`): порядок регистрации обязан совпасть с прежним.
  // ===========================================================================
  app.route(
    '/',
    createSessionCrudRoutes({
      requireAuth: auth.requireAuth,
      scoped,
      sessionManager,
      eventBus,
      queueManager,
      orchestrator,
      messages,
      agentRegistry,
      serializeForReader,
      hasRemoteGetter,
      resolveClient,
      mapRemoteError,
      resolveUserId,
      resolveOwner,
      resolveDefaultAgent,
      publishRenamed,
      publishDeletedBefore,
      ensureParentAccess,
      ensureProjectEditAccess,
      ensureModelAccess,
      ensureProjectLlmConstraints,
      sessionSecurityFieldsGuard,
      sessionModeGuard,
      ...(deps.contextOptimizer ? { contextOptimizer: deps.contextOptimizer } : {}),
      ...(deps.requestSessionService ? { requestSessionService: deps.requestSessionService } : {}),
      ...(deps.attachments ? { attachments: deps.attachments } : {}),
      ...(deps.projectStore ? { projectStore: deps.projectStore } : {}),
      ...(deps.worktreeService ? { worktreeService: deps.worktreeService } : {}),
      ...(deps.moveService ? { moveService: deps.moveService } : {}),
      ...(deps.securityAudit ? { securityAudit: deps.securityAudit } : {}),
      ...(deps.executionProfileCatalog ? { executionProfileCatalog: deps.executionProfileCatalog } : {}),
      ...(deps.browserProfileCatalog ? { browserProfileCatalog: deps.browserProfileCatalog } : {}),
      ...(opts.resolveElevated ? { resolveElevated: opts.resolveElevated } : {}),
      ...(opts.resolveMemberProjectIds ? { resolveMemberProjectIds: opts.resolveMemberProjectIds } : {}),
      ...(opts.localOwnerResolver ? { localOwnerResolver: opts.localOwnerResolver } : {}),
      ...(opts.onSessionCreated ? { onSessionCreated: opts.onSessionCreated } : {}),
      ...(opts.onSessionDeleted ? { onSessionDeleted: opts.onSessionDeleted } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S11: сводки сессии — `GET /:id/status|prompt|memory` —
  // под-фабрика `routes/sessions-crud.ts` (`createSessionSummaryRoutes`).
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Сводки — **без истории**
  // (ADR-148): состояние хода/очереди читается из метаданных записи сессии,
  // состав промпта (ADR-070 §2.5) и память сессии (ADR-107) собираются на её
  // стороне (гибрид форвардится, ADR-042), проекция service-key — до порта.
  // ===========================================================================
  app.route(
    '/',
    createSessionSummaryRoutes({
      requireAuth: auth.requireAuth,
      scoped,
      sessionManager,
      orchestrator,
      queueManager,
      messages,
      forwardRemoteSession,
      hasRemoteGetter,
      resolveClient,
      mapRemoteError,
      resolveUserId,
      ...(deps.contextOptimizer ? { contextOptimizer: deps.contextOptimizer } : {}),
      ...(deps.memory ? { memory: deps.memory } : {}),
      ...(deps.projectStore ? { projectStore: deps.projectStore } : {}),
    }),
  );

  // ===========================================================================
  // ADR-119 / ADR-095 шаг S5: оптимизация контекста (вкладка «Контекст») —
  // под-фабрика `routes/sessions-optimization.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся): доступ решает прежний prefix-guard ресурса
  // (инвариант 16), после сохранения публикуется `session.updated` (инвариант 27),
  // а `remote:`-сессия форвардится в свой мир (ADR-042) — свой провод группы
  // (`getRemoteClient` напрямую, как было здесь).
  // ===========================================================================
  app.route(
    '/',
    createSessionOptimizationRoutes({
      requireAuth: auth.requireAuth,
      sessionManager,
      eventBus,
      agentRegistry,
      messages,
      ...(deps.contextOptimizer ? { contextOptimizer: deps.contextOptimizer } : {}),
      ...(deps.getRemoteClient ? { getRemoteClient: deps.getRemoteClient } : {}),
    }),
  );

  // ===== ADR-071 §2.4: MCP-скоуп сессии (вкладка «Сессия»/MCP) =====
  //
  // Общая реализация для standalone/гибрида. Managed backend регистрирует
  // собственные `/:id/mcp` РАНЬШЕ core-фабрики и сохраняет прежнюю, более
  // строгую политику (владелец|ADMIN) — порядок регистрации оставляет её в силе.
  // Доступ core-версии — prefix-guard ресурса (инвариант 16).

  /** Эффективный MCP-скоуп сессии (включая отключённые серверы с причиной). */
  const buildSessionMcpPayload = async (session: Session) => {
    const servers = await orchestrator.resolveMcpServers(session);
    return {
      servers,
      enabled: servers.filter((s) => s.enabled).map((s) => s.name),
      disabled: servers.filter((s) => !s.enabled).map((s) => s.name),
      mcpServers: session.settings.mcpServers ?? [],
      mcpDisabledServers: session.settings.mcpDisabledServers ?? [],
    };
  };

  app.get('/:id/mcp', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.getSessionMcp(toLocalId(id));
        return c.json(remote as Record<string, unknown>);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 этап 2: MCP-скоуп считается по настройкам/проекту сессии — истории
    // не требует (метаданные с очередью вместо полного документа).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    return c.json(await buildSessionMcpPayload(session));
  });

  app.put('/:id/mcp', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        const remote = await remoteClient.updateSessionMcp(toLocalId(id), body);
        return c.json(remote as Record<string, unknown>);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = sessionMcpUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.error.message } }, 400);
    }

    const { name, enabled, mcpServers, mcpDisabledServers } = parsed.data;
    const known = new Set((await orchestrator.resolveMcpServers(session)).map((s) => s.name));
    const toValidate = name !== undefined
      ? [name]
      : [...(mcpServers ?? []), ...(mcpDisabledServers ?? [])];
    for (const serverName of toValidate) {
      if (!known.has(serverName)) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: `MCP-сервер "${serverName}" не найден` },
        }, 400);
      }
    }

    // Тоггл/список — метаданные сессии: точечная правка под локом порта
    // (история и очередь не перезаписываются). `updatedAt` двигается — паритет
    // с прежним `updateSession` (вкладка MCP меняет состояние хода).
    const scoped = await sessionManager.mutateMeta(id, (meta) => {
      if (name !== undefined) {
        // Точечный toggle: enabled → session.enabled; disabled → opt-out.
        const enabledList = new Set(meta.settings.mcpServers ?? []);
        const disabledList = new Set(meta.settings.mcpDisabledServers ?? []);
        if (enabled === false) {
          enabledList.delete(name);
          disabledList.add(name);
        } else {
          enabledList.add(name);
          disabledList.delete(name);
        }
        meta.settings.mcpServers = [...enabledList];
        meta.settings.mcpDisabledServers = [...disabledList];
      } else {
        if (mcpServers !== undefined) meta.settings.mcpServers = mcpServers;
        if (mcpDisabledServers !== undefined) meta.settings.mcpDisabledServers = mcpDisabledServers;
      }
      return meta.settings;
    });
    if (!scoped.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Свежий снимок — для события и ответа (запись могла пройти после чтения).
    const updatedSession = (await sessionManager.getSession(id)) ?? session;
    eventBus.publish(updatedSession.id, 'session.updated', serializeSession(updatedSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }));
    return c.json(await buildSessionMcpPayload(updatedSession));
  });

  // ===== ADR-036: карта обфускации сессии (вкладка «Безопасность») =====
  //
  // Managed backend регистрирует собственный `/:id/secrets` раньше core-фабрики
  // (`createSessionSecretsGuard` — владелец|ADMIN значения, +AUDITOR маски) и
  // сохраняет эту политику. Core-версия обслуживает standalone/гибрид: право —
  // `resolveCanReadSecretMasks` (маски) и `resolveCanRevealSecrets` (значения).
  // Нет права на маски → 403; нет права на значения при `?with_secrets=1` → 403.
  //
  // PROP-145 (закрытие долга): форма ответа — `{sessionId, placeholders[], secrets}`
  // (`server/session-secrets.ts`, тот же шов у backend): по умолчанию `secrets`
  // содержит маски для legacy-значений и пусто для vault-ссылок; значения — только
  // по явному `?with_secrets=1` И при праве раскрытия (ADR-151, аудит F-4:
  // `with_secrets` — намерение, а не право).
  app.get('/:id/secrets', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const withSecrets = wantsSessionSecretValues(c.req.query('with_secrets'));
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        // Право раскрытия удалённой сессии решает её стор (там же и её роли);
        // `sessionId` в ответе — ссылка на сущность удалённого мира.
        const remote = (await remoteClient.getSessionSecrets(toLocalId(id), { withSecrets })) as Record<string, unknown>;
        return c.json({ ...remote, sessionId: toRemoteRef(toLocalId(id)) });
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Две привилегии (инвариант 16: проверка — на границе, а не в сборке ответа).
    const canReadMasks = await resolveCanReadSecretMasks(c, session);
    if (!canReadMasks) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    }
    const canReveal = await resolveCanRevealSecrets(c, session);
    if (withSecrets && !canReveal) {
      return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    }
    return c.json(buildSessionSecretsPayload(session, { withSecrets: withSecrets && canReveal }));
  });

  // ===========================================================================
  // ADR-095 шаг S2: заметки сессии (Sticky Notes) — под-фабрика
  // `routes/sessions-notes.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом ресурса
  // (инвариант 16: в обработчиках проверок доступа нет). Лимиты — instance-wide
  // (`context.stickyNotes`), резолвер читается при каждой операции.
  // ===========================================================================
  app.route(
    '/',
    createSessionNotesRoutes({
      requireAuth: auth.requireAuth,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      messages: {
        sessionNotFound: messages.sessionNotFound,
        contentRequired: messages.contentRequired,
        noteTooLong: messages.noteTooLong,
        noteLimitReached: messages.noteLimitReached,
        noteNotFound: messages.noteNotFound,
      },
      getStickyNoteLimits: opts.getStickyNoteLimits,
    }),
  );

  // GET /api/v2/sessions/:id/stats — статистика по агентам/пользователям
  // (ADR-070 §2.6): usage сообщений + рекурсивный usage саб-агентов (tool `task`).
  //
  // ADR-095 шаг S11: реализация — под-фабрика `routes/sessions-crud.ts`
  // (`createSessionStatsRoutes`), монтируется **внутрь** приложения сессий на
  // прежнем месте — доступ решает тот же prefix-guard (инвариант 16), а гибрид
  // форвардится на сторону сессии (usage считается по её истории).
  app.route(
    '/',
    createSessionStatsRoutes({
      requireAuth: auth.requireAuth,
      scoped,
      sessionManager,
      orchestrator,
      messages,
      forwardRemoteSession,
      hasRemoteGetter,
      resolveClient,
      mapRemoteError,
      resolveUserId,
      ...(deps.profilesStore ? { profilesStore: deps.profilesStore } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S10: приём сообщения сессии — `POST /:id/prompt` — под-фабрика
  // `routes/sessions-prompt.ts` (`createSessionPromptRoutes`).
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Цепочка обёрток
  // собирается там же и в том же составе:
  // `chainMiddleware([auth.requireAuth, scoped('sessions:prompt'), ...promptMiddleware])`
  // — rate limiter бэкенда по-прежнему идёт после auth и scope-гейта. Приём,
  // очередь (`enqueueUserMessage`/`enqueueSteerMessage`), вложения, `@user`/
  // `@file`/`#`/`&`, контекст терминала, идемпотентность и лимиты уехали
  // дословно; хелперы с другими потребителями переданы явно (см. шапку модуля).
  // ===========================================================================
  app.route(
    '/',
    createSessionPromptRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      chainMiddleware,
      promptMiddleware,
      sessionManager,
      eventBus,
      queueManager,
      processMessage,
      orchestrator,
      // Дефолты `DEFAULT_MESSAGES` подставлены выше (слияние `opts.messages`) —
      // здесь тексты уже разрешены.
      messages: {
        sessionNotFound: messages.sessionNotFound,
        contentRequired: messages.contentRequired,
        queueFull: messages.queueFull,
        steerLimitExceeded: messages.steerLimitExceeded,
        invalidAttachments: messages.invalidAttachments,
        attachmentsInvalid: messages.attachmentsInvalid,
        attachmentsUnavailable: messages.attachmentsUnavailable,
        attachmentsDisabled: messages.attachmentsDisabled,
        attachmentsModalityDisabled: messages.attachmentsModalityDisabled,
        attachmentsLimitExceeded: messages.attachmentsLimitExceeded,
        tooLarge: messages.tooLarge,
        providerDisabled: messages.providerDisabled,
        modelDisabled: messages.modelDisabled,
        ...(messages.agentModelNotInCatalog ? { agentModelNotInCatalog: messages.agentModelNotInCatalog } : {}),
        ...(messages.unknownMentionUsers ? { unknownMentionUsers: messages.unknownMentionUsers } : {}),
        ...(messages.invalidMentions ? { invalidMentions: messages.invalidMentions } : {}),
        ...(messages.invalidFileMentions ? { invalidFileMentions: messages.invalidFileMentions } : {}),
        ...(messages.secretReferenceDenied ? { secretReferenceDenied: messages.secretReferenceDenied } : {}),
        ...(messages.terminalContextInvalid ? { terminalContextInvalid: messages.terminalContextInvalid } : {}),
        ...(messages.terminalContextWithInterrupt ? { terminalContextWithInterrupt: messages.terminalContextWithInterrupt } : {}),
        ...(messages.subagentInputBlocked ? { subagentInputBlocked: messages.subagentInputBlocked } : {}),
      },
      resolveAuthor,
      resolveUserId,
      resolveUserGroups,
      resolveCanRevealSecrets,
      ensureModelAccess,
      isTurnActive,
      detachBlockingRuns,
      resolveSessionWorkspace,
      resolveProjectWorkspaceOnly,
      resolveAttachmentConfig,
      ...(attachmentService ? { attachmentService } : {}),
      registerAttachmentRefs,
      ...(deps.attachments ? { attachments: { ...(deps.attachments.blobRefs ? { blobRefs: deps.attachments.blobRefs } : {}) } } : {}),
      ...(deps.projectStore ? { projectStore: deps.projectStore } : {}),
      ...(deps.profilesStore ? { profilesStore: deps.profilesStore } : {}),
      ...(deps.llmAvailability ? { llmAvailability: deps.llmAvailability } : {}),
      ...(deps.resolveModelGroupVariant ? { resolveModelGroupVariant: deps.resolveModelGroupVariant } : {}),
      ...(deps.budgetAdmission ? { budgetAdmission: deps.budgetAdmission } : {}),
      ...(deps.snippetService ? { snippetService: deps.snippetService } : {}),
      ...(deps.vaultSecrets ? { vaultSecrets: deps.vaultSecrets } : {}),
      ...(deps.secretAuthority ? { secretAuthority: deps.secretAuthority } : {}),
      ...(deps.securityAudit ? { securityAudit: deps.securityAudit } : {}),
      ...(opts.resolveSecretRoles ? { resolveSecretRoles: opts.resolveSecretRoles } : {}),
      ...(opts.canEditProject ? { canEditProject: opts.canEditProject } : {}),
      ...(deps.getRemoteClient ? { getRemoteClient: deps.getRemoteClient } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S9: история сообщений сессии — `GET /:id/messages`,
  // `GET /:id/messages/:messageId` и `POST /:id/clear` — под-фабрика
  // `routes/sessions-messages.ts` (`createSessionMessagesRoutes`).
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Пагинация истории
  // (ADR-148 этап 2: `limit`/`before`, страница — операцией порта
  // `getMessagesPage`, узкий ремонт незафинализированного черновика) и событие
  // `session.messages.cleared` уехали дословно.
  // ===========================================================================
  app.route(
    '/',
    createSessionMessagesRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      agentRegistry,
      // Дефолты `DEFAULT_MESSAGES` подставлены выше (слияние `opts.messages`) —
      // здесь тексты уже разрешены.
      messages: {
        sessionNotFound: messages.sessionNotFound,
        messageNotFound: messages.messageNotFound,
      },
      resolveCanRevealSecrets,
      ...(deps.contextOptimizer ? { contextOptimizer: deps.contextOptimizer } : {}),
      ...(deps.getRemoteClient ? { getRemoteClient: deps.getRemoteClient } : {}),
    }),
  );

  // POST /api/v2/sessions/:id/abort — «Стоп».
  //
  // Перф длинных сессий: ответ уходит **сразу** после «начала» остановки
  // (`202 {status:'aborting'}`) — флаг отмены, отмена стрима и `requestStop`
  // дешёвые, а «после»-фаза (снятие флага/`queueStopped`, возврат steer-инъекций
  // в очередь) — записи в документ сессии, на истории в тысячи сообщений это
  // секунды. Побочные записи доезжают событиями (`stream.cancelled`,
  // `queue.stalled`/`queue.state`/`steer.dropped`, следующий `session.updated`).
  // `?wait=1` — прежнее поведение: дождаться всего и вернуть итог
  // (`200 {status:'aborted', …}`); им пользуются те, кому нужен полный результат.
  //
  // ADR-095 шаг S11: реализация — под-фабрика `routes/sessions-crud.ts`
  // (`createSessionAbortRoutes`), монтируется **внутрь** приложения сессий на
  // прежнем месте — доступ решает тот же prefix-guard (инвариант 16), а
  // семантика «Стоп» осталась единым швом `sessions/turn-abort.ts` (тот же путь
  // у инстансного тула `synth_session_stop`, ADR-092).
  app.route(
    '/',
    createSessionAbortRoutes({
      requireAuth: auth.requireAuth,
      scoped,
      sessionManager,
      eventBus,
      queueManager,
      orchestrator,
      messages,
      hasRemoteGetter,
      resolveClient,
      mapRemoteError,
      resolveUserId,
      ...(deps.analytics ? { analytics: deps.analytics } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S9: durable-метки просмотра (`POST /:id/view`,
  // `POST /:id/dismiss-error`, ADR-118 §1, PROP-154) — под-фабрика
  // `routes/sessions-messages.ts` (`createSessionViewStateRoutes`).
  //
  // Второе монтирование того же модуля: `POST /:id/abort` между группами
  // остаётся на своём месте (свой шаг волны), поэтому общая фабрика сдвинула бы
  // порядок регистрации роутов. Монтируется **внутрь** приложения сессий на
  // прежнем месте — под тем же prefix-guard'ом (инвариант 16: доступ решает он;
  // вид доступа `read` — `forceReadAccess`/`allowArchivedWrite`).
  // ===========================================================================
  app.route(
    '/',
    createSessionViewStateRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      agentRegistry,
      // Дефолты `DEFAULT_MESSAGES` подставлены выше (слияние `opts.messages`).
      messages: { sessionNotFound: messages.sessionNotFound },
      hasRemoteGetter,
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S6: подтверждения прав в сессии — `POST /:id/permissions/
  // :approvalId` и `GET /:id/permissions` — под-фабрика
  // `routes/sessions-permissions.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Ответ пользователя
  // по-прежнему принимает **только реестр** (`ApprovalRegistry.claim`, ADR-106
  // Ф3), публикации `permission.replied`/`permission.hold` и DTO ожиданий
  // (`restored: true` после рестарта) уехали вместе с роутами — дословно.
  // ===========================================================================
  app.route(
    '/',
    createSessionPermissionsRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      orchestrator,
      // Дефолты `DEFAULT_MESSAGES` подставлены выше (слияние `opts.messages`) —
      // здесь тексты уже разрешены.
      messages: {
        sessionNotFound: messages.sessionNotFound,
        permissionInvalid: messages.permissionInvalid,
        permissionDenied: messages.permissionDenied,
        permissionNotReplayable: messages.permissionNotReplayable ?? DEFAULT_MESSAGES.permissionNotReplayable!,
        permissionNotRecorded: messages.permissionNotRecorded ?? DEFAULT_MESSAGES.permissionNotRecorded!,
      },
      resolvePermissionResponder: opts.resolvePermissionResponder ?? defaultPermissionResponder,
      ...(deps.approvalRegistry ? { approvalRegistry: deps.approvalRegistry } : {}),
      ...(deps.getRemoteClient ? { getRemoteClient: deps.getRemoteClient } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S8: фоновые действия и восстановление — `POST /:id/background`
  // (ADR-111 §detach), `POST /:id/resume-subagent` и `POST /:id/recovery/retry`
  // (ADR-149/ADR-155) — под-фабрика `routes/sessions-recovery.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Правила продолжения и
  // восстановления не копировались: «Продолжить»/«Повторить» идут через единый
  // шов `sessions/continue-work.ts` (`intent:'continue'`/`'retry'`), доигрывание
  // открытых `task`-вызовов — `orchestrator.replayOpenTaskCalls` (ADR-155), а
  // помощник «ход идёт» передаётся явно (`isTurnActive` — одна копия правила).
  // ===========================================================================
  app.route(
    '/',
    createSessionRecoveryRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      queueManager,
      processMessage,
      orchestrator,
      // Дефолты `DEFAULT_MESSAGES` подставлены выше (слияние `opts.messages`) —
      // здесь тексты уже разрешены.
      messages: {
        sessionNotFound: messages.sessionNotFound,
        detachInvalidType: messages.detachInvalidType ?? DEFAULT_MESSAGES.detachInvalidType!,
        detachUnsupported: messages.detachUnsupported ?? DEFAULT_MESSAGES.detachUnsupported!,
        ...(messages.recoveryLocked ? { recoveryLocked: messages.recoveryLocked } : {}),
      },
      isTurnActive,
      ...(deps.getRemoteClient ? { getRemoteClient: deps.getRemoteClient } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S7: сжатие контекста сессии — `POST /:id/summarize` и
  // `POST /:id/context/compact` — под-фабрика `routes/sessions-compact.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Поведение дословно
  // прежнее: суммаризация ставит в очередь служебный запрос
  // (`summarization_request`) через общий funnel `enqueueUserMessage` с
  // принципалом и шагом бюджета (ADR-157), компактизация работает поверх
  // `orchestrator.compactSessionContext` без сообщения и хода.
  // ===========================================================================
  app.route(
    '/',
    createSessionCompactRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      chainMiddleware,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      queueManager,
      processMessage,
      orchestrator,
      messages,
      ...(deps.contextOptimizer ? { contextOptimizer: deps.contextOptimizer } : {}),
      ...(deps.budgetAdmission ? { budgetAdmission: deps.budgetAdmission } : {}),
      resolveAuthor,
      resolveUserId,
      resolveUserGroups,
      ...(deps.getRemoteClient ? { getRemoteClient: deps.getRemoteClient } : {}),
    }),
  );

  app.get('/:id/children', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: дети — сущности своего мира, id возвращаются с `remote:`.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.getSessionChildren(localId),
      (result) => (Array.isArray(result) ? result : []).map((child) => toRemote(child as Record<string, unknown>)),
    );
    if (forwarded) return forwarded;
    const children = await sessionManager.getChildren(id);
    // ADR-036: у детей своя привилегия раскрытия (владелец — свой).
    return c.json(await Promise.all(children.map((s) => serializeForReader(c, s))));
  });

  app.get('/:id/tree', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: дерево — сырые сессии удалённого мира. `toRemote` переписывает
    // `id`, а `projectId`/`parentId` (camelCase сырой сессии) — отдельно.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.getSessionTree(localId),
      (result) => {
        const mapNode = (node: unknown): unknown => {
          if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
          const record = { ...(node as Record<string, unknown>) };
          const raw = record.session;
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const session = toRemote(raw as Record<string, unknown>) as Record<string, unknown>;
            if (typeof session.projectId === 'string') session.projectId = toRemoteRef(session.projectId);
            if (typeof session.parentId === 'string') session.parentId = toRemoteRef(session.parentId);
            record.session = session;
          }
          if (Array.isArray(record.children)) record.children = record.children.map(mapNode);
          return record;
        };
        return mapNode(result);
      },
    );
    if (forwarded) return forwarded;
    const tree = await sessionManager.getSessionTree(id);
    // ADR-036: дерево отдаёт СЫРЫЕ сессии — значения секретов вычищаются
    // на копии (та же привилегия раскрытия, что и в `GET /:id`).
    const redactNode = async (node: SessionTree): Promise<SessionTree> => {
      const session = node.session;
      let visible = session;
      if (session) {
        const canReveal = await resolveCanRevealSecrets(c, session);
        visible = canReveal ? session : redactSessionSecretValues(session);
      }
      return {
        session: visible,
        children: await Promise.all(node.children.map(redactNode)),
      };
    };
    return c.json(await redactNode(tree));
  });

  // ===========================================================================
  // ADR-095 шаг S4: жизненный цикл сессии — `POST /:id/fork|archive|unarchive|
  // complete|pin` — под-фабрика `routes/sessions-lifecycle.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа к ресурсу в обработчиках нет). Надстройка
  // «право на управление» (`requireSessionManage`), запрет форка/разархивации в
  // архивном проекте (`409 PROJECT_ARCHIVED`), «служебные метки не двигают
  // `updated_at`» и публикация (сводка `session.updated` / личный канал
  // `user_settings.updated` для закрепа) уехали вместе с роутами — дословно
  // (ADR-154).
  // ===========================================================================
  app.route(
    '/',
    createSessionLifecycleRoutes({
      requireAuth: auth.requireAuth,
      chainMiddleware,
      forkMiddleware,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      agentRegistry,
      messages,
      resolveUserId,
      ...(opts.resolveElevated ? { resolveElevated: opts.resolveElevated } : {}),
      ...(opts.archivePreflight ? { archivePreflight: opts.archivePreflight } : {}),
      ...(opts.userSettings ? { userSettings: opts.userSettings } : {}),
      forkWithOwner,
      resolveOwner,
      ...(opts.onSessionForked ? { onSessionForked: opts.onSessionForked } : {}),
      ...(deps.contextOptimizer ? { contextOptimizer: deps.contextOptimizer } : {}),
      registerAttachmentRefs,
      ...(deps.attachments?.blobRefs ? { blobRefs: deps.attachments.blobRefs } : {}),
      hasRemoteGetter,
      ...(deps.projectStore ? { projectStore: deps.projectStore } : {}),
    }),
  );

  // ===========================================================================
  // ADR-095 шаг S3: ссылки на сессии (`references*`) и слияние истории
  // (`POST /:id/messages/merge`) — под-фабрика
  // `routes/sessions-references.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа к целевой сессии в обработчиках нет).
  // Проверка доступа к **источнику** копирования (`source_session_id` в теле,
  // инвариант 32) осталась на прежнем месте — шов `ensureSourceSessionAccess`
  // собран здесь (правило одно с `GET /:id`) и передан под-фабрике явно.
  // ===========================================================================
  app.route(
    '/',
    createSessionReferencesRoutes({
      requireAuth: auth.requireAuth,
      chainMiddleware,
      mergeMiddleware,
      forwardRemoteSession,
      sessionManager,
      eventBus,
      messages,
      ensureSourceSessionAccess,
      resolveUserId,
      registerAttachmentRefs,
      ...(deps.attachments?.blobRefs ? { blobRefs: deps.attachments.blobRefs } : {}),
    }),
  );

  // ===========================================================================
  // Этап 1 roadmap 0.13 (блок 3) / ADR-095 шаг S1: вопросы пользователю
  // (`ask_user`) — под-фабрика `routes/sessions-questions.ts`.
  //
  // Монтируется **внутрь** приложения сессий на прежнем месте (порядок
  // регистрации роутов не менялся), то есть под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет). Вид доступа выводит
  // сам guard по HTTP-методу: `GET /:id/questions` — чтение,
  // `POST /:id/questions/:qid/answer|cancel` — запись.
  // ===========================================================================
  app.route(
    '/',
    createSessionQuestionsRoutes({
      requireAuth: auth.requireAuth,
      scope: scoped,
      forwardRemoteSession,
      questionService: deps.questionService,
      resumeAfterQuestion: deps.resumeAfterQuestion,
      resolveUserId,
    }),
  );

  return app;
}
