/**
 * ADR-023: декларативные env-оверрайды скалярных ключей конфигурации.
 *
 * Имя переменной собирается по правилу `SYNTH_<SECTION>_<KEY>`, где camelCase
 * ключа переводится в SNAKE_CASE (`autoBind` → `SYNTH_EVENTS_AUTO_BIND`,
 * `ephemeralTtl` → `SYNTH_EVENTS_EPHEMERAL_TTL`). Реестр `ENV_OVERRIDES` —
 * единственный источник истины; применяется **в одном месте** (`loadConfig`,
 * после слияния defaults + config.yaml и до CLI-overrides), поэтому все
 * потребители `@itphx/synth-shared/config` получают поддержку автоматически.
 *
 * Приоритет (ADR-023): CLI-флаги (`overrides`) > env (`SYNTH_*`) > config.yaml > defaults.
 */
import { bootstrapServiceKeysSchema, oauthProvidersSchema, OBFUSCATION_AUTO_CAPTURE_MODES } from './types.js';
import {
  isValidPluginRegistryUrl,
  normalizePluginRegistry,
} from '../types/plugin-registry.js';
import { GlobalRole } from '../types/user.js';

export type EnvOverrideType = 'boolean' | 'number' | 'string';

export interface EnvOverrideDefinition {
  /** Секция верхнего уровня конфига (`events`, `scheduler`, `webhooks`, `decision`). */
  section: string;
  /** Ключ внутри секции (camelCase, как в `types.ts`). */
  key: string;
  /** Тип значения для парсинга env-строки. */
  type: EnvOverrideType;
}

/**
 * Реестр env-оверрайдов скалярных ключей вложенных секций (ADR-023).
 *
 * Объектные/нескалярные ключи (`events.allowedSources`, `events.identityMap`,
 * `events.dedupStore`, `events.unknownAgentTemplate`, `scheduler.leaderElection`,
 * `scheduler.crossProcessLocks`, `mcp.servers`, …) намеренно не входят: у них нет
 * плоского строкового представления — они остаются в config.yaml.
 */
