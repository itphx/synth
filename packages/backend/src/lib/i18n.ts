import type { Context } from 'hono';

type Locale = 'en' | 'ru';
type Dictionary = Record<string, string>;

const en: Dictionary = {
  // Not found errors
  'errors.notFound.session': 'Session not found',
  'errors.archived.session': 'The session is archived — changes are forbidden',
  'errors.notFound.project': 'Project not found',
  'errors.notFound.provider': 'Provider not found',
  'errors.notFound.model': 'Model not found',
  'errors.notFound.agent': 'Agent not found',
  'errors.notFound.message': 'Message not found',
  'errors.notFound.messageIndex': 'Message not found at index',
  'errors.notFound.user': 'User not found',
  'errors.notFound.file': 'File not found',
  'errors.notFound.favicon': 'Favicon not found',
  'errors.notFound.route': 'Not found: {method} {path}',
  'errors.notFound.agentOverride': 'Override not found',
  'errors.notFound.identity': 'Linked identity not found',
  'errors.notFound.identityClaim': 'Confirmation code is invalid (unknown, expired, or already used)',

  // Validation errors
  'errors.validation.contentRequired': 'content is required',
  'errors.validation.nameRequired': 'name is required',
  'errors.validation.idRequired': 'id is required',
  'errors.validation.modelIdQueryRequired': 'model id is required: ?id=<provider/model>',
  'errors.validation.invalidAgentId': 'Agent ID may contain only Latin letters, digits, hyphen and underscore',
  'errors.validation.invalidRoleFile': 'Role file name must be a plain file name without paths and ".."',
  'errors.validation.invalidEffort': 'Invalid effort tier (allowed: low, medium, high, xhigh, max)',
  'errors.validation.invalidModelPair': 'No such model in the catalog: {provider}/{model}. Available: {available}',
  'errors.validation.unknownModel': 'Model not found in the catalog: "{model}". Specify a provider or pick a model from the catalog',
  'errors.validation.ambiguousModel': 'Model "{model}" exists for several providers ({providers}) — specify a provider',
  'errors.validation.providerWithoutModel':
    'Provider "{provider}" has no default model — choose a model for the agent',
  'errors.validation.urlRequired': 'url is required',
  'errors.validation.invalidUrl': 'Invalid URL',
  'errors.validation.timeoutInvalid': 'timeout must be an integer 1..3600 (seconds)',
  'errors.validation.numCtxInvalid': 'num_ctx must be an integer > 0',
  'errors.validation.retryInvalid': 'retry must be an object with maxAttempts (integer 0..10) and delaysMs (array of integers 0..120000)',
  'errors.validation.apiKeyRequired': 'api_key is required',
  'errors.validation.usernameRequired': 'username is required',
  'errors.validation.groupsRequired': 'groups is required',
  'errors.validation.expectedFilesArray': 'expected { files: string[] }',
  'errors.validation.claimCodeRequired': 'Confirmation code is required',
  // F-P1 (security-аудит): `parentId` в теле `POST /sessions` — нет такой сессии.
  'errors.validation.parentSessionNotFound': 'Parent session not found',
  'errors.validation.invalidUsername': 'Invalid username',

  // PROP-133: каталог пользователей (`GET /api/v2/users/directory`)
  'errors.validation.invalidDirectoryLimit': 'Invalid limit value (an integer 0..200)',
  'errors.validation.invalidDirectoryOffset': 'Invalid offset value (an integer >= 0)',

  // PROP-054: точечные операции плана/журнала/инвариантов проекта
  'errors.validation.invalidPlanBody': 'Invalid plan request payload',
  'errors.validation.invalidLogBody': 'Invalid project log request payload',
  'errors.validation.invalidInvariantsBody': 'Invalid project invariants payload',
  'errors.unavailable.remoteProject': 'The operation is not available for a remote project',

  // ADR-089: приём внешних событий
  'errors.validation.invalidEvent': 'Invalid event payload',
  'errors.validation.invalidBinding': 'Invalid binding payload',
  'errors.notFound.binding': 'Binding not found',
  'errors.validation.invalidRule': 'Invalid routing rule payload',
  'errors.notFound.rule': 'Routing rule not found',
  'errors.validation.unknownAgent': 'Unknown agent in routing rule',
  'errors.validation.invalidEventKey': 'Invalid event API key',
  'errors.validation.invalidEventKeyUpdate': 'Invalid event API key update',
  'errors.notFound.eventKey': 'Event API key not found',

  // ADR-052 (этап I): service-key
  'errors.validation.invalidServiceKey': 'Invalid service key payload',
  // PROP-154 (Ф2): невалидное тело `/api/v2/user-settings` (не объект / `pinned`|`favorite` не boolean).
  'errors.validation.invalidUserSettingsBody': 'Invalid user-settings request body',
  'errors.notFound.serviceKey': 'Service key not found',
  'errors.notFound.credential': 'External access not found',
  'errors.conflict.serviceKeyLabel': 'Service key label is already used',
  'errors.forbidden.scopeRequired': 'Insufficient permissions: required scope is missing',
  'errors.forbidden.projectForbidden': 'Project is not available for this service key',
  'errors.rateLimited.serviceKey': 'Service key rate limit exceeded',

  // ADR-090 Ф7 (Уровень 2): server-scoped токен плагина
  'errors.forbidden.pluginIdMismatch': 'Plugin token: the X-Synth-Plugin-Id header does not match the key plugin_id',
  'errors.forbidden.pluginNotAllowed': 'Plugin token: the plugin is not in the server allow-list',

  // ADR-101 (Э6): пайплайны проекта, прогоны, шаблоны инстанса
  'errors.notFound.pipeline': 'Pipeline not found',
  'errors.notFound.pipelineRun': 'Pipeline run not found',
  'errors.notFound.pipelineTemplate': 'Pipeline template not found',
  'errors.validation.invalidPipelineBody': 'Invalid pipeline request payload',
  'errors.validation.invalidPipelineSpec': 'Invalid pipeline specification',
  'errors.validation.projectIdRequired': 'projectId is required',
  'errors.conflict.pipelineNotPublished': 'The pipeline has no published version',
  'errors.conflict.pipelineInvalidState': 'The run is not waiting for a human decision',
  'errors.conflict.pipelineNothingToPublish': 'There is no draft to publish',
  'errors.conflict.pipelineRunFinished': 'The run is already finished',
  'errors.conflict.pipelineTemplateUnsupported': 'The template cannot be instantiated as a pipeline',

  // PROP-096/097: единый реестр фоновых прогонов
  'errors.notFound.backgroundRun': 'Background run not found',
  'errors.notFound.backgroundRunSession': 'Session of the background run not found',
  'errors.validation.invalidBackgroundRunQuery': 'Invalid background run filter',
  'errors.validation.backgroundRunLogKind': 'Logs are available for background processes only',
  'errors.notFound.processLog': 'Background process log not found',
  'errors.conflict.backgroundRunFinished': 'The background run is already finished',
  'errors.conflict.backgroundRunNotStoppable': 'The background run is not controlled by this instance',
  'errors.conflict.backgroundRunActive': 'The background run is still running',

  // ADR-102: отчёты аналитики (только чтение)
  'errors.validation.invalidAnalyticsPeriod': 'Invalid period: expected a date in YYYY-MM-DD (UTC)',
  'errors.validation.invalidAnalyticsRange': 'Period start is later than period end',
  'errors.validation.invalidAnalyticsGroupBy': 'Invalid grouping axis (groupBy)',
  'errors.validation.invalidAnalyticsOption': 'Invalid report parameter (report/format)',
  'errors.forbidden.analytics': 'Insufficient permissions for this report',

  // ADR-107 / PROP-047: портал памяти (чтение + мутации индексов, М2)
  'errors.validation.invalidMemoryStatus': 'Invalid memory fact status filter',
  'errors.validation.invalidMemoryState': 'Invalid memory index state filter',
  'errors.validation.invalidMemoryLimit': 'Invalid limit value (an integer 1..200)',
  'errors.validation.invalidMemoryOffset': 'Invalid offset value (an integer >= 0)',
  'errors.notFound.memoryFact': 'Memory fact not found',
  'errors.unavailable.memory': 'Memory storage is unavailable',
  'errors.validation.invalidMemoryBody': 'Invalid memory request payload',
  'errors.validation.invalidMemorySource': 'Invalid memory index source (expected files or facts)',
  'errors.validation.memoryProjectRequired': 'A memory index is built in a project: projectId is required',
  'errors.notFound.memoryProject': 'Project not found',
  'errors.validation.memoryWorkspaceRequired': 'The project has no workspace: a file index cannot be built',
  'errors.unavailable.memoryProvider': 'The memory provider is unavailable: the memory plugin is not active',
  // PROP-135 (execution profiles/pools admin API)
  'errors.validation.executionPoolKey': 'Invalid execution pool key (expected instance:<class>:<profile> or <project|session>:<id>:<class>:<profile>)',
  'errors.unavailable.executionProvider': 'The execution pool provider is unavailable: dynamic pools require execution.remote.provider=http',
  'errors.notFound.executionPool': 'Execution pool not found',
  'errors.notFound.memoryIndex': 'Memory index not found',
  'errors.failed.memoryIndex': 'Failed to perform the memory index operation',
  'memory.indexCreated': 'Memory index created',
  'errors.validation.invalidMemoryThreshold':
    'Invalid memory consolidation threshold (expected a number 0.5..0.99)',
  'errors.failed.memoryConsolidation': 'Failed to consolidate memory',
  'memory.consolidated': 'Memory consolidation completed',
  'errors.validation.invalidMemoryGraphDepth': 'Invalid memory graph depth (an integer 1..3)',
  'errors.validation.invalidMemoryGraphLimit': 'Invalid memory graph limit (an integer 1..200)',
  'errors.validation.invalidMemoryGraphEntity':
    'Invalid memory graph entity (a non-empty string of at most 200 characters)',
  'errors.failed.memoryGraph': 'Failed to read the memory graph',

  // ADR-052 (этап II): исходящие webhooks
  'errors.validation.invalidWebhook': 'Invalid webhook subscription payload',
  'errors.notFound.webhook': 'Webhook subscription not found',
  'errors.conflict.webhookLabel': 'Webhook label is already used',
  'errors.validation.webhookTargetForbidden': 'Webhook target URL is not allowed by security policy',
  'errors.unavailable.webhooksDisabled': 'Webhook delivery is disabled',

  // ADR-091/ADR-092: обслуживание инстанса (backup/restore/doctor/migrate)
  'errors.validation.invalidMaintenanceBody': 'Invalid maintenance request payload',
  'errors.validation.maintenanceConfirmRequired': 'Confirmation is required (confirm: true)',
  'errors.validation.invalidBackupName': 'Invalid backup archive name',
  'errors.validation.invalidRestoreArchive': 'Backup archive failed validation',
  'errors.notFound.backup': 'Backup archive not found',
  'errors.conflict.schemaTooNew': 'Instance data is newer than this Synth version; update Synth',
  'errors.payloadTooLarge': 'Uploaded file exceeds the allowed size',
  'errors.validation.invalidAuditLimit': 'Invalid limit value (an integer 1..500)',
  'errors.validation.invalidAuditOp': 'Unknown maintenance journal operation',
  'errors.validation.encryptedRestoreUnsupported':
    'The archive is encrypted — decryption is available only via the CLI (synth restore <archive.enc>); the key is not available to the server.',
  'errors.unavailable.restartUnsupported':
    'Restart is unavailable: the instance runs without a supervisor (SYNTH_RESTART_MODE=disabled).',
  'errors.unavailable.toolPairRepairUnavailable':
    'Tool-pair cleanup is unavailable: no session manager or history source in this mode',
  'errors.validation.invalidToolPairLimit': 'Invalid tool-pair cleanup limit (an integer 1..500)',

  // ADR-091 (этап 2): перенос проекта (экспорт/импорт)
  'errors.validation.projectImportBody': 'Invalid project import request (multipart archive file is required)',
  'errors.validation.invalidProjectArchive': 'Project archive is invalid or corrupted',
  'errors.validation.projectArchiveChecksum': 'Project archive checksum mismatch',
  'errors.validation.projectWorkspaceRestore': 'Failed to restore the project workspace',
  'errors.conflict.projectNameInUse': 'A project with this name already exists',

  // Conflict errors
  'errors.conflict.usernameExists': 'A user with this username already exists',
  'errors.conflict.emailExists': 'A user with this email already exists',
  'errors.conflict.usernameTaken': 'Username is taken',
  'errors.conflict.emailTaken': 'Email is taken',
  'errors.conflict.eventKeyLabel': 'Event API key label is already used',
  'errors.conflict.identityClaim': 'This identity is already linked to another profile',

  // Other errors
  'errors.providerDisabled': 'Provider is disabled',
  'errors.connectionError': 'Connection error',
  'errors.faviconFetchError': 'Error fetching favicon',
  'errors.generic': 'Error',
  'errors.rateLimited.eventKey': 'Event API key rate limit exceeded',
  'errors.rateLimited.identityClaim': 'Too many identity confirmation attempts, try again later',
  // Слишком частые попытки входа по паролю (ROPC, `POST /auth/login`).
  'errors.rateLimited.authLogin': 'Too many login attempts, try again later',
  'errors.unavailable.eventsDisabled': 'External event ingestion is disabled',
  // A2 «Живой обрыв связи с БД»: потеря связи у живого инстанса (503).
  'errors.unavailable.storageLost':
    'Storage is unavailable: the connection to the database was lost. The instance waits for the connection to recover (checked every 15 s) and restarts if it does not return.',
  'errors.internal': 'Internal server error',

  // Auth
  'auth.unauthorized': 'Authentication required',
  'auth.forbidden': 'Access denied',
  'auth.invalidApiKey': 'Invalid API key',
  'auth.oidcDisabled': 'OIDC is disabled',
  'auth.oidcStateMismatch': 'OIDC state mismatch',
  'auth.oidcExchangeFailed': 'OIDC authentication failed',
  'auth.credentialsRequired': 'Enter username and password',
  'auth.oidcLoginFailed': 'Invalid username or password',
  'auth.spaLoginDisabled': 'Use single sign-on (SSO)',

  // Locales
  'locales.ru.nativeName': 'Russian',

  // Chat
  'errors.chat.queueFull': 'Queue is full (max {max} messages)',
  // Отключённые провайдер/модель — отказ до постановки в очередь.
  'errors.chat.providerDisabled': 'Provider "{provider}" is disabled — choose another model',
  'errors.chat.modelDisabled': 'Model {provider}/{model} is disabled — choose another model',
  // ACL моделей (п.2 «ограничение доступа к моделям»): модель есть в каталоге,
  // но недоступна этому пользователю (тот же код `MODEL_FORBIDDEN`, что у HTTP).
  'errors.chat.modelForbidden': 'Model {provider}/{model} is not available to this user — choose another model',
  'errors.chat.steerLimitExceeded':
    'Steering limit reached (max {max} injected messages per turn)',
  // ADR-106 Ф3: подтверждение не принято (нет гранта / повторный ответ / чужой ход).
  'errors.chat.approvalDenied': 'Approval was not accepted: {reason}',
  // Пользовательский ввод в дочернюю сессию саб-агента запрещён (UI + ядро).
  'errors.chat.subagentInputBlocked':
    'User input into a subagent child session is blocked — instructions are delivered by the parent agent',
  // Лимиты заметок сессии (`context.stickyNotes`).
  'errors.notFound.note': 'Note not found',
  'errors.validation.noteTooLong': 'Note text is too long (max {max} characters)',
  'errors.conflict.noteLimitReached': 'Session note limit reached (max {max})',

  // Stub
  'stub.llmNotConnected': '[Stub] You said: "{content}". LLM engine is not connected yet.',
};

