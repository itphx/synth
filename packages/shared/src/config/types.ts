import { z } from 'zod';
import { permissionConfigSchema } from '../types/permission.js';
import { contextDefaultsSchema, createToolsDisabledSchema, globalRoleSchema, serviceScopeSchema, stickyNotesLimitsSchema } from '../schemas/index.js';
import {
  TOOLS_POLICIES,
  TOOLS_MODES,
  MCP_NETWORK_POLICY_MODES,
  COMMAND_CONFLICT_MODES,
  DEFAULT_MCP_PRIVATE_CIDRS,
  DEFAULT_MCP_NETWORK_POLICY,
  DEFAULT_EGRESS_TOOLS_POLICY,
  DEFAULT_EGRESS_WEBHOOKS_POLICY,
  DEFAULT_EGRESS_LOG,
  EGRESS_POLICY_MODES,
  WEBHOOKS_EGRESS_POLICY_MODES,
  DEFAULT_LLM_GATEWAY_RATE_LIMIT,
  DEFAULT_LLM_FILTER_TIMEOUT_MS,
  MIN_UPLOAD_BYTES,
  MAX_UPLOAD_BYTES_LIMIT,
  MIN_READ_BYTES,
  MAX_READ_BYTES_LIMIT,
  MIN_PREVIEW_BYTES,
  MAX_PREVIEW_BYTES_LIMIT,
  ToolCapability,
} from '../types/index.js';
import { catalogTrustLevelSchema } from '../types/trust.js';
// PROP-145: ссылка коннектора на секрет vault — скоупы и тексты ошибок берутся
// из модели секретов (единый источник, а не дубли в схеме конфигурации).
import {
  findMcpEnvSecretViolations,
  mcpSecretIdRequiredMessage,
  mcpSecretScopeMismatchMessage,
  mcpSecretScopeRequiredMessage,
} from '../types/mcp.js';
import { VAULT_SECRET_SCOPES } from '../types/vault-secrets.js';
import { PLUGIN_HYBRID_MODES } from '../types/plugin-hybrid.js';
import {
  DEFAULT_PLUGIN_REGISTRY,
  DEFAULT_PLUGIN_TRUSTED_REGISTRIES,
  isValidPluginRegistryUrl,
  normalizePluginRegistry,
} from '../types/plugin-registry.js';
import { GlobalRole } from '../types/user.js';
// ADR-135: канонические перечисления секции `execution` — browser-safe
// (`types/execution.ts`), здесь импортируются для схемы конфигурации.
import {
  DEFAULT_EXECUTION_BROWSER_MCP_SERVER,
  DEFAULT_EXECUTION_BROWSER_PROFILE,
  DEFAULT_EXECUTION_PROVISIONER_TIMEOUT_MS,
  DEFAULT_EXECUTION_TIMEOUT_MS,
  EXECUTION_FAIL_MODES,
  EXECUTION_FALLBACKS,
  EXECUTION_MODES,
  EXECUTION_POOLINGS,
  EXECUTION_POOL_PROVIDERS,
  EXECUTION_PROFILE_NETWORKS,
  EXECUTION_PROFILE_CLASSES,
  MAX_EXECUTION_BROWSER_TIMEOUT_MS,
  executionAffinitySchema,
  executionAnnotationValueSchema,
  executionLabelValueSchema,
  executionPodKeySchema,
  executionResourceListSchema,
  executionTolerationSchema,
} from '../types/execution.js';
// PROP-124: режимы инстанса для SSH-ключей (`ssh.mode`) — канонический список
// в типах (browser-safe), чтобы UI и ядро читали один источник.
import { SSH_MODES } from '../types/git.js';

const toolCapabilityValues = Object.values(ToolCapability) as [ToolCapability, ...ToolCapability[]];

// --- SynthConfig: единый конфиг для всех компонентов ---

export const serverConfigSchema = z.object({
  host: z.string().default('0.0.0.0'),
  port: z.number().int().min(1).max(65535).default(5000),
  corsOrigin: z.string().default('http://localhost:5002'),
  allowedOrigins: z.array(z.string()).default([]),
});

/** A1 «Старт без БД»: дефолтный бюджет ожидания БД на старте (60 с). */
export const DEFAULT_POSTGRES_STARTUP_WAIT_MS = 60_000;

/** A1 «Старт без БД»: верхняя граница бюджета ожидания (1 ч) — та же, что в схеме. */
export const MAX_POSTGRES_STARTUP_WAIT_MS = 3_600_000;

/**
 * A2 «Живой обрыв связи с БД»: сколько ждать восстановления связи прежде чем
 * перезапустить процесс (2 мин, решение владельца 2026-11-29).
 *
 * Пока порог не истёк, UI показывает плашку и блокирует работу; после — процесс
 * завершается с кодом 69 (`STORAGE_UNAVAILABLE_EXIT_CODE`) и его поднимает
 * супервизор.
 */
export const DEFAULT_STORAGE_LOST_CONNECTION_RESTART_AFTER_MS = 120_000;

/** A2: верхняя граница порога рестарта (24 ч) — та же, что в схеме. */
export const MAX_STORAGE_LOST_CONNECTION_RESTART_AFTER_MS = 86_400_000;

/**
 * ADR-097: параметры подключения к PostgreSQL (секция `storage.postgres`).
 *
 * Пароль здесь **не хранится** (инвариант 13) — его читает резолвер
 * `resolvePostgresPassword` (env `SYNTH_POSTGRES_PASSWORD` → файл
 * `{dataDir}/secrets/postgres-password`); решение об ошибке отсутствия пароля
 * принимает драйвер (`@itphx/synth-storage-postgres`). `dsn` задан —
 * приоритетнее отдельных `host`/`port`/`database`/`user`.
 */
export const postgresStorageConfigSchema = z.object({
  /** Полная строка подключения; задана — приоритетнее host/port/database/user. */
  dsn: z.string().optional(),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().optional(),
  user: z.string().optional(),
  /** Схема БД (namespace таблиц). */
  schema: z.string().optional(),
  /**
   * ADR-099/ADR-097: TLS-режим соединения с БД.
   * `disable` — без TLS; `require` — шифрование без проверки сертификата;
   * `verify-full` — проверка сертификата сервера по CA из `security.tls`.
   * `verify-ca` принимается как **алиас** `verify-full` (нормализуется с
   * предупреждением). **Не задано — прежнее поведение (`ssl: false`, без TLS)**,
   * чтобы не сломать dev/существующие установки (dev-сервер без TLS).
   * Читать/мапить — `resolvePostgresConfig` + `buildPostgresSslOptions`
   * (`resolve.ts`/`tls.ts`, core — `storage/storage-context.ts`).
   * TLS-параметры (`sslmode`/`sslrootcert`/…) **запрещены в `dsn`** — `pg`
   * накладывает DSN поверх конфига и молча перекрывает `ssl`.
   */
  sslmode: z.enum(['disable', 'require', 'verify-full', 'verify-ca']).optional(),
  /**
   * Legacy-флаг TLS (`true`/`false`); используется, только если `sslmode` не
   * задан (обратная совместимость). Новые установки — через `sslmode`.
   */
  ssl: z.boolean().optional(),
  /** Максимальный размер пула соединений. */
  poolMax: z.number().int().min(1).optional(),
  /**
   * Бюджет ожидания БД на старте, мс (A1 «Старт без БД», решение владельца
   * 2026-11-29). Пока бюджет не исчерпан, сборка слоя хранения повторяет
   * попытки подключения с backoff 500 → 1000 → 2000 → 4000 → 8000 мс
   * (потолок 8 с); исчерпан — сервис завершается с кодом 69
   * (`STORAGE_UNAVAILABLE_EXIT_CODE`), процесс поднимает супервизор.
   *
   * `0` — не ждать (одна попытка). Не задано — дефолт 60 000 мс
   * (`DEFAULT_POSTGRES_STARTUP_WAIT_MS`, его подставляет `resolvePostgresConfig`).
   * Читать через `resolvePostgresConfig` (env `SYNTH_STORAGE_STARTUP_WAIT_MS` —
   * короткое имя по решению владельца — либо каноническое
   * `SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS` из реестра `ENV_OVERRIDES`
   * для ключа `postgres.startupWaitMs`).
   *
   * Необязательное поле (как `poolMax`/`maxUploadBytes`): дефолт живёт в резолвере,
   * чтобы частичные конфиги/фикстуры без него оставались валидными.
   */
  startupWaitMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_POSTGRES_STARTUP_WAIT_MS)
    .optional(),
});

export const storageConfigSchema = z.object({
  dataDir: z.string().default('/var/synth/data'),
  /**
   * ADR-096: физический backend хранения. `file` — JSON-файлы с атомарной
   * записью tmp→rename (ADR-005, дефолт); `memory` — in-memory (энергонезависимо
   * НЕ сохраняется, для герметичных тестов); `postgres` — БД (драйвер —
   * in-tree опциональный пакет `@itphx/synth-storage-postgres`). Читать через
   * `resolveStorageBackend` (env `SYNTH_STORAGE_BACKEND` > это поле > `file`,
   * fail-closed на неизвестном явно заданном значении).
   *
   * Необязательно: частичные override-объекты (`{ dataDir, workspacesRoot, … }`)
   * остаются валидными, а дефолт `file` задают `defaults.ts`/`resolveStorageBackend`.
   */
  backend: z.enum(['file', 'memory', 'postgres']).optional(),
  /** ADR-097: параметры PostgreSQL-backend (используются при `backend: postgres`). */
  postgres: postgresStorageConfigSchema.prefault({}),
  /**
   * **Устарел** (A1 «Старт без БД», решение владельца 2026-11-29). Неявный
   * `fallback-file` из штатного пути убран: при недоступности БД сервис ждёт её
   * (`postgres.startupWaitMs`) и **падает** с кодом 69. Значение этого ключа
   * штатным поведением не управляет — при явно заданном значении пишется
   * однократное предупреждение и оно игнорируется. Read-only файловый режим
   * остался только в явном режиме восстановления (`synth serve --recovery` /
   * `SYNTH_STORAGE_RECOVERY=1`), где используется `fallbackDir`.
   *
   * Оставлено в схеме для обратной совместимости config.yaml; читать через
   * `resolveDeprecatedDegradedMode` (`resolveDegradedMode` — legacy-обёртка).
   * Ключ **необязателен** и без дефолта: так `resolveDeprecatedDegradedMode`
   * отличает «задано явно» от «ключа нет» (предупреждение — только в первом случае).
   */
  degradedMode: z.enum(['fallback-file', 'halt']).optional(),
  /**
   * ADR-098 (волна 5): каталог файлового фоллбека при деградации.
   * `''` — не задано (эффективно `{dataDir}/fallback`), читать через
   * `resolveStorageFallbackDir` (приоритет env `SYNTH_STORAGE_FALLBACK_DIR` >
   * это поле > `{dataDir}/fallback`).
   */
  fallbackDir: z.string().default(''),
  workspacesRoot: z.string().default(''),
  /** Рабочий каталог по умолчанию для сессий без проекта. Резолвится от dataDir: {dataDir}/workspaces/default. */
  defaultWorkspace: z.string().default(''),
  /**
   * ADR-075: политика для абсолютного `project.workspace` вне `workspacesRoot`
   * (`confirm` — подтверждение, `deny` — запрет). `''` — не задано (эффективно
   * `confirm`), читать через `resolveWorkspaceOutsideRootPolicy`.
   */
  workspaceOutsideRoot: z.enum(['confirm', 'deny']).or(z.literal('')).default(''),
  /**
   * Максимальный размер загружаемого файла (`POST /api/v2/fs/upload`), в байтах.
   * Валидируется (положительное целое в границах `MIN_UPLOAD_BYTES`…
   * `MAX_UPLOAD_BYTES_LIMIT`), читать через `resolveMaxUploadBytes` (env
   * `SYNTH_MAX_UPLOAD_BYTES` > это поле > `DEFAULT_MAX_UPLOAD_BYTES`).
   * Не задано — резолвер подставляет `DEFAULT_MAX_UPLOAD_BYTES` (100 МиБ).
   */
  maxUploadBytes: z.number().int().min(MIN_UPLOAD_BYTES).max(MAX_UPLOAD_BYTES_LIMIT).optional(),
  /**
   * Максимальный размер файла, отдаваемого `GET /api/v2/fs/read`, в байтах.
   * Валидируется (положительное целое в границах `MIN_READ_BYTES`…
   * `MAX_READ_BYTES_LIMIT`), читать через `resolveMaxReadBytes` (env
   * `SYNTH_MAX_READ_BYTES` > это поле > `DEFAULT_MAX_READ_BYTES`).
   * Не задано — резолвер подставляет `DEFAULT_MAX_READ_BYTES` (5 МиБ).
   */
  maxReadBytes: z.number().int().min(MIN_READ_BYTES).max(MAX_READ_BYTES_LIMIT).optional(),
  /**
   * Максимальный размер файла, отдаваемого `GET /api/v2/fs/raw` (предпросмотр
   * медиа), в байтах. Валидируется (положительное целое в границах
   * `MIN_PREVIEW_BYTES`…`MAX_PREVIEW_BYTES_LIMIT`), читать через
   * `resolveMaxPreviewBytes` (env `SYNTH_MAX_PREVIEW_BYTES` > это поле >
   * `DEFAULT_MAX_PREVIEW_BYTES`). Не задано — резолвер подставляет
   * `DEFAULT_MAX_PREVIEW_BYTES` (100 МиБ).
   */
  maxPreviewBytes: z.number().int().min(MIN_PREVIEW_BYTES).max(MAX_PREVIEW_BYTES_LIMIT).optional(),
  /**
   * A2 «Живой обрыв связи с БД»: сколько ждать восстановления связи с БД у
   * **работающего** инстанса, прежде чем перезапустить процесс (решение
   * владельца 2026-11-29 «баннер + рестарт через N секунд»).
   *
   * Пока порог не истёк, инстанс жив: запросы к хранилищу отвечают
   * `503 STORAGE_UNAVAILABLE`, UI показывает причину и блокирует работу, фоновая
   * проба (`storage/storage-runtime-state.ts`, тик 15 с) пытается вернуть связь.
   * Истёк — процесс завершается c кодом 69 (`STORAGE_UNAVAILABLE_EXIT_CODE`,
   * супервизор поднимает заново: systemd `Restart=on-failure`, Docker
   * `restart: unless-stopped`, `scripts/dev.sh`).
   *
   * `0` — не перезапускать никогда (только плашка в UI и лог). Не задано —
   * дефолт 120 000 мс (`DEFAULT_STORAGE_LOST_CONNECTION_RESTART_AFTER_MS`),
   * его подставляет `resolveStorageLostConnectionRestartAfterMs` (env
   * `SYNTH_STORAGE_LOST_CONNECTION_RESTART_MS`).
   *
   * Необязательное поле (как `startupWaitMs`): дефолт живёт в резолвере, чтобы
   * частичные конфиги/фикстуры без него оставались валидными.
   */
  lostConnectionRestartAfterMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_STORAGE_LOST_CONNECTION_RESTART_AFTER_MS)
    .optional(),
});

// --- Исполнение (ADR-077) ---

/**
 * ADR-077/ADR-135: канонические перечисления и константы секции `execution`
 * живут в **browser-safe** модуле `types/execution.ts` — их читает и ядро, и
 * UI (админка «Исполнение»). Здесь — реэкспорт (обратная совместимость
 * импортов `@itphx/synth-shared/config`).
 *
 * Топология исполнения — переключатель запуска (`execution.mode`):
 * `inline` (дефолт) — исполнение в процессе control plane; `remote` —
 * отдельные исполнители (ADR-077). Секция — **параметр запуска**, а не
 * runtime-настройка: смена режима — только рестартом процесса (инвариант 24).
 * Значение `mode` — **fail-closed**: неизвестное явное значение (опечатка
 * `inlne`) валит старт, а не молча выбирает дефолт (как `storage.backend`).
 */
export {
  EXECUTION_MODES,
  EXECUTION_FAIL_MODES,
  EXECUTION_POOLINGS,
  EXECUTION_FALLBACKS,
  EXECUTION_POOL_PROVIDERS,
  EXECUTION_PROFILE_NETWORKS,
  EXECUTION_PROFILE_CLASSES,
  DEFAULT_EXECUTION_PROVISIONER_TIMEOUT_MS,
  DEFAULT_EXECUTION_TIMEOUT_MS,
  DEFAULT_EXECUTION_BROWSER_PROFILE,
  DEFAULT_EXECUTION_BROWSER_MCP_SERVER,
  DEFAULT_EXECUTION_BROWSER_TIMEOUT_MS,
  MAX_EXECUTION_BROWSER_TIMEOUT_MS,
} from '../types/execution.js';
export type {
  ExecutionMode,
  ExecutionFailMode,
  ExecutionPooling,
  ExecutionFallback,
  ExecutionPoolProviderKind,
  ExecutionProfileNetwork,
  ExecutionProfileResourceList,
  ExecutionProfileResources,
  ExecutionProfileClass,
  ExecutionProfileOrigin,
  ExecutionProfileToleration,
  ExecutionTolerationEffect,
  ExecutionTolerationOperator,
  ExecutionMcpServer,
} from '../types/execution.js';