export const ENV_OVERRIDES: readonly EnvOverrideDefinition[] = [
  // llm: лимит вывода по умолчанию (0 — авто-дефолт ядра).
  { section: 'llm', key: 'maxTokens', type: 'number' },
  // llm.doomLoop: режим защиты от зацикливания (`soft`|`hard`) —
  // `SYNTH_LLM_DOOM_LOOP_MODE`. Только config/env: runtime-настройки у ключа нет
  // (осознанное ограничение, см. `llmConfigSchema`).
  { section: 'llm', key: 'doomLoop.mode', type: 'string' },
  // llm: планировщик обращений к провайдерам (п9). `defaultConcurrency` —
  // запись «тип провайдера → лимит»: у неё нет плоского строкового
  // представления, она остаётся в config.yaml.
  { section: 'llm', key: 'queueWaitTimeoutMs', type: 'number' },
  { section: 'llm', key: 'bootMaxConcurrentStarts', type: 'number' },
  // llmGateway (ADR-036): мастер-выключатель шлюза. ADR-147: дефолт единый для
  // всех профилей — включён; env перебивает и его, и config.yaml, но ниже
  // runtime-тумблера из UI (`settings.json`).
  { section: 'llmGateway', key: 'enabled', type: 'boolean' },
  // session.autoTitle: авто-именование сессии (мастер-флаг, отсрочка на
  // приветствии, число реплик, порог «сигнала задачи»).
  { section: 'session', key: 'autoTitle.enabled', type: 'boolean' },
  { section: 'session', key: 'autoTitle.deferOnChatter', type: 'boolean' },
  { section: 'session', key: 'autoTitle.maxAttempts', type: 'number' },
  { section: 'session', key: 'autoTitle.minSignalChars', type: 'number' },
  // context: политика ограничения контекстного окна (`off`|`warn`|`enforce`).
  { section: 'context', key: 'windowPolicy', type: 'string' },
  // events (ADR-089)
  { section: 'events', key: 'enabled', type: 'boolean' },
  { section: 'events', key: 'defaultMode', type: 'string' },
  { section: 'events', key: 'ephemeralTtl', type: 'string' },
  { section: 'events', key: 'journalRetentionDays', type: 'number' },
  { section: 'events', key: 'keyRateLimitPerMinute', type: 'number' },
  { section: 'events', key: 'decisionRouting', type: 'boolean' },
  { section: 'events', key: 'autoBind', type: 'boolean' },
  { section: 'events', key: 'autoBindAgentTemplate', type: 'string' },
  // scheduler (ADR-051 срез / ADR-089)
  { section: 'scheduler', key: 'enabled', type: 'boolean' },
  { section: 'scheduler', key: 'tickSec', type: 'number' },
  { section: 'scheduler', key: 'catchUp', type: 'string' },
  { section: 'scheduler', key: 'jobRetentionDays', type: 'number' },
  // webhooks (ADR-052, этап II)
  { section: 'webhooks', key: 'enabled', type: 'boolean' },
  { section: 'webhooks', key: 'maxAttempts', type: 'number' },
  { section: 'webhooks', key: 'timeoutMs', type: 'number' },
  { section: 'webhooks', key: 'deliveryRetentionDays', type: 'number' },
  // egress (настраиваемая политика + журнал): только скалярные ключи.
  { section: 'egress', key: 'tools.mode', type: 'string' },
  { section: 'egress', key: 'webhooks.mode', type: 'string' },
  { section: 'egress', key: 'log.enabled', type: 'boolean' },
  { section: 'egress', key: 'log.retentionDays', type: 'number' },
  // proxy (ADR-099, D1): скалярные ключи секции; списки (noProxy) — в config/env.
  { section: 'proxy', key: 'enabled', type: 'boolean' },
  { section: 'proxy', key: 'url', type: 'string' },
  { section: 'proxy', key: 'httpProxy', type: 'string' },
  { section: 'proxy', key: 'httpsProxy', type: 'string' },
  { section: 'proxy', key: 'allProxy', type: 'string' },
  { section: 'proxy', key: 'fallbackDirect', type: 'boolean' },
  { section: 'proxy', key: 'connectTimeoutMs', type: 'number' },
  // decision (ADR-084)
  { section: 'decision', key: 'enabled', type: 'boolean' },
  { section: 'decision', key: 'provider', type: 'string' },
  { section: 'decision', key: 'model', type: 'string' },
  { section: 'decision', key: 'confidenceThreshold', type: 'number' },
  { section: 'decision', key: 'escalationProvider', type: 'string' },
  { section: 'decision', key: 'escalationModel', type: 'string' },
  // analytics (ADR-102)
  { section: 'analytics', key: 'retentionDays', type: 'number' },
  // git (ADR-076): таймауты сетевых git-операций (0 — без таймаута).
  { section: 'git', key: 'cloneTimeoutMs', type: 'number' },
  { section: 'git', key: 'fetchTimeoutMs', type: 'number' },
  // git-тулы агента: локальные изменяющие операции и сетевые (0 — без таймаута).
  { section: 'git', key: 'localTimeoutMs', type: 'number' },
  { section: 'git', key: 'networkTimeoutMs', type: 'number' },
  // ssh (PROP-124): режим работы инстанса с SSH-ключами (`tools`|`agent`).
  // Переменная `SYNTH_SSH_MODE` читается НЕ здесь, а дедикарованным
  // резолвером `resolveSshMode` (core) — как `SYNTH_EXECUTION_MODE`/
  // `SYNTH_STORAGE_BACKEND`: один путь чтения на переменную, невалидное
  // значение — ошибка конфигурации (fail-closed), а не warn + дефолт.
  // questions (этап 1 roadmap 0.13 — блок 3): таймаут ответа + retention.
  { section: 'questions', key: 'timeoutMs', type: 'number' },
  { section: 'questions', key: 'retentionDays', type: 'number' },
  // background (этап 1 roadmap 0.13 — блок 4): реестр фоновых прогонов.
  { section: 'background', key: 'enabled', type: 'boolean' },
  { section: 'background', key: 'maxSubagentsPerSession', type: 'number' },
  { section: 'background', key: 'maxProcessesPerSession', type: 'number' },
  { section: 'background', key: 'maxRunsPerSession', type: 'number' },
  { section: 'background', key: 'logMaxBytes', type: 'number' },
  { section: 'background', key: 'retentionDays', type: 'number' },
  // recovery (ADR-149): бюджет автовосстановления прерванных ходов +
  // детект crash-loop. Вложенные ключи `crashLoop.*` дают
  // `SYNTH_RECOVERY_CRASH_LOOP_WINDOW_MINUTES`/`SYNTH_RECOVERY_CRASH_LOOP_MAX_RESTARTS`.
  { section: 'recovery', key: 'autoResume', type: 'boolean' },
  { section: 'recovery', key: 'maxAttempts', type: 'number' },
  { section: 'recovery', key: 'crashLoop.windowMinutes', type: 'number' },
  { section: 'recovery', key: 'crashLoop.maxRestarts', type: 'number' },
  // agents: предохранитель по объёму промпта саб-агента (не окно модели).
  { section: 'agents', key: 'subagentMaxInputTokens', type: 'number' },
  // agents: лимит глубины вложенности саб-агентов (0 — без ограничения).
  { section: 'agents', key: 'subagentDepth', type: 'number' },
  // limits: лимит тяжёлых операций с сессиями в минуту (0 — без ограничения).
  { section: 'limits', key: 'sessionOpsPerMinute', type: 'number' },
  // auth: время жизни cookie-сессии, минут (`SYNTH_AUTH_SESSION_MAX_AGE_MINUTES`).
  // Применяется и в standalone (`auth/local.ts` — через live-резолвер
  // `resolveSessionMaxAge`), и в managed (backend middleware): cookie новых
  // логинов выдаётся с текущим TTL без рестарта. Второе имя на тот же ключ —
  // legacy managed-переменная `SYNTH_SESSION_MAX_AGE` (минуты): в реестр она не
  // входит (здесь одно имя на ключ), её читает `buildAuthConfig` backend'а и
  // уступает дорогу новому имени (однократный warn в лог).
  { section: 'auth', key: 'sessionMaxAgeMinutes', type: 'number' },
  // storage (A1 «Старт без БД»): бюджет ожидания БД на старте —
  // `SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS` (каноническое имя по правилу
  // `SYNTH_<SECTION>_<KEY>` для вложенного ключа `postgres.startupWaitMs`).
  // Короткое имя `SYNTH_STORAGE_STARTUP_WAIT_MS` (решение владельца 2026-11-29)
  // читает резолвер `resolvePostgresConfig`: `SYNTH_POSTGRES_*`-параметры БД
  // живут в своём префиксе и в этом реестре не значатся.
  { section: 'storage', key: 'postgres.startupWaitMs', type: 'number' },
  // attachments (ADR-115): вложения сообщений. Семейства MIME
  // (`SYNTH_ATTACHMENTS_MODALITIES`, csv) — объектный ключ, обрабатывается
  // отдельно (`applyAttachmentsModalitiesEnvOverride`); список префиксов
  // (`allowedMimePrefixes`) остаётся только в config.yaml.
  { section: 'attachments', key: 'enabled', type: 'boolean' },
  { section: 'attachments', key: 'workspaceFallback', type: 'boolean' },
  { section: 'attachments', key: 'maxBytesPerFile', type: 'number' },
  { section: 'attachments', key: 'maxFilesPerMessage', type: 'number' },
  { section: 'attachments', key: 'maxBytesPerSession', type: 'number' },
  { section: 'attachments', key: 'gcDays', type: 'number' },
  // attachments: размер части chunked-загрузки, байт (схема: ≥ 1024;
  // невалидное значение ниже порога отбрасывает резолвер core).
  { section: 'attachments', key: 'maxChunkBytes', type: 'number' },
  // attachments: число одновременных chunked-загрузок — на сессию и глобально.
  { section: 'attachments', key: 'maxActiveUploadsPerSession', type: 'number' },
  { section: 'attachments', key: 'maxActiveUploads', type: 'number' },
  // attachments: квота staging-загрузок на владельца — объём и число объектов
  // (`SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER`/`..._OBJECTS_PER_OWNER`).
  // `0` — без ограничения (схема допускает 0, см. `attachmentsConfigSchema`).
  { section: 'attachments', key: 'maxStagingBytesPerOwner', type: 'number' },
  { section: 'attachments', key: 'maxStagingObjectsPerOwner', type: 'number' },
  // metrics (ADR-094): Helm ставит `SYNTH_METRICS_ENABLED` — имя должно совпадать.
  { section: 'metrics', key: 'enabled', type: 'boolean' },
  // terminal (PROP-132): мастер-выключатель терминального контура.
  { section: 'terminal', key: 'enabled', type: 'boolean' },
  // terminal (PROP-132): восстановление терминалов из снимков после рестарта.
  { section: 'terminal', key: 'autoRestore', type: 'boolean' },
  // terminal (PROP-132): параметры выполнения (редактируются из админки).
  // Имя переменной собирается тем же правилом секций (см. `envOverrideName`):
  // camelCase → SNAKE_CASE, префикс `SYNTH_<SECTION>_` — то есть
  // `SYNTH_TERMINAL_IDLE_MINUTES`, `SYNTH_TERMINAL_MAX_PER_PROJECT`,
  // `SYNTH_TERMINAL_MAX_PER_INSTANCE`, `SYNTH_TERMINAL_SHELL`,
  // `SYNTH_TERMINAL_AUDIT_INPUT`. Невалидное значение (не число/не булево,
  // пустая строка) — warn + игнор (fail-soft, как у остальных секций).
  { section: 'terminal', key: 'idleMinutes', type: 'number' },
  { section: 'terminal', key: 'maxPerProject', type: 'number' },
  { section: 'terminal', key: 'maxPerInstance', type: 'number' },
  { section: 'terminal', key: 'shell', type: 'string' },
  { section: 'terminal', key: 'auditInput', type: 'boolean' },
  // updates (ADR-133): каналы обновлений. `check` — автопроверка в фоне;
  // `channel` — `auto`|`stable`|`beta`; интервал и реестры каналов.
  { section: 'updates', key: 'check', type: 'boolean' },
  { section: 'updates', key: 'channel', type: 'string' },
  { section: 'updates', key: 'intervalHours', type: 'number' },
  { section: 'updates', key: 'stableRegistry', type: 'string' },
  { section: 'updates', key: 'betaRegistry', type: 'string' },
  // tools: общий предел вывода инструментов (строк/байт).
  { section: 'tools', key: 'outputMaxLines', type: 'number' },
  { section: 'tools', key: 'outputMaxBytes', type: 'number' },
  // authority (ADR-106 Ф1): мастер-выключатель слоя и режим наблюдения.
  { section: 'authority', key: 'enabled', type: 'boolean' },
  { section: 'authority', key: 'shadow', type: 'boolean' },
  // plugins (ADR-090): политики слоя плагинов. Списки (allowlist/denylist/
  // remoteAllowlist) и trustedRegistries — объектные, остаются в config.yaml
  // (trustedRegistries читается отдельно ниже — json-массив или csv).
  // registry — URL npm-реестра плагинов (значение нормализуется).
  { section: 'plugins', key: 'registry', type: 'string' },
  { section: 'plugins', key: 'enabled', type: 'boolean' },
  { section: 'plugins', key: 'runtimeInstall', type: 'string' },
  { section: 'plugins', key: 'trustFloor', type: 'string' },
  { section: 'plugins', key: 'scan', type: 'string' },
  { section: 'plugins', key: 'exactHostExceptions', type: 'string' },
  { section: 'plugins', key: 'promptBlockMaxChars', type: 'number' },
  { section: 'plugins', key: 'executionEnabled', type: 'boolean' },
  { section: 'plugins', key: 'llmFilterTimeoutMs', type: 'number' },
  // Ф5в: деплой-каталог из образа/PVC и «неприкосновенность» management-плагинов.
  { section: 'plugins', key: 'deployDir', type: 'string' },
  { section: 'plugins', key: 'deployTrust', type: 'string' },
  { section: 'plugins', key: 'managedReadonly', type: 'boolean' },
  // ADR-090 (WP-F): провайдер/модель эмбеддингов для `facade.embed`.
  { section: 'plugins', key: 'embeddingProvider', type: 'string' },
  { section: 'plugins', key: 'embeddingModel', type: 'string' },
  // ADR-160: провайдер памяти по умолчанию (`SYNTH_PLUGINS_MEMORY_DEFAULT_PROVIDER`).
  { section: 'plugins', key: 'memory.defaultProvider', type: 'string' },
  // Ф7: режим серверной политики плагинов в гибриде (`off`|`allowlist`).
  // Список имён (`plugins.hybrid.allow`) — объектный, остаётся в config.yaml.
  { section: 'plugins', key: 'hybrid.mode', type: 'string' },
];

