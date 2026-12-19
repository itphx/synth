import type { SynthConfig } from './types.js';
import {
  DEFAULT_MCP_PRIVATE_CIDRS,
  DEFAULT_EGRESS_TOOLS_POLICY,
  DEFAULT_EGRESS_WEBHOOKS_POLICY,
  DEFAULT_EGRESS_LOG,
  GlobalRole,
} from '../types/index.js';
import { DEFAULT_MAX_UPLOAD_BYTES, DEFAULT_MAX_READ_BYTES, DEFAULT_MAX_PREVIEW_BYTES } from '../types/index.js';
import { DEFAULT_PROMPT_BLOCK_MAX_CHARS, DEFAULT_LLM_FILTER_TIMEOUT_MS } from '../types/index.js';
import {
  DEFAULT_PLUGIN_REGISTRY,
  DEFAULT_PLUGIN_TRUSTED_REGISTRIES,
} from '../types/plugin-registry.js';
import {
  DEFAULT_SESSION_MAX_AGE_MINUTES,
  DEFAULT_AUTH_LOGIN_RATE_LIMIT_MAX,
  DEFAULT_AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS,
  DEFAULT_EXECUTION_BROWSER_MCP_SERVER,
  DEFAULT_EXECUTION_BROWSER_PROFILE,
  DEFAULT_EXECUTION_BROWSER_TIMEOUT_MS,
  DEFAULT_EXECUTION_PROVISIONER_TIMEOUT_MS,
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_OBFUSCATION_AUTO_CAPTURE_LIMIT_PER_SCOPE,
  DEFAULT_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS,
} from './types.js';
import { defaultExecutionConcurrency } from './execution.js';