/**
 * Параметры удалённого исполнителя (`execution.remote`).
 *
 * - `url` — **список** адресов исполнителей (K8s Service `synth-executor`,
 *   `http://…`); пусто при `mode: remote` → fail-closed на старте;
 * - `timeoutMs` — таймаут exec-вызова;
 * - `concurrency` — лимит одновременных exec-вызовов на backend; не задан —
 *   число CPU процесса;
 * - `failMode` — поведение при недоступном исполнителе;
 * - `tokenSecret` — **путь/ссылка** на токен исполнителя, НЕ значение
 *   (инвариант 13): сам токен — `synth_exec_…` и живёт в Secret/файле.
 */
export const executionRemoteConfigSchema = z.object({
  url: z.array(z.string()).default([]),
  timeoutMs: z.number().int().min(1).default(DEFAULT_EXECUTION_TIMEOUT_MS),
  /** Лимит одновременных exec-вызовов; не задан — число CPU процесса. */
  concurrency: z.number().int().min(1).optional(),
  failMode: z.enum(EXECUTION_FAIL_MODES).default('fail'),
  /** Путь/ссылка на токен исполнителя (НЕ значение — инвариант 13). */
  tokenSecret: z.string().default(''),
  /**
   * PROP-135 Ф4a: режим пула исполнителей. `instance` — общий порт на
   * процесс (прежнее поведение); `project`/`session` — порт на профиль.
   */
  pooling: z.enum(EXECUTION_POOLINGS).default('instance'),
  /** Имя профиля по умолчанию (каталог профилей задаёт ADMIN). */
  defaultProfile: z.string().default('default'),
  /**
   * Имя профиля для пула класса `browser` (браузер — проектный пул со своим
   * образом). Используется, когда цель вызова класс `browser` и профиль не
   * задан явно; `defaultProfile` для браузера **не** применяется.
   */
  browserProfile: z.string().default(DEFAULT_EXECUTION_BROWSER_PROFILE),
  /**
   * PROP-135 (браузерный контур): явный каталог **браузерных** профилей.
   *
   * Имена из этого списка доступны только браузерному пулу (`class: 'browser'`)
   * и **исключаются** из exec-каталога (`router.profiles()`); metadata-записи в
   * `execution.remote.profiles` для них остаются (описание/сеть/mcpServers для
   * details). Пусто — каталог равен `[browserProfile]` (обратная совместимость).
   * Env — `SYNTH_EXECUTION_BROWSER_PROFILES` (csv).
   */
  browserProfiles: z.array(z.string()).default([]),
  /**
   * Имя MCP-сервера браузера в поде исполнителя (встроенные `browser_*`-тулы
   * адресуют вызов этому серверу).
   */
  browserMcpServer: z.string().default(DEFAULT_EXECUTION_BROWSER_MCP_SERVER),
  /**
   * Таймаут одного вызова браузерного MCP-инструмента, мс.
   *
   * У тулов `browser_*` переопределяется параметром `timeout`; потолок —
   * 600 000 мс (`MAX_EXECUTION_BROWSER_TIMEOUT_MS`). Не задан — дефолт
   * 120 000 мс (`DEFAULT_EXECUTION_BROWSER_TIMEOUT_MS`).
   */
  browserTimeoutMs: z
    .number()
    .int()
    .min(1)
    .max(MAX_EXECUTION_BROWSER_TIMEOUT_MS)
    .optional(),
  /**
   * Каталог профилей исполнения (PROP-135 Ф4a): имя → параметры профиля.
   * Профиль **поверх** общих параметров: пустой `url` наследует
   * `execution.remote.url`, незаданные `timeoutMs`/`concurrency`/`failMode` —
   * общие значения секции.
   */
  profiles: z
    .record(
      z.string(),
      z.object({
        url: z.array(z.string()).default([]),
        timeoutMs: z.number().int().min(1).optional(),
        concurrency: z.number().int().min(1).optional(),
        failMode: z.enum(EXECUTION_FAIL_MODES).optional(),
        /**
         * Метаданные профиля (для admin-API/UI): аддитивные поля, на
         * маршрутизацию и создание портов **не** влияют.
         */
        description: z.string().max(500).optional(),
        image: z.string().optional(),
        network: z.enum(EXECUTION_PROFILE_NETWORKS).optional(),
        resources: z
          .object({
            requests: executionResourceListSchema.optional(),
            limits: executionResourceListSchema.optional(),
          })
          .optional(),
        /**
         * Произвольные аннотации пода (`metadata.annotations`); служебные
         * `synth.io/*` приоритетнее.
         */
        annotations: z
          .record(executionPodKeySchema, executionAnnotationValueSchema)
          .optional(),
        /** Пользовательские метки пода (`metadata.labels`). */
        labels: z.record(executionPodKeySchema, executionLabelValueSchema).optional(),
        /** `spec.nodeSelector` пода — отбор нод по меткам. */
        nodeSelector: z.record(executionPodKeySchema, executionLabelValueSchema).optional(),
        /** `spec.tolerations` пода — правила размещения на «tainted» нодах. */
        tolerations: z.array(executionTolerationSchema).optional(),
        /** `spec.affinity` пода — passthrough (JSON, ≤8 КиБ). */
        affinity: executionAffinitySchema.optional(),
        runtimeClass: z.string().optional(),
        /**
         * Класс профиля (ADR-135, аддендум §11): `exec` (дефолт) | `browser` |
         * `both`. Профиль из legacy-списка `browserProfiles` получает
         * эффективный класс `browser`, если класс не задан явно.
         */
        class: z.enum(EXECUTION_PROFILE_CLASSES).optional(),
        /** **Только имена** MCP-серверов профиля (без команд/env). */
        mcpServers: z.array(z.string()).optional(),
      }),
    )
    .default({}),
  /**
   * Поведение роутера при непригодном профиле: `instance` — откат на
   * instance-порт; `fail` — fail-closed (старт прерывается).
   */
  fallback: z.enum(EXECUTION_FALLBACKS).default('instance'),
  /**
   * Провайдер пулов исполнения (PROP-135 Ф4b-1): `static` — пулы из
   * конфигурации (адреса профиля, порт на старте); `http` — пулы запрашиваются
   * у provisioner'а (`execution.remote.provisioner.url`).
   */
  provider: z.enum(EXECUTION_POOL_PROVIDERS).default('static'),
  /**
   * Параметры provisioner'а пулов (PROP-135 Ф4b-1).
   *
   * - `url` — адрес provisioner'а; пусто при `provider: http` → **fail-closed**
   *   на старте (провайдер задан, но куда обращаться — не указано);
   * - `tokenSecret` — **путь/ссылка** на токен provisioner'а, НЕ значение
   *   (инвариант 13);
   * - `timeoutMs` — таймаут обращения к provisioner'у.
   */
  provisioner: z
    .object({
      url: z.string().default(''),
      tokenSecret: z.string().default(''),
      timeoutMs: z.number().int().min(1).default(DEFAULT_EXECUTION_PROVISIONER_TIMEOUT_MS),
    })
    .prefault({}),
});

/** ADR-077: секция `execution` — топология исполнения (параметр запуска). */
export const executionConfigSchema = z.object({
  mode: z.enum(EXECUTION_MODES).default('inline'),
  remote: executionRemoteConfigSchema.prefault({}),
});

/**
 * Дефолт времени жизни cookie-сессии (`auth.sessionMaxAgeMinutes`), минут: 24 ч.
 *
 * Значение схемы используется и как дефолт резолвера (`resolveSessionMaxAge`):
 * совпадение с ним трактуется как «не задано» (`source:'default'` в API).
 */
export const DEFAULT_SESSION_MAX_AGE_MINUTES = 1440;

/**
 * Границы `auth.sessionMaxAgeMinutes`: 1 минута … 365 суток.
 *
 * Верхняя граница защищает от опечатки (`999999999`) и от бессрочной сессии:
 * cookie-сессия — не «вечный токен», продление — повторным входом.
 */
export const SESSION_MAX_AGE_MINUTES_RANGE = { min: 1, max: 525600 } as const;

/**
 * Дефолт ограничителя частоты `POST /auth/login` в core (standalone/гибрид):
 * 10 попыток в минуту на клиента.
 *
 * Почему 10, а не 5 (как у backend `POST /auth/spa-login`): standalone-инстанс
 * обслуживает одного человека, и в UI/CLI бывают серии попыток (опечатка в
 * пароле, переключение раскладки, повтор после авто-разрыва гибрида) — 5/мин
 * раздражало бы разработчика и ломало бы паритет с backend-поведением на вид.
 * При этом 10/мин всё равно превращает перебор из «неограниченно» в ~14 тыс.
 * попыток в сутки на адрес, то есть медленный перебор обнаруживается и
 * останавливается (второй слой — Brute Force Detection самого IdP).
 */
export const DEFAULT_AUTH_LOGIN_RATE_LIMIT_MAX = 10;

/** Дефолт окна ограничителя частоты `POST /auth/login`, секунды (1 минута). */
export const DEFAULT_AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS = 60;

/** Границы `auth.loginRateLimit.max` (`0` — лимит выключен). */
export const AUTH_LOGIN_RATE_LIMIT_MAX_RANGE = { min: 0, max: 1000 } as const;

/** Границы `auth.loginRateLimit.windowSeconds`. */
export const AUTH_LOGIN_RATE_LIMIT_WINDOW_RANGE = { min: 1, max: 3600 } as const;

export const authConfigSchema = z.object({
  debugMode: z.boolean().default(false),
  apiKey: z.string().optional(),
  /**
   * Роли пользователя единого API-ключа (`auth.apiKey`, вне debug/OIDC).
   * Дефолт — `USER`: права ADMIN не выдаются по факту наличия ключа, только
   * явной настройкой (fail-closed). Env — `SYNTH_API_KEY_ROLES` (csv).
   */
  apiKeyRoles: z.array(globalRoleSchema).default([GlobalRole.USER]),
  testUsers: z
    .array(
      z.object({
        username: z.string(),
        apiKey: z.string(),
        roles: z.array(z.string()),
        displayName: z.string(),
      }),
    )
    .optional(),
  /**
   * Время жизни cookie-сессии, минут.
   *
   * Приоритет эффективного значения — **env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES`
   * > runtime (`settings.json`/PG, `GET/PUT/DELETE /api/v2/settings/auth`) >
   * config.yaml > `DEFAULT_SESSION_MAX_AGE_MINUTES`**. Применяется без рестарта:
   * cookie новых логинов выдаётся с текущим TTL; уже выданные живут по своему
   * сроку (проверка `iat` против текущего TTL — отдельная задача).
   *
   * Legacy-имя managed-профилей `SYNTH_SESSION_MAX_AGE` (минуты) остаётся
   * рабочим алиасом с однократным `warn` в лог; новое имя приоритетнее.
   */
  sessionMaxAgeMinutes: z
    .number()
    .int()
    .min(SESSION_MAX_AGE_MINUTES_RANGE.min)
    .max(SESSION_MAX_AGE_MINUTES_RANGE.max)
    .default(DEFAULT_SESSION_MAX_AGE_MINUTES),
  /**
   * Флаг `Secure` cookie-сессии standalone/core (`synth_session`).
   *
   * Три состояния:
   * - **не задано** (default) — автоопределение по запросу: пришёл по https
   *   (напрямую либо через прокси с `X-Forwarded-Proto: https`) → `Secure`
   *   ставится; по http — нет (иначе локальный `http://127.0.0.1:4300` потерял
   *   бы вход);
   * - `true` — `Secure` ставится всегда (принудительно; http-клиент тогда
   *   cookie не сохранит);
   * - `false` — **осознанный opt-out** (аналог `SYNTH_COOKIE_INSECURE` у
   *   managed): `Secure` не ставится никогда, в лог пишется однократное
   *   предупреждение. Допустимо только для локальной http-разработки.
   *
   * Приоритет: env `SYNTH_COOKIE_SECURE` > этот ключ > автоопределение
   * (резолвер `resolveCookieSecure`).
   */
  cookieSecure: z.boolean().optional(),
  /**
   * Ограничитель частоты `POST /auth/login` (ROPC) в core — standalone и
   * гибридный прокси входа: `{max, windowSeconds}` на адрес клиента.
   *
   * `max: 0` — лимит выключен. Применяется сразу (значение читается на каждый
   * запрос), рестарт не нужен. Ответ при превышении — `429 RATE_LIMITED` +
   * `Retry-After`. У managed backend свой лимитер (`POST /auth/login` — тот же
   * `createRateLimiter(5, 60_000)`, что у `POST /auth/spa-login`).
   */
  loginRateLimit: z
    .object({
      max: z
        .number()
        .int()
        .min(AUTH_LOGIN_RATE_LIMIT_MAX_RANGE.min)
        .max(AUTH_LOGIN_RATE_LIMIT_MAX_RANGE.max)
        .default(DEFAULT_AUTH_LOGIN_RATE_LIMIT_MAX),
      windowSeconds: z
        .number()
        .int()
        .min(AUTH_LOGIN_RATE_LIMIT_WINDOW_RANGE.min)
        .max(AUTH_LOGIN_RATE_LIMIT_WINDOW_RANGE.max)
        .default(DEFAULT_AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS),
    })
    .prefault({}),
  oidc: z
    .object({
      enabled: z.boolean().default(false),
      issuer: z.string().default(''),
      clientId: z.string().default(''),
      clientSecret: z.string().default(''),
      redirectUri: z.string().default('http://localhost:5002/auth/callback'),
      /** Public client_id для локального CLI/core (ROPC/device flow). Не секрет. */
      cliClientId: z.string().default('synth-cli'),
      /**
       * Аудит раунда 4 §7: allowlist клиентов IdP (`azp`) для входа в API       * В Keycloak `access_token.aud` = `account` и клиентов не различает, поэтому
       * без проверки `azp` токен того же realm, выданный другому клиенту, проходил       * Пусто (дефолт) — проверки нет (поведение прежнее); непусто — `azp` обязан
       * входить в список (id_token и access_token одинаково), нет `azp` — отказ
       * (fail-closed). Env — `SYNTH_OIDC_ALLOWED_AZP` (csv); подробности —
       * `docs/CONFIGURATION.md` §«Клиенты OIDC».
       */
      allowedAzp: z.array(z.string().min(1)).default([]),
      /**
       * ADR-140: источник групп пользователя — claim IdP + allowlist имён.
       * Секция опциональна (старые конфиги без неё валидны); пустой allowlist —
       * групп нет (fail-closed).
       */
      groups: z
        .object({
          claim: z.string().min(1).default('groups'),
          allow: z.array(z.string().min(1)).default([]),
        })
        .optional(),
    })
    .optional(),
});

export const llmConfigSchema = z.object({
  defaultProvider: z.string().default(''),
  defaultModel: z.string().default(''),
  /**
   * Реальный дефолт ретраев провайдера (пакет «индивидуальные параметры
   * провайдера»): пробрасывается в процессор очереди (`QueueProcessor`,
   * `_resolveTurnMaxAttempts`) и в саб-агента (канал `extra.retry` оркестратора)
   * как дефолт, когда у записи провайдера нет `retry.maxAttempts`. Дефолт 3
   * не меняется (тест `defaults.test.ts`); границы 0..10 клампит рантайм
   * (`clampMaxAttempts`), API записи провайдера валидирует 0..10 на входе.
   */
  maxRetries: z.number().int().min(0).max(10).default(3),
  timeout: z.number().int().min(1).default(60),
  /**
   * Лимит вывода по умолчанию для новых сессий/моделей без `maxOutputTokens`
   * (`0` — авто-дефолт ядра, `DEFAULT_MAX_OUTPUT_TOKENS`). Приоритет ниже
   * каталога модели: `ModelConfig.maxOutputTokens` — ещё и кап.
   */
  maxTokens: z.number().int().min(0).max(200000).default(32768),
  /** ADR-070 §2.2: политика prompt-cache — auto (ставить маркеры) | none (отключить). */
  cache: z.enum(['auto', 'none']).default('auto'),
  /**
   * Защита от зацикливания одинаковых вызовов инструмента (`MAX_DOOM_LOOP_COUNT`).
   *
   * `soft` (дефолт) — повторный вызов не исполняется, в историю уходит сообщение
   * `tool.doom_loop`, прогон продолжается (историческое поведение). `hard` —
   * прогон **останавливается** с причиной `internal` (она `resumable` в таблице
   * причин остановки: пользователь продолжает кнопкой «Продолжить»/resume).
   *
   * Runtime-настройки у ключа намеренно **нет** (осознанное ограничение): режим
   * меняет поведение цикла хода в двух местах (`engine/orchestrator.ts` и
   * `engine/tools/task/run-cycle.ts`) и применяется только через `config.yaml`
   * или env `SYNTH_LLM_DOOM_LOOP_MODE` — со следующим стартом инстанса
   * (инвариант 24).
   */
  doomLoop: z
    .object({
      mode: z.enum(['soft', 'hard']).default('soft'),
    })
    .prefault({}),
  /**
   * Планировщик обращений к провайдерам: дефолтные лимиты **одновременных**
   * LLM-запросов по типу провайдера (`ollama`, `openai`, `anthropic`,
   * `generic`, `remote`, …).
   *
   * Действует, когда у записи провайдера нет `ProviderConfig.concurrency`
   * (`1..64`): явное значение записи приоритетнее. Ключ — тип провайдера, а
   * не его имя: лимит описывает физический раннер (локальный Ollama держит одну
   * загруженную модель на ключ `provider:model:num_ctx`), а не конкретный
   * инстанс. Ноль/отрицательное/неизвестный тип — без ограничения.
   *
   * Дефолт `{ ollama: 1 }`: локальный раннер перезагружает веса при смене
   * `num_ctx` и деградирует при параллельных вызовах, удалённые API — нет.
   */
  defaultConcurrency: z
    .record(z.string(), z.number().int().min(0).max(64))
    .default({ ollama: 1 }),
  /**
   * Таймаут ожидания слота в очереди планировщика, мс (дефолт 300 000 = 5 мин).
   *
   * По истечении ожидание завершается ошибкой `provider_busy` (восстановимая:
   * обычные ретраи хода её подхватывают). `0` — ждать до отмены. «Стоп» и
   * прерывание хода снимают ожидание **раньше** таймаута.
   */
  queueWaitTimeoutMs: z.number().int().min(0).max(3_600_000).default(300_000),
  /**
   * Сколько стартов очередей выполняется одновременно при старте инстанса
   * (boot-throttle): автозапуск очередей `pendingMessages` по всем сессиям иначе
   * даёт thundering herd — сотни сессий стартуют ход в одну секунду и упираются
   * в провайдера. Остальные стартуют следующими тиками/после освобождения
   * слота; состав и семантика восстановления не меняются.
   */
  bootMaxConcurrentStarts: z.number().int().min(1).max(64).default(4),
});