/** camelCase → SNAKE_CASE (`autoBind` → `AUTO_BIND`, `ephemeralTtl` → `EPHEMERAL_TTL`). */
export function toSnakeCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

/**
 * Роли пользователя единого API-ключа (`auth.apiKeyRoles`), csv: `ADMIN,USER`.
 *
 * Намеренно **fail-closed** (в отличие от прочих env-оверрайдов): неизвестная
 * роль — ошибка конфигурации на загрузке, а не warn+игнор. Иначе опечатка в
 * `SYNTH_API_KEY_ROLES` молча оставляла бы дефолт (`USER`) или, хуже, ключ без
 * ожидаемых прав; для прав доступа это недопустимо.
 */
export const API_KEY_ROLES_ENV = 'SYNTH_API_KEY_ROLES';

const API_KEY_ROLE_VALUES = Object.values(GlobalRole) as string[];

/**
 * Разобрать csv ролей API-ключа (`ADMIN,USER`; регистр и пробелы не важны).
 * Пустой список и неизвестная роль → `Error` (fail-closed, понятный текст).
 * Дубликаты схлопываются с сохранением порядка.
 */
export function parseApiKeyRoles(raw: string): GlobalRole[] {
  const tokens = raw
    .split(',')
    .map((part) => part.trim().toUpperCase())
    .filter((part) => part !== '');

  if (tokens.length === 0) {
    throw new Error(
      `[config] ${API_KEY_ROLES_ENV}: пустой список ролей; допустимо: ${API_KEY_ROLE_VALUES.join(', ')}`,
    );
  }

  const roles: GlobalRole[] = [];
  for (const token of tokens) {
    if (!API_KEY_ROLE_VALUES.includes(token)) {
      throw new Error(
        `[config] ${API_KEY_ROLES_ENV}: неизвестная роль "${token}"; ` +
          `допустимо: ${API_KEY_ROLE_VALUES.join(', ')}`,
      );
    }
    const role = token as GlobalRole;
    if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

function applyApiKeyRolesEnvOverride<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv,
): void {
  const raw = env[API_KEY_ROLES_ENV];
  if (raw === undefined || raw === '') return;

  const roles = parseApiKeyRoles(raw);

  const current = config.auth;
  const auth =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  auth.apiKeyRoles = roles;
  (config as Record<string, unknown>).auth = auth;
}

/**
 * Полное env-имя определения: `SYNTH_<SECTION>_<KEY>`. Точки в ключе означают
 * вложенность (`log.enabled` → `SYNTH_EGRESS_LOG_ENABLED`).
 */
export function envOverrideName(def: EnvOverrideDefinition): string {
  const key = def.key.split('.').map(toSnakeCase).join('_');
  return `SYNTH_${toSnakeCase(def.section)}_${key}`;
}

export type ParsedEnvValue =
  | { ok: true; value: boolean | number | string }
  | { ok: false };

/**
 * Парсинг env-строки по типу ключа:
 * - `boolean` — `true`/`1`/`false`/`0` (регистронезависимо);
 * - `number` — `Number()` с проверкой `Number.isFinite`;
 * - `string` — как есть.
 *
 * Пустая строка (переменная задана, но пуста) → `{ok:false}` — трактуется как
 * «не задано» (как `resolveDataDir`/`resolveDecisionProvider` с `if (envVal)`).
 * Нераспознанное значение → `{ok:false}`: потребитель логирует warn и игнорирует.
 */
export function parseEnvValue(raw: string, type: EnvOverrideType): ParsedEnvValue {
  if (raw === '') return { ok: false };

  switch (type) {
    case 'boolean': {
      const v = raw.toLowerCase();
      if (v === 'true' || v === '1') return { ok: true, value: true };
      if (v === 'false' || v === '0') return { ok: true, value: false };
      return { ok: false };
    }
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false };
      return { ok: true, value: n };
    }
    case 'string':
      return { ok: true, value: raw };
  }
}

