import { existsSync } from 'node:fs';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { logger } from 'hono/logger';
import { createMiddleware } from 'hono/factory';
import type { PermissionConfig, PlanMode, McpServerConfig, SecurityConfig, LLMGatewayConfig, ToolsPolicy, ToolsDisabledConfig, McpNetworkPolicy, SkillsConfig, CommandsConfig, ScriptsConfig, InstructionsConfig, WorkspaceOutsideRootPolicy, WebhooksConfig, SynthConfig, PostgresStorageConfig, ResolvedExecutionConfig, PluginServerPolicy } from '@itphx/synth-shared';
import type { SessionConfig } from '@itphx/synth-shared/config';
import {
  applyBootstrapServiceKeys,
  KeyRateLimiter,
  getServiceCredential,
  getPublicOpenApiDocument,
  initTlsTrust,
  applyStartupProxyConfig,
  requirePluginTokenBinding,
  createAddonUiAwareCors,
  isAddonUiDeferredAuthRequest,
} from '../index.js';
import type { StorageBackendKind } from '../index.js';
import { resolvePluginServerPolicy } from '../engine/plugins/hybrid-policy.js';
import { createLocalAuth } from '../auth/local.js';
// TTL cookie-сессии (`auth.sessionMaxAgeMinutes`) — живое состояние процесса:
// его читают cookie-сеттеры `createLocalAuth` и роут `/api/v2/settings/auth`.
import { createLiveSessionMaxAge } from '../storage/runtime-settings.js';
import { RemoteConnection } from '../remote/connection.js';
import { createHealthRoutes } from './routes/health.js';
import { createMetricsRoutes } from './routes/metrics.js';
import { resolveMetricsEnabled } from './routes/metrics-settings.js';
import {
  attachHybridMetrics,
  createHttpMetricsMiddleware,
  MetricsRegistry,
  registerProcessMetrics,
  resolveMetricsTokenAsync,
  setSynthReady,
} from '../metrics/index.js';
import type { RemoteRequestInfo } from '../metrics/index.js';
import { createHybridRoutes } from './routes/hybrid.js';
import { createAuthRoutes } from './routes/auth.js';
import { createRemoteProxyMiddleware } from './proxy.js';
import type { RemoteEventBridge } from '../remote/event-bridge.js';
import { createStandaloneDeps, createStandaloneStorage } from './app/deps.js';
import { createHybridRemoteState } from './app/hybrid-remote.js';
import { RemoteMcpSource } from '../engine/mcp/remote-mcp-source.js';
import { mountStandaloneRoutes } from './app/mount-routes.js';
// Прогрев MCP-соединений при старте (`warmupMcpServers`) — подключает серверы,
// включённые по умолчанию, чтобы панель «MCP-серверы» после рестарта показала
// «подключён», а не «не подключён» до первого хода.
import { warmupMcpServers as runMcpWarmup } from './app/mcp-warmup.js';
import { registerEventsSse } from './app/sse-events.js';
import { attachEventWebSocket, EventWebSocketSubscriptions } from './app/ws-events.js';
import { createStandaloneHttpServer } from './app/http-server.js';
import { createStorageDegradedGuard, createStorageStatusRoutes } from './storage-degraded.js';
import { createStorageErrorHandler } from './storage-error-handler.js';
import { getStorageRuntimeState } from '../storage/storage-runtime-state.js';
import { attachStorageRuntimeWiring } from './storage-runtime-wiring.js';
import { isPublicApiV2Path } from './app/public-routes.js';

/** Роль ADMIN у пользователя запроса (standalone — единственный владелец `local`). */
function hasAdminRole(c: Context): boolean {
  const user = c.get('user') as { roles?: string[] } | undefined;
  return Array.isArray(user?.roles) && user.roles.includes('ADMIN');
}

/**
 * ADR-090 Ф7: резолвер серверной политики плагинов для standalone.
 *
 * Без подключения к удалённому серверу серверная политика **не применима**
 * (`null` — поле `serverPolicy` в API не отдаётся: проверять не у кого).
 * При подключённом сервере — политика сервера; если он недоступен или старый,
 * `refreshPluginPolicy()` даёт `undefined` → `'unverified'` (осмысленный warn
 * гибрида).
 */
export function createServerPluginPolicyResolver(
  connection: Pick<RemoteConnection, 'client' | 'refreshPluginPolicy'>,
): () => Promise<PluginServerPolicy | undefined | null> {
  return async () => {
    if (!connection.client) return null;
    return await connection.refreshPluginPolicy();
  };
}

