/**
 * HTTP-контур приёма сообщения сессии — `POST /:id/prompt` (ADR-118 §3,
 * ADR-104, ADR-115, ADR-126, ADR-143, ADR-148, ADR-156, ADR-157).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S10). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`) ровно на месте вырезанного блока, поэтому:
 * - цепочка обёрток не менялась: `chainMiddleware([auth.requireAuth,
 *   scoped('sessions:prompt'), ...promptMiddleware])` — состав и порядок те же
 *   (rate limiter бэкенда по-прежнему идёт после auth и scope-гейта);
 * - контракт приёма — **всегда** `202 {messageId, mode, position}` (+ аддитивный
 *   снимок `message`); `200`/`4xx`-ветки гибрида и `400`/`403`/`409`/`413`/`415`/
 *   `429` — дословно прежние (`VALIDATION_ERROR`, `SUBAGENT_INPUT_BLOCKED`,
 *   `PROVIDER_DISABLED`/`MODEL_DISABLED`/`MODEL_NOT_IN_CATALOG`, `MODEL_FORBIDDEN`,
 *   `MODEL_GROUP_EXHAUSTED`, `QUEUE_FULL`/`BUDGET_EXHAUSTED`/лимит инъекций);
 * - **очередь** не менялась: обычный приём — `enqueueUserMessage` (автостарт
 *   процессора и `202` дают она же, `QUEUE_FULL` — `null`), вмешательство в ход
 *   (`steer`/`interrupt`, ADR-104) — `enqueueSteerMessage`, идемпотентность по
 *   клиентскому `messageId` (`isMessageAccepted`), бюджет — ADR-157
 *   (`budgetAdmission`), detach блокирующих прогонов при вмешательстве —
 *   ADR-111 §detach (`detachBlockingRuns` фабрики);
 * - `source_session_id`/вложения/дедупликация — дословно: `source_session_id`
 *   приходит в `metadata` (ADR-118 §3, `stripServerOwnedMetadata`), вложения
 *   разворачиваются тем же `AttachmentService.buildMediaPart` с лимитами
 *   `attachments.maxFilesPerMessage`/`maxBytesPerSession` и учётом ссылок
 *   (`registerAttachmentRefs` → `blob_refs` для dedup/GC);
 * - `@user`-хвост (ADR-126 §2), `@file` (ADR-126 §2), `#`-сниппеты (ADR-126 §4),
 *   ссылки на секреты `&имя` (ADR-126 §6 / ADR-153 §2, адрес
 *   `⟦SYNTH_SECRET:…⟧` + `obfuscationRefs`), контекст терминала (PROP-132),
 *   предохранитель контекстного окна и `allowOverContext` — дословно;
 * - доступ — граничный prefix-guard сессий (инвариант 16), проекция service-key —
 *   `checkServiceProjectProjection`; проверок доступа в обработчике нет.
 *
 * Зависимости переданы явным объектом (`SessionPromptRoutesDeps`). Хелперы
 * роут-фабрики поделены по потребителям:
 * - **уехали вместе с роутом** (единственный потребитель — приём сообщения):
 *   `resolveSessionAgentDefinition`, `resolveSessionUserMentions`,
 *   `normalizeClientMessageId`, `isMessageAccepted`, `normalizeAttachmentPaths`,
 *   `dropTerminalContextFromSteer`, `dropTerminalContextFromHistory`
 *   (последний реэкспортируется из `routes/sessions.ts` — импорт тестов не
 *   менялся);
 * - **переданы явно** (у них есть другие потребители в фабрике сессий либо они
 *   замыкаются на её локальное состояние): `chainMiddleware` (короткое
 *   замыкание middleware — одна семантика на S7/S10), `resolveCanRevealSecrets`
 *   (правило раскрытия секретов одно на чтение сессии и приём),
 *   `ensureModelAccess` (ACL моделей — общий шов с `PATCH /:id` и созданием),
 *   `isTurnActive` (правило «ход идёт» — общее с «Стоп»/восстановлением),
 *   `detachBlockingRuns` (авто-detach ADR-111), `resolveSessionWorkspace` /
 *   `resolveProjectWorkspaceOnly` (рабочий каталог — общий с `@file`,
 *   скриптами и памятью), `resolveAttachmentConfig` / `attachmentService`
 *   (контур вложений собирается в фабрике — там же, где роуты загрузки),
 *   `registerAttachmentRefs` (учёт `blob_refs` — общий с S3/S4).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import {
  MessageRole,
  DEFAULT_STEER_MODE,
  MAX_STEER_INJECTIONS_PER_TURN,
  STEERING_ERROR_CODES,
  SUBAGENT_INPUT_BLOCKED_CODE,
  generateStreamId,
  isSteerMode,
  isSubagentChildSession,
  makeMediaPart,
  appendMediaPlaceholders,
  nowISO,
} from '@itphx/synth-shared';
import type {
  AgentDefinition,
  AttachmentsConfig,
  Message,
  Part,
  ProfileStore,
  Project,
  Session,
  SessionMeta,
} from '@itphx/synth-shared';
import { enqueueUserMessage, enqueueSteerMessage } from '../../index.js';
import type { ChatOrchestrator, QueueProcessorManager } from '../../index.js';
import {
  serializeEnqueuedMessage,
  serializeMessage,
  serializeSession,
  SUMMARY_SERIALIZE_OPTS,
} from '../serialize.js';
import { stripServerOwnedMetadata } from '../message-metadata.js';
// Инвариант 31 (проекция service-key): доступ к проекту сессии — до приёма сообщения.
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ScopeGuardFactory } from '../service-scope.js';
// Инвариант 7: id удалённых сущностей — `remote:` (запрос снимает префикс).
import { isRemoteRef, remoteErrorToHttp, toLocalId } from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import { resolveAgentRoleAlias } from '../../engine/agents/migrations.js';
import type { AgentRegistry } from '../../engine/agents/registry.js';
// ADR-157: отказ приёма по hard-бюджету (`429 BUDGET_EXHAUSTED`).
import { BudgetExhaustedError } from '../../budgets/types.js';
// ADR-156: модель-группы (балансиры) — текст отказа `model_group_exhausted`.
import { modelGroupExhaustedText } from '../../models/model-groups.js';
import type { ModelAccessOwnerSubject, ModelPairRef } from '../../models/model-access.js';
import { resolveUserPrincipal } from '../../engine/authority/principal.js';
import { deriveSessionParticipants } from '../../engine/authority/participants.js';
// ADR-126 §2: `@user` — граница «агенту / пользователю» (разбор упоминаний).
import {
  resolveMentionableUsers,
  resolveUserMentionSplit,
  validateExplicitMentions,
  type UserMentionSplit,
} from '../../engine/input-surface/user-mentions.js';
import { resolveFileMentions } from '../../engine/input-surface/file-mentions.js';
// ADR-126 §6 / ADR-153 §2: ссылки на секреты (`&имя`, `&имя:ключ`).
import {
  resolveSecretReferences,
  SecretReferenceError,
  type SecretReferenceErrorCode,
} from '../../engine/input-surface/secret-references.js';
import { parseInput } from '../../engine/input-surface/parser.js';
import { canEditProject as canEditProjectContent } from '../../engine/tools/project-access.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SnippetService } from '../../engine/snippets/service.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
// PROP-132: контекст терминала, приходящий с клиентом вместе с вопросом.
import {
  buildTerminalContextMessage,
  parseTerminalContext,
} from '../../engine/terminal/context-message.js';
import { warning } from '../../logger.js';
// ADR-041: строки движка — через ключи `shared/i18n` (не литералы).
import { t as sm, i18n as i18nMeta } from '../../engine/system-messages.js';
// Счётчики очереди и `queue.state` (откат контекста терминала из `steerInbox`).
import { publishQueueState, queueCounts } from '../../queue/processor.js';
// Инвариант 19: локальный пользователь standalone — `local` (канон — local-owner).
import { LOCAL_USER_ID } from '../local-owner.js';
// ADR-115: вложения сообщений — сервис (blob-хранилище + лимиты).
import { attachmentModalityOf, type AttachmentService } from '../../engine/attachments/service.js';
import type { AgentModelPairResolution } from '../../engine/orchestrator/routing.js';
import type { ModelGroupResolution } from '../../models/model-groups.js';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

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
 * Тексты ответов группы приёма сообщения (i18n инстанса, `SessionRouteMessages`).
 *
 * Обязательные — те, что в фабрике сессий были обязательными; опциональные
 * вызываются через `?.` и в обработчике имеют прежние inline-фоллбеки, поэтому
 * остаются опциональными (поведение то же).
 */