export const coreConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(4300),
  apiKey: z.string().default(''),
});

export const runnerConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(5200),
  backendUrl: z.string().default('http://localhost:5000'),
  enginePorts: z.object({
    opencode: z.number().int().default(4100),
    cline: z.number().int().default(4200),
    synth: z.number().int().default(4300),
  }).prefault({}),
  proxyPort: z.number().int().min(1).max(65535).default(9090),
});

export const uiConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(5002),
  backendUrl: z.string().default('http://localhost:5000'),
  theme: z.string().default('synthesis'),
  themeMode: z.enum(['system', 'light', 'dark']).default('system'),
  locale: z.string().default('ru'),
});

export const i18nConfigSchema = z.object({
  defaultLanguage: z.string().default('ru'),
  supportedLanguages: z.array(z.string()).default(['ru', 'en']),
});

export const loggingConfigSchema = z.object({
  groups: z.record(z.string(), z.string()).prefault({}),
});

export const tsmConfigSchema = z.object({
  maxIterations: z.number().int().min(1).default(50),
  validationTimeout: z.number().int().min(1).default(30),
});

// --- Session (ADR-025 / ADR-028): настройки по умолчанию для сессий ---

/**
 * Авто-заголовок сессии (`session.autoTitle`).
 *
 * - `enabled` — мастер-выключатель авто-именования;
 * - `deferOnChatter` — первое сообщение-приветствие («привет», «ok») **не**
 *   запускает генерацию заголовка: ждём второй реплики с сигналом задачи;
 * - `maxAttempts` — сколько диалоговых реплик пользователя максимум ждут
 *   заголовка (счётчик выводится из истории, состояние не персистится);
 * - `minSignalChars` — минимальная длина сообщения, за которой оно считается
 *   «сигналом задачи» (короче — только приветствие/смолток).
 */
export const autoTitleConfigSchema = z.object({
  enabled: z.boolean().default(true),
  deferOnChatter: z.boolean().default(true),
  maxAttempts: z.number().int().min(1).max(5).default(2),
  minSignalChars: z.number().int().min(7).max(1000).default(30),
});

export const sessionConfigSchema = z.object({
  /** Строгость цикла Plan→Build по умолчанию для новых сессий: auto | strict | off. */
  planMode: z.enum(['auto', 'strict', 'off']).default('auto'),
  /** Авто-заголовок сессии (генерация имени по первому сообщению/диалогу). */
  autoTitle: autoTitleConfigSchema.prefault({}),
});

/**
 * Политика ограничения контекстного окна модели (instance-wide, ADR-023):
 * - `off` — ни предупреждений, ни блокировки (UI скрывает баннеры);
 * - `warn` (default) — сервер не блокирует, предупреждения рисует UI;
 * - `enforce` — сервер **не отправляет** LLM-запрос, если оценка промпта
 *   не влезает в окно модели, и завершает ход ошибкой `context_length`.
 */
export const CONTEXT_WINDOW_POLICIES = ['off', 'warn', 'enforce'] as const;
export type ContextWindowPolicy = (typeof CONTEXT_WINDOW_POLICIES)[number];

export const contextConfigSchema = z.object({
  enabledFiles: z.array(z.string()).default(['SOUL.md', 'COMPANY.md', 'ABOUT.md']),
  /**
   * Если `ModelConfig.contextWindow` неизвестен (`0`), оценка не блокирует:
   * `enforce` применяется только к известному окну. Значение читается live
   * (резолвер перед каждым LLM-вызовом), runtime-override — `/api/v2/settings/context-window`.
   */
  windowPolicy: z.enum(CONTEXT_WINDOW_POLICIES).default('warn'),
  /**
   * Instance-wide дефолты оптимизации контекста для **новых** сессий
   * (`context.defaults`). Явные `settings` запроса приоритетнее; существующие
   * сессии не меняются. Runtime-override — `/api/v2/settings/context-defaults`.
   */
  defaults: contextDefaultsSchema.prefault({}),
  /**
   * Instance-wide лимиты заметок сессии (`context.stickyNotes`):
   * `maxCount` — максимум заметок на сессию, `maxChars` — максимум символов
   * в заметке. Это **ограничения инстанса**, а не дефолты сессии: применяются
   * ко всем сессиям; существующие заметки не удаляются и не обрезаются.
   * Runtime-override — `/api/v2/settings/sticky-notes`.
   */
  stickyNotes: stickyNotesLimitsSchema.prefault({}),
});

export const summarizationConfigSchema = z.object({
  provider: z.string().default(''),
  model: z.string().default(''),
  temperature: z.number().min(0).max(2).default(0.3),
  promptFile: z.string().default('SUMMARIZER'),
});

/**
 * ADR-105 (Ф0): привязка MCP-коннектора к внешнему доступу (OAuth-креде).
 *
 * Коннектор ссылается на доступ **по id** — сам токен в реестре/конфиге не лежит
 * (ADR-105 §5). Поле аддитивно: записи без `auth` (все существующие) остаются
 * валидными.
 */
export const mcpCredentialAuthSchema = z.object({
  kind: z.literal('credential'),
  credentialId: z.string().min(1),
});

/**
 * PROP-145 (шаг 3a): **общая** ссылка на секрет vault — одна форма на
 * `auth.kind='secret'` (шаг 2a) и элемент `config.envSecrets` (значение
 * переменной окружения stdio-сервера берётся из vault).
 *
 * `secretId` без `.min(1)` осознанно: пустой id отсекается `superRefine`
 * соответствующим кодом (`MCP_ENV_SECRET_EMPTY` для `envSecrets`, текст
 * «secretId обязателен» для `auth`), иначе наружу уходил бы общий
 * `VALIDATION_ERROR` без машинного кода.
 */
export const mcpVaultSecretRefSchema = z.object({
  secretId: z.string(),
  scope: z.enum(VAULT_SECRET_SCOPES).optional(),
  projectId: z.string().min(1).optional(),
});

/**
 * PROP-145: привязка коннектора к **секрету vault** (единый слой секретов).
 *
 * `scope` не задан — `instance` (общий секрет инстанса). Для `scope: 'project'`
 * `projectId` **обязателен** (машинный код `MCP_SECRET_SCOPE_REQUIRED`):
 * без него непонятно, в каком шарде искать запись. Значение секрета в конфиг
 * не попадает никогда — только ссылка (`mcpVaultSecretRefSchema`).
 */
export const mcpSecretAuthSchema = mcpVaultSecretRefSchema.extend({
  kind: z.literal('secret'),
});

/**
 * Привязка MCP-коннектора к секрету: `credential` (ADR-105, до миграции OAuth в
 * vault) либо `secret` (PROP-145).
 *
 * Обе формы взаимоисключающие; старая форма сохранена (обратная совместимость
 * существующих записей реестра).
 */
export const mcpServerAuthSchema = z
  .union([mcpCredentialAuthSchema, mcpSecretAuthSchema])
  .superRefine((value, ctx) => {
    if (value.kind !== 'secret') return;
    // Пустой `secretId` — ссылка никуда не ведёт (раньше отсекался `.min(1)`;
    // схема ссылки общая с `envSecrets`, поэтому проверка здесь).
    if (value.secretId.trim() === '') {
      ctx.addIssue({ code: 'custom', message: mcpSecretIdRequiredMessage() });
      return;
    }
    const scope = value.scope ?? 'instance';
    if (scope === 'project' && !value.projectId) {
      ctx.addIssue({ code: 'custom', message: mcpSecretScopeRequiredMessage() });
      return;
    }
    // instance-секрет не может быть привязан к проекту (PROP-145): иначе ссылка
    // адресовала бы запись в чужом шарде — это ошибка конфигурации, а не выбор.
    if (scope === 'instance' && value.projectId) {
      ctx.addIssue({ code: 'custom', message: mcpSecretScopeMismatchMessage() });
    }
  });

export const mcpServerConfigSchema = z
  .object({
    type: z.enum(['stdio', 'sse', 'http']),
    /** ADR-071 §2.2: человекочитаемое описание сервера (попадает в блок `mcp.servers`). */
    description: z.string().optional(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    /**
     * Не-секретные переменные окружения stdio-сервера (`NODE_ENV`, `GITEA_URL`).
     * Секреты — только в `envSecrets` (PROP-145 шаг 3a): в реестре и в выдаче API
     * значения `env` маскируются, но лежат там plaintext.
     */
    env: z.record(z.string(), z.string()).optional(),
    /**
     * PROP-145 (шаг 3a): переменные окружения stdio-сервера, значение которых
     * лежит в vault (`{ KEY: { secretId, scope?, projectId? } }`).
     *
     * В реестре — только ссылки; значение читается в момент подключения. У
     * `http`/`sse` поля быть не может (`MCP_ENV_SECRET_NOT_ALLOWED`), ключ не
     * может повторяться в `env` (`MCP_ENV_SECRET_DUPLICATE`).
     */
    envSecrets: z.record(z.string(), mcpVaultSecretRefSchema).optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    /**
     * ADR-105 §5: ссылка на внешний доступ (коннектор авторизуется токеном из
     * слоя доступов, а не plaintext-заголовком). Аддитивно: старые записи без
     * поля валидны.
     */
    auth: mcpServerAuthSchema.optional(),
    /**
     * Сид системного мастер-флага записи реестра при первичном создании из config
     * (`seedFromConfig`); в резолвинге/подключении не участвует — после создания
     * мастер-флаг живёт только в `McpRegistryEntry.enabled`.
     */
    enabled: z.boolean().optional(),
    /**
     * Сид «включён по умолчанию для НОВЫХ ПРОЕКТОВ» (`project.enabled`/
     * `project.defaultOn`), снимок на момент создания проекта.
     */
    enabledByDefault: z.boolean().optional(),
    timeout: z.number().int().min(1).optional(),
    connectTimeout: z.number().int().min(1).optional(),
  })
  // PROP-145 (шаг 3a): правила `envSecrets` (только stdio, без дубликатов
  // ключей `env`, без пустых ссылок) — одним швом `findMcpEnvSecretViolations`,
  // чтобы роут, тул и потребители не расходились в правилах.
  .superRefine((value, ctx) => {
    for (const violation of findMcpEnvSecretViolations(value)) {
      ctx.addIssue({ code: 'custom', message: violation.message });
    }
  });

/**
 * ADR-071 §2.3.1: политика сетевого доступа пользовательских HTTP MCP-серверов.
 * Дефолт — `deny` приватных/служебных диапазонов (SSRF/egress).
 */
export const mcpNetworkPolicySchema = z.object({
  mode: z.enum(MCP_NETWORK_POLICY_MODES).default(DEFAULT_MCP_NETWORK_POLICY.mode),
  list: z.array(z.string()).default([...DEFAULT_MCP_PRIVATE_CIDRS]),
  /** Allow-правила-исключения (общий формат с `egress.*`). */
  exceptions: z.array(z.string()).default([]),
});

export const mcpConfigSchema = z.object({
  servers: z.record(z.string(), mcpServerConfigSchema).prefault({}),
  networkPolicy: mcpNetworkPolicySchema.prefault({}),
  /**
   * ADR-071 §2.3: глобальная админская политика включения **MCP**-инструментов.
   * Независима от `tools.policy` (только встроенные). Per-session override —
   * `SessionSettings.mcpPolicy`.
   */
  policy: z.enum(TOOLS_POLICIES).default('auto'),
});

// --- Инструменты (ADR-071 §2.3) ---

/**
 * ADR-071 §2.6: instance-wide жёсткое отключение инструментов администратором.
 * Отключённые тулы не попадают в запрос независимо от `tools.policy`.
 * `runtime`-capability неотключаема (ядро сессии).
 */
export const toolsDisabledConfigSchema = createToolsDisabledSchema(false);

/**
 * Дефолт общего предела вывода инструментов (строк) — `tools.outputMaxLines`.
 */
export const DEFAULT_TOOL_OUTPUT_MAX_LINES = 2000;

/**
 * Дефолт общего предела вывода инструментов (байт) — `tools.outputMaxBytes`.
 */
export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 51_200;

/**
 * ADR-071 §2.3: глобальная админская политика включения **встроенных**
 * инструментов (MCP — отдельная `mcp.policy`). Per-session override —
 * `SessionSettings.toolsPolicy`.
 */
export const toolsConfigSchema = z.object({
  policy: z.enum(TOOLS_POLICIES).default('auto'),
  /**
   * Режим предъявления инструментов модели (ортогонален `policy`):
   * `direct` — все допустимые схемы в `tools`; `search` — always-on набор +
   * каталог + `tool_search`; `auto` — `search` при оценке объёма допустимых
   * тулов (в токенах) больше `modeThreshold`.
   */
  mode: z.enum(TOOLS_MODES).default('auto'),
  /** Порог `auto`: оценка объёма допустимых тулов (токены), выше которого выбирается `search`. */
  modeThreshold: z.number().int().min(1).default(50_000),
  /** Потолок загруженных через `tool_search` тулов (LRU-вытеснение старых). */
  maxLoaded: z.number().int().min(1).default(30),
  /** ADR-071 §2.6: instance-wide отключение инструментов (admin). */
  disabled: toolsDisabledConfigSchema.prefault({}),
  /**
   * Общий предел вывода инструментов (строк): результат длиннее лимита
   * усекается с пометкой, сколько строк показано из скольких.
   */
  outputMaxLines: z.number().int().min(1).default(DEFAULT_TOOL_OUTPUT_MAX_LINES),
  /**
   * Общий предел вывода инструментов (байт): применяется вместе с лимитом
   * строк, срабатывает более жёсткий из двух.
   */
  outputMaxBytes: z.number().int().min(1).default(DEFAULT_TOOL_OUTPUT_MAX_BYTES),
});

// --- Скиллы (ADR-126) ---

/**
 * ADR-126 §7/§4.4/§7.4: конфигурация механизма скиллов.
 * `paths` — дополнительные пользовательские каталоги; `trustedProjectDirs` —
 * доверенные проектные каталоги (бинарный trust); `inlineShell` — выключатель
 * `!`cmd`` в шаблонных командах (по умолчанию выключено).
 *
 * `urls` — внешние удалённые каталоги (opencode-совместимый `index.json`):
 * **только read-only индексация** — скачиваются в `{dataDir}/skills-cache/urls`,
 * видны в реестре/диагностике, но `trusted: false` (в каталог для модели не
 * попадают, тело не грузится). Установка/доверие/подписи/`lock.json` — PROP-068.
 *
 * Внешние локальные каталоги совместимости (`.opencode`, `.claude`, `.agents`,
 * `~/.config/opencode`) подключаются как read-only discovery в core (ADR-126 §7).
 */
export const skillsConfigSchema = z.object({
  paths: z.array(z.string()).default([]),
  /** ADR-126 §7/§4.3: удалённые каталоги — read-only индексация (`trusted: false`). */
  urls: z.array(z.string()).default([]),
  trustedProjectDirs: z.array(z.string()).default([]),
  inlineShell: z.boolean().default(false),
  /**
   * ADR-126 §13/§12: именованные группы тулов → capabilities. Используется
   * для экспансии `metadata.synth.requires_toolsets` в проверку доступности
   * скилла (union с `requires_capabilities`).
   */
  toolsets: z.record(z.string(), z.array(z.enum(toolCapabilityValues))).prefault({}),
});

// --- Slash-команды (ADR-126 §1) ---

/**
 * ADR-126 §1/§9.4: конфигурация slash-команд. `paths` — дополнительные каталоги
 * шаблонных `.md`-команд; `bundlesPath` — подкаталог `{dataDir}` для YAML-бандлов;
 * `conflict` — режим разрешения конфликтов имён (см. resolver).
 */
export const commandsConfigSchema = z.object({
  paths: z.array(z.string()).default([]),
  bundlesPath: z.string().default('skill-bundles'),
  conflict: z
    .object({
      mode: z.enum(COMMAND_CONFLICT_MODES).default('bundle-wins'),
      namespacePrefix: z.boolean().default(false),
    })
    .prefault({}),
  maxArgumentsLength: z.number().int().min(1).default(10_000),
  maxRenderedBytes: z.number().int().min(1).default(200_000),
});

// --- Скрипты проекта (ADR-126 §5) ---

/**
 * ADR-126 §5: конфигурация реестра скриптов проекта (`!`-запуск).
 *
 * `paths` — дополнительные каталоги-источники деклараций `.synth/scripts`.
 * Приоритет источников: проект (`{project.workspace}/.synth/scripts`) >
 * инстанс (`{dataDir}/scripts`) > `config.scripts.paths` — как у команд и
 * скиллов (ADR-126 §9).
 */
export const scriptsConfigSchema = z.object({
  paths: z.array(z.string()).prefault([]),
});

// --- Внешние события (ADR-089) ---

/**
 * ADR-089: конфигурация приёма внешних событий.
 * - `enabled` — мастер-выключатель приёма событий;
 * - `defaultMode` — режим по умолчанию, если Router не выбрал иной;
 * - `ephemeralTtl` — TTL ephemeral-сессий по умолчанию;
 * - `journalRetentionDays` — срок хранения журнала событий (0 — без ограничения);
 * - `allowedSources` — белый список источников (пусто — разрешены все);
 * - `dedupStore` — источник дедупа событий: `memory` (in-process `Set`, поведение
 *   single-process) | `file` (межпроцессный атомарный claim файлами-маркерами на
 *   общем `dataDir`). Default — `memory` (OFF): поведение single-process не меняется;
 * - `unknownAgentTemplate` — поведение, если `agentTemplate` события/правила не
 *   резолвится в существующего enabled-агента: `drop` — не создавать сессию и
 *   зафиксировать ошибку `agent_not_found` в журнале (fail-safe, default) |
 *   `default-agent` — не задавать `agentRole` (сессия возьмёт агента по умолчанию);
 * - `keyRateLimitPerMinute` — глобальный дефолт лимита запросов/мин на API-ключ
 *   привязки (0 — без лимита; конкретный ключ может переопределить);
 * - `decisionRouting` — ADR-084 × ADR-089: умная классификация внешних событий
 *   decision-моделью. `false` (default, opt-in) — только декларативные правила
 *   (`ProjectRuleProvider`); `true` — при промахе правил decision-модель выбирает
 *   шаблон агента для ephemeral-сессии. Fail-safe: ошибка/неуверенность/пустой
 *   список агентов → фоллбек Router (`defaultMode`);
 * - `autoBind` — ADR-089: фоллбек Router закрепляет событие с `identity.chatKey`/
 *   `threadKey` за новой сессией (`EventBinding` `mode='bound'`) вместо
 *   `defaultMode`. `false` (default) — поведение не меняется; влияет только на
 *   фоллбек;
 * - `autoBindAgentTemplate` — шаблон агента для auto-bind-сессий (пусто — агент
 *   по умолчанию);
 * - `identityMap` — ADR-089: маппинг идентичности внешнего отправителя на
 *   владельца синт-сессии. Ключ — `identity.chatKey` (`chat:telegram:<id>`) или
 *   `identity.principalId` (`tg:<id>`), значение — id пользователя
 *   синт-инстанса. Применяется при материализации сессий `ephemeral`/`bind`:
 *   совпадение (сначала `chatKey`, затем `principalId`) задаёт владельца сессии.
 *   Пусто (default) — сессия принадлежит аутентифицированному пользователю
 *   запроса (или `identity.principalId`/`resolveOwnerId`), прежнее поведение.
 */
export const eventsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  defaultMode: z.enum(['bound', 'ephemeral']).default('bound'),
  ephemeralTtl: z.string().default('24h'),
  journalRetentionDays: z.number().int().min(0).default(30),
  allowedSources: z.array(z.string()).default([]),
  dedupStore: z.enum(['memory', 'file']).default('memory'),
  unknownAgentTemplate: z.enum(['drop', 'default-agent']).default('drop'),
  /**
   * Глобальный дефолт лимита запросов/мин на API-ключ привязки (ADR-089/ADR-052).
   * `0` — без лимита; конкретный ключ может переопределить своим
   * `rateLimitPerMinute`.
   */
  keyRateLimitPerMinute: z.number().int().min(0).default(0),
  /**
   * ADR-084 × ADR-089: decision-маршрутизация внешних событий. По умолчанию
   * выключена (поведение не меняется) — включение требует настроенного
   * decision-провайдера (`decision.enabled`).
   */
  decisionRouting: z.boolean().default(false),
  /**
   * ADR-089 (auto-bind): фоллбек Router — если у события есть `identity.chatKey`
   * или `identity.threadKey`, закрепить его за новой сессией (создать
   * `EventBinding` `mode='bound'`) вместо `defaultMode`. По умолчанию выключено
   * (поведение не меняется). Влияет **только** на фоллбек — явный binding,
   * правила и decision-маршрутизация сохраняют своё поведение.
   */
  autoBind: z.boolean().default(false),
  /**
   * ADR-089 (auto-bind): шаблон агента для auto-bind-сессий (пусто — агент по
   * умолчанию; резолвится через `AgentRegistry` с политикой `unknownAgentTemplate`).
   */
  autoBindAgentTemplate: z.string().default(''),
  /**
   * ADR-089: маппинг идентичности внешнего отправителя (`identity.chatKey` или
   * `identity.principalId`) на владельца синт-сессии (id пользователя
   * инстанса). Применяется при материализации `ephemeral`/`bind`; пусто —
   * владелец не переопределяется (аутентифицированный пользователь запроса,
   * `identity.principalId` или `resolveOwnerId`).
   */
  identityMap: z.record(z.string(), z.string()).prefault({}),
});