/**
 * Применяет env-оверрайды к уже слитому конфигу (defaults + config.yaml).
 *
 * Мутирует переданный объект (в `loadConfig` это свежий результат `deepMerge`) и
 * возвращает его. Секции клонируются, чтобы не мутировать `defaultConfig`.
 * Неизвестные env игнорируются молча; невалидное значение — warn в console и
 * игнор (как `resolvePort`/`resolveIgnoreRules`, без падения).
 */
export function applyEnvOverrides<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  for (const def of ENV_OVERRIDES) {
    const name = envOverrideName(def);
    const raw = env[name];
    if (raw === undefined) continue;

    const parsed = parseEnvValue(raw, def.type);
    if (!parsed.ok) {
      // Пустая строка — «не задано» (тихий игнор). Нераспознанное значение — warn.
      if (raw !== '') {
        console.warn(
          `[config] невалидное значение ${name}="${raw}" (ожидается ${def.type}) — игнорируется`,
        );
      }
      continue;
    }

    // ADR-090: URL npm-реестра плагинов проверяется и нормализуется здесь же
    // (trim, без завершающего слэша, хост в нижнем регистре).
    let value: boolean | number | string = parsed.value;
    if (def.section === 'plugins' && def.key === 'registry' && typeof value === 'string') {
      if (!isValidPluginRegistryUrl(value)) {
        console.warn(`[config] невалидный URL ${name}="${raw}" — игнорируется`);
        continue;
      }
      value = normalizePluginRegistry(value);
    }

    const current = config[def.section];
    const section =
      current !== null && typeof current === 'object' && !Array.isArray(current)
        ? { ...(current as Record<string, unknown>) }
        : {};
    // `key` может быть вложенным (`log.enabled`): клонируем промежуточные объекты,
    // чтобы не мутировать defaultConfig.
    const path = def.key.split('.');
    let target: Record<string, unknown> = section;
    for (let i = 0; i < path.length - 1; i += 1) {
      const part = path[i]!;
      const child = target[part];
      const copy =
        child !== null && typeof child === 'object' && !Array.isArray(child)
          ? { ...(child as Record<string, unknown>) }
          : {};
      target[part] = copy;
      target = copy;
    }
    target[path[path.length - 1]!] = value;
    (config as Record<string, unknown>)[def.section] = section;
  }

  return config;
}