export interface StandaloneConfig {
  port: number;
  dataDir: string;
  /** ADR-079: home-каталог инстанса — корень раскладки плагинов `<home>/plugin` (иначе `{dataDir}/plugin`). */
  home?: string | null;
  apiKey: string;
  /**
   * ADR-096: физический backend хранения (`storage.backend`; env
   * `SYNTH_STORAGE_BACKEND` > config.yaml > `file`). Не задан — `file`.
   * `memory` — энергонезависимо (герметичные тесты); `postgres` — БД.
   */
  storageBackend?: StorageBackendKind;
  /** ADR-097: параметры PostgreSQL (при `storageBackend: 'postgres'`). */
  postgresConfig?: PostgresStorageConfig;
  /** ADR-097: пароль PostgreSQL (env/файл; не config.yaml — инвариант 13). */
  postgresPassword?: string;
  /**
   * ADR-098 (W5) → **устарело** (A1 «Старт без БД»): неявный `fallback-file` из
   * штатного пути убран; поле не влияет на поведение и даёт однократный warn.
   */
  degradedMode?: 'fallback-file' | 'halt';
  /** ADR-098 → A1: каталог файлового контекста в режиме восстановления. */
  fallbackDir?: string;
  /**
   * A1 «Старт без БД»: явный режим восстановления (`synth serve --recovery` /
   * env `SYNTH_STORAGE_RECOVERY=1`). Не задан — резолвится из env (ADR-023).
   */
  storageRecovery?: boolean;
  /**
   * A2 «Живой обрыв связи с БД»: сколько ждать восстановления связи с БД у уже
   * работающего инстанса, прежде чем перезапустить процесс, мс
   * (`storage.lostConnectionRestartAfterMs`, `0` — не перезапускать).
   * Предзаполняется `resolveStorageLostConnectionRestartAfterMs` (env
   * `SYNTH_STORAGE_LOST_CONNECTION_RESTART_MS` > config.yaml > 120 000).
   * Не задано — рестарт по таймауту выключен (fail-safe).
   */
  storageLostConnectionRestartAfterMs?: number;
  workspacesRoot?: string;
  /** Рабочий каталог по умолчанию для сессий без проекта. Дефолт: {dataDir}/workspaces/default. */
  defaultWorkingDir?: string;
  /**
   * Максимальный размер загружаемого файла (`POST /api/v2/fs/upload`), в байтах.
   * Предзаполняется `resolveMaxUploadBytes` (env `SYNTH_MAX_UPLOAD_BYTES` >
   * config.yaml `storage.maxUploadBytes` > 100 МиБ). Не задан — дефолт 100 МиБ.
   */
  maxUploadBytes?: number;
  /**
   * Максимальный размер файла, отдаваемого `GET /api/v2/fs/read`, в байтах.
   * Предзаполняется `resolveMaxReadBytes` (env `SYNTH_MAX_READ_BYTES` >
   * config.yaml `storage.maxReadBytes` > 5 МиБ). Не задан — дефолт 5 МиБ.
   */
  maxReadBytes?: number;
  /**
   * Максимальный размер файла, отдаваемого `GET /api/v2/fs/raw` (предпросмотр
   * медиа), в байтах. Предзаполняется `resolveMaxPreviewBytes` (env
   * `SYNTH_MAX_PREVIEW_BYTES` > config.yaml `storage.maxPreviewBytes` >
   * 100 МиБ). Не задан — дефолт 100 МиБ.
   */
  maxPreviewBytes?: number;
  uiDistPath?: string;
  systemPromptsDir?: string;
  /** Глобальная секция permission из config.yaml (ADR-029). */
  permissionConfig?: PermissionConfig;
  /**
   * Время жизни cookie-сессии, минут (`auth.sessionMaxAgeMinutes` из config.yaml,
   * env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` — предзаполняется
   * `buildStandaloneOptions`). База runtime-настройки: приоритет env > runtime
   * (`settings.json`/PG, `/api/v2/settings/auth`) > это значение > 1440.
   * Не задан — дефолт схемы (1440 мин = 24 ч).
   */
  sessionMaxAgeMinutes?: number;
  /**
   * Флаг `Secure` cookie-сессии standalone — **явное** значение (env
   * `SYNTH_COOKIE_SECURE` > config.yaml `auth.cookieSecure`, резолвер
   * `resolveCookieSecure`). Не задано — автоопределение по схеме запроса:
   * https (напрямую либо через прокси с `X-Forwarded-Proto: https`) → `Secure`,
   * http → без флага (локальный `http://127.0.0.1:4300` продолжает работать).
   * `false` — осознанный opt-out с однократным warn в лог.
   */
  authCookieSecure?: boolean;
  /**
   * Ограничитель частоты `POST /auth/login` (ROPC) в core — `auth.loginRateLimit`
   * (`{max, windowSeconds}`, дефолт 10/мин; `max: 0` — выключен). Ключ — адрес
   * клиента, превышение → `429 RATE_LIMITED` + `Retry-After`.
   */
  loginRateLimit?: { max: number; windowSeconds: number };
  /**
   * Инъекция часов (`epoch ms`) — **тестовый шов** B1 (срок cookie-сессии и
   * переаутентификация долгоживущих каналов WS/SSE): детерминированные
   * проверки `now - iat` без ожидания реального времени. В проде не задаётся
   * (по умолчанию `Date.now`).
   */
  now?: () => number;
  /** Строгость цикла Plan→Build по умолчанию из config.yaml (ADR-028). */
  defaultPlanMode?: PlanMode;
  /**
   * Секция `session` из config.yaml (ADR-023): `planMode` + `autoTitle`
   * (параметры авто-именования сессии).
   */
  sessionConfig?: SessionConfig;
  /** Секция безопасности (защита от Indirect Prompt Injection) из config.yaml. */
  securityConfig?: SecurityConfig;
  /** ADR-099 (D1): секция `proxy` из config.yaml (HTTP/HTTPS-прокси egress). */
  proxyConfig?: SynthConfig['proxy'];
  /**
   * ADR-076: мастер-ключ шифрования секретов at-rest (SSH-ключи). Задан —
   * приоритетнее env/файла; иначе `SSHKeyStore` использует `SYNTH_SECRET_KEY`
   * или файл `{dataDir}/secrets/master.key`.
   */
  secretKey?: string;
  /** LLM Gateway (ADR-036) из config.yaml — глобальный тумблер и конфиг. */
  gatewayConfig?: LLMGatewayConfig;
  /** ADR-070 §2.2: политика prompt-cache из config.yaml llm.cache (auto | none). */
  llmCachePolicy?: 'auto' | 'none';
  /**
   * Режим защиты от зацикливания (`llm.doomLoop.mode`, config.yaml/env
   * `SYNTH_LLM_DOOM_LOOP_MODE`): `soft` (дефолт) — прогон продолжается после
   * сообщения `tool.doom_loop`, `hard` — останавливается с причиной `internal`
   * (пользователь продолжает «Продолжить»/resume).
   *
   * Runtime-настройки у ключа нет (осознанное ограничение): применяется при
   * старте инстанса.
   */
  llmDoomLoopMode?: 'soft' | 'hard';
  /**
   * `llm.maxTokens` — лимит вывода по умолчанию для новых сессий и моделей без
   * `maxOutputTokens` (0 — авто-дефолт ядра).
   */
  llmMaxTokens?: number;
  /**
   * `llm.maxRetries` — глобальный дефолт числа попыток хода (пакет
   * «индивидуальные параметры провайдера»); запись провайдера
   * (`retry.maxAttempts`) перекрывает. 0 — без ретраев.
   */
  llmMaxRetries?: number;
  /**
   * `llm.defaultConcurrency` — дефолтные лимиты **одновременных** LLM-запросов
   * по типу провайдера (планировщик, п.9): `{ ollama: 1 }`. Действует, когда у
   * записи провайдера нет `ProviderConfig.concurrency`. Не задано — дефолт
   * секции `llm` (локальный раннер — 1).
   */
  llmDefaultConcurrency?: Record<string, number>;
  /**
   * `llm.queueWaitTimeoutMs` — таймаут ожидания слота в очереди планировщика,
   * мс (`0` — ждать до отмены). Не задано — 300 000.
   */
  llmQueueWaitTimeoutMs?: number;
  /**
   * `llm.bootMaxConcurrentStarts` — сколько стартов очередей выполняется
   * одновременно при восстановлении после старта (boot-throttle).
   * Не задано — 4.
   */
  llmBootMaxConcurrentStarts?: number;
  /**
   * ADR-089: дефолтные `provider`/`model` инстанса (`llm.defaultProvider`/
   * `llm.defaultModel`) — применяются к сессиям, материализуемым funnel'ом
   * (`RequestSessionService`: `ephemeral`/`bind`), когда явная модель не задана.
   */
  llmDefaults?: { provider?: string; model?: string };
  /** ADR-071 §2.3: глобальная политика включения встроенных инструментов из config.yaml tools.policy. */
  toolsPolicy?: ToolsPolicy;
  /** ADR-071 §2.3: глобальная политика включения MCP-инструментов из config.yaml mcp.policy. */
  mcpPolicy?: ToolsPolicy;
  /** ADR-071 §2.6: instance-wide отключение инструментов из config.yaml tools.disabled. */
  toolsDisabled?: ToolsDisabledConfig;
  /**
   * Секция `tools` — общий предел вывода инструментов
   * (`tools.outputMaxLines`/`tools.outputMaxBytes`). Не задана — дефолты
   * секции `tools`.
   */
  toolsConfig?: SynthConfig['tools'];
  /**
   * Секция `context` — политика ограничения контекстного окна
   * (`context.windowPolicy`: off | warn | enforce). Не задана — дефолт `warn`;
   * runtime-override — `settings/context-window`.
   */
  contextConfig?: SynthConfig['context'];
  /**
   * ADR-075: политика для абсолютного workspace вне `workspacesRoot` из
   * config.yaml/env (`confirm` | `deny`). Runtime-override — settings/workspace-policy.
   */
  workspaceOutsideRootPolicy?: WorkspaceOutsideRootPolicy;
  /** Конфигурация MCP-серверов из config.yaml mcp.servers (для probe и загрузки тулов). */
  mcpServers?: Record<string, McpServerConfig>;
  /** ADR-071 §2.3.1: политика сетевого доступа HTTP MCP из config.yaml mcp.networkPolicy. */
  mcpNetworkPolicy?: McpNetworkPolicy;
  /** ADR-126: конфигурация скиллов из config.yaml `skills` (paths/trustedProjectDirs/inlineShell). */
  skillsConfig?: SkillsConfig;
  /** ADR-126 §1: конфигурация slash-команд из config.yaml `commands`. */
  commandsConfig?: CommandsConfig;
  /** ADR-126 §5: конфигурация реестра скриптов проекта из config.yaml `scripts`. */
  scriptsConfig?: ScriptsConfig;
  /** ADR-069 Фаза 1: конфигурация проектных инструкций из config.yaml `instructions`. */
  instructionsConfig?: InstructionsConfig;
  /** ADR-089: конфигурация приёма внешних событий из config.yaml `events`. */
  eventsConfig?: SynthConfig['events'];
  /** ADR-051 (срез) / ADR-089: конфигурация планировщика из config.yaml `scheduler`. */
  schedulerConfig?: SynthConfig['scheduler'];
  /** ADR-084: конфигурация decision-слоя из config.yaml `decision`. */
  decisionConfig?: SynthConfig['decision'];
  /** ADR-105 (Ф3): каталог OAuth-провайдеров инстанца (`oauth.providers`). */
  oauthProviders?: SynthConfig['oauth']['providers'];
  /** ADR-102: конфигурация аналитики (`analytics.retentionDays`) из config.yaml. */
  analyticsConfig?: SynthConfig['analytics'];
  /**
   * ADR-076: таймауты сетевых git-операций (`git.cloneTimeoutMs`/
   * `git.fetchTimeoutMs`). Не заданы — дефолт (5 минут), `0` — без таймаута.
   */
  gitConfig?: SynthConfig['git'];
  /**
   * Этап 1 roadmap 0.13 (блок 3): конфигурация «вопрос пользователю»
   * (`questions.timeoutMs` — срок ожидания ответа, `questions.retentionDays`).
   */
  questionsConfig?: SynthConfig['questions'];
  /**
   * Этап 1 roadmap 0.13 (блок 4): конфигурация единого реестра фоновых
   * прогонов (`background.enabled`/лимиты/retention — PROP-096).
   */
  backgroundConfig?: SynthConfig['background'];
  /**
   * Секция `agents` — предохранители прогонов агентов
   * (`subagentMaxInputTokens`: предохранитель по объёму промпта саб-агента).
   */
  agentsConfig?: SynthConfig['agents'];
  /**
   * Секция `limits` — лимиты тяжёлых операций с сессиями
   * (`sessionOpsPerMinute`: import/export/fork/merge; `0` — без лимита).
   */
  limitsConfig?: SynthConfig['limits'];
  /**
   * ADR-149: секция `recovery` — бюджет автовосстановления прерванных
   * ходов (`autoResume`/`maxAttempts`/`crashLoop.*`). Не задана — дефолты
   * бюджета (`sessions/recovery-boot.ts`).
   */
  recoveryConfig?: SynthConfig['recovery'];
  /**
   * PROP-124: секция `ssh` — режим работы инстанса с SSH-ключами
   * (`tools`|`agent`). Не задана — `tools` (fail-closed).
   */
  sshConfig?: SynthConfig['ssh'];
  /**
   * ADR-115: конфигурация вложений сообщений (`attachments.*` — лимиты размера,
   * число файлов, белый список MIME, срок хранения осиротевших объектов).
   * Не задана — умолчания схемы (`defaultConfig.attachments`).
   */
  attachmentsConfig?: SynthConfig['attachments'];
  /** ADR-094: конфигурация метрик (`metrics.enabled`) из config.yaml/env. */
  metricsConfig?: SynthConfig['metrics'];
  /**
   * PROP-132: секция `terminal` — мастер-выключатель терминалов
   * (`terminal.enabled`). Поле **необязательное**: отсутствие = «не задано в
   * config.yaml» (дефолт `enabled: true` — в резолвере ядра).
   */
  terminalConfig?: SynthConfig['terminal'];
  /** ADR-133: конфигурация обновлений (`updates.*`) из config.yaml/env. */
  updatesConfig?: SynthConfig['updates'];
  /**
   * ADR-106 Ф1: секция `authority` (мастер-выключатель слоя + режим
   * наблюдения). Не задана/выключена — Authority-слой не считает решения.
   */
  authorityConfig?: SynthConfig['authority'];
  /**
   * ADR-090: конфигурация слоя плагинов из config.yaml `plugins`
   * (`enabled`/`trustFloor`/`scan`/… и бюджеты: `promptBlockMaxChars`,
   * `llmFilterTimeoutMs`).
   */
  pluginsConfig?: SynthConfig['plugins'];
  /**
   * ADR-077: эффективная секция `execution` (режим исполнения + параметры
   * удалённого исполнителя). Не задана — `inline` (прежнее поведение).
   * Секция — **параметр запуска** (инвариант 24): смена режима — только
   * рестартом процесса.
   */
  executionConfig?: ResolvedExecutionConfig;
  /** ADR-052 (этап II): конфигурация исходящих webhooks из config.yaml `webhooks`. */
  webhooksConfig?: WebhooksConfig;
  /** Egress: политика tools/webhooks и журнал внешних запросов из config.yaml. */
  egressConfig?: SynthConfig['egress'];
  /**
   * Дефолтный адрес удалённого backend (гибрид, `serve --connect`/env/конфиг).
   * Нужен для авто-логина (GET /auth/status) и POST /auth/login без поля server.
   * Сам сервер при этом стартует «холодным»: подключение происходит в рантайме.
   */
  defaultBackendUrl?: string;
  /** API-ключ к удалённому backend (`serve --token`) — машинное подключение при старте. */
  defaultToken?: string;
  /**
   * Параметры remote-аутентификации (гибрид): нужны RemoteConnection как
   * fallback OIDC issuer/client_id (дискавери с сервера имеет приоритет) и
   * путь к credentials. backendUrl больше НЕ передаётся — адрес сервера в
   * defaultBackendUrl.
   */
  remoteAuth?: {
    issuer?: string;
    clientId?: string;
    credentialsPath?: string;
  };
  /** Куда идут LLM-запросы локальных сессий: server (централизация) | local | auto. */
  remoteLlm?: 'server' | 'local' | 'auto';
  /** Таймаут запросов к удалённому backend (мс). */
  remoteTimeoutMs?: number;
  /** Путь к файлу credentials (~/.config/synth/credentials.json по умолчанию). */
  remoteCredentialsPath?: string;
  /**
   * ADR-079: путь к реестру профилей серверов (`<home>/profiles.json` либо XDG).
   * Если не задан — `getProfilesPath()` (XDG-дефолт).
   */
  profilesPath?: string;
  /**
   * Гибридный режим включён (remote.enabled в config.yaml либо задан OIDC
   * fallback --oidc-issuer/--oidc-client-id), даже если адрес сервера ещё не
   * известен (вводится в UI). Позволяет /auth/status отдать oidc_enabled=true и
   * /hybrid/status — enabled=true, чтобы LoginForm показал поле «Адрес сервера».
   */
  hybridEnabled?: boolean;
}