// --- Планировщик расписаний (ADR-051 срез / ADR-089) ---

/**
 * ADR-051 (минимальный срез) / ADR-089: конфигурация cron/interval-планировщика.
 * - `enabled` — мастер-выключатель сервиса (в standalone гейтит `start()`);
 * - `tickSec` — период тика, секунды (1..3600);
 * - `catchUp` — дефолт поведения при пропущенном срабатывании (`skip`/`once`);
 * - `jobRetentionDays` — срок хранения Job-истории (дни, `prune` на старте);
 * - `leaderElection` — выбор лидера-владельца тикера: `none` (каждый процесс
 *   считает себя лидером, поведение single-process) | `file` (file-based lock на
 *   общем `dataDir`) | `postgres` (session-level advisory-lock БД; требует
 *   `storage.backend=postgres`, иначе — `AlwaysLeader`). Default — `none` (OFF);
 * - `crossProcessLocks` — межпроцессная сериализация мутаций `ScheduleStore`
 *   (file-мьютекс поверх in-process `AsyncLock`). Default — `false` (OFF):
 *   поведение single-process не меняется. Под `storage.backend=postgres`
 *   `ScheduleStore` не используется (мутации — атомарные SQL), лок не создаётся.
 */
export const schedulerConfigSchema = z.object({
  enabled: z.boolean().default(true),
  tickSec: z.number().int().min(1).max(3600).default(60),
  catchUp: z.enum(['skip', 'once']).default('skip'),
  jobRetentionDays: z.number().int().min(0).default(30),
  leaderElection: z.enum(['none', 'file', 'postgres']).default('none'),
  crossProcessLocks: z.boolean().default(false),
});

// --- Decision-модели (ADR-084) ---

/**
 * ADR-084: конфигурация класса decision-моделей (System One: Clef/Jev/…).
 * - `enabled` — мастер-выключатель decision-слоя (по умолчанию выключен);
 * - `provider` — имя провайдера decision-типа (`decision`/`systemone`);
 * - `model` — модель decision-слоя (напр. `clef-flash`);
 * - `confidenceThreshold` — порог уверенности, ниже — fallback (fail-safe);
 * - `escalationProvider`/`escalationModel` — необязательный точный тир на
 *   эскалацию (вторая пара provider/model, напр. Clef): при промахе primary
 *   decision-каскад пробует эскалацию. Пусто — эскалации нет.
 *
 * Транспорт задаётся типом провайдера (`decision` → `POST {base}/decisions`,
 * `systemone` → `POST {base}/v1/systemone`), а таймаут — свойством провайдера.
 */
export const decisionConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.string().default(''),
  model: z.string().default(''),
  confidenceThreshold: z.number().min(0).max(1).default(0.6),
  /** ADR-084: провайдер тира эскалации; пусто — эскалации нет. */
  escalationProvider: z.string().default(''),
  /** ADR-084: модель тира эскалации; пусто — эскалации нет. */
  escalationModel: z.string().default(''),
});

// --- Внешние доступы: каталог OAuth-провайдеров (ADR-105) ---

/**
 * ADR-105 (Ф3): описание OAuth-провайдера в конфиге инстанса — **данные**.
 *
 * Секрета здесь нет (инвариант 13): `client_secret` живёт только в env
 * `SYNTH_OAUTH_<PROVIDER>_CLIENT_SECRET` или в файле
 * `{dataDir}/secrets/oauth/<provider>.client_secret`.
 */
export const oauthProviderConfigSchema = z.object({
  /** Endpoint выдачи кода (authorization endpoint, RFC 6749 §3.1). */
  authorizeUrl: z.string().min(1),
  /** Endpoint обмена кода и обновления токена (RFC 6749 §3.2/§6). */
  tokenUrl: z.string().min(1),
  /** Endpoint отзыва токена (RFC 7009) — необязателен. */
  revokeUrl: z.string().min(1).optional(),
  /** Endpoint device flow (RFC 8628 §3.1) — необязателен. */
  deviceAuthorizationUrl: z.string().min(1).optional(),
  /** `client_id` приложения (публичное значение, не секрет). */
  clientId: z.string().min(1),
  /** Scope'ы по умолчанию. */
  scopes: z.array(z.string()).default([]),
  /** Способ подтверждения клиента (по умолчанию — `none`, т.е. PKCE). */
  clientAuth: z.enum(['none', 'client_secret_post', 'client_secret_basic']).optional(),
  /** `redirect_uri` по умолчанию. */
  redirectUri: z.string().min(1).optional(),
});

/**
 * ADR-105 (Ф3): каталог OAuth-провайдеров инстанса — карта «имя → описание».
 */
export const oauthProvidersSchema = z.record(z.string().min(1), oauthProviderConfigSchema);

/**
 * ADR-105 (Ф3): секция `oauth` — каталог OAuth-провайдеров инстанса.
 *
 * `providers` — карта «имя провайдера → описание». Ключ совпадает с полем
 * `provider` записи внешнего доступа (`ExternalCredential`). Пусто — каталога
 * нет: доступ, созданный кодом, работает, но обновить токен без описания
 * провайдера нечем (refresh вернёт понятную ошибку).
 */
export const oauthConfigSchema = z.object({
  providers: oauthProvidersSchema.prefault({}),
});

// --- Аналитика и отчётность (ADR-102) ---

/**
 * ADR-102: конфигурация аналитики инстанса.
 * - `retentionDays` — срок хранения суточных роллапов (UTC-дни): бакеты со
 *   `day < utcDay(now) - retentionDays` удаляются прунером. `<= 0` — без
 *   ограничения. Default — 400.
 */
export const analyticsConfigSchema = z.object({
  retentionDays: z.number().int().default(400),
});

// --- Git-операции (ADR-076) ---

/**
 * ADR-076: таймауты сетевых git-операций (`clone`/`fetch`).
 *
 * Сеть git может идти минутами (большой репозиторий, медленный/недоступный
 * remote), поэтому «зависший» вызов без таймаута держал бы ход агента и запрос
 * HTTP неограниченно долго. Таймаут **не** отменяет уже сделанную работу
 * атомарно сам по себе — атомарность (временный каталог + `rename`) и уборку
 * остатков обеспечивает `GitService`.
 *
 * - `cloneTimeoutMs` — предел `git clone`, мс (по умолчанию 300 000 = 5 минут);
 * - `fetchTimeoutMs` — предел `git fetch`, мс (по умолчанию 300 000).
 *
 * `0` — без таймаута (оператор осознанно разрешает бесконечное ожидание).
 *
 * ## Таймауты git-тулов агента
 *
 * Тул `git_*` работает с уже скачанным репозиторием, поэтому лимиты у него
 * свои — по классам операции (а не единый «30 с на всё»):
 *
 * - `localTimeoutMs` — предел **локальных изменяющих** операций
 *   (`git_commit`/`git_checkout`/`git_stash` с `apply`/`pop`), мс (по умолчанию
 *   120 000 = 2 минуты): хук коммита, большой checkout или stash в большом
 *   репозитории идут дольше, чем чтение;
 * - `networkTimeoutMs` — предел **сетевых** операций (`git_push`/`git_pull`),
 *   мс (по умолчанию 300 000 = 5 минут): push/pull ждут сеть и удалённый
 *   репозиторий.
 *
 * Read-only операции (`status`/`diff`/`log`/`show`/`blame`/`branch_list`) имеют
 * собственный фиксированный предел 30 с. Любой предел можно переопределить
 * per-call параметром `timeout` у тула (0 — без лимита).
 */
export const gitConfigSchema = z.object({
  cloneTimeoutMs: z.number().int().min(0).default(300_000),
  fetchTimeoutMs: z.number().int().min(0).default(300_000),
  localTimeoutMs: z.number().int().min(0).default(120_000),
  networkTimeoutMs: z.number().int().min(0).default(300_000),
});

// --- SSH-доступ агента (PROP-124) ---

/**
 * PROP-124: режим работы инстанса с SSH-ключами.
 *
 * - `tools` — ключ попадает к потребителю через argv адресных тулов (`-i` на
 *   время вызова); политика хостов/портов на ключе обязательна;
 * - `agent` — ключ выдаётся через эфемерный `ssh-agent` на время вызова
 *   (`SSH_AUTH_SOCK`); фильтрация по хостам не применяется, ограничение —
 *   на стороне хоста (`authorized_keys`).
 *
 * Дефолт — **`tools`** (fail-closed: без явного выбора ключ в окружение
 * команд не попадает). Переключение режима — runtime-настройка инстанса
 * (`/api/v2/settings/ssh`), применяется без рестарта.
 */
export const sshConfigSchema = z.object({
  mode: z.enum(SSH_MODES).default('tools'),
});

// --- Вопросы пользователю (этап 1 roadmap 0.13 — блок 3) ---

/**
 * Конфигурация подсистемы «вопрос пользователю» (`ask_user`).
 *
 * - `timeoutMs` — срок ожидания ответа на вопрос, мс. `0` — **без таймаута**
 *   (дефолт): вопрос ждёт ответа, пока его не отменят вручную или не
 *   прервётся ход; срок может задать тул `question` (`timeout`, ≥ 5 минут);
 * - `retentionDays` — срок хранения терминальных записей вопросов (дни);
 *   `<= 0` — без ограничения.
 */
export const questionsConfigSchema = z.object({
  timeoutMs: z.number().int().min(0).default(0),
  retentionDays: z.number().int().default(14),
});

// --- Фоновые прогоны (этап 1 roadmap 0.13 — блок 4) ---

/**
 * Конфигурация единого реестра фоновых прогонов (PROP-096/PROP-097).
 *
 * - `enabled` — мастер-выключатель фоновой работы: при `false` тул `task`
 *   с `background: true` отказывает (`task.background_disabled`), как и
 *   `execute_shell` с `background: true` (`process.background_disabled`);
 * - `maxSubagentsPerSession` — максимум **одновременно идущих** фоновых
 *   саб-агентов на одну родительскую сессию;
 * - `maxProcessesPerSession` — максимум **одновременно идущих** фоновых
 *   шелл-процессов на одну сессию-владельца (PROP-097);
 * - `maxRunsPerSession` — максимум **одновременно идущих** прогонов любого
 *   вида на одну сессию-владельца (защита от параллельного шторма); история
 *   реестра лимитом не считается — терминальные записи чистит retention;
 * - `logMaxBytes` — предел размера лога фонового процесса, байт; `0` — без
 *   ограничения. По превышении запись в лог прекращается, а в записи реестра
 *   ставится `metadata.truncated`;
 * - `retentionDays` — срок хранения терминальных записей реестра (дни);
 *   `<= 0` — без ограничения.
 */
export const backgroundConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxSubagentsPerSession: z.number().int().min(0).default(2),
  maxProcessesPerSession: z.number().int().min(0).default(5),
  maxRunsPerSession: z.number().int().min(0).default(10),
  logMaxBytes: z.number().int().min(0).default(10_485_760),
  retentionDays: z.number().int().default(7),
});

// --- Автовосстановление прерванных ходов (ADR-149) ---

/**
 * Секция `recovery` — бюджет автовосстановления прерванных ходов после
 * рестарта инстанса (ADR-149).
 *
 * - `autoResume` — мастер-выключатель автовосстановления: при `false` инстанс
 *   не возобновляет прерванные ходы сам (деградация к «терминализировать»);
 * - `maxAttempts` — максимум автовосстановлений **одного хода**: превышен →
 *   ход терминализируется (`failed`), владельцу уходит уведомление;
 * - `crashLoop.windowMinutes` — окно детекта crash-loop (минуты);
 * - `crashLoop.maxRestarts` — сколько рестартов в окне считаются crash-loop'ом.
 *
 * Решение владельца (2026-11-18): «попытки на ход + детект crash-loop».
 */
export const recoveryConfigSchema = z.object({
  autoResume: z.boolean().default(true),
  maxAttempts: z.number().int().min(1).default(3),
  crashLoop: z.object({
    windowMinutes: z.number().int().min(1).default(10),
    maxRestarts: z.number().int().min(1).default(3),
  }).prefault({}),
});

// --- Агенты: предохранители прогонов ---

/**
 * Дефолт предохранителя по объёму промпта саб-агента
 * (`agents.subagentMaxInputTokens`): `0` — **без ограничения** (паритет с
 * opencode, где отдельного token-бюджета сабагентов нет). Предохранитель
 * опционален: при `0` длинный tool-heavy прогон может упереться в окно модели
 * или ошибку провайдера — лимит задаётся осознанно (config/UI/API/env).
 */
export const DEFAULT_SUBAGENT_MAX_INPUT_TOKENS = 0;