const ru: Dictionary = {
  // Not found errors
  'errors.notFound.session': 'Сессия не найдена',
  'errors.archived.session': 'Сессия в архиве — изменения запрещены',
  'errors.notFound.project': 'Проект не найден',
  'errors.notFound.provider': 'Провайдер не найден',
  'errors.notFound.model': 'Модель не найдена',
  'errors.notFound.agent': 'Агент не найден',
  'errors.notFound.message': 'Сообщение не найдено',
  'errors.notFound.messageIndex': 'Сообщение не найдено по индексу',
  'errors.notFound.user': 'Пользователь не найден',
  'errors.notFound.file': 'Файл не найден',
  'errors.notFound.favicon': 'Favicon не найден',
  'errors.notFound.route': 'Не найдено: {method} {path}',
  'errors.notFound.agentOverride': 'Override не найден',
  'errors.notFound.identity': 'Привязанная идентичность не найдена',
  'errors.notFound.identityClaim': 'Код подтверждения недействителен (неизвестен, истёк или использован)',

  // Validation errors
  'errors.validation.contentRequired': 'content обязателен',
  'errors.validation.nameRequired': 'name обязателен',
  'errors.validation.idRequired': 'id обязателен',
  'errors.validation.modelIdQueryRequired': 'id модели обязателен: ?id=<provider/model>',
  'errors.validation.invalidAgentId': 'ID агента может содержать только латиницу, цифры, дефис и подчёркивание',
  'errors.validation.invalidRoleFile': 'Имя файла роли должно быть именем файла без путей и «..»',
  'errors.validation.invalidEffort': 'Некорректный тир усилия (effort): допустимые значения — low, medium, high, xhigh, max',
  'errors.validation.invalidModelPair': 'Модели нет в каталоге: {provider}/{model}. Доступные: {available}',
  'errors.validation.unknownModel': 'Модель не найдена в каталоге: "{model}". Укажите провайдера или выберите модель из каталога',
  'errors.validation.ambiguousModel': 'Модель «{model}» есть у нескольких провайдеров ({providers}) — укажите провайдера',
  'errors.validation.providerWithoutModel':
    'У провайдера «{provider}» не задана модель по умолчанию — выберите модель агенту',
  'errors.validation.urlRequired': 'URL не указан',
  'errors.validation.invalidUrl': 'Некорректный URL',
  'errors.validation.timeoutInvalid': 'timeout должен быть целым числом 1..3600 (сек)',
  'errors.validation.numCtxInvalid': 'num_ctx должен быть целым числом > 0',
  'errors.validation.retryInvalid': 'retry должен быть объектом с ключами maxAttempts (целое 0..10) и delaysMs (массив целых 0..120000)',
  'errors.validation.apiKeyRequired': 'api_key обязателен',
  'errors.validation.usernameRequired': 'username обязателен',
  'errors.validation.groupsRequired': 'groups обязательны',
  'errors.validation.expectedFilesArray': 'expected { files: string[] }',
  'errors.validation.claimCodeRequired': 'Укажите код подтверждения',
  // F-P1 (security-аудит): `parentId` в теле `POST /sessions` — нет такой сессии.
  'errors.validation.parentSessionNotFound': 'Родительская сессия не найдена',
  'errors.validation.invalidUsername': 'Некорректное имя пользователя',

  // PROP-133: каталог пользователей (`GET /api/v2/users/directory`)
  'errors.validation.invalidDirectoryLimit': 'Некорректное значение limit (целое 0..200)',
  'errors.validation.invalidDirectoryOffset': 'Некорректное значение offset (целое ≥ 0)',

  // PROP-054: точечные операции плана/журнала/инвариантов проекта
  'errors.validation.invalidPlanBody': 'Некорректное тело запроса плана',
  'errors.validation.invalidLogBody': 'Некорректное тело запроса журнала проекта',
  'errors.validation.invalidInvariantsBody': 'Некорректное тело запроса инвариантов проекта',
  'errors.unavailable.remoteProject': 'Операция недоступна для удалённого проекта',

  // ADR-089: приём внешних событий
  'errors.validation.invalidEvent': 'Некорректное тело события',
  'errors.validation.invalidBinding': 'Некорректное тело биндинга',
  'errors.notFound.binding': 'Биндинг не найден',
  'errors.validation.invalidRule': 'Некорректное тело правила маршрутизации',
  'errors.notFound.rule': 'Правило маршрутизации не найдено',
  'errors.validation.unknownAgent': 'Неизвестный агент в правиле маршрутизации',
  'errors.validation.invalidEventKey': 'Неверный API-ключ события',
  'errors.validation.invalidEventKeyUpdate': 'Некорректное тело обновления API-ключа события',
  'errors.notFound.eventKey': 'API-ключ события не найден',

  // ADR-052 (этап I): service-key
  'errors.validation.invalidServiceKey': 'Некорректное тело service-key',
  // PROP-154 (Ф2): невалидное тело `/api/v2/user-settings` (не объект / `pinned`|`favorite` не boolean).
  'errors.validation.invalidUserSettingsBody': 'Некорректное тело запроса user-settings',
  'errors.notFound.serviceKey': 'Service-key не найден',
  // ADR-105 (Ф3): внешний доступ (OAuth-кред) не найден.
  'errors.notFound.credential': 'Внешний доступ не найден',
  'errors.conflict.serviceKeyLabel': 'Метка service-key уже используется',
  'errors.forbidden.scopeRequired': 'Недостаточно прав: отсутствует требуемый scope',
  'errors.forbidden.projectForbidden': 'Проект недоступен для этого service-key',
  'errors.rateLimited.serviceKey': 'Превышен лимит запросов по service-key',

  // ADR-090 Ф7 (Уровень 2): server-scoped токен плагина
  'errors.forbidden.pluginIdMismatch': 'Токен плагина: заголовок X-Synth-Plugin-Id не совпадает с plugin_id ключа',
  'errors.forbidden.pluginNotAllowed': 'Токен плагина: плагина нет в серверном allow-list',

  // ADR-101 (Э6): пайплайны проекта, прогоны, шаблоны инстанса
  'errors.notFound.pipeline': 'Пайплайн не найден',
  'errors.notFound.pipelineRun': 'Прогон пайплайна не найден',
  'errors.notFound.pipelineTemplate': 'Шаблон пайплайна не найден',
  'errors.validation.invalidPipelineBody': 'Некорректное тело запроса пайплайна',
  'errors.validation.invalidPipelineSpec': 'Некорректная спецификация пайплайна',
  'errors.validation.projectIdRequired': 'Не указан projectId',
  'errors.conflict.pipelineNotPublished': 'У пайплайна нет опубликованной версии',
  'errors.conflict.pipelineInvalidState': 'Прогон не ожидает решения человека',
  'errors.conflict.pipelineNothingToPublish': 'Нет черновика для публикации',
  'errors.conflict.pipelineRunFinished': 'Прогон уже завершён',
  'errors.conflict.pipelineTemplateUnsupported': 'Шаблон нельзя инстанцировать в пайплайн',

  // PROP-096/097: единый реестр фоновых прогонов
  'errors.notFound.backgroundRun': 'Фоновый прогон не найден',
  'errors.notFound.backgroundRunSession': 'Сессия фонового прогона не найдена',
  'errors.validation.invalidBackgroundRunQuery': 'Некорректный фильтр фоновых прогонов',
  'errors.validation.backgroundRunLogKind': 'Логи доступны только для фоновых процессов',
  'errors.notFound.processLog': 'Лог фонового процесса не найден',
  'errors.conflict.backgroundRunFinished': 'Фоновый прогон уже завершён',
  'errors.conflict.backgroundRunNotStoppable': 'Фоновый прогон не контролируется этим инстансом',
  'errors.conflict.backgroundRunActive': 'Фоновый прогон ещё выполняется',

  // ADR-102: отчёты аналитики (только чтение)
  'errors.validation.invalidAnalyticsPeriod': 'Некорректный период: ожидается дата YYYY-MM-DD (UTC)',
  'errors.validation.invalidAnalyticsRange': 'Начало периода позже конца периода',
  'errors.validation.invalidAnalyticsGroupBy': 'Некорректная ось группировки (groupBy)',
  'errors.validation.invalidAnalyticsOption': 'Некорректный параметр отчёта (report/format)',
  'errors.forbidden.analytics': 'Недостаточно прав для отчёта',

  // ADR-107 / PROP-047: портал памяти (чтение + мутации индексов, М2)
  'errors.validation.invalidMemoryStatus': 'Некорректный фильтр статуса факта памяти',
  'errors.validation.invalidMemoryState': 'Некорректный фильтр состояния индекса памяти',
  'errors.validation.invalidMemoryLimit': 'Некорректное значение limit (целое 1..200)',
  'errors.validation.invalidMemoryOffset': 'Некорректное значение offset (целое ≥ 0)',
  'errors.notFound.memoryFact': 'Факт памяти не найден',
  'errors.unavailable.memory': 'Хранилище памяти недоступно',
  'errors.validation.invalidMemoryBody': 'Некорректное тело запроса памяти',
  'errors.validation.invalidMemorySource': 'Некорректный источник индекса памяти (ожидается files или facts)',
  'errors.validation.memoryProjectRequired': 'Индекс памяти строится в проекте: укажите projectId',
  'errors.notFound.memoryProject': 'Проект не найден',
  'errors.validation.memoryWorkspaceRequired': 'У проекта нет рабочего каталога: индекс файлов строить негде',
  'errors.unavailable.memoryProvider': 'Провайдер памяти недоступен: плагин памяти не активен',
  // PROP-135: admin-API профилей и пулов исполнения
  'errors.validation.executionPoolKey':
    'Некорректный ключ пула исполнения (ожидается instance:<class>:<profile> или <project|session>:<id>:<class>:<profile>)',
  'errors.unavailable.executionProvider':
    'Провайдер пулов исполнения недоступен: динамические пулы требуют execution.remote.provider=http',
  'errors.notFound.executionPool': 'Пул исполнения не найден',
  'errors.notFound.memoryIndex': 'Индекс памяти не найден',
  'errors.failed.memoryIndex': 'Не удалось выполнить операцию с индексом памяти',
  'memory.indexCreated': 'Индекс памяти создан',
  'errors.validation.invalidMemoryThreshold':
    'Некорректный порог консолидации памяти (ожидается число 0.5..0.99)',
  'errors.failed.memoryConsolidation': 'Не удалось выполнить консолидацию памяти',
  'memory.consolidated': 'Консолидация памяти выполнена',
  'errors.validation.invalidMemoryGraphDepth': 'Некорректная глубина графа памяти (целое 1..3)',
  'errors.validation.invalidMemoryGraphLimit': 'Некорректное значение limit графа памяти (целое 1..200)',
  'errors.validation.invalidMemoryGraphEntity':
    'Некорректная сущность графа памяти (непустая строка длиной до 200 символов)',
  'errors.failed.memoryGraph': 'Не удалось прочитать граф памяти',

  // ADR-052 (этап II): исходящие webhooks
  'errors.validation.invalidWebhook': 'Некорректное тело webhook-подписки',
  'errors.notFound.webhook': 'Webhook-подписка не найдена',
  'errors.conflict.webhookLabel': 'Метка webhook уже используется',
  'errors.validation.webhookTargetForbidden': 'Целевой URL webhook запрещён политикой безопасности',
  'errors.unavailable.webhooksDisabled': 'Доставка webhooks отключена',

  // ADR-091/ADR-092: обслуживание инстанса (backup/restore/doctor/migrate)
  'errors.validation.invalidMaintenanceBody': 'Некорректное тело запроса обслуживания',
  'errors.validation.maintenanceConfirmRequired': 'Требуется подтверждение (confirm: true)',
  'errors.validation.invalidBackupName': 'Некорректное имя архива',
  'errors.validation.invalidRestoreArchive': 'Архив не прошёл проверку',
  'errors.notFound.backup': 'Архив не найден',
  'errors.conflict.schemaTooNew': 'Данные новее версии Synth; обновите Synth',
  'errors.payloadTooLarge': 'Загруженный файл превышает допустимый размер',
  'errors.validation.invalidAuditLimit': 'Некорректное значение limit (целое 1..500)',
  'errors.validation.invalidAuditOp': 'Неизвестная операция журнала обслуживания',
  'errors.validation.encryptedRestoreUnsupported':
    'Архив зашифрован — расшифровка доступна только через CLI (synth restore <archive.enc>); ключ серверу недоступен.',
  'errors.unavailable.restartUnsupported':
    'Рестарт недоступен: инстанс запущен без супервизора (SYNTH_RESTART_MODE=disabled).',
  'errors.unavailable.toolPairRepairUnavailable':
    'Чистка tool-пар недоступна: нет менеджера сессий или источника истории в этом режиме',
  'errors.validation.invalidToolPairLimit': 'Некорректное значение limit чистки tool-пар (целое 1..500)',

  // ADR-091 (этап 2): перенос проекта (экспорт/импорт)
  'errors.validation.projectImportBody': 'Некорректный запрос импорта проекта (нужен multipart-файл архива)',
  'errors.validation.invalidProjectArchive': 'Архив проекта недействителен или повреждён',
  'errors.validation.projectArchiveChecksum': 'Контрольная сумма архива проекта не совпадает',
  'errors.validation.projectWorkspaceRestore': 'Не удалось восстановить рабочий каталог проекта',
  'errors.conflict.projectNameInUse': 'Проект с таким именем уже существует',

  // Conflict errors
  'errors.conflict.usernameExists': 'Пользователь с таким именем уже существует',
  'errors.conflict.emailExists': 'Пользователь с таким email уже существует',
  'errors.conflict.usernameTaken': 'Имя занято',
  'errors.conflict.emailTaken': 'Email занят',
  'errors.conflict.eventKeyLabel': 'Метка API-ключа события уже используется',
  'errors.conflict.identityClaim': 'Эта идентичность уже привязана к другому профилю',

  // Other errors
  'errors.providerDisabled': 'Провайдер отключён',
  'errors.connectionError': 'Ошибка подключения',
  'errors.faviconFetchError': 'Ошибка получения favicon',
  'errors.generic': 'Ошибка',
  'errors.rateLimited.eventKey': 'Превышен лимит запросов по API-ключу события',
  'errors.rateLimited.identityClaim': 'Слишком много попыток подтверждения идентичности, повторите позже',
  // Слишком частые попытки входа по паролю (ROPC, `POST /auth/login`).
  'errors.rateLimited.authLogin': 'Слишком много попыток входа, повторите позже',
  'errors.unavailable.eventsDisabled': 'Приём внешних событий отключён',
  // A2 «Живой обрыв связи с БД»: потеря связи у живого инстанса (503).
  'errors.unavailable.storageLost':
    'Хранилище недоступно: связь с БД потеряна. Инстанс ждёт восстановления связи (проверка каждые 15 с) и перезапустится, если она не вернётся.',
  'errors.internal': 'Внутренняя ошибка сервера',

  // Auth
  'auth.unauthorized': 'Требуется аутентификация',
  'auth.forbidden': 'Доступ запрещён',
  'auth.invalidApiKey': 'Неверный API-ключ',
  'auth.oidcDisabled': 'OIDC отключён',
  'auth.oidcStateMismatch': 'Сбой проверки state в OIDC',
  'auth.oidcExchangeFailed': 'Не удалось пройти OIDC-аутентификацию',
  'auth.credentialsRequired': 'Введите логин и пароль',
  'auth.oidcLoginFailed': 'Неверный логин или пароль',
  'auth.spaLoginDisabled': 'Используйте единый вход (SSO)',

  // Locales
  'locales.ru.nativeName': 'Русский',

  // Chat
  'errors.chat.queueFull': 'Очередь переполнена (максимум {max} сообщений)',
  // Отключённые провайдер/модель — отказ до постановки в очередь.
  'errors.chat.providerDisabled': 'Провайдер «{provider}» отключён — выберите другую модель',
  'errors.chat.modelDisabled': 'Модель {provider}/{model} отключена — выберите другую модель',
  // ACL моделей (п.2 «ограничение доступа к моделям»): модель есть в каталоге,
  // но недоступна этому пользователю (тот же код `MODEL_FORBIDDEN`, что у HTTP).
  'errors.chat.modelForbidden':
    'Модель {provider}/{model} недоступна этому пользователю — выберите другую модель',
  'errors.chat.steerLimitExceeded':
    'Достигнут лимит вмешательств в ход (максимум {max} сообщений на ход)',
  // ADR-106 Ф3: подтверждение не принято (нет гранта / повторный ответ / чужой ход).
  'errors.chat.approvalDenied': 'Подтверждение не принято: {reason}',
  // Пользовательский ввод в дочернюю сессию саб-агента запрещён (UI + ядро).
  'errors.chat.subagentInputBlocked':
    'Ввод пользователя в дочернюю сессию саб-агента запрещён — указания передаёт родительский агент',
  // Лимиты заметок сессии (`context.stickyNotes`).
  'errors.notFound.note': 'Заметка не найдена',
  'errors.validation.noteTooLong': 'Текст заметки слишком длинный (максимум {max} символов)',
  'errors.conflict.noteLimitReached': 'Достигнут лимит заметок сессии (максимум {max})',

  // Stub
  'stub.llmNotConnected': '[Заглушка] Вы сказали: "{content}". LLM-движок ещё не подключён.',
};

const dictionaries: Record<Locale, Dictionary> = { en, ru };

function resolveLocale(c?: Context): Locale {
  if (!c) return 'ru';
  const header = c.req.header('Accept-Language');
  if (header) {
    const first = header.split(',')[0]?.trim().slice(0, 2);
    if (first === 'en') return 'en';
  }
  return 'ru';
}

function formatMessage(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, key) => {
    const val = params[key];
    return val !== undefined ? String(val) : `{${key}}`;
  });
}

export function t(key: string, params?: Record<string, string | number>, c?: Context): string {
  const locale = resolveLocale(c);
  const dict = dictionaries[locale];
  const template = dict[key];
  if (!template) {
    // Fallback: try English, then return key
    const enTemplate = dictionaries.en[key];
    return formatMessage(enTemplate || key, params);
  }
  return formatMessage(template, params);
}

export function getLocale(c?: Context): Locale {
  return resolveLocale(c);
}

export function getTranslations(locale: Locale): Dictionary {
  return { ...dictionaries[locale] };
}
