import { Hono } from 'hono';
import type { Context } from 'hono';
import { stripServerOwnedMetadata } from '../message-metadata.js';
import type { createMiddleware } from 'hono/factory';
import type { SessionManager, EventBus, QueueProcessorManager, ChatOrchestrator, ContextOptimizer, RequestSessionService } from '../../index.js';
import type { CompressionMode } from '../../engine/context/optimizer.js';
import type { SessionTree } from '../../sessions/manager.js';
import { MessageRole, SESSION_MODES, generateStreamId, nowISO, sessionUpdateSchema, sessionMcpUpdateSchema, createResolveAuthorName, PROJECT_ICON_KEYS, PROJECT_COLOR_KEYS, isProjectIconKey, isProjectColorKey, isSteerMode, DEFAULT_STEER_MODE, MAX_STEER_INJECTIONS_PER_TURN, STEERING_ERROR_CODES, SUBAGENT_INPUT_BLOCKED_CODE, isSubagentChildSession } from '@itphx/synth-shared';
import type { Message, Project, Session, SessionMeta, QuestionStatus, SessionWorktree, AttachmentsConfig, StickyNotesLimits, AgentDefinition } from '@itphx/synth-shared';
import type { ProfileStore } from '@itphx/synth-shared';
import { enqueueUserMessage, enqueueSteerMessage, DEFAULT_AGENT_ID, SubagentResumeError, computeSessionStats } from '../../index.js';
import {
  serializeSession,
  serializeMessage,
  serializeEnqueuedMessage,
  redactSessionSecretValues,
  SUMMARY_SERIALIZE_OPTS,
} from '../serialize.js';
import type { SerializeSessionOptions } from '../serialize.js';
// PROP-145 (закрытие долга): DTO `GET /:id/secrets` — один шов для core и backend
// (плейсхолдеры с источником + значения только по `?with_secrets=1`).
import { buildSessionSecretsPayload, wantsSessionSecretValues } from '../session-secrets.js';
// Общие помощники постраничной выдачи (`limit`/`offset`/`next_offset`) — один
// контракт на все списки с пагинацией (сессии, проекты, пайплайны).
import { paginate, parseBoundedInt } from '../pagination.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import {
  isRemoteRef, toLocalId, toRemoteRef, toRemote, mergeItems, remoteErrorToHttp,
  toRemoteSessionMemory,
} from '../../remote/aggregate.js';
// Гибридный merge списков: общий порядок миров + нарезка страницы после merge.
import { localEntries, remoteEntries, sortHybridList, sliceRemoteMessages } from './hybrid-list.js';
import type { HybridListEntry } from './hybrid-list.js';
import { RemoteError } from '../../remote/types.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { requireScope, checkServiceProjectProjection, getServiceCredential } from '../service-scope.js';
import { resolveAgentRoleAlias } from '../../engine/agents/migrations.js';
import type { AgentRegistry } from '../../engine/agents/registry.js';
import type { AgentModelPairResolution } from '../../engine/orchestrator/routing.js';
import { resolveUserPrincipal } from '../../engine/authority/principal.js';
// ACL моделей: общий резолвер доступа (роли/пользователи/группы) — один на
// приём промпта, установку пары в настройки, тул `task` и движок.
import { findForbiddenModelAccess, type ModelAccessGate, type ModelAccessOwnerSubject, type ModelAccessPrincipalSnapshot, type ModelPairRef } from '../../models/model-access.js';
// ADR-157: отказ приёма по hard-бюджету (`429 BUDGET_EXHAUSTED`).
import { BudgetExhaustedError } from '../../budgets/types.js';
// ADR-156: модель-группы (балансиры) — проверка «есть ли живой вариант» на
// приёме сообщения и текст отказа `model_group_exhausted`.
import { modelGroupExhaustedText, type ModelGroupResolution } from '../../models/model-groups.js';
// п.13: ограничения проекта (allowlist агента/модели) — тот же резолвер, что у
// движка и фильтров каталога (`resolveProjectConstraints`).
import {
  isAgentAllowedInProject,
  isModelAllowedInProject,
  resolveProjectConstraints,
  type ProjectLlmConstraints,
} from '../../models/project-llm.js';
import type { ScopeGuardFactory, ServiceProjectProjectionGuard } from '../service-scope.js';
import { createSessionAccessGuard, createSessionAccessPredicate } from '../session-access-guard.js';
import type { ArchiveBlocker } from '../../sessions/archive-preflight.js';
import { UserSettingsService } from '../../sessions/user-settings-service.js';
// Инвариант 27 / ADR-148: единая публикация сводки сессии (`session.updated` без
// истории) — вместо копий `getSessionMeta → serializeSession → publish` по роутам.
import { publishSessionSummary } from '../../sessions/session-events.js';
// Per-user закреп (`/:id/pin`): общий публикатор личного канала и wire-форма
// документа настроек — тот же контракт, что у `GET/PUT /user-settings`.
import { docToWire, userSettingsEventPublisher } from './user-settings.js';
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
import type { SessionAccessKind } from '../session-access-guard.js';
import { createSessionModeGuard, getSessionModeDecision } from '../session-mode-guard.js';
// F-P2 (security-аудит): security-поля сессии — вторая привилегия, отдельная от
// доступа к ресурсу (правило — на границе, инвариант 16).
import { createSessionSecurityFieldsGuard } from '../session-security-fields-guard.js';
import { deriveSessionParticipants } from '../../engine/authority/participants.js';
import { applySessionMode } from '../../engine/authority/mode.js';
import type { LocalOwnerResolver } from '../local-owner.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import { sessionAxes } from '../../analytics/recorder.js';
import { MEMORY_NAMESPACE } from '../../engine/plugins/memory-namespace.js';
// Семантика «Стоп» (`POST /:id/abort`) — единая реализация: тот же путь
// использует инстансный тул `synth_session_stop` (ADR-092).
import { abortSessionTurn } from '../../sessions/turn-abort.js';
// Ключ исхода последнего хода для серверной метки «просмотрено» (тот же формат,
// что у клиентского `turnKey` в `session-badge-state.ts`).
import { lastTurnKeyOf } from '../../engine/orchestrator/last-turn.js';
// ADR-118 §4 / ADR-148 этап 2: нарезка страницы истории — доменный помощник
// (`sessions/message-page.ts`), общий с фоллбеком `SessionManager.getMessagesPage`.
import { selectMessagePage } from '../../sessions/message-page.js';
// ADR-041: строки движка — через ключи `shared/i18n` (не литералы).
import { t as sm, i18n as i18nMeta } from '../../engine/system-messages.js';
import { publishQueueState, queueCounts } from '../../queue/processor.js';
// ADR-149: бюджет автовосстановления прерванных ходов (сброс — ручной
// повтор через `POST /:id/recovery/retry`).
import { continueWork } from '../../sessions/continue-work.js';
import type { RecoveryBudgetConfig } from '../../sessions/recovery.js';
import type { MemoryFactRepository } from '../../storage/ports/memory-fact-repository.js';
import type { MemoryIndexRepository } from '../../storage/ports/memory-index-repository.js';
// Этап 1 roadmap 0.13 (блок 3): «вопрос пользователю» (`ask_user`).
import { questionAnswerSchema, questionCancelSchema } from '@itphx/synth-shared';
import type { QuestionService } from '../../engine/question/service.js';
import {
  QuestionAlreadySettledError,
  QuestionInvalidAnswerError,
  QuestionNotFoundError,
} from '../../engine/question/types.js';
import type { WorktreeService } from '../../engine/worktree/service.js';
import { publishWorktreeUpdated, type WorktreeUpdatedInput } from '../../engine/worktree/events.js';
// ADR-126 §4: сниппеты (`#`) — раскрытие в приёме промпта (до очереди).
import type { SnippetService } from '../../engine/snippets/service.js';
// ADR-126 §2: `@user` — граница «агенту / пользователю» (разбор упоминаний).
import {
  resolveMentionableUsers,
  resolveUserMentionSplit,
  validateExplicitMentions,
  type UserMentionSplit,
} from '../../engine/input-surface/user-mentions.js';
import { resolveFileMentions } from '../../engine/input-surface/file-mentions.js';
// ADR-126 §6 / ADR-153 §2: ссылки на секреты (`&имя`, `&имя:ключ`) — резолв на
// приёме промпта (адрес `⟦SYNTH_SECRET:…⟧` + ссылка в `obfuscationRefs`).
import {
  resolveSecretReferences,
  SecretReferenceError,
  type SecretReferenceErrorCode,
} from '../../engine/input-surface/secret-references.js';
import { parseInput } from '../../engine/input-surface/parser.js';
import { canEditProject as canEditProjectContent } from '../../engine/tools/project-access.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
// P3.2: окно модели и его источник для пересчёта кэша занятости контекста
// (`PATCH /:id` при смене модели/провайдера) — тот же шов, что у pre-flight.
import { resolveContextWindowInfo } from '../../engine/context/context-fit.js';
// PROP-132: контекст терминала, приходящий с клиента вместе с вопросом
// (`POST /:id/prompt`, поле `context`) — служебное сообщение с выводом
// терминала, которое доставляется **перед** вопросом.
import {
  buildTerminalContextMessage,
  parseTerminalContext,
} from '../../engine/terminal/context-message.js';
import { warning } from '../../logger.js';
// ADR-111 §detach: авто-перевод блокирующих прогонов в фон при steer.
import { autoDetachOnSteer } from '../../engine/background/auto-detach.js';
import type { ActiveRunDetachReason, ActiveRunDetachResult } from '../../engine/background/active-runs.js';
// ADR-115: вложения сообщений — сервис (blob-хранилище + лимиты) и роуты загрузки/раздачи.
import {
  AttachmentService,
  attachmentModalityOf,
  type AttachmentThumbnailProvider,
} from '../../engine/attachments/service.js';
import { createAttachmentRoutes } from './attachments.js';
import { createSessionTodoRoutes } from './session-todos.js';
// ADR-126 §5: реестр скриптов проекта (`!`-запуск) — HTTP-контур в контуре сессии.
import { createSessionScriptRoutes } from './session-scripts.js';
import type { SessionScriptRouteMessages } from './session-scripts.js';
import type { ScriptService } from '../../engine/scripts/service.js';
import type { CommandAuditLog } from '../../engine/security/command-audit.js';
import type { PermissionConfig, PermissionRule } from '@itphx/synth-shared';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { BlobStore } from '../../storage/ports/blob-store.js';
// ADR-111 §detach: вид блокирующего прогона (`POST /:id/background`).
import type { ActiveRunKind } from '../../engine/background/active-runs.js';
// ADR-111/ADR-113: реестр фоновых прогонов — «Стоп» останавливает и дочерние
// прогоны (решение 2026-10-28).
import type { BackgroundRunService } from '../../engine/background/service.js';
import { makeMediaPart, appendMediaPlaceholders } from '@itphx/synth-shared';
import type { Part } from '@itphx/synth-shared';
// ADR-106 Ф3 / ADR-005: HTTP-ответ на подтверждение (`permission_reply` без WS)
// принимает решение через тот же реестр подтверждений.
import type { ApprovalRegistry, PendingApproval } from '../../engine/permission/approval.js';
import { recordPermissionAudit } from '../../engine/permission/permission-audit.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { AuthorityPrincipal } from '@itphx/synth-shared';
// PROP-141 (Часть D): единая модель переноса сессии между проектами —
// сервис (единственный шов: блокеры, согласие, порядок эффектов).
import {
  SessionMoveError,
  type SessionMoveConsent,
  type SessionMoveResult,
  type SessionMoveService,
} from '../../sessions/move-service.js';

const LOCAL_USER_ID = 'local';

/**
 * Размер страницы списка сессий по умолчанию и максимум.
 * Решение владельца: список сессий **всегда пагинируется** — полный список
 * (тем более с историей) на больших инстансах давал пик heap и OOM.
 */
export const DEFAULT_SESSIONS_LIMIT = 100;
export const MAX_SESSIONS_LIMIT = 500;

/**
 * Значение `?project_id=`, означающее «сессии **без проекта**».
 *
 * Не id проекта и не remote-ref: пустой параметр = «фильтра нет», поэтому
 * для группы «Без проекта» в дереве нужен отдельный маркер (адресная догрузка
 * страниц проекта, а не глобальная страница всех проектов).
 */
export const NO_PROJECT_FILTER = 'none';

/**
 * Размер страницы истории сообщений по умолчанию и максимум
 * (`GET /api/v2/sessions/:id/messages`).
 */
export const DEFAULT_MESSAGES_LIMIT = 200;
export const MAX_MESSAGES_LIMIT = 500;

/** Дефолтные лимиты заметок сессии (совпадают со схемой `stickyNotesLimitsSchema`). */
const DEFAULT_STICKY_NOTE_LIMITS: StickyNotesLimits = { maxCount: 50, maxChars: 2000 };

/**
 * DTO ожидающего подтверждения (ADR-029) — восстановление полосы
 * подтверждения после перезагрузки страницы.
 *
 * Формат — **snake_case, как payload события `permission.asked`**
 * (`approval_id`/`tool`/`arguments`/`reason`/`ask_timeout_ms`), чтобы клиент
 * переиспользовал разбор карточки. Дополнительно:
 * - `asked_at` — ISO-8601 момент публикации запроса (от него клиент считает
 *   остаток таймера: `asked_at + ask_timeout_ms`);
 * - `held` — пользователь нажал «Остановить таймер» (`permission.hold`):
 *   запрос живёт до ответа, таймер не ставится.
 *
 * `preview`/`save` — **только если они есть** в запросе (аддитивно, как в
 * событии `permission.asked`).
 *
 * `trigger` — структурная причина ask'а («виновник»): machine-readable id
 * сообщения + параметры; аддитивно, поле появляется только если оно есть.
 */
function toPendingPermissionDto(pending: PendingApproval): Record<string, unknown> {
  const { request } = pending;
  return {
    approval_id: request.approvalId,
    tool: request.toolName,
    arguments: request.arguments,
    reason: request.reason,
    asked_at: pending.askedAt,
    ask_timeout_ms: pending.timeoutMs,
    held: pending.held,
    ...(request.preview ? { preview: request.preview } : {}),
    ...(request.save ? { save: request.save } : {}),
    ...(request.commands ? { commands: request.commands } : {}),
    ...(request.saveDirectories ? { saveDirectories: request.saveDirectories } : {}),
    ...(request.trigger ? { trigger: request.trigger } : {}),
    // ADR-029: ожидание, восстановленное после рестарта инстанса: живого
    // waiter'а нет, но связка durable (`call_id`) — ответ фиксирует решение, а
    // исполняет его шов восстановления хода. `held` — **из записи** (durable
    // пауза «Остановить таймер»), для legacy-записей — след паузы по
    // `timeoutMs: 0`; константы здесь быть не должно.
    ...(pending.restored ? { restored: true } : {}),
  };
}

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * Незафинализированный черновик шага в истории (ADR-118 §5): assistant-сообщение
 * осталось в статусе `streaming` (или с `metadata.streaming`), хотя активного
 * стрима нет. UI принимает такое сообщение за живой ход — индикатор «идёт»,
 * «Стоп», запись «прилипает» к концу ленты.
 *
 * Используется **узким** путём ремонта в `GET /:id/messages` (ADR-148 этап 2):
 * ремонт правит историю и требует полного документа, поэтому выполняется только
 * когда черновик реально попал в отдаваемую страницу — нет черновика, нет и
 * полной загрузки.
 */
function isStaleStreamingDraft(m: Message): boolean {
  return m.role === MessageRole.ASSISTANT
    && (m.status === 'streaming' || m.metadata?.streaming === true);
}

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
   * ADR-052 (этап I): гейт **проектной проекции service-key** (`allowedProjects`).
   * По умолчанию — `checkServiceProjectProjection` из core (нет
   * service-key/`allowedProjects` → пропускает). Это не RBAC.
   */
  serviceProjectProjection?: ServiceProjectProjectionGuard;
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

/**
 * ADR-115: нормализация `attachments` из тела промпта.
 * `undefined` — поля не было; `null` — поле есть, но невалидно (не массив
 * непустых строк). Дубли путей схлопываются (content-addressed: тот же объект).
 */
function normalizeAttachmentPaths(value: unknown): string[] | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return null;
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    paths.push(item.trim());
  }
  return Array.from(new Set(paths));
}

/**
 * ADR-149: тело `POST /:id/resume-subagent` — необязательные указания
 * продолжения: `{prompt?, model?, provider?}`.
 *
 * Пустое тело — «никаких указаний» (прежнее поведение: только маркер resume).
 * Невалидный тип поля — 400 `VALIDATION_ERROR`: молча игнорировать нельзя
 * (клиент думает, что пара сменилась, а прогон пошёл со старой).
 */
export type SubagentResumeBody = {
  /** Новые указания для ребёнка (текст) — обычное user-сообщение в его истории. */
  prompt?: string;
  /** Новая модель прогона ребёнка. */
  model?: string;
  /** Новый провайдер прогона ребёнка. */
  provider?: string;
};

/**
 * Разбор тела resume-subagent. `null` — тело невалидно (400).
 * Пустая строка — «указание не задано» (поле игнорируется, как отсутствующее).
 */
function parseSubagentResumeBody(body: unknown): SubagentResumeBody | null {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const result: SubagentResumeBody = {};
  const prompt = record.prompt;
  if (prompt !== undefined && prompt !== null) {
    if (typeof prompt !== 'string') return null;
    result.prompt = prompt;
  }
  const model = record.model;
  if (model !== undefined && model !== null) {
    if (typeof model !== 'string') return null;
    result.model = model;
  }
  const provider = record.provider;
  if (provider !== undefined && provider !== null) {
    if (typeof provider !== 'string') return null;
    result.provider = provider;
  }
  return result;
}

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
 * ADR-135 (аддендум): потолки профилей сессии — агент (по роли) ∩ проект.
 *
 * Список, **заданный** областью, — потолок (пустой = «профилей нет»); не
 * заданный — ограничения от области нет. Эффективный потолок — пересечение
 * заданных списков; ни один не задан — потолка нет (`undefined`).
 */
interface SessionProfileCeilings {
  execAllowed?: string[];
  browserAllowed?: string[];
}

/** Пересечение двух списков потолка (`undefined` — ограничения нет). */
function intersectCeilings(
  agent: readonly string[] | undefined,
  project: readonly string[] | undefined,
): string[] | undefined {
  if (agent === undefined && project === undefined) return undefined;
  const base = agent ?? project ?? [];
  const other = agent === undefined ? project : agent;
  if (other === undefined) return [...base];
  return base.filter((name) => other.includes(name));
}

/**
 * Потолки профилей сессии: агент (по `settings.agentRole`, с алиасами прежнего
 * набора ролей) и проект сессии. Недоступные источники (нет реестра/стора,
 * ошибка чтения) — ограничения не добавляют (fail-closed на неизвестном
 * запрете не ломает правку сессии).
 */
async function resolveSessionProfileCeilings(
  session: Session,
  deps: SessionRoutesDeps,
): Promise<SessionProfileCeilings> {
  let agentAllowed: string[] | undefined;
  let agentBrowserAllowed: string[] | undefined;
  const registry = deps.orchestrator?.agentRegistry ?? null;
  const role = session.settings.agentRole;
  if (registry && role) {
    const found = registry.get(role)
      ?? (resolveAgentRoleAlias(role) ? registry.get(resolveAgentRoleAlias(role)!) : undefined);
    agentAllowed = found?.allowedProfiles;
    agentBrowserAllowed = found?.allowedBrowserProfiles;
  }
  let projectAllowed: string[] | undefined;
  let projectBrowserAllowed: string[] | undefined;
  if (deps.projectStore && session.projectId) {
    try {
      const project = await deps.projectStore.load(session.projectId);
      projectAllowed = project?.executor?.allowedProfiles;
      projectBrowserAllowed = project?.executor?.allowedBrowserProfiles;
    } catch {
      // Проект недоступен — ограничения проекта не применяются.
    }
  }
  return {
    execAllowed: intersectCeilings(agentAllowed, projectAllowed),
    browserAllowed: intersectCeilings(agentBrowserAllowed, projectBrowserAllowed),
  };
}

/**
 * Определение **эффективного** агента сессии (`settings.agentRole` с алиасами
 * прежнего набора ролей). Не задан/нет реестра — `undefined`.
 *
 * Нужно приёму сообщения: пара агента авторитетна, поэтому пред-проверка
 * доступности модели смотрит **её**, а не пару сессии/тела.
 */
function resolveSessionAgentDefinition(
  session: Pick<SessionMeta, 'settings'>,
  registry: AgentRegistry | null,
): AgentDefinition | undefined {
  const role = session.settings.agentRole;
  if (!registry || !role) return undefined;
  return registry.get(role) ?? (resolveAgentRoleAlias(role) ? registry.get(resolveAgentRoleAlias(role)!) : undefined);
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
 * ADR-118 §3: нормализация клиентского `messageId` — единая точка для
 * standalone- и hybrid-ветки приёма. Не строка, пустая строка или одни
 * пробелы → пусто (вызывающий выдаёт серверный id); иначе — обрезанное значение.
 */
function normalizeClientMessageId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * ADR-118 §3: сообщение с таким id **уже принято** этой сессией — оно в
 * истории или в очередях (`pendingMessages`/`steerInbox`).
 *
 * Так `POST /:id/prompt` становится идемпотентным по клиентскому `messageId`:
 * повтор запроса (двойной клик, повтор после сетевой ошибки) не создаёт вторую
 * копию сообщения.
 *
 * ADR-148 (этап 4): история проверяется точечно (`getMessageById` — одна строка в
 * PostgreSQL), а не полной загрузкой документа. Очереди остаются в проверке:
 * материализация переносит сообщение из очереди в историю, а вмешательство в ход —
 * в `steerInbox`, то есть при повторе сообщение может лежать в любом из трёх мест.
 * Очередь читается из метаданных (`getSessionMeta`), которые роут и так получил.
 */
async function isMessageAccepted(
  sessionManager: SessionManager,
  sessionId: string,
  session: Pick<Session, 'pendingMessages' | 'steerInbox'>,
  messageId: string,
): Promise<boolean> {
  const inHistory = await sessionManager.getMessageById(sessionId, messageId);
  if (inHistory) return true;
  const match = (message: { id?: string }): boolean => message.id === messageId;
  return (session.pendingMessages ?? []).some(match)
    || (session.steerInbox ?? []).some(match);
}

/** Сообщение о недопустимом значении метаданных с перечнем допустимых ключей. */
function invalidMetaMessage(label: 'icon' | 'color', value: unknown, allowed: readonly string[]): string {
  return `Недопустимое значение ${label}: "${String(value)}". Допустимые: ${allowed.join(', ')}`;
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
 * PROP-141 (Часть D): разбор согласия на последствия переноса сессии.
 *
 * Флаги явные: «согласиться на всё» одним `force` нельзя. Необъектное
 * значение — `'invalid'` (роут отвечает 400), `undefined`/`null` — согласия
 * нет (перенос без согласия блокируется при блокерах).
 */
function parseMoveConsent(raw: unknown): SessionMoveConsent | 'invalid' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const value = raw as Record<string, unknown>;
  const result: SessionMoveConsent = {};
  if (value.stop_running !== undefined) {
    if (typeof value.stop_running !== 'boolean') return 'invalid';
    result.stop_running = value.stop_running;
  }
  if (value.cancel_automations !== undefined) {
    if (typeof value.cancel_automations !== 'boolean') return 'invalid';
    result.cancel_automations = value.cancel_automations;
  }
  return result;
}

/**
 * Изменение allow-записи правил (для журнала решений `scope:'permission'`).
 *
 * `pattern` не задан — правило тула целиком (`execute_shell: 'allow'`); задан —
 * паттерн объектного правила (`read_file: { '/x/a.txt': 'allow' }`).
 */
export interface AllowRuleDelta {
  tool: string;
  pattern?: string;
  action: 'allow';
}

/** Снятая allow-запись правил (для аудита `action:'revoke'`). */
export type RevokedAllowRule = AllowRuleDelta;

/** Добавленная allow-запись правил (для аудита `action:'allow'`, F-P3). */
export type AddedAllowRule = AllowRuleDelta;

/**
 * Карта правил из значения `permission` неизвестной формы.
 *
 * Тело `PATCH /:id` приходит из частичной схемы настроек, поэтому `permission`
 * там `unknown` (`{} | null`), а не `PermissionConfig`: сужаем аккуратно, форма
 * вне контракта считается «правил нет».
 */
function rulesOfPermission(value: unknown): Record<string, PermissionRule> {
  if (!value || typeof value !== 'object') return {};
  const rules = (value as { rules?: unknown }).rules;
  if (!rules || typeof rules !== 'object') return {};
  return rules as Record<string, PermissionRule>;
}

/**
 * Какие **allow**-правила исчезли при замене секции `permission` в `PATCH /:id`.
 *
 * Сравнение по канонической форме: строковое `'allow'` — правило тула целиком,
 * объект — паттерны. Паттерн считается живым, если после правки allow-ит либо
 * он сам, либо правило тула целиком (последнее шире). `ask`/`deny` в before не
 * интересуют: `revoke` пишется только для выданных разрешений.
 */
export function revokedAllowRules(before: unknown, after: unknown): RevokedAllowRule[] {
  const beforeRules = rulesOfPermission(before);
  const afterRules = rulesOfPermission(after);
  const revoked: RevokedAllowRule[] = [];
  for (const [tool, rule] of Object.entries(beforeRules)) {
    const next = afterRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow') continue;
      // Та же строка `allow` — правило осталось.
      if (next === 'allow') continue;
      revoked.push({ tool, action: 'allow' });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow') continue;
      // Правило тула целиком осталось `allow` — паттерн всё ещё разрешён.
      if (next === 'allow') continue;
      if (typeof next === 'object' && next !== null && next[pattern] === 'allow') continue;
      revoked.push({ tool, pattern, action: 'allow' });
    }
  }
  return revoked;
}

/**
 * Какие **allow**-правила появились при замене секции `permission` в `PATCH /:id`
 * (F-P3: журнал решений должен фиксировать и выдачу разрешения).
 *
 * Симметрично {@link revokedAllowRules}: пара `tool`/`pattern`, у которой в
 * `after` стоит `allow`, а в `before` её не было. Правило тула целиком
 * (`execute_shell: 'allow'`) считается добавленным, только если раньше allow не
 * было ни целиком, ни для паттернов — иначе это расширение существующего
 * гранта и оно тоже попадает в журнал (паттерны нового правила перечисляются
 * отдельными записями). `ask`/`deny` в `after` не интересуют: выдачей считается
 * только разрешение.
 */