export interface SessionPromptRouteMessages {
  sessionNotFound: (c: Context) => string;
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
  /** Провайдер отключён администратором (400 `PROVIDER_DISABLED`). */
  providerDisabled: (c: Context, provider: string) => string;
  /** Модель отключена администратором (400 `MODEL_DISABLED`). */
  modelDisabled: (c: Context, provider: string, model: string) => string;
  /**
   * Пара модели **агента** не разрешилась по каталогу (400 `MODEL_NOT_IN_CATALOG`).
   * Не задано — прежний inline-фоллбек обработчика.
   */
  agentModelNotInCatalog?: (c: Context, agent: string, pair: string) => string;
  /** ADR-126 §2: `@user` недоступен/неизвестен (400 `VALIDATION_ERROR`). */
  unknownMentionUsers?: (c: Context, userIds: string[]) => string;
  /** ADR-126 §2: поле `mentions` в теле промпта невалидно по форме. */
  invalidMentions?: (c: Context) => string;
  /** ADR-126 §2: `@file` не разрешён/не прочитан (400 `VALIDATION_ERROR`). */
  invalidFileMentions?: (c: Context, paths: string[], reasons: string[]) => string;
  /** ADR-126 §6 / ADR-153 §2: ссылка на секрет (`&имя`) не разрешилась (400). */
  secretReferenceDenied?: (
    c: Context,
    code: SecretReferenceErrorCode,
    name: string,
  ) => string;
  /** PROP-132: поле `context` тела промпта невалидно (400 `VALIDATION_ERROR`). */
  terminalContextInvalid?: (c: Context, reason: string) => string;
  /** PROP-132: контекст терминала вместе с `mode=interrupt` (400). */
  terminalContextWithInterrupt?: (c: Context) => string;
  /** Пользовательский ввод в дочернюю сессию саб-агента запрещён (403). */
  subagentInputBlocked?: (c: Context) => string;
}