/**
 * ADR-115: env-имя списка включённых семейств вложений.
 *
 * Значение — csv из `image,pdf,audio,video`; перечисленные семейства
 * включаются, отсутствующие — выключаются (полный список заменяется).
 * Пустая строка — «не задано».
 */
export const ATTACHMENTS_MODALITIES_ENV = 'SYNTH_ATTACHMENTS_MODALITIES';

/** Канонические семейства вложений (порядок — как в схеме). */
export const ATTACHMENT_MODALITY_KEYS = ['image', 'pdf', 'audio', 'video'] as const;
export type AttachmentModalityKey = (typeof ATTACHMENT_MODALITY_KEYS)[number];

/**
 * Разобрать csv семейств вложений. Неизвестные элементы пропускаются с warn;
 * если валидных нет — `undefined` (значение игнорируется, как невалидный env).
 */
export function parseAttachmentsModalities(
  raw: string,
): Record<AttachmentModalityKey, boolean> | undefined {
  const tokens = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '');
  if (tokens.length === 0) return undefined;

  const enabled = new Set<AttachmentModalityKey>();
  for (const token of tokens) {
    if ((ATTACHMENT_MODALITY_KEYS as readonly string[]).includes(token)) {
      enabled.add(token as AttachmentModalityKey);
    } else {
      console.warn(
        `[config] неизвестное семейство вложений "${token}" в ${ATTACHMENTS_MODALITIES_ENV} — пропущено`,
      );
    }
  }
  if (enabled.size === 0) return undefined;
  return {
    image: enabled.has('image'),
    pdf: enabled.has('pdf'),
    audio: enabled.has('audio'),
    video: enabled.has('video'),
  };
}

/**
 * Применить csv-оверрайд `SYNTH_ATTACHMENTS_MODALITIES` к секции `attachments`
 * (список перечисляет только **включённые** семейства). Невалидное значение —
 * warn и игнор (fail-soft, как у остальных env-оверрайдов).
 */
function applyAttachmentsModalitiesEnvOverride<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv,
): void {
  const raw = env[ATTACHMENTS_MODALITIES_ENV];
  if (raw === undefined || raw === '') return;

  const parsed = parseAttachmentsModalities(raw);
  if (!parsed) {
    console.warn(
      `[config] невалидное значение ${ATTACHMENTS_MODALITIES_ENV}="${raw}" — игнорируется`,
    );
    return;
  }

  const current = config.attachments;
  const attachments =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  attachments.modalities = parsed;
  (config as Record<string, unknown>).attachments = attachments;
}

