import { Hono, type Context } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type { SessionManager } from '@itphx/synth-core';
import type { EventBus } from '@itphx/synth-core';
import type { QueueProcessorManager } from '@itphx/synth-core';
import type { ChatOrchestrator } from '@itphx/synth-core';
import type { ContextOptimizer } from '@itphx/synth-core';
import type { RequestSessionService } from '@itphx/synth-core';
import { isRemoteRef } from '@itphx/synth-core';
import type { AgentModelPairResolution } from '@itphx/synth-core';
// ACL моделей (п.2 «ограничение доступа к моделям»): шов передаётся из точки
// сборки как есть — проверку делает core-фабрика по принципалу владельца.
import type { ModelAccessGate } from '@itphx/synth-core';
// PROP-145 (закрытие долга): форма `GET /:id/secrets` — общая с core-фабрикой
// (`buildSessionSecretsPayload`): плейсхолдеры с источником + значения только
// по `?with_secrets=1` (второй копии сборки ответа нет).
import { buildSessionSecretsPayload, createSessionSecretsGuard, getSessionSecretsDecision } from '@itphx/synth-core';
import type { AnalyticsRecorder } from '@itphx/synth-core';
// ADR-153: приём ссылок на секреты (`&имя`/`&имя:ключ`) в `POST /:id/prompt` —
// порт vault и сужающий слой Authority (те же швы, что у кэша значений и MCP).
import type { SecretUseAuthorityGate } from '@itphx/synth-core';
import type { VaultSecretRepository } from '@itphx/synth-core';
import {
  MessageRole,
  generateStreamId,
  nowISO,
  sessionMcpUpdateSchema,
  normalizeIconKey,
  normalizeColorKey,
} from '@itphx/synth-shared';
import type { Message, Session, SessionSettings, User } from '@itphx/synth-shared';
import type { ProfileStore } from '@itphx/synth-shared';
import { createRateLimiter } from '../middleware/rate-limiter.js';
import { scopeGuard } from '../auth/service-scope.js';
import {
  enqueueUserMessage,
  serializeSession,
  SUMMARY_SERIALIZE_OPTS,
  createSessionAccessGuard,
  createSessionAccessPredicate,
  createSessionExportGuard,
  getSessionExportDecision,
  isSessionExportPath,
  createSessionRoutes as createCoreSessionRoutes,
  stripSessionSecrets,
  resolveUserPrincipal,
} from '@itphx/synth-core';
import { t } from '../lib/i18n.js';
import { groupsOf } from '../lib/project-principal.js';
import { resolveVisibleProjectIds } from '../events/visible-session-ids.js';
import type { EventHub } from '../events/hub.js';
import type { ProjectRepository } from '@itphx/synth-core';
import type { MemoryFactRepository, MemoryIndexRepository } from '@itphx/synth-core';
import type { BlobRefRepository, BlobStore } from '@itphx/synth-core';
import type { AttachmentThumbnailProvider } from '@itphx/synth-core';
import type { AttachmentsConfig, StickyNotesLimits } from '@itphx/synth-shared';
// Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
import type { QuestionService } from '@itphx/synth-core';
// PROP-141 (Часть D): сервис переноса сессии между проектами (единый шов).
import type { ArchiveBlocker, SessionMoveService, UserSettingsRepository } from '@itphx/synth-core';
// ADR-114: сервис worktree — привязка сессии к worktree.
import type { WorktreeService } from '@itphx/synth-core';
// ADR-111/ADR-113: реестр фоновых прогонов — «Стоп» останавливает и детей
// (решение 2026-10-28).
import type { BackgroundRunService } from '@itphx/synth-core';
// ADR-106 Ф3: реестр подтверждений — HTTP-ответ на подтверждение.
import type { ApprovalRegistry } from '@itphx/synth-core';
import type { ExecutionProfileCatalog } from '@itphx/synth-core';
// ADR-126 §4: сервис сниппетов (`#`) — раскрытие в приёме промпта.
import type { SnippetService } from '@itphx/synth-core';
// ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск) + журнал
// исполнений (ADR-136).
import type { ScriptService, CommandAuditLog } from '@itphx/synth-core';
// Журнал решений по подтверждениям прав (`scope:'permission'`): снятие
// сессионного allow-правила пишется `action:'revoke'` (core-фабрика).
import type { SecurityAuditRepository } from '@itphx/synth-core';
// ADR-149: бюджет автовосстановления — DTO `status.recovery_exhausted`.
import type { RecoveryBudgetConfig } from '@itphx/synth-core';
import type { PermissionConfig } from '@itphx/synth-shared';
import { createProjectAccess } from './projects.js';

/**
 * Максимум сессий в одном пакетном импорте (`POST /sessions/import-batch`).
 * Защита от гигантских тел и длинных транзакционных серий.
 */
const MAX_IMPORT_BATCH = 200;

/** Предел длины маркера источника (`import.source_session_id`), символов. */
const MAX_IMPORT_SOURCE_ID_LENGTH = 200;


/**
 * Backend-обёртка над core-фабрикой сессий (ТД-1, фаза B2). Здесь остаются только
 * backend-специфичные роуты (MCP-скоуп сессии и секреты — более строгая политика
 * managed, export/import, отладка). Общая логика (список/создание/чтение/изменение/
 * удаление, status/prompt/stats, заметки (`notes`), очередь+SSE, children/tree/
 * fork, references, merge, оптимизация контекста, core-версии MCP-скоупа и
 * секретов для standalone/гибрида) — в `createSessionRoutes` из `@itphx/synth-core`.
 *
 * RBAC: core-фабрика параметризуется `resolveUserId`/`resolveOwner`/`resolveAuthor`,
 * `canAccess` (владелец|ADMIN) и EventHub-хуками; remote/hybrid-ветки отключены
 * (getRemoteClient не передаётся). Сессионного SSE нет: наблюдение за ходом —
 * единственный глобальный канал `GET /api/v2/events` (ADR-118).
 *
 * Исключения из общего prefix-guard'а (собственные правила, роуты зарегистрированы
 * до guard'а): `/:id/mcp` (владелец|ADMIN, ADR-071 §2.4) и `/:id/secrets`
 * (ADR-151: маски карты обфускации — владелец|ADMIN|AUDITOR, значения —
 * владелец|ADMIN, решение — `createSessionSecretsGuard`). В core-фабрике есть
 * версии этих маршрутов для standalone/гибрида; здесь они регистрируются раньше и
 * потому выигрывают, сохраняя свою политику. `/:id/export` — ПОД guard'ом: доступ к
 * сессии решает ЕДИНЫЙ prefix-guard, а привилегию карты обфускации — отдельный
 * route-level guard (`createSessionExportGuard`, ADR-036); в обработчике проверок
 * доступа нет (инвариант 16).
 */