/**
 * @deprecated Гибрид переведён на runtime-подключение через RemoteConnection
 * (поле defaultBackendUrl + методы connect* на возвращаемом app-хэндле).
 * Статические remoteClient/remoteProvider/remoteGetToken/remoteEventBridge/
 * remoteBlockLocalProviders удалены — при необходимости подключите приложение
 * через connectRemoteWithApiKey/connectRemoteFromSaved.
 */
// ADR-095 (шаг 4a): `RemoteProviderSpec`/`injectRemoteProvider` вынесены в
// `app/hybrid-remote.ts`; реэкспорт сохраняет прежний импорт из `server/app.js`.
export { injectRemoteProvider } from './app/hybrid-remote.js';
export type { RemoteProviderSpec } from './app/hybrid-remote.js';

/**
 * Standalone-приложение Synth: `synth serve` без managed backend.
 * Фасад-композиция: зависимости — `app/deps.ts`, гибридное состояние —
 * `app/hybrid-remote.ts`, роуты — `app/mount-routes.ts`, транспорт —
 * `app/sse-events.ts`/`app/ws-events.ts`/`app/http-server.ts`, статика — `app/static.ts`.
 */
export async function createStandaloneApp(config: StandaloneConfig) {
  // ADR-099: единый механизм доверия TLS/CA — применяем **до** первого исходящего
  // запроса (сборка хранилища, сид провайдеров из env, дискавери/провайдеры ниже).
  // Fail-closed: битый/отсутствующий CA останавливает старт (не тихий фоллбэк).
  await initTlsTrust(
    { security: config.securityConfig, proxy: config.proxyConfig },
    process.env,
    { dataDir: config.dataDir },
  );
  const app = new Hono();
  // A2 «Живой обрыв связи с БД»: единый обработчик ошибок — потеря связи
  // отдаётся как `503 STORAGE_UNAVAILABLE` с машинным кодом и переводит
  // состояние хранилища в `disconnected` (до A2 `onError` не было вовсе, и
  // отказ БД выглядел как случайные 500 без кода).
  app.onError(createStorageErrorHandler());
  // ADR-096 (W2.4): единый контекст хранения собирается здесь — реестр
  // service-key (`storage.serviceKeys`) нужен аутентификации до сборки
  // зависимостей; тот же инстанс переиспользует `createStandaloneDeps`.
  const storage = await createStandaloneStorage(config);
  // ADR-099: второй шаг egress — runtime-override прокси (`settings.json`/PG).
  // Применяется после хранилища и **до** создания deps/провайдеров; TLS/PG уже
  // инициализированы ранним `initTlsTrust` выше. Живого переключения нет.
  await applyStartupProxyConfig(
    storage.settings,
    { proxy: config.proxyConfig },
    process.env,
    { dataDir: config.dataDir },
  );
  // ADR-052 (этап I): реестр service-key — резолвер ключа (`synth_svc_…`)
  // нужен локальной аутентификации (`requireAuth`).
  const serviceApiKeyStore = storage.serviceKeys;
  // ADR-052/O1: идемпотентный bootstrap installer-ключей из env/Secret
  // (best-effort — ошибка конфигурации не роняет старт, пишется в лог).
  await applyBootstrapServiceKeys(
    serviceApiKeyStore,
    config.securityConfig?.bootstrapServiceKeys ?? [],
  );
  // TTL cookie-сессии (`auth.sessionMaxAgeMinutes`) — живое состояние создаётся
  // **до** `createLocalAuth` (ему нужен геттер) и переиспользуется роутом
  // `/api/v2/settings/auth`: приоритет env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES` >
  // runtime (`settings.json`/PG) > config.yaml > 1440. Runtime читается из
  // контекста хранения — как `metrics.enabled` выше. Правка из админки
  // применяется к новым логинам без рестарта.
  const sessionMaxAge = createLiveSessionMaxAge({
    config: config.sessionMaxAgeMinutes,
    runtime: (await storage.settings.getAuth())?.sessionMaxAgeMinutes,
  });
  const auth = createLocalAuth({
    apiKey: config.apiKey,
    // TTL cookie-сессии — живой (`auth.sessionMaxAgeMinutes`): приоритет
    // env > runtime > config > 1440, читается на каждую выдачу cookie.
    sessionMaxAgeSeconds: () => sessionMaxAge.getSeconds(),
    // Флаг `Secure` cookie-сессии: явное значение (env `SYNTH_COOKIE_SECURE` >
    // config.yaml `auth.cookieSecure`) либо автоопределение по запросу.
    cookieSecure: config.authCookieSecure,
    // B1: часы процесса (тестовый шов) — от них считаются `iat` и срок сессии.
    now: config.now,
    // ADR-052: service-key аутентифицирует машину в синтетического пользователя
    // (roles — для RBAC/доступности эндпоинтов); scopes/проектная проекция
    // проверяются отдельно (`requireScope`/`checkServiceProjectProjection`).
    resolveServiceKey: async (raw) => {
      const resolved = await serviceApiKeyStore.resolveBySecret(raw);
      if (!resolved) return null;
      const key = resolved.key;
      // Best-effort отметка использования — не блокирует и не роняет запрос.
      void serviceApiKeyStore.touch(key.id).catch(() => {});
      return {
        user: {
          id: `service:${key.id}`,
          username: key.label,
          roles: [...key.roles],
          preferredLanguage: 'ru',
          createdAt: key.createdAt,
          teamRole: key.roles[0] ?? 'USER',
          notes: '',
          interviewCompleted: false,
          isLocal: false,
        },
        credential: resolved.credential,
      };
    },
  });
  app.use(logger());

  // ADR-094: метрики — реестр до middleware; при `metrics.enabled=false` ничего
  // не собираем и эндпоинт отдаёт 404 (middleware не ставим вовсе).
  // Приоритет: env `SYNTH_METRICS_ENABLED` > runtime (`settings.json`) >
  // config.yaml `metrics.enabled` > default false. Runtime читается из
  // контекста хранения (PG/file) до сборки deps — иначе включение из UI
  // не применялось бы после рестарта.
  const runtimeMetrics = await storage.settings.getMetrics();
  const metricsBaseEnabled = config.metricsConfig?.enabled ?? false;
  const metricsEnabled = resolveMetricsEnabled({
    configEnabled: metricsBaseEnabled,
    runtimeEnabled: runtimeMetrics.enabled,
    env: process.env,
  }).enabled;
  const metrics = new MetricsRegistry();
  const stopProcessMetrics = metricsEnabled ? registerProcessMetrics(metrics) : null;
  if (metricsEnabled) app.use('*', createHttpMetricsMiddleware(metrics));
  // PROP-165 §3: CORS прокси UI-панелей аддонов — свой контур (только `Origin: null`).
  app.use(createAddonUiAwareCors({ origin: (_origin) => _origin || '*', credentials: true }));
  // Runtime-подключение к удалённому backend (гибрид). Connection создаётся
  // всегда: без defaultBackendUrl/credentials он остаётся disconnected, а
  // пользователь логинится в UI (POST /auth/login) в рантайме.
  // ADR-094: колбэк метрик запросов подключается ниже (после `attachHybridMetrics`);
  // до этого — no-op (holder), т.к. реестр создаётся раньше соединения.
  let hybridOnRequest: ((info: RemoteRequestInfo) => void) | undefined;
  const connection = new RemoteConnection({
    credentialsPath: config.remoteCredentialsPath ?? config.remoteAuth?.credentialsPath,
    timeoutMs: config.remoteTimeoutMs,
    defaultIssuer: config.remoteAuth?.issuer,
    defaultClientId: config.remoteAuth?.clientId,
    onRequest: (info) => hybridOnRequest?.(info),
  });

  // PROP-125 §2: источник состава серверных MCP-серверов гибрида. Клиент
  // берётся на каждый вызов (гибрид может переподключиться) — поэтому геттер.
  // Фича включается по признаку backend'а (`features.remoteMcp`) при
  // подключении (`applyConnected` → `setSupported`).
  const remoteMcpSource = new RemoteMcpSource({ getClient: () => connection.client });

  // Состояние гибрида: зеркала провайдеров/моделей, мост событий, статус живости,
  // публичные connect*/disconnect/logout. Общие зависимости — лениво (deps ниже).
  const hybrid = createHybridRemoteState(config, connection, {
    getEventBus: () => deps.eventBus,
    getProviderStore: () => deps.providerStore,
    getProviderCache: () => deps.providerCache,
    getModelCache: () => deps.modelCache,
    // PROP-125 §2: серверные MCP-серверы гибрида (состав, авто-сид проектов).
    getMcpManager: () => deps.mcpManager,
    getProjectStore: () => deps.projectStore,
    getSessionManager: () => deps.sessionManager,
    getRemoteMcpSource: () => remoteMcpSource,
  });

  // ADR-094: readiness — приложение готово, когда композиция завершена; при
  // деградированном хранилище остаётся 200 (`storage:'degraded'`) — иначе pod
  // выпал бы из балансировки и потерял доступ к read-only-диагностике.
  let initialized = false;
  // Health — без auth; `/ready` — liveness/readiness-разделение (ADR-094).
  const healthRoutes = createHealthRoutes({
    getStorageDegraded: () => storage.degraded ?? null,
    // A2: состояние связи с хранилищем (аддитивные поля `storage.state` /
    // `since` / `lastOkAt`) — тот же снимок, что уходит событием `storage.state`.
    getStorageRuntimeState: () => getStorageRuntimeState(),
    // A2: backend хранения — для блока `storage.backend` и в норме (D4 приёмки).
    getStorageBackend: () => storage.kind,
    getReadiness: () => ({
      ready: initialized,
      storage: storage.degraded ? 'degraded' : 'ok',
    }),
    // ADR-147: шлюз включён по общему дефолту для всех профилей; выключение —
    // явный opt-out (config.yaml/env/runtime-тумблер). Диагностика предупреждает,
    // но readiness не ломает. Эффективное значение (config.yaml + runtime-тумблер)
    // — у оркестратора (`isGatewayEnabled`); `deps` создаётся ниже (ленивое
    // замыкание, как у hybrid-состояния выше).
    getLlmGatewayState: () => (deps.orchestrator.isGatewayEnabled() ? 'enabled' : 'disabled'),
  });
  app.route('/', healthRoutes);

  // ADR-094: `/metrics` — до auth (скрейп по сети pod'а, опциональный bearer).
  // Токен читается на каждый запрос — правка из UI применяется без рестарта.
  // PROP-145 (фаза 5c): источник истины — vault (env > vault > файл-материализация).
  app.route('/', createMetricsRoutes({
    registry: metrics,
    enabled: metricsEnabled,
    getToken: metricsEnabled
      ? () => resolveMetricsTokenAsync(config.dataDir, storage.secrets)
      : undefined,
  }));

  // Hybrid status — без auth (как health): UI опрашивает статус подключения
  // к удалённому backend до аутентификации.
  const hybridRoutes = createHybridRoutes(hybrid.getHybridState);
  app.route('/', hybridRoutes);

  // Публичная заглушка UI: список пользовательских тем пока пуст, но клиент
  // запрашивает его ещё на экране входа. Регистрируется ДО `requireAuth`
  // (`/api/*`), иначе экран входа получает 401 и шумит в консоли (аудит F13).
  app.get('/api/config/themes', (c) => c.json({ themes: [] }));

  // Auth routes — без auth (только spa-login проверяет ключ сам)
  app.route('/auth', createAuthRoutes(auth, {
    connection,
    connectRemote: hybrid.connectRemote,
    connectRemoteFromSaved: hybrid.connectRemoteFromSaved,
    connectRemoteWithApiKey: hybrid.connectRemoteWithApiKey,
    disconnectRemote: hybrid.disconnectRemote,
    defaultBackendUrl: config.defaultBackendUrl,
    issuerAvailable: !!config.remoteAuth?.issuer,
    hybridEnabled: config.hybridEnabled,
    rememberServer: hybrid.rememberServer,
    logoutRemote: hybrid.logoutRemote,
    // ADR-096: публичные умолчания оформления (`GET /auth/defaults`) — тот же
    // контекст хранения, что у остальных доменных портов (паритет с backend).
    defaultsStore: storage.defaults,
    // Профиль владельца инстанса: standalone GET/PUT/PATCH/DELETE /auth/profile
    // работают с локальным стором (в гибриде по-прежнему проксируются на backend).
    profilesStore: storage.profiles,
    // Анти-брутфорс ROPC-входа: окно на адрес клиента (`auth.loginRateLimit`).
    loginRateLimit: config.loginRateLimit,
  }));


  // F6 (аудит §6.1) — единый fail-closed гейт на границе `/api/*`.
  //
  // Публичные пути — **только** allowlist `PUBLIC_API_V2_PATHS`/
  // `isPublicApiV2Path` (`./app/public-routes.ts`; общий с managed backend,
  // ADR-017/ADR-018), строго по методу+пути (без wildcard по префиксу):
  // `GET /api/v2/health`, `GET /api/v2/meta` (ADR-118 §8),
  // `GET /api/v2/i18n/{current,translations/ru,translations/en}`; `OPTIONS`
  // (CORS preflight) разрешён явно — CORS-middleware отвечает до гейта.
  // Следствие: новый роутер без guard'а анонимным **не станет** (нужна явная
  // запись в allowlist), а проверки аутентификации в обработчиках не
  // дублируются (инвариант 16).
  app.use('/api/*', createMiddleware(async (c, next) => {
    if (isPublicApiV2Path(c.req.method, c.req.path)) {
      await next();
      return;
    }
    // PROP-165 §3: панельный токен/`Origin: null` на прокси UI-аддона — proxyGuard фабрики.
    if (isAddonUiDeferredAuthRequest(c.req.method, c.req.path, c.req.header('authorization'), c.req.header('origin'), c.req.header('cookie'))) {
      await next();
      return;
    }
    return auth.requireAuth(c, next);
  }));
  app.use('/ws/*', auth.requireAuth);

  // ADR-090 Ф7 (Уровень 2): plugin-bound service-key (`plugin_id`) принимается
  // только с заголовком `X-Synth-Plugin-Id` и тем же значением, со scope
  // `plugins:invoke` и — при `plugins.hybrid.mode='allowlist'` — с именем
  // плагина в серверном allow-list. Гейт стоит на границе (после `requireAuth`,
  // где уже разрешён service-кредентал), поэтому правило действует на **все**
  // серверные API, а не только на плагинные роуты. Fail-closed: ключ с
  // привязкой без корректного заголовка отвергается всегда.
  app.use('/api/*', requirePluginTokenBinding(
    () => resolvePluginServerPolicy(deps.pluginRuntime.config),
  ));

  // ADR-098 (W5): деградированное хранилище — ADMIN-only + строгий read-only.
  // Guard идёт после `requireAuth` (нужен `user` для admin-проверки) и до роутов.
  // Ремонтные операции (maintenance: doctor/бэкап/выгрузка-перенос данных) не
  // блокируются — их нужно успеть выполнить до рестарта.
  app.use('/api/*', createStorageDegradedGuard({
    getDegraded: () => storage.degraded ?? null,
    isAdmin: (c) => hasAdminRole(c),
    mutationAllowlist: ['/api/v2/maintenance'],
  }));

  // ADR-098 (W5): диагностика деградации — проверка соединения с БД и признак
  // «нужен рестарт» (авто-возврат не реализован). Монтируется после guard'а:
  // не-администраторы получают 503 ещё до хендлера.
  app.route('/', createStorageStatusRoutes({ getDegraded: () => storage.degraded ?? null }));

  // ADR-052 (этап I): per-key rate limit service-key (`rateLimitPerMinute` ключа;
  // 0/не задан — без лимита) — паритет с managed backend (`app.ts`). После
  // `requireAuth`: `serviceKey` уже в контексте; для интерактивных кред
  // (api-key/cookie) middleware — no-op. Лимитер (fixed window 60 c) — один на
  // приложение, а не на запрос.
  const serviceKeyRateLimiter = new KeyRateLimiter(60_000);
  app.use('*', async (c, next) => {
    const credential = getServiceCredential(c);
    const limit = credential?.rateLimitPerMinute ?? 0;
    if (credential && limit > 0 && !serviceKeyRateLimiter.check(credential.keyId, limit)) {
      return c.json(
        { error: { code: 'RATE_LIMITED', message: 'Превышен лимит запросов по service-key' } },
        429,
      );
    }
    await next();
  });

  // ADR-052 (этап I): публичный OpenAPI-документ (spike). Отдаётся за
  // `requireAuth`; публичную выдачу без auth согласуем отдельно. Регистрируется
  // до прокси-middleware, чтобы в гибриде локальный документ не уходил на backend.
  app.get('/api/v2/openapi.json', (c) => c.json(getPublicOpenApiDocument()));

  // Гибрид (Batch 2, T5): серверные/админ-эндпоинты (которых нет у standalone
  // или источник истины — сервер) проксируются на удалённый backend.
  // Стоит ПОСЛЕ requireAuth и ДО локальных роутов — в гибриде перехватывает
  // /api/v2/{audit,users,admin,logs,gateway,context,llm,providers,models}.
  // Middleware регистрируется ВСЕГДА; без runtime-подключения getClient() даёт
  // null → next() (запрос обрабатывают локальные роуты).
  app.use('/api/*', createRemoteProxyMiddleware(
    () => connection.client,
    () => connection.getToken?.() ?? Promise.resolve(null),
  ));

  // ADR-089: реестр подписок WS-хаба создаётся ДО сборки зависимостей — funnel
  // (`onSessionMaterialized`) подписывает уже подключённых клиентов на новые сессии.
  const wsSubscriptions = new EventWebSocketSubscriptions();
  // Зависимости (stores/managers/оркестратор/событийное ядро/шедулер/webhooks).
  // ADR-094: реестр передаётся только при `metrics.enabled` — иначе коллекторы
  // не подключаются и `/metrics` отдаёт 404 (пустой реестр).
  const deps = await createStandaloneDeps(config, {
    getActiveRemoteProviderNames: () => hybrid.getActiveRemoteProviderNames(),
    isBlockLocalProviders: () => hybrid.isBlockLocalProviders(),
    // Workstream A1: read-only hybrid awareness инструментов проектов/сессий —
    // тот же клиент, что у HTTP-роутов (локальный + удалённый миры).
    getRemoteClient: () => connection.client,
    // ADR-090 Ф7: серверная политика плагинов удалённого сервера. Нет
    // подключения → политика не применима (`null`, поле в API не отдаётся);
    // сервер недоступен/старый → `undefined` → локальный плагин работает в
    // режиме cooperative (помечен «не проверен сервером»).
    getServerPluginPolicy: createServerPluginPolicyResolver(connection),
    onSessionMaterialized: (owner, sessionId) => {
      wsSubscriptions.subscribeToSession(owner, sessionId);
    },
  }, storage, metricsEnabled ? metrics : undefined);

  // PROP-125 §2: подключаем источник серверных MCP-серверов к менеджеру
  // (runtime-записи третьего вида). Поддержка фичи — по признаку backend'а
  // (`features.remoteMcp`), он читается при подключении гибрида.
  deps.mcpManager.setRemoteMcpSource(remoteMcpSource);

  // ADR-094: остановка фоновых коллекторов. Гибридный gauge (`synth_hybrid_connected`)
  // читает состояние подключения при скрейпе — accessor живёт в этой области
  // (`connection`), поэтому подключается здесь, а не в `deps.ts`.
  const stopMetricsCollectors: Array<() => void> = [...deps.stopMetricsCollectors];
  if (metricsEnabled) {
    const hybridMetrics = attachHybridMetrics(metrics, () => Boolean(connection.client));
    hybridOnRequest = hybridMetrics.onRequest;
    stopMetricsCollectors.push(hybridMetrics.stop);
  }

  // A2 «Живой обрыв связи с БД»: единая проводка рантайм-состояния хранилища —
  // публикация `storage.state` в инстансный канал, метрики состояния связи,
  // фоновая проба восстановления (тик 15 с) и таймер рестарта
  // (`storage.lostConnectionRestartAfterMs`, 0 — не перезапускать).
  // Событие/состояние — общие с managed backend (те же модули): расхождение
  // правил между приложениями уже давало разное поведение на одном отказе БД.
  const storageRuntime = attachStorageRuntimeWiring({
    eventBus: deps.eventBus,
    ...(metricsEnabled ? { metrics } : {}),
    health: storage.health ? () => storage.health!() : null,
    audit: storage.maintenanceAudit,
    restartAfterMs: config.storageLostConnectionRestartAfterMs ?? 0,
  });

  // Роуты API v2 (порядок монтирования — как раньше, см. mount-routes.ts).
  mountStandaloneRoutes(app, auth, {
    config,
    deps,
    // TTL cookie-сессии: то же живое состояние, что у `createLocalAuth`.
    sessionMaxAge,
    // ADR-094: админ-раздел «Наблюдаемость» — running-флаг, реестр, readiness,
    // backend хранения и uptime; readiness читается лениво (композиция ещё идёт).
    metrics: {
      runningEnabled: metricsEnabled,
      getRegistry: () => metrics,
      getReadiness: () => ({
        ready: initialized,
        storage: storage.degraded ? 'degraded' : 'ok',
      }),
      storageBackend: storage.kind,
      getUptimeSec: () => Math.floor(process.uptime()),
    },
    remote: {
      getClient: () => connection.client,
      getActiveRemoteModels: () => hybrid.getActiveRemoteModels(),
      getActiveRemoteProviderNames: () => hybrid.getActiveRemoteProviderNames(),
      isBlockLocalProviders: () => hybrid.isBlockLocalProviders(),
    },
    // ADR-089: роуты сессий уведомляют WS-хаб о созданной/форкнутой сессии
    // (паритет с managed `EventHub.subscribeToSession`) — тем же реестром, что
    // и `onSessionMaterialized`; fork/import идут мимо funnel'а.
    subscribeWsSession: (userId, sessionId) => { wsSubscriptions.subscribeToSession(userId, sessionId); },
    subscribeWsProject: (userId, projectId) => { wsSubscriptions.subscribeToProject(userId, projectId); },
  });

  // Глобальный SSE-хаб (GET /api/v2/events) — после роутов событий.
  // B1: хаб переаутентифицирует cookie-сессию на keepalive-такте и завершает стрим.
  registerEventsSse(app, deps.eventBus, { auth });

  // 404
  app.notFound((c) => {
    return c.json({
      error: {
        code: 'NOT_FOUND',
        message: `Маршрут не найден: ${c.req.method} ${c.req.path}`,
      },
    }, 404);
  });

  // Создаём HTTP сервер (статика UI + раздача Hono-приложения).
  const server = createStandaloneHttpServer({ app, uiDistPath: config.uiDistPath });

  // WebSocket /ws/events
  const wss = attachEventWebSocket({
    server,
    auth,
    connection,
    eventBus: deps.eventBus,
    sessionManager: deps.sessionManager,
    queueManager: deps.queueManager,
    processMessage: deps.processMessage,
    orchestrator: deps.orchestrator,
    subscriptions: wsSubscriptions,
    // ADR-089 (standalone): нормализация legacy-владельца (UUID профиля `local`)
    // при снимке подписок `connect` — иначе такие сессии не получают подписчиков.
    localOwnerResolver: deps.localOwnerResolver,
    // ADR-162: каналы видимых проектов при connect (как список `GET /projects`).
    listVisibleProjectIds: async (userId) =>
      (await deps.projectStore.list({ userId })).map((project) => project.id),
    // ADR-106 Ф3: реестр подтверждений — ответ принимает только носитель
    // покрывающего гранта (не «кто видит сессию»).
    ...(deps.approvalRegistry ? { approvalRegistry: deps.approvalRegistry } : {}),
    // ACL моделей: `send_message` минует HTTP-приём промпта — проверка на кадре
    // тем же швом и по тому же принципалу (владелец сессии).
    modelAccess: deps.modelAccessGate,
    // ADR-157: hard-бюджет — на кадре `send_message` (WS минует HTTP-приём).
    ...(deps.budgetAdmission ? { budgetAdmission: deps.budgetAdmission } : {}),
    // ADR-094: активные WS-соединения — в streams_active (если метрики включены).
    metrics: metricsEnabled ? metrics : undefined,
  });

  const port = config.port;

  console.log(`synth-core starting on http://localhost:${port}`);
  console.log(`  data dir: ${config.dataDir}`);
  console.log(`  api key: ${config.apiKey.slice(0, 8)}...`);
  if (config.uiDistPath && existsSync(config.uiDistPath)) {
    console.log(`  ui: serving from ${config.uiDistPath}`);
  }
  if (config.defaultBackendUrl) {
    console.log(`  remote: гибридный режим (сервер ${config.defaultBackendUrl}) — подключение в рантайме`);
  }

  // Watcher фактической живости: создаётся (но НЕ стартует — чтобы тесты app не
  // гоняли интервалы); запускает cli.ts через handle.startConnectionWatcher().
  const connectionWatcher = hybrid.createConnectionWatcher();

  // Композиция завершена — readiness переключается в ready (ADR-094).
  initialized = true;
  if (metricsEnabled) setSynthReady(metrics, 1);

  return {
    app,
    server,
    wss,
    port,
    // Graceful shutdown (`main.ts`): остановка приёма и активных ходов требует
    // тех же экземпляров, что уже собраны в `deps` — новых инстансов не создаём.
    // `queueManager.stopAll()` → `orchestrator.cancelAll()` → ожидание снятия
    // маркера `currentStream` (`sessionManager.getSessionMeta`) → закрытие
    // истории залипших (`recoverStreamingMessages`).
    queueManager: deps.queueManager,
    orchestrator: deps.orchestrator,
    sessionManager: deps.sessionManager,
    // ADR-094: реестр метрик, backend хранения и состояние деградации —
    // для диагностики/тестов и будущих доменных коллекторов.
    metrics,
    storageKind: storage.kind,
    getStorageDegraded: () => storage.degraded ?? null,
    // ADR-094: остановка процессных метрик **и** фоновых доменных коллекторов
    // (таймеры сессий/хранилища, подписка шины, decision/hybrid-коллекторы).
    stopMetrics: () => {
      stopProcessMetrics?.stop();
      for (const stop of stopMetricsCollectors) {
        try {
          stop();
        } catch {
          // Остановка метрик не должна ломать shutdown.
        }
      }
    },
    /** ADR-094: только фоновые доменные коллекторы (если нужно раздельно). */
    stopMetricsCollectors,
    /**
     * A2: остановка проводки состояния связи с хранилищем (проба/таймер рестарта,
     * подписка на события и метрики) — на graceful shutdown.
     */
    stopStorageRuntime: () => storageRuntime.stop(),
    connection,
    connectRemote: hybrid.connectRemote,
    connectRemoteFromSaved: hybrid.connectRemoteFromSaved,
    connectRemoteWithApiKey: hybrid.connectRemoteWithApiKey,
    disconnectRemote: hybrid.disconnectRemote,
    // Watcher фактической живости подключения: НЕ стартует внутри
    // createStandaloneApp — запускает/останавливает cli.ts (server.listen →
    // gracefulShutdown), чтобы тесты app не держали фоновых интервалов.
    startConnectionWatcher: () => connectionWatcher?.start(),
    stopConnectionWatcher: () => connectionWatcher?.stop(),
    /**
     * Прогрев MCP-соединений (см. `server/app/mcp-warmup.ts`): подключает
     * серверы, включённые по умолчанию (`enabledByDefault` + проектные
     * `defaultOn`), сразу после старта — панель «MCP-серверы» показывает
     * `подключён`, а не `не подключён` до первого хода. Best-effort, не бросает.
     * Запускается из `main.ts`/`cli.ts` после `server.listen` (как
     * `startConnectionWatcher`) — чтобы тесты приложения не поднимали
     * MCP-процессов.
     */
    warmupMcpServers: () =>
      runMcpWarmup({
        mcpManager: deps.mcpManager,
        mcpRegistryStore: deps.mcpRegistryStore,
        projectStore: deps.projectStore,
        toolRegistry: deps.toolRegistry,
      }),
    getHybridStatus: hybrid.getHybridState,
    eventBus: deps.eventBus,
    // ADR-133: порт runtime-настроек — планировщик обновлений перечитывает
    // тумблер `updates.check` на каждом тике (без рестарта).
    settingsStore: deps.settingsStore,
    // ADR-089: ядро событий — роутер, funnel создания сессий и хранилища
    // (понадобятся на этапах 5–6 при подключении роутов приёма событий).
    eventRouter: deps.eventRouter,
    requestSessionService: deps.requestSessionService,
    eventBindingStore: deps.eventBindingStore,
    eventJournal: deps.eventJournal,
    // ADR-090 (Ф5б-1): рантайм плагинов — старт-активация в `main.ts`
    // и точки для HTTP API/CLI (Ф5б-2/3).
    pluginRuntime: deps.pluginRuntime,
    // ADR-160 (Ф10): синхронизация шаблонов пайплайнов плагинов с активациями
    // хоста (старт-вызов после старт-активации в `main.ts`).
    syncPluginPipelines: deps.syncPluginPipelines,
    // ADR-089: ingress-точка приёма внешних событий.
    ingress: deps.eventIngress,
    // ADR-051 (срез) / ADR-089: реестр расписаний и планировщик.
    scheduleStore: deps.scheduleStore,
    scheduler: deps.schedulerService,
    // ADR-089: остановка sweeper'а ephemeral-сессий (вызывается на graceful shutdown).
    stopEphemeralSweeper: deps.stopEphemeralSweeper,
    // ADR-089: остановка периодической retention-очистки журнала событий.
    stopEventJournalPruner: deps.stopEventJournalPruner,
    // ADR-102: остановка retention-очистки суточных роллапов аналитики.
    stopAnalyticsRollupPruner: deps.stopAnalyticsRollupPruner,
    // Этап 1 roadmap 0.13 (блок 3): остановка retention-очистки вопросов и
    // освобождение ожиданий ответа.
    stopQuestionPruner: () => {
      deps.stopQuestionPruner();
      deps.questionService?.dispose();
    },
    // Этап 1 roadmap 0.13 (блок 4): остановка retention-очистки реестра
    // фоновых прогонов.
    stopBackgroundRunPruner: () => deps.stopBackgroundRunPruner(),
    // PROP-097 (блок 5b): остановка retention-очистки логов фоновых процессов.
    stopProcessLogPruner: () => deps.stopProcessLogPruner(),
    // ADR-115: остановка GC осиротевших вложений сообщений.
    stopAttachmentPruner: () => deps.stopAttachmentPruner(),
    // ADR-115 × ADR-077: остановка уборки временных каталогов медиа-раннера.
    stopMediaTempPruner: () => deps.stopMediaTempPruner(),
    // PROP-132 (Ф3в): остановка сервиса терминалов (закрытие живых PTY).
    stopTerminalService: () => deps.stopTerminalService(),
    // ADR-052 (этап II): остановка движка webhooks и retention-очистки доставок.
    stopWebhookService: () => deps.webhookService.stop(),
    stopWebhookDeliveryPruner: () => deps.stopWebhookDeliveryPruner(),
    // Egress: остановка retention-очистки журнала внешних запросов.
    stopEgressLogPruner: () => deps.stopEgressLogPruner(),
    // ADR-052 (этап II): реестр подписок webhooks (для тестов/диагностики).
    webhookStore: deps.webhookStore,
    webhookService: deps.webhookService,
    // ADR-051 (срез): остановка планировщика (на graceful shutdown).
    stopScheduler: () => deps.schedulerService.stop(),
    // PROP-141 (Часть B): остановка движка таймеров/будильников.
    stopTimerService: () => deps.stopTimerService(),
    // ADR-051 (дополнение): остановка цикла выбора лидера (освобождает лок).
    stopLeader: () => deps.stopLeader(),
    // ADR-077 (шаг B2): остановка источника MCP-серверов исполнителя (в inline — no-op).
    stopExecutorMcpSource: () => deps.executorMcpSource?.close(),
    // PROP-125 §2: остановка источника серверных MCP-серверов гибрида.
    stopRemoteMcpSource: () => remoteMcpSource.close(),
    // ADR-097: освобождение ресурсов backend'а хранения (пул соединений PG);
    // `file`/`memory` `close` не задают — вызов безопасен (optional).
    closeStorage: async () => {
      await storage.close?.();
    },
    // Текущий мост событий (создаётся/обновляется в applyConnected) — для stop() при shutdown.
    get remoteEventBridge(): RemoteEventBridge | undefined {
      return hybrid.getRemoteEventBridge();
    },
  };
}