/**
 * ADR-105 (Ф3): env-оверрайд каталога OAuth-провайдеров (`oauth.providers`).
 *
 * Значение — JSON-объект «имя → описание». Провайдер из env заменяет
 * одноимённого из config.yaml; остальные записи config.yaml сохраняются.
 * Невалидный JSON/набор — warn в console и игнор (fail-soft: кривой каталог
 * не должен ронять старт инстанса — доступы просто не обновятся).
 */
function applyOAuthProvidersEnvOverride<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv,
): void {
  const raw = env[OAUTH_PROVIDERS_ENV];
  if (raw === undefined || raw === '') return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`[config] невалидный JSON ${OAUTH_PROVIDERS_ENV} — игнорируется`);
    return;
  }

  const validated = oauthProvidersSchema.safeParse(parsed);
  if (!validated.success) {
    console.warn(`[config] ${OAUTH_PROVIDERS_ENV} не прошёл валидацию — игнорируется`);
    return;
  }

  const current = config.oauth;
  const oauth =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  const providers =
    oauth.providers !== null && typeof oauth.providers === 'object' && !Array.isArray(oauth.providers)
      ? { ...(oauth.providers as Record<string, unknown>) }
      : {};
  oauth.providers = { ...providers, ...validated.data };
  (config as Record<string, unknown>).oauth = oauth;
}

/**
 * PROP-136b: env-имена **зеркального** чекера команд (`security.commandPolicy`).
 *
 * Имена намеренно короткие (`SYNTH_COMMAND_POLICY_*`, без `SECURITY_`) — так
 * их задают оператор и Helm; `TOKEN` — **путь** к файлу токена (инвариант 13),
 * не значение. Приоритет — общий (ADR-023): env > config.yaml > дефолт.
 */
export const COMMAND_POLICY_ENV = {
  enabled: 'SYNTH_COMMAND_POLICY_ENABLED',
  provider: 'SYNTH_COMMAND_POLICY_PROVIDER',
  url: 'SYNTH_COMMAND_POLICY_URL',
  tokenSecret: 'SYNTH_COMMAND_POLICY_TOKEN',
  failMode: 'SYNTH_COMMAND_POLICY_FAIL_MODE',
  timeoutMs: 'SYNTH_COMMAND_POLICY_TIMEOUT_MS',
  opaPath: 'SYNTH_COMMAND_POLICY_OPA_PATH',
} as const;

/**
 * Применить env-оверрайды чекера команд к секции `security.commandPolicy`.
 *
 * **Fail-closed** (в отличие от большинства env-оверрайдов): невалидное
 * значение — `Error` на загрузке конфигурации, а не warn+игнор. Опечатка в
 * настройке политики не должна молча оставлять инстанс без неё (или с
 * противоположным `failMode`). Семантику значений (`enabled` без `url`)
 * проверяет схема — она тоже бросает ошибку старта.
 */
function applyCommandPolicyEnvOverrides<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv,
): void {
  const patch: Record<string, unknown> = {};

  const rawEnabled = env[COMMAND_POLICY_ENV.enabled];
  if (rawEnabled !== undefined && rawEnabled.trim() !== '') {
    const parsed = parseEnvValue(rawEnabled.trim(), 'boolean');
    if (!parsed.ok) {
      throw new Error(
        `[config] невалидное значение ${COMMAND_POLICY_ENV.enabled}="${rawEnabled}" — ожидается true/false`,
      );
    }
    patch.enabled = parsed.value;
  }

  const rawProvider = env[COMMAND_POLICY_ENV.provider]?.trim().toLowerCase();
  if (rawProvider !== undefined && rawProvider !== '') {
    if (rawProvider !== 'http' && rawProvider !== 'opa') {
      throw new Error(
        `[config] невалидное значение ${COMMAND_POLICY_ENV.provider}="${rawProvider}" — допустимо: http, opa`,
      );
    }
    patch.provider = rawProvider;
  }

  const rawFailMode = env[COMMAND_POLICY_ENV.failMode]?.trim().toLowerCase();
  if (rawFailMode !== undefined && rawFailMode !== '') {
    if (rawFailMode !== 'closed' && rawFailMode !== 'open') {
      throw new Error(
        `[config] невалидное значение ${COMMAND_POLICY_ENV.failMode}="${rawFailMode}" — допустимо: closed, open`,
      );
    }
    patch.failMode = rawFailMode;
  }

  const rawTimeout = env[COMMAND_POLICY_ENV.timeoutMs]?.trim();
  if (rawTimeout !== undefined && rawTimeout !== '') {
    const parsed = parseEnvValue(rawTimeout, 'number');
    if (!parsed.ok || typeof parsed.value !== 'number' || !Number.isInteger(parsed.value) || parsed.value < 1) {
      throw new Error(
        `[config] невалидное значение ${COMMAND_POLICY_ENV.timeoutMs}="${rawTimeout}" — ожидается целое ≥ 1`,
      );
    }
    patch.timeoutMs = parsed.value;
  }

  for (const key of ['url', 'tokenSecret', 'opaPath'] as const) {
    const raw = env[COMMAND_POLICY_ENV[key]];
    if (raw === undefined || raw.trim() === '') continue;
    patch[key] = raw.trim();
  }

  if (Object.keys(patch).length === 0) return;

  const current = config.security;
  const security =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  const currentPolicy = security.commandPolicy;
  const policy =
    currentPolicy !== null && typeof currentPolicy === 'object' && !Array.isArray(currentPolicy)
      ? { ...(currentPolicy as Record<string, unknown>) }
      : {};
  security.commandPolicy = { ...policy, ...patch };
  (config as Record<string, unknown>).security = security;
}