/**
 * Дефолт лимита глубины вложенности саб-агентов (`agents.subagentDepth`): 1.
 *
 * Глубина считается по цепочке `parentId` сессий: корневая сессия — 0,
 * её дочерняя — 1, следующая — 2. При лимите 1 саб-агент может запустить
 * саб-агента, но не может запустить саб-агента внутри саб-агента.
 */
export const DEFAULT_SUBAGENT_DEPTH = 1;

/**
 * Секция `agents` — ограничения прогонов агентов.
 *
 * - `subagentMaxInputTokens` — предохранитель по объёму промпта саб-агента
 *   (**не** окно модели): оценка промпта проверяется перед каждым LLM-вызовом,
 *   и при превышении прогон завершается детерминированным отчётом (работа
 *   частично сделана), а не уходит в ошибку провайдера. `0` — без ограничения.
 * - `subagentDepth` — лимит глубины вложенности саб-агентов: глубина
 *   считается по цепочке `parentId` сессий (текущая — 0, родитель — 1, …).
 *   При превышении тул `task` отказывает **до** создания дочерней сессии.
 *   `0` — без ограничения.
 */
export const agentsConfigSchema = z.object({
  subagentMaxInputTokens: z.number().int().min(0).default(DEFAULT_SUBAGENT_MAX_INPUT_TOKENS),
  subagentDepth: z.number().int().min(0).default(DEFAULT_SUBAGENT_DEPTH),
});

// --- Лимиты тяжёлых операций с сессиями ---

/**
 * Дефолт лимита тяжёлых операций с сессиями (import/export/fork/merge) в
 * минуту на креду: 10. `0` — **без ограничения**.
 */
export const DEFAULT_SESSION_OPS_PER_MINUTE = 10;

/**
 * Секция `limits` — instance-wide лимиты тяжёлых операций.
 *
 * - `sessionOpsPerMinute` — число тяжёлых операций с сессиями (import/export/
 *   fork/merge) в минуту на креду. Применяется ко всем четырём операциям;
 *   `0` — без ограничения.
 */
export const limitsConfigSchema = z.object({
  sessionOpsPerMinute: z.number().int().min(0).default(DEFAULT_SESSION_OPS_PER_MINUTE),
});
export type LimitsConfig = z.infer<typeof limitsConfigSchema>;

// --- Authority-слой (ADR-106) ---

/**
 * ADR-106 Ф1: конфигурация Authority-слоя.
 *
 * - `enabled` — мастер-выключатель слоя (по умолчанию **выключен**):
 *   Authority-слой не влияет на решения прав, пока его не включили
 *   (Ф2 — принуждение; до этого слой только считает решения);
 * - `shadow` — режим **наблюдения**: решение Authority считается и пишется
 *   в журнал (`{dataDir}/audit/authority.jsonl`), но **не применяется** —
 *   поведение прав не меняется (ADR-106 §«Совместимость и миграция»:
 *   «Ф0–Ф1: authority-резолвер работает в режиме shadow»).
 *
 * По умолчанию `shadow: true` — при включении слоя он сначала наблюдает, а
 * не enforced.
 */
export const authorityConfigSchema = z.object({
  enabled: z.boolean().default(false),
  shadow: z.boolean().default(true),
});

// --- Вложения сообщений (ADR-115) ---

/**
 * ADR-115: семейства вложений, включаемые/выключаемые по отдельности.
 * Ключ соответствует семейству MIME: `image/*`, `application/pdf`,
 * `audio/*`, `video/*`.
 */
export const attachmentModalitiesSchema = z.object({
  image: z.boolean().default(true),
  pdf: z.boolean().default(true),
  audio: z.boolean().default(true),
  video: z.boolean().default(true),
});

/**
 * ADR-115: ключи семейств вложений в каноническом порядке.
 *
 * Те же ключи используют `attachments.modalities` и
 * `attachments.modalityModels`. Не путать с модальностями **модели**
 * (`AttachmentModality` из `model-metadata.ts` — у неё есть ещё `text`).
 */
export const ATTACHMENT_FAMILIES = ['image', 'pdf', 'audio', 'video'] as const;

/**
 * ADR-115: ссылка на модель обработки модальности (aux-модель).
 *
 * `provider` + `model` — ключ каталога (`ModelConfig`), как у модели по
 * умолчанию инстанса. Модель сессии при этом **не меняется**: aux-модель
 * получает только вложение (описание/извлечённый текст), а диалог
 * продолжается на модели сессии.
 */
export const modalityModelRefSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});

/**
 * ADR-115: назначения aux-моделей по семействам вложений.
 *
 * Отсутствие записи по семейству = обработка **не настроена** (текущее
 * поведение: вложение, которое модель сессии не принимает, отбрасывается с
 * путём в workspace). `auto`-значений нет: нативная поддержка определяется
 * по модальностям модели сессии (`ModelConfig.modalities`).
 */
export const modalityModelsSchema = z.object({
  image: modalityModelRefSchema.optional(),
  pdf: modalityModelRefSchema.optional(),
  audio: modalityModelRefSchema.optional(),
  video: modalityModelRefSchema.optional(),
});

/**
 * ADR-115: сжатие изображений **на границе отправки** провайдеру.
 *
 * Оригинал в blob не меняется (content-addressed байты, ADR-115/ADR-116):
 * сжатая копия готовится только для LLM-вызова (и для aux-вызова), поэтому
 * повторная отправка того же файла не теряет качество оригинала.
 *
 * - `enabled` — выключатель сжатия семейства (мастер — `compression.enabled`);
 * - `maxSidePx` — предел **длинной** стороны, px (меньше — не увеличиваем);
 * - `quality` — качество JPEG/WebP (1..100, больше — лучше и тяжелее);
 * - `minBytes` — файл меньше порога не сжимается (овчинка выделки не стоит).
 */
export const attachmentCompressionImageSchema = z.object({
  enabled: z.boolean().default(true),
  maxSidePx: z.number().int().min(64).max(8192).default(2048),
  quality: z.number().int().min(1).max(100).default(85),
  minBytes: z.number().int().min(0).default(1024 * 1024),
});

/**
 * ADR-115: сжатие видео на границе отправки провайдеру.
 *
 * - `maxHeightPx` — предел высоты кадра (ширина — пропорционально);
 * - `bitrateKbps` — целевой битрейт видео, кбит/с;
 * - `audioBitrateKbps` — битрейт звуковой дорожки, кбит/с;
 * - `minBytes` — файл меньше порога не перекодируется (короткие ролики
 *   дешевле отправить как есть).
 */
export const attachmentCompressionVideoSchema = z.object({
  enabled: z.boolean().default(true),
  maxHeightPx: z.number().int().min(144).max(4320).default(720),
  bitrateKbps: z.number().int().min(100).max(50000).default(2000),
  audioBitrateKbps: z.number().int().min(16).max(512).default(96),
  minBytes: z.number().int().min(0).default(8 * 1024 * 1024),
});

/**
 * ADR-115: сжатие аудио на границе отправки провайдеру.
 *
 * `bitrateKbps`/`channels`/`sampleRateHz` — параметры перекодирования в
 * компактный формат; `minBytes` — порог, ниже которого файл отправляется
 * как есть.
 */
export const attachmentCompressionAudioSchema = z.object({
  enabled: z.boolean().default(true),
  bitrateKbps: z.number().int().min(8).max(512).default(64),
  channels: z.number().int().min(1).max(2).default(1),
  sampleRateHz: z.number().int().min(8000).max(48000).default(16000),
  minBytes: z.number().int().min(0).default(4 * 1024 * 1024),
});

/**
 * ADR-115: сжатие вложений по семействам (`attachments.compression`).
 *
 * Мастер-выключатель `enabled` + настройки семейств. Сжатие применяется
 * **только при отправке** провайдеру; в blob и при раздаче через API —
 * оригинал (ADR-115 §«Приватность»). `pdf` не сжимается (текстовый слой
 * провайдеру нужен как есть).
 */
export const attachmentsCompressionSchema = z.object({
  enabled: z.boolean().default(true),
  image: attachmentCompressionImageSchema.prefault({}),
  video: attachmentCompressionVideoSchema.prefault({}),
  audio: attachmentCompressionAudioSchema.prefault({}),
});

/**
 * ADR-115: серверные миниатюры вложений (`attachments.thumbnail`).
 *
 * Миниатюра — производный маленький кадр (JPEG) для UI: показывается до
 * загрузки оригинала, хранится отдельно в blob (`attachments/.thumbs/`) и
 * на оригинальные байты не влияет.
 *
 * - `enabled` — выключатель генерации превью;
 * - `maxWidthPx` — предел ширины миниатюры, px (высота — пропорционально).
 */
export const attachmentsThumbnailSchema = z.object({
  enabled: z.boolean().default(true),
  maxWidthPx: z.number().int().min(64).max(1024).default(512),
});

/**
 * ADR-115 §7: конфигурация вложений сообщений (multipart-загрузка + раздача).
 *
 * - `enabled` — мастер-выключатель вложений: `false` — загрузка и приём
 *   `attachments` в промпте запрещены (`415 attachments_disabled`);
 * - `modalities` — какие семейства MIME разрешены (`image`/`pdf`/`audio`/`video`);
 *   выключенное семейство → `415 UNSUPPORTED_MEDIA_TYPE`;
 * - `maxBytesPerFile` — предел размера одного файла, байт;
 * - `maxFilesPerMessage` — предел числа вложений в одном сообщении;
 * - `maxBytesPerSession` — предел суммарного объёма вложений сессии, байт;
 * - `maxBytesPerMessage` — бюджет вложений, которые **тулы** прикладывают к
 *   текущему ходу (`ToolResult.attachments`, ADR-115 §«Медиа из инструментов»):
 *   суммарный объём одной инъекции. Не задано — дефолт оркестратора (20 МиБ);
 * - `allowedMimePrefixes` — белый список MIME-префиксов (не пустой список —
 *   все префиксы разрешены; список — объектный ключ, остаётся в config.yaml);
 * - `workspaceFallback` — резервный путь хранения вложений в workspace проекта
 *   (когда blob-хранилище недоступно); применяется оркестратором;
 * - `modalityModels` — модели обработки по семействам (ADR-115, aux-модели):
 *   если модель сессии не принимает модальность, вложение обрабатывает
 *   указанная модель, а в диалог попадает текстовый результат. Нет записи —
 *   обработка не настроена (вложение отбрасывается с путём в workspace);
 * - `gcDays` — срок хранения осиротевших объектов (дней; `<= 0` — без
 *   ограничения);
 * - `compression` — сжатие вложений **на границе отправки** провайдеру
 *   (оригинал в blob не меняется): мастер-выключатель и параметры по
 *   семействам `image`/`video`/`audio`;
 * - `thumbnail` — генерация серверных миниатюр для UI (производный JPEG рядом
 *   с оригиналом в blob);
 * - `maxChunkBytes` — размер части при chunked-загрузке (мультичастевой
 *   приём файла без чтения целиком в память), байт;
 * - `maxActiveUploadsPerSession` — предел числа одновременных chunked-загрузок
 *   одной сессии (незавершённые сессии загрузки в `attachments/.uploads/`):
 *   защита от занятия диска незавершёнными загрузками;
 * - `maxActiveUploads` — общий предел числа активных chunked-загрузок инстанса
 *   (включая staging-контур без привязки к сессии).
 */
export const attachmentsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  modalities: attachmentModalitiesSchema.prefault({}),
  maxBytesPerFile: z.number().int().min(1).default(100 * 1024 * 1024),
  maxFilesPerMessage: z.number().int().min(1).default(10),
  maxBytesPerSession: z.number().int().min(1).default(1024 * 1024 * 1024),
  // ADR-115 §«Медиа из инструментов»: бюджет инъекции вложений тулов на ход.
  // `optional` (без дефолта): значение читает оркестратор (fallback 20 МиБ),
  // конфиг-схема остаётся аддитивной для существующих снимков.
  maxBytesPerMessage: z.number().int().min(1).optional(),
  allowedMimePrefixes: z
    .array(z.string().min(1))
    .default(['image/', 'audio/', 'video/', 'application/pdf', 'text/']),
  workspaceFallback: z.boolean().default(true),
  modalityModels: modalityModelsSchema.optional(),
  gcDays: z.number().int().min(0).default(30),
  compression: attachmentsCompressionSchema.prefault({}),
  thumbnail: attachmentsThumbnailSchema.prefault({}),
  /**
   * Предел одной части chunked-загрузки, байт (минимум 1 КиБ). Части
   * декодируются и складываются потоком, поэтому целый файл в память не
   * поднимается; значение задаёт транспортный «шаг» приёма вложений.
   */
  maxChunkBytes: z.number().int().min(1024).default(8 * 1024 * 1024),
  /**
   * Предел числа одновременных chunked-загрузок одной сессии. Незавершённые
   * загрузки живут до TTL (1 ч) и занимают диск, поэтому число сессий загрузки
   * ограничено отдельно от размера файла/квоты сессии.
   */
  maxActiveUploadsPerSession: z.number().int().min(1).default(16),
  /**
   * Общий предел активных chunked-загрузок инстанса — считаются все сессии
   * загрузки на томе `blobs`, включая staging-контур (без `sessionId`).
   */
  maxActiveUploads: z.number().int().min(1).default(256),
  /**
   * Квота **staging**-загрузок на владельца, байт: сколько объектов, ещё не
   * ставших вложениями сообщения (staging-контур `POST /api/v2/attachments`),
   * числится за пользователем/сервис-ключом. `0` — без ограничения.
   *
   * Расход считается по учёту ссылок (`blob_refs`, `ownerKind:'staging'`), а не
   * обходом blob-каталога; привязка объекта к сообщению/прогону освобождает
   * квоту (объект перестаёт быть staging). Превышение → `429 QUOTA_EXCEEDED`.
   */
  maxStagingBytesPerOwner: z.number().int().min(0).default(1024 * 1024 * 1024),
  /**
   * Квота staging-загрузок на владельца, **число объектов** (защита от потока
   * мелких файлов, который байтовая квота почти не ограничивает). `0` — без
   * ограничения. Превышение → `429 QUOTA_EXCEEDED`.
   */
  maxStagingObjectsPerOwner: z.number().int().min(0).default(500),
});

// --- Обновления пакета (ADR-133) ---

/**
 * ADR-133: канал обновлений — значение настройки `updates.channel`.
 *
 * - `auto` (дефолт) — канал выводится из установленной версии: `-beta.` в
 *   `SYNTH_VERSION` ⇒ `beta`, иначе `stable` (файл-маркер не заводится);
 * - `stable`/`beta` — явный override (в т.ч. для смены канала вручную).
 */
export const UPDATE_CHANNEL_CHOICES = ['auto', 'stable', 'beta'] as const;
export type UpdateChannelChoiceSetting = (typeof UPDATE_CHANNEL_CHOICES)[number];

/**
 * ADR-133: секция `updates` — каналы и проверка обновлений.
 *
 * - `check` — автопроверка обновлений в фоне (**по умолчанию выключена**:
 *   офлайн-инстансы не должны шуметь запросами к реестрам);
 * - `channel` — `auto` (по установленной версии) | `stable` | `beta`;
 * - `intervalHours` — TTL успешной проверки, часы (ошибка кэшируется на 1 ч);
 * - `stableRegistry` — реестр стабильного канала (`latest`);
 * - `betaRegistry` — реестр бета-канала (`beta`; Gitea читается без токена,
 *   токен нужен только публикации).
 */
export const updatesConfigSchema = z.object({
  check: z.boolean().default(false),
  channel: z.enum(['auto', 'stable', 'beta']).default('auto'),
  intervalHours: z.number().int().min(1).default(24),
  stableRegistry: z.string().default('https://registry.npmjs.org'),
  betaRegistry: z.string().default('https://git.itphx.ru/api/packages/itphx/npm/'),
});

export type UpdatesConfig = z.infer<typeof updatesConfigSchema>;

// --- Наблюдаемость: Prometheus-метрики (ADR-094) ---

/**
 * ADR-094: конфигурация экспорта метрик.
 * - `enabled` — включает `GET /metrics` и сбор HTTP/процессных метрик
 *   (по умолчанию выключено — контракт «эндпоинта нет, пока не включили»).
 *
 * Bearer-токен в конфиге **не хранится** (инвариант 13): env
 * `SYNTH_METRICS_TOKEN` либо файл `{dataDir}/secrets/metrics-token`.
 * Имя env совпадает с Helm-чартом (`SYNTH_METRICS_ENABLED`).
 */
export const metricsConfigSchema = z.object({
  enabled: z.boolean().default(false),
});

// --- Терминалы (PROP-132) ---