export function createSessionRoutes(
  kit: AuthKit,
  sessionManager: SessionManager,
  eventBus: EventBus,
  queueManager: QueueProcessorManager,
  processMessage: ReturnType<ChatOrchestrator['createProcessMessage']>,
  orchestrator: ChatOrchestrator,
  eventHub: EventHub,
  contextOptimizer?: ContextOptimizer,
  projectStore?: ProjectRepository,
  /** Профили пользователей: display name для статистики (fallback — username). */
  profilesStore?: ProfileStore,
  /** Агент по умолчанию для новых сессий без `settings.agentRole` (runtime-настройка). */
  resolveDefaultAgent?: () => string | Promise<string>,
  /**
   * ADR-089: единый funnel создания сессий (прокидывается в core-фабрику).
   * Не задан — core-фабрика использует прямой `SessionManager.createSession`.
   */
  requestSessionService?: RequestSessionService,
  /** ADR-102: сборщик `activity` (меры `aborts`/`messages_*`) для core-фабрики. */
  analytics?: AnalyticsRecorder,
  /** ADR-107: агрегаты памяти сессии для `GET /:id/memory` (вкладка «Память»). */
  memory?: {
    facts: MemoryFactRepository;
    indexes: MemoryIndexRepository;
    /** ADR-160: активен ли плагин-провайдер памяти с данным именем. */
    isPluginActive: (providerName: string) => boolean;
    /** ADR-160: инстансный дефолт провайдера (`plugins.memory.defaultProvider`). */
    defaultProvider?: string;
  },
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
   *
   * Не задан — маршруты вопросов отвечают 503 (подсистема не подключена).
   */
  questionService?: QuestionService,
  /**
   * ADR-114: сервис worktree — привязка сессии к worktree
   * (`PATCH /api/v2/sessions/:id { worktreeId }`).
   *
   * Не задан — поле `worktreeId` в PATCH игнорируется (привязка недоступна).
   */
  worktreeService?: WorktreeService,
  /**
   * ADR-115: вложения сообщений — blob-порт, учёт ссылок и лимиты
   * (прокидывается в core-фабрику: загрузка/раздача + `attachments` в промпте).
   */
  attachments?: {
    blobs: BlobStore;
    blobRefs?: BlobRefRepository;
    /**
     * Настройки вложений: снимок **или** резолвер (ADR-115) — runtime-настройки
     * из админки (`/api/v2/settings/attachments`) применяются на каждый вызов.
     */
    config: AttachmentsConfig | (() => AttachmentsConfig);
    /** ADR-115: провайдер серверных миниатюр (`?variant=thumb`). */
    thumbnails?: AttachmentThumbnailProvider;
  },
  /**
   * ADR-111/ADR-113: единый реестр фоновых прогонов — «Стоп» сессии
   * останавливает и живые дочерние прогоны (фоновые саб-агенты и их процессы),
   * решение 2026-10-28. Не задан — прежнее поведение (только свой стрим/очередь).
   */
  backgroundService?: BackgroundRunService,
  /**
   * ADR-106 Ф3: реестр подтверждений — HTTP-ответ на подтверждение
   * (`POST /:id/permissions/:approvalId`) принимает решение через него, как и
   * WS-кадр `permission_reply`. Не задан — слой Authority выключен/в shadow.
   */
  approvalRegistry?: ApprovalRegistry,
  /**
   * Instance-wide лимиты заметок сессии (`context.stickyNotes`, live-резолвер)
   * — прокидывается в core-фабрику: роуты заметок живут там (единая реализация).
   */
  getStickyNoteLimits?: () => StickyNotesLimits,
  /**
   * Доступность пары провайдер/модель **до постановки в очередь** (каталог
   * инстанса). Не задана — проверка выключена.
   */
  llmAvailability?: {
    isProviderEnabled?: (name: string) => boolean | undefined
    isModelEnabled?: (provider: string, model: string) => boolean | undefined
    /** Резолв пары агента по каталогу/реестру (та же функция движка). */
    resolvePair?: (pair: { provider?: string; model?: string }) => AgentModelPairResolution
  },
  /**
   * Лимит тяжёлых операций ресурса сессий (`limits.sessionOpsPerMinute`,
   * import/export/fork/merge) — live-геттер. Не задан — 10 (прежнее поведение).
   * `0` — без ограничения; значение применяется без рестарта.
   */
  getSessionOpsPerMinute?: () => number,
  /**
   * PROP-135 Ф6a: каталог профилей исполнения (`execution.remote`) —
   * валидация `settings.executorProfile` в PATCH /:id. Не задан — проверка
   * существования профиля пропускается (поведение прежнее).
   */
  executionProfileCatalog?: ExecutionProfileCatalog,
  /**
   * PROP-135 (браузерный контур): каталог браузерных профилей — валидация
   * `settings.browserProfile` в PATCH /:id.
   */
  browserProfileCatalog?: ExecutionProfileCatalog,
  /**
   * ADR-126 §4: сервис сниппетов (`#`) — раскрытие `#токен` в пользовательском
   * тексте на входе промпта (до очереди). Не задан — раскрытия нет.
   */
  snippetService?: SnippetService,
  /**
   * ADR-126 §4: абсолютный рабочий каталог проекта по id — для project-уровня
   * сниппетов. Не задан — workspace берётся из карточки проекта как есть.
   */
  resolveProjectWorkspace?: (projectId: string) => Promise<string | undefined>,
  /**
   * ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск) — HTTP-контур
   * `/api/v2/sessions/:id/scripts*`. Не задан — контура нет.
   */
  scriptService?: ScriptService,
  /**
   * ADR-126 §5: правила прав инстанса — fallback для правила
   * `permission.rules.script` (собственные правила сессии важнее).
   */
  permissionConfig?: PermissionConfig,
  /**
   * ADR-136: журнал исполнений команд — запись `script.run` (только
   * метаданные).
   */
  commandAudit?: CommandAuditLog,
  /**
   * ADR-126 §5: рабочий каталог по умолчанию — фоллбек для сессии **без
   * проекта** (`.synth/scripts` из default workspace, как у `!`-запуска).
   */
  defaultWorkingDir?: string,
  /**
   * PROP-141 (Часть D): сервис переноса сессии между проектами (единый шов:
   * блокеры, согласие `move_consent`, порядок эффектов). Не задан — перенос
   * между проектами недоступен (`PATCH { project_id }` → 500).
   */
  moveService?: SessionMoveService,
  /** PROP-154 (Ф1): preflight архивации сессии (таймеры/расписания/процессы/терминалы). */
  archivePreflight?: (sessionId: string) => Promise<ArchiveBlocker[]>,
  /** PROP-154 (Ф2): per-user стор (pin сессии — POST /sessions/:id/pin). */
  userSettings?: UserSettingsRepository,
  /**
   * Журнал security-аудита (`scope:'permission'`): снятие allow-правила сессии
   * в core-фабрике (`PATCH /:id { settings.permission }`) пишет `revoke`.
   */
  securityAudit?: SecurityAuditRepository,
  /**
   * ADR-149: бюджет автовосстановления прерванных ходов (env > runtime >
   * config > дефолт), собранный boot-контуром (`resolveRecoveryBudgetFrom`).
   * Прокидывается в core-фабрику — производное поле DTO
   * `status.recovery_exhausted` (тот же `evaluateRecovery`, что в boot-плане).
   */
  recoveryBudget?: RecoveryBudgetConfig,
  /**
   * ADR-126 §6/ADR-153 §2: порт секретов vault — ссылки `&имя` в тексте
   * сообщения разрешаются на приёме промпта (адрес `⟦SYNTH_SECRET:…⟧` +
   * ссылка в `obfuscationRefs`; значение не читается). Не задан — поверхность
   * `&` в managed-контуре не работает (текст уходит как есть).
   */
  vaultSecrets?: VaultSecretRepository,
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority для `canUseSecret` — тот же
   * гейт, что у реестра MCP и кэша значений обфускации.
   */
  secretAuthority?: SecretUseAuthorityGate,
  /**
   * ADR-155 (аддендум B1): продолжение хода после ответа на вопрос.
   *
   * Ответ на вопрос будет ход только тогда, когда его кто-то ждёт (waiter
   * резолвера в начале хода). После рестарта возможна ситуация «человек
   * ответил, а процессора у сессии нет» — шов проверяет это и поднимает ход
   * штатным funnel'ом очереди. Не задан — поведение прежнее.
   */
  resumeAfterQuestion?: (sessionId: string) => Promise<boolean>,
  /**
   * Шов **ACL моделей** (`ModelConfig.access`) — тот же объект, что у WS-канала,
   * списка каталога и движка (`ModelAccessGate` из `deps.ts`).
   *
   * Пробрасывается в core-фабрику как есть: проверку выполняет она
   * (`ensureModelAccess`, 403 `MODEL_FORBIDDEN`), принципал — **владелец
   * сессии** (не запросивший), поэтому backend своих решений «доступно/нет» не
   * принимает и лишь поставляет данные (`lookup` + роли владельца из профиля).
   * Не задан — проверки нет (поведение прежних версий).
   */
  modelAccess?: ModelAccessGate,
  /**
   * ADR-157: бюджеты по стоимости/токенам — проверка **до** постановки в очередь
   * (hard → `429 BUDGET_EXHAUSTED`, `details{scope, period, limit, used, currency?}`).
   * Принципал — владелец сессии; bypass-роли из правила, восстановление хода
   * (`metadata.resumed`) — мимо лимита (ADR-155).
   *
   * Не задан — проверки нет (поведение прежних версий).
   */
  budgetAdmission?: (sessionId: string, message?: Message) => Promise<Error | null>,
): Hono {
  const app = new Hono();
  const agentRegistry = orchestrator.agentRegistry;
  const { canReadProject, canEditProjectContent } = createProjectAccess(kit);

  // ADR-071 §2.4: владелец сессии — обычный пользователь, управляющий её MCP-скоупом.
  const isSessionOwner = (session: Session, userId: string): boolean =>
    (session.ownerId ?? session.userId) === userId;

  /**
   * Rate limit на тяжёлые/неинтерактивные операции ресурса сессий (import/
   * export/fork/merge): значение настраивается instance-wide
   * (`limits.sessionOpsPerMinute`, дефолт 10 запросов / 60 с на креду),
   * `0` — без лимита. Тот же in-memory `createRateLimiter`, что у
   * `POST /:id/prompt` (30/60) и `schedules/:id/run` (10/60). Порог —
   * live-геттер: runtime-изменение из админки применяется без рестарта.
   */
  const sessionOpsLimit = (): number => getSessionOpsPerMinute?.() ?? 10;
  const importRateLimit = createRateLimiter(sessionOpsLimit, 60_000);
  const exportRateLimit = createRateLimiter(sessionOpsLimit, 60_000);
  const forkRateLimit = createRateLimiter(sessionOpsLimit, 60_000);
  const mergeRateLimit = createRateLimiter(sessionOpsLimit, 60_000);

  /**
   * Единое правило доступа к сессии (читать/писать) — ОДНА точка на весь ресурс
   * `/api/v2/sessions`, включая backend-only маршруты (export/debug/optimization/
   * notes) и core-маршруты. Правило:
   * - elevated (ADMIN/LEAD) → всё (осознанное решение: мутации чужих сессий
   *   у LEAD/ADMIN сохранены как есть);
   * - владелец сессии или сессия без владельца → всё;
   * - иначе — роль в проекте: чтение (`GET`/`HEAD`) — проектное чтение
   *   (`canReadProject`: owner проекта или любой участник), мутация — проектное
   *   редактирование (`canEditProjectContent`: owner/EDITOR).
   * Разделение read/write делает prefix-guard по HTTP-методу (единая точка).
   */
  const sessionAccessPredicate = createSessionAccessPredicate({
    canAccess: (session, c, userId) => {
      const owner = session.ownerId ?? session.userId;
      return !owner || owner === userId
        || (typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]));
    },
    resolveCanAccessExtra: async (session, c, userId, access) => {
      if (!projectStore || !session.projectId) return false;
      const project = await projectStore.load(session.projectId);
      if (!project) return false;
      const ctx = c as Parameters<typeof kit.isAdmin>[0];
      return access === 'read'
        ? canReadProject(ctx, project, userId)
        : canEditProjectContent(ctx, project, userId);
    },
    localUserId: 'local',
  });

  /**
   * `GET /:id/export` — единственный `:id`-маршрут, где роль аудита инстанса
   * (`AUDITOR`) является **читателем** сессии: состав карты обфускации ЛЮБОЙ
   * сессии ему и так виден (`GET /:id/secrets` отдаёт ему маски), поэтому экспорт
   * сессии для него не привилегия сверх того, что у него уже есть. На остальных
   * `:id`-маршрутах правило доступа не меняется (см. матрицу
   * `session-idor-matrix.test.ts`).
   *
   * ВНИМАНИЕ (ADR-151, аудит F-4): здесь `AUDITOR` получает полный экспорт
   * ВМЕСТЕ с картой обфускации (`obfuscationMap` — реальные значения), тогда как
   * `GET /:id/secrets` даёт ему только маски. Это осознанно оставленное
   * расхождение (экспорт — отдельное решение), но оно — известный долг: правило
   * «аудит не раскрывает материал» на экспорте пока не действует.
   */
  const isSessionExportRequest = (c: { req: { method: string; path: string } }): boolean =>
    c.req.method === 'GET' && isSessionExportPath(c.req.path);

  const sessionAccessGuard = createSessionAccessGuard({
    param: 'id',
    // ADR-148 (этап 2): загрузчик сессии — **метаданные без истории**
    // (`getSessionMeta`). Правила доступа читают только атрибуты записи сессии
    // (`ownerId`/`userId`/`projectId`), поэтому результат проверки не меняется, а
    // стоимость перестаёт зависеть от длины истории: раньше guard читал весь
    // документ на КАЖДЫЙ `:id`-запрос backend'а (история нужна обработчику, но
    // не проверке доступа). Паритет с core-фабрикой (`server/routes/sessions.ts`,
    // тот же `getSessionMeta`).
    resolveSession: (id) => sessionManager.getSessionMeta(id),
    resolveUserId: async (c) => (await kit.getCurrentUser(c))?.id ?? '',
    isAllowed: async (session, c, userId, access) => {
      // Мок-AuthKit в тестах может не иметь isAdmin/hasRole — защищаем typeof.
      const isAdmin =
        typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]);
      const isLead =
        typeof kit.hasRole === 'function' && kit.hasRole(c as Parameters<typeof kit.hasRole>[0], 'LEAD');
      if (isAdmin || isLead) return true;
      // Роль аудита инстанса — читатель сессии на маршруте экспорта (см. выше).
      if (access === 'read' && isSessionExportRequest(c)) {
        const isAuditor =
          typeof kit.hasRole === 'function' && kit.hasRole(c as Parameters<typeof kit.hasRole>[0], 'AUDITOR');
        if (isAuditor) return true;
      }
      return sessionAccessPredicate(session, c, userId, access);
    },
    messages: {
      sessionNotFound: (c) => t('errors.notFound.session', undefined, c),
      forbidden: (c) => t('auth.forbidden', undefined, c),
      archived: (c: Context) => t('errors.archived.session', undefined, c),
    },
    // `/import` и `/import-batch` — статические сегменты (не id сессии).
    skipForId: (id) => id === 'import' || id === 'import-batch',
    // `POST /sessions/:id/view` и `POST /sessions/:id/dismiss-error` пишут
    // durable-метки **просмотра** (`viewedTurnKey` / `dismissedErrorTurnKey`), но
    // право на обе — чтение сессии (человек, открывший чат, отмечает; в т.ч.
    // VIEWER проекта): guard иначе дал бы write по HTTP-методу и 403 у читателя.
    // Инвариант «любой клиент снимает метку у всех» без этого не выполняется.
    forceReadAccess: (path) => /\/(view|dismiss-error)\/?$/.test(path),
    // PROP-154 (Ф1): whitelist write в архивную сессию — форк/разархивация +
    // PATCH на сам ресурс (перенос `PATCH /:id { project_id }`). Проверка по форме
    // пути, а не по числу сегментов (тот вариант зависел от монтажного префикса и
    // пропускал PATCH под-ресурсов). `id` передаёт guard — сравнение точное.
    //
    // View-state-метки — **методо-зависимо** (`POST`): архивная проверка в guard'е
    // идёт по HTTP-методу, поэтому `POST /:id/view` без whitelist получал бы `409`
    // и цвет названия архивной сессии в дереве не снимался бы никогда (у
    // `dismiss-error` та же природа — durable-метка в `status`, без правки
    // истории/имени/проекта). `PATCH` на том же пути по-прежнему запрещён.
    allowArchivedWrite: (path, method, id) => {
      const trimmed = path.replace(/\/+$/, '');
      const m = method.toUpperCase();
      // view-state-метки (отметка просмотра, снятие плашки ошибки) — архив не
      // преграда: это не правка замороженного содержимого, а durable-метка чтения.
      if (m === 'POST' && /\/(view|dismiss-error)$/.test(trimmed)) return true;
      return /\/(fork|archive|unarchive)$/.test(trimmed)
        // Пустой путь после обрезки слешей — это корень коллекции (`/sessions`),
        // а не сам ресурс: whitelist «`PATCH` на сам ресурс» требует непустого
        // пути (та же форма, что в core, — правила архива не должны расходиться).
        || (m === 'PATCH' && (trimmed === '' ? false : trimmed.endsWith(`/${id}`)));
    },
  });

  /**
   * Привилегия карты обфускации при экспорте сессии (ADR-036, security-фикс
   * 0.11.3) — отдельный route-level guard: он резолвит сессию, решает «полный
   * экспорт или очищенный» и кладёт решение в контекст Hono. Обработчик
   * `/export` только форматирует ответ по этому решению — копии правила доступа
   * в обработчике нет (инвариант 16).
   */
  const sessionExportGuard = createSessionExportGuard({
    param: 'id',
    // Здесь — намеренно `getSession`: решение guard'а кладёт в контекст **сам
    // объект сессии**, а обработчик `GET /:id/export` отдаёт его как payload
    // переноса (история, todos, заметки, чекпоинты, карта обфускации).
    // Метаданных (`getSessionMeta`) для экспорта не хватает — ADR-148 этап 2
    // это место не покрывает.
    resolveSession: (id) => sessionManager.getSession(id),
    resolveUserId: async (c) => (await kit.getCurrentUser(c))?.id ?? '',
    isAdmin: (c) =>
      typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]),
    messages: {
      sessionNotFound: (c) => t('errors.notFound.session', undefined, c),
    },
  });

  /** ADR-071 §2.4: эффективный MCP-скоуп сессии (включая отключённые с причиной). */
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

  // GET /api/v2/sessions/:id/mcp — эффективный MCP-скоуп (ADR-071 §2.4).
  // Показывает все серверы, включая отключённые (reason). RBAC: владелец сессии/ADMIN.
  //
  // ADR-148 (этап 2): чтение — метаданными. Обработчику нужны только
  // `id`/`ownerId`/`userId` и `settings` (`mcpServers`/`mcpDisabledServers`/
  // `mcpDefaultOn`) + `projectId` (проектный скоуп в `resolveMcpServers`);
  // история сообщений здесь не используется вовсе.
  app.get('/:id/mcp', kit.requireAuth, async (c) => {
    const session = await sessionManager.getSessionMeta(c.req.param('id'));
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: t('errors.notFound.session', undefined, c) } }, 404);
    }
    const user = (await kit.getCurrentUser(c))!;
    if (!isSessionOwner(session, user.id) && !kit.isAdmin(c)) {
      return c.json({ error: { code: 'FORBIDDEN', message: t('auth.forbidden', undefined, c) } }, 403);
    }
    return c.json(await buildSessionMcpPayload(session));
  });

  // PUT /api/v2/sessions/:id/mcp — переключение MCP пользователем (ADR-071 §2.4),
  // включая opt-out системных серверов. RBAC: владелец сессии/ADMIN.
  app.put('/:id/mcp', kit.requireAuth, async (c) => {
    // ADR-148 (этап 2): паритет с `GET /:id/mcp` выше — переключение скоупа
    // читает только атрибуты доступа и `settings`, история не нужна.
    const session = await sessionManager.getSessionMeta(c.req.param('id'));
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: t('errors.notFound.session', undefined, c) } }, 404);
    }
    const user = (await kit.getCurrentUser(c))!;
    if (!isSessionOwner(session, user.id) && !kit.isAdmin(c)) {
      return c.json({ error: { code: 'FORBIDDEN', message: t('auth.forbidden', undefined, c) } }, 403);
    }
    // PROP-154 (Ф1): архивная сессия — read-only: смена MCP-скоупа
    // (`mutateMeta` ниже) → 409. Маршрут зарегистрирован ДО prefix-guard'а
    // сессий (`sessionAccessGuard`), поэтому архив проверяется здесь, до записи.
    if (session.archivedAt) {
      return c.json(
        { error: { code: 'SESSION_ARCHIVED', message: t('errors.archived.session', undefined, c) } },
        409,
      );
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
    // (`mutateMeta`); история и очередь не перезаписываются. `updatedAt`
    // двигается — паритет с прежним `updateSession`.
    const scoped = await sessionManager.mutateMeta(session.id, (meta) => {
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
      return c.json({ error: { code: 'NOT_FOUND', message: t('errors.notFound.session', undefined, c) } }, 404);
    }
    // Свежий снимок — для события и ответа (метаданные: `serializeSession` ниже
    // собирает сводку без истории — `SUMMARY_SERIALIZE_OPTS`).
    const updatedSession = (await sessionManager.getSessionMeta(session.id)) ?? session;
    // Событие — сводка: история сообщений в шину не выкладывается (её везут
    // `message.added`/`GET /:id/messages`), иначе каждая смена MCP-скоупа
    // сериализовала бы всю историю и уезжала в канал гигабайтами.
    eventBus.publish(
      updatedSession.id,
      'session.updated',
      serializeSession(updatedSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }),
    );
    const payload = await buildSessionMcpPayload(updatedSession);
    // Живое обновление (паритет со standalone): включённые в сессии серверы
    // подключаются сразу (best-effort, вне хода) — панель показывает
    // «подключён» без ожидания первого сообщения; статусы уходят событием
    // `mcp.updated` (`action: 'status'`). try/catch — моки/встраивания без
    // метода не должны валить PUT.
    try {
      void orchestrator.ensureMcpServersConnected(payload.enabled).catch(() => {});
    } catch {
      /* необязательный шов: без него сервер подключится в начале хода */
    }
    return c.json(payload);
  });

  // GET /api/v2/sessions/:id/secrets — карта обфускации LLM Gateway (ADR-036).
  //
  // PROP-145 (закрытие долга): форма ответа — общая с core
  // (`buildSessionSecretsPayload`): `{sessionId, placeholders[], secrets}`.
  // По умолчанию `secrets` содержит маски для legacy-значений и пусто для
  // vault-ссылок; реальные значения — только по явному `?with_secrets=1`.
  //
  // ADR-151 (аудит F-4): раскрытие значений — ОТДЕЛЬНАЯ привилегия, и решает её
  // route-level guard (`createSessionSecretsGuard`), а не ролевой гейт маршрута:
  //   - маски (что в сессии есть) — владелец сессии, `ADMIN`, `AUDITOR`;
  //   - значения (`with_secrets`) — владелец сессии и `ADMIN`; `AUDITOR`
  //     наблюдает, но материал не раскрывает (`with_secrets` → 403).
  // Раньше гейт `requirePermission('ADMIN','AUDITOR')` не различал маски и
  // раскрытие, поэтому `AUDITOR` получал реальные legacy-значения любой сессии.
  // Обработчик только форматирует ответ по решению guard'а (инвариант 16).
  const sessionSecretsGuard = createSessionSecretsGuard({
    param: 'id',
    resolveSession: (id) => sessionManager.getSession(id),
    resolveUserId: async (c) => (await kit.getCurrentUser(c))?.id ?? '',
    isAdmin: (c) =>
      typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]),
    isAuditor: (c) =>
      typeof kit.hasRole === 'function' && kit.hasRole(c as Parameters<typeof kit.hasRole>[0], 'AUDITOR'),
    messages: {
      sessionNotFound: (c) => t('errors.notFound.session', undefined, c),
      forbidden: (c) => t('auth.forbidden', undefined, c),
    },
  });

  app.get('/:id/secrets', kit.requireAuth, sessionSecretsGuard as never, async (c) => {
    const decision = getSessionSecretsDecision(c);
    if (!decision) {
      // Fail-closed: guard не отработал — ответ «по умолчанию» недопустим.
      return c.json(
        { error: { code: 'INTERNAL_ERROR', message: t('auth.forbidden', undefined, c) } },
        500,
      );
    }
    return c.json(buildSessionSecretsPayload(decision.session, {
      withSecrets: decision.withSecrets,
    }));
  });

  // Единый prefix-guard ресурса сессий: вешается ПОСЛЕ `/:id/mcp` и `/:id/secrets`
  // (у них собственные задокументированные правила) и покрывает отладку,
  // оптимизацию (реализация — в core-фабрике, регистрируется ниже), заметки,
  // ЭКСПОРТ и все core-маршруты (core-фабрика регистрируется с
  // registerAccessGuard:false — иначе был бы второй источник правил).
  // `/import` пропускается через guard.skipForId (статический сегмент,
  // не сессия).
  app.use('/:id', kit.requireAuth, sessionAccessGuard as never);
  app.use('/:id/*', kit.requireAuth, sessionAccessGuard as never);

  // GET /api/v2/sessions/:id/export — полный экспорт сессии для переноса между
  // мирами (publish/fork). Внутренний формат: объект Session (camelCase) из
  // SessionManager — история сообщений, todos, настройки, заметки, ссылки,
  // чекпоинты, план-флаг и карта обфускации. Не публичный DTO.
  //
  // ВАЖНО (инвариант 16): маршрут зарегистрирован ПОСЛЕ prefix-guard'а —
  // доступ к сессии (404/403) решает ЕДИНЫЙ guard (`sessionAccessGuard`), и
  // второй копии правила в обработчике быть не должно: иначе правила
  // расходятся (было: ложный 403 у `LEAD`, «правило в двух местах»).
  //
  // ПРАВИЛО ОТВЕТА (security-фикс 0.11.3): экспорт переносит СЕКРЕТЫ — карту
  // обфускации LLM Gateway (`obfuscationMap`: плейсхолдер → РЕАЛЬНЫЙ секрет) и
  // реальные значения плейсхолдеров в `metadata.secrets` (ADR-036). Ответ
  // зависит от отдельной привилегии, которую решает route-level guard
  // (`sessionExportGuard`), а не обработчик:
  //
  // - **владелец сессии** (`ownerId ?? userId` === текущий пользователь) и
  //   **ADMIN** → полный экспорт с картой (`ADMIN` — те же права на материал,
  //   что у раскрытия в `GET /:id/secrets`);
  // - **прочие читатели сессии** (участник проекта VIEWER/EDITOR, владелец
  //   проекта, который не владеет сессией, LEAD, **AUDITOR**) → 200, но ответ
  //   **очищен**: без `obfuscationMap` и без `metadata.secrets`. Переносится
  //   разговор, который этот пользователь и так видит в UI, — но не чужие
  //   секреты (смысл «выгрузки секретов» не теряется, а publish/fork не
  //   ломается: форк чужой сессии в проекте остаётся рабочим).
  //   `AUDITOR` — в этом же наборе: ADR-151 (аудит F-4) даёт роли аудита
  //   **маски**, а не материал, а экспорт несёт именно материал; маски аудит
  //   по-прежнему видит на `GET /:id/secrets`;
  // - **нет доступа на чтение** (посторонний) → 403 FORBIDDEN (prefix-guard).
  //
  // Очистка — на КОПИИ: сохранённая сессия не мутируется. Формат ответа не
  // меняется (тот же объект Session), очищенный экспорт остаётся валидным
  // payload'ом переноса — импорт его принимает.
  app.get('/:id/export', kit.requireAuth, exportRateLimit, sessionExportGuard as never, async (c) => {
    const decision = getSessionExportDecision(c);
    if (!decision) {
      // Fail-closed: guard не отработал — отдаём полный экспорт нельзя.
      return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Не удалось подготовить экспорт сессии' } }, 500);
    }
    return c.json(decision.withSecrets ? decision.session : stripSessionSecrets(decision.session));
  });

  /**
   * Маркер источника из `body.import` (`source_session_id` | `sourceSessionId`):
   * непустая строка ≤ 200 символов; иначе маркера нет (дедуп не применяется).
   */
  const readImportSourceId = (body: Record<string, unknown>): string | undefined => {
    const imp = body.import as Record<string, unknown> | undefined;
    const raw = imp?.source_session_id ?? imp?.sourceSessionId;
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_IMPORT_SOURCE_ID_LENGTH) return undefined;
    return trimmed;
  };

  /**
   * Применить тело экспорта к сессии — **одна реализация** для нового импорта и
   * дедуплицированного обновления.
   *
   * `isUpdate: true` (дедуп) — «перезапись выбранного проекта»: `title`,
   * `settings`, `icon`/`color` и весь контент берутся из тела. Идентичность
   * записи сохраняется: `id`/`projectId`/`userId`/`ownerId`/`sessionOrigin`/
   * `createdAt`/`archivedAt`/`sourceSessionId` не трогаются, `parentId`
   * перезаписывается только если пришёл в теле.
   *
   * `isUpdate: false` (новая сессия) — поведение прежнее: `title`/`settings`
   * уже проставлены `createSession` (с дефолтами), `createdAt` берётся из тела.
   */
  const applyImportBody = (
    session: Session,
    body: Record<string, unknown>,
    sourceSessionId?: string,
    isUpdate = false,
  ): void => {
    // Свойства записи: при обновлении — из тела (перезапись проекта), при
    // создании их уже проставил `createSession` (там же дефолты настроек).
    if (isUpdate) {
      if (typeof body.title === 'string') session.title = body.title;
      if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
        session.settings = body.settings as Session['settings'];
      }
    }

    // parentId: publish переписывает ссылки на новые remote-id до импорта —
    // сохраняем. При обновлении отсутствие поля в теле не очищает привязку.
    const parentId = body.parent_id ?? body.parentId;
    if (typeof parentId === 'string') session.parentId = parentId;
    else if (parentId === null) session.parentId = undefined;
    else if (!isUpdate) session.parentId = undefined;
    const messages: Message[] = Array.isArray(body.messages) ? body.messages as Message[] : [];
    session.messages = messages.map((m) => ({ ...structuredClone(m), seq: 0 }));
    session.messages.forEach((m, i) => { m.seq = i + 1; });
    // pendingMessages — runtime-очередь, переносить бессмысленно.
    session.pendingMessages = [];
    session.todos = (body.todos ?? undefined) as Session['todos'];
    session.stickyNotes = Array.isArray(body.sticky_notes ?? body.stickyNotes)
      ? (body.sticky_notes ?? body.stickyNotes) as Session['stickyNotes']
      : [];
    session.references = Array.isArray(body.references) ? body.references as Session['references'] : [];
    session.checkpoints = Array.isArray(body.checkpoints) ? body.checkpoints as Session['checkpoints'] : [];
    session.mode = (body.mode ?? undefined) as Session['mode'];
    session.planApproved = (body.plan_approved ?? body.planApproved ?? false) as boolean;
    session.branchPoint = (body.branch_point ?? body.branchPoint) as string | undefined;
    // Метаданные сессии (иконка/цвет) — нормализуем legacy при импорте.
    session.icon = normalizeIconKey(body.icon);
    session.color = normalizeColorKey(body.color);
    session.obfuscationMap = (body.obfuscation_map ?? body.obfuscationMap) as Session['obfuscationMap'];
    // PROP-145 (шаг 4a): ссылки обфускации — вместе с картой (значений в них
    // нет: только `scope`/`projectId`/`secretId` записи vault).
    session.obfuscationRefs = (body.obfuscation_refs ?? body.obfuscationRefs) as Session['obfuscationRefs'];
    // `createdAt` — идентичность записи: при обновлении сохраняем исходное
    // серверное значение; при создании — как раньше, из тела экспорта.
    if (!isUpdate) {
      session.createdAt = typeof (body.created_at ?? body.createdAt) === 'string'
        ? (body.created_at ?? body.createdAt) as string
        : session.createdAt;
    }
    session.updatedAt = nowISO();

    // Сбрасываем runtime-состояние: блокировки/стримы с другого хоста не переносим.
    session.status = {};
    session.currentStream = undefined;
    session.summarizationPending = false;
    session.canSummarize = false;
    session.retry = undefined;

    const num = (v: unknown, def = 0): number => (typeof v === 'number' ? v : def);
    session.inputTokens = num(body.input_tokens ?? body.inputTokens);
    session.outputTokens = num(body.output_tokens ?? body.outputTokens);
    session.totalTokens = num(body.total_tokens ?? body.totalTokens);
    session.cacheReadTokens = num(body.cache_read_tokens ?? body.cacheReadTokens);
    session.cacheWriteTokens = num(body.cache_write_tokens ?? body.cacheWriteTokens);
    session.reasoningTokens = num(body.reasoning_tokens ?? body.reasoningTokens);
    session.inputCost = num(body.input_cost ?? body.inputCost);
    session.outputCost = num(body.output_cost ?? body.outputCost);
    session.cacheReadCost = num(body.cache_read_cost ?? body.cacheReadCost);
    session.cacheWriteCost = num(body.cache_write_cost ?? body.cacheWriteCost);

    // Маркер источника переноса — ключ дедупликации повторного импорта.
    if (sourceSessionId) session.sourceSessionId = sourceSessionId;
  };

  type ImportOutcome =
    | { ok: true; session: Session; updated: boolean }
    | { ok: false; status: 400 | 403 | 500; code: string; message: string };

  /**
   * F-P6 (security-аудит, HIGH): `parent_id` из тела **импорта** — идентификатор
   * чужого ресурса. `POST /sessions` его уже проверяет (`ensureParentAccess` в
   * core-фабрике), а путь импорта — нет: `applyImportBody` присваивал
   * `session.parentId` без проверки, и созданная сессия наследовала правила
   * чужой сессии (ADR-029), а одобрение в ней дописывало грант в чужую.
   *
   * Правило — то же, что у создания: родитель, **существующий локально**, должен
   * быть доступен на **запись** (ребёнок пишет в него гранты), иначе `403`;
   * `ADMIN`/`LEAD` — сквозной доступ. **Отсутствующий** родитель разрешён
   * осознанно: импорт переносит сессию между мирами, и `parent_id` может
   * ссылаться на сессию другого инстанса (наследовать нечего — резолв на висячем
   * `parentId` fail-open и политику не расширяет).
   */
  const ensureImportParentAccess = async (
    ctx: Parameters<typeof kit.isAdmin>[0],
    parentId: string,
    userId: string,
    forbiddenMessage: string,
  ): Promise<ImportOutcome | null> => {
    if (isRemoteRef(parentId)) return null;
    const parent = await sessionManager.getSessionMeta(parentId);
    if (!parent) return null;
    const elevated =
      (typeof kit.isAdmin === 'function' && kit.isAdmin(ctx))
      || (typeof kit.hasRole === 'function' && kit.hasRole(ctx, 'LEAD'));
    if (elevated) return null;
    if (await sessionAccessPredicate(parent, ctx as never, userId, 'write')) return null;
    return { ok: false, status: 403, code: 'FORBIDDEN', message: forbiddenMessage };
  };

  /**
   * Импорт одной сессии: проверка проекта (право записи), дедуп по маркеру
   * источника, создание либо обновление. Общий код одиночного и пакетного
   * маршрутов — дефолты/дедуп не разъезжаются.
   */
  const importSessionFromBody = async (
    body: Record<string, unknown>,
    userId: string,
    forbiddenMessage: string,
    ctx: Parameters<typeof kit.isAdmin>[0],
  ): Promise<ImportOutcome> => {
    const imp = (body.import ?? {}) as Record<string, unknown>;
    const targetProjectId = (imp.project_id
      ?? imp.projectId
      ?? body.project_id
      ?? body.projectId
      ?? undefined) as string | undefined;

    if (targetProjectId) {
      if (!projectStore) {
        return { ok: false, status: 500, code: 'INTERNAL_ERROR', message: 'Хранилище проектов недоступно' };
      }
      const existingProject = await projectStore.load(targetProjectId);
      if (!existingProject) {
        return { ok: false, status: 400, code: 'PROJECT_NOT_FOUND', message: 'Проект не найден' };
      }
      // Безопасность: импорт привязывает сессию к проекту и выдаёт агенту его
      // workspace — без проверки доступа к проекту получается IDOR (чтение/запись
      // файлов чужого проекта).
      //
      // Импорт сессии В ПРОЕКТ — это ЗАПИСЬ в проект (инвариант 21: read-уровень
      // доступа не расширяет права на изменение), поэтому нужен уровень
      // «редактирование контента проекта» (`canEditProjectContent`: owner /
      // EDITOR / LEAD / ADMIN) — тот же, что у импорта проекта целиком
      // (`core/server/routes/project-portable.ts`, `deps.canEdit`). Участник с
      // ролью VIEWER получает 403.
      if (!canEditProjectContent(ctx, existingProject, userId)) {
        return { ok: false, status: 403, code: 'FORBIDDEN', message: forbiddenMessage };
      }
    }

    const sourceSessionId = readImportSourceId(body);

    // F-P6: `parent_id` из тела — чужой ресурс; проверка ДО создания/обновления
    // (иначе наследование правил чужой сессии и запись грантов в неё).
    const importParentIdRaw = body.parent_id ?? body.parentId;
    if (typeof importParentIdRaw === 'string' && importParentIdRaw.trim() !== '') {
      const parentDenied = await ensureImportParentAccess(
        ctx,
        importParentIdRaw,
        userId,
        forbiddenMessage,
      );
      if (parentDenied) return parentDenied;
    }

    // Дедуп: та же исходная сессия уже перенесена — обновляем её, а не создаём
    // дубль. Область поиска: целевой проект; без проекта — только **свои**
    // сессии (иначе подставленный чужой маркер обновил бы чужую запись).
    // `includeArchived` — ранее импортированная и заархивированная сессия не
    // должна дублироваться при повторной публикации.
    if (sourceSessionId) {
      const candidates = await sessionManager.listSessions(
        targetProjectId ? { projectId: targetProjectId } : { userId },
        { includeArchived: true },
      );
      // Страховка поверх фильтра: обновляем только свою сессию. Если проектный
      // обзор/видимость вернули чужую запись с тем же маркером — не трогаем её,
      // создаём новую.
      const match = candidates.find(
        (s) => s.sourceSessionId === sourceSessionId && (s.ownerId ?? s.userId) === userId,
      );
      if (match) {
        const existingSession = await sessionManager.getSession(match.id);
        if (existingSession && (existingSession.ownerId ?? existingSession.userId) === userId) {
          applyImportBody(existingSession, body, sourceSessionId, true);
          await sessionManager.saveSession(existingSession);
          // Инвариант 27: обновление видно другим клиентам. Сводка, не документ:
          // при импорте история может быть в тысячи сообщений (импорт как раз её
          // и переносит), а событию нужен только статус/счётчики сессии.
          eventBus.publish(
            existingSession.id,
            'session.updated',
            serializeSession(existingSession, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }),
          );
          return { ok: true, session: existingSession, updated: true };
        }
      }
    }

    // ADR-089: materialization (перенос истории), не request — прямой createSession.
    const session = await sessionManager.createSession({
      title: typeof body.title === 'string' ? body.title : undefined,
      projectId: targetProjectId,
      sessionOrigin: (body.session_origin ?? body.sessionOrigin) as Session['sessionOrigin'] | undefined,
      settings: (body.settings ?? {}) as Partial<SessionSettings>,
      userId,
      ownerId: userId,
    });

    applyImportBody(session, body, sourceSessionId, false);
    await sessionManager.saveSession(session);

    // Автоматически подписываем активных клиентов на новую сессию
    eventHub.subscribeToSession(userId, session.id).catch((e: unknown) =>
      console.warn('subscribeToSession failed:', e),
    );
    // `session.created` — тоже сводка: история импортированной сессии доезжает
    // `message.added`/`GET /:id/messages`, а не документом в шине. Хаб читает из
    // payload только `id`/владельца (`extractCreatedSession`).
    eventBus.publish(
      session.id,
      'session.created',
      serializeSession(session, { agentRegistry, ...SUMMARY_SERIALIZE_OPTS }),
    );

    return { ok: true, session, updated: false };
  };

  // POST /api/v2/sessions/import — создать сессию из экспорта другой сессии
  // (перенос истории между мирами). Тело: объект экспорта + import.project_id
  // (целевой проект; если не задан — берётся из экспорта) + опциональный
  // import.source_session_id — маркер источника (ключ дедупликации повторного
  // импорта: та же сессия в том же проекте обновляется, а не дублируется).
  // LLM не запускается.
  // ADR-089: это materialization-операция (создание-как-факт переноса истории),
  // а не request — идёт прямым `createSession`, минуя funnel `session.requested`.
  app.post('/import', kit.requireAuth, importRateLimit, async (c) => {
    const user = (await kit.getCurrentUser(c))!;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

    const outcome = await importSessionFromBody(
      body,
      user.id,
      t('auth.forbidden', undefined, c),
      c as Parameters<typeof kit.isAdmin>[0],
    );
    if (!outcome.ok) {
      return c.json({ error: { code: outcome.code, message: outcome.message } }, outcome.status);
    }
    // `updated` — аддитивное поле поверх DTO: true — обновлена существующая
    // запись (dedup по маркеру), false — создана новая.
    return c.json(
      { ...serializeSession(outcome.session, { agentRegistry }), updated: outcome.updated },
      outcome.updated ? 200 : 201,
    );
  });

  // POST /api/v2/sessions/import-batch — пакетный импорт сессий одним запросом.
  // Тело: `{ sessions: Array<тело экспорта + import { project_id, source_session_id }> }`
  // (1..MAX_IMPORT_BATCH). Элементы обрабатываются **последовательно** тем же
  // кодом, что одиночный импорт (дедуп/дефолты не разъезжаются). Ошибка на
  // элементе прерывает пакет; частичные записи безопасны — повтор идемпотентен
  // благодаря дедупу по `source_session_id`.
  app.post('/import-batch', kit.requireAuth, importRateLimit, async (c) => {
    const user = (await kit.getCurrentUser(c))!;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawSessions = body.sessions;
    if (!Array.isArray(rawSessions) || rawSessions.length < 1 || rawSessions.length > MAX_IMPORT_BATCH) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: `sessions: ожидается массив из 1..${MAX_IMPORT_BATCH} элементов`,
          },
        },
        400,
      );
    }

    const results: Array<{ source_session_id: string | null; id: string; updated: boolean }> = [];
    let imported = 0;
    let updated = 0;
    for (const item of rawSessions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return c.json(
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'sessions: элемент должен быть объектом экспорта сессии',
            },
            details: { imported, updated, source_session_id: null },
          },
          400,
        );
      }
      const itemBody = item as Record<string, unknown>;
      const sourceSessionId = readImportSourceId(itemBody);
      let outcome: ImportOutcome;
      try {
        outcome = await importSessionFromBody(
          itemBody,
          user.id,
          t('auth.forbidden', undefined, c),
          c as Parameters<typeof kit.isAdmin>[0],
        );
      } catch (err) {
        return c.json(
          {
            error: {
              code: 'INTERNAL_ERROR',
              message: err instanceof Error ? err.message : 'Импорт сессии не удался',
            },
            details: { imported, updated, source_session_id: sourceSessionId ?? null },
          },
          500,
        );
      }
      if (!outcome.ok) {
        return c.json(
          {
            error: { code: outcome.code, message: outcome.message },
            details: { imported, updated, source_session_id: sourceSessionId ?? null },
          },
          outcome.status,
        );
      }
      results.push({
        source_session_id: sourceSessionId ?? null,
        id: outcome.session.id,
        updated: outcome.updated,
      });
      if (outcome.updated) updated += 1;
      else imported += 1;
    }

    return c.json({ sessions: results, imported, updated }, 200);
  });

  // POST /api/v2/sessions/:id/debug-system-message — отправить отладочное системное сообщение
  // RBAC: владелец сессии / elevated (ADMIN/LEAD) / участник проекта (ADR-089).
  app.post('/:id/debug-system-message', kit.requireAuth, async (c) => {
    // ADR-148: отладке нужно только существование сессии и её `id` — метаданные.
    const session = await sessionManager.getSessionMeta(c.req.param('id'));
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: t('errors.notFound.session', undefined, c) } }, 404);
    }

    const user = (await kit.getCurrentUser(c))!;
    // Доступ — у единого prefix-guard'а выше (владелец/elevated/роль в проекте).

    const streamId = generateStreamId();

    const sysMsg: import('@itphx/synth-shared').Message = {
      id: streamId,
      role: MessageRole.SYSTEM,
      seq: 0,
      origin: 'local',
      parts: [{ id: generateStreamId(), type: 'text' as const, data: '' }],
      content: '',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: user.username,
      metadata: { type: 'debug_system_message', reason: 'manual', stream_id: streamId },
    };

    // ADR-106 Ф4: принципал инициатора (ввод от пользователя, не системный ход).
    const turnPrincipal = resolveUserPrincipal(user.id);
    const result = await enqueueUserMessage(
      sessionManager, eventBus, session.id, sysMsg, queueManager, processMessage,
      undefined,
      turnPrincipal ? { principal: turnPrincipal } : undefined,
    );
    if (!result) {
      return c.json({ error: { code: 'QUEUE_FULL', message: 'Queue is full' } }, 429);
    }

    return c.json({ status: 'enqueued', stream_id: streamId });
  });

  // GET /api/v2/sessions/:id/optimization — настройки оптимизации контекста
  // (ADR-119). Реализация — в core-фабрике (нужна standalone/гибриду): backend
  // монтирует её ниже, единый prefix-guard покрывает доступ (инвариант 16).

  // Общая логика — в core-фабрике (backend-специфика выше). Регистрируем её
  // последней: статические/backend-only сегменты должны матчиться раньше.
  // Оптимизация контекста (ADR-119), MCP-скоуп сессии и карта обфускации живут
  // в core-фабрике — они нужны standalone/гибриду (`remote:`-сессии
  // форвардятся на backend). Свои `/:id/mcp` и `/:id/secrets` зарегистрированы
  // ВЫШЕ и сохраняют более строгую политику managed (владелец|ADMIN и
  // ADMIN|AUDITOR соответственно) — порядок регистрации оставляет её в силе.
  app.route('/', createCoreSessionRoutes(
    { requireAuth: kit.requireAuth },
    { sessionManager, eventBus, queueManager, processMessage, orchestrator, contextOptimizer, projectStore, profilesStore, requestSessionService, analytics, ...(memory ? { memory } : {}), ...(questionService ? { questionService } : {}), ...(resumeAfterQuestion ? { resumeAfterQuestion } : {}), ...(worktreeService ? { worktreeService } : {}), ...(attachments ? { attachments } : {}), ...(backgroundService ? { backgroundService } : {}), ...(approvalRegistry ? { approvalRegistry } : {}), ...(llmAvailability ? { llmAvailability } : {}), ...(executionProfileCatalog ? { executionProfileCatalog } : {}), ...(browserProfileCatalog ? { browserProfileCatalog } : {}), ...(snippetService ? { snippetService } : {}), ...(resolveProjectWorkspace ? { resolveProjectWorkspace } : {}), ...(scriptService ? { scriptService } : {}), ...(permissionConfig ? { permissionConfig } : {}), ...(commandAudit ? { commandAudit } : {}), ...(defaultWorkingDir ? { defaultWorkingDir } : {}), ...(moveService ? { moveService } : {}), ...(securityAudit ? { securityAudit } : {}), ...(recoveryBudget ? { recoveryBudget } : {}), ...(vaultSecrets ? { vaultSecrets } : {}), ...(secretAuthority ? { secretAuthority } : {}), ...(modelAccess ? { modelAccess } : {}), ...(budgetAdmission ? { budgetAdmission } : {}) },
    {
      resolveUserId: async (c) => (await kit.getCurrentUser(c))!.id,
      resolveOwner:  async (c) => (await kit.getCurrentUser(c))!.id,
      // ADR-140 Ф2: группы пользователя запроса (снимок claim'а IdP) — кладутся
      // в принципал хода при приёме ввода; нет — групп нет (fail-closed).
      resolveUserGroups: (c) => groupsOf(c.get('user') as User | undefined),
      // ACL моделей: роли **запросившего** из IdP — снимок для принципала
      // владельца сессии (применяется резолвером ядра только если это он самый;
      // в остальных случаях роли берутся из профиля владельца). Своих решений
      // «доступно/нет» здесь нет — server/model-access.ts в core.
      resolveUserRoles: (c) => (c.get('user') as User | undefined)?.roles,
      forkWithOwner: true,
      // Доступ к сессии обеспечивает единый prefix-guard ресурса (см. выше):
      // `registerAccessGuard: false` отключает собственный guard core-фабрики,
      // чтобы не появился второй источник правил.
      registerAccessGuard: false,
      // F-P1 (security-аудит): проверка `parentId` в `POST /sessions` идёт ДО
      // создания сессии (инвариант 16 — доступ к id из запроса проверяется на
      // границе). Правило — то же, что у prefix-guard (предикат
      // `sessionAccessPredicate` выше в файле); базовая проверка в опции ядра
      // трёхаргументная (без вида доступа), а родителю нужен вид **write**:
      // ребёнок пишет в него гранты, поэтому `access` фиксируем здесь.
      // Guard backend'а остаётся единственным для `:id`.
      canAccess: (session, c, userId) => sessionAccessPredicate(session, c, userId, 'write'),
      resolveCanAccessExtra: (session, c, userId, access) =>
        sessionAccessPredicate(session, c, userId, access),
      // F-P1b (security-аудит): `projectId` из ТЕЛА запроса (`POST /` —
      // создание в проекте, `PATCH /:id` — перенос, ADR-142) — идентификатор
      // чужого ресурса, prefix-guard его не видит. Уровень — редактирование
      // контента проекта (`canEditProjectContent`: owner/EDITOR; инвариант 21),
      // сквозной доступ ADMIN/LEAD даёт `resolveElevated` в core-фабрике.
      canEditProject: (c, project, userId) =>
        canEditProjectContent(c as Parameters<typeof kit.isAdmin>[0], project, userId),
      // ADR-089: сквозной обзор сессий для ADMIN/LEAD (`GET /` — список всех).
      // Вызовы `kit.isAdmin`/`hasRole` защищены `typeof` — у мок-AuthKit в тестах
      // они могут отсутствовать.
      resolveElevated: (c) => {
        const isAdmin = typeof kit.isAdmin === 'function' && kit.isAdmin(c as Parameters<typeof kit.isAdmin>[0]);
        const isLead = typeof kit.hasRole === 'function' && kit.hasRole(c as Parameters<typeof kit.hasRole>[0], 'LEAD');
        return isAdmin || isLead;
      },
      // ADR-089: проекты-участия пользователя — проектные сессии видны участникам.
      // PROP-133 §6: список — **все** проекты, где у пользователя есть роль
      // (владелец/участник/грант по группе/«всем пользователям»), а не только
      // записи в `members`. Тот же шов использует хаб подписок.
      resolveMemberProjectIds: async (c, userId) => {
        if (!projectStore) return [];
        const user = await kit.getCurrentUser(c);
        const groups = groupsOf(user);
        return resolveVisibleProjectIds(projectStore, { userId, ...(groups ? { groups } : {}) });
      },
      resolveAuthor: async (c) => (await kit.getCurrentUser(c))!.username,
      // PROP-154 (Ф1): preflight архивации сессии → core-фабрика.
      ...(archivePreflight ? { archivePreflight } : {}),
      // PROP-154 (Ф2): per-user стор (pin) — из opts wrapper'а.
      ...(userSettings ? { userSettings } : {}),
      // ADR-153 §4: роли принципала для `canUseSecret(purpose:'prompt-ref')` —
      // из IdP запроса (в standalone локальный владелец = ADMIN, инвариант 19).
      resolveSecretRoles: (c) => {
        const user = c.get('user') as User | undefined;
        return user?.roles ?? [];
      },
      // ADR-106 Ф3: принципал ответа на подтверждение — аутентифицированный
      // пользователь запроса (клиенту не доверяем) и его роли инстанса.
      resolvePermissionResponder: async (c) => {
        const user = await kit.getCurrentUser(c);
        return { kind: 'user', id: user?.id ?? '', roles: user?.roles ?? [], groups: user?.groups ?? [] };
      },
      publishRenamed: false,
      publishDeletedBefore: false,
      // Instance-wide лимиты заметок сессии (`context.stickyNotes`): роуты
      // заметок — в core-фабрике, лимиты читаются резолвером (live).
      ...(getStickyNoteLimits ? { getStickyNoteLimits } : {}),
      onSessionCreated: (userId, sessionId) => { void eventHub.subscribeToSession(userId, sessionId).catch((e: unknown) => console.warn('subscribeToSession failed:', e)); },
      onSessionDeleted: (userId, sessionId) => { eventHub.unsubscribeFromSession(userId, sessionId); },
      onSessionForked:  (userId, sessionId) => { void eventHub.subscribeToSession(userId, sessionId).catch((e: unknown) => console.warn('subscribeToSession failed:', e)); },
      promptMiddleware: [createRateLimiter(30, 60_000)],
      forkMiddleware: [forkRateLimit],
      mergeMiddleware: [mergeRateLimit],
      resolveDefaultAgent,
      // ADR-036: право видеть РЕАЛЬНЫЕ значения секретов (плейсхолдер → значение)
      // в обычном чтении сессии (`GET /sessions/:id`, `GET /sessions/:id/messages`,
      // список сессий): владелец сессии + `ADMIN` — тот же набор привилегий, что
      // у раскрытия в `GET /:id/secrets` (ADR-151, аудит F-4). Остальным читателям
      // (участник проекта VIEWER/EDITOR, владелец проекта, LEAD без владения,
      // `AUDITOR`) значения вычищаются из ответа — ключи-плейсхолдеры остаются.
      //
      // `AUDITOR` сюда НЕ входит осознанно: аудит наблюдает, но материал не
      // раскрывает. Роль отсекается в core (`resolveAuditor` ниже), иначе она
      // вернулась бы через эту же политику.
      canRevealSecrets: async (c, session) => {
        const user = await kit.getCurrentUser(c);
        if (!user) return false;
        const ctx = c as Parameters<typeof kit.isAdmin>[0];
        if (typeof kit.isAdmin === 'function' && kit.isAdmin(ctx)) return true;
        return (session.ownerId ?? session.userId) === user.id;
      },
      // ADR-151 (аудит F-4): роль аудита инстанса — маски карты обфускации без
      // раскрытия значений. Проверка — в одной точке core (`resolveCanRevealSecrets`),
      // поэтому одинаково закрывает и чтение сессии, и `GET /:id/secrets`.
      resolveAuditor: (c) =>
        typeof kit.hasRole === 'function' &&
        kit.hasRole(c as Parameters<typeof kit.hasRole>[0], 'AUDITOR'),
      // ADR-052 (этап I): scope-гейт service-key (i18n-403).
      scopeGuard,
      messages: {
        sessionNotFound: (c) => t('errors.notFound.session', undefined, c),
        forbidden: (c) => t('auth.forbidden', undefined, c),
        contentRequired: (c) => t('errors.validation.contentRequired', undefined, c),
        queueFull: (c, max) => t('errors.chat.queueFull', { max }, c),
        steerLimitExceeded: (c, max) => t('errors.chat.steerLimitExceeded', { max }, c),
        // Отключённые провайдер/модель — понятные 400 до постановки в очередь.
        providerDisabled: (c, provider) => t('errors.chat.providerDisabled', { provider }, c),
        modelDisabled: (c, provider, model) => t('errors.chat.modelDisabled', { provider, model }, c),
        // Лимиты заметок сессии (`context.stickyNotes`) — instance-wide.
        noteNotFound: (c) => t('errors.notFound.note', undefined, c),
        noteLimitReached: (c, max) => t('errors.conflict.noteLimitReached', { max }, c),
        noteTooLong: (c, max) => t('errors.validation.noteTooLong', { max }, c),
        // Пользовательский ввод в дочернюю сессию саб-агента запрещён
        // (403 `SUBAGENT_INPUT_BLOCKED`).
        subagentInputBlocked: (c) => t('errors.chat.subagentInputBlocked', undefined, c),
        // F-P1 (security-аудит): `parentId` в `POST /sessions` ссылается на
        // несуществующую/недоступную сессию (400 `VALIDATION_ERROR`).
        parentNotFound: (c) => t('errors.validation.parentSessionNotFound', undefined, c),
      },
    },
  ));

  return app;
}