export function addedAllowRules(before: unknown, after: unknown): AddedAllowRule[] {
  const beforeRules = rulesOfPermission(before);
  const afterRules = rulesOfPermission(after);
  const added: AddedAllowRule[] = [];
  for (const [tool, rule] of Object.entries(afterRules)) {
    const prev = beforeRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow') continue;
      // Тул целиком уже был разрешён — новых прав не выдано.
      if (prev === 'allow') continue;
      added.push({ tool, action: 'allow' });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow') continue;
      // Тул целиком уже был `allow` — паттерн уже был разрешён (шире).
      if (prev === 'allow') continue;
      if (typeof prev === 'object' && prev !== null && prev[pattern] === 'allow') continue;
      added.push({ tool, pattern, action: 'allow' });
    }
  }
  return added;
}

/**
 * PROP-132: снять контекст терминала из очереди инъекций (`steerInbox`).
 *
 * Контекст ставится в `steerInbox` **первым** (ADR-104), вопрос — следом. Если
 * вопрос отклонён (лимит инъекций на ход), контекст снимается: иначе в ходе
 * остался бы вывод терминала без вопроса, к которому он относится.
 *
 * Публикуется `steer.dropped` (причина `limit`) — тот же контракт, что у
 * отклонённой инъекции (`queue/processor.ts`).
 */
async function dropTerminalContextFromSteer(
  sessionManager: SessionManager,
  eventBus: EventBus,
  sessionId: string,
  contextMessage: Message,
): Promise<void> {
  try {
    // Очередь инъекций — метаданные: точечная правка под локом порта, история
    // не перезаписывается (параллельная дозапись сообщений не теряется).
    // `updatedAt` двигаем (паритет с прежним явным `s.updatedAt = nowISO()`).
    const result = await sessionManager.mutateMeta(sessionId, (meta) => {
      const inbox = meta.steerInbox ?? [];
      const next = inbox.filter((m) => m.id !== contextMessage.id);
      if (next.length === inbox.length) return null;
      meta.steerInbox = next;
      // Счётчики очереди изменились — `queue.state` (иначе панель очереди в UI
      // показала бы лишнюю инъекцию).
      return queueCounts(meta);
    }, { shouldWrite: (state) => state !== null });
    // Сессия исчезла — снимать нечего (прежний ранний выход из `withLock`).
    if (!result.found) return;
    if (result.value) {
      publishQueueState(eventBus, sessionId, result.value);
    }
  } catch {
    // Сессия исчезла — снимать нечего (ошибка не должна ломать ответ 429).
    return;
  }
  eventBus.publish(sessionId, 'steer.dropped', {
    reason: 'limit',
    code: STEERING_ERROR_CODES.limitExceeded,
    limit: MAX_STEER_INJECTIONS_PER_TURN,
    dropped_count: 1,
    error: sm('steer.limit_exceeded', { limit: String(MAX_STEER_INJECTIONS_PER_TURN) }),
    i18n: i18nMeta('steer.limit_exceeded', { limit: String(MAX_STEER_INJECTIONS_PER_TURN) }),
  });
}

/**
 * PROP-132: откатить контекст терминала из истории сессии.
 *
 * Контекст пишется в историю **до** вопроса (контракт — «контекст раньше
 * вопроса»). Если вопрос не принят (очередь полна), контекст снимается: иначе
 * в истории остался бы вывод терминала без вопроса. Публикуется
 * `message.deleted` — мутация адресуется по `id` (ADR-118 §7).
 *
 * @internal Экспорт — для тестов (путь достижим только из приёма промпта).
 */