/** Зависимости контура приёма сообщения (узкий интерфейс группы). */
export interface SessionPromptRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  /**
   * Сборка цепочки middleware в один: Hono не принимает spread массива в
   * `app.post` (перегрузки — фиксированные кортежи). Функция — из фабрики
   * сессий, чтобы семантика короткого замыкания осталась одна.
   */
  chainMiddleware: (middlewares: Middleware[]) => Middleware;
  /** Доп. middleware приёма (`opts.promptMiddleware`: rate limiter бэкенда). */
  promptMiddleware: Middleware[];
  sessionManager: SessionManager;
  eventBus: EventBus;
  queueManager: QueueProcessorManager;
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>;
  orchestrator: ChatOrchestrator;
  /** Тексты ответов (i18n инстанса) — только ключи группы. */
  messages: SessionPromptRouteMessages;
  /** author пользовательских сообщений. Core — `local`; backend — username. */
  resolveAuthor: (c: Context) => string | Promise<string>;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
  /** ADR-140 Ф2: группы пользователя запроса (снимок claim'а IdP). */
  resolveUserGroups: (c: Context) => readonly string[] | undefined;
  /**
   * ADR-036: право раскрытия **значений** секретов в снимке принятого сообщения
   * (`202 {message}`) — то же правило, что у чтения сессии.
   */
  resolveCanRevealSecrets: (
    c: Context,
    session: Pick<Session, 'ownerId' | 'userId'>,
  ) => Promise<boolean>;
  /**
   * ACL моделей: общий шов фабрики сессий (`403 MODEL_FORBIDDEN` либо `null`).
   * Не задан — проверки нет (поведение прежних версий и герметичные тесты).
   */
  ensureModelAccess: (
    c: Context,
    subject: ModelAccessOwnerSubject,
    pairs: readonly ModelPairRef[],
  ) => Promise<Response | null>;
  /** ADR-104: идёт ли сейчас ход сессии — помощник фабрики (одна копия правила). */
  isTurnActive: (session: Pick<Session, 'id' | 'status'>, queueManager: QueueProcessorManager) => boolean;
  /**
   * ADR-111 §detach: авто-перевод блокирующих прогонов в фон при вмешательстве
   * пользователя (`steer`/`interrupt`). Ошибка перевода сообщение не блокирует.
   */
  detachBlockingRuns: (sessionId: string) => Promise<void>;
  /** ADR-126 §2: рабочий каталог сессии для `@file` (worktree либо workspace). */
  resolveSessionWorkspace: (
    session: Pick<Session, 'projectId' | 'worktree'>,
  ) => Promise<string | undefined>;
  /** ADR-126 §4: workspace **проекта** для проектных сниппетов. */
  resolveProjectWorkspaceOnly: (
    session: Pick<Session, 'projectId'>,
  ) => Promise<string | undefined>;
  /** ADR-115: настройки вложений (runtime-настройки применяются на каждый вызов). */
  resolveAttachmentConfig: () => AttachmentsConfig;
  /** ADR-115: сервис вложений. Не задан — контур вложений не подключён. */
  attachmentService?: AttachmentService;
  /** ADR-115: учёт ссылок сообщения на объекты вложений (`blob_refs`). */
  registerAttachmentRefs: (
    blobRefs: BlobRefRepository | undefined,
    messageId: string,
    parts: Part[],
  ) => Promise<void>;
  /**
   * ADR-115: контур вложений фабрики. Нужен только для `blobRefs` (учёт
   * ссылок); `undefined` — контур не подключён (вложения дадут 400).
   */
  attachments?: { blobRefs?: BlobRefRepository };
  /** Хранилище проектов (`@file`-контекст упоминаний, `canEditProject`). */
  projectStore?: ProjectStoreLike;
  /** Профили пользователей (имена участников `@user`). */
  profilesStore?: ProfileStore;
  /**
   * Проверка доступности пары провайдер/модель **до** постановки в очередь.
   * Не задана — проверка выключена (обратная совместимость и герметичные тесты).
   */
  llmAvailability?: {
    isProviderEnabled?: (name: string) => boolean | undefined;
    isModelEnabled?: (provider: string, model: string) => boolean | undefined;
    resolvePair?: (pair: { provider?: string; model?: string }) => AgentModelPairResolution;
  };
  /** ADR-156: резолв варианта модель-группы (балансира) на приёме. */
  resolveModelGroupVariant?: (
    args: { groupId: string; session: SessionMeta },
  ) => Promise<ModelGroupResolution> | ModelGroupResolution;
  /** ADR-157: проверка hard-бюджета на приёме (тот же шов, что у сжатия). */
  budgetAdmission?: (sessionId: string, message?: Message) => Promise<Error | null>;
  /** ADR-126 §4: сервис сниппетов (`#`) — раскрытие на входе промпта. */
  snippetService?: SnippetService;
  /** ADR-126 §6 / ADR-153 §2: порт секретов (vault) — резолв `&имя`. */
  vaultSecrets?: VaultSecretRepository;
  /** PROP-145 (фаза 5d): сужающий слой Authority для `canUseSecret`. */
  secretAuthority?: SecretUseAuthorityGate;
  /** Журнал security-аудита (`scope:'vault'`) для резолва ссылок на секреты. */
  securityAudit?: SecurityAuditRepository;
  /** ADR-126 §6: роли пользователя запроса для шва `canUseSecret`. */
  resolveSecretRoles?: (c: Context) => readonly string[] | undefined;
  /** Право редактирования проекта (проектный секрет — только редактору). */
  canEditProject?: (c: Context, project: Project, userId: string) => boolean | Promise<boolean>;
  /**
   * Гибрид (ADR-042): геттер клиента удалённого backend. Не передан (managed) —
   * ветка выключена. Передан, но вернул `null` — `502 REMOTE_UNAVAILABLE`.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
}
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
  // Нужны только два стора — тип сужен (единственный потребитель хелпера —
  // этот роут); тело поэтому осталось дословным.
  deps: Pick<SessionPromptRoutesDeps, 'projectStore' | 'profilesStore'>,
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


/**
 * API приёма сообщения сессии. Монтируется **внутрь** приложения сессий
 * (`app.route('/', …)`), чтобы доступ решал единый prefix-guard.
 */
export function createSessionPromptRoutes(deps: SessionPromptRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    eventBus,
    queueManager,
    processMessage,
    orchestrator,
    chainMiddleware,
    promptMiddleware,
    messages,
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
    attachmentService,
    registerAttachmentRefs,
  } = deps;
  const agentRegistry = orchestrator.agentRegistry;
  /** Гибридные ветки активны только если геттер передан (в managed — нет). */
  const hasRemoteGetter = deps.getRemoteClient !== undefined;
  const resolveClient = (): RemoteBackendClient | undefined => deps.getRemoteClient?.() ?? undefined;

  app.post('/:id/prompt', chainMiddleware([deps.requireAuth, deps.scope('sessions:prompt'), ...promptMiddleware]), async (c) => {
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
    const promptDenied = checkServiceProjectProjection(c, session.projectId);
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
        const secretRoles = deps.resolveSecretRoles?.(c) ??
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
              if (deps.canEditProject) {
                return (await deps.canEditProject(c, project, userId)) === true;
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


  return app;
}