/**
 * ADR-052/O1: env-имя JSON-списка installer service-key'ев
 * (`security.bootstrapServiceKeys`). Значение — JSON-массив объектов
 * `{ label, secret, scopes, roles?, description? }`. Приоритет — как у
 * скалярных env-оверрайдов: env > config.yaml (ADR-023), но выше CLI-overrides.
 * Нужен, чтобы секрет installer-ключа не попадал в файл конфигурации
 * (передаётся из env/Secret).
 */
export const BOOTSTRAP_SERVICE_KEYS_ENV = 'SYNTH_BOOTSTRAP_SERVICE_KEYS';

/**
 * PROP-145 (фаза 4b): env-имена авто-захвата обфускации (`security.obfuscation`).
 *
 * Имена фиксированы буквально (`…_AUTOCAPTURE`, без `_AUTO_CAPTURE`) — так их
 * задаёт владелец решения и так они описаны в `docs/CONFIGURATION.md`;
 * механические варианты (`…_AUTO_CAPTURE*`) принимаются как алиасы, чтобы
 * выведенное по общему правилу ADR-023 имя тоже работало.
 *
 * Парсинг — **fail-soft** (warn + игнор): невалидное значение оставляет
 * безопасный дефолт (`autoCapture: 'off'`/лимиты по умолчанию) и не роняет
 * старт инстанса. Секретов эти переменные не несут (только режим и числа).
 */
export const OBFUSCATION_AUTO_CAPTURE_ENV = {
  autoCapture: 'SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE',
  autoCaptureTtlDays: 'SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE_TTL_DAYS',
  autoCaptureLimitPerScope: 'SYNTH_SECURITY_OBFUSCATION_AUTOCAPTURE_LIMIT',
} as const;

/** Алиасы (механическая форма имён по правилу `SYNTH_<SECTION>_<KEY>`). */
const OBFUSCATION_AUTO_CAPTURE_ENV_ALIASES: Record<
  keyof typeof OBFUSCATION_AUTO_CAPTURE_ENV,
  string
> = {
  autoCapture: 'SYNTH_SECURITY_OBFUSCATION_AUTO_CAPTURE',
  autoCaptureTtlDays: 'SYNTH_SECURITY_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS',
  autoCaptureLimitPerScope: 'SYNTH_SECURITY_OBFUSCATION_AUTO_CAPTURE_LIMIT',
};

/** Первое заданное (непустое) значение среди основного имени и алиаса. */
function _rawObfuscationEnv(
  env: NodeJS.ProcessEnv,
  key: keyof typeof OBFUSCATION_AUTO_CAPTURE_ENV,
): { name: string; raw: string } | null {
  for (const name of [OBFUSCATION_AUTO_CAPTURE_ENV[key], OBFUSCATION_AUTO_CAPTURE_ENV_ALIASES[key]]) {
    const raw = env[name];
    if (raw !== undefined && raw.trim() !== '') return { name, raw: raw.trim() };
  }
  return null;
}

/**
 * Применить env-оверрайды авто-захвата обфускации к секции
 * `security.obfuscation` (PROP-145 фаза 4b).
 *
 * Приоритет — общий (ADR-023): env > config.yaml > дефолт схемы; runtime и CLI
 * здесь не участвуют (секция security-конфига, применяется при старте).
 */
function applyObfuscationEnvOverrides<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv,
): void {
  const patch: Record<string, unknown> = {};

  const mode = _rawObfuscationEnv(env, 'autoCapture');
  if (mode) {
    const value = mode.raw.toLowerCase();
    if ((OBFUSCATION_AUTO_CAPTURE_MODES as readonly string[]).includes(value)) {
      patch.autoCapture = value;
    } else {
      console.warn(
        `[config] невалидное значение ${mode.name}="${mode.raw}" ` +
          `(ожидается ${OBFUSCATION_AUTO_CAPTURE_MODES.join('|')}) — игнорируется`,
      );
    }
  }

  for (const key of ['autoCaptureTtlDays', 'autoCaptureLimitPerScope'] as const) {
    const entry = _rawObfuscationEnv(env, key);
    if (!entry) continue;
    const parsed = parseEnvValue(entry.raw, 'number');
    // `0` допустим осознанно: TTL `0` — «не чистить», лимит `0` — «не создавать».
    if (!parsed.ok || typeof parsed.value !== 'number' || !Number.isInteger(parsed.value) || parsed.value < 0) {
      console.warn(
        `[config] невалидное значение ${entry.name}="${entry.raw}" (ожидается целое ≥ 0) — игнорируется`,
      );
      continue;
    }
    patch[key] = parsed.value;
  }

  if (Object.keys(patch).length === 0) return;

  const current = config.security;
  const security =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  const currentObfuscation = security.obfuscation;
  const obfuscation =
    currentObfuscation !== null &&
    typeof currentObfuscation === 'object' &&
    !Array.isArray(currentObfuscation)
      ? { ...(currentObfuscation as Record<string, unknown>) }
      : {};
  security.obfuscation = { ...obfuscation, ...patch };
  (config as Record<string, unknown>).security = security;
}