/**
 * PROP-132: конфигурация интерактивных терминалов.
 *
 * - `enabled` — мастер-выключатель терминального контура: `false` — весь
 *   контур `/api/v2/terminals*` отвечает `403 TERMINALS_DISABLED`, живые
 *   терминалы закрываются, новые не создаются.
 *
 * Флаг **необязателен** в схеме намеренно: «не задано в config.yaml» должно
 * отличаться от «явно задано `true`» — по этому различаются источники
 * значения в API (`config` против `default`). Само значение по умолчанию
 * (`enabled: true`) живёт в резолвере ядра (`DEFAULT_TERMINAL_ENABLED`).
 *
 * - `autoRestore` — восстанавливать ли терминалы после рестарта ядра из
 *   снимков (`terminals/<id>/meta.json` + `terminals/<id>/output.txt` в
 *   blob-хранилище, ADR-096/ADR-116): `false` — снимки не поднимаются, их
 *   убирает reaper. По умолчанию `true` (`DEFAULT_TERMINAL_AUTO_RESTORE`).
 *
 * PROP-132 (параметры выполнения): секция описывает не только мастер-флаги, но
 * и **параметры выполнения** терминалов, редактируемые из админки:
 *
 * - `idleMinutes` — простой (минуты) до закрытия терминала; он же TTL
 *   снимков. Границы 30…10080, дефолт `2880` (2 дня);
 * - `maxPerProject` — предел живых терминалов на проект. Границы 1…64,
 *   дефолт `8`;
 * - `maxPerInstance` — предел живых терминалов на инстанс. Границы 1…256,
 *   дефолт `32`;
 * - `shell` — имя программы или абсолютный путь оболочки терминала
 *   (`^[A-Za-z0-9._/+-]{1,200}$`, без пробелов). **Не задано** —
 *   платформенный дефолт (`$SHELL` → `/bin/bash`);
 * - `auditInput` — писать ли `terminal.input` в журнал исполнений команд
 *   (ADR-136). Дефолт `true`.
 *
 * Все поля **необязательны** (без `.default()`): «не задано в config.yaml» ≠
 * «задано значение по умолчанию» — по этому различаются источники значения в
 * API (`config` против `default`). Сами дефолты, границы и нормализация живут в
 * резолвере ядра (`engine/terminal/config.ts`) — единственном источнике истины.
 *
 * Env-оверрайды — `SYNTH_TERMINAL_*` (`ENABLED`, `AUTO_RESTORE`,
 * `IDLE_MINUTES`, `MAX_PER_PROJECT`, `MAX_PER_INSTANCE`, `SHELL`,
 * `AUDIT_INPUT`; общее правило секций, ADR-023).
 */
export const terminalConfigSchema = z.object({
  enabled: z.boolean().optional(),
  autoRestore: z.boolean().optional(),
  idleMinutes: z.number().int().min(30).max(10080).optional(),
  maxPerProject: z.number().int().min(1).max(64).optional(),
  maxPerInstance: z.number().int().min(1).max(256).optional(),
  shell: z
    .string()
    .regex(
      /^[A-Za-z0-9._/+-]{1,200}$/,
      'terminal.shell: ожидается имя программы или абсолютный путь без пробелов (допустимы A-Za-z0-9._/+-), 1…200 символов',
    )
    .optional(),
  auditInput: z.boolean().optional(),
});

/** PROP-132: секция `terminal` — мастер-флаги и параметры выполнения. */
export type TerminalConfig = z.infer<typeof terminalConfigSchema>;

// --- Webhooks (ADR-052, этап II) ---

/**
 * ADR-052 (этап II): конфигурация исходящих webhooks.
 * - `enabled` — мастер-выключатель доставки (по умолчанию выключен);
 * - `maxAttempts` — число HTTP-попыток на доставку (экспоненциальный backoff с джиттером);
 * - `timeoutMs` — таймаут одного HTTP-запроса;
 * - `deliveryRetentionDays` — срок хранения журнала доставок (0 — без ограничения).
 *
 * Политика egress (https/приватные адреса) вынесена в `egress.webhooks`
 * (`mode: 'off'` заменяет удалённый `allowPrivateTargets`).
 */
export const webhooksConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxAttempts: z.number().int().min(1).max(10).default(5),
  timeoutMs: z.number().int().min(1).default(10_000),
  deliveryRetentionDays: z.number().int().min(0).default(30),
});

// --- Слой плагинов (ADR-090) ---

/**
 * Ф7 (ADR-090): форма серверной политики плагинов для гибридного режима —
 * `plugins.hybrid` (конфиг + runtime-настройки).
 *
 * `mode: 'off'` — сервер не ограничивает плагины; `mode: 'allowlist'` —
 * разрешены только плагины из `allow` (пустой список — не разрешён никто).
 */
export const pluginsHybridConfigSchema = z.object({
  mode: z.enum(PLUGIN_HYBRID_MODES).default('off'),
  allow: z.array(z.string().min(1)).default([]),
});

/**
 * ADR-090: конфигурация слоя плагинов (Extension API).
 *
 * - `enabled` — мастер-выключатель Extension API (по умолчанию включён: слой
 *   Ф0–Ф2 ещё не исполняет код плагинов, но политики читаются);
 * - `runtimeInstall` — установка плагинов во время работы инстанса
 *   (`allow`/`deny`; по умолчанию `deny` — в managed установка только
 *   deploy-time);
 * - `trustFloor` — минимальный уровень доверия для **установки и активации**
 *   плагина (по умолчанию `trusted`). Плагин ниже порога **не устанавливается**:
 *   установщик отказывает с `plugin.trust_below_floor` — как и активация
 *   (ADR-090).
 * - `scan` — статический сканер содержимого расширения
 *   (`enabled`/`disabled`; по умолчанию включён);
 * - `allowlist`/`denylist` — списки имён расширений, которым разрешён/
 *   запрещён запуск (пусто — политика не применяется);
 * - `remoteAllowlist` — allow-list расширений для hybrid-контура (Ф7);
 * - `exactHostExceptions` — путь к файлу точных исключений семвер-гейта
 *   (формат файла — открытый вопрос ADR-090);
 * - `promptBlockMaxChars` — бюджет символов **на блок** системного промпта
 *   от плагина (по умолчанию 4000; превышение — обрезка хостом с маркером
 *   усечения, ADR-090);
 * - `executionEnabled` — **главный переключатель исполнения кода плагинов**
 *   (по умолчанию `false`: в Ф1 загрузчик доводит плагин до шага `import` и
 *   останавливается — `plugin.execution_disabled`; в Ф3/Ф4 включает `inline`/
 *   `out-of-process`);
 * - `deployDir` — каталог с бандлами, поставленными **образом/развёртыванием**
 *   (например `/opt/synth/plugins/<name>/` с `synth.pack` + `dist/`). Дефолт —
 *   `/opt/synth/plugins` (конвенциональный путь образа; каталога нет — установки
 *   нет, разбор пустого каталога — no-op). Пустая строка — deploy-time установки
 *   выключены. Ставится при старте инстанса (`PluginRuntime.installDeployPlugins`,
 *   ADR-090, Ф5в). Значение переопределяется config.yaml
 *   или env `SYNTH_PLUGINS_DEPLOY_DIR` (ADR-023: env выше конфига);
 * - `deployTrust` — уровень доверия, с которым ставятся бандлы `deployDir`
 *   (default `trusted`: бандл из образа доверен ровно настолько, насколько
 *   доверен сам образ; при `trustFloor: trusted` (дефолт) установка проходит).
 *   Не выше доверия инстанса: ниже `trustFloor` — установка отклоняется
 *   штатно (`plugin.trust_below_floor`);
 * - `managedReadonly` — management-плагин (из `deployDir`, `lock.source ===
 *   'deploy'`) **нельзя** снять или переустановить через API/CLI (default
 *   `true`; отказ `plugin.managed_readonly`). Действует независимо от режима
 *   инстанса;
 * - `embeddingProvider`/`embeddingModel` — провайдер и модель эмбеддингов для
 *   сервиса фасада `facade.embed` (ADR-090, WP-F). Пусто — сервис не
 *   сконфигурирован (`facade.embed` бросает `plugin.embedding_not_configured`).
 *   Переопределяется config.yaml или env `SYNTH_PLUGINS_EMBEDDING_PROVIDER` /
 *   `SYNTH_PLUGINS_EMBEDDING_MODEL` (ADR-023: env выше конфига);
 * - `registry` — URL npm-реестра, из которого ставятся/обновляются плагины
 *   (дефолт — `https://registry.npmjs.org`); нормализуется (trim, без
 *   завершающего слэша, хост в нижнем регистре). Env `SYNTH_PLUGINS_REGISTRY`;
 * - `trustedRegistries` — список URL реестров, плагины из которых получают
 *   trust-уровень `trusted` (даже если запрошен `community`); дефолт — наш
 *   npm-реестр Gitea `https://git.itphx.ru/api/packages/itphx/npm`.
 *   Env `SYNTH_PLUGINS_TRUSTED_REGISTRIES` (JSON-массив или csv) заменяет
 *   список целиком.
 */

/** URL npm-реестра плагинов: проверка + нормализация (trim/слэш/хост). */
const pluginRegistryUrlSchema = z
  .string()
  .trim()
  .refine((value) => isValidPluginRegistryUrl(value), {
    message: 'Ожидается абсолютный http(s)-URL реестра npm',
  })
  .transform((value) => normalizePluginRegistry(value));

export const pluginsConfigSchema = z.object({
  /** ADR-090: URL npm-реестра плагинов (нормализуется). */
  registry: pluginRegistryUrlSchema.default(DEFAULT_PLUGIN_REGISTRY),
  /** ADR-090: реестры, плагины из которых получают доверие `trusted`. */
  trustedRegistries: z
    .array(pluginRegistryUrlSchema)
    .default([...DEFAULT_PLUGIN_TRUSTED_REGISTRIES]),
  enabled: z.boolean().default(true),
  runtimeInstall: z.enum(['allow', 'deny']).default('deny'),
  trustFloor: catalogTrustLevelSchema.default('trusted'),
  scan: z.enum(['enabled', 'disabled']).default('enabled'),
  allowlist: z.array(z.string().min(1)).default([]),
  denylist: z.array(z.string().min(1)).default([]),
  remoteAllowlist: z.array(z.string().min(1)).default([]),
  exactHostExceptions: z.string().default(''),
  promptBlockMaxChars: z.number().int().positive().default(4000),
  executionEnabled: z.boolean().default(false),
  /**
   * Бюджет времени на один вызов фильтра LLM-вызовов, мс (точка
   * `llmFilters`, ADR-090). Не задан фильтром — берётся это значение;
   * по истечении применяется `failMode` фильтра (`closed` → вызов не уходит,
   * `open` → вызов идёт, факт — в аудите).
   */
  llmFilterTimeoutMs: z.number().int().positive().default(DEFAULT_LLM_FILTER_TIMEOUT_MS),
  /**
   * Ф5в: каталог с бандлами, поставленными образом/развёртыванием. Пусто — не
   * задан (deploy-time установки нет). Каждый подкаталог — бандл
   * (`synth.pack` + `dist/`), ставится при старте инстанса.
   */
  deployDir: z.string().default('/opt/synth/plugins'),
  /**
   * Ф5в: уровень доверия deploy-бандлов (не выше доверия инстанса: ниже
   * `trustFloor` — штатный отказ `plugin.trust_below_floor`).
   */
  deployTrust: catalogTrustLevelSchema.default('trusted'),
  /**
   * Ф5в: management-плагин «неприкосновенен» — снятие/переустановка через
   * API/CLI запрещены (`plugin.managed_readonly`). Управляется развёртыванием.
   */
  managedReadonly: z.boolean().default(true),
  /**
   * ADR-090 (WP-F): провайдер эмбеддингов для сервиса фасада `facade.embed`.
   *
   * Пусто — сервис эмбеддингов **не сконфигурирован**: `facade.embed` есть
   * всегда, но бросает `plugin.embedding_not_configured` (плагин сам решает,
   * деградировать или нет; хост не падает). Плагин может перекрыть провайдера
   * и модель в вызове (`opts.provider`/`opts.model`).
   */
  embeddingProvider: z.string().default(''),
  /**
   * ADR-090 (WP-F): модель эмбеддингов для `facade.embed`.
   *
   * Пусто — берётся дефолтная модель провайдера (`provider.defaultModel`).
   */
  embeddingModel: z.string().default(''),
  /**
   * ADR-160: секция памяти плагинов (`plugins.memory.*`).
   *
   * `defaultProvider` — имя плагина-провайдера памяти по умолчанию: действует
   * для проектов без выбранного `project.memory.provider` и для сессий без
   * проекта; пусто — памяти нет (ни одного провайдера).
   */
  memory: z.object({ defaultProvider: z.string().default('') }).prefault({}),
  /**
   * Ф7: серверная политика плагинов для гибридного режима.
   *
   * - `mode` — `off` (дефолт): сервер **не ограничивает** плагины;
   *   `allowlist`: сервер ограничивает, разрешены только плагины из `allow`
   *   (пустой список при `allowlist` — не разрешён никто);
   * - `allow` — имена плагинов, которым сервер разрешает работать
   *   (релевантно только при `mode: 'allowlist'`).
   *
   * Политика применяется на двух сторонах: локальный core в гибриде сверяется
   * с ней **перед активацией** плагина (Уровень 1, cooperative), а сервер
   * отвергает server-scoped токен плагина, чей `plugin_id` вне списка
   * (Уровень 2, server-scoped токены).
   */
  hybrid: pluginsHybridConfigSchema.prefault({}),
});

// --- Egress-политика (shared формат tools/webhooks/MCP) ---

/** Общий формат политики egress (`mode` + `list` + `exceptions`). */
export const egressPolicySchema = z.object({
  mode: z.enum(EGRESS_POLICY_MODES).default(DEFAULT_EGRESS_TOOLS_POLICY.mode),
  list: z.array(z.string()).default([...DEFAULT_MCP_PRIVATE_CIDRS]),
  exceptions: z.array(z.string()).default([]),
});

/** Политика webhooks: дополнительно `off` (dev — без проверок и без https). */
export const webhooksEgressPolicySchema = z.object({
  mode: z.enum(WEBHOOKS_EGRESS_POLICY_MODES).default(DEFAULT_EGRESS_WEBHOOKS_POLICY.mode),
  list: z.array(z.string()).default([...DEFAULT_MCP_PRIVATE_CIDRS]),
  exceptions: z.array(z.string()).default([]),
});

export const egressLogConfigSchema = z.object({
  enabled: z.boolean().default(DEFAULT_EGRESS_LOG.enabled),
  retentionDays: z.number().int().min(0).default(DEFAULT_EGRESS_LOG.retentionDays),
});

/**
 * `egress` — настраиваемая политика исходящих запросов (tools/webhooks) и
 * журнал внешних запросов. `mcp.networkPolicy` остаётся отдельным ключом, но
 * использует тот же формат (mode `deny|allow` + `exceptions`).
 */
export const egressConfigSchema = z.object({
  tools: egressPolicySchema.prefault({}),
  webhooks: webhooksEgressPolicySchema.prefault({}),
  log: egressLogConfigSchema.prefault({}),
});

// --- Проектные инструкции (ADR-069) ---

/**
 * ADR-069 §3.4/§11: дополнительный источник проектных инструкций.
 * `position` задаёт место в порядке: `before` — перед merged chain, `after` —
 * после. `ttlSec` (только для URL) переопределяет `instructions.fetch.cacheTtlSec`.
 */
export const instructionSourceConfigSchema = z.object({
  kind: z.enum(['path', 'url']),
  value: z.string(),
  position: z.enum(['before', 'after']).default('after'),
  label: z.string().optional(),
  ttlSec: z.number().int().min(0).optional(),
});

/** ADR-069 §4: параметры lazy-догрузки подкаталогов (реализация — Фаза 2). */
export const instructionsLazyConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxAncestors: z.number().int().min(0).default(5),
  /** Кап блока lazy-подкаталогов (runtime-override — `/api/v2/settings/instructions`). */
  maxChars: z.number().int().min(1).default(3_000),
  excludeDirs: z
    .array(z.string())
    .default(['node_modules', '.git', 'vendor', 'dist', 'build', '.next', 'coverage', 'tmp', '.cache']),
});

/**
 * ADR-069 §5.1/§9.1: параметры fetch URL-источников (без фонового таймера —
 * загрузка при старте + TTL-кэш). Реализация fetch — Фаза 2.
 */
export const instructionsFetchConfigSchema = z.object({
  timeoutMs: z.number().int().min(1).default(5_000),
  cacheTtlSec: z.number().int().min(0).default(3_600),
  maxBytes: z.number().int().min(1).default(262_144),
});

/**
 * ADR-069 §5.1/§9.1: конфигурация проектных инструкций (`AGENTS.md` и совместимые).
 * Порядок: `sources` `before` → merged chain (`git root → … → cwd`) → `sources` `after`.
 * Кап — `maxChars` (по умолчанию задан: 10 000); динамика от окна модели — legacy.
 */
export const instructionsConfigSchema = z.object({
  /** Глобальный тумблер автоматической загрузки проектных инструкций. */
  enabled: z.boolean().default(true),
  /** Читать `CLAUDE.md`, если нет основного кандидата (инвертированный disableClaudeCodePrompt). */
  claudeCompat: z.boolean().default(true),
  /** Deprecated `CONTEXT.md` (выключено по умолчанию). */
  contextCompat: z.boolean().default(false),
  /** Доля head при обрезке. */
  headRatio: z.number().min(0).max(1).default(0.7),
  /** Доля tail при обрезке. */
  tailRatio: z.number().min(0).max(1).default(0.2),
  /** Кап merged-цепочки в символах (runtime-override — `/api/v2/settings/instructions`). */
  maxChars: z.number().int().min(1).default(10_000),
  /**
   * Порог предупреждения о суммарном объёме проектных инструкций (баннер в UI).
   * Это **жёсткий лимит**: при превышении контент обрезается. Настройка **только инстанса** —
   * проект её не перекрывает. Дефолт 524288 = 512 KiB.
   */
  totalMaxChars: z.number().int().min(1).default(524_288),
  /** @deprecated Применяется только если `maxChars` не задан; по умолчанию задан. */
  windowRatio: z.number().min(0).max(1).default(0.06),
  /** @deprecated Применяется только если `maxChars` не задан; по умолчанию задан. */
  minChars: z.number().int().min(1).default(20_000),
  /** @deprecated Применяется только если `maxChars` не задан; по умолчанию задан. */
  maxCharsCeiling: z.number().int().min(1).default(500_000),
  lazy: instructionsLazyConfigSchema.prefault({}),
  fetch: instructionsFetchConfigSchema.prefault({}),
  sources: z.array(instructionSourceConfigSchema).default([]),
  /** Проекты (id), где автозагрузка выключена. */
  excludeProjects: z.array(z.string()).default([]),
  /** Не грузить инструкции внутри дерева исходников Synth (install-tree guard, Фаза 2). */
  allowInstallTreeFallback: z.boolean().default(false),
});