export async function dropTerminalContextFromHistory(
  sessionManager: SessionManager,
  eventBus: EventBus,
  sessionId: string,
  contextMessage: Message,
): Promise<void> {
  let removed = false;
  try {
    // Правка истории — точечная (`mutateHistory`): свежий документ читается под
    // локом порта, параллельная дозапись сообщений не теряется. `updatedAt`
    // двигается (паритет с прежним явным `s.updatedAt = nowISO()`); контекста в
    // истории уже нет — записи нет (`shouldWrite`).
    const result = await sessionManager.mutateHistory(sessionId, (s) => {
      const next = s.messages.filter((m) => m.id !== contextMessage.id);
      if (next.length === s.messages.length) return false;
      s.messages = next;
      return true;
    }, { shouldWrite: (changed) => changed });
    removed = result.ok && result.value;
  } catch {
    // Сессия исчезла — откатывать нечего (ошибка не должна ломать ответ 429).
    return;
  }
  // Ничего не удалено (контекста в истории нет) — событий нет: иначе клиенты
  // убрали бы из ленты сообщение, которое там осталось.
  if (!removed) return;
  eventBus.publish(sessionId, 'message.deleted', { message_id: contextMessage.id });
  const fresh = await sessionManager.getSession(sessionId).catch(() => null);
  if (fresh) {
    eventBus.publish(sessionId, 'session.updated', serializeSession(fresh, SUMMARY_SERIALIZE_OPTS));
  }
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
/**
 * ADR-126 §2: собрать доступных для `@user` участников и разбить текст на
 * агентскую часть и пользовательский хвост.
 *
 * Участники выводятся из сессии/проекта (`deriveSessionParticipants`), профиль
 * добавляет username/displayName; общий список пользователей не раскрывается.
 */
async function resolveSessionUserMentions(
  session: Pick<Session, 'projectId' | 'ownerId' | 'userId' | 'participants'>,
  text: string,
  body: unknown,
  deps: SessionRoutesDeps,
): Promise<UserMentionSplit & { malformed: boolean }> {
  const project = session.projectId && deps.projectStore
    ? await deps.projectStore.load(session.projectId).catch(() => null)
    : null;
  const participants = deriveSessionParticipants(session, project);
  const users = await resolveMentionableUsers(participants, deps.profilesStore);
  const explicit = validateExplicitMentions(
    (body as { mentions?: unknown } | null | undefined)?.mentions,
    users,
  );
  const split = resolveUserMentionSplit({ text, users, explicit });
  return { ...split, malformed: explicit.malformed };
}

export function createSessionRoutes(
  auth: SessionRoutesAuth,
  deps: SessionRoutesDeps,
  opts: SessionRoutesOptions = {},
): Hono {
  const app = new Hono();
  const { sessionManager, eventBus, queueManager, processMessage, orchestrator } = deps;
  /** ADR-102: сборщик `activity` (aborts) — не задан → no-op. */
  const analytics = deps.analytics;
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
  /** Лимиты заметок инстанса (`context.stickyNotes`); по умолчанию — 50/2000. */
  const getStickyNoteLimits = opts.getStickyNoteLimits ?? (() => DEFAULT_STICKY_NOTE_LIMITS);
  const resolveAuthorName = createResolveAuthorName(deps.profilesStore);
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
  // ADR-052 (этап I): scope-гейты service-key и проектная проекция сессии.
  const scoped = opts.scopeGuard ?? requireScope;
  const serviceProjectProjection = opts.serviceProjectProjection ?? checkServiceProjectProjection;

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
   * ADR-114 §5.2: резолв записи worktree для привязки сессии.
   *
   * Запись чужого проекта выглядит как отсутствующая (существование не
   * выдаётся). Резолв вынесен из тела PATCH: при переносе проекта запись
   * ищется **до** переноса (проект-цель известен из запроса), иначе неудачная
   * привязка откатила бы уже выполненный перенос.
   */
  const resolveWorktreeBinding = async (
    projectId: string | undefined,
    worktreeId: string,
  ): Promise<
    | { binding: SessionWorktree }
    | { error: { status: 400 | 404 | 409; code: string; message: string } }
  > => {
    if (!projectId) {
      return {
        error: {
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'Привязать worktree можно только сессии с проектом',
        },
      };
    }
    if (!deps.worktreeService) {
      return {
        error: {
          status: 400,
          code: 'VALIDATION_ERROR',
          message: 'Привязка к worktree в этом инстансе недоступна',
        },
      };
    }
    const summaries = await deps.worktreeService.list(projectId);
    const found = summaries.find((item) => item.id === worktreeId);
    if (!found) {
      return { error: { status: 404, code: 'WORKTREE_NOT_FOUND', message: 'Worktree не найден' } };
    }
    if (found.exists === false) {
      return {
        error: {
          status: 409,
          code: 'WORKTREE_DIRECTORY_MISSING',
          message: `Каталог worktree не найден: ${found.directory}`,
        },
      };
    }
    return {
      binding: {
        worktreeId: found.id,
        projectId: found.projectId,
        ...(found.repoPath !== undefined ? { repoPath: found.repoPath } : {}),
        directory: found.directory,
        branch: found.branch,
      },
    };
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
   * PROP-154 (Ф4): проект сессии в архиве → `409 PROJECT_ARCHIVED`.
   *
   * Каскад архивации проекта гасит все его сессии, поэтому «активная сессия в
   * архивном проекте» — состояние, которого быть не должно. Оно возникает двумя
   * путями: форк (`POST /:id/fork` создал бы активного ребёнка в замороженном
   * дереве) и разархивация отдельной сессии (подняла бы одну запись из
   * замороженного проекта). Оба пути закрываются на границе — до мутации.
   *
   * Это проверка **состояния**, а не прав: доступ к сессии уже проверил
   * prefix-guard (инвариант 16), поэтому `canEditProject` здесь не запрашивается
   * (иначе владелец сессии без прав редактора проекта получал бы 403 вместо
   * честного 409). `remote:` — проверяет удалённая сторона.
   */
  const ensureSessionProjectNotArchived = async (
    c: Context,
    session: Session,
  ): Promise<Response | null> => {
    if (!session.projectId || !deps.projectStore) return null;
    if (hasRemoteGetter && isRemoteRef(session.projectId)) return null;
    // Проект мог исчезнуть (окружение/миграция) — «нет проекта» не архив:
    // сессия без проекта живёт по общим правилам (ADR-040).
    const project = await deps.projectStore.load(session.projectId).catch(() => null);
    if (!project?.archivedAt) return null;
    return c.json(
      { error: { code: 'PROJECT_ARCHIVED', message: 'Проект в архиве — изменения запрещены' } },
      409,
    );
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

  /**
   * ADR-029: число ожидающих ответа подтверждений по сессиям.
   *
   * Считается **один раз на запрос** (один проход по реестру ожиданий), а не
   * на каждую сессию страницы. Нужно дереву сессий: после перезагрузки
   * страницы живой стор клиента пуст, а метка «ждёт подтверждения прав»
   * должна остаться (поле DTO `pending_approvals`).
   *
   * Seam не задан (частичный мок оркестратора в тестах) — счётчик пустой,
   * поле `pending_approvals` = 0 (ожиданий нет).
   */
  const pendingApprovalCounts = (): Map<string, number> =>
    orchestrator.listPendingApprovalCounts?.() ?? new Map<string, number>();

  /**
   * ADR-029: число ожиданий подтверждения для DTO сессии (`pending_approvals`).
   *
   * Источник — **менеджер ожиданий** (`PermissionApprovalManager.listPendingCounts`):
   * он считает и живые ожидания (реестр в памяти процесса), и восстановленные
   * после рестарта инстанса (снимок из хранилища ожиданий). Документ сессии
   * в этом не участвует: запись ожидания в него — полная замена истории, а
   * результаты параллельных тулов пишутся точечно (`appendMessage`,
   * ADR-118 §4) → гонка lost update.
   */
  const pendingApprovalCount = (session: Session, liveCounts: Map<string, number>): number =>
    liveCounts.get(session.id) ?? 0;

  /**
   * Ответ списка `GET /`: история сообщений и состояние промпта не отдаются.
   * `listSessions(...)` **всегда лёгкий** (метаданные без истории), а этот DTO
   * не добавляет её обратно. Очередь (`pending_messages`/`pending_count`),
   * статус, `current_stream`, настройки и счётчики сохраняются.
   */
  const LIST_SERIALIZE_OPTS = { includeMessages: false, includePromptStates: false } as const;

  // Точечный ответ сессии (`GET /:id`, PATCH, create, clear, fork) и публикации
  // `session.updated` — сводка без истории (`SUMMARY_SERIALIZE_OPTS` из
  // `server/serialize.ts`): историю отдаёт `GET /:id/messages`, а событие с
  // полным документом сериализовало бы всю ленту на каждый точечный флаг.

  /**
   * Локальная фильтрация списка по project_id. remote-ref (`remote:<uuid>`)
   * фильтровать локально нельзя — его обрабатывает remote-ветка/вызывающая сторона.
   *
   * `project_id=none` — **сессии без проекта**. Отдельное значение нужно потому, что
   * у `GET /sessions?project_id=` нет другого способа выразить «без проекта»
   * (пустой параметр = «фильтра нет»), а дереву сессий нужна **адресная**
   * догрузка каждой группы, включая «Без проекта»: глобальная страница приносила
   * строки всех проектов сразу (растут все группы, текущая получает только
   * попавшее в страницу). `none` — не id проекта, поэтому remote-ref-ветка
   * (`isRemoteRef`) его не перехватывает и `REMOTE_UNAVAILABLE` не возникает.
   */
  const filterByProject = (items: Session[], projectId?: string): Session[] => {
    if (!projectId) return items;
    if (projectId === NO_PROJECT_FILTER) return items.filter((s) => !s.projectId);
    return isRemoteRef(projectId) ? items : items.filter((s) => s.projectId === projectId);
  };

  /**
   * Страница списка сессий: `{sessions, total, main_total, offset, limit, next_offset}`.
   *
   * - `total` — число видимых сессий (после фильтра видимости и `project_id`);
   * - `main_total` — число **основных** (не саб-агентских) сессий в том же
   *   фильтре, **не зависит** от `limit`/`offset`. Считается на сервере, потому
   *   что бейдж группы в дереве не должен зависеть от пагинации: клиент знает
   *   только загруженные страницы, а обещание «Показать ещё N» должно совпадать
   *   с числом реально добавляемых строк. Счёт — по уже прочитанному набору
   *   (`visible`/объединённый гибридный), без дополнительных чтений хранилища;
   * - `next_offset` — курсор следующей страницы (`null`, если страница последняя);
   * - `remote_offline` — аддитивный признак offline-деградации гибрида: удалённая
   *   сторона недоступна, в странице только локальный мир (ADR-123).
   */
  const listPage = <T>(
    sessions: T[],
    total: number,
    mainTotal: number,
    offset: number,
    limit: number,
    nextOffset: number | null,
    options: { remoteOffline?: boolean } = {},
  ) => ({
    sessions,
    total,
    main_total: mainTotal,
    offset,
    limit,
    next_offset: nextOffset,
    ...(options.remoteOffline ? { remote_offline: true } : {}),
  });

  app.get('/', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const projectId = c.req.query('project_id') || undefined;
    // Пагинация списка (решение владельца): страница по умолчанию 100, максимум
    // 500. Нечисловой/отрицательный `limit`/`offset` → 400 (не молча правим).
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_SESSIONS_LIMIT, MAX_SESSIONS_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    if (offset === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'offset должен быть целым числом' } }, 400);
    }
    const userId = await resolveUserId(c);
    // PROP-154 (Ф1): `include_archived` — список «Архив» показывает архив вместе
    // с активными (`true`/`1`). Без параметра поведение прежнее — архив скрыт
    // (фильтр живёт в `SessionManager.listSessions`, пагинация — после него).
    const includeArchivedRaw = c.req.query('include_archived');
    const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';
    // Без параметра вызов остаётся прежним (один аргумент): архив скрыт самим
    // `SessionManager.listSessions`.
    const listSessions = (filter: Parameters<SessionManager['listSessions']>[0]) =>
      includeArchived
        ? sessionManager.listSessions(filter, { includeArchived: true })
        : sessionManager.listSessions(filter);
    // ADR-089: видимость списка. elevated (ADMIN/LEAD) — все сессии; иначе свои
    // личные + сессии проектов-участий (командная видимость).
    const elevated = (await opts.resolveElevated?.(c)) ?? false;
    const memberProjectIds = elevated
      ? []
      : (await opts.resolveMemberProjectIds?.(c, userId)) ?? [];
    let sessions: Session[];
    if (elevated) {
      // Список **всегда лёгкий** (метаданные без истории): список не должен
      // загружать `messages` всех сессий (на больших инстансах это OOM).
      sessions = await listSessions({});
    } else {
      // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) трактуется
      // как локальный — иначе такие сессии выпадают из списка `local`.
      const ownerIds = opts.localOwnerResolver
        ? [...(await opts.localOwnerResolver.resolveLocalOwnerIds())]
        : undefined;
      sessions = memberProjectIds.length > 0
        ? await listSessions({ userId, projectIds: memberProjectIds, ownerIds })
        : await listSessions({ userId, ownerIds });
    }

    // Видимость уже применена менеджером; дальше — фильтр проекта.
    const visible = filterByProject(sessions, projectId);

    /**
     * Число **основных** (не саб-агентских) сессий в наборе — поле `main_total`.
     *
     * Считается по уже прочитанному набору (дополнительных чтений хранилища
     * нет) и не зависит от `limit`/`offset`: дерево берёт из него бейдж группы и
     * итог порционной догрузки, а размер страницы к этому счёту отношения не имеет.
     * Саб-агенты в счёт не входят: они живут строками под родителем, а не
     * самостоятельными строками группы.
     */
    const isMainSession = (s: Session): boolean => s.sessionOrigin !== 'subagent';
    const mainCountOf = (items: Session[]): number => items.filter(isMainSession).length;
    /** То же по объединённому гибридному набору (локальные сущности + DTO). */
    const mainCountOfEntries = (entries: HybridListEntry<unknown>[]): number =>
      entries.filter((entry) => (entry.origin === 'local'
        ? (entry.value as Session).sessionOrigin !== 'subagent'
        : (entry.value as Record<string, unknown>).session_origin !== 'subagent')).length;

    // ADR-029: число висящих подтверждений по сессиям — **один раз на запрос**
    // (один проход по реестру ожиданий), не на каждую сессию страницы.
    // Нужно дереву сессий: после перезагрузки страницы живой стор клиента
    // пуст, а метка «ждёт подтверждения прав» должна остаться.
    const pendingCounts = pendingApprovalCounts();
    const serializeLocalPage = (items: Session[]) =>
      Promise.all(
        items.map((s) => serializeForReader(c, s, userId, {
          ...LIST_SERIALIZE_OPTS,
          pendingApprovals: pendingApprovalCount(s, pendingCounts),
        })),
      );

    if (!hasRemoteGetter) {
      // Локальный мир: страница нарезается сразу (сериализуем только страницу).
      const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
      const localDto = await serializeLocalPage(page);
      return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset));
    }

    const remoteClient = resolveClient();

    // Запрос удалённого мира без настроенного гибрида — ошибка, а не локальный список.
    if (projectId && isRemoteRef(projectId) && !remoteClient) {
      return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
    }

    if (!remoteClient) {
      const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
      const localDto = await serializeLocalPage(page);
      return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset));
    }

    try {
      // Гибрид: список **обоих** миров. Удалённая сторона забирается целиком
      // (обход страниц), merge сортируется по времени записи, и только потом
      // нарезается страница — иначе порядок «новые сверху» ломался бы на
      // границе миров, а курсор `next_offset` нельзя было бы выдать.
      // `none` (сессии без проекта) уходит удалённой стороне как есть: это тот
      // же маркер фильтра, а не id проекта — локального id у него нет.
      const remoteProjectId = projectId && isRemoteRef(projectId) ? toLocalId(projectId) : projectId;
      const remoteAll = await remoteClient.listAllSessions(remoteProjectId);
      // Локальные сессии удалённого проекта не существуют — мир «local» пуст.
      const localList = projectId && isRemoteRef(projectId) ? [] : visible;
      // Фильтр по проекту на клиенте нужен только для remote-ref проекта
      // (удалённая сторона фильтрует сама по локальному id проекта).
      const remoteFilter = projectId && isRemoteRef(projectId) ? { remoteProjectId: projectId } : undefined;
      const entries: HybridListEntry<unknown>[] = [
        ...localEntries(localList),
        ...remoteEntries(mergeItems([], remoteAll.items, remoteFilter)),
      ];
      const sorted = sortHybridList(entries);
      const { page, total, next_offset } = paginate(sorted, offset, limit);
      // `main_total` — по объединённому (локальные + удалённые) набору: бейдж
      // группы не должен зависеть от пагинации ни одного из миров.
      const mainTotal = mainCountOfEntries(sorted);
      // Локальные записи сериализуем только для страницы (история в DTO не идёт).
      // Локальные сессии получают счётчик подтверждений; удалённые — DTO
      // приходит от удалённой стороны (там же считается свой счётчик).
      const items = await Promise.all(
        page.map((entry) => (entry.origin === 'local'
          ? serializeForReader(c, entry.value as Session, userId, {
            ...LIST_SERIALIZE_OPTS,
            pendingApprovals: pendingApprovalCount(entry.value as Session, pendingCounts),
          })
          : entry.value as Record<string, unknown>)),
      );
      // Кап страниц удалённого обхода: список неполон — курсор выдавать нельзя.
      if (remoteAll.truncated) {
        console.warn('[hybrid] удалённый список сессий обрезан капом страниц — next_offset не выдаётся');
        return c.json(listPage(items, total, mainTotal, offset, limit, null));
      }
      return c.json(listPage(items, total, mainTotal, offset, limit, next_offset));
    } catch (err) {
      // Offline-деградация: сервер недоступен — отдаём локальный мир и
      // отмечаем это аддитивным `remote_offline` (UI не должен выглядеть так,
      // будто удалённые сессии пропали).
      if (err instanceof RemoteError) {
        console.warn(`[hybrid] удалённый backend недоступен (${err.code}): ${err.message}`);
        if (projectId && isRemoteRef(projectId)) {
          return c.json(listPage([], 0, 0, offset, limit, null, { remoteOffline: true }));
        }
        const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
        const localDto = await serializeLocalPage(page);
        return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset, { remoteOffline: true }));
      }
      throw err;
    }
  });

  app.post('/', auth.requireAuth, scoped('sessions:create'), async (c) => {
    const body = await c.req.json().catch(() => ({}));

    // Гибрид: создание удалённой сессии на backend (только при настроенном геттере).
    if (hasRemoteGetter && body.origin === 'remote') {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const forwarded: Record<string, unknown> = { ...body };
      delete forwarded.origin;
      if (typeof forwarded.project_id === 'string') forwarded.project_id = toLocalId(forwarded.project_id);
      if (typeof forwarded.projectId === 'string') forwarded.projectId = toLocalId(forwarded.projectId);
      try {
        const created = (await remoteClient.createSession(forwarded)) as Record<string, unknown>;
        return c.json(toRemote(created), 201);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const owner = await resolveOwner(c);

    // F-P1 (security-аудит, HIGH): `parentId` — ссылка на ресурс, приходящая в
    // ТЕЛЕ запроса; проверка доступа к родителю — ДО создания сессии (инвариант
    // 16). Иначе автор наследует правила чужой сессии (ADR-029) и получает
    // запись грантов в неё. Нестроковое/пустое значение — «родителя нет»
    // (ссылка на ресурс — строковый id; такая форма вне контракта).
    const parentIdRaw = body.parent_id || body.parentId;
    const parentId = typeof parentIdRaw === 'string' && parentIdRaw !== '' ? parentIdRaw : undefined;
    if (parentId) {
      const parentDenied = await ensureParentAccess(c, parentId, owner);
      if (parentDenied) return parentDenied;
    }

    // ADR-052 (этап I): проектная проекция — сессия адресует проект
    // (`project_id`/`projectId`); при заданном `allowedProjects` чужой проект → 403.
    const createDenied = serviceProjectProjection(c, body.project_id || body.projectId || undefined);
    if (createDenied) return createDenied;

    // F-P1b (security-аудит): `projectId` — идентификатор чужого ресурса в теле
    // запроса; право на проект проверяем ДО создания сессии (инвариант 16):
    // сессия получает рабочую директорию проекта, то есть её file/shell/git-тулы
    // работают в дереве проекта.
    const createProjectIdRaw = body.project_id || body.projectId;
    const createProjectDenied = await ensureProjectEditAccess(
      c,
      typeof createProjectIdRaw === 'string' && createProjectIdRaw !== '' ? createProjectIdRaw : undefined,
      await resolveUserId(c),
      { rejectArchived: true },
    );
    if (createProjectDenied) return createProjectDenied;

    // ACL модели: создаваемая сессия сразу адресует пару `provider/model` из
    // тела (владелец известен — сама сессия ещё нет). Проверка — до создания:
    // иначе сессия была бы создана с парой, которой владелец не вправе
    // пользоваться, и первый же ход упал бы в движке.
    const createModelDenied = await ensureModelAccess(c, { ownerId: owner }, [{
      provider: body.settings?.provider,
      model: body.settings?.model,
    }]);
    if (createModelDenied) return createModelDenied;

    // п.13: ограничения проекта (allowlist агента/модели) — до создания: иначе
    // сессия появилась бы с парой/агентом, которых в проекте быть не может.
    // Проверяются **явные** значения тела (дефолты проекта валидируются при
    // записи проекта и входят в собственные списки).
    const createProjectLlmDenied = await ensureProjectLlmConstraints(c, {
      projectId: typeof createProjectIdRaw === 'string' && createProjectIdRaw !== ''
        ? createProjectIdRaw
        : undefined,
      agentRole: body.settings?.agentRole,
      provider: body.settings?.provider,
      model: body.settings?.model,
    });
    if (createProjectLlmDenied) return createProjectLlmDenied;

    // Метаданные (icon/color): только канонические ключи; null/undefined — сброс.
    if (body.icon !== undefined && body.icon !== null && !isProjectIconKey(body.icon)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('icon', body.icon, PROJECT_ICON_KEYS) },
      }, 400);
    }
    if (body.color !== undefined && body.color !== null && !isProjectColorKey(body.color)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: invalidMetaMessage('color', body.color, PROJECT_COLOR_KEYS) },
      }, 400);
    }

    // ADR-089: создание сессии — тоже событие. При заданном funnel идём через
    // `RequestSessionService.request` (эмит `session_requested`, единые правила);
    // иначе — прямой materialization-примитив `SessionManager.createSession`.
    // п.13: приоритет дефолтов (явный запрос > дефолт проекта > дефолт
    // инстанса) применяет **funnel** (`RequestSessionService`): здесь только
    // явные значения тела — иначе дефолт инстанса, проставленный в роуте,
    // выглядел бы «явным» и перебивал дефолт проекта.
    //
    // Прямой путь (`createSession` без funnel — деградированный инстанс/тесты)
    // сохраняет прежнее поведение: агент инстанса проставляется здесь.
    const explicitSettings = { ...body.settings };
    const created = deps.requestSessionService
      ? await deps.requestSessionService.request(
          {
            initiator: 'user',
            intent: 'explicit',
            title: body.name || body.title || undefined,
            icon: body.icon ?? undefined,
            color: body.color ?? undefined,
            projectId: body.project_id || body.projectId || undefined,
            parentId,
            sessionOrigin: body.session_origin || body.sessionOrigin || undefined,
            settings: explicitSettings,
          },
          { userId: owner },
        )
      : await sessionManager.createSession({
          title: body.name || body.title || undefined,
          icon: body.icon ?? undefined,
          color: body.color ?? undefined,
          projectId: body.project_id || body.projectId || undefined,
          parentId,
          sessionOrigin: body.session_origin || body.sessionOrigin || undefined,
          settings: {
            ...explicitSettings,
            agentRole: explicitSettings.agentRole ?? await resolveDefaultAgent(),
          },
          userId: owner,
        });
    if (!created) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Не удалось создать сессию' } }, 500);
    }
    const session = created;
    // ADR-075/D5: createSession сам проставляет ownerId из userId; выставляем
    // явно для совместимости и чтобы serializeSession отдавал owner_id.
    // Правка — точечная: полная запись снимка затёрла бы параллельную
    // дозапись сообщений (порт `mutateMeta`, `updatedAt` двигается — паритет
    // с прежним `updateSession`).
    session.ownerId = owner;
    const owned = await sessionManager.mutateMeta(session.id, (meta) => {
      meta.ownerId = owner;
    });
    if (owned.found) session.updatedAt = owned.session.updatedAt;
    // Хук подписки EventHub вызываем ДО publish: EventBus не буферизует события,
    // и `session.created` с 0 подписчиков теряется (backend подписывал клиента раньше).
    await opts.onSessionCreated?.(await resolveUserId(c), session.id);
    eventBus.publish(session.id, 'session.created', serializeSession(session, { agentRegistry }));
    // Точечный ответ — сводка без истории (история — в `GET /:id/messages`).
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(session, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
      201,
    );
  });

  app.get('/:id', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getSession(toLocalId(id))) as Record<string, unknown>;
        return c.json(toRemote(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 (этап 5): сводка сессии читается **без истории** — метаданные
    // (`getSessionMeta`: атрибуты/очередь) плюс child-наборы (`getSessionExtras`:
    // `references`/`stickyNotes`) отдельным дешёвым чтением. DTO не меняется:
    // `messages` в сводку не входят (`SUMMARY_SERIALIZE_OPTS`), а занятость
    // контекста (`context_usage`) берётся из кэша записи сессии.
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const extras = await sessionManager.getSessionExtras(id);
    if (!extras) {
      // Сессию удалили между двумя чтениями (TOCTOU): для клиента это тот же
      // 404, что и по метаданным.
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const session: Session = {
      ...meta,
      references: extras.references,
      stickyNotes: extras.stickyNotes,
    };
    const readonlyDenied = serviceProjectProjection(c, session.projectId);
    if (readonlyDenied) return readonlyDenied;
    // ADR-036: реальные значения секретов — только читателю с правом раскрытия.
    // Сводка без истории: полная история — в `GET /:id/messages`.
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас»
    // (в списке сессий оценка не считается — она линейна по истории).
    // ADR-029: `pending_approvals` — число висящих подтверждений сессии
    // (точечный DTO показывается в UI и должен быть согласован со списком).
    return c.json(
      await serializeForReader(c, session, undefined, {
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
        pendingApprovals: pendingApprovalCount(session, pendingApprovalCounts()),
      }),
    );
  });

  app.patch(
    '/:id',
    auth.requireAuth,
    scoped('sessions:prompt'),
    // F-P2 (security-аудит, HIGH): security-поля (`permission`/`mcpToolSettings`/
    // `executorProfile`/`browserProfile`) — привилегия владельца/ADMIN/LEAD, а не
    // общего write-доступа к сессии (правило — на границе, инвариант 16).
    sessionSecurityFieldsGuard,
    sessionModeGuard,
    async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = await c.req.json().catch(() => ({}));
      // PROP-141 (Часть D): перенос удалённой сессии не поддерживается —
      // удалённый backend решает это сам, локальный контур не переносит.
      if (body.project_id !== undefined || body.projectId !== undefined) {
        return c.json({
          error: {
            code: 'SESSION_MOVE_REMOTE_UNSUPPORTED',
            message: 'Сессия удалённого инстанса не переносится между проектами',
          },
        }, 409);
      }
      try {
        const updated = (await remoteClient.updateSession(toLocalId(id), body)) as Record<string, unknown>;
        return c.json(toRemote(updated));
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
    const patchDenied = serviceProjectProjection(c, session.projectId);
    if (patchDenied) return patchDenied;
    const body = await c.req.json().catch(() => ({}));

    // PROP-154 (Ф1): архивная сессия — read-only; единственное исключение —
    // перенос (guard тело не читает, поэтому различает хендлер). Разрешён
    // **только** перенос: в теле нет ключей, кроме `projectId`/`project_id`
    // (хотя бы один присутствует, значение — в т.ч. `null` = «в проект по
    // умолчанию»). Иначе это правка архивной сессии (`name`/`title`/`mode`/
    // `settings`/`icon`/…) → 409. Проверка по набору ключей, а не по факту
    // «есть projectId»: иначе `{project_id, name}` прошёл бы и переименовал.
    const patchBody = (typeof body === 'object' && body !== null && !Array.isArray(body))
      ? body as Record<string, unknown>
      : {};
    const hasProjectKey = 'projectId' in patchBody || 'project_id' in patchBody;
    const moveOnly = Object.keys(patchBody).every((key) => key === 'projectId' || key === 'project_id');
    if (session.archivedAt && (!hasProjectKey || !moveOnly)) {
      return c.json({ error: { code: 'SESSION_ARCHIVED', message: messages.archived(c) } }, 409);
    }

    // Регенерация заголовка: `title: ""` (пустая строка) — пересобрать имя
    // сессии по диалогу (force). Непустой `title` — обычное переименование.
    const titleRegeneration = typeof body.title === 'string' && body.title.trim() === '';

    // Валидация тела PATCH (sessionUpdateSchema): невалидные settings/name → 400.
    // title/mode/project_id не входят в схему и обрабатываются отдельно ниже из body.
    const parsed = sessionUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Некорректные данные: ' + parsed.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('; '),
        },
      }, 400);
    }

    // ACL модели: смена пары в настройках сессии проверяется **до** записи —
    // иначе сессия сохранила бы пару, которой владелец не вправе пользоваться
    // (сам ход упал бы в движке). Проверяется **только** фактическая смена
    // половины пары: «эхо» текущего значения (UI присылает `settings`
    // снимком) — не повод для 403.
    //
    // п.13: здесь же — ограничения проекта (allowlist агента/модели). Пару из
    // проекта PATCH **не** подставляет: только явная смена значения.
    let nextAgentRole: string | undefined;
    let nextProvider: string | undefined;
    let nextModel: string | undefined;
    if (parsed.data.settings !== undefined) {
      const changedProvider = parsed.data.settings.provider;
      const changedModel = parsed.data.settings.model;
      const pairChanged = (changedProvider !== undefined && changedProvider !== session.settings.provider)
        || (changedModel !== undefined && changedModel !== session.settings.model);
      if (pairChanged) {
        nextProvider = changedProvider ?? session.settings.provider;
        nextModel = changedModel ?? session.settings.model;
        const pairDenied = await ensureModelAccess(c, session, [{
          provider: nextProvider,
          model: nextModel,
        }]);
        if (pairDenied) return pairDenied;
      }
      // Агент: проверяем фактическую смену (UI присылает `settings` снимком).
      const changedAgent = parsed.data.settings.agentRole;
      if (changedAgent !== undefined && changedAgent !== session.settings.agentRole) {
        nextAgentRole = changedAgent;
      }
    }
    if ((nextProvider !== undefined || nextAgentRole !== undefined) && session.projectId) {
      const constraintDenied = await ensureProjectLlmConstraints(c, {
        projectId: session.projectId,
        ...(nextAgentRole !== undefined ? { agentRole: nextAgentRole } : {}),
        ...(nextProvider !== undefined ? { provider: nextProvider, model: nextModel } : {}),
      });
      if (constraintDenied) return constraintDenied;
    }

    // PROP-135 Ф6a: профиль исполнения сессии должен существовать в каталоге
    // (`execution.remote.profiles`). Каталога нет (inline/instance-пул/тесты) —
    // проверка пропускается, значение сохраняется как раньше. Пустая строка —
    // явный сброс (роутер возьмёт профиль агента/проекта/инстанса).
    const requestedExecutorProfile = parsed.data.settings?.executorProfile;
    if (requestedExecutorProfile !== undefined) {
      const profile = requestedExecutorProfile.trim();
      if (profile === '') {
        // Явный сброс (`executorProfile: ""`): ключ не сохраняем — binding
        // возьмёт профиль агента/проекта/инстанса.
        parsed.data.settings!.executorProfile = undefined;
      } else {
        const catalog = deps.executionProfileCatalog;
        if (catalog && catalog.profiles.length > 0 && !catalog.profiles.includes(profile)) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Неизвестный профиль исполнения: "${profile}". Доступные: ${catalog.profiles.join(', ')}`,
            },
          }, 400);
        }
      }
    }

    // PROP-135 (браузерный контур): браузерный профиль сессии — отдельный
    // каталог. Пустая строка — явный сброс (наследование агент→проект→инстанс).
    const requestedBrowserProfile = parsed.data.settings?.browserProfile;
    if (requestedBrowserProfile !== undefined) {
      const profile = requestedBrowserProfile.trim();
      if (profile === '') {
        parsed.data.settings!.browserProfile = undefined;
      } else {
        const browserCatalog = deps.browserProfileCatalog;
        if (
          browserCatalog
          && browserCatalog.profiles.length > 0
          && !browserCatalog.profiles.includes(profile)
        ) {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Профиль браузера не найден: "${profile}". Доступные: ${browserCatalog.profiles.join(', ')}`,
            },
          }, 400);
        }
      }
    }

    // ADR-135 (аддендум): профиль сессии обязан входить в список разрешённых
    // (потолок агента/проекта). Список задан (в том числе пустой) — это потолок;
    // пустой список = «профилей нет» (fail-closed).
    if (
      requestedExecutorProfile !== undefined
      && requestedExecutorProfile.trim() !== ''
      || requestedBrowserProfile !== undefined
      && requestedBrowserProfile.trim() !== ''
    ) {
      const ceilings = await resolveSessionProfileCeilings(session, deps);
      const execProfile = (requestedExecutorProfile ?? '').trim();
      const browserProfile = (requestedBrowserProfile ?? '').trim();
      if (execProfile !== '' && ceilings.execAllowed !== undefined
        && !ceilings.execAllowed.includes(execProfile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль исполнения должен входить в список разрешённых: ${execProfile}`,
          },
        }, 400);
      }
      if (browserProfile !== '' && ceilings.browserAllowed !== undefined
        && !ceilings.browserAllowed.includes(browserProfile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль браузера должен входить в список разрешённых: ${browserProfile}`,
          },
        }, 400);
      }
    }

    // ADR-040: перенос сессии между проектами (project_id). Валидируем существование
    // нового проекта; сама мутация — единым шовом `SessionMoveService` (PROP-141,
    // Часть D): блокеры, согласие, детерминированный порядок эффектов.
    // (Валидация/авторизация — по предварительному чтению.)
    const projectParam = body.project_id ?? body.projectId;
    if (projectParam !== undefined) {
      if (projectParam) {
        if (!deps.projectStore) {
          return c.json({
            error: { code: 'INTERNAL_ERROR', message: 'Хранилище проектов недоступно' },
          }, 500);
        }
        const existing = await deps.projectStore.load(projectParam);
        if (!existing) {
          return c.json({
            error: { code: 'PROJECT_NOT_FOUND', message: 'Проект не найден' },
          }, 400);
        }
        // F-P1b (security-аудит): `projectId` — идентификатор чужого ресурса в
        // теле запроса; проверка нужна только при **фактической смене** проекта
        // ("эхо" текущего `projectId` в теле не должно давать 403 и лишних
        // чтений). Уровень — редактирование целевого проекта (инвариант 21).
        if (projectParam !== session.projectId) {
          // PROP-154 (Ф4): перенос **в** архивный проект запрещён — иначе
          // в замороженном проекте появилась бы активная сессия (каскад
          // архивации гасит все его сессии, а эта попала бы после каскада).
          // Проверка — по цели: перенос **из** архивного проекта в активный
          // остаётся разрешённым (whitelist ADR-154).
          const targetProjectDenied = await ensureProjectEditAccess(
            c,
            typeof projectParam === 'string' ? projectParam : undefined,
            await resolveUserId(c),
            { rejectArchived: true },
          );
          if (targetProjectDenied) return targetProjectDenied;
        }
      }
      // ADR-052 (этап I): проектная проекция — и старая, и новая цель сессии.
      const moveDenied = serviceProjectProjection(c, projectParam || undefined);
      if (moveDenied) return moveDenied;
    }

    // Валидация mode — до лока (не зависит от сессии; 400 ничего не пишет).
    if (body.mode !== undefined && !SESSION_MODES.includes(body.mode)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'mode должен быть "plan", "act" или "yolo"' },
      }, 400);
    }

    // ADR-114: привязка сессии к worktree (`worktreeId`).
    //   - `null`      — снять привязку;
    //   - `'<id>'`    — привязать к записи worktree **целевого** проекта сессии
    //                   (запись чужого проекта выглядит как отсутствующая —
    //                   существование не выдаётся, ADR-114 §5.2).
    //
    // Здесь — **только разбор тела** (не зависит от состояния сессии). Резолв
    // записи и проверку принадлежности проекту делаем **под локом** (внутри
    // `withLock`): иначе параллельный перенос сессии в другой проект мог бы
    // привязать worktree прежнего проекта — чтение проекта вне лока races с
    // переносом (ADR-114 §3.4).
    const hasWorktreeParam = Object.prototype.hasOwnProperty.call(body, 'worktreeId');
    const worktreeParam = hasWorktreeParam ? (body as { worktreeId?: unknown }).worktreeId : undefined;
    const worktreeRequest = !hasWorktreeParam
      ? undefined
      : worktreeParam === null
        ? { kind: 'unbind' as const }
        : (typeof worktreeParam === 'string' && worktreeParam.trim().length > 0
          ? { kind: 'bind' as const, id: worktreeParam }
          : null);
    if (hasWorktreeParam && !worktreeRequest) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'worktreeId должен быть строкой или null',
        },
      }, 400);
    }

    // PROP-141 (Часть D): перенос сессии между проектами — единый шов.
    //
    // Порядок: 1) согласие (`move_consent`) — даёт только человек; 2) привязка
    // к worktree резолвится ДО переноса (проект-цель известен из запроса — иначе
    // неудачная привязка откатила бы уже выполненный перенос); 3) сам перенос.
    //
    // Без согласия при блокерах — 409 `SESSION_HAS_ATTACHED_STATE` с `details`
    // (counts + компактный список `{id, kind, name}`).
    let moveResult: SessionMoveResult | null = null;
    let preResolvedWorktree: SessionWorktree | undefined;
    let prevProjectBeforeMove: string | undefined;
    if (projectParam !== undefined) {
      const targetProjectId = projectParam || undefined;
      if (targetProjectId !== session.projectId) {
        // 1. Согласие: service-key согласие не даёт (403).
        const consentRaw = (body as { move_consent?: unknown; moveConsent?: unknown }).move_consent
          ?? (body as { moveConsent?: unknown }).moveConsent;
        const consent = parseMoveConsent(consentRaw);
        if (consent === 'invalid') {
          return c.json({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'move_consent должен быть объектом с полями stop_running/cancel_automations',
            },
          }, 400);
        }
        if (consent && getServiceCredential(c)) {
          return c.json({
            error: {
              code: 'FORBIDDEN',
              message: 'Согласие на последствия переноса даёт только человек',
            },
          }, 403);
        }
        // 2. Привязка к worktree — резолвим до переноса.
        if (worktreeRequest?.kind === 'bind') {
          const resolved = await resolveWorktreeBinding(targetProjectId, worktreeRequest.id);
          if ('error' in resolved) {
            return c.json(
              { error: { code: resolved.error.code, message: resolved.error.message } },
              resolved.error.status as 400 | 404 | 409,
            );
          }
          preResolvedWorktree = resolved.binding;
        }
        // 3. Перенос — единый шов. Сервиса нет (деградированный инстанс) —
        // смена проекта выполняется прежним путём (под локом, без проверки
        // привязанного состояния): перенос остаётся доступным.
        if (deps.moveService) {
          prevProjectBeforeMove = session.projectId;
          try {
            moveResult = await deps.moveService.move({
              sessionId: id,
              targetProjectId,
              actor: (await resolveUserId(c)) || LOCAL_USER_ID,
              ...(consent ? { consent } : {}),
            });
          } catch (err) {
            if (err instanceof SessionMoveError) {
              return c.json({
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.details ? { details: err.details } : {}),
                },
              }, err.status as 400 | 404 | 409);
            }
            throw err;
          }
        }
      }
    }

    // ADR-114: привязка worktree — резолв записи **до** мутации: мутатор
    // `mutateMeta` строго синхронный (ждать I/O под локом порта нельзя).
    // Проект-цель известен: при переносе — из запроса, иначе проект сессии из
    // предварительного чтения. Принадлежность проекту перепроверяется внутри
    // мутатора по свежему `projectId` — резолв вне лока не должен привязать
    // worktree прежнего проекта (ADR-114 §3.4).
    let resolvedWorktree: SessionWorktree | undefined;
    let worktreeResolveError: { status: number; code: string; message: string } | undefined;
    if (worktreeRequest?.kind === 'bind') {
      if (preResolvedWorktree) {
        // Перенос проекта уже выполнен — запись worktree разрешена до него
        // (проект-цель известен), резолвить заново не нужно.
        resolvedWorktree = preResolvedWorktree;
      } else {
        const bindingProjectId = projectParam !== undefined
          ? (projectParam || undefined)
          : session.projectId;
        const resolved = await resolveWorktreeBinding(bindingProjectId, worktreeRequest.id);
        if ('error' in resolved) worktreeResolveError = resolved.error;
        else resolvedWorktree = resolved.binding;
      }
    }

    // Правка сессии — **точечно**, под локом порта (`mutateMeta`): полная запись
    // снимка (`saveSession`) затирала параллельную дозапись сообщений и правки
    // других запросов (lost update). `updatedAt` двигается — паритет с прежним
    // `updateSession`.
    //
    // Журнал решений (`scope:'permission'`): снятые и выданные allow-правила
    // считаются **до** мутации (источник «до» — предварительное чтение) и
    // пишутся после успешной записи — отказ по `worktreeError` = правки правил
    // нет, записи нет. F-P3: выдача `allow` (эскалация) журналируется так же,
    // как её снятие — иначе самое опасное действие не попадает в журнал вообще.
    const revokedRules = parsed.data.settings?.permission !== undefined
      ? revokedAllowRules(session.settings.permission, parsed.data.settings.permission)
      : [];
    const addedRules = parsed.data.settings?.permission !== undefined
      ? addedAllowRules(session.settings.permission, parsed.data.settings.permission)
      : [];
    /**
     * P3.2 × ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
     * `contextWindow`) при смене модели/провайдера **пересчитывается**, а не
     * удаляется.
     *
     * Зачем: pre-flight приёма сообщения (`POST /:id/prompt` →
     * `orchestrator.checkContextFit`) берёт базу оценки из этого кэша — в роуте
     * `session` это `SessionMeta` без истории, считать `estimatePromptTokens`
     * там нечем. Удаление кэша делало проверку **слепой ровно после смены
     * модели**: pre-flight видел ≈0 токенов и пропускал отправку в историю,
     * которая в новое (меньшее) окно не влезает — тот самый сценарий, ради
     * которого предохранитель и делался («история 500k, новая модель 200k»).
     *
     * Считается **до** мутации: `mutateMeta` строго синхронный, а оценка
     * проходит по всей истории. Настройки слиты (`...session.settings,
     * ...body.settings`): база замера берётся только у сообщения **новой**
     * модели, иначе оценка осталась бы замером прежней.
     *
     * Считается только когда запрос **фактически** меняет пару (сравнение с
     * предварительным чтением — источник «до»; свежее значение под локом
     * перепроверяет мутатор). «Эхо» той же пары историю не читает вовсе.
     *
     * Оптимизатора нет (тесты/альтернативные сборки) — прежнее поведение:
     * кэш удаляется (DTO и pre-flight посчитают своим путём).
     */
    const requestedModel = parsed.data.settings?.model;
    const requestedProvider = parsed.data.settings?.provider;
    const modelPairRequested = (requestedModel !== undefined && requestedModel !== session.settings.model)
      || (requestedProvider !== undefined && requestedProvider !== session.settings.provider);
    const contextCacheRecompute = modelPairRequested
      && typeof deps.contextOptimizer?.estimatePromptTokens === 'function'
      ? (() => {
        const optimizer = deps.contextOptimizer!;
        const estimateSession: Session = {
          ...session,
          settings: { ...session.settings, ...parsed.data.settings },
        };
        return {
          tokens: optimizer.estimatePromptTokens(estimateSession),
          // Окно — из каталога моделей (как у pre-flight: блокировать можно
          // только по окну из каталога), иначе справочное/`0` (неизвестно).
          windowTokens: resolveContextWindowInfo(optimizer, estimateSession.settings.model).windowTokens,
        };
      })()
      : undefined;
    const outcome = await sessionManager.mutateMeta<{
      prevProjectId?: string;
      prevTitle?: string;
      projectChanged: boolean;
      worktreeDetached: boolean;
      worktreeEvents: WorktreeUpdatedInput[];
      worktreeError?: { status: number; code: string; message: string };
    }>(id, (s) => {
      const prevProjectId = s.projectId;
      const prevWorktreeId = s.worktree?.worktreeId;
      let projectChanged = false;
      let worktreeDetached = false;
      const worktreeEvents: WorktreeUpdatedInput[] = [];
      // Ошибка резолва записи worktree (резолв — вне мутатора: `list` это I/O) —
      // сессия не меняется вовсе (в т.ч. перенос проекта): записи и событий нет.
      if (worktreeResolveError) {
        return {
          prevProjectId,
          prevTitle: undefined,
          projectChanged: false,
          worktreeDetached: false,
          worktreeEvents,
          worktreeError: worktreeResolveError,
        };
      }
      if (projectParam !== undefined) {
        const resolved = projectParam || undefined;
        if (prevProjectId !== resolved) {
          s.projectId = resolved;
          s.planApproved = false;
          projectChanged = true;
          // ADR-114 §3.4: worktree принадлежит проекту — при переносе сессии
          // привязка снимается (иначе каталог был бы вне нового проекта).
          if (s.worktree) {
            s.worktree = undefined;
            worktreeDetached = true;
            // Инвентарь **старого** проекта изменился: запись отвязалась.
            if (prevProjectId) {
              worktreeEvents.push({
                projectId: prevProjectId,
                ...(prevWorktreeId !== undefined ? { worktreeId: prevWorktreeId } : {}),
                action: 'detached',
              });
            }
          }
        }
      }
      // Запись чужого проекта: `projectId` сессии мог смениться между резолвом
      // (вне лока) и мутацией — привязку не применяем, сессия не меняется
      // (для запроса это тот же «чужой worktree», что и в отсутствии записи).
      if (resolvedWorktree && resolvedWorktree.projectId !== s.projectId) {
        return {
          prevProjectId,
          prevTitle: undefined,
          projectChanged,
          worktreeDetached,
          worktreeEvents,
          worktreeError: {
            status: 404,
            code: 'WORKTREE_NOT_FOUND',
            message: 'Worktree не найден',
          },
        };
      }
      // ADR-114: привязка/отвязка worktree (после смены проекта: привязка
      // должна принадлежать проекту сессии на момент записи).
      if (resolvedWorktree) {
        s.worktree = resolvedWorktree;
        worktreeEvents.push({
          projectId: s.projectId ?? '',
          worktreeId: resolvedWorktree.worktreeId,
          action: 'attached',
        });
      } else if (worktreeRequest?.kind === 'unbind') {
        s.worktree = undefined;
        // Отвязка без прежней привязки — ничего не изменилось: события нет.
        if (prevWorktreeId && s.projectId) {
          worktreeEvents.push({
            projectId: s.projectId,
            worktreeId: prevWorktreeId,
            action: 'detached',
          });
        }
      }
      if (body.name !== undefined) s.title = body.name;
      let prevTitle: string | undefined;
      if (titleRegeneration) {
        // Регенерация заголовка: имя здесь НЕ меняем — его пересоберёт
        // оркестратор после лока (LLM-вызов под локом сессии запрещён).
        prevTitle = s.title;
      } else if (body.title !== undefined) {
        prevTitle = s.title;
        s.title = body.title;
      }
      if (body.icon !== undefined) s.icon = parsed.data.icon ?? undefined;
      if (body.color !== undefined) s.color = parsed.data.color ?? undefined;
      if (body.mode !== undefined) {
        // ADR-106 Ф4 (шаг C): область режима решает граничный guard — общий
        // режим сессии (одиночная сессия) или режим только этого принципала
        // (многопользовательская сессия: чужие ходы не меняются).
        const modeDecision = getSessionModeDecision(c);
        applySessionMode(s, body.mode, modeDecision?.scope ?? { kind: 'session' });
      }
      if (parsed.data.settings !== undefined) {
        // Семантика прежняя: поверх текущих настроек (merge по ключам верхнего
        // уровня), а не замена объекта целиком.
        const prevModel = s.settings.model;
        const prevProvider = s.settings.provider;
        s.settings = { ...s.settings, ...parsed.data.settings };
        // ADR-119/ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
        // `contextWindow`) посчитан для окна **прежней** модели. Смена модели или
        // провайдера делает его неверным (замер чужой модели против нового окна),
        // поэтому кэш **пересчитывается** для новой модели (`contextCacheRecompute`,
        // посчитан до мутации): pre-flight приёма сообщения берёт базу оценки
        // именно отсюда, и удаление кэша делало бы его слепым ровно после смены
        // модели. «Эхо» того же значения изменением не считается.
        if (s.settings.model !== prevModel || s.settings.provider !== prevProvider) {
          if (contextCacheRecompute) {
            const { tokens, windowTokens } = contextCacheRecompute;
            // Оценка конечна и неотрицательна — иначе кэш не пишем (DTO/pre-flight
            // посчитают своим путём, как у legacy-сессии без кэша).
            if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
              s.contextTokens = tokens;
            } else {
              delete s.contextTokens;
            }
            // `0` — окно неизвестно: ключ не пишем (DTO отдаст фолбэк-оценку и
            // `estimated: true`, как при удалённом кэше окна).
            if (typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0) {
              s.contextWindow = windowTokens;
            } else {
              delete s.contextWindow;
            }
          } else {
            delete s.contextTokens;
            delete s.contextWindow;
          }
        }
      }
      return {
        prevProjectId,
        prevTitle,
        projectChanged,
        worktreeDetached,
        worktreeEvents,
        worktreeError: undefined,
      };
    }, {
      // Ошибка привязки worktree — записи нет (паритет с прежним ранним выходом).
      shouldWrite: (value) => value.worktreeError === undefined,
    });

    if (!outcome.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (outcome.value.worktreeError) {
      const worktreeError = outcome.value.worktreeError;
      return c.json(
        { error: { code: worktreeError.code, message: worktreeError.message } },
        worktreeError.status as 400 | 404 | 409,
      );
    }
    const { prevProjectId, prevTitle, projectChanged, worktreeDetached, worktreeEvents } = outcome.value;
    // Журнал решений: по одной записи на каждое изменение allow-правила
    // (`revoke` — снятие, `allow` — выдача). Best-effort: ошибка порта не ломает
    // PATCH. F-P3: актор — **запросивший** (`resolveUserId`), а не владелец
    // сессии: иначе действие ADMIN'а/участника проекта приписывалось бы
    // владельцу и расследование по журналу было бы бесполезным.
    if ((revokedRules.length > 0 || addedRules.length > 0) && deps.securityAudit) {
      const actor = (await resolveUserId(c)) || LOCAL_USER_ID;
      for (const rule of revokedRules) {
        await recordPermissionAudit(
          { repository: deps.securityAudit },
          {
            action: 'revoke',
            actor,
            before: { sessionId: id, tool: rule.tool, ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}), action: rule.action },
            after: null,
          },
        );
      }
      for (const rule of addedRules) {
        await recordPermissionAudit(
          { repository: deps.securityAudit },
          {
            action: 'allow',
            actor,
            before: null,
            // `via:'api'` — выдача пришла правкой настроек сессии через API
            // (в отличие от ответа «Разрешить в сессии» в ходе).
            after: {
              sessionId: id,
              tool: rule.tool,
              ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
              action: rule.action,
              via: 'api',
            },
          },
        );
      }
    }
    // Свежий полный снимок — для событий и ответа: `mutateMeta` возвращает
    // метаданные без истории, а DTO сессии строится из сессии.
    const updatedSession = await sessionManager.getSession(id);
    if (!updatedSession) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // Регенерация заголовка (`title: ""`) — ПОСЛЕ блока локов: LLM-вызов под
    // локом сессии запрещён. Не удалось пересобрать имя — оставляем текущий
    // заголовок (остальные поля PATCH уже применены).
    let resultSession = updatedSession;
    if (titleRegeneration) {
      let regenerated: Session | null = null;
      try {
        regenerated = await deps.orchestrator.regenerateTitle(id);
      } catch {
        regenerated = null;
      }
      if (regenerated) {
        resultSession = regenerated;
        if (publishRenamed && prevTitle !== undefined && regenerated.title !== prevTitle) {
          eventBus.publish(id, 'session.renamed', {
            session_id: id,
            title: regenerated.title,
            prev_title: prevTitle,
          });
        }
      }
    }

    // Порядок публикации сохранён: renamed → updated → moved.
    if (!titleRegeneration && publishRenamed && prevTitle !== undefined && prevTitle !== body.title) {
      eventBus.publish(updatedSession.id, 'session.renamed', { session_id: updatedSession.id, title: body.title, prev_title: prevTitle });
    }
    eventBus.publish(
      resultSession.id,
      'session.updated',
      serializeSession(resultSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }),
    );
    if (projectChanged) {
      eventBus.publish(updatedSession.id, 'session.moved', {
        session_id: updatedSession.id,
        project_id: updatedSession.projectId ?? null,
        prev_project_id: prevProjectId ?? null,
        // ADR-114 §3.4: привязка к worktree снята (worktree принадлежит
        // старому проекту) — факт снятия виден в событии.
        ...(worktreeDetached ? { worktree_detached: true } : {}),
      });
    }
    // ADR-114 §6: привязка/отвязка worktree — инвентарь проекта изменился
    // (статус записи attached/detached) → событие в каналы сессий проекта.
    for (const event of worktreeEvents) {
      await publishWorktreeUpdated({ eventBus, sessionStore: sessionManager }, event);
    }
    // PROP-141 (Часть D): перенос сессии снял привязку к worktree (ADR-114 §3.4)
    // — инвентарь **старого** проекта изменился, событие публикует сервис
    // переноса через effects (сам `worktree.updated` — здесь).
    if (moveResult && prevProjectBeforeMove) {
      for (const effect of moveResult.effects) {
        if (effect.kind !== 'worktree' || effect.action !== 'detached') continue;
        await publishWorktreeUpdated(
          { eventBus, sessionStore: sessionManager },
          { projectId: prevProjectBeforeMove, worktreeId: effect.id, action: 'detached' },
        );
      }
    }
    // Точечный ответ — сводка без истории (история — в `GET /:id/messages`).
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(resultSession, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

  app.delete('/:id', auth.requireAuth, scoped('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        await remoteClient.deleteSession(toLocalId(id));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
      return c.body(null, 204);
    }
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const deleteDenied = serviceProjectProjection(c, session.projectId);
    if (deleteDenied) return deleteDenied;
    const userId = await resolveUserId(c);
    if (publishDeletedBefore) {
      eventBus.publish(session.id, 'session.deleted', { session_id: session.id });
    }
    await sessionManager.deleteSession(session.id);
    queueManager.stop(session.id);
    // ADR-115: сообщения удалены вместе с сессией — снимаем ссылки на объекты
    // вложений (нести туда `removeByOwner` не нужно — владелец именно сообщение).
    if (deps.attachments?.blobRefs) {
      const blobRefs = deps.attachments.blobRefs;
      for (const message of session.messages) {
        await blobRefs.removeByOwner('message', message.id).catch(() => 0);
      }
    }
    if (!publishDeletedBefore) {
      eventBus.publish(session.id, 'session.deleted', { session_id: session.id });
    }
    await opts.onSessionDeleted?.(userId, session.id);
    return c.body(null, 204);
  });

  app.get('/:id/status', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: состояние удалённой сессии (очередь/ход) знает только её backend.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionStatus(localId));
    if (forwarded) return forwarded;
    // ADR-148 этап 2: состояние хода/очереди — атрибуты записи сессии:
    // метаданные с очередью вместо полного документа (история не нужна).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const statusDenied = serviceProjectProjection(c, session.projectId);
    if (statusDenied) return statusDenied;
    // Доступ к сессии — единственная точка истины: prefix-guard выше. Повторная
    // проверка здесь недопустима (давала разные правила: guard учитывает elevated
    // ADMIN/LEAD, а handler — нет → ложный 403 для LEAD).
    return c.json({
      blocked: !!session.status.blocked,
      pending_count: session.pendingMessages.length,
      processor_running: queueManager.isRunning(session.id),
    });
  });

  // GET /api/v2/sessions/:id/prompt — состав системного промпта (ADR-070 §2.5):
  // манифест источников + состояние промпта активного агента + последний promptMeta.
  app.get('/:id/prompt', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: состав промпта собирается на стороне сессии (её история/модель).
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionPrompt(localId));
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = serviceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;
    // Доступ — у prefix-guard (единая точка истины); здесь не дублируем.
    const info = await orchestrator.getPromptInfo(session);
    return c.json(info);
  });

  /**
   * GET /api/v2/sessions/:id/memory — память сессии (ADR-107, вкладка «Память»).
   *
   * Только агрегаты: блоки памяти из **последнего** хода (`promptMeta.memory`),
   * число активных фактов в скоупе и индексы в скоупе. Текстов фактов/чанков
   * нет — доступ к содержимому остаётся у портала (ADMIN).
   *
   * Доступ — у prefix-guard (инвариант 16); здесь не дублируем.
   */
  app.get('/:id/memory', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const memoryId = c.req.param('id');
    // Гибрид (ADR-042): память удалённой сессии живёт на сервере — проксируем
    // запрос целиком (локальных портов памяти у неё нет). id в ответе
    // переписываются в `remote:` (индексы адресуются на сервере).
    if (hasRemoteGetter && isRemoteRef(memoryId)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getSessionMemory(toLocalId(memoryId))) as Record<string, unknown>;
        return c.json(toRemoteSessionMemory(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSession(memoryId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = serviceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;

    const memory = deps.memory;
    const providerActive = memory ? memory.isPluginActive() : false;

    // ADR-107: эффективная политика памяти проекта. Поле не задано/проект не
    // загружен — память включена (не блокируем). Сессия без проекта — `null`.
    let projectMemoryEnabled = true;
    if (session.projectId && deps.projectStore) {
      try {
        const project = await deps.projectStore.load(session.projectId);
        projectMemoryEnabled = project?.memory?.enabled !== false;
      } catch {
        projectMemoryEnabled = true;
      }
    }
    const projectMemory = session.projectId
      ? { enabled: projectMemoryEnabled }
      : null;

    const lastContext = (() => {
      for (let i = session.messages.length - 1; i >= 0; i -= 1) {
        const meta = session.messages[i]?.promptMeta?.memory;
        if (meta) return meta;
      }
      return null;
    })();

    if (!memory || !providerActive) {
      return c.json({
        provider: { active: providerActive },
        scope: { ...(session.projectId ? { projectId: session.projectId } : {}) },
        projectMemory,
        lastContext,
        facts: { active: 0 },
        indexes: {
          total: 0, project: 0, instance: 0, ready: 0, building: 0, failed: 0,
          items: [],
        },
        readiness: 'unavailable',
      });
    }

    let activeFacts = 0;
    try {
      const facts = await memory.facts.list({
        namespace: MEMORY_NAMESPACE,
        status: 'active',
        limit: 1000,
      });
      activeFacts = facts.filter((fact) =>
        session.projectId
          ? fact.projectId === undefined || fact.projectId === session.projectId
          : fact.projectId === undefined,
      ).length;
    } catch {
      // Порт недоступен — показываем 0, но readiness не притворяется healthy.
    }

    /** Индекс в скоупе сессии для вкладки «Память». */
    type SessionMemoryIndexItem = {
      id: string;
      name: string;
      scope: 'project' | 'instance';
      state: string;
      enabled: boolean;
      projectId?: string;
    };
    const items: SessionMemoryIndexItem[] = [];
    try {
      const records = await memory.indexes.listIndexes({ namespace: MEMORY_NAMESPACE, limit: 1000 });
      for (const index of records) {
        const inScope = index.scope === 'instance'
          || (session.projectId ? index.projectId === session.projectId : index.projectId === undefined);
        if (!inScope) continue;
        items.push({
          id: index.id,
          name: index.name,
          scope: index.scope,
          state: index.state,
          // Инстансный индекс отключить нельзя — он всегда включён.
          enabled: index.scope === 'instance' ? true : index.enabled !== false,
          ...(index.projectId ? { projectId: index.projectId } : {}),
        });
      }
    } catch {
      // см. выше — агрегаты деградируют, ответ остаётся валидным.
    }
    // Детерминированный порядок — по имени, тайбрейкер — id.
    items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    // Агрегаты считаются из `items` (один проход, не два).
    const indexes = {
      total: items.length,
      project: 0,
      instance: 0,
      ready: 0,
      building: 0,
      failed: 0,
      items,
    };
    for (const index of items) {
      if (index.scope === 'instance') indexes.instance += 1;
      else indexes.project += 1;
      if (index.state === 'ready') indexes.ready += 1;
      else if (index.state === 'building') indexes.building += 1;
      else if (index.state === 'failed') indexes.failed += 1;
    }

    return c.json({
      provider: { active: true },
      scope: { ...(session.projectId ? { projectId: session.projectId } : {}) },
      projectMemory,
      lastContext,
      facts: { active: activeFacts },
      indexes,
      readiness: indexes.failed > 0 ? 'degraded' : 'ready',
    });
  });

  // ===== ADR-119: оптимизация контекста (вкладка «Контекст») =====
  //
  // Настройки сессии (`contextOptimization`, `compactionKeepTokens`, …) —
  // **локальные для сессии**: движок `ContextOptimizer` читает их на core,
  // поэтому маршруты живут в общей фабрике (standalone, гибрид, backend), а не
  // только в backend. В гибриде `remote:`-сессия форвардится на удалённый
  // backend (настройки её мира).
  //
  // Доступ — у prefix-guard ресурса (инвариант 16): проверок в обработчиках нет.
  // После сохранения публикуется `session.updated` — мутация видна другому
  // клиенту (инвариант 27).

  /** Поля ответа GET-запроса оптимизации (контракт вкладки «Контекст»). */
  const buildSessionOptimizationPayload = (session: Session) => ({
    context_optimization: session.settings.contextOptimization,
    sliding_window_mode: session.settings.slidingWindowMode,
    sliding_window_message_limit: session.settings.slidingWindowMessageLimit,
    sliding_window_token_threshold: session.settings.slidingWindowTokenThreshold,
    summarization_enabled: session.settings.summarizationEnabled,
    summarization_trigger_mode: session.settings.summarizationTriggerMode,
    summarize_after_n: session.settings.summarizeAfterN,
    summarize_token_threshold: session.settings.summarizeTokenThreshold,
    summarization_head_messages: session.settings.summarizationHeadMessages,
    summarization_tail_messages: session.settings.summarizationTailMessages,
    summarization_keep_tokens: session.settings.summarizationKeepTokens,
    compaction_keep_tokens: session.settings.compactionKeepTokens,
    compaction_token_threshold: session.settings.compactionTokenThreshold,
  });

  app.get('/:id/optimization', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.getSessionOptimization(toLocalId(id));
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
    return c.json(buildSessionOptimizationPayload(session));
  });

  app.patch('/:id/optimization', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      try {
        const updated = await remoteClient.updateSessionOptimization(toLocalId(id), body);
        return c.json(toRemote(updated as Record<string, unknown>));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148: PATCH правит только `settings` (правка — `mutateMeta`), поэтому
    // для проверки существования достаточно метаданных.
    const existing = await sessionManager.getSessionMeta(id);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // Настройки оптимизации — метаданные: точечная правка под локом порта
    // (история не перезаписывается). `updatedAt` не двигаем — паритет с прежним
    // `saveSession` (настройки вкладки «Контекст» не «оживляют» сессию).
    await sessionManager.mutateMeta(id, (s) => {
      if (body.context_optimization !== undefined) s.settings.contextOptimization = body.context_optimization as Session['settings']['contextOptimization'];
      if (body.sliding_window_mode !== undefined) s.settings.slidingWindowMode = body.sliding_window_mode as Session['settings']['slidingWindowMode'];
      if (body.sliding_window_message_limit !== undefined) s.settings.slidingWindowMessageLimit = body.sliding_window_message_limit as number;
      if (body.sliding_window_token_threshold !== undefined) s.settings.slidingWindowTokenThreshold = body.sliding_window_token_threshold as number;
      if (body.summarization_enabled !== undefined) s.settings.summarizationEnabled = body.summarization_enabled as boolean;
      if (body.summarization_trigger_mode !== undefined) s.settings.summarizationTriggerMode = body.summarization_trigger_mode as Session['settings']['summarizationTriggerMode'];
      if (body.summarize_after_n !== undefined) s.settings.summarizeAfterN = body.summarize_after_n as number;
      if (body.summarize_token_threshold !== undefined) s.settings.summarizeTokenThreshold = body.summarize_token_threshold as number;
      if (body.summarization_head_messages !== undefined) s.settings.summarizationHeadMessages = body.summarization_head_messages as number;
      if (body.summarization_tail_messages !== undefined) s.settings.summarizationTailMessages = body.summarization_tail_messages as number;
      if (body.summarization_keep_tokens !== undefined) s.settings.summarizationKeepTokens = body.summarization_keep_tokens as number;
      if (body.compaction_keep_tokens !== undefined) s.settings.compactionKeepTokens = body.compaction_keep_tokens as number;
      if (body.compaction_token_threshold !== undefined) s.settings.compactionTokenThreshold = body.compaction_token_threshold as number;
    }, { touchUpdatedAt: false });

    const updated = await sessionManager.getSession(id);
    if (!updated) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    eventBus.publish(updated.id, 'session.updated', serializeSession(updated, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }));
    return c.json(
      serializeSession(updated, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

  app.post('/:id/optimization/check', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.checkSessionOptimization(toLocalId(id));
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
    const optimizer = deps.contextOptimizer;
    if (!optimizer) {
      // Фоллбек прежнего backend-хендлера: подсистема оптимизации не подключена.
      return c.json({
        sliding_window: { triggered: false },
        summarization: { triggered: false },
        compression: { triggered: false, reason: 'none', mode: null },
      });
    }
    const swResult = optimizer.shouldApplySlidingWindow(session);
    const sumResult = optimizer.shouldSummarize(session);
    const compression = typeof optimizer.shouldCompress === 'function'
      ? optimizer.shouldCompress(session)
      : { ...optimizer.shouldSummarize(session), mode: 'summarization' as const };
    return c.json({
      sliding_window: swResult,
      summarization: sumResult,
      compression,
      summarization_pending: session.summarizationPending,
    });
  });

  app.post('/:id/optimization/cancel-summarization', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = await remoteClient.cancelSessionSummarization(toLocalId(id));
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
    // Флаг — метаданные: точечная правка под локом порта. `updatedAt` не
    // двигаем — паритет с прежним `saveSession` (отмена сжатия не «оживляет»
    // сессию в списках).
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.summarizationPending = false;
    }, { touchUpdatedAt: false });
    const optimizer = deps.contextOptimizer;
    if (optimizer) {
      const updated = await sessionManager.getSession(session.id);
      const can = updated ? optimizer.canSummarize(updated) : false;
      eventBus.publish(session.id, 'session.updated', {
        session_id: session.id,
        can_summarize: can,
        summarization_pending: false,
      });
    }
    return c.json({ success: true });
  });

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

  // ===== Sticky Notes (заметки сессии) =====
  //
  // Лимиты — instance-wide (`context.stickyNotes`): `maxCount` — максимум
  // заметок на сессию (409 `LIMIT_EXCEEDED` при создании), `maxChars` —
  // максимум символов в заметке (400 `VALIDATION_ERROR`). Резолвер читается
  // при каждой операции (runtime-настройка применяется без рестарта);
  // существующие заметки не удаляются и не обрезаются.
  // Доступ — у prefix-guard ресурса (инвариант 16): в обработчиках проверок нет.

  // GET /api/v2/sessions/:id/notes — список заметок
  app.get('/:id/notes', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: заметки живут в сессии своего мира.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionNotes(localId));
    if (forwarded) return forwarded;
    // ADR-148: заметки — child-набор, история для них не нужна: метаданные
    // (существование сессии + 404) плюс `loadExtras` (сам набор).
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const extras = await sessionManager.getSessionExtras(id);
    return c.json({ notes: extras?.stickyNotes ?? [] });
  });

  // POST /api/v2/sessions/:id/notes — создать заметку
  app.post('/:id/notes', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    // Гибрид: лимиты и запись — на стороне сессии.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.createSessionNote(localId, body), undefined, 201,
    );
    if (forwarded) return forwarded;

    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.contentRequired(c) } }, 400);
    }

    const limits = getStickyNoteLimits();
    if (content.length > limits.maxChars) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.noteTooLong(c, limits.maxChars) } }, 400);
    }
    // Заметки живут в child-наборе сессии (`stickyNotes`), который пишется
    // вместе с документом, поэтому правка — `mutateHistory` на **свежем**
    // документе под локом порта: проверка лимита и запись в одной критической
    // секции (две параллельные заметки не превысят `maxCount`), параллельная
    // дозапись сообщений не теряется. `updatedAt` не двигается — паритет с
    // прежним `saveSession` (заметка не «оживляет» сессию в списках).
    // Лимит достигнут — записи нет (`shouldWrite`), 409 ниже.
    const now = nowISO();
    const note = {
      id: generateStreamId(),
      content,
      createdAt: now,
      updatedAt: now,
      disabled: false,
    };

    const added = await sessionManager.mutateHistory(id, (s) => {
      if (s.stickyNotes.length >= limits.maxCount) return false;
      s.stickyNotes.push(note);
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (written) => written });

    if (!added.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (!added.value) {
      return c.json({ error: { code: 'LIMIT_EXCEEDED', message: messages.noteLimitReached(c, limits.maxCount) } }, 409);
    }

    const updated = await sessionManager.getSessionExtras(id);
    eventBus.publish(id, 'context.sticky_note_added', { note_id: note.id });
    return c.json({ note, notes: updated?.stickyNotes ?? [] }, 201);
  });

  // PATCH /api/v2/sessions/:id/notes/:noteId — обновить заметку
  app.patch('/:id/notes/:noteId', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const noteId = c.req.param('noteId');
    // Гибрид: id заметки адресуется внутри удалённого мира.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.updateSessionNote(localId, noteId, body),
    );
    if (forwarded) return forwarded;

    const limits = getStickyNoteLimits();
    if (typeof body.content === 'string' && body.content.length > limits.maxChars) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.noteTooLong(c, limits.maxChars) } }, 400);
    }

    // Правка заметки — `mutateHistory` на свежем документе под локом порта
    // (child-набор `stickyNotes` пишется вместе с ним). `updatedAt` сессии не
    // двигается (паритет с `saveSession`); заметки нет — записи нет, 404.
    const updatedNote = await sessionManager.mutateHistory(id, (s) => {
      const note = s.stickyNotes.find((n) => n.id === noteId);
      if (!note) return false;

      if (body.content !== undefined) note.content = body.content;
      if (body.disabled !== undefined) note.disabled = body.disabled;
      note.updatedAt = nowISO();
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (written) => written });

    if (!updatedNote.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (!updatedNote.value) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.noteNotFound(c) } }, 404);
    }

    const updated = await sessionManager.getSessionExtras(id);
    eventBus.publish(id, 'context.sticky_note_updated', { note_id: noteId });
    return c.json({ notes: updated?.stickyNotes ?? [] });
  });

  // DELETE /api/v2/sessions/:id/notes/:noteId — удалить заметку
  app.delete('/:id/notes/:noteId', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const noteId = c.req.param('noteId');
    // Гибрид: удаление — на стороне сессии.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.deleteSessionNote(localId, noteId),
    );
    if (forwarded) return forwarded;

    // Удаление — `mutateHistory` на свежем документе под локом порта;
    // `updatedAt` не двигается (паритет с `saveSession`). Заметки не было —
    // записи нет (`shouldWrite`), событие прежнее.
    const removed = await sessionManager.mutateHistory(id, (s) => {
      const next = s.stickyNotes.filter((n) => n.id !== noteId);
      if (next.length === s.stickyNotes.length) return false;
      s.stickyNotes = next;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: (deleted) => deleted });

    if (!removed.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    const updated = await sessionManager.getSessionExtras(id);
    eventBus.publish(id, 'context.sticky_note_deleted', { note_id: noteId });
    return c.json({ notes: updated?.stickyNotes ?? [] });
  });

  // GET /api/v2/sessions/:id/stats — статистика по агентам/пользователям
  // (ADR-070 §2.6): usage сообщений + рекурсивный usage саб-агентов (tool `task`).
  app.get('/:id/stats', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: usage считается по истории сессии на её стороне.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionStats(localId));
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = serviceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;
    // Доступ — у prefix-guard (единая точка истины); здесь не дублируем.
    const stats = await computeSessionStats(session, {
      getSession: (id) => sessionManager.getSession(id),
      getModelPricing: (model) => orchestrator.getModelPricing(model),
      resolveAuthorName,
    });
    return c.json(stats);
  });

  app.post('/:id/prompt', chainMiddleware([auth.requireAuth, scoped('sessions:prompt'), ...promptMiddleware]), async (c) => {
    const sessionId = c.req.param('id');
    // Тело запроса читается **один раз** (поток запроса одноразовый) и
    // используется и в проверке запрета, и в приёме сообщения.
    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const rawContent = typeof body.content === 'string' ? body.content.trim() : '';

    // Решение владельца: пользовательский ввод в дочернюю сессию саб-агента
    // **запрещён** (UI + ядро). Ребёнка ведёт цикл саб-агента; указания
    // передаёт родительский агент (тул `task` с `delivery: steer|queue`).
    //
    // Проверка — **до** любой записи в историю/очередь: ни локальный путь, ни
    // гибридный форвардинг не должны принимать ввод в ребёнка.
    //
    // Порядок: сначала валидация тела (`content` обязателен) — 400 на пустое
    // тело, затем запрет по типу сессии — 403 на непустой ввод в ребёнка.
    {
      // Тип сессии — **локальной**: дочерняя сессия читается из стора.
      // ADR-148: проверке нужны только `parentId`/`sessionOrigin` — метаданные.
      //
      // Удалённая (гибрид) сессия проверяется **на стороне backend'а** — там
      // тот же запрет (`403 SUBAGENT_INPUT_BLOCKED`), а 4xx проксируется
      // клиенту как есть (ниже). Дополнительный запрос `GET /sessions/:id` к
      // удалённой стороне не нужен: он только добавил бы round-trip и сломал
      // бы форвард при недоступном remote-клиенте.
      const local = await sessionManager.getSessionMeta(sessionId);
      if (local && isSubagentChildSession(local)) {
        if (!rawContent) {
          return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.contentRequired(c) } }, 400);
        }
        return c.json({
          error: {
            code: SUBAGENT_INPUT_BLOCKED_CODE,
            message: messages.subagentInputBlocked?.(c)
              ?? 'Ввод пользователя в дочернюю сессию саб-агента запрещён',
          },
        }, 403);
      }
    }

    // Гибрид: удалённая сессия исполняется backend. ADR-118 §3: проксируем
    // **только** подтверждение приёма (`202 {messageId, mode, position}`) —
    // поток хода больше не проксируется (наблюдение — по шине событий,
    // ADR-024/ADR-118).
    if (hasRemoteGetter && isRemoteRef(sessionId)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      // Тело запроса уже прочитано выше (поток запроса одноразовый) —
      // повторное чтение вернуло бы пустой объект, и форвард ушёл бы без
      // содержимого.
      // ADR-104 (этап 3): режим отправки доезжает до удалённой стороны (тело
      // пробрасывается как есть).
      const mode = isSteerMode(body.mode) ? body.mode : DEFAULT_STEER_MODE;
      // Идентификатор принятого сообщения: `body.messageId` (строка) либо
      // сгенерированный (существующий механизм `generateStreamId`).
      const requestedMessageId = normalizeClientMessageId(body.messageId) || generateStreamId();
      try {
        const response = await remoteClient.promptSession(toLocalId(sessionId), body, {
          signal: c.req.raw.signal,
          // Гибрид: 4xx (например `400 PROVIDER_DISABLED`/`MODEL_DISABLED`) нужно
          // вернуть клиенту как есть — с `code`/`details` тела, а не `HTTP_400`.
          allowHttpError: true,
        });
        // Удалённая сторона ответила новым контрактом — проксируем `202`.
        if (response.status === 202) {
          const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
          return c.json({
            messageId: typeof payload.messageId === 'string' ? payload.messageId : requestedMessageId,
            mode: payload.mode === 'steer' || payload.mode === 'interrupt' ? payload.mode : mode,
            position: typeof payload.position === 'number' ? payload.position : null,
            // ADR-118 §3 (аддитивно): снимок принятого сообщения пробрасывается
            // **как есть** — это тот же снимок, что отдала сторона-владелец
            // данных, и политику раскрытия секретов она уже применила (своим
            // `resolveCanRevealSecrets`). Полей не валидируем: снимок — данные,
            // а не контракт, который локальная сторона вправе пересобирать.
            // Старая удалённая сторона поля не присылает — клиент деградирует
            // на «текст как набран».
            ...(payload.message && typeof payload.message === 'object'
              ? { message: payload.message }
              : {}),
          }, 202);
        }
        // Ответ удалённого сервера 4xx (напр. `400 PROVIDER_DISABLED`/
        // `MODEL_DISABLED`) прокидываем **как есть**: клиент должен увидеть
        // причину отказа и `details`, а не «сообщение принято». Мягкая
        // деградация ниже остаётся только для старого сервера (не-4xx не-202).
        if (response.status >= 400 && response.status < 500) {
          const payload = await response.json().catch(() => ({
            error: { code: `HTTP_${response.status}`, message: `HTTP ${response.status}` },
          }));
          return c.json(payload as Record<string, unknown>, response.status as 400);
        }
        // Старая версия сервера (не-202): сообщение принято обычной очередью —
        // мягкая деградация, поток НЕ проксируем.
        await response.body?.cancel().catch(() => {});
        return c.json({ messageId: requestedMessageId, mode: 'queue', position: null }, 202);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    if (!rawContent) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: messages.contentRequired(c) } }, 400);
    }

    // ADR-104: режим отправки. Неизвестное значение — как `queue` (обратная
    // совместимость: поле необязательное).
    const mode = isSteerMode(body.mode) ? body.mode : DEFAULT_STEER_MODE;

    // ADR-148 (этап 4): приёму нужны только метаданные (настройки, `projectId`,
    // очередь, `status`, `currentStream`, `worktree`) — история в этом пути
    // больше не используется: она проверяется точечно (`getMessageById`),
    // суммируется портом (`sumMediaBytes`), а её длина/порядок —
    // `countMessages`/`getMessagesTail`.
    const session: SessionMeta | null = await sessionManager.getSessionMeta(sessionId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const promptDenied = serviceProjectProjection(c, session.projectId);
    if (promptDenied) return promptDenied;

    // Идемпотентность приёма (ADR-118 §3): клиентский `messageId` — id попытки
    // отправки, а не каждого HTTP-запроса. Повтор с тем же id (двойной клик,
    // повтор после сетевой ошибки, ретрай прокси) не создаёт второе сообщение:
    // оно уже принято — в истории, в очереди или в `steerInbox`. Отвечаем тем же
    // контрактом `202 {messageId, mode, position}` и **ничего** не публикуем:
    // `message.added`/`message.accepted` уже ушли, повторный ход не нужен.
    // Проверка — до тяжёлых шагов (вложения, сниппеты, `@file`, запись), чтобы
    // повтор стоил одного чтения тела и снимка сессии. Дедупа по содержимому
    // нет: **разные** id с одинаковым текстом по-прежнему дают два сообщения.
    const requestedMessageId = normalizeClientMessageId(body.messageId);
    if (requestedMessageId && await isMessageAccepted(sessionManager, sessionId, session, requestedMessageId)) {
      return c.json({ messageId: requestedMessageId, mode, position: null }, 202);
    }

    // Отключённые провайдер/модель не должны доходить до очереди: запрос
    // отклоняется **до** вложений и постановки (иначе ход падал бы в движке,
    // а сообщение уже стояло бы в очереди). Проверка — по эффективной паре
    // (тело запроса перекрывает настройки сессии). Нет записи в каталоге —
    // не блокируем (каталог может быть неполным/удалённым).
    const effectiveProviderName = (body.provider as string | undefined) || session.settings.provider;
    const effectiveModelName = (body.model as string | undefined) || session.settings.model;
    const llmAvailability = deps.llmAvailability;
    if (effectiveProviderName && llmAvailability?.isProviderEnabled
      && llmAvailability.isProviderEnabled(effectiveProviderName) === false) {
      return c.json({
        error: {
          code: 'PROVIDER_DISABLED',
          message: messages.providerDisabled(c, effectiveProviderName),
          details: { provider: effectiveProviderName },
        },
      }, 400);
    }
    if (effectiveProviderName && effectiveModelName && llmAvailability?.isModelEnabled
      && llmAvailability.isModelEnabled(effectiveProviderName, effectiveModelName) === false) {
      return c.json({
        error: {
          code: 'MODEL_DISABLED',
          message: messages.modelDisabled(c, effectiveProviderName, effectiveModelName),
          details: { provider: effectiveProviderName, model: effectiveModelName },
        },
      }, 400);
    }
    // Пара **агента** авторитетна: если у эффективного агента сессии задана
    // половина пары, ход пойдёт именно этой парой — её и проверяем (резолв
    // половины — по каталогу/реестру, не из сессии/тела). Проверка пары
    // сессии/тела выше остаётся: она про другой случай (сессия без пары агента).
    const sessionAgentDef = resolveSessionAgentDefinition(session, agentRegistry);
    /** Разрешённая пара агента (её же проверяет ACL модели ниже). */
    let resolvedAgentPair: ModelPairRef | undefined;
    const agentPairInput = {
      ...(sessionAgentDef?.provider?.trim() ? { provider: sessionAgentDef.provider.trim() } : {}),
      ...(sessionAgentDef?.model?.trim() ? { model: sessionAgentDef.model.trim() } : {}),
    };
    if ((agentPairInput.provider || agentPairInput.model) && llmAvailability?.resolvePair) {
      const agentPair = llmAvailability.resolvePair(agentPairInput);
      const agentLabel = session.settings.agentRole || sessionAgentDef?.id || '';
      const pairLabel = `${agentPairInput.provider ?? '—'}/${agentPairInput.model ?? '—'}`;
      if (agentPair.failure) {
        return c.json({
          error: {
            code: 'MODEL_NOT_IN_CATALOG',
            message: messages.agentModelNotInCatalog
              ? messages.agentModelNotInCatalog(c, agentLabel, pairLabel)
              : `Модель агента «${agentLabel}» не найдена в каталоге (${pairLabel})`,
            details: { agent: agentLabel, ...agentPairInput },
          },
        }, 400);
      }
      const agentProvider = agentPair.provider ?? '';
      const agentModel = agentPair.model ?? '';
      if (agentProvider && llmAvailability.isProviderEnabled
        && llmAvailability.isProviderEnabled(agentProvider) === false) {
        return c.json({
          error: {
            code: 'PROVIDER_DISABLED',
            message: messages.providerDisabled(c, agentProvider),
            details: { provider: agentProvider },
          },
        }, 400);
      }
      if (agentProvider && agentModel && llmAvailability.isModelEnabled
        && llmAvailability.isModelEnabled(agentProvider, agentModel) === false) {
        return c.json({
          error: {
            code: 'MODEL_DISABLED',
            message: messages.modelDisabled(c, agentProvider, agentModel),
            details: { provider: agentProvider, model: agentModel },
          },
        }, 400);
      }
      // Пара агента разрешилась — она участвует и в проверке ACL (ниже).
      if (agentProvider && agentModel) {
        resolvedAgentPair = { provider: agentProvider, model: agentModel };
      }
    }
    // ACL модели: проверяются **обе** пары — сессии/тела и авторитетная пара
    // агента: та же проверка стоит в движке (шаг подготовки хода), поэтому
    // сообщение, которое ход всё равно отверг бы, не попадает в очередь.
    const modelAccessDenied = await ensureModelAccess(c, session, [
      { provider: effectiveProviderName, model: effectiveModelName },
      ...(resolvedAgentPair ? [resolvedAgentPair] : []),
    ]);
    if (modelAccessDenied) return modelAccessDenied;

    // ADR-156: модель-группа (балансир) — на приёме проверяем, что жив хоть
    // один вариант: иначе сообщение встало бы в очередь, а ход упал бы в
    // движке (тот же порядок, что у disabled/ACL-проверок выше). Явная пара
    // агента сильнее группы — при ней группа не проверяется и не применяется.
    const modelGroupId = resolvedAgentPair ? '' : (session.settings.modelGroup?.trim() ?? '');
    if (modelGroupId && deps.resolveModelGroupVariant) {
      const resolution = await deps.resolveModelGroupVariant({ groupId: modelGroupId, session });
      if (!resolution.ok) {
        return c.json({
          error: {
            code: 'MODEL_GROUP_EXHAUSTED',
            message: modelGroupExhaustedText(resolution),
            details: { group: resolution.groupId, reasons: resolution.reasons },
          },
        }, 409);
      }
    }
    // Доступ — у prefix-guard (единая точка истины): он учитывает владельца,
    // участника проекта и сквозной обзор ADMIN/LEAD. Здесь остаётся только
    // специфика тела запроса (проверка контента выше).

    // PROP-132: контекст терминала — необязательный блок вывода терминала,
    // который клиент присылает **вместе с вопросом** (`context`). Разбирается
    // здесь — до любой записи в историю/очередь: невалидный контекст = 400
    // без частичной доставки (ни контекста, ни вопроса).
    const rawContext = (body as { context?: unknown }).context;
    let contextMessage: Message | undefined;
    if (rawContext !== undefined && rawContext !== null) {
      const parsedContext = parseTerminalContext(rawContext);
      if (!parsedContext.ok) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.terminalContextInvalid?.(c, parsedContext.message)
              ?? parsedContext.message,
          },
        }, 400);
      }
      contextMessage = buildTerminalContextMessage(parsedContext.value);
    }
    // ADR-104: контекст нельзя вклинить перед interrupt-сообщением —
    // `orderSteerInjections` ставит класс `interrupt` первым, и контекст
    // оказался бы ПОСЛЕ вопроса (контракт — «контекст раньше вопроса»).
    if (contextMessage && mode === 'interrupt') {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: messages.terminalContextWithInterrupt?.(c)
            ?? 'Контекст терминала нельзя отправлять вместе с mode=interrupt',
        },
      }, 400);
    }

    // ADR-126 §2: `@user` — граница «агенту / пользователю». Первое
    // упоминание пользователя (среди доступных участников сессии/проекта) делит
    // сообщение: часть **до** него — агенту (обычная очередь, ход), часть
    // **от** него — пользователю (сообщение в историю + уведомление, ход **не**
    // запускается).
    const mentionSplit = await resolveSessionUserMentions(session, rawContent, body, deps);
    if (mentionSplit.malformed) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.invalidMentions?.(c) ?? 'Некорректное поле mentions',
          },
        },
        400,
      );
    }
    if (mentionSplit.invalidUserIds.length > 0) {
      // Недоступный/неизвестный пользователь — 400 **до** отправки, без
      // частичной доставки (ADR-126 §2 п. 4).
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.unknownMentionUsers?.(c, mentionSplit.invalidUserIds)
              ?? `Недоступные пользователи: ${mentionSplit.invalidUserIds.join(', ')}`,
            details: { user_ids: mentionSplit.invalidUserIds },
          },
        },
        400,
      );
    }
    // Агентская часть сообщения (до первого `@user`); пусто — агент не
    // запускается вовсе (ADR-126 §2 п. 1).
    let content = mentionSplit.agentText;
    // Пользовательский хвост (от первого `@user` до конца) — `undefined`, если
    // упоминания пользователя в сообщении нет.
    const userDirectedText = mentionSplit.userText;

    // ADR-126 §2: `@file` — только в агентской части. Файл читается внутри
    // workspace сессии; бинарь/вне периметра/слишком большой — 400, без
    // частичной доставки. Блок добавляется **после** сниппетов, чтобы тело
    // файла не было повторно разобрано как `#`-сниппет.
    const originalAgentText = content;
    let fileMentions: string[] | undefined;
    let fileBlocks = '';
    if (content && !content.trimStart().startsWith('/')) {
      const fileWorkspace = await resolveSessionWorkspace(session);
      const fileResult = await resolveFileMentions(content, fileWorkspace);
      if (fileResult.invalid.length > 0) {
        const paths = fileResult.invalid.map((item) => item.path);
        const reasons = fileResult.invalid.map((item) => item.reason);
        return c.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: messages.invalidFileMentions?.(c, paths, reasons)
                ?? `Не удалось прочитать файлы: ${paths.join(', ')}`,
              details: { files: fileResult.invalid },
            },
          },
          400,
        );
      }
      fileMentions = fileResult.files.length > 0 ? fileResult.files : undefined;
      fileBlocks = fileResult.text.slice(originalAgentText.length);
    }

    // ADR-126 §6 / ADR-153 §2: ссылки на секреты (`&имя`, `&имя:ключ`) — тоже
    // только в **агентской** части (user-directed хвост LLM не видит, и
    // подставлять в него секреты незачем).
    //
    // Порядок: до раскрытия `#`-сниппетов — резолвятся только токены, набранные
    // человеком (тело сниппета не становится ссылкой на секрет по совпадению).
    // Каждая разрешённая ссылка заменяется адресом `⟦SYNTH_SECRET:…⟧` и
    // **всегда** пишется в `Session.obfuscationRefs` (ADR-153 §5 — индекс для
    // переименования, GC и чипов). Значение не читается: только метаданные и шов
    // `canUseSecret` (`purpose:'prompt-ref'`); аудит — `scope:'vault'`.
    let secretRefs: Array<{ name: string; scope: string; secretId: string; key?: string }>
      | undefined;
    if (deps.vaultSecrets && content && !content.trimStart().startsWith('/')) {
      const secretTokens = parseInput(content).secrets;
      if (secretTokens.length > 0) {
        const secretUserId = (await resolveUserId(c)) || '';
        const secretOwnerId = session.ownerId ?? session.userId ?? '';
        const secretActorUserId = secretUserId || secretOwnerId || LOCAL_USER_ID;
        // Роли — из опций (backend: из IdP); в standalone локальный владелец —
        // ADMIN инстанса (инвариант 19) — тот же дефолт, что у кэша значений
        // обфускации (`SecretValuesCache._principalOf`).
        const secretRoles = opts.resolveSecretRoles?.(c) ??
          (secretActorUserId === LOCAL_USER_ID ? ['ADMIN'] : []);
        const secretActor = (await resolveAuthor(c)) || secretActorUserId;
        try {
          const resolvedSecrets = await resolveSecretReferences({
            text: content,
            secrets: secretTokens,
            projectId: session.projectId ?? null,
            principal: { userId: secretActorUserId, roles: [...secretRoles] },
            repository: deps.vaultSecrets,
            // Право изменения проекта — тот же шов, что у `canUseSecret` в
            // кэше значений/MCP-пути (без него проектный секрет недоступен).
            canEditProject: async (projectId, userId) => {
              const project = deps.projectStore
                ? await deps.projectStore.load(projectId).catch(() => null)
                : null;
              if (!project) return false;
              if (opts.canEditProject) {
                return (await opts.canEditProject(c, project, userId)) === true;
              }
              return canEditProjectContent({ userId } as Session, project);
            },
            ...(deps.secretAuthority ? { authority: deps.secretAuthority } : {}),
            ...(deps.securityAudit
              ? { audit: { repository: deps.securityAudit, actor: secretActor } }
              : {}),
            // Точечная мутация метаданных (инвариант 2, ADR-144): ссылки
            // сливаются с уже известными сессии (идемпотентно).
            writeRefs: async (refs) => {
              await sessionManager.mutateMeta(sessionId, (meta) => {
                meta.obfuscationRefs = { ...(meta.obfuscationRefs ?? {}), ...refs };
              }, { touchUpdatedAt: false });
            },
          });
          content = resolvedSecrets.text;
          secretRefs = resolvedSecrets.resolved.length > 0
            ? resolvedSecrets.resolved.map((entry) => ({
                name: entry.name,
                scope: entry.scope,
                secretId: entry.secretId,
                ...(entry.key === null ? {} : { key: entry.key }),
              }))
            : undefined;
        } catch (err) {
          if (err instanceof SecretReferenceError) {
            return c.json(
              {
                error: {
                  code: err.code,
                  message: messages.secretReferenceDenied?.(c, err.code, err.secretName)
                    ?? err.message,
                  details: {
                    name: err.secretName,
                    ...(err.key === null ? {} : { key: err.key }),
                    ...(err.reason ? { reason: err.reason } : {}),
                  },
                },
              },
              400,
            );
          }
          throw err;
        }
      }
    }

    // ADR-126 §4: раскрытие `#`-сниппетов — на входе промпта, до очереди и до
    // LLM (один и тот же путь для CLI/гибрида/шлюзов). Раскрывается **только
    // пользовательский текст**: `/`-команда не разворачивается (иначе сниппет
    // стал бы скрытым каналом инъекции в шаблоны команд). Исходный текст в
    // историю не уходит — в `content`/`parts` идёт уже раскрытый (обфускация
    // ADR-036 применится к нему в `enqueueUserMessage`).
    //
    // ADR-126 §2: сниппеты раскрываются **только в агентской части**: в
    // user-directed хвосте `#`/`$` — обычный текст (хвост не должен случайно
    // раскрыть сниппет или вызвать скилл).
    let snippetExpansions: string[] | undefined;
    if (deps.snippetService && content && !content.trimStart().startsWith('/')) {
      const snippetUserId = (await resolveUserId(c)) || undefined;
      // Проектные сниппеты — всегда project.workspace (не worktree сессии):
      // уровень проекта, а не ветки; тот же каталог, что у редактора в панели.
      const projectWorkspace = await resolveProjectWorkspaceOnly(session);
      const expanded = await deps.snippetService.expandText(content, {
        ...(snippetUserId ? { userId: snippetUserId } : {}),
        ...(projectWorkspace ? { projectWorkspace } : {}),
      });
      if (expanded.text !== content && expanded.text.trim()) {
        content = expanded.text;
        snippetExpansions = expanded.applied;
      }
      // Диагностика — в лог, не клиенту: только код и имя сниппета (без
      // содержимого и без путей — ADR-126 §4 «Содержимое не логируется»).
      for (const diagnostic of expanded.diagnostics) {
        warning('ROUTES', `SNIPPET ${diagnostic.code}: ${diagnostic.snippet ?? '-'}`);
      }
    }
    if (fileBlocks) {
      content = `${content}${fileBlocks}`;
    }

    // Предохранитель контекстного окна (решение владельца): приём сообщения
    // **не создаёт** его и не начинает ход, если оценка промпта с учётом нового
    // текста больше лимита окна модели — `window − резерв под вывод` — и окно
    // известно из каталога (`context-fit.ts` → `orchestrator.checkContextFit`).
    //
    // База оценки — кэш занятости сессии (`contextTokens`, ADR-148 этап 5: то
    // же значение `estimatePromptTokens`, что считает движок), плюс символы
    // нового сообщения. История здесь не читается (ADR-148 этап 4).
    //
    // `allowOverContext: true` — человек принял риск осознанно: ход
    // принимается, но авторетраи у него отключены (`metadata.context_override`
    // → `QueueProcessor` + `retry_suppressed` в durable-записи причины).
    const allowOverContext = body.allowOverContext === true;
    if (!allowOverContext && content && typeof orchestrator.checkContextFit === 'function') {
      const fit = await orchestrator.checkContextFit({ session, incomingChars: content.length });
      if (!fit.ok) {
        return c.json({
          error: {
            code: fit.code,
            message: sm('session.context_window_exceeded', {
              estimated: String(fit.details.estimatedTokens),
              model: fit.details.model ?? effectiveModelName ?? '-',
              window: String(fit.details.windowTokens),
              needed: String(fit.details.allowLimit),
            }),
            details: fit.details,
          },
        }, 409);
      }
    }

    // ADR-115: вложения — пути объектов blob-хранилища (`attachments/<sha2>/<sha256>`),
    // полученные из `POST /sessions/:id/attachments`. Порядок частей: текст,
    // затем вложения. Неизвестный/невалидный путь — 400 с перечнем проблемных
    // (молча терять вложение нельзя: модель получила бы текст без картинки).
    const rawAttachments = (body as { attachments?: unknown }).attachments;
    const attachmentPaths = normalizeAttachmentPaths(rawAttachments);
    if (rawAttachments !== undefined && !attachmentPaths) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.invalidAttachments(c) } },
        400,
      );
    }
    const attachmentConfig = deps.attachments ? resolveAttachmentConfig() : undefined;
    if (attachmentPaths && attachmentPaths.length > 0) {
      if (!attachmentService || !attachmentConfig) {
        return c.json(
          { error: { code: 'VALIDATION_ERROR', message: messages.attachmentsUnavailable(c) } },
          400,
        );
      }
      if (!attachmentConfig.enabled) {
        return c.json(
          { error: { code: 'attachments_disabled', message: messages.attachmentsDisabled(c) } },
          400,
        );
      }
      if (attachmentPaths.length > attachmentConfig.maxFilesPerMessage) {
        return c.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: messages.attachmentsLimitExceeded(c, attachmentConfig.maxFilesPerMessage),
            },
          },
          400,
        );
      }
    }

    // Текст сообщения: агентская часть и пользовательский хвост — **разные**
    // сообщения (ADR-126 §2). Вложения принадлежат агентской части, если она
    // есть; сообщение, начинающееся с `@user`, получает вложения само.
    const agentParts: Part[] = content ? [{ id: generateStreamId(), type: 'text', data: content }] : [];
    const userDirectedParts: Part[] = userDirectedText
      ? [{ id: generateStreamId(), type: 'text', data: userDirectedText }]
      : [];
    const attachmentParts = content ? agentParts : userDirectedParts;
    if (attachmentPaths && attachmentPaths.length > 0 && attachmentService) {
      const broken: string[] = [];
      let addedBytes = 0;
      for (const blobPath of attachmentPaths) {
        const media = await attachmentService.buildMediaPart(blobPath);
        if (!media) {
          broken.push(blobPath);
          continue;
        }
        // ADR-115: семейство MIME могло быть выключено после загрузки
        // (runtime-настройка) — тогда вложение не уходит провайдеру.
        const modality = attachmentModalityOf(media.data.mime);
        if (modality && attachmentConfig?.modalities?.[modality] === false) {
          return c.json(
            {
              error: {
                code: 'UNSUPPORTED_MEDIA_TYPE',
                message: messages.attachmentsModalityDisabled(c, media.data.mime),
              },
            },
            415,
          );
        }
        attachmentParts.push(makeMediaPart(media.type, media.data));
        addedBytes += media.data.size;
      }
      if (broken.length > 0) {
        return c.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: messages.attachmentsInvalid(c, broken),
            },
          },
          400,
        );
      }
      // Квота сессии считается по частям сообщений (а не по ссылкам): она про
      // объём, который реально уйдёт провайдеру из этой сессии.
      const sessionLimit = attachmentConfig?.maxBytesPerSession;
      if (sessionLimit && addedBytes > 0) {
        // ADR-148 (этап 4): объём уже приложенного к сессии — агрегат порта
        // (в PostgreSQL — по JSONB-частям), а не обход истории в памяти.
        // `null` — сессии нет; роут её уже проверил выше, поэтому `null` — 0.
        const used = (await sessionManager.sumMediaBytes(sessionId)) ?? 0;
        if (used + addedBytes > sessionLimit) {
          return c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: messages.tooLarge(c) } }, 413);
        }
      }
    }

    // `content` — производная от частей: медиа-часть оставляет плейсхолдер
    // (`[image: name.png]`), иначе факт вложения теряется в строковых производных.
    // Маркер может прийти уже из композера (он вставляет его при прикреплении) —
    // тогда второй раз он не добавляется (appendMediaPlaceholders).
    const messageParts = agentParts;
    const messageContent = content
      ? appendMediaPlaceholders(content, agentParts)
      : '';
    const userDirectedContent = userDirectedText
      ? appendMediaPlaceholders(userDirectedText, userDirectedParts)
      : '';

    // ADR-118 §3: клиентский id нормализован выше (`normalizeClientMessageId`):
    // не строка, пустая строка или одни пробелы → серверный id (иначе сообщение
    // сохранилось бы с id `'   '` и разошлось с историей/событиями). Здесь id
    // уже проверен на повтор (`isMessageAccepted`) — он новый.
    const streamId = requestedMessageId || generateStreamId();
    const author = await resolveAuthor(c);
    // ADR-118 §4: отправитель (`userId` запроса) — адресат адресного события
    // `message.accepted`. Пустой — событие уходит в канал сессии (broadcast).
    const senderUserId = (await resolveUserId(c)) || '';
    // ADR-106 Ф4: принципал ввода фиксируется **при приёме ввода** (здесь —
    // на постановке в очередь). Не аутентифицирован → не задан → fallback
    // на владельца сессии (совместимость).
    // ADR-140 Ф2: вместе с принципалом фиксируется снимок групп пользователя
    // (гранты по группам применяются к этому снимку).
    const turnPrincipal = resolveUserPrincipal(await resolveUserId(c), [], resolveUserGroups(c));

    // ADR-104: идёт ли сейчас ход сессии — от этого зависит способ доставки
    // контекста терминала (вмешательство в ход или обычная очередь).
    const sessionTurnActive = isTurnActive(session, queueManager);
    const turnActive = !!content && mode !== 'queue' && sessionTurnActive;

    // ADR-111 §detach: пользователь вмешивается в **занятую** сессию — сначала
    // переводим блокирующие прогоны (`execute_shell` foreground / `task`) в фон,
    // иначе steer ждал бы завершения команды/саб-агента. Условие — активный ход
    // и режим вмешательства (`steer`/`interrupt`); текст не требуется —
    // прерывание без сообщения тоже вмешательство. Причина перевода —
    // `'message'`: текст результата сообщает модели, что сообщение
    // пользователя обработается следом. Сообщение в **очередь** (`queue`)
    // прогоны НЕ переводит: оно просто ждёт завершения хода. Пустой реестр —
    // no-op, ошибка перевода сообщение не блокирует (мастер-выключатель —
    // `background.enabled`, живой геттер оркестратора).
    const detachBeforeHandle = sessionTurnActive && mode !== 'queue';
    if (detachBeforeHandle) await detachBlockingRuns(sessionId);

    // PROP-132: контекст терминала доставляется **до** вопроса — он должен
    // попасть в историю раньше вопроса (порядок записи задаёт `ord`, ADR-118
    // §2), поэтому материализуется до постановки вопроса в очередь.
    let contextInSteer = false;
    if (contextMessage) {
      if (turnActive) {
        // Вмешательство в активный ход: контекст — **первым** в `steerInbox`
        // (вопрос встанет следом — порядок «контекст → вопрос»).
        const contextSteer = await enqueueSteerMessage(
          sessionManager, eventBus, sessionId, contextMessage, MAX_STEER_INJECTIONS_PER_TURN,
          (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
          { messageId: contextMessage.id },
        );
        if (!contextSteer.accepted) {
          return c.json({
            error: {
              code: STEERING_ERROR_CODES.limitExceeded,
              message: messages.steerLimitExceeded(c, MAX_STEER_INJECTIONS_PER_TURN),
            },
          }, 429);
        }
        contextInSteer = true;
      } else {
        // ADR-148 (этап 4): запись — точечная (`appendMessage`), а не
        // `addMessage` с полной перезагрузкой документа. Для событий хватает
        // записанного сообщения и сводки: `message.added` несёт одно сообщение
        // (`index` — позиция в истории = число записей до вставки: контекст
        // всегда идёт в конец), `session.updated` — сводка (без истории).
        const contextIndex = (await sessionManager.countMessages(sessionId)) ?? 0;
        const savedContext = await sessionManager
          .appendMessage(sessionId, contextMessage)
          .catch(() => null);
        if (!savedContext) {
          return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
        }
        // UI должен увидеть контекст сразу (инвариант 27): `message.added` +
        // `session.updated` — тот же путь, что у fallback-уведомления фонового
        // прогона (`engine/background/notify-parent.ts`).
        eventBus.publish(sessionId, 'message.added', {
          message: serializeMessage(savedContext, contextIndex),
          index: contextIndex,
        });
        const metaAfterContext = await sessionManager.getSessionMeta(sessionId);
        if (metaAfterContext) {
          eventBus.publish(sessionId, 'session.updated', serializeSession(metaAfterContext, SUMMARY_SERIALIZE_OPTS));
        }
      }
    }

    // ADR-118 §2: `ord` здесь **не** заказывается. Порядок записи в историю
    // задаёт порядок материализации: `ord` выдаёт порт в момент записи
    // (`appendMessage` → `prepareMessageForAppend`/`resolveOrd`), и счётчик
    // никогда не идёт назад. Приём в очередь не является записью: пока реплика
    // ждёт хода, шаги этого хода получают свои `ord` — предзаказ номера на
    // приёме приводил к инверсии (реплика вставала выше ответа, напечатанного
    // раньше неё). Признак «хвост текущего хода» — ссылка
    // `metadata.userDirectedFor` (ADR-126 §2), а не сравнение порядка.

    // `seq` — позиционный номер записи. Фактическое значение выдаёт **порт** в
    // момент материализации (`storage/message-write.ts`,
    // `prepareMessageForAppend`: `seq = max+1`), здесь число нужно только чтобы
    // объект `Message` был валиден (ADR-148 этап 4: вместо длины истории —
    // счётчик порта; `null` — сессии нет, а роут её уже проверил → 0).
    const messageCount = (await sessionManager.countMessages(sessionId)) ?? 0;

    const message: Message = {
      // ADR-118 §3: id сохранённого сообщения = id принятого (`streamId`:
      // клиентский `body.messageId` либо выданный сервером) — иначе `202`/события
      // и история разошлись бы, и клиент нарисовал бы вторую реплику.
      id: streamId,
      role: MessageRole.USER,
      seq: messageCount + 1,
      origin: 'local',
      parts: messageParts,
      content: messageContent,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author,
      agentRole: (body.agent as string | undefined) || session.settings.agentRole,
      provider: (body.provider as string | undefined) || session.settings.provider,
      model: (body.model as string | undefined) || session.settings.model,
      metadata: {
        ...stripServerOwnedMetadata(body.metadata),
        stream_id: streamId,
        // ADR-126 §4: какие сниппеты раскрылись (аддитивно, для диагностики).
        ...(snippetExpansions ? { snippetExpansions } : {}),
        // ADR-126 §2: какие `@file` прочитаны (аддитивно).
        ...(fileMentions ? { fileMentions } : {}),
        // ADR-126 §6 / ADR-153 §2: на какие записи vault ссылается сообщение
        // (аддитивно; адрес, без значения и без токена).
        ...(secretRefs ? { secretRefs } : {}),
        // Решение пользователя «отправить вопреки превышению окна»: ход идёт,
        // но без авторетраев (`QueueProcessor` по этому флагу), а в
        // durable-записи причины появляется `retry_suppressed`.
        ...(allowOverContext ? { context_override: true } : {}),
      },
    };

    // ADR-118 §3: идентификатор принятого сообщения — единый источник истины
    // (`message.id`). Тот же id уходит в HTTP-ответ `202`, в события
    // `message.accepted`/`message.enqueued` и в историю.
    const acceptedMessageId = message.id;

    // ADR-126 §2: user-directed хвост («@alice проверь») — сообщение
    // **человеку**, а не агенту. Оно попадает в историю сразу, публикует
    // `message.delivered` (ADR-118) и `message.mentioned` (ADR-126 §2 п. 7),
    // но **не** ставится в очередь, **не** попадает в `steerInbox` и **не**
    // запускает ход.
    const userMessageId = content ? generateStreamId() : acceptedMessageId;

    const persistUserDirected = async (): Promise<void> => {
      if (!userDirectedText) return;
      const userMessage: Message = {
        id: userMessageId,
        role: MessageRole.USER,
        // Порядковый номер — следующий за агентской частью (в истории сообщение
        // одно на запрос; seq у agent-части уже занят). Фактический `seq` выдаёт
        // порт при записи (`prepareMessageForAppend`).
        seq: messageCount + 2,
        // `ord` не заказываем: хвост — обычная запись истории, номер выдаёт порт
        // в момент записи (ADR-118 §2). Порядок пары «хвост/триггер» зависит от
        // порядка материализации и значения не имеет: принадлежность хвоста
        // ходу определяется ссылкой `metadata.userDirectedFor` (ниже).
        origin: 'local',
        parts: userDirectedParts,
        content: userDirectedContent,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        author,
        ...(turnPrincipal ? { principal: turnPrincipal } : {}),
        agentRole: (body.agent as string | undefined) || session.settings.agentRole,
        provider: (body.provider as string | undefined) || session.settings.provider,
        model: (body.model as string | undefined) || session.settings.model,
        // ADR-126 §2: упоминания пользователей (span'ы — в тексте хвоста).
        mentions: mentionSplit.mentions,
        metadata: {
          ...(body.metadata || {}),
          stream_id: userMessageId,
          // ADR-126 §2: признак user-directed сообщения (аддитивно).
          userDirected: true,
          // ADR-126 §2 (addendum): хвост относится к конкретному ходу — ссылка
          // на его триггер (агентскую часть того же запроса). По ней хвост
          // исключается из LLM-контекста **текущего** хода и попадает в
          // следующий; сравнение `ord` для этого не используется (номер теперь
          // выдаётся при записи и у хвоста он меньше — он записан раньше).
          // Ветка «сообщение целиком адресовано человеку» (`content` пуст)
          // хода не создаёт — ссылаться не на что.
          ...(content ? { userDirectedFor: acceptedMessageId } : {}),
        },
      };
      // Запись точечная (`appendMessage`): возвращает материализованную запись
      // — вместе с выданным портом `ord`, который и уходит в `message.delivered`
      // (ADR-118 §4). Полная перезагрузка документа здесь не нужна (ADR-148).
      const savedTail = await sessionManager.appendMessage(sessionId, userMessage);
      // ADR-118 §4: сообщение материализовано в истории — `message.delivered`
      // (канал сессии): id, `ord`, роль, автор и принципал.
      eventBus.publish(sessionId, 'message.delivered', {
        messageId: savedTail.id,
        ord: Number.isFinite(savedTail.ord) ? (savedTail.ord as number) : 0,
        role: savedTail.role,
        ...(savedTail.author ? { author: savedTail.author } : {}),
        ...(savedTail.principal ? { principal: savedTail.principal } : {}),
      });
      // ADR-126 §2 п. 7: уведомление и бейдж. Self-mention допускается,
      // но уведомление себе не отправляется (п. 4).
      const notifiedUserIds = mentionSplit.mentions
        .map((mention) => mention.id)
        .filter((userId) => userId !== senderUserId);
      eventBus.publish(sessionId, 'message.mentioned', {
        message_id: savedTail.id,
        user_ids: [...new Set(notifiedUserIds)],
        session_id: sessionId,
      });
    };

    // ADR-104: `steer` — вмешательство в активный ход (без прерывания
    // генерации), `interrupt` — прерывание текущей генерации с продолжением
    // хода. Если активного хода нет — ведём себя как обычная очередь
    // (сообщение начнёт новый ход).
    if (turnActive) {
      const interruptMode = mode === 'interrupt';
      const steerResult = await enqueueSteerMessage(
        sessionManager, eventBus, sessionId, message, MAX_STEER_INJECTIONS_PER_TURN,
        (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
        {
          interrupt: interruptMode,
          ...(turnPrincipal ? { principal: turnPrincipal } : {}),
          messageId: acceptedMessageId,
          ...(senderUserId ? { recipient: senderUserId } : {}),
        },
      );
      if (!steerResult.accepted) {
        // Вопрос не принят (лимит инъекций на ход) — контекст терминала из
        // `steerInbox` снимаем: без вопроса он остался бы в ходе один
        // (контракт — «контекст раньше вопроса»).
        if (contextInSteer && contextMessage) {
          await dropTerminalContextFromSteer(sessionManager, eventBus, sessionId, contextMessage);
        }
        return c.json({
          error: {
            code: STEERING_ERROR_CODES.limitExceeded,
            message: messages.steerLimitExceeded(c, MAX_STEER_INJECTIONS_PER_TURN),
          },
        }, 429);
      }
      // ADR-115: сообщение принято — фиксируем ссылки на объекты вложений
      // (по ним работает дедуп и GC; снимаются при удалении сообщения).
      await registerAttachmentRefs(deps.attachments?.blobRefs, message.id, messageParts);
      // ADR-126 §2: user-directed хвост не участвует во вмешательстве.
      await persistUserDirected();
      if (interruptMode) {
        // Прерываем текущую генерацию: ход НЕ завершается («Стоп» — отдельный
        // механизм, ADR-005) — обрывается только стрим, а сообщение
        // вплетается на ближайшей границе шага. Порядок важен: сообщение уже
        // в очереди инъекций, поэтому инъекция гарантированно попадёт в ход.
        const liveStreamId = session.currentStream?.streamId;
        if (liveStreamId) orchestrator.interrupt(liveStreamId);
      }
      // ADR-118 §3: контракт приёма — `202 {messageId, mode, position}`.
      // Вмешательство не занимает позицию в очереди (свой счётчик `steerCount`),
      // поэтому `position` — `null`.
      return c.json({
        messageId: acceptedMessageId,
        mode,
        position: null,
      }, 202);
    }

    // Дочерняя сессия саб-агента сюда не доходит: пользовательский ввод в
    // неё запрещён (403 `SUBAGENT_INPUT_BLOCKED` — проверка выше, до любой
    // записи). Служебная доставка (тул `task` с `delivery: steer|queue`,
    // `resume-subagent`, `recovery/retry`) идёт мимо этого роута — через
    // `sessionManager` напрямую.

    if (content) {
      // ADR-118 §3 (аддитивно): принятое сообщение — для снимка в ответе `202`.
      // Колбэк отдаёт объект **после** обфускации (ADR-036): реальных значений
      // секретов в нём нет, а раскрытые сниппеты и части-вложения — есть.
      let acceptedMessage: Message | undefined;
      let result: Awaited<ReturnType<typeof enqueueUserMessage>>;
      try {
        result = await enqueueUserMessage(
          sessionManager, eventBus, sessionId, message, queueManager, processMessage,
          (sid, msg) => orchestrator.obfuscateUserMessageForHistory(sid, msg),
          {
            ...(turnPrincipal ? { principal: turnPrincipal } : {}),
            messageId: acceptedMessageId,
            ...(senderUserId ? { recipient: senderUserId } : {}),
            ...(deps.budgetAdmission
              ? { admission: (sid: string, msg: Message) => deps.budgetAdmission!(sid, msg) }
              : {}),
            onAccepted: (accepted) => { acceptedMessage = accepted; },
          },
        );
      } catch (err) {
        // ADR-157: hard-лимит бюджета — отказ **до** постановки в очередь
        // (`details` плоские, без текста: текст собирает клиент).
        if (err instanceof BudgetExhaustedError) {
          return c.json({
            error: {
              code: err.code,
              message: err.message,
              details: err.details,
            },
          }, 429);
        }
        throw err;
      }

      if (!result) {
        // Очередь полна — вопрос не принят: контекст терминала откатываем
        // (в истории остался бы вывод терминала без вопроса, к которому он
        // относится).
        if (contextMessage) {
          await dropTerminalContextFromHistory(sessionManager, eventBus, sessionId, contextMessage);
        }
        return c.json({
          error: { code: 'QUEUE_FULL', message: messages.queueFull(c, 5) },
        }, 429);
      }

      // Сообщение принято в очередь занятой сессии — прогоны НЕ переводим:
      // оно просто ждёт завершения хода (ADR-111 §detach: detach — только по
      // вмешательству, `steer`/`interrupt`).

      // ADR-115: сообщение принято — фиксируем ссылки на объекты вложений.
      await registerAttachmentRefs(deps.attachments?.blobRefs, message.id, messageParts);

      // ADR-126 §2: user-directed хвост — в историю сразу (ход не ждёт его).
      await persistUserDirected();

      // ADR-118 §3: контракт приёма — **всегда** `202 {messageId, mode, position}`.
      // `text/event-stream` больше не возвращается: контракт приёма и контракт
      // наблюдения разведены (наблюдение за ходом — по шине событий, ADR-024).
      // Отмена соединения клиентом больше не рвёт наблюдение за ходом.
      //
      // Аддитивное поле `message` — снимок принятого сообщения (ADR-118 §3):
      // клиент вставляет реплику сразу в окончательном виде (раскрытые
      // сниппеты, части-вложения, метаданные), а не ждёт перечитывания истории
      // в конце хода. Значения секретов — по тому же правилу, что у
      // `GET /:id/messages` (решает `resolveCanRevealSecrets`).
      const canReveal = acceptedMessage
        ? await resolveCanRevealSecrets(c, session)
        : false;
      return c.json({
        messageId: acceptedMessageId,
        mode: 'queue',
        position: result.pendingMessages.length,
        ...(acceptedMessage
          ? { message: serializeEnqueuedMessage(acceptedMessage, { redactSecrets: !canReveal }) }
          : {}),
      }, 202);
    }

    // ADR-126 §2 п. 1: сообщение начинается с `@user` — агент не запускается
    // вовсе, создаётся только пользовательское сообщение. Ответ — тот же
    // контракт приёма (`202`), но без позиции в очереди.
    await registerAttachmentRefs(deps.attachments?.blobRefs, userMessageId, userDirectedParts);
    await persistUserDirected();
    return c.json({
      messageId: acceptedMessageId,
      mode: 'queue',
      position: null,
    }, 202);
  });

  app.get('/:id/messages', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Пагинация истории: `limit` (по умолчанию 200, максимум 500) и `before` —
    // исключающий **непрозрачный** курсор из `next_before` (сообщения строго
    // старше указанного; это значение ключа, не обязательно `seq`).
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_MESSAGES_LIMIT, MAX_MESSAGES_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const beforeRaw = c.req.query('before');
    let before: number | undefined;
    if (beforeRaw !== undefined && beforeRaw.trim() !== '') {
      const parsed = Number(beforeRaw);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'before должен быть целым неотрицательным числом' } }, 400);
      }
      before = parsed;
    }
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        // Параметры пагинации пробрасываются в удалённый мир. Ограничение:
        // старый удалённый сервер их игнорирует и отдаёт **всю** историю —
        // тогда нарезка по `seq`/`before`/`limit` делается локально (см.
        // `sliceRemoteMessages`), иначе клиент получил бы всю историю целиком.
        const remotePage = await remoteClient.getSessionMessages(toLocalId(id), { limit, before });
        const { page, hasMore, nextBefore } = sliceRemoteMessages(
          remotePage.messages,
          limit,
          before,
          remotePage.has_more,
          remotePage.next_before,
        );
        // session_id в ответе — ссылка на сущность: приводим к remote-ref.
        const sessionId = typeof remotePage.session_id === 'string'
          ? toRemoteRef(remotePage.session_id)
          : toRemoteRef(toLocalId(id));
        return c.json({
          messages: page,
          session_id: sessionId,
          has_more: hasMore,
          next_before: nextBefore,
        });
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 этап 2: страница истории — операция порта (`getMessagesPage`), а не
    // нарезка полного документа: метаданные + страница прямо из таблицы
    // (PostgreSQL) либо фоллбек на прежний путь (file/memory/remote).
    const meta = await sessionManager.getSessionMeta(id);
    if (!meta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const messagesDenied = serviceProjectProjection(c, meta.projectId);
    if (messagesDenied) return messagesDenied;
    const pageResult = await sessionManager.getMessagesPage(id, { limit, ...(before !== undefined ? { before } : {}) });
    if (!pageResult) {
      // Сессию удалили между чтениями — тот же ответ, что и выше.
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    let page = pageResult;
    // История могла остаться с незафинализированным шагом (`status: 'streaming'`):
    // UI принимает такое сообщение за живой ход (индикатор «идёт», «Стоп»,
    // запись «прилипает» к концу ленты). Ремонт — только при отсутствии активного
    // стрима, идемпотентно; сбой не должен ломать чтение.
    //
    // Это **узкий** путь: ремонт правит историю и требует полного документа,
    // поэтому выполняется лишь когда черновик реально попал в отдаваемую
    // страницу (незавершённый шаг — последнее/почти последнее сообщение
    // истории, т.е. он в хвосте первой страницы). Нет черновика в странице —
    // полной загрузки не происходит вовсе.
    if (!meta.currentStream && page.messages.some(isStaleStreamingDraft)) {
      try {
        const repaired = await sessionManager.repairStaleStreamingMessages(id);
        // Ремонт вернул свежий документ — страницу берём уже из него.
        if (repaired.session) page = selectMessagePage(repaired.session.messages, limit, before);
      } catch { /* best-effort */ }
    }
    // ADR-036: тот же носитель секретов, что и в `GET /:id` — право раскрытия
    // то же (решается в одной точке — `resolveCanRevealSecrets`); метаданных
    // сессии для решения достаточно (`ownerId`/`userId`).
    const canReveal = await resolveCanRevealSecrets(c, meta);
    return c.json({
      // `index` — позиция в **полной** истории (не в странице): клиент
      // склеивает страницы по нему.
      messages: page.messages.map((m, i) => serializeMessage(m, page.startIndex + i, { redactSecrets: !canReveal })),
      session_id: meta.id,
      has_more: page.hasMore,
      next_before: page.nextBefore,
    });
  });

  // GET /:id/messages/:messageId — одно сообщение истории (целевая загрузка).
  app.get('/:id/messages/:messageId', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    const messageId = c.req.param('messageId');
    // Гибрид: сообщение ищется в истории своей сессии; его id не префиксуется.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.getSessionMessage(localId, messageId),
    );
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const messagesDenied = serviceProjectProjection(c, session.projectId);
    if (messagesDenied) return messagesDenied;
    const index = session.messages.findIndex((m) => m.id === messageId);
    if (index < 0) {
      return c.json(
        { error: { code: 'MESSAGE_NOT_FOUND', message: messages.messageNotFound(c) } },
        404,
      );
    }
    // ADR-036: то же право раскрытия секретов, что у списка (одна точка —
    // `resolveCanRevealSecrets`), DTO — как у элемента `GET /:id/messages`.
    const canReveal = await resolveCanRevealSecrets(c, session);
    return c.json(serializeMessage(session.messages[index]!, index, { redactSecrets: !canReveal }));
  });

  app.post('/:id/clear', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: очистка истории — операция сессии её мира; ответ — её DTO.
    const cleared = await forwardRemoteSession(
      c, id, (client, localId) => client.clearSession(localId),
      (result) => toRemote(result as Record<string, unknown>),
    );
    if (cleared) return cleared;
    const existing = await sessionManager.getSession(id);
    if (!existing) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Правка — точечная (`mutateHistory`): свежий документ читается под локом
    // порта, поэтому конкурентная правка/дозапись сообщений не затирается
    // снимком clear (lost update). `updatedAt` двигается (паритет с
    // `withLock`+`updateSession`).
    const clearedResult = await sessionManager.mutateHistory(id, (s) => {
      s.messages = s.messages.filter((m) => m.pinned);
      s.pendingMessages = [];
      s.inputTokens = 0;
      s.outputTokens = 0;
      s.totalTokens = 0;
      s.inputCost = 0;
      s.outputCost = 0;
      s.cacheReadCost = 0;
      s.cacheWriteCost = 0;
    });
    if (!clearedResult.ok) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Точечный ответ — сводка **после** мутации (история уже очищена).
    const session = (await sessionManager.getSession(id)) ?? existing;
    // ADR-118 §4: история очищена (кроме закреплённых) — другие клиенты
    // перечитывают ленту; очередь сброшена (`pendingMessages = []`).
    eventBus.publish(id, 'session.messages.cleared', { session_id: id });
    publishQueueState(eventBus, id, { pendingCount: 0, steerCount: 0, items: [] });
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(session, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
    );
  });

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
  app.post('/:id/abort', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // `?wait=1` — дождаться «после»-фазы (прежний контракт ответа).
    const wait = c.req.query('wait') === '1';
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const result = await remoteClient.abortSession(toLocalId(id));
        // Удалённая сторона отвечает тем же контрактом: новое ядро —
        // `{status:'aborting'}` (ответ до «после»-фазы), старое — `{status:'aborted'}`.
        const aborting = (result as { status?: unknown } | null)?.status === 'aborting';
        return c.json(result, aborting ? 202 : 200);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Семантика «Стоп» (флаг отмены, отмена стрима, остановка процессора, снятие
    // инъекций) — единая реализация `sessions/turn-abort.ts`: тот же путь
    // использует инстансный тул `synth_session_stop` (ADR-092), чтобы правила
    // не разошлись между HTTP и чатом.
    const result = await abortSessionTurn({
      sessionManager,
      orchestrator,
      queueManager,
      eventBus: deps.eventBus,
    }, id, session, wait ? undefined : {
      // «После»-фаза — вне ответа и вне запроса: `setTimeout(…, 0)` гарантирует,
      // что ответ уже сформирован и отдан, а сбой записи (уже перехваченный
      // внутри) не может превратиться в 500.
      defer: (run) => { setTimeout(() => { void run(); }, 0); },
    });

    // ADR-102: мера `activity.aborts` — на осях `user`/`project` сессии.
    void analytics?.recordActivity('aborts', sessionAxes(session));

    if (!wait) return c.json({ status: 'aborting' }, 202);
    return c.json({
      status: 'aborted',
      was_running: result?.wasRunning ?? false,
      processor_stopped: result?.processorStopped ?? false,
      queue_stopped: result?.queueStopped ?? false,
      pending: result?.pending ?? 0,
    });
  });

  // POST /api/v2/sessions/:id/view — серверная метка «исход последнего хода
  // просмотрен» (ADR-118 §1).
  //
  // Зачем: цвет названия сессии (жёлтый `warning` = «активность прекратилась,
  // исход не просмотрен», зелёный `success` = «работы завершены») снимается
  // меткой «просмотрено». Локальная метка (`ackedTurnKey` в notificationStore)
  // живёт per-browser — на другом устройстве/в другом браузере цвет не снимался.
  // Серверная метка (`status.viewedTurnKey`, durable, пишется точечной мутацией
  // меты как `lastTurn`) делает «просмотрено» видимым у ВСЕХ клиентов: событие
  // `session.updated` со сводкой разносит поле до дерева без перезагрузки.
  //
  // Идемпотентно: ключ текущего исхода уже равен `status.viewedTurnKey` — 200
  // без записи и события. Исхода нет (ход ни разу не завершался) — 200
  // `{viewed_turn_key: null}`, отмечать нечего. Сессии нет — 404, нет доступа —
  // 403 (граничный prefix-guard; вид доступа принудительно `read` — см.
  // `forceReadAccess` в `session-access-guard.ts`).
  //
  // Старый сервер без эндпоинта отвечает 404 — клиент трактует как «метка не
  // записана» (локальная метка остаётся быстрым предпутём и фолбэком).
  app.post('/:id/view', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: у удалённой сессии локальной записи нет (метка живёт на
    // удалённой стороне). 404 — клиент no-op, локальная метка работает.
    if (hasRemoteGetter && isRemoteRef(id)) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const viewedTurnKey = lastTurnKeyOf(session.status.lastTurn);
    // Исхода нет — отмечать нечего (и ключа для сравнения нет).
    if (viewedTurnKey === null) {
      return c.json({ viewed_turn_key: null });
    }
    if (session.status.viewedTurnKey === viewedTurnKey) {
      // Уже отмечено: ни записи, ни события (идемпотентность).
      return c.json({ viewed_turn_key: viewedTurnKey });
    }
    const result = await sessionManager.mutateMeta(id, (meta) => {
      meta.status.viewedTurnKey = viewedTurnKey;
    }, { touchUpdatedAt: false });
    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const fresh = await sessionManager.getSessionMeta(id);
    if (fresh) {
      eventBus.publish(fresh.id, 'session.updated', serializeSession(fresh, SUMMARY_SERIALIZE_OPTS));
    }
    return c.json({ viewed_turn_key: viewedTurnKey });
  });

  // POST /api/v2/sessions/:id/dismiss-error — серверная метка «плашка ошибки
  // последнего хода снята человеком» (`status.dismissedErrorTurnKey`).
  //
  // Зачем: плашка финальной ошибки — **проекция** серверного `status.lastTurn`
  // (`outcome: 'error'` + повторяемая причина), поэтому её нельзя «убрать»
  // локально: она вернулась бы следующим рендером. Снять её может только смена
  // исхода, а в сценарии `POST /:id/recovery/retry` → `200
  // {status:'nothing_to_resume'}` сервер исход **не** меняет (повторять нечего:
  // у реплики нет `metadata.stream_id` либо причина неповторяема). Локальная
  // отметка клиента (`dismissedDurableErrorBySession`) жила per-browser — на
  // другом устройстве и после перезагрузки плашка появлялась снова, хотя
  // человек уже нажал «Повторить» и повторять было нечего.
  //
  // Почему ключ исхода, а не время/флаг: `turnKey` (`"<outcome>|<at>"`,
  // `lastTurnKeyOf`) — идентичность записи. Новый исход последнего хода даёт
  // другой ключ, поэтому отметка перестаёт действовать **сама**: плашка снова
  // показывается («исчезла до смены исхода» — ровно нужный контракт). Булев флаг
  // пришлось бы сбрасывать отдельной точкой (и он терялся бы при рестарте), а
  // время клиента разъезжается с серверным `at` (часы, кэш ответа).
  //
  // Доступ — **чтение** сессии, а не запись: метка «человек снял плашку этого
  // исхода» — durable view-state, как `viewedTurnKey`, а не изменение
  // содержимого сессии. Отсюда же следствия:
  //  - `VIEWER` проекта (читатель) снимает плашку — иначе инвариант «любой
  //    клиент, открывший чат, гасит плашку у всех» не выполнялся бы;
  //  - **архивная** сессия разрешена (PROP-154, архив read-only): запрос не
  //    пишет историю/имя/проект, только метку просмотра — путь добавлен в
  //    `allowArchivedWrite` (проверка архива в guard'е идёт по HTTP-методу).
  //
  // Scope — «**или**»: `sessions:read` (паритет с `/view`: читатель снимает
  // плашку) **или** `sessions:prompt` (совместимость scoped-ключей: ключ с
  // правом на промпты уже умел слать сообщения в сессию и не должен получить
  // `403 SCOPE_REQUIRED` на снятии плашки её же ошибки; `requireScope`
  // поддерживает «хотя бы один из», `required.some`). RBAC-уровень при этом
  // решает граничный guard (`forceReadAccess` → вид доступа `read`), а не
  // scope'ы: ослабления доступа нет.
  //
  // Идемпотентно: ключ уже равен — 200 без записи и без события. Исхода нет
  // (ход ни разу не завершался) — 200 `{dismissed_turn_key: null}`, снимать
  // нечего. Сессии нет — 404, нет доступа на чтение — 403 (граничный
  // prefix-guard; вид доступа принудительно `read` — см. `forceReadAccess`).
  //
  // Гибрид: метка живёт на стороне владельца данных — `remote:`-сессия
  // форвардится на её backend (как `recovery/retry`). Старый удалённый сервер
  // без эндпоинта ответит 404 — клиент трактует это как «метка не записана»
  // (остаётся локальная отметка `dismissDurableError`); новый пишет метку у
  // владельца данных, и она видна всем клиентам его мира.
  //
  // Старый локальный сервер без эндпоинта отвечает 404 — та же трактовка.
  app.post('/:id/dismiss-error', auth.requireAuth, scoped('sessions:read', 'sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: запись метки — на стороне владельца данных (форвард).
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.dismissSessionError(localId), undefined, 200,
    );
    if (forwarded) return forwarded;
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const dismissedTurnKey = lastTurnKeyOf(session.status.lastTurn);
    // Исхода нет — снимать нечего (и сравнивать не с чем).
    if (dismissedTurnKey === null) {
      return c.json({ dismissed_turn_key: null });
    }
    if (session.status.dismissedErrorTurnKey === dismissedTurnKey) {
      // Уже снято этим исходом: ни записи, ни события (идемпотентность).
      return c.json({ dismissed_turn_key: dismissedTurnKey });
    }
    const result = await sessionManager.mutateMeta(id, (meta) => {
      meta.status.dismissedErrorTurnKey = dismissedTurnKey;
    }, { touchUpdatedAt: false });
    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Сводка без истории (инвариант 27): отметка доезжает до всех клиентов
    // одним швом `publishSessionSummary`, а не копией ритуала по месту.
    await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry });
    return c.json({ dismissed_turn_key: dismissedTurnKey });
  });

  // POST /api/v2/sessions/:id/permissions/:approvalId — ответ на запрос
  // подтверждения **по HTTP** (ADR-029/ADR-106 Ф3).
  //
  // Зачем: WS-кадр `permission_reply` существует только в WS-транспорте. Клиент
  // на SSE/HTTP (фоллбек после падения WS) не мог ответить вовсе — запрос висел
  // до ask-таймаута. Семантика та же, что у WS: `allow|deny` проходят через
  // реестр подтверждений (ответ принимает носитель покрывающего гранта), `hold`
  // («остановить таймер») реестр не трогает.
  //
  // Тело: `{action: 'allow'|'deny'|'hold', once?: boolean, turn_id?: string,
  // digest?: string}`. Доступ — граничный prefix-guard (`/:id/*`, вид доступа
  // `write` из метода); в обработчике проверок нет (инвариант 16).
  app.post('/:id/permissions/:approvalId', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const approvalId = (c.req.param('approvalId') ?? '').trim();
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const rawAction = body?.action;
    const action = rawAction === 'allow' || rawAction === 'deny' || rawAction === 'hold'
      ? rawAction
      : undefined;
    if (!approvalId || !action) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.permissionInvalid(c) } },
        400,
      );
    }

    // Гибрид: ожидающий ask живёт на удалённом backend (`remote:<id>`) —
    // пересылаем решение туда (включая `hold`). Локальный `permission.replied`
    // не публикуется: событие/`session.updated` придёт по мосту.
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      const once = typeof body?.once === 'boolean' ? body.once : undefined;
      const turnId = typeof body?.turn_id === 'string' && body.turn_id.trim() !== ''
        ? body.turn_id
        : undefined;
      try {
        const res = await remoteClient.permissionReply(toLocalId(id), approvalId, {
          action,
          ...(once !== undefined ? { once } : {}),
          ...(turnId ? { turn_id: turnId } : {}),
          ...(typeof body?.digest === 'string' ? { digest: body.digest } : {}),
        });
        if (res.status >= 400) {
          return c.json(
            res.body ?? { error: { code: 'REMOTE_ERROR', message: 'Ошибка удалённого сервера' } },
            res.status as 400 | 401 | 403 | 404 | 409 | 500 | 502,
          );
        }
        return c.json(res.body ?? { status: 'ok', action });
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

    // ADR-029: вид ожидания — живое / уже закрытое в этом процессе /
    // восстановленное после рестарта инстанса (снимок из **хранилища
    // ожиданий**, а не из документа сессии).
    const resolution = orchestrator.resolvePendingApproval?.(session, approvalId);

    // Восстановленное ожидание (ADR-155, аддендум B2): живого waiter'а нет
    // (процесс, который его ждал, умер). Ответ **фиксирует durable-решение**
    // (`record.decision`) и не снимает запись: исполнение (или отказ) делает
    // резолвер начала хода — с исходным `tool_call_id`, ровно один раз.
    //
    // Почему не грант в сессии, как было раньше: грант покрывает любые будущие
    // вызовы инструмента, а человек одобрил конкретный; при этом запись
    // снималась и открытый `tool_call` закрывался tombstone'ом — одобренный
    // инструмент не исполнялся вовсе. Исход зависел от того, успел ли человек
    // ответить до старта хода.
    if (resolution?.kind === 'restored') {
      // «Остановить таймер» теперь осмыслен: запись живёт, а её срок считается
      // при перевзводе из `askedAt` + `timeoutMs`. Пауза пишется durable
      // (`timeoutMs: 0`), иначе ближайший ход снял бы ожидание по истёкшему сроку.
      if (action === 'hold') {
        const held = await orchestrator.holdPendingApproval?.(id, approvalId);
        if (!held) {
          return c.json(
            { error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } },
            404,
          );
        }
        eventBus.publish(id, 'permission.hold', { approval_id: approvalId, session_id: id });
        return c.json({ status: 'ok', action: 'hold', restored: true });
      }

      const decision = action === 'allow' ? 'allow' : 'deny';
      // Атрибуция решения: отвечающий — **аутентифицированный** принципал
      // (клиенту не доверяем). Сбой резолва не должен ломать ответ — атрибуция
      // необязательна.
      let decidedBy: string | undefined;
      try {
        const responder = await (opts.resolvePermissionResponder ?? defaultPermissionResponder)(c);
        decidedBy = responder?.id;
      } catch {
        decidedBy = undefined;
      }
      const once = typeof body?.once === 'boolean' ? body.once : undefined;
      const outcome = await orchestrator.answerRestoredApproval(session, approvalId, decision, {
        ...(decidedBy ? { decidedBy } : {}),
        // ADR-155 (аддендум B2): режим ответа — тоже durable-намерение. `once: false`
        // («Разрешить в сессии») после восстановления даёт грант **после** исполнения;
        // без проброса из тела запроса намерение терялось и правило не писалось.
        ...(once !== undefined ? { once } : {}),
      });

      // Legacy-запись (без `callId`, опубликована до B2): связки «ожидание ↔
      // вызов» нет — доигрывать нечего. Остаётся прежнее поведение: `allow`
      // применяется как **грант в сессии** (единственный способ разблокировать
      // повторный вызов), `deny` просто снимает ожидание.
      if (outcome.kind === 'legacy') {
        if (decision === 'allow') {
          // ADR-029: грант считается по **той же** схеме, что у живой ветки
          // («Разрешить в сессии»): структурная причина ask'а («виновник») берётся
          // из снимка ожидания (`record.trigger`) — только `params`/`askKind`.
          //
          // У старых записей (снимок без trigger'а) виновник неизвестен → для
          // `execute_shell` грант **не выдаётся** (fail-closed в оркестраторе:
          // паттерн «на всю команду» шире одобренного — для `rm -rf /srv/data`
          // это вечный `rm *`). Одобрение снимает вопрос, правило в сессию не
          // пишется. Для не-shell тулов поведение прежнее (грант по путям).
          const record = outcome.record;
          const trigger = record.trigger
            ? { params: record.trigger.params, askKind: record.trigger.askKind }
            : undefined;
          await orchestrator.grantSessionToolAllow(
            session,
            record.toolName,
            record.arguments ?? {},
            trigger,
          );
        }
        await orchestrator.clearPendingApproval?.(id, approvalId);
        eventBus.publish(id, 'permission.replied', {
          approval_id: approvalId,
          session_id: id,
          approved: decision === 'allow',
          action,
          restored: true,
          legacy: true,
        });
        return c.json({ status: 'ok', action });
      }

      if (outcome.kind === 'not_replayable') {
        // Связка есть, но открытого вызова в истории уже нет — исполнить
        // решение не на чем. Честный отказ, а не тихое «принято».
        eventBus.publish(id, 'permission.replied', {
          approval_id: approvalId,
          session_id: id,
          approved: false,
          action: 'deny',
          restored: true,
          reason: 'not_replayable',
        });
        return c.json({
          error: {
            code: 'APPROVAL_NOT_REPLAYABLE',
            message: (messages.permissionNotReplayable ?? DEFAULT_MESSAGES.permissionNotReplayable!)(c),
          },
        }, 409);
      }

      if (outcome.kind === 'not_recorded') {
        // Решение не сохранилось — «принято» отвечать нельзя: после рестарта
        // оно бы исчезло, а вызов закрылся бы tombstone'ом.
        return c.json({
          error: {
            code: 'APPROVAL_NOT_RECORDED',
            message: (messages.permissionNotRecorded ?? DEFAULT_MESSAGES.permissionNotRecorded!)(c),
          },
        }, 500);
      }

      // `deferred` — решение durable, исполнит ближайший ход; `already_decided` —
      // первое решение в силе (двойной клик/два клиента). Карточка снимается у
      // всех клиентов: `permission.replied` — тот же сигнал, что у живой ветки.
      const stored = outcome.record.decision ?? decision;
      eventBus.publish(id, 'permission.replied', {
        approval_id: approvalId,
        session_id: id,
        approved: stored === 'allow',
        action: stored,
        restored: true,
        ...(outcome.kind === 'deferred' ? { deferred: true } : { already_decided: true }),
      });
      return c.json({ status: 'ok', action: stored, deferred: outcome.kind === 'deferred' });
    }

    // «Остановить таймер»: авто-отклонение по таймауту снимается, запрос ждёт
    // ответа. Реестр не трогаем — привязка ещё нужна для ответа.
    if (action === 'hold') {
      eventBus.publish(id, 'permission.hold', { approval_id: approvalId, session_id: id });
      return c.json({ status: 'ok', action: 'hold' });
    }

    const approved = action === 'allow';
    const once = typeof body?.once === 'boolean' ? body.once : undefined;
    const turnId = typeof body?.turn_id === 'string' && body.turn_id.trim() !== ''
      ? body.turn_id
      : undefined;

    // Реестр не задан (слой Authority выключен/в shadow) — поведение прежнее:
    // ответ принимается по факту доступа к сессии.
    const registry = deps.approvalRegistry;
    if (!registry) {
      eventBus.publish(id, 'permission.replied', {
        approval_id: approvalId,
        session_id: id,
        approved,
        action,
        ...(once !== undefined ? { once } : {}),
        ...(turnId ? { turn_id: turnId } : {}),
      });
      return c.json({ status: 'ok', action });
    }

    // Принципал-отвечающий — **аутентифицированный** (клиенту не доверяем).
    const responder = await (opts.resolvePermissionResponder ?? defaultPermissionResponder)(c);
    const claim = await registry.claim(approvalId, id, responder, {
      ...(turnId ? { turnId } : {}),
      ...(typeof body?.digest === 'string' && body.digest !== '' ? { digest: body.digest } : {}),
    });
    if (!claim.ok) {
      // Отказ (нет гранта / повторный ответ / чужой ход): подтверждение не
      // принимается, действие не выполняется.
      eventBus.publish(id, 'permission.replied', {
        approval_id: approvalId,
        session_id: id,
        approved: false,
        action: 'deny',
        reason: claim.reason,
      });
      return c.json({
        error: {
          code: 'APPROVAL_DENIED',
          message: messages.permissionDenied(c, claim.reason),
          details: { reason: claim.reason },
        },
      }, 403);
    }
    eventBus.publish(id, 'permission.replied', {
      approval_id: approvalId,
      session_id: id,
      approved,
      action,
      ...(once !== undefined ? { once } : {}),
      // Привязка — из реестра (серверный источник истины).
      principal: responder,
      turn_id: claim.binding?.turnId,
      digest: claim.binding?.digest,
    });
    return c.json({ status: 'ok', action });
  });

  // GET /api/v2/sessions/:id/permissions — ожидающие ответа подтверждения
  // сессии (ADR-029).
  //
  // Зачем: запрос подтверждения (`permission.asked`) существует только как
  // live-событие — после перезагрузки страницы (или протухшей аутентификации)
  // клиент ничего не знает: карточка подтверждения пропадает, а инструмент
  // висит до ask-таймаута. Этот эндпоинт — источник истины для восстановления
  // карточки: тот же снимок запроса, что уходил в событии.
  //
  // Формат ответа — snake_case, как payload события `permission.asked`
  // (`approval_id`/`tool`/`arguments`/`reason`/`ask_timeout_ms`), чтобы клиент
  // переиспользовал разбор. Дополнительно `asked_at` (ISO-8601 — от него
  // клиент считает остаток таймера) и `held` (пользователь нажал «Остановить
  // таймер» — запрос живёт до ответа, таймер не ставится).
  //
  // Доступ — граничный prefix-guard (`/:id/*`, вид доступа `read` из метода);
  // в обработчике проверок нет (инвариант 16).
  app.get('/:id/permissions', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: ожидание живёт на стороне сессии — форвард на удалённый backend
    // (права/валидация — на удалённой стороне, как у прочих форвардов).
    const forwarded = await forwardRemoteSession(
      c,
      id,
      (client, localId) => client.listSessionPermissions(localId),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, permissions: Array.isArray(dto.permissions) ? dto.permissions : [] };
      },
    );
    if (forwarded) return forwarded;
    // ADR-029: живые ожидания (реестр в памяти процесса) + восстановленные
    // после рестарта инстанса (снимок из хранилища ожиданий; `restored: true`).
    const pending = orchestrator.listPendingApprovals(id);
    return c.json({ permissions: pending.map(toPendingPermissionDto) });
  });

  // POST /api/v2/sessions/:id/background — перевести идущие **блокирующие**
  // прогоны сессии в фон (ADR-111 §detach).
  //
  // Перевод односторонний: прогон продолжается уже как фоновый (свой
  // `AbortController`/`streamId`, публикация в родительский стрим отключена), а
  // блокирующее ожидание тула возвращает модели «переведено в фон». Доступ
  // проверяет граничный prefix-guard (`/:id/*`, вид доступа `write` из метода) —
  // в обработчике проверок нет (инвариант 16).
  app.post('/:id/background', auth.requireAuth, scoped('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: detach требует ЖИВОЙ хэндл прогона в этом процессе. Удалённая
    // сессия его не даёт (и маршрута у remote-клиента нет) — fail-closed, без
    // «тихого» ответа: иначе пользователь считал бы прогон переведённым.
    if (hasRemoteGetter && isRemoteRef(id)) {
      return c.json({
        error: {
          code: 'DETACH_UNSUPPORTED',
          message: (messages.detachUnsupported ?? DEFAULT_MESSAGES.detachUnsupported!)(c),
        },
      }, 400);
    }
    // ADR-148: detach работает с реестром живых прогонов — нужен только факт
    // существования сессии (метаданные).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }

    // Тело необязательно: `{type?: 'subagent'|'process'}`; нет тела/поля — все
    // блокирующие прогоны сессии.
    let type: ActiveRunKind | undefined;
    const raw = await c.req.text().catch(() => '');
    if (raw.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: (messages.detachInvalidType ?? DEFAULT_MESSAGES.detachInvalidType!)(c),
          },
        }, 400);
      }
      if (parsed !== null && typeof parsed === 'object' && 'type' in parsed) {
        const value = (parsed as { type?: unknown }).type;
        if (value !== undefined && value !== null) {
          if (value !== 'subagent' && value !== 'process') {
            return c.json({
              error: {
                code: 'VALIDATION_ERROR',
                message: (messages.detachInvalidType ?? DEFAULT_MESSAGES.detachInvalidType!)(c),
              },
            }, 400);
          }
          type = value;
        }
      }
    }

    const result = await orchestrator.activeRuns.detachAll(id, type ? { type } : {});
    // Пустой `detached` — штатный исход (нечего переводить), не ошибка.
    // `failed` не включаем пустым массивом, чтобы не менять контракт ответа.
    return c.json({
      sessionId: id,
      detached: result.detached,
      ...(result.failed.length > 0 ? { failed: result.failed } : {}),
    });
  });

  // POST /api/v2/sessions/:id/resume-subagent — возобновить прерванную/ошибочную
  // дочернюю сессию саб-агента (B2). Валидация + блокировка синхронно, прогон —
  // в фоне; итог resume пишется в родительскую сессию.
  //
  // ADR-149: тело необязательное — `{prompt?, model?, provider?}`: новые
  // указания (текст) и (необязательно) новая пара прогона ребёнка.
  app.post('/:id/resume-subagent', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Тело: пустое — «никаких указаний» (прежнее поведение).
    const rawBody = await c.req.text().catch(() => '');
    let resumeBody: SubagentResumeBody | null = {};
    if (rawBody.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'Некорректное тело запроса' },
        }, 400);
      }
      resumeBody = parseSubagentResumeBody(parsed);
      if (!resumeBody) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Поля prompt, model и provider должны быть строками',
          },
        }, 400);
      }
    }
    // Гибрид: прогон дочерней сессии живёт в процессе своего backend. Тело
    // уезжает как есть (старый сервер его игнорирует — совместимо); указаний
    // нет — запрос без тела (как раньше).
    const hasResumeBody = Object.keys(resumeBody).length > 0;
    const forwarded = await forwardRemoteSession(
      c,
      id,
      (client, localId) => (hasResumeBody
        ? client.resumeSubagent(localId, resumeBody)
        : client.resumeSubagent(localId)),
      undefined,
      202,
    );
    if (forwarded) return forwarded;
    // Продолжать нечего — новый прогон не запускается (см.
    // `subagentHasNothingToResume` — правило живёт в шве `continueWork`):
    // последний ход ребёнка **успешно** завершился.
    //
    // Этот роут — **внутренний адаптер транспорта** к тому же шву «Продолжить»
    // (`sessions/continue-work.ts`), что баннер очереди и «Повторить»: у него
    // две особенности, которых нет у основных входов, — необязательные указания
    // ребёнку (`prompt`/`model`/`provider`) и «только дочерняя сессия»
    // (у основной нет продолжения резюмом саб-агента — `400 NO_PARENT`).
    // Своих правил продолжения здесь нет — иначе они разъезжались бы с
    // кнопками (репорт владельца: две кнопки, два разных последствия).
    const resumeChildMeta = await sessionManager.getSessionMeta(id);
    if (!resumeChildMeta) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    try {
      // Не ребёнок — валидатор самого пути (`startSubagentResume`) откажет с
      // `NO_PARENT`/`NOT_FOUND` (прежние коды ответа не меняются).
      if (!isSubagentChildSession(resumeChildMeta)) {
        const result = await orchestrator.startSubagentResume(id, resumeBody);
        return c.json(result, 202);
      }
      const outcome = await continueWork(
        {
          sessionManager,
          queueManager,
          eventBus,
          processMessage,
          // Тело (указания ребёнку) передаётся только когда оно есть: пустой
          // объект неотличим от «никаких указаний», а лишний аргумент
          // раздувает контракт вызова.
          startSubagentResume: (childId, body) => (body
            ? orchestrator.startSubagentResume(childId, body)
            : orchestrator.startSubagentResume(childId)),
          replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
        },
        id,
        { intent: 'continue', continuation: resumeBody },
      );
      if (outcome.status === 'child_started') {
        return c.json({
          status: 'started',
          child_session_id: outcome.childSessionId,
          stream_id: outcome.streamId,
        }, 202);
      }
      return c.json({ status: 'nothing_to_resume' }, 200);
    } catch (err) {
      if (err instanceof SubagentResumeError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400 | 404 | 409);
      }
      return c.json({ error: { code: 'INTERNAL_ERROR', message: String(err) } }, 500);
    }
  });

  // POST /api/v2/sessions/:id/recovery/retry — ручной повтор восстановления
  // после терминализации (ADR-149).
  //
  // **Адаптер транспорта** к единому шву восстановления
  // (`sessions/continue-work.ts`, `intent:'retry'`): сброс бюджета попыток,
  // доигрывание открытых `task`-вызовов (ADR-155 п. 4/6), затем продолжение —
  // дочерняя сессия циклом саб-агента (`child_started`), основная — in-flight
  // ходом (`resumed`), упавшим ходом (`retried`) или очередью. Правила живут
  // в шве: у «Повторить» и «Продолжить» одна копия, иначе кнопки расходятся.
  //
  // Идемпотентность: сессия занята (идёт ход) → 409 `LOCKED`; восстанавливать
  // нечего → 200 `{status:'nothing_to_resume'}`. Занятость проверяется здесь:
  // у «Повторить» сброс бюджета ждал бы конца хода, в отличие от «Продолжить».
  //
  // Доступ — граничный prefix-guard (вид `write` из HTTP-метода); проверок
  // доступа в обработчике нет (инвариант 16).
  app.post('/:id/recovery/retry', auth.requireAuth, scoped('sessions:prompt'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: восстановление живёт на стороне владельца данных — форвард.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.retrySessionRecovery(localId), undefined, 202,
    );
    if (forwarded) return forwarded;
    // ADR-148: решению о повторе нужны `currentStream`/`status`/`parentId`/
    // `sessionOrigin`/`pendingMessages` — метаданные без истории.
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    // Занята — повтор невозможен (ход идёт; сброс счётчика ждал бы его конца).
    if (session.currentStream || session.status?.blocked || isTurnActive(session, queueManager)) {
      return c.json({
        error: {
          code: 'LOCKED',
          message: messages.recoveryLocked?.(c) ?? 'Сессия занята — повтор восстановления невозможен',
        },
      }, 409);
    }
    let outcome: Awaited<ReturnType<typeof continueWork>>;
    try {
      outcome = await continueWork(
        {
          sessionManager,
          queueManager,
          eventBus,
          processMessage,
          // Тело (указания ребёнку) передаётся только когда оно есть: пустой
          // объект неотличим от «никаких указаний», а лишний аргумент
          // раздувает контракт вызова.
          startSubagentResume: (childId, body) => (body
            ? orchestrator.startSubagentResume(childId, body)
            : orchestrator.startSubagentResume(childId)),
          replayOpenTaskCalls: (sessionId) => orchestrator.replayOpenTaskCalls(sessionId),
        },
        id,
        { intent: 'retry' },
      );
    } catch (err) {
      // Дочерняя сессия: валидация/запуск прогона — `startSubagentResume`.
      if (err instanceof SubagentResumeError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.httpStatus as 400 | 404 | 409);
      }
      return c.json({ error: { code: 'INTERNAL_ERROR', message: String(err) } }, 500);
    }
    switch (outcome.status) {
      case 'child_started':
        return c.json({
          status: 'started',
          child_session_id: outcome.childSessionId,
          stream_id: outcome.streamId,
        }, 202);
      case 'resumed':
        return c.json({ status: 'resumed', stream_id: outcome.streamId }, 202);
      case 'retried':
        return c.json({
          status: 'retried',
          message_id: outcome.messageId,
          stream_id: outcome.streamId,
        }, 202);
      case 'queued':
        return c.json({ status: 'queued' }, 202);
      default:
        return c.json({ status: 'nothing_to_resume' }, 200);
    }
  });

  app.post('/:id/summarize', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // ADR-119: профиль сжатия (`summarization` — итоги беседы, `compaction` —
    // рабочее состояние по коду/проекту). Тело или query; по умолчанию —
    // `summarization` (значение по умолчанию).
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawMode = typeof body.mode === 'string' && body.mode !== ''
      ? body.mode
      : (c.req.query('mode') ?? '');
    let mode: CompressionMode = 'summarization';
    if (rawMode !== '') {
      if (rawMode !== 'summarization' && rawMode !== 'compaction') {
        return c.json({ error: { code: 'VALIDATION_ERROR', message: 'mode должен быть "summarization" или "compaction"' } }, 400);
      }
      mode = rawMode;
    }
    if (hasRemoteGetter && isRemoteRef(id)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const result = await remoteClient.summarizeSession(toLocalId(id), mode);
        return c.json(result);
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
    if (!deps.contextOptimizer) {
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Context optimizer not configured' } }, 500);
    }
    if (!session.settings.provider || !session.settings.model) {
      return c.json({ error: { code: 'INVALID_REQUEST', message: 'No provider/model configured for session' } }, 400);
    }
    // Профиль задан явно — проверка по нему, а не по эффективному режиму
    // сессии: ручной запуск работает независимо от авто-стратегии (ADR-119).
    const canCompress = typeof deps.contextOptimizer.canCompress === 'function'
      ? deps.contextOptimizer.canCompress(session, mode)
      : deps.contextOptimizer.canSummarize(session);
    if (!canCompress) {
      return c.json({ error: { code: 'INVALID_REQUEST', message: 'No messages to compress (need at least one full turn before the tail)' } }, 400);
    }

    const streamId = generateStreamId();
    const sysMsg: Message = {
      id: streamId,
      role: MessageRole.SYSTEM,
      seq: 0,
      origin: 'local',
      parts: [{ id: generateStreamId(), type: 'text', data: '' }],
      content: '',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: await resolveAuthor(c),
      metadata: { type: 'summarization_request', reason: 'manual', mode, stream_id: streamId },
    };

    // ADR-106 Ф4: принципал инициатора (ручная суммаризация — ввод от
    // пользователя, а не системный ход).
    // ADR-140 Ф2: снимок групп пользователя — вместе с принципалом.
    const summarizerPrincipal = resolveUserPrincipal(await resolveUserId(c), [], resolveUserGroups(c));
    let result: Awaited<ReturnType<typeof enqueueUserMessage>>;
    try {
      result = await enqueueUserMessage(
        sessionManager, eventBus, session.id, sysMsg, queueManager, processMessage,
        undefined,
        {
          ...(summarizerPrincipal ? { principal: summarizerPrincipal } : {}),
          // ADR-157: ручная суммаризация — **LLM-ход** (движок зовёт модель через
          // `handleSummarization`), поэтому приём спрашивает тот же шов бюджета,
          // что и `POST /:id/prompt` (дефект аудита 0.14.0: суммаризация жгла
          // токены при исчерпанном hard-лимите). Отказ — до постановки в очередь.
          ...(deps.budgetAdmission
            ? { admission: (sid: string, msg: Message) => deps.budgetAdmission!(sid, msg) }
            : {}),
        },
      );
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        return c.json({
          error: { code: err.code, message: err.message, details: err.details },
        }, 429);
      }
      throw err;
    }
    if (!result) {
      return c.json({ error: { code: 'QUEUE_FULL', message: 'Queue is full' } }, 429);
    }
    return c.json({ status: 'enqueued', stream_id: streamId });
  });

  // POST /api/v2/sessions/:id/context/compact — ручная компактизация контекста.
  //
  // Служебная операция обслуживания («Сжать контекст» в плашке заполнения):
  // **сообщение не отправляется** и ход не начинается — в отличие от
  // `POST /:id/summarize` (там в очередь кладётся служебный запрос). Работа
  // идёт поверх того же `forceCompression`, что у overflow-восстановления
  // (`orchestrator.compactSessionContext`), — второго пути сжатия нет.
  //
  // Доступ — prefix-guard `/:id` (мутация: владелец/участник с правом
  // редактирования/ADMIN/LEAD). Ошибки сжатия — не 500: штатный ответ
  // `{compressed: false, reason}` (нечего сжимать, режим выключен, провайдер
  // недоступен).
  app.post('/:id/context/compact', chainMiddleware([auth.requireAuth, scoped('sessions:prompt')]), async (c) => {
    const id = c.req.param('id');
    // Гибрид: сжатие выполняет сторона сессии (у неё история и провайдер).
    // Контракт ответа — тот же (`{compressed, before_tokens?, after_tokens?,
    // reason?}`): роут есть только в новом ядре, старое ответит 404 —
    // ошибка удалённой стороны отдаётся как есть (`mapRemoteError`).
    const forwarded = await forwardRemoteSession(
      c, id,
      (client, localId) => client.request<unknown>(
        'POST',
        `/api/v2/sessions/${encodeURIComponent(localId)}/context/compact`,
      ),
    );
    if (forwarded) return forwarded;

    // ADR-157: ручная компактизация — тоже **LLM-ход** (`forceCompression`
    // зовёт модель), хотя сообщения в очередь не кладёт. Значит, шов бюджета
    // спрашивается здесь — до вызова сжатия: при исчерпанном hard-лимите
    // токены не тратятся, ответ — `429 BUDGET_EXHAUSTED` с плоскими `details`
    // (тот же отказ, что у `POST /:id/prompt`/`/:id/summarize`).
    if (deps.budgetAdmission) {
      const rejection = await deps.budgetAdmission(id);
      if (rejection) {
        const exhausted = rejection instanceof BudgetExhaustedError ? rejection : null;
        return c.json({
          error: {
            code: exhausted?.code ?? 'BUDGET_EXHAUSTED',
            message: rejection.message,
            ...(exhausted ? { details: exhausted.details } : {}),
          },
        }, 429);
      }
    }

    if (typeof orchestrator.compactSessionContext !== 'function') {
      // Минимальный оркестратор (тесты/иная сборка) — сервис сжатия недоступен,
      // но это не ошибка клиента: отвечаем штатной формой.
      return c.json({ compressed: false, reason: 'unavailable' });
    }

    const result = await orchestrator.compactSessionContext(id);
    return c.json(result);
  });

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

  app.post('/:id/fork', chainMiddleware([auth.requireAuth, ...forkMiddleware]), async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: форк — копия истории удалённого мира; ответ получает `remote:`.
    const forkedRemote = await forwardRemoteSession(
      c, id, (client, localId) => client.forkSession(localId, body as Record<string, unknown>),
      (result) => toRemote(result as Record<string, unknown>), 201,
    );
    if (forkedRemote) return forkedRemote;
    // PROP-154 (Ф4): в архивном проекте форк запрещён — ребёнок родился бы
    // активным в замороженном дереве (его file/shell/git-тулы писали бы в
    // архивный workspace). Проверка только для локального пути: `remote:`-ветка
    // выше — правила удалённого мира его же и проверяют.
    const forkSource = await sessionManager.getSessionMeta(id);
    if (forkSource) {
      const projectArchived = await ensureSessionProjectNotArchived(c, forkSource);
      if (projectArchived) return projectArchived;
    }
    const forkOptions: { messageId?: string; messageIndex?: number; title?: string; userId?: string; ownerId?: string } = {
      messageId: body.message_id ?? body.messageId,
      messageIndex: body.message_index ?? body.messageIndex,
      title: body.title,
    };
    if (forkWithOwner) {
      const owner = await resolveOwner(c);
      forkOptions.userId = owner;
      forkOptions.ownerId = owner;
    }
    const fork = await sessionManager.forkSession(id, forkOptions);
    // ADR-115: форк копирует сообщения (с вложениями) под новыми id — копия тоже
    // владелец объектов (`blob_refs`), иначе после удаления исходного сообщения
    // GC счёл бы объект сиротой, а форк показывал бы битую картинку.
    if (deps.attachments?.blobRefs) {
      const blobRefs = deps.attachments.blobRefs;
      for (const message of fork.messages) {
        await registerAttachmentRefs(blobRefs, message.id, message.parts);
      }
    }
    // См. POST /: подписка EventHub до publish (иначе session.fork.created теряется).
    await opts.onSessionForked?.(await resolveUserId(c), fork.id);
    eventBus.publish(fork.id, 'session.fork.created', serializeSession(fork, { agentRegistry }));
    // Точечный ответ — сводка без истории.
    // ADR-119: `context_usage` — занятость контекста «прямо сейчас».
    return c.json(
      serializeSession(fork, {
        agentRegistry,
        ...SUMMARY_SERIALIZE_OPTS,
        contextOptimizer: deps.contextOptimizer,
      }),
      201,
    );
  });

  /**
   * PROP-154 (Ф1–Ф3): право на **управление** сессией (архив, снятие архива,
   * отметка «завершена») — владелец сессии или сквозной доступ (ADMIN/LEAD).
   *
   * Один шов вместо копий проверки в каждом хендлере: копии уже начинали
   * расходиться, а пятый путь снова развёл бы правило (инвариант 16 — правило
   * на границе, но там только «доступ к ресурсу»; управление — его надстройка).
   * Возвращает готовый отказ 403 либо `null` — «можно».
   */
  const requireSessionManage = async (c: Context, session: Session): Promise<Response | null> => {
    const uid = await resolveUserId(c);
    if ((await opts.resolveElevated?.(c)) ?? false) return null;
    if (session.ownerId === uid || session.userId === uid) return null;
    return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  };

  // POST /api/v2/sessions/:id/archive — PROP-154 (Ф1): архив (read-only). Владелец/ADMIN/LEAD.
  // PROP-154 (Ф4): ручной архив — маркер каскада (`archivedByProject`) не ставится:
  // разархивация проекта не должна поднимать сессию, которую погасил человек.
  // `updated_at` при этом не двигается (менеджер: `touchUpdatedAt: false`).
  app.post('/:id/archive', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = await requireSessionManage(c, session);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
    if (!body.force) {
      const blockers = await opts.archivePreflight?.(id) ?? [];
      if (blockers.length > 0) {
        return c.json(
          {
            error: {
              code: 'ARCHIVE_BLOCKED',
              message: messages.archiveBlocked(c, blockers.map((b) => b.reason)),
              details: { reasons: blockers.map((b) => b.reason), blockers },
            },
          },
          409,
        );
      }
    }
    await sessionManager.archiveSession(id);
    // Инвариант 27: мутация видна другому клиенту — `session.updated` (сводка).
    // Хелпер сам читает свежие метаданные и публикует сводку (`SUMMARY_SERIALIZE_OPTS`,
    // без истории); DTO ответа — те же метаданные (нет — предварительное чтение).
    const meta = await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry }) ?? session;
    return c.json(serializeSession(meta, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }), 200);
  });

  // POST /api/v2/sessions/:id/unarchive — PROP-154 (Ф1): выход из архива (без preflight).
  // PROP-154 (Ф4): сессия архивного проекта не поднимается (`409 PROJECT_ARCHIVED`) —
  // каскад архивации проекта гасит его сессии целиком, и «одна активная запись в
  // замороженном проекте» — состояние, которого быть не должно. Сначала выход из
  // архива проекта, потом сессия.
  app.post('/:id/unarchive', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = await requireSessionManage(c, session);
    if (denied) return denied;
    const projectArchived = await ensureSessionProjectNotArchived(c, session);
    if (projectArchived) return projectArchived;
    // Идемпотентно: уже активная сессия остаётся активной (ответ — свежий DTO).
    // Мутация — в менеджере (`touchUpdatedAt: false`: служебная метка не двигает
    // сессию в дереве; маркер каскада снимается вместе с `archivedAt`).
    await sessionManager.unarchiveSession(id);
    const meta = await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry }) ?? session;
    return c.json(serializeSession(meta, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }), 200);
  });

  // POST /api/v2/sessions/:id/complete — PROP-154 (Ф3): отметка «сессия завершена».
  // Владелец/ADMIN/LEAD. Тело обязано нести boolean `completed` (нет ключа или
  // не boolean — 400: пустое тело не снимает отметку молча). `completed:true` —
  // только если все ToDo `completed` (пустой список — можно), иначе 409
  // `SESSION_NOT_COMPLETABLE`; снятие (`completed:false`) — всегда. Архивная
  // сессия — read-only (guard: `/:id/complete` не в whitelist → 409).
  app.post('/:id/complete', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const rawBody = await c.req.json().catch(() => undefined);
    const completedRaw = typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
      ? (rawBody as { completed?: unknown }).completed
      : undefined;
    if (typeof completedRaw !== 'boolean') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Поле completed должно быть boolean' } }, 400);
    }
    const completed = completedRaw;
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const denied = await requireSessionManage(c, session);
    if (denied) return denied;
    const uid = await resolveUserId(c);
    // `touchUpdatedAt: false` — отметка «завершена» служебная: она не должна
    // переставлять запись в дереве (сортировка по `updatedAt`), иначе снятие
    // галочки «оживляло» бы давно закрытую сессию наверху списка (PROP-154 Ф4).
    const result = await sessionManager.mutateMeta(id, (meta) => {
      if (completed) {
        const todos = meta.todos ?? [];
        const allDone = todos.length === 0 || todos.every((t) => t.status === 'completed');
        if (!allDone) return 'NOT_ALL_COMPLETED' as const;
        meta.completedAt = nowISO();
        meta.completedBy = uid;
      } else {
        meta.completedAt = undefined;
        meta.completedBy = undefined;
      }
      return 'OK' as const;
    }, { touchUpdatedAt: false, shouldWrite: (ok) => ok !== 'NOT_ALL_COMPLETED' });
    // Сессия исчезла между чтением и мутацией (TOCTOU) — для клиента это 404,
    // а не «не все ToDo выполнены» (409 — только про незакрытые пункты).
    if (!result.found) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    if (result.value === 'NOT_ALL_COMPLETED') {
      return c.json(
        { error: { code: 'SESSION_NOT_COMPLETABLE', message: 'Не все пункты ToDo выполнены' } },
        409,
      );
    }
    const meta = await publishSessionSummary(eventBus, sessionManager, id, { agentRegistry }) ?? session;
    return c.json(serializeSession(meta, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }), 200);
  });

  // POST /api/v2/sessions/:id/pin — PROP-154 (Ф2): закреп сессии у текущего пользователя.
  //
  // Публикация — **личный** канал (`user_settings.updated`), а не `session.updated`:
  // закреп — per-user факт, сама сессия не меняется (и сводка сессии чужим не нужна).
  // Общий публикатор — `userSettingsEventPublisher` (wire snake_case — ту же форму
  // читает UI); хелпер `publishSessionSummary` здесь не применим.
  app.post('/:id/pin', auth.requireAuth, async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Невалидное тело pin-запроса' } }, 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof (body as Record<string, unknown>).pinned !== 'boolean') {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Невалидное тело pin-запроса' } }, 400);
    }
    const userId = await resolveUserId(c);
    if (!userId) return c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
    if (!opts.userSettings) return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Per-user настройки недоступны' } }, 503);
    const service = new UserSettingsService({
      userSettings: opts.userSettings,
      publishUserEvent: userSettingsEventPublisher(deps.eventBus),
    });
    const settings = await service.togglePinnedSession(userId, c.req.param('id'), (body as Record<string, unknown>).pinned as boolean);
    // Ответ — wire-форма (snake_case), как у `GET/PUT /user-settings` и favorite.
    return c.json({ settings: docToWire(settings) }, 200);
  });

  /** Ссылка удалённой сессии: `sessionId`/`session_id` переписываются в `remote:`. */
  const toRemoteReference = (ref: unknown): unknown => {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return ref;
    const out = { ...(ref as Record<string, unknown>) };
    if (typeof out.sessionId === 'string') out.sessionId = toRemoteRef(out.sessionId);
    if (typeof out.session_id === 'string') out.session_id = toRemoteRef(out.session_id);
    return out;
  };

  // GET /api/v2/sessions/:id/references — список ссылок
  app.get('/:id/references', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    // Гибрид: ссылки — сущности своего мира; id сессий-источников → `remote:`.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.getSessionReferences(localId),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return {
          ...dto,
          references: Array.isArray(dto.references) ? dto.references.map(toRemoteReference) : [],
        };
      },
    );
    if (forwarded) return forwarded;
    // ADR-148: существование сессии — метаданные; список ссылок берётся
    // отдельным чтением (`getReferences`).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const refs = await sessionManager.getReferences(id);
    return c.json({ references: refs });
  });

  // POST /api/v2/sessions/:id/references — добавить ссылку
  app.post('/:id/references', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: `remote:`-сессия-источник уходит на её backend без префикса.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => {
        const outgoing = { ...(body as Record<string, unknown>) };
        if (typeof outgoing.source_session_id === 'string') outgoing.source_session_id = toLocalId(outgoing.source_session_id);
        if (typeof outgoing.sourceSessionId === 'string') outgoing.sourceSessionId = toLocalId(outgoing.sourceSessionId);
        return client.addSessionReference(localId, outgoing);
      },
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, ...(dto.reference ? { reference: toRemoteReference(dto.reference) } : {}) };
      },
      201,
    );
    if (forwarded) return forwarded;
    const sourceSessionId = body.source_session_id || body.sourceSessionId;
    if (!sourceSessionId) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'source_session_id is required' } }, 400);
    }
    // F-P1c: источник — чужой ресурс из ТЕЛА: доступ на чтение проверяется до
    // копирования (иначе merge читал бы любую сессию по id).
    const sourceDenied = await ensureSourceSessionAccess(
      c,
      sourceSessionId,
      (await resolveUserId(c)) || LOCAL_USER_ID,
    );
    if (sourceDenied) return sourceDenied;
    const ref = await sessionManager.addReference(id, sourceSessionId, {
      label: body.label,
      messageRange: body.message_range || body.messageRange,
      autoSummarize: body.auto_summarize ?? body.autoSummarize ?? false,
      position: body.position,
    });
    eventBus.publish(id, 'session.reference.added', { reference: ref });
    return c.json({ reference: ref }, 201);
  });

  // DELETE /api/v2/sessions/:id/references/:refSid — удалить ссылку
  app.delete('/:id/references/:refSid', auth.requireAuth, async (c) => {
    const id = c.req.param('id');
    const refSid = c.req.param('refSid');
    // Гибрид: id сессии-источника — удалённый, префикс снимается.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.removeSessionReference(localId, toLocalId(refSid)),
      undefined,
      204,
    );
    if (forwarded) return forwarded;
    await sessionManager.removeReference(id, refSid);
    eventBus.publish(id, 'session.reference.removed', { session_id: refSid });
    return c.body(null, 204);
  });

  // POST /api/v2/sessions/:id/messages/merge — копировать сообщения из другой сессии
  app.post('/:id/messages/merge', chainMiddleware([auth.requireAuth, ...mergeMiddleware]), async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: копирование идёт внутри мира целевой сессии; `remote:`-источник
    // передаётся без префикса.
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => {
        const outgoing = { ...(body as Record<string, unknown>) };
        if (typeof outgoing.source_session_id === 'string') outgoing.source_session_id = toLocalId(outgoing.source_session_id);
        if (typeof outgoing.sourceSessionId === 'string') outgoing.sourceSessionId = toLocalId(outgoing.sourceSessionId);
        return client.mergeSessionMessages(localId, outgoing);
      },
      undefined,
      201,
    );
    if (forwarded) return forwarded;
    const sourceSessionId = body.source_session_id || body.sourceSessionId;
    const sourceRange = body.source_range || body.sourceRange;
    const position = body.position || 'after';
    const anchorMessageId = body.anchor_message_id || body.anchorMessageId;
    const summarize = body.summarize || false;

    if (!sourceSessionId || !sourceRange || !Array.isArray(sourceRange) || sourceRange.length !== 2) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'source_session_id and source_range are required' } }, 400);
    }

    // F-P1c: копирование идёт из чужой сессии по id из ТЕЛА — доступ на чтение
    // источника проверяется до копирования.
    const sourceDenied = await ensureSourceSessionAccess(
      c,
      sourceSessionId as string,
      (await resolveUserId(c)) || LOCAL_USER_ID,
    );
    if (sourceDenied) return sourceDenied;

    const merged = await sessionManager.mergeMessages(id, sourceSessionId, {
      sourceRange: sourceRange as [number, number],
      position: position as 'after' | 'before',
      anchorMessageId,
      summarize,
    });

    // ADR-115: скопированные сообщения получают собственные ссылки на объекты
    // вложений (иначе GC мог бы удалить объект, на который смотрит копия).
    if (deps.attachments?.blobRefs) {
      const blobRefs = deps.attachments.blobRefs;
      for (const message of merged) {
        await registerAttachmentRefs(blobRefs, message.id, message.parts);
      }
    }

    eventBus.publish(id, 'session.messages.merged', {
      messages: merged.map((m, i) => serializeMessage(m, i)),
      source_session_id: sourceSessionId,
    });

    return c.json({ messages: merged.map((m, i) => serializeMessage(m, i)) }, 201);
  });

  // ===========================================================================
  // Этап 1 roadmap 0.13 (блок 3): вопросы пользователю (`ask_user`).
  //
  // Вопрос — персистентная запись сессии: агент задал вопрос и ждёт ответа.
  // Ответ приходит по `id` вопроса (`POST /:id/questions/:qid/answer`), поэтому
  // маршруты живут внутри фабрики сессий — под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет).
  //
  // Вид доступа выводится из HTTP-метода самим guard'ом:
  // - `GET /:id/questions` — **чтение** (владелец сессии, ADMIN/LEAD, участник
  //   проекта с правом чтения);
  // - `POST /:id/questions/:qid/answer|cancel` — **write** (владелец сессии,
  //   ADMIN/LEAD, участник проекта с правом изменения содержимого).
  //
  // Осознанное решение: ответ на вопрос отнесён к write-уровню, хотя сам
  // ответ не меняет проект — это действие **пользователя** в ходе сессии
  // (как `POST /:id/prompt`), поэтому VIEWER-участник проекта не отвечает.
  // ===========================================================================

  /** Статусы вопроса в фильтре `GET /:id/questions`. */
  const QUESTION_STATUSES: readonly QuestionStatus[] = ['pending', 'answered', 'cancelled'];
  /** Дефолтный лимит выборки вопросов. */
  const DEFAULT_QUESTIONS_LIMIT = 50;
  /** Верхняя граница лимита выборки вопросов. */
  const MAX_QUESTIONS_LIMIT = 200;

  /** Ответ 503 — сервис вопросов не подключён (сборка без подсистемы). */
  const questionsUnavailable = (c: Context) =>
    c.json({ error: { code: 'QUESTION_UNAVAILABLE', message: 'Вопросы пользователю недоступны' } }, 503);

  /** Вопрос удалённой сессии: `sessionId`/`session_id` → `remote:` (id вопроса — как есть). */
  const toRemoteQuestion = (question: unknown): unknown => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return question;
    const out = { ...(question as Record<string, unknown>) };
    if (typeof out.sessionId === 'string') out.sessionId = toRemoteRef(out.sessionId);
    if (typeof out.session_id === 'string') out.session_id = toRemoteRef(out.session_id);
    return out;
  };

  // GET /api/v2/sessions/:id/questions — вопросы сессии.
  app.get('/:id/questions', auth.requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    const status = c.req.query('status');
    const limitRaw = c.req.query('limit');
    // Гибрид: вопросы и их ожидание живут на стороне сессии; query — как есть
    // (валидацию делает удалённая сторона, локальная проверка ниже не меняется).
    const forwarded = await forwardRemoteSession(
      c, id, (client, localId) => client.listSessionQuestions(localId, {
        ...(status !== undefined ? { status } : {}),
        ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
      }),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return {
          ...dto,
          questions: Array.isArray(dto.questions) ? dto.questions.map(toRemoteQuestion) : [],
        };
      },
    );
    if (forwarded) return forwarded;
    const questionService = deps.questionService;
    if (!questionService) return questionsUnavailable(c);

    if (status !== undefined && !QUESTION_STATUSES.includes(status as QuestionStatus)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: `Недопустимый status: ${status}` },
      }, 400);
    }
    let limit = DEFAULT_QUESTIONS_LIMIT;
    if (limitRaw !== undefined) {
      const parsedLimit = Number(limitRaw);
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'limit должен быть положительным числом' },
        }, 400);
      }
      limit = Math.min(Math.floor(parsedLimit), MAX_QUESTIONS_LIMIT);
    }

    const questions = await questionService.list({
      sessionId: id,
      ...(status ? { status: status as QuestionStatus } : {}),
      limit,
    });
    return c.json({ questions });
  });

  // POST /api/v2/sessions/:id/questions/:qid/answer — ответ пользователя.
  app.post('/:id/questions/:qid/answer', auth.requireAuth, scoped('sessions:prompt'), async (c) => {
    const sessionId = c.req.param('id');
    const questionId = c.req.param('qid');
    const body = await c.req.json().catch(() => null);
    // Гибрид: ответ принимает сторона, где ждёт вопрос (до проверки сервиса —
    // иначе удалённая сессия получила бы 503).
    const forwarded = await forwardRemoteSession(
      c, sessionId,
      (client, localId) => client.answerSessionQuestion(localId, questionId, (body ?? {}) as Record<string, unknown>),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, ...(dto.question ? { question: toRemoteQuestion(dto.question) } : {}) };
      },
    );
    if (forwarded) return forwarded;
    const questionService = deps.questionService;
    if (!questionService) return questionsUnavailable(c);

    const parsed = questionAnswerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'answers должен быть массивом массивов строк' },
      }, 400);
    }

    // Вопрос другой сессии не виден — 404 (не 403: не выдаём факт существования).
    const record = await questionService.get(questionId);
    if (!record || record.sessionId !== sessionId) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
    }

    try {
      const answeredBy = await resolveUserId(c);
      const question = await questionService.answer(questionId, parsed.data.answers, answeredBy);
      // ADR-155 (аддендум B1): ответ сам ход не поднимает — его ждёт только живой
      // waiter. После рестарта ожидание могло быть перевзведено без хода (или не
      // перевзведено вовсе): если процессора нет и вызов `question` в истории
      // всё ещё открыт, поднимаем ход штатным funnel'ом очереди — иначе агент
      // никогда не узнает ответ. Сбой шва не превращает принятый ответ в 500.
      if (deps.resumeAfterQuestion) {
        try {
          await deps.resumeAfterQuestion(sessionId);
        } catch (err) {
          warning(
            'ROUTES',
            `продолжение хода после ответа на вопрос ${questionId} не запущено: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return c.json({ question });
    } catch (err) {
      if (err instanceof QuestionAlreadySettledError) {
        return c.json({
          error: { code: 'CONFLICT', message: 'Вопрос уже закрыт (отвечен или отменён)' },
        }, 409);
      }
      if (err instanceof QuestionInvalidAnswerError) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: `Некорректный ответ: ${err.reason}` },
        }, 400);
      }
      if (err instanceof QuestionNotFoundError) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
      }
      throw err;
    }
  });

  // POST /api/v2/sessions/:id/questions/:qid/cancel — отмена вопроса.
  app.post('/:id/questions/:qid/cancel', auth.requireAuth, scoped('sessions:prompt'), async (c) => {
    const sessionId = c.req.param('id');
    const questionId = c.req.param('qid');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: отмена — на стороне сессии (до проверки сервиса).
    const forwarded = await forwardRemoteSession(
      c, sessionId,
      (client, localId) => client.cancelSessionQuestion(localId, questionId, body as Record<string, unknown>),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, ...(dto.question ? { question: toRemoteQuestion(dto.question) } : {}) };
      },
    );
    if (forwarded) return forwarded;
    const questionService = deps.questionService;
    if (!questionService) return questionsUnavailable(c);

    const parsed = questionCancelSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'reason должен быть строкой' },
      }, 400);
    }

    const record = await questionService.get(questionId);
    if (!record || record.sessionId !== sessionId) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
    }

    try {
      const question = await questionService.cancel(
        questionId,
        parsed.data.reason ?? 'user',
        await resolveUserId(c),
      );
      return c.json({ question });
    } catch (err) {
      if (err instanceof QuestionAlreadySettledError) {
        return c.json({
          error: { code: 'CONFLICT', message: 'Вопрос уже закрыт (отвечен или отменён)' },
        }, 409);
      }
      if (err instanceof QuestionNotFoundError) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
      }
      throw err;
    }
  });

  return app;
}