export const defaultConfig: SynthConfig = {
  server: {
    host: '0.0.0.0',
    port: 5000,
    corsOrigin: 'http://localhost:5002',
    allowedOrigins: [],
  },
  storage: {
    dataDir: '/var/synth/data',
    backend: 'file',
    // ADR-097: параметры PostgreSQL-backend (пусто — драйвер берёт дефолты/env).
    // A1 «Старт без БД»: бюджет ожидания БД на старте (`postgres.startupWaitMs`)
    // не материализуется здесь — дефолт 60 с подставляет `resolvePostgresConfig`
    // (`DEFAULT_POSTGRES_STARTUP_WAIT_MS`), схема допускает отсутствие ключа.
    postgres: {},
    // ADR-098 → **устарело** (A1): неявный `fallback-file` из штатного пути убран;
    // ключ `degradedMode` намеренно НЕ материализуется в дефолтах (схема допускает
    // его отсутствие) — `resolveDeprecatedDegradedMode` по нему распознаёт
    // «задано явно» и однократно предупреждает. Read-only файловый режим —
    // только явный `synth serve --recovery`.
    fallbackDir: '',
    workspacesRoot: '',
    defaultWorkspace: '',
    workspaceOutsideRoot: '',
    maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
    maxReadBytes: DEFAULT_MAX_READ_BYTES,
    maxPreviewBytes: DEFAULT_MAX_PREVIEW_BYTES,
  },
  execution: {
    // ADR-077: топология исполнения — параметр запуска (инвариант 24: смена
    // режима — только рестартом). `inline` — исполнение в процессе (прежнее
    // поведение); `remote` — отдельные исполнители (шаг 7 плана ADR-077).
    mode: 'inline',
    remote: {
      // Список адресов исполнителей; пусто при `remote` → fail-closed на старте.
      url: [],
      // Таймаут exec-вызова (30 с — как у нынешних тулов).
      timeoutMs: DEFAULT_EXECUTION_TIMEOUT_MS,
      // Лимит одновременных exec-вызовов — число CPU процесса.
      concurrency: defaultExecutionConcurrency(),
      // Fail-closed при недоступности исполнителя; inline-fallback — только
      // явной настройкой.
      failMode: 'fail',
      // Путь/ссылка на токен исполнителя (НЕ значение — инвариант 13).
      tokenSecret: '',
      // PROP-135 Ф4a: пулы и профили. `instance` — общий порт на процесс
      // (прежнее поведение); `project`/`session` — порт на профиль.
      pooling: 'instance',
      defaultProfile: 'default',
      // Browser-пул — проектный, но со своим профилем (образ с браузером):
      // `class: 'browser'` не наследует `defaultProfile`.
      browserProfile: DEFAULT_EXECUTION_BROWSER_PROFILE,
      // PROP-135 (браузерный контур): явный каталог браузерных профилей.
      // Пусто — эффективный каталог равен `[browserProfile]`.
      browserProfiles: [],
      // Имя MCP-сервера браузера в поде исполнителя (встроенные `browser_*`).
      browserMcpServer: DEFAULT_EXECUTION_BROWSER_MCP_SERVER,
      // Таймаут одного вызова браузерного MCP-инструмента (2 мин).
      browserTimeoutMs: DEFAULT_EXECUTION_BROWSER_TIMEOUT_MS,
      profiles: {},
      // Непригодный профиль → откат на instance-порт; `fail` — fail-closed.
      fallback: 'instance',
      // PROP-135 Ф4b-1: провайдер пулов. `static` — пулы из конфигурации
      // (адреса профиля, порт на старте); `http` — пулы запрашиваются у
      // provisioner'а (`provisioner.url` обязателен при `http`).
      provider: 'static',
      // Параметры provisioner'а пулов (пусто — провайдер `static`).
      provisioner: {
        url: '',
        // Путь/ссылка на токен provisioner'а (НЕ значение — инвариант 13).
        tokenSecret: '',
        timeoutMs: DEFAULT_EXECUTION_PROVISIONER_TIMEOUT_MS,
      },
    },
  },
  auth: {
    debugMode: false,
    // Единый API-ключ выдаёт только базовую роль; ADMIN — явной настройкой
    // (`auth.apiKeyRoles` / `SYNTH_API_KEY_ROLES`).
    apiKeyRoles: [GlobalRole.USER],
    sessionMaxAgeMinutes: DEFAULT_SESSION_MAX_AGE_MINUTES,
    // Ограничитель частоты ROPC-входа в core (`POST /auth/login`): 10 попыток
    // в минуту на адрес клиента (`0` — выключен). Отдельно от managed backend:
    // там свой лимитер (5/мин) в `createRateLimiter`.
    loginRateLimit: {
      max: DEFAULT_AUTH_LOGIN_RATE_LIMIT_MAX,
      windowSeconds: DEFAULT_AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS,
    },
  },
  llm: {
    defaultProvider: '',
    defaultModel: '',
    maxRetries: 3,
    timeout: 60,
    maxTokens: 32768,
    cache: 'auto',
    // Защита от зацикливания одинаковых вызовов: мягкая (прежнее поведение).
    doomLoop: { mode: 'soft' },
    // Планировщик обращений к провайдерам: локальный раннер — один запрос
    // на ключ `provider:model:num_ctx` (смена `num_ctx` перезагружает веса).
    defaultConcurrency: { ollama: 1 },
    queueWaitTimeoutMs: 300_000,
    bootMaxConcurrentStarts: 4,
  },
  core: {
    port: 4300,
    apiKey: '',
  },
  runner: {
    port: 5200,
    backendUrl: 'http://localhost:5000',
    enginePorts: {
      opencode: 4100,
      cline: 4200,
      synth: 4300,
    },
    proxyPort: 9090,
  },
  ui: {
    port: 5002,
    backendUrl: 'http://localhost:5000',
    theme: 'synthesis',
    themeMode: 'system',
    locale: 'ru',
  },
  i18n: {
    defaultLanguage: 'ru',
    supportedLanguages: ['ru', 'en'],
  },
  logging: {
    groups: {
      OPENAI: 'INFO',
      ANTHROPIC: 'INFO',
      OLLAMA: 'INFO',
      ROUTES: 'WARNING',
      ORCHESTRATOR: 'INFO',
      CHAT_STREAM: 'WARNING',
      STORAGE: 'WARNING',
      DEBUG: 'DEBUG',
      WEBSOCKET: 'INFO',
      MCP: 'INFO',
    },
  },
  tsm: {
    maxIterations: 50,
    validationTimeout: 30,
  },
  session: {
    planMode: 'auto',
    // Авто-заголовок сессии: включён, приветствие откладывает именование,
    // ждём до 2 реплик, «сигналом задачи» считаем сообщение от 30 символов.
    autoTitle: {
      enabled: true,
      deferOnChatter: true,
      maxAttempts: 2,
      minSignalChars: 30,
    },
  },
  context: {
    enabledFiles: ['SOUL.md', 'COMPANY.md', 'ABOUT.md'],
    // Политика контекстного окна: по умолчанию только предупреждать (блокировка — opt-in).
    windowPolicy: 'warn',
    // Дефолты оптимизации контекста для новых сессий (совпадают с прежними
    // литералами `SessionManager.createSession`).
    defaults: {
      contextOptimization: 'compaction',
      summarizationEnabled: true,
      summarizationTriggerMode: 'messages',
      summarizeAfterN: 10,
      summarizeTokenThreshold: 50,
      summarizationHeadMessages: 2,
      summarizationTailMessages: 3,
      summarizationKeepTokens: 5000,
      compactionKeepTokens: 15000,
      compactionTokenThreshold: 85,
      slidingWindowMode: 'messages',
      slidingWindowMessageLimit: 10,
      slidingWindowTokenThreshold: 80,
    },
    // Instance-wide лимиты заметок сессии (`context.stickyNotes`): ограничения
    // инстанса, не дефолты сессии. Существующие заметки не обрезаются.
    stickyNotes: {
      maxCount: 50,
      maxChars: 2000,
    },
  },
  summarization: {
    provider: '',
    model: '',
    temperature: 0.3,
    promptFile: 'SUMMARIZER',
  },
  mcp: {
    servers: {},
    policy: 'auto',
    networkPolicy: {
      mode: 'deny',
      list: [...DEFAULT_MCP_PRIVATE_CIDRS],
      exceptions: [],
    },
  },
  tools: {
    policy: 'auto',
    // Режим предъявления инструментов (`direct`/`search`/`auto`) и его пороги.
    mode: 'auto',
    modeThreshold: 50_000,
    maxLoaded: 30,
    disabled: {
      capabilities: [],
      tools: [],
    },
    // Общий предел вывода инструментов (строк/байт) — усечение результата
    // с пометкой «показано N из M».
    outputMaxLines: 2000,
    outputMaxBytes: 51_200,
  },
  skills: {
    paths: [],
    urls: [],
    trustedProjectDirs: [],
    inlineShell: false,
    toolsets: {},
  },
  commands: {
    paths: [],
    bundlesPath: 'skill-bundles',
    conflict: {
      mode: 'bundle-wins',
      namespacePrefix: false,
    },
    maxArgumentsLength: 10_000,
    maxRenderedBytes: 200_000,
  },
  // ADR-126 §5: скрипты проекта (`!`-запуск) — каталоги-источники деклараций.
  scripts: {
    paths: [],
  },
  events: {
    enabled: true,
    defaultMode: 'bound',
    ephemeralTtl: '24h',
    journalRetentionDays: 30,
    allowedSources: [],
    // Default OFF: дедуп in-process, поведение single-process не меняется (ADR-051/ADR-089).
    dedupStore: 'memory',
    // Неизвестный agentTemplate → drop с аудитом (fail-safe, ADR-089).
    unknownAgentTemplate: 'drop',
    // Глобальный дефолт лимита запросов/мин на API-ключ привязки (0 — без лимита).
    keyRateLimitPerMinute: 0,
    // ADR-084 × ADR-089: decision-маршрутизация событий выключена по умолчанию (opt-in).
    decisionRouting: false,
    // ADR-089 (auto-bind): фоллбек-закрепление события с chatKey/threadKey за сессией — по умолчанию выключено.
    autoBind: false,
    autoBindAgentTemplate: '',
    // ADR-089: маппинг идентичности отправителя события на владельца сессии (пусто — не переопределяется).
    identityMap: {},
  },
  scheduler: {
    enabled: true,
    tickSec: 60,
    catchUp: 'skip',
    jobRetentionDays: 30,
    // Default OFF: leader election и межпроцессные локи выключены (ADR-051/ADR-089).
    leaderElection: 'none',
    crossProcessLocks: false,
  },
  decision: {
    // ADR-084: decision-слой выключен по умолчанию (провайдер задаёт админ).
    enabled: false,
    provider: '',
    model: '',
    confidenceThreshold: 0.6,
    // ADR-084: тир эскалации не задан (пусто — эскалации нет).
    escalationProvider: '',
    escalationModel: '',
  },
  oauth: {
    // ADR-105 (Ф3): каталога OAuth-провайдеров нет — описания задаёт оператор
    // (`oauth.providers` в config.yaml или env `SYNTH_OAUTH_PROVIDERS`).
    providers: {},
  },
  analytics: {
    // ADR-102: срок хранения суточных роллапов — 400 дней (<= 0 — без ограничения).
    retentionDays: 400,
  },
  git: {
    // ADR-076: таймауты сетевых git-операций. 5 минут: сеть git может идти
    // минутами (большой репозиторий/медленный remote), но «зависший» вызов не
    // должен держать ход агента бесконечно; 0 — без таймаута.
    cloneTimeoutMs: 300_000,
    fetchTimeoutMs: 300_000,
    // Таймауты git-тулов агента по классам операции: локальные изменяющие
    // (commit/checkout/stash) — 2 минуты, сетевые (push/pull) — 5 минут.
    // Read-only операции имеют фиксированный предел 30 с. 0 — без таймаута.
    localTimeoutMs: 120_000,
    networkTimeoutMs: 300_000,
  },
  ssh: {
    // PROP-124: режим работы инстанса с SSH-ключами. `tools` — fail-closed:
    // без явного выбора ключ не попадает в окружение команд.
    mode: 'tools',
  },
  questions: {
    // Этап 1 roadmap 0.13 (блок 3): срок ожидания ответа пользователя на вопрос —
    // по умолчанию **без таймаута** (0): вопрос ждёт, пока ответят или отменят
    // вручную. Тул `question` может задать срок для конкретного вопроса
    // (`timeout`, ≥ 5 минут — не рекомендуется: ожидание обрывается).
    timeoutMs: 0,
    // Срок хранения терминальных записей вопросов (дни; <= 0 — без ограничения).
    retentionDays: 14,
  },
  background: {
    // Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов
    // (PROP-096 — фоновые саб-агенты, PROP-097 — фоновые шелл-процессы).
    // Фоновая работа включена; лимиты — по родительской сессии.
    enabled: true,
    // Максимум одновременно идущих фоновых саб-агентов на родительскую сессию.
    maxSubagentsPerSession: 2,
    // Максимум одновременно идущих фоновых шелл-процессов на сессию-владельца.
    maxProcessesPerSession: 5,
    // Максимум одновременно идущих прогонов любого вида на сессию-владельца
    // (история реестра лимитом не считается — её чистит retention).
    maxRunsPerSession: 10,
    // Предел размера лога фонового процесса, байт (10 МиБ; 0 — без ограничения).
    logMaxBytes: 10_485_760,
    // Срок хранения терминальных записей реестра (дни; <= 0 — без ограничения).
    retentionDays: 7,
  },
  recovery: {
    // ADR-149: автовосстановление прерванных ходов после рестарта.
    // Мастер-выключатель: при `false` инстанс не возобновляет ходы сам.
    autoResume: true,
    // Бюджет попыток на один ход: превышен — ход терминализируется.
    maxAttempts: 3,
    // Детект crash-loop: N рестартов за M минут.
    crashLoop: {
      windowMinutes: 10,
      maxRestarts: 3,
    },
  },
  agents: {
    // Предохранитель по объёму промпта саб-агента (не окно модели): при
    // превышении оценка бюджета завершает прогон детерминированным отчётом.
    // 0 — без ограничения.
    subagentMaxInputTokens: 0,
    // Лимит глубины вложенности саб-агентов (по цепочке `parentId` сессий:
    // текущая — 0, родитель — 1, …). 0 — без ограничения.
    subagentDepth: 1,
  },
  limits: {
    // Лимит тяжёлых операций с сессиями (import/export/fork/merge) в минуту
    // на креду. 0 — без ограничения.
    sessionOpsPerMinute: 10,
  },
  attachments: {
    // ADR-115: вложения сообщений. Мастер-выключатель, семейства MIME,
    // лимиты (байты на файл, число файлов в сообщении, суммарный объём на
    // сессию), белый список MIME, резервное хранение в workspace и срок
    // хранения осиротевших объектов.
    enabled: true,
    modalities: { image: true, pdf: true, audio: true, video: true },
    maxBytesPerFile: 100 * 1024 * 1024,
    maxFilesPerMessage: 10,
    maxBytesPerSession: 1024 * 1024 * 1024,
    allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
    workspaceFallback: true,
    // ADR-115: модели обработки по семействам (aux-модели). Пусто — обработка
    // не настроена: вложение, которое модель сессии не принимает, отбрасывается
    // с путём в workspace (текущее поведение).
    modalityModels: {},
    gcDays: 30,
    // ADR-115: сжатие — только на границе отправки провайдеру (в blob лежит
    // оригинал). Пределы сторон/битрейты — разумные дефолты для чата; пороги
    // `minBytes` не дают перекодировать мелкие файлы.
    compression: {
      enabled: true,
      image: { enabled: true, maxSidePx: 2048, quality: 85, minBytes: 1024 * 1024 },
      video: {
        enabled: true,
        maxHeightPx: 720,
        bitrateKbps: 2000,
        audioBitrateKbps: 96,
        minBytes: 8 * 1024 * 1024,
      },
      audio: {
        enabled: true,
        bitrateKbps: 64,
        channels: 1,
        sampleRateHz: 16000,
        minBytes: 4 * 1024 * 1024,
      },
    },
    // ADR-115: серверные миниатюры для UI (производный JPEG в blob).
    thumbnail: { enabled: true, maxWidthPx: 512 },
    // Предел одной части chunked-загрузки, байт (8 МиБ).
    maxChunkBytes: 8 * 1024 * 1024,
    // Пределы числа незавершённых chunked-загрузок: одной сессии и инстанса
    // (включая staging-контур без привязки к сессии).
    maxActiveUploadsPerSession: 16,
    maxActiveUploads: 256,
    // Квота staging-загрузок на владельца (находка аудита раунда 4 §7): объём и
    // число объектов, ещё не ставших вложениями сообщения. 0 — без ограничения.
    maxStagingBytesPerOwner: 1024 * 1024 * 1024,
    maxStagingObjectsPerOwner: 500,
  },
  metrics: {
    // ADR-094: экспорт Prometheus-метрик выключен по умолчанию (`GET /metrics` → 404).
    enabled: false,
  },
  terminal: {
    // PROP-132: мастер-выключатель терминалов. Значение по умолчанию —
    // `enabled: true` (контур включён), но здесь флаг **не задан**: «не задано
    // в config.yaml» отличается от «явно задано» — по этому различаются
    // источники значения в API (`config` против `default`). Сам дефолт живёт
    // в резолвере ядра (`DEFAULT_TERMINAL_ENABLED`).
  },
  updates: {
    // ADR-133: автопроверка обновлений **выключена по умолчанию** — инстанс не
    // ходит в реестры без явного согласия владельца (офлайн/закрытый контур не
    // шумит запросами). Явная проверка (`synth update --check`, `?force=1`) от
    // этого флага не зависит.
    check: false,
    // Канал выводится из установленной версии (`-beta.` ⇒ beta), иначе stable.
    channel: 'auto',
    // TTL успешной проверки; ошибка кэшируется на 1 ч.
    intervalHours: 24,
    // Стабильный канал — npmjs; бета — npm-реестр Gitea (чтение без токена).
    stableRegistry: 'https://registry.npmjs.org',
    betaRegistry: 'https://git.itphx.ru/api/packages/itphx/npm/',
  },
  authority: {
    // ADR-106 Ф1: Authority-слой выключен по умолчанию — права не меняются.
    enabled: false,
    // При включении слоя он сначала только наблюдает (shadow): решение
    // считается и пишется в журнал, но не применяется.
    shadow: true,
  },
  plugins: {
    // ADR-090: npm-реестр плагинов (URL нормализованный) и список реестров,
    // плагины из которых получают trust-уровень `trusted`. По умолчанию — наш
    // npm-реестр Gitea (плагин `@itphx/synth-plugin-memory` из него ставится
    // без явного `--trust trusted`).
    registry: DEFAULT_PLUGIN_REGISTRY,
    trustedRegistries: [...DEFAULT_PLUGIN_TRUSTED_REGISTRIES],
    // ADR-090: слой плагинов. Мастер-выключатель Extension API включён;
    // исполнение кода плагинов появляется в Ф1+ (сейчас — только политики).
    enabled: true,
    // Установка во время работы инстанса — по умолчанию запрещена (managed:
    // только deploy-time).
    runtimeInstall: 'deny',
    // Trust-floor плагина: ниже порога — установка есть, активации нет.
    trustFloor: 'trusted',
    // Статический сканер содержимого расширения включён.
    scan: 'enabled',
    // Списки имён расширений (пусто — политика не применяется).
    allowlist: [],
    denylist: [],
    // Allow-list расширений для hybrid-контура (Ф7).
    remoteAllowlist: [],
    // Файл точных исключений семвер-гейта (формат — открытый вопрос §14).
    exactHostExceptions: '',
    // Бюджет символов на блок системного промпта от плагина.
    promptBlockMaxChars: DEFAULT_PROMPT_BLOCK_MAX_CHARS,
    // Исполнение кода плагинов выключено по умолчанию (Ф1: загрузчик доходит
    // до шага `import` и останавливается — `plugin.execution_disabled`).
    executionEnabled: false,
    // Бюджет времени на один вызов фильтра LLM-вызовов (точка `llmFilters`,
    // Ф3б). Значение — вопрос владельца (ADR-090), механизм fail-closed/open
    // реализован.
    llmFilterTimeoutMs: DEFAULT_LLM_FILTER_TIMEOUT_MS,
    // Ф5в: каталог deploy-плагинов (образ/PVC). Пусто — не задан.
    deployDir: '/opt/synth/plugins',
    // Ф5в: доверие deploy-бандлов (образ — доверенный источник, но не выше
    // политики инстанса: ниже trust-floor — штатный отказ).
    deployTrust: 'trusted',
    // Ф5в: management-плагин нельзя снять/переустановить через API/CLI.
    managedReadonly: true,
    // ADR-090 (WP-F): провайдер/модель эмбеддингов для `facade.embed`.
    // Пусто — сервис эмбеддингов не сконфигурирован (вызов бросает
    // `plugin.embedding_not_configured`, плагин решает, деградировать ли).
    embeddingProvider: '',
    embeddingModel: '',
    // ADR-160: провайдер памяти по умолчанию (пусто — памяти нет).
    memory: {
      defaultProvider: '',
    },
    // Ф7: серверная политика плагинов в гибриде. По умолчанию сервер не
    // ограничивает плагины (`off`); allow-list включается явно.
    hybrid: {
      mode: 'off',
      allow: [],
    },
  },
  egress: {
    // Политика встроенных инструментов: deny приватных/служебных диапазонов.
    tools: {
      mode: DEFAULT_EGRESS_TOOLS_POLICY.mode,
      list: [...DEFAULT_EGRESS_TOOLS_POLICY.list],
      exceptions: [],
    },
    // Политика webhooks: deny приватных + обязательный https (`off` — dev).
    webhooks: {
      mode: DEFAULT_EGRESS_WEBHOOKS_POLICY.mode,
      list: [...DEFAULT_EGRESS_WEBHOOKS_POLICY.list],
      exceptions: [],
    },
    // Журнал внешних запросов: включён, retention 7 дней (0 — без очистки).
    log: { ...DEFAULT_EGRESS_LOG },
  },
  webhooks: {
    // ADR-052 (этап II): доставка webhooks выключена по умолчанию (opt-in).
    enabled: false,
    maxAttempts: 5,
    timeoutMs: 10_000,
    deliveryRetentionDays: 30,
  },
  instructions: {
    enabled: true,
    claudeCompat: true,
    contextCompat: false,
    headRatio: 0.7,
    tailRatio: 0.2,
    maxChars: 10_000,
    totalMaxChars: 524_288,
    windowRatio: 0.06,
    minChars: 20_000,
    maxCharsCeiling: 500_000,
    lazy: {
      enabled: true,
      maxAncestors: 5,
      maxChars: 3_000,
      excludeDirs: ['node_modules', '.git', 'vendor', 'dist', 'build', '.next', 'coverage', 'tmp', '.cache'],
    },
    fetch: {
      timeoutMs: 5_000,
      cacheTtlSec: 3_600,
      maxBytes: 262_144,
    },
    sources: [],
    excludeProjects: [],
    allowInstallTreeFallback: false,
  },
  router: {
    enabled: true,
    strategy: 'auto',
    content: {
      coding: { provider: '', model: '' },
      chat: { provider: '', model: '' },
      research: { provider: '', model: '' },
    },
    escalation: {
      enabled: true,
      fallbackProvider: '',
      fallbackModel: '',
      maxRetries: 1,
      checks: ['min_length', 'constraint'],
      minLength: 10,
    },
    cost: {
      enabled: false,
      cheapProvider: '',
      cheapModel: '',
      expensiveProvider: '',
      expensiveModel: '',
      maxCheapTokens: 500,
    },
    subagent: {
      enabled: true,
      model: '',
      provider: '',
    },
  },
  proxy: {
    // ADR-099 (D1): прокси выключен по умолчанию (поведение не меняется).
    // `enabled` намеренно не задан: явный `false` в config.yaml подавляет
    // стандартные HTTP_PROXY/…, а отсутствие — позволяет включиться из env.
    // `profiles`/`rules` намеренно не заданы: отсутствие = legacy-поведение
    // (top-level URL + синтетический профиль `default`).
    mode: 'all',
    noProxy: [],
    fromEnv: true,
    fallbackDirect: false,
    connectTimeoutMs: 10_000,
  },
  remote: {
    enabled: false,
    backendUrl: '',
    auth: { type: 'device', apiKey: '', issuer: '', clientId: '' },
    llm: 'server',
    worlds: { local: true, remote: true },
    credentialsPath: '',
    timeoutMs: 15000,
  },
  microFirst: {
    enabled: false,
    confidenceThreshold: 0.8,
    microLlmProvider: '',
    microLlmModel: '',
    rulesEnabled: true,
    embeddingEnabled: false,
    embedProvider: 'ollama',
    embedModel: 'local.nomic-embed-text:latest',
    microLlmEnabled: false,
  },
  llmGateway: {
    // ADR-147: дефолт единый для всех профилей (standalone/hybrid/backend);
    // ранее был профильный (ADR-139). Явный opt-out — config.yaml/env/runtime.
    enabled: true,
    inputMode: 'obfuscate',
    logPayloads: false,
    payloadLogPath: '',
    rateLimit: {
      userPerMinute: 60,
      providerPerMinute: 120,
    },
    audit: {
      enabled: true,
      logPath: '',
    },
  },
  permission: {
    rules: {},
    // ADR-029: срок ожидания подтверждения `ask` (по истечении — авто-отказ).
    // 5 минут: пользователь должен успеть увидеть запрос и ответить.
    askTimeoutMs: 300_000,
  },
  security: {
    promptInjection: {
      enabled: true,
      wrapContent: true,
      mode: 'flag',
    },
    protectedPaths: {
      enabled: true,
    },
    // PROP-136: аудит исполнений shell — standalone по умолчанию выключен
    // (backend/managed включает его через `baseDefaults` `loadBackendConfig`).
    commandAudit: {
      enabled: false,
      retentionDays: 30,
      path: '',
    },
    // PROP-136b: зеркальный чекер команд в control plane — по умолчанию
    // выключен (без него поведение прежнее); backend/managed поднимает
    // `failMode` до `closed` профильным дефолтом.
    commandPolicy: {
      enabled: false,
      provider: 'http',
      url: '',
      tokenSecret: '',
      failMode: 'open',
      timeoutMs: 2_000,
      opaPath: '/v1/data/synth/exec/decision',
    },
    // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
    // Дефолт `autoCapture: 'off'` — решение владельца: значения, найденные
    // паттерном, в хранилище без явного разрешения не попадают (остаются в
    // legacy-карте обфускации сессии, как до фазы 4b).
    obfuscation: {
      autoCapture: 'off',
      autoCaptureTtlDays: DEFAULT_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS,
      autoCaptureLimitPerScope: DEFAULT_OBFUSCATION_AUTO_CAPTURE_LIMIT_PER_SCOPE,
    },
    // ADR-099: доверие TLS/CA исходящих соединений. Пусто — системное доверие
    // (поведение не меняется); caFile — корпоративный CA, cert/key — mTLS.
    tls: {},
    // Пусто — core использует файл {dataDir}/secrets/master.key (ADR-076).
    secretKey: '',
    // ADR-052/O1: installer service-key'и из env/Secret (по умолчанию нет).
    bootstrapServiceKeys: [],
  },
};