// --- Security (IPI protection) ---

export const promptInjectionConfigSchema = z.object({
  /** Глобальный выключатель защиты от Indirect Prompt Injection. */
  enabled: z.boolean().default(true),
  /** Оборачивать tool-контент в [CONTENT | SOURCE: ... | trust: ...] маркеры. */
  wrapContent: z.boolean().default(true),
  /** Режим детекции подозрительных паттернов: flag (пометить), sanitize (заменить), block (заблокировать). */
  mode: z.enum(['flag', 'sanitize', 'block']).default('flag'),
});

export const protectedPathsConfigSchema = z.object({
  /** Глобальный выключатель защиты защищённых путей (сквозная проверка файловых тулов). */
  enabled: z.boolean().default(true),
});

/**
 * ADR-052/O1: installer service-key, провижининг которого делается при старте из
 * конфига/Secret (идемпотентно). `secret` — plaintext-секрет `synth_svc_…`
 * (приходит из env/Secret; in config.yaml держать не рекомендуется). `scopes` —
 * только известные (`serviceScopeSchema`); `roles` не заданы — дефолт хранилища.
 */
export const bootstrapServiceKeySchema = z.object({
  label: z.string().trim().min(1),
  secret: z.string().min(1),
  scopes: z.array(serviceScopeSchema).min(1),
  roles: z.array(globalRoleSchema).optional(),
  description: z.string().optional(),
});

export const bootstrapServiceKeysSchema = z.array(bootstrapServiceKeySchema);

/**
 * ADR-099 (единый механизм доверия TLS/CA): секция `security.tls`.
 *
 * Задаёт доверие для **исходящих** соединений Synth (https-провайдеры, MCP,
 * webhooks, гибридный backend, OIDC, git, загрузка иконок/обновлений):
 * - `caFile` — путь к PEM-файлу с доверенным CA-сертификатом (корпоративный CA);
 * - `caPem` — сам PEM-сертификат (например из Secret) — **взаимоисключающ** с `caFile`;
 * - `certFile`/`keyFile` — клиентский сертификат и ключ (mTLS);
 * - `rejectUnauthorized` — проверять сертификат сервера (по умолчанию `true`).
 *
 * Читать эффективные значения через `resolveTlsConfig`/`resolveTlsTrust` (ADR-023:
 * env > config.yaml > defaults). Пусто — системное доверие (поведение не меняется).
 * Опционально — литеральные `SecurityConfig` без поля валидны.
 */
export const securityTlsConfigSchema = z.object({
  /** Путь к PEM-файлу доверенного CA. Взаимоисключающ с `caPem`. */
  caFile: z.string().optional(),
  /** PEM доверенного CA (приоритетно над файлом; взаимоисключающ с `caFile`). */
  caPem: z.string().optional(),
  /** Путь к PEM-файлу клиентского сертификата (mTLS). */
  certFile: z.string().optional(),
  /** Путь к PEM-файлу приватного ключа клиента (mTLS). */
  keyFile: z.string().optional(),
  /** Проверять сертификат сервера (по умолчанию `true`). */
  rejectUnauthorized: z.boolean().optional(),
});

/**
 * PROP-136: append-only аудит исполнений `execute_shell`/`sandbox_exec`.
 *
 * `enabled` — мастер-выключатель: выключен — журнал не пишется и команда не
 * блокируется; включён — **сбой записи блокирует выполнение** (запись `started`
 * делается до запуска). Профильный дефолт: backend/managed — включён,
 * standalone — выключен. Env:
 * `SYNTH_COMMAND_AUDIT_ENABLED`, `SYNTH_COMMAND_AUDIT_RETENTION_DAYS`
 * (читаются `resolveCommandAuditConfig` в core — приоритет env > config).
 *
 * `path` — путь журнала; пусто → `{dataDir}/audit/commands.jsonl`.
 */
export const commandAuditConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Срок хранения журнала, дней (`prune`); `<= 0` — без ограничения. */
  retentionDays: z.number().int().default(30),
  /** Путь журнала (пусто — `{dataDir}/audit/commands.jsonl`). */
  path: z.string().default(''),
});

export type CommandAuditConfig = z.infer<typeof commandAuditConfigSchema>;

/** PROP-136b: провайдер внешнего чекера команд (`off` — проверки нет). */
export const COMMAND_POLICY_PROVIDERS = ['http', 'opa'] as const;
export type CommandPolicyProviderName = (typeof COMMAND_POLICY_PROVIDERS)[number];

/** Поведение при недоступном чекере команд (PROP-136b). */
export const COMMAND_POLICY_FAIL_MODES = ['closed', 'open'] as const;
export type CommandPolicyFailMode = (typeof COMMAND_POLICY_FAIL_MODES)[number];

/**
 * PROP-136b (слайс 136b-2a): **зеркальный** внешний чекер команд в control
 * plane (`security.commandPolicy`).
 *
 * Точка принуждения — исполнитель (`command-policy.ts` пакета executor:
 * проверка до `spawn`). Здесь — ранний отказ/UX и запись вердикта в аудит
 * исполнений: тот же чекер судит текст команды, но решение **не** является
 * границей безопасности (её нет у control plane — команда исполняется на
 * исполнителе). `enabled: false` (дефолт) — поведение прежнее, провайдер не
 * создаётся.
 *
 * `tokenSecret` — **путь** к файлу bearer-токена (инвариант 13), не значение;
 * читается `readExecutorToken` при первом обращении. `failMode` по умолчанию
 * `open` (standalone), backend/managed поднимает до `closed` профильным
 * дефолтом. `enabled: true` без `url` — ошибка старта (fail-closed).
 *
 * Env (по общему правилу ADR-023, читаются `applyObjectEnvOverrides`):
 * `SYNTH_COMMAND_POLICY_ENABLED`, `_PROVIDER`, `_URL`, `_TOKEN`, `_FAIL_MODE`,
 * `_TIMEOUT_MS`, `_OPA_PATH`.
 */
export const commandPolicyConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.enum(COMMAND_POLICY_PROVIDERS).default('http'),
    /** Адрес чекера (обязателен при `enabled: true`). */
    url: z.string().default(''),
    /** Путь к файлу bearer-токена чекера (не значение). */
    tokenSecret: z.string().default(''),
    failMode: z.enum(COMMAND_POLICY_FAIL_MODES).default('open'),
    /** Таймаут запроса к чекеру, мс. */
    timeoutMs: z.number().int().min(1).default(2_000),
    /** Путь OPA-решения (`provider: opa`). */
    opaPath: z.string().default('/v1/data/synth/exec/decision'),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && cfg.url.trim() === '') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: 'security.commandPolicy.url обязателен при enabled: true (fail-closed)',
      });
    }
  });

export type CommandPolicyConfig = z.infer<typeof commandPolicyConfigSchema>;

/**
 * PROP-145 (фаза 4b): где разрешено **авто-создавать** секреты vault из
 * значений, задетектированных обфускацией LLM Gateway:
 * - `off` (дефолт, решение владельца) — не создавать: значение остаётся в
 *   legacy-карте `obfuscationMap` сессии, как до фазы 4b;
 * - `project` — только в проектный скоуп сессии (сессия без проекта не
 *   создаёт ничего, ADR-040);
 * - `instance` — в instance-скоуп (общий для инстанса; в managed это
 *   привилегированный скоуп, `canUseSecret` отдаёт его только `ADMIN`/`LEAD`).
 */
export const OBFUSCATION_AUTO_CAPTURE_MODES = ['off', 'project', 'instance'] as const;
export type ObfuscationAutoCaptureMode = (typeof OBFUSCATION_AUTO_CAPTURE_MODES)[number];

/** TTL авто-секрета по умолчанию, дней (PROP-145 фаза 4b; `0` — не чистить). */
export const DEFAULT_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS = 30;

/** Лимит авто-секретов на скоуп по умолчанию (PROP-145 фаза 4b). */
export const DEFAULT_OBFUSCATION_AUTO_CAPTURE_LIMIT_PER_SCOPE = 20;

/**
 * PROP-145 (фаза 4b): авто-захват задетектированных значений в vault
 * (`security.obfuscation`).
 *
 * Почему отдельная секция, а не runtime-настройка: это **security**-конфиг
 * (куда и сколько значений инстанс пишет сам, без действия человека), поэтому
 * он живёт в `config.yaml`/env и применяется при старте — как `security.tls`
 * или `security.commandAudit`. Приоритет — общий (ADR-023): env > config.yaml >
 * дефолт (`resolveObfuscationConfig`).
 *
 * `autoCaptureTtlDays` — срок жизни **авто**-записей (у человеческих секретов
 * TTL нет); `autoCaptureLimitPerScope` — сколько авто-записей допустимо в одном
 * скоупе (`instance` либо конкретный проект), чтобы обфускация не превратила
 * vault в свалку. Оба лимита считаются **только** по записям
 * `createdBy === 'system:obfuscation'`.
 */
export const obfuscationConfigSchema = z.object({
  autoCapture: z.enum(OBFUSCATION_AUTO_CAPTURE_MODES).default('off'),
  autoCaptureTtlDays: z
    .number()
    .int()
    .min(0)
    .default(DEFAULT_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS),
  autoCaptureLimitPerScope: z
    .number()
    .int()
    .min(0)
    .default(DEFAULT_OBFUSCATION_AUTO_CAPTURE_LIMIT_PER_SCOPE),
});

export type ObfuscationConfig = z.infer<typeof obfuscationConfigSchema>;

/** Дефолты секции `security.obfuscation` (совпадают со схемой и `defaultConfig`). */
export const DEFAULT_OBFUSCATION_CONFIG: ObfuscationConfig = {
  autoCapture: 'off',
  autoCaptureTtlDays: DEFAULT_OBFUSCATION_AUTO_CAPTURE_TTL_DAYS,
  autoCaptureLimitPerScope: DEFAULT_OBFUSCATION_AUTO_CAPTURE_LIMIT_PER_SCOPE,
};

export const securityConfigSchema = z.object({
  promptInjection: promptInjectionConfigSchema.prefault({}),
  protectedPaths: protectedPathsConfigSchema.prefault({}),
  /**
   * PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
   * Опционально (как `tls`): литеральные `SecurityConfig` без поля валидны,
   * эффективные значения даёт `resolveObfuscationConfig`.
   */
  obfuscation: obfuscationConfigSchema.optional(),
  /** PROP-136: журнал исполнений shell/песочных команд. */
  commandAudit: commandAuditConfigSchema.prefault({}),
  /** PROP-136b: зеркальный внешний чекер команд (опционален; выключен — прежнее поведение). */
  commandPolicy: commandPolicyConfigSchema.prefault({}),
  /** ADR-099: единый механизм доверия TLS/CA для исходящих соединений. */
  tls: securityTlsConfigSchema.optional(),
  /**
   * ADR-076: мастер-ключ для шифрования секретов at-rest (SSH-ключи, AES-256-GCM).
   * Приоритет — env `SYNTH_SECRET_KEY` (читать через `resolveSecretKey`).
   * Пусто — core использует файл `{dataDir}/secrets/master.key`.
   */
  secretKey: z.string().default(''),
  /**
   * ADR-052/O1: installer service-key'и, провижининг которых выполняется
   * идемпотентно при старте (core standalone и backend). Может задаваться
   * JSON-строкой через env `SYNTH_BOOTSTRAP_SERVICE_KEYS` (приоритетнее
   * config.yaml) — так секрет не попадает в файл конфигурации.
   * Опционально (legacy/литеральные SecurityConfig без поля — валидны).
   */
  bootstrapServiceKeys: bootstrapServiceKeysSchema.optional(),
});

// --- Egress-прокси (ADR-099, этапы D1/D2a) ---

/** Тип аутентификации прокси: D2a — только `basic` (NTLM/Negotiate — D3/D4). */
export const PROXY_AUTH_TYPES = ['basic', 'ntlm', 'negotiate'] as const;
export type ProxyAuthType = (typeof PROXY_AUTH_TYPES)[number];

/**
 * Basic-аутентификация прокси (D2a). Пароль **не хранится в config**
 * (инвариант 13): только env `SYNTH_PROXY_PASSWORD` или файл
 * `{dataDir}/secrets/proxy-password`. Username также может быть в userinfo URL.
 */
export const proxyAuthConfigSchema = z.object({
  type: z.enum(PROXY_AUTH_TYPES).default('basic'),
  username: z.string().default(''),
});

/**
 * TLS к **самому прокси** (D2a) — схема как у `security.tls` (ADR-099):
 * `caFile`/`caPem` (взаимоисключающие), `certFile`/`keyFile` (mTLS к прокси),
 * `rejectUnauthorized`. Доверие к цели по-прежнему задаёт `security.tls`.
 */
export const proxyTlsConfigSchema = z.object({
  caFile: z.string().optional(),
  caPem: z.string().optional(),
  certFile: z.string().optional(),
  keyFile: z.string().optional(),
  rejectUnauthorized: z.boolean().optional(),
});

/** Режим маршрутизации прокси: `all` — default для всех, `selected` — только правила. */
export const PROXY_MODES = ['all', 'selected'] as const;
export type ProxyMode = (typeof PROXY_MODES)[number];

/** Имя профиля прокси: lower-case буква, далее `[a-z0-9_-]`, длина 1..32. */
export const PROXY_PROFILE_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export const proxyProfileNameSchema = z
  .string()
  .regex(PROXY_PROFILE_NAME_RE, 'имя профиля: ^[a-z][a-z0-9_-]{0,31}$');

/**
 * Именованный профиль прокси (ADR-099, per-host маршрутизация).
 *
 * Набор URL-полей тот же, что у top-level legacy-конфига (`url` и/или
 * `httpProxy`/`httpsProxy`/`allProxy`); профиль обязан задавать хотя бы один URL
 * (проверяется резолвером). `auth` — только Basic; пароль в config не хранится —
 * env/файл: `SYNTH_PROXY_<PROFILE>_PASSWORD` / `{dataDir}/secrets/proxy/<profile>.password`
 * (для `default` — legacy `SYNTH_PROXY_PASSWORD` / `{dataDir}/secrets/proxy-password`).
 */
export const proxyProfileSchema = z.object({
  label: z.string().optional(),
  url: z.string().optional(),
  httpProxy: z.string().optional(),
  httpsProxy: z.string().optional(),
  allProxy: z.string().optional(),
  auth: proxyAuthConfigSchema.optional(),
  tls: proxyTlsConfigSchema.optional(),
});

/** Действие правила маршрутизации: через прокси либо напрямую. */
export const proxyRuleActionSchema = z.enum(['proxy', 'direct']);

/**
 * Правило маршрутизации по хосту (порядок = приоритет, первое совпадение).
 * `hosts` — exact, `.suffix` (apex+sub), `*.suffix` (sub), `host:port`, IP, CIDR, `*`.
 * `action: direct` несовместим с `profile`.
 */
export const proxyRuleSchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().optional(),
  hosts: z.array(z.string().min(1)).min(1),
  action: proxyRuleActionSchema,
  profile: proxyProfileNameSchema.optional(),
});

/**
 * ADR-099 (D1/D2a): HTTP/HTTPS-прокси единого egress-слоя.
 *
 * - `enabled` — явный выключатель; **не задан** — прокси включается наличием
 *   URL (в т.ч. из стандартных env при `fromEnv`); явный `false` подавляет
 *   стандартные `HTTP_PROXY`/… (прокси не включается «из окружения»);
 * - `url` + `httpProxy`/`httpsProxy`/`allProxy` — URL прокси (`http`/`https`;
 *   userinfo допускается, креды вырезаются в resolved-конфиг; SOCKS5 — D2b);
 * - `auth` — Basic-аутентификация (`username`; пароль — env/файл, не config);
 * - `tls` — TLS/mTLS к самому прокси (`proxyTls`);
 * - `noProxy` — исключения (host, `.suffix`, `*.suffix`, `host:port`, IP, CIDR, `*`);
 * - `fromEnv` — учитывать стандартные `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`;
 * - `fallbackDirect` — явный opt-in: при недоступном прокси идти напрямую (warn);
 * - `connectTimeoutMs` — таймаут соединения с прокси.
 *
 * Эффективные значения — `resolveProxyConfig` (`config/proxy.ts`), приоритет
 * `SYNTH_PROXY_*` > config.yaml > стандартные env > defaults (ADR-023).
 */