/**
 * ADR-105 (Ф3): env-имя JSON-каталога OAuth-провайдеров (`oauth.providers`).
 *
 * Значение — JSON-объект «имя провайдера → описание»
 * (`{ authorizeUrl, tokenUrl, revokeUrl?, deviceAuthorizationUrl?, clientId, scopes[] }`).
 * Приоритет — как у скалярных env-оверрайдов: env > config.yaml (ADR-023),
 * но ниже CLI-overrides. Провайдер из env **заменяет** одноимённого из
 * config.yaml (описание целиком), остальные записи config.yaml сохраняются.
 *
 * Секрета здесь нет: `client_secret` — только env `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET`
 * или файл `{dataDir}/secrets/oauth/<provider>.client_secret` (инвариант 13).
 */
export const OAUTH_PROVIDERS_ENV = 'SYNTH_OAUTH_PROVIDERS';

/**
 * ADR-090: env-имя списка доверенных npm-реестров плагинов
 * (`plugins.trustedRegistries`). Значение — JSON-массив строк или csv
 * (разделитель — запятая); URL нормализуются, невалидные — warn + пропуск
 * (fail-soft, как у остальных объектных env-оверрайдов).
 */
export const PLUGINS_TRUSTED_REGISTRIES_ENV = 'SYNTH_PLUGINS_TRUSTED_REGISTRIES';

/**
 * Разобрать значение `SYNTH_PLUGINS_TRUSTED_REGISTRIES` (json-массив или csv).
 *
 * `undefined` — значение не задано или не распознано (игнорируется).
 * Невалидные URL пропускаются с warn; пустой результат → `undefined`.
 */
export function parsePluginsTrustedRegistriesEnv(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let tokens: string[];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (!Array.isArray(parsed)) return undefined;
    tokens = parsed.filter((item): item is string => typeof item === 'string');
  } else {
    tokens = trimmed.split(',');
  }
  const result: string[] = [];
  for (const token of tokens) {
    const value = token.trim();
    if (!value) continue;
    if (!isValidPluginRegistryUrl(value)) {
      console.warn(
        `[config] невалидный URL реестра "${value}" в ${PLUGINS_TRUSTED_REGISTRIES_ENV} — пропущен`,
      );
      continue;
    }
    const normalized = normalizePluginRegistry(value);
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result.length > 0 ? result : undefined;
}

function applyPluginsTrustedRegistriesEnvOverride<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv,
): void {
  const raw = env[PLUGINS_TRUSTED_REGISTRIES_ENV];
  if (raw === undefined || raw.trim() === '') return;

  const parsed = parsePluginsTrustedRegistriesEnv(raw);
  if (!parsed) {
    console.warn(
      `[config] невалидное значение ${PLUGINS_TRUSTED_REGISTRIES_ENV}="${raw}" — игнорируется`,
    );
    return;
  }
  const current = config.plugins;
  const plugins =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  plugins.trustedRegistries = parsed;
  (config as Record<string, unknown>).plugins = plugins;
}

/**
 * Применяет объектные env-оверрайды, у которых нет плоского строкового
 * представления (`auth.apiKeyRoles`, `attachments.modalities`, `oauth.providers`,
 * `security.bootstrapServiceKeys`). Нескалярные значения парсятся здесь;
 * `security.bootstrapServiceKeys` — JSON, валидируется схемой, при ошибке
 * парсинга/валидации warn в console и игнор (fail-soft: кривой installer-ключ не
 * должен ронять старт инстанса — ensure-логика приложения просто ничего не
 * бутстрапит, оператор видит warn). Исключение — `auth.apiKeyRoles`: там
 * неизвестная роль бросает `Error` (fail-closed, права доступа).
 *
 * Мутирует переданный объект (в `loadConfig` — свежий результат `deepMerge`) и
 * возвращает его; секция `security` клонируется, чтобы не мутировать `defaultConfig`.
 */
export function applyObjectEnvOverrides<T extends Record<string, unknown>>(
  config: T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  applyApiKeyRolesEnvOverride(config, env);
  applyAttachmentsModalitiesEnvOverride(config, env);
  applyPluginsTrustedRegistriesEnvOverride(config, env);
  applyOAuthProvidersEnvOverride(config, env);
  applyCommandPolicyEnvOverrides(config, env);
  // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
  applyObfuscationEnvOverrides(config, env);

  const raw = env[BOOTSTRAP_SERVICE_KEYS_ENV];
  if (raw === undefined || raw === '') return config;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`[config] невалидный JSON ${BOOTSTRAP_SERVICE_KEYS_ENV} — игнорируется`);
    return config;
  }

  const validated = bootstrapServiceKeysSchema.safeParse(parsed);
  if (!validated.success) {
    console.warn(`[config] ${BOOTSTRAP_SERVICE_KEYS_ENV} не прошёл валидацию — игнорируется`);
    return config;
  }

  const current = config.security;
  const security =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  security.bootstrapServiceKeys = validated.data;
  (config as Record<string, unknown>).security = security;
  return config;
}