export const proxyConfigSchema = z.object({
  enabled: z.boolean().optional(),
  /**
   * Per-host маршрутизация: `all` — `defaultProfile` для всех, кроме `noProxy`
   * (правила могут переопределить); `selected` — только правила, остальное напрямую.
   */
  mode: z.enum(PROXY_MODES).default('all'),
  /** Профиль для `mode: all` и правил без явного `profile` (по умолчанию `default`). */
  defaultProfile: proxyProfileNameSchema.optional(),
  /** Именованные профили. При наличии top-level URL/auth/tls запрещены. */
  profiles: z.record(proxyProfileNameSchema, proxyProfileSchema).optional(),
  /** Правила маршрутизации (первое совпадение). */
  rules: z.array(proxyRuleSchema).optional(),
  url: z.string().optional(),
  httpProxy: z.string().optional(),
  httpsProxy: z.string().optional(),
  allProxy: z.string().optional(),
  auth: proxyAuthConfigSchema.optional(),
  tls: proxyTlsConfigSchema.optional(),
  noProxy: z.array(z.string()).default([]),
  fromEnv: z.boolean().default(true),
  fallbackDirect: z.boolean().default(false),
  connectTimeoutMs: z.number().int().min(1).default(10_000),
});

// --- LLM Gateway (ADR-036) ---

export const llmGatewayRateLimitConfigSchema = z.object({
  userPerMinute: z.number().int().min(1).default(DEFAULT_LLM_GATEWAY_RATE_LIMIT.userPerMinute),
  providerPerMinute: z.number().int().min(1).default(DEFAULT_LLM_GATEWAY_RATE_LIMIT.providerPerMinute),
});

export const llmGatewayAuditConfigSchema = z.object({
  enabled: z.boolean().default(true),
  logPath: z.string().default(''), // по умолчанию {dataDir}/audit/llm-gateway.jsonl
});

export const llmGatewayConfigSchema = z.object({
  /** Глобальный выключатель LLM Gateway (ADR-147: единый дефолт — включён). */
  enabled: z.boolean().default(true),
  /** Режим Input Guard: obfuscate (замена на плейсхолдер) | block (запрос блокируется). */
  inputMode: z.enum(['obfuscate', 'block']).default('obfuscate'),
  /** Полное логирование запросов и ответов LLM (после обфускации) в JSONL. */
  logPayloads: z.boolean().default(false),
  /** Путь к JSONL полного лога; по умолчанию {dataDir}/audit/llm-payloads.jsonl. */
  payloadLogPath: z.string().default(''),
  rateLimit: llmGatewayRateLimitConfigSchema.prefault({}),
  audit: llmGatewayAuditConfigSchema.prefault({}),
});

// --- Router (ADR-034) ---

export const routerContentConfigSchema = z.object({
  coding: z.object({
    provider: z.string().default(''),
    model: z.string().default(''),
  }).prefault({}),
  chat: z.object({
    provider: z.string().default(''),
    model: z.string().default(''),
  }).prefault({}),
  research: z.object({
    provider: z.string().default(''),
    model: z.string().default(''),
  }).prefault({}),
});

export const routerEscalationConfigSchema = z.object({
  enabled: z.boolean().default(true),
  fallbackProvider: z.string().default(''),
  fallbackModel: z.string().default(''),
  maxRetries: z.number().int().min(0).max(3).default(1),
  checks: z.array(z.enum(['min_length', 'constraint', 'self_check'])).default(['min_length', 'constraint']),
  minLength: z.number().int().min(1).default(10),
});

export const routerCostConfigSchema = z.object({
  enabled: z.boolean().default(false),
  cheapProvider: z.string().default(''),
  cheapModel: z.string().default(''),
  expensiveProvider: z.string().default(''),
  expensiveModel: z.string().default(''),
  maxCheapTokens: z.number().int().min(1).default(500),
});

export const routerSubagentConfigSchema = z.object({
  enabled: z.boolean().default(true),
  model: z.string().default(''),
  provider: z.string().default(''),
});

// --- Micro-first (ADR-035) ---

export const microFirstConfigSchema = z.object({
  enabled: z.boolean().default(false),
  confidenceThreshold: z.number().min(0).max(1).default(0.8),
  microLlmProvider: z.string().default(''),
  microLlmModel: z.string().default(''),
  rulesEnabled: z.boolean().default(true),
  embeddingEnabled: z.boolean().default(false),
  embedProvider: z.string().default('ollama'),
  embedModel: z.string().default('local.nomic-embed-text:latest'),
  microLlmEnabled: z.boolean().default(false),
});

export const routerConfigSchema = z.object({
  enabled: z.boolean().default(true),
  strategy: z.enum(['content', 'cost', 'content+cost', 'auto']).default('auto'),
  content: routerContentConfigSchema.prefault({}),
  escalation: routerEscalationConfigSchema.prefault({}),
  cost: routerCostConfigSchema.prefault({}),
  subagent: routerSubagentConfigSchema.prefault({}),
});

// --- Remote (гибридный режим) ---

export const remoteConfigSchema = z.object({
  /** Включён ли гибридный режим: локальный core подключается к удалённому backend. */
  enabled: z.boolean().default(false),
  /** Базовый URL удалённого backend (например https://synth.k3s.itphx.loc). */
  backendUrl: z.string().default(''),
  auth: z
    .object({
      type: z.enum(['device', 'api_key']).default('device'),
      apiKey: z.string().default(''),
      /** OIDC issuer (Keycloak realm), напр. https://keycloak.itphx.loc/realms/synth. Для device flow. */
      issuer: z.string().default(''),
      /** OIDC client_id (public client). Для device flow. */
      clientId: z.string().default(''),
    })
    .prefault({}),
  /** Куда идут LLM-запросы локальных сессий: server (централизация) | local. По умолчанию server. */
  llm: z.enum(['server', 'local']).default('server'),
  worlds: z
    .object({
      local: z.boolean().default(true),
      remote: z.boolean().default(true),
    })
    .prefault({}),
  /** Путь к файлу credentials (пусто → ~/.config/synth/credentials.json). */
  credentialsPath: z.string().default(''),
  timeoutMs: z.number().int().min(1).default(15000),
});

export const synthConfigSchema = z.object({
  server: serverConfigSchema.prefault({}),
  storage: storageConfigSchema.prefault({}),
  execution: executionConfigSchema.prefault({}),
  auth: authConfigSchema.prefault({}),
  llm: llmConfigSchema.prefault({}),
  core: coreConfigSchema.prefault({}),
  runner: runnerConfigSchema.prefault({}),
  ui: uiConfigSchema.prefault({}),
  i18n: i18nConfigSchema.prefault({}),
  logging: loggingConfigSchema.prefault({}),
  tsm: tsmConfigSchema.prefault({}),
  session: sessionConfigSchema.prefault({}),
  context: contextConfigSchema.prefault({}),
  summarization: summarizationConfigSchema.prefault({}),
  mcp: mcpConfigSchema.prefault({}),
  tools: toolsConfigSchema.prefault({}),
  skills: skillsConfigSchema.prefault({}),
  commands: commandsConfigSchema.prefault({}),
  scripts: scriptsConfigSchema.prefault({}),
  events: eventsConfigSchema.prefault({}),
  scheduler: schedulerConfigSchema.prefault({}),
  decision: decisionConfigSchema.prefault({}),
  oauth: oauthConfigSchema.prefault({}),
  analytics: analyticsConfigSchema.prefault({}),
  git: gitConfigSchema.prefault({}),
  ssh: sshConfigSchema.prefault({}),
  questions: questionsConfigSchema.prefault({}),
  background: backgroundConfigSchema.prefault({}),
  recovery: recoveryConfigSchema.prefault({}),
  agents: agentsConfigSchema.prefault({}),
  limits: limitsConfigSchema.prefault({}),
  attachments: attachmentsConfigSchema.prefault({}),
  metrics: metricsConfigSchema.prefault({}),
  // PROP-132: секция `terminal` — мастер-выключатель терминалов. Секция
  // необязательна: отсутствие = «не задано в config.yaml» (дефолт `enabled:
  // true` живёт в резолвере ядра).
  terminal: terminalConfigSchema.optional(),
  updates: updatesConfigSchema.prefault({}),
  authority: authorityConfigSchema.prefault({}),
  plugins: pluginsConfigSchema.prefault({}),
  egress: egressConfigSchema.prefault({}),
  webhooks: webhooksConfigSchema.prefault({}),
  instructions: instructionsConfigSchema.prefault({}),
  router: routerConfigSchema.prefault({}),
  proxy: proxyConfigSchema.prefault({}),
  remote: remoteConfigSchema.prefault({}),
  microFirst: microFirstConfigSchema.prefault({}),
  llmGateway: llmGatewayConfigSchema.prefault({}),
  permission: permissionConfigSchema.prefault({}),
  security: securityConfigSchema.prefault({}),
});

export type ServerConfig = z.infer<typeof serverConfigSchema>;
export type StorageConfig = z.infer<typeof storageConfigSchema>;
/** ADR-097: параметры PostgreSQL-backend (`storage.postgres`). */
export type PostgresStorageConfig = z.infer<typeof postgresStorageConfigSchema>;
/** ADR-077: секция `execution` — топология исполнения. */
export type ExecutionConfig = z.infer<typeof executionConfigSchema>;
/** ADR-077: параметры удалённого исполнителя (`execution.remote`). */
export type ExecutionRemoteConfig = z.infer<typeof executionRemoteConfigSchema>;
export type AuthConfig = z.infer<typeof authConfigSchema>;
export type LLMConfig = z.infer<typeof llmConfigSchema>;
export type CoreConfig = z.infer<typeof coreConfigSchema>;
export type RunnerConfig = z.infer<typeof runnerConfigSchema>;
export type UIConfig = z.infer<typeof uiConfigSchema>;
export type I18nConfig = z.infer<typeof i18nConfigSchema>;
export type LoggingConfig = z.infer<typeof loggingConfigSchema>;
export type TsmConfig = z.infer<typeof tsmConfigSchema>;
export type SessionConfig = z.infer<typeof sessionConfigSchema>;
/** Секция `session.autoTitle` — параметры авто-именования сессии. */
export type AutoTitleConfig = z.infer<typeof autoTitleConfigSchema>;
export type ContextConfigSchema = z.infer<typeof contextConfigSchema>;
export type SummarizationConfig = z.infer<typeof summarizationConfigSchema>;
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
/** ADR-105 (Ф0): привязка MCP-коннектора к внешнему доступу. */
export type McpServerAuth = z.infer<typeof mcpServerAuthSchema>;
export type McpConfig = z.infer<typeof mcpConfigSchema>;
export type ToolsConfig = z.infer<typeof toolsConfigSchema>;
export type ToolsDisabledConfig = z.infer<typeof toolsDisabledConfigSchema>;
export type SkillsConfig = z.infer<typeof skillsConfigSchema>;
export type CommandsConfig = z.infer<typeof commandsConfigSchema>;
/** ADR-126 §5: секция `scripts` (каталоги-источники деклараций скриптов). */
export type ScriptsConfig = z.infer<typeof scriptsConfigSchema>;
export type EventsConfig = z.infer<typeof eventsConfigSchema>;
export type SchedulerConfig = z.infer<typeof schedulerConfigSchema>;
export type DecisionConfig = z.infer<typeof decisionConfigSchema>;
/** ADR-105 (Ф3): описание OAuth-провайдера в конфиге инстанса. */
export type OAuthProviderConfig = z.infer<typeof oauthProviderConfigSchema>;
/** ADR-105 (Ф3): секция `oauth` (каталог провайдеров). */
export type OAuthConfig = z.infer<typeof oauthConfigSchema>;
export type AnalyticsConfig = z.infer<typeof analyticsConfigSchema>;
/** ADR-076: секция `git` (таймауты сетевых git-операций: clone/fetch). */
export type GitConfig = z.infer<typeof gitConfigSchema>;
/** PROP-124: секция `ssh` (режим работы инстанса с SSH-ключами). */
export type SshConfig = z.infer<typeof sshConfigSchema>;
/** Этап 1 roadmap 0.13 (блок 3): секция `questions` (таймаут ответа + retention). */
export type QuestionsConfig = z.infer<typeof questionsConfigSchema>;
/** Этап 1 roadmap 0.13 (блок 4): секция `background` (реестр фоновых прогонов). */
export type BackgroundConfig = z.infer<typeof backgroundConfigSchema>;
/** ADR-149: секция `recovery` (бюджет автовосстановления прерванных ходов). */
export type RecoveryConfig = z.infer<typeof recoveryConfigSchema>;
/** Секция `agents` — предохранители прогонов агентов. */
export type AgentsConfig = z.infer<typeof agentsConfigSchema>;
/** ADR-115: секция `attachments` (лимиты и политика вложений сообщений). */
export type AttachmentModalitiesConfig = z.infer<typeof attachmentModalitiesSchema>;
export type AttachmentsConfig = z.infer<typeof attachmentsConfigSchema>;
/** ADR-115: сжатие изображений (только на границе отправки провайдеру). */
export type AttachmentCompressionImageSettings = z.infer<typeof attachmentCompressionImageSchema>;
/** ADR-115: сжатие видео (только на границе отправки провайдеру). */
export type AttachmentCompressionVideoSettings = z.infer<typeof attachmentCompressionVideoSchema>;
/** ADR-115: сжатие аудио (только на границе отправки провайдеру). */
export type AttachmentCompressionAudioSettings = z.infer<typeof attachmentCompressionAudioSchema>;
/** ADR-115: сжатие вложений по семействам (`attachments.compression`). */
export type AttachmentsCompressionSettings = z.infer<typeof attachmentsCompressionSchema>;
/** ADR-115: серверные миниатюры вложений (`attachments.thumbnail`). */
export type AttachmentsThumbnailSettings = z.infer<typeof attachmentsThumbnailSchema>;
/** ADR-115: ключ семейства вложений (`image`/`pdf`/`audio`/`video`). */
export type AttachmentModality = keyof AttachmentModalitiesConfig;
/**
 * ADR-115: синоним ключа семейства вложений (публичный экспорт).
 *
 * Отдельное имя — чтобы не конфликтовать с `AttachmentModality` из
 * `model-metadata.ts` (модальности модели, включают `text`).
 */
export type AttachmentFamily = AttachmentModality;
/** ADR-115: ссылка на aux-модель обработки модальности. */
export type ModalityModelRef = z.infer<typeof modalityModelRefSchema>;
/** ADR-115: назначения aux-моделей по семействам (нет записи — не настроено). */
export type ModalityModelAssignments = Partial<Record<AttachmentFamily, ModalityModelRef>>;
/** ADR-094: секция `metrics` (`enabled`). */
export type MetricsConfig = z.infer<typeof metricsConfigSchema>;
/** ADR-106 Ф1: секция `authority` (`enabled`/`shadow`). */
export type AuthorityConfig = z.infer<typeof authorityConfigSchema>;
/** ADR-090: секция `plugins` — политики слоя плагинов. */
export type PluginsConfig = z.infer<typeof pluginsConfigSchema>;
export type WebhooksConfig = z.infer<typeof webhooksConfigSchema>;
export type EgressPolicyConfig = z.infer<typeof egressPolicySchema>;
export type WebhooksEgressPolicyConfig = z.infer<typeof webhooksEgressPolicySchema>;
export type EgressLogConfig = z.infer<typeof egressLogConfigSchema>;
export type EgressConfig = z.infer<typeof egressConfigSchema>;
export type InstructionSourceConfig = z.infer<typeof instructionSourceConfigSchema>;
export type InstructionsLazyConfig = z.infer<typeof instructionsLazyConfigSchema>;
export type InstructionsFetchConfig = z.infer<typeof instructionsFetchConfigSchema>;
export type InstructionsConfig = z.infer<typeof instructionsConfigSchema>;
export type RouterContentConfig = z.infer<typeof routerContentConfigSchema>;
export type RouterEscalationConfig = z.infer<typeof routerEscalationConfigSchema>;
export type RouterCostConfig = z.infer<typeof routerCostConfigSchema>;
export type RouterSubagentConfig = z.infer<typeof routerSubagentConfigSchema>;
export type RouterConfig = z.infer<typeof routerConfigSchema>;
export type RemoteConfig = z.infer<typeof remoteConfigSchema>;
/** ADR-099 (D1): секция `proxy` — HTTP/HTTPS-прокси единого egress-слоя. */
export type ProxyConfig = z.infer<typeof proxyConfigSchema>;
/** ADR-099 (D2a): Basic-аутентификация прокси (пароль — env/файл). */
export type ProxyAuthConfig = z.infer<typeof proxyAuthConfigSchema>;
/** ADR-099 (D2a): TLS/mTLS к самому прокси. */
export type ProxyTlsConfig = z.infer<typeof proxyTlsConfigSchema>;
/** ADR-099: именованный профиль прокси (per-host маршрутизация). */
export type ProxyProfileConfig = z.infer<typeof proxyProfileSchema>;
/** ADR-099: правило маршрутизации прокси по хостам. */
export type ProxyRuleConfig = z.infer<typeof proxyRuleSchema>;
export type MicroFirstConfig = z.infer<typeof microFirstConfigSchema>;
export type SynthConfig = z.infer<typeof synthConfigSchema>;
export type PermissionConfig = z.infer<typeof permissionConfigSchema>;
export type PromptInjectionConfig = z.infer<typeof promptInjectionConfigSchema>;
export type ProtectedPathsConfig = z.infer<typeof protectedPathsConfigSchema>;
export type SecurityConfig = z.infer<typeof securityConfigSchema>;
/** ADR-099: секция `security.tls` — доверие TLS/CA исходящих соединений. */
export type SecurityTlsConfig = z.infer<typeof securityTlsConfigSchema>;
export type BootstrapServiceKeyConfig = z.infer<typeof bootstrapServiceKeySchema>;
export type LLMGatewayRateLimitConfig = z.infer<typeof llmGatewayRateLimitConfigSchema>;
export type LLMGatewayAuditConfig = z.infer<typeof llmGatewayAuditConfigSchema>;
export type LLMGatewayConfig = z.infer<typeof llmGatewayConfigSchema>;
