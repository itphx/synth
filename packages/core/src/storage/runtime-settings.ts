import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { atomicWrite, AsyncLock } from '@itphx/synth-shared';
import type { EgressPolicy, EgressPolicyScope, WebhooksEgressPolicy, McpServerToolSettings, LLMGatewayConfig, McpNetworkPolicy, PermissionConfig, PermissionRule, SecurityConfig, ToolsPolicy, ToolsMode, ToolsDisabledConfig, SkillsDisabledRequest, WorkspaceOutsideRootPolicy, SynthConfig, DecisionConfig, ProxyConfig, PluginsConfig, AttachmentsConfig, AttachmentFamily, ModalityModelAssignments, ModalityModelRef, ContextWindowPolicy, ContextDefaults, StickyNotesLimits, InstructionsLimits, ProjectInstructionsSettings, SshMode, ExecutionRuntimeSettings, BudgetsConfig } from '@itphx/synth-shared';
import type { BackgroundConfig, RecoveryConfig } from '@itphx/synth-shared/config';
import { ATTACHMENT_FAMILIES, CONTEXT_WINDOW_POLICIES, DEFAULT_LLM_GATEWAY_RATE_LIMIT, DEFAULT_LLM_FILTER_TIMEOUT_MS, DEFAULT_PLUGIN_REGISTRY, DEFAULT_PLUGIN_TRUSTED_REGISTRIES, normalizePluginRegistry, SSH_MODES } from '@itphx/synth-shared';
import { defaultConfig, parseAttachmentsModalities, parseExecutionRuntimeSettings, DEFAULT_SUBAGENT_MAX_INPUT_TOKENS, DEFAULT_SESSION_OPS_PER_MINUTE, DEFAULT_SESSION_MAX_AGE_MINUTES, SESSION_MAX_AGE_MINUTES_RANGE, DEFAULT_PROMPT_INJECTION_CONFIG, ENV_OVERRIDES, envOverrideName, parseEnvValue } from '@itphx/synth-shared/config';
import type { PromptInjectionRuntimePatch } from '@itphx/synth-shared/config';
import { DEFAULT_ASK_TIMEOUT_MS } from '../engine/permission/derive.js';
import type { SettingsRepository } from './ports/settings-repository.js';

/** Runtime-настройки LLM Gateway, сохраняемые через UI (раздел «Шлюз безопасности»). */
export interface LlmGatewayRuntimeSettings {
  enabled: boolean;
  inputMode: 'obfuscate' | 'block';
  /** Полное логирование запросов/ответов LLM (после обфускации) в JSONL. */
  logPayloads?: boolean;
  rateLimit: {
    userPerMinute: number;
    providerPerMinute: number;
  };
}

/** Runtime-настройки секции «Безопасность», сохраняемые через UI. */
export interface SecurityRuntimeSettings {
  protectedPaths?: {
    enabled: boolean;
  };
  /** Глобальный дефолт таймаута подтверждения ask (мс). Переживает рестарт. */
  askTimeoutMs?: number;
  /**
   * Защита от indirect prompt injection: runtime-патч `enabled`/`mode`
   * (раздел «Безопасность» → «Защита от prompt injection»).
   *
   * Приоритет эффективного значения — **env `SYNTH_SECURITY_PROMPT_INJECTION_*`
   * > runtime > config.yaml > дефолт схемы**; резолвер — `resolvePromptInjection`
   * (`@itphx/synth-shared/config`), env-фиксация — **по полю**. `wrapContent`
   * runtime не управляется (берётся из config.yaml).
   */
  promptInjection?: PromptInjectionRuntimePatch;
}

/**
 * ADR-089: runtime-настройки раздела «События» (админка), сохраняемые через UI.
 * Эффективные значения = `mergeEventsConfig(config.eventsConfig, runtime)`.
 * `dedupStore` намеренно не входит — это deployment-настройка, не runtime.
 */
export interface EventsRuntimeSettings {
  enabled: boolean;
  defaultMode: 'bound' | 'ephemeral';
  ephemeralTtl: string;
  journalRetentionDays: number;
  allowedSources: string[];
  unknownAgentTemplate: 'drop' | 'default-agent';
  /** Глобальный дефолт лимита запросов/мин на API-ключ привязки (0 — без лимита). */
  keyRateLimitPerMinute: number;
  /**
   * ADR-084 × ADR-089: decision-маршрутизация внешних событий (opt-in).
   * `false` — только декларативные правила; `true` — при промахе правил
   * decision-модель выбирает шаблон агента (fail-safe → `defaultMode`).
   */
  decisionRouting: boolean;
  /**
   * ADR-089 (auto-bind): фоллбек Router закрепляет событие с `identity.chatKey`/
   * `threadKey` за новой сессией (`EventBinding mode='bound'`). Влияет только на
   * фоллбек.
   */
  autoBind: boolean;
  /** ADR-089 (auto-bind): шаблон агента auto-bind-сессий (пусто — по умолчанию). */
  autoBindAgentTemplate: string;
  /**
   * ADR-089: маппинг идентичности внешнего отправителя (`identity.chatKey` или
   * `identity.principalId`) на владельца синт-сессии. Применяется при
   * материализации `ephemeral`/`bind`; пусто — владелец не переопределяется.
   */
  identityMap: Record<string, string>;
}

/**
 * ADR-084: runtime-настройки decision-слоя (админка), сохраняемые через UI.
 * Эффективные значения = `mergeDecisionConfig(config.decisionConfig, runtime)`.
 */
export type DecisionRuntimeSettings = Partial<DecisionConfig>;

/**
 * ADR-094: runtime-настройки раздела «Наблюдаемость» (админка).
 * Приоритет эффективного значения: env `SYNTH_METRICS_ENABLED` > runtime >
 * config.yaml `metrics.enabled` > default `false`. Включает/выключает экспорт
 * `GET /metrics` и сбор метрик; применяется при старте процесса
 * (`restartRequired`, если runtime расходится с запущенным процессом).
 */
export interface MetricsRuntimeSettings {
  enabled?: boolean;
}

/**
 * PROP-132: runtime-настройки мастер-выключателя терминалов.
 *
 * Приоритет эффективного значения: env `SYNTH_TERMINAL_ENABLED` > runtime >
 * config.yaml `terminal.enabled` > default `true`. Применяется **сразу**
 * (`TerminalService.setEnabled`): переключение закрывает живые терминалы и
 * запрещает создание новых — рестарт не требуется.
 */
export interface TerminalRuntimeSettings {
  enabled?: boolean;
  /**
   * PROP-132: восстанавливать ли терминалы после рестарта ядра из снимков
   * (`terminals/<id>/*` в blob-хранилище).
   *
   * Приоритет: env `SYNTH_TERMINAL_AUTO_RESTORE` > runtime > config.yaml
   * `terminal.autoRestore` > default `true`. Применяется **сразу**
   * (`TerminalService.setAutoRestore`): снимки либо поднимаются при старте,
   * либо их убирает reaper.
   */
  autoRestore?: boolean;
  /**
   * PROP-132: простой терминала (минуты) до автоматического закрытия; он же
   * TTL снимков (`terminals/<id>/*`).
   *
   * Приоритет: env `SYNTH_TERMINAL_IDLE_MINUTES` > runtime > config.yaml
   * `terminal.idleMinutes` > default `2880` (2 дня). Вне диапазона 30…10080
   * значение игнорируется резолвером (остаётся следующий по приоритету слой).
   * Применяется **сразу**: idle-reaper читает значение на каждом тике.
   */
  idleMinutes?: number;
  /**
   * PROP-132: предел **живых** терминалов на проект.
   *
   * Приоритет: env `SYNTH_TERMINAL_MAX_PER_PROJECT` > runtime > config.yaml
   * `terminal.maxPerProject` > default `8`. Границы 1…64 (вне диапазона
   * значение отбрасывается резолвером); нарушение лимита при открытии —
   * `TERMINAL_LIMIT` (409).
   */
  maxPerProject?: number;
  /**
   * PROP-132: предел **живых** терминалов на инстанс.
   *
   * Приоритет: env `SYNTH_TERMINAL_MAX_PER_INSTANCE` > runtime > config.yaml
   * `terminal.maxPerInstance` > default `32`. Границы 1…256 (вне диапазона
   * значение отбрасывается резолвером); нарушение — `TERMINAL_LIMIT` (409).
   */
  maxPerInstance?: number;
  /**
   * PROP-132: оболочка терминала — имя программы или абсолютный путь
   * (`^[A-Za-z0-9._/+-]{1,200}$`, без пробелов).
   *
   * Приоритет: env `SYNTH_TERMINAL_SHELL` > runtime > config.yaml
   * `terminal.shell` > default `null` (платформенный дефолт: `$SHELL` →
   * `/bin/bash`). `null`/пустая строка явно означают «платформенный дефолт»
   * (сброс настройки), невалидный паттерн игнорируется резолвером.
   */
  shell?: string | null;
  /**
   * PROP-132: писать ли `terminal.input` в журнал исполнений команд
   * (ADR-136, только метаданные).
   *
   * Приоритет: env `SYNTH_TERMINAL_AUDIT_INPUT` > runtime > config.yaml
   * `terminal.auditInput` > default `true`. `false` — ввод не журналируется
   * (метрика `synth_terminal_bytes_total{op="input"}` считается всегда).
   */
  auditInput?: boolean;
}

/**
 * ADR-133: runtime-настройки проверки обновлений (админка).
 *
 * Приоритет эффективного значения: env `SYNTH_UPDATES_CHECK` > runtime
 * (`settings.json`/PG) > config.yaml `updates.check` > default `false`.
 * Применяется **сразу**: планировщик перечитывает значение на каждом тике,
 * поэтому тумблер работает без рестарта.
 */
export interface UpdatesRuntimeSettings {
  check?: boolean;
}

/** Источник эффективного значения `updates.check`. */
export type UpdatesCheckSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга `updates.check` (env > runtime > config > default). */
export interface ResolvedUpdatesCheck {
  check: boolean;
  source: UpdatesCheckSource;
  /** Значение задано через env: runtime его не перекрывает. */
  envLocked: boolean;
}

/** Env-имя автопроверки обновлений (ADR-023/ADR-133). */
export const UPDATES_CHECK_ENV = 'SYNTH_UPDATES_CHECK';

/**
 * Разбор env-флага `SYNTH_UPDATES_CHECK` (`true`/`1`, `false`/`0`);
 * пусто/невалидно — «не задано».
 */
export function parseUpdatesCheckEnv(env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const raw = env[UPDATES_CHECK_ENV];
  if (raw === undefined || raw === '') return undefined;
  const value = raw.toLowerCase();
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return undefined;
}

/**
 * Эффективный флаг автопроверки обновлений — приоритет
 * **env > runtime > config.yaml > default (`false`)**.
 *
 * Функция чистая: планировщик читает её на каждом тике, поэтому переключение
 * тумблера в UI применяется без рестарта.
 */
export function resolveUpdatesCheck(
  configCheck?: boolean,
  runtimeCheck?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedUpdatesCheck {
  const envValue = parseUpdatesCheckEnv(env);
  if (envValue !== undefined) return { check: envValue, source: 'env', envLocked: true };
  if (runtimeCheck !== undefined) return { check: runtimeCheck, source: 'runtime', envLocked: false };
  if (configCheck === true) return { check: true, source: 'config', envLocked: false };
  return { check: false, source: 'default', envLocked: false };
}

/**
 * ADR-090 / ADR-023: runtime-настройки секции `plugins` (слой плагинов),
 * сохраняемые через UI. Состав ключей — ровно `pluginsConfigSchema`
 * (`@itphx/synth-shared/config`): политики (`enabled`/`runtimeInstall`/
 * `trustFloor`/`scan`/`executionEnabled`), списки имён (`allowlist`/`denylist`/
 * `remoteAllowlist`), путь файла исключений семвер-гейта и бюджет блока
 * промпта.
 *
 * Эффективные значения = `mergePluginsConfig(config.plugins, runtime)`
 * (приоритет runtime > config > defaults).
 */
export interface PluginsRuntimeSettings {
  /** ADR-090: URL npm-реестра плагинов (нормализуется; дефолт — registry.npmjs.org). */
  registry?: string;
  /** ADR-090: реестры, плагины из которых получают trust-уровень `trusted`. */
  trustedRegistries?: string[];
  enabled?: boolean;
  runtimeInstall?: 'allow' | 'deny';
  trustFloor?: PluginsConfig['trustFloor'];
  scan?: 'enabled' | 'disabled';
  allowlist?: string[];
  denylist?: string[];
  remoteAllowlist?: string[];
  exactHostExceptions?: string;
  promptBlockMaxChars?: number;
  /**
   * ADR-090 Ф1: переключатель исполнения кода плагинов (по умолчанию `false`).
   * `false` — загрузчик доводит плагин до шага `import` и останавливается
   * (`plugin.execution_disabled`).
   */
  executionEnabled?: boolean;
  /**
   * ADR-090 Ф3б: бюджет времени на один вызов фильтра LLM-вызовов, мс
   * (точка `llmFilters`).
   */
  llmFilterTimeoutMs?: number;
  /**
   * ADR-090 Ф5в: каталог бандлов, поставленных образом/PVC (deploy-time).
   * Пусто — не задан. Runtime-override действует после рестарта (рантайм
   * плагинов собирается при старте, инвариант 24).
   */
  deployDir?: string;
  /** ADR-090 Ф5в: доверие deploy-бандлов (`plugin.trust_below_floor` при ниже порога). */
  deployTrust?: PluginsConfig['deployTrust'];
  /** ADR-090 Ф5в: management-плагин нельзя снять/переустановить через API/CLI. */
  managedReadonly?: boolean;
  /**
   * ADR-090 (WP-F): провайдер эмбеддингов для `facade.embed`.
   *
   * Пусто — сервис эмбеддингов не сконфигурирован (вызов бросает
   * `plugin.embedding_not_configured`).
   */
  embeddingProvider?: string;
  /**
   * ADR-090 (WP-F): модель эмбеддингов для `facade.embed`.
   *
   * Пусто — берётся дефолтная модель провайдера.
   */
  embeddingModel?: string;
  /**
   * ADR-090 Ф7: серверная политика плагинов для гибридного режима.
   *
   * `mode` — `off` (сервер не ограничивает) | `allowlist` (разрешены только
   * плагины из `allow`); `allow` — имена разрешённых плагинов.
   */
  hybrid?: {
    mode?: PluginsConfig['hybrid']['mode'];
    allow?: string[];
  };
}

/**
 * ADR-115: полная эффективная секция вложений сообщений — ровно схема
 * `attachmentsConfigSchema` (`enabled`, `modalities`, лимиты, префиксы,
 * `workspaceFallback`, `modalityModels`, `gcDays`).
 */
export type AttachmentsSettings = AttachmentsConfig;

/**
 * ADR-115: runtime-патч назначений aux-моделей по семействам.
 *
 * `null` — **удалить** запись семейства (в `config.yaml` `null` недопустим,
 * поэтому тип шире, чем `AttachmentsSettings['modalityModels']`); `undefined`
 * (ключа нет) — база сохраняется; объект — заменяет запись семейства. Именно
 * так `PUT /api/v2/settings/attachments` кодирует удаление:
 * `{attachments: {modalityModels: {image: null}}}`.
 */
export type ModalityModelsRuntimePatch = Partial<Record<AttachmentFamily, ModalityModelRef | null>>;

/**
 * ADR-115: runtime-патч сжатия вложений (`attachments.compression`).
 *
 * Вложенные семейства — **частичные**: `PUT` присылает только изменённые
 * поля (например `{image: {maxSidePx: 1600}}`), остальное берётся из базы
 * (config.yaml → дефолт схемы). Замена семейства целиком не предполагается —
 * иначе UI пришлось бы присылать все поля, а конфиг терял бы значения.
 */
export interface CompressionRuntimePatch {
  enabled?: boolean;
  image?: Partial<AttachmentsSettings['compression']['image']>;
  video?: Partial<AttachmentsSettings['compression']['video']>;
  audio?: Partial<AttachmentsSettings['compression']['audio']>;
}

/** ADR-115: runtime-патч миниатюр вложений (`attachments.thumbnail`). */
export interface ThumbnailRuntimePatch {
  enabled?: boolean;
  maxWidthPx?: number;
}

/**
 * ADR-115: runtime-патч секции `attachments`.
 *
 * Отличается от `Partial<AttachmentsSettings>` двумя полями:
 * - `modalityModels` — допускает `null` (удаление записи семейства);
 * - `compression`/`thumbnail` — **частичные** вложенные патчи (мержатся по
 *   полям и семействам, а не заменяют объект целиком).
 */
export type AttachmentsRuntimeSettings = Omit<
  Partial<AttachmentsSettings>,
  'modalityModels' | 'compression' | 'thumbnail'
> & {
  modalityModels?: ModalityModelsRuntimePatch;
  compression?: CompressionRuntimePatch;
  thumbnail?: ThumbnailRuntimePatch;
};

/**
 * ADR-115: вход секции `attachments` из `config.yaml`.
 *
 * В отличие от `Partial<AttachmentsConfig>` вложенные объекты тоже частичные
 * (`compression.image` можно задать одним полем): Zod-схема принимает частичный
 * YAML и сама дозаполняет дефолты, поэтому тип не должен требовать полного
 * семейства. Полный `AttachmentsConfig` этому типу присваивается.
 */
export type AttachmentsConfigInput = Omit<
  Partial<AttachmentsSettings>,
  'modalities' | 'compression' | 'thumbnail'
> & {
  modalities?: Partial<AttachmentsSettings['modalities']>;
  compression?: CompressionRuntimePatch;
  thumbnail?: ThumbnailRuntimePatch;
};

/** Источник эффективного значения настроек вложений (приоритет убывает). */
export type AttachmentsSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга секции `attachments` (env > runtime > config > defaults). */
export interface ResolvedAttachmentsSettings {
  /** Эффективные значения — их читает сервис вложений, промпт и pruner. */
  effective: AttachmentsSettings;
  /** Источник эффективного значения. */
  source: AttachmentsSource;
  /** Поля (camelCase), заданные через env: runtime их не перекрывает. */
  envLocked: string[];
}

/** Источник эффективного значения политики контекстного окна. */
export type ContextWindowSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга `context.windowPolicy` (env > runtime > config > default). */
export interface ResolvedContextWindowPolicy {
  value: ContextWindowPolicy;
  source: ContextWindowSource;
  /** Политика задана через env: runtime её не перекрывает. */
  envLocked: boolean;
}

/** Env-имя политики контекстного окна (ADR-023). */
export const CONTEXT_WINDOW_POLICY_ENV = 'SYNTH_CONTEXT_WINDOW_POLICY';

/** Канонические значения политики (для валидации env/API). */
export const CONTEXT_WINDOW_POLICY_VALUES = CONTEXT_WINDOW_POLICIES;

/** Значение политики по умолчанию (совпадает с дефолтом схемы). */
export const DEFAULT_CONTEXT_WINDOW_POLICY: ContextWindowPolicy = 'warn';

/** Прочитать политику из env (невалидное — warn + игнор, fail-soft). */
function readContextWindowPolicyEnv(env: NodeJS.ProcessEnv): ContextWindowPolicy | undefined {
  const raw = env[CONTEXT_WINDOW_POLICY_ENV];
  if (raw === undefined || raw === '') return undefined;
  if ((CONTEXT_WINDOW_POLICY_VALUES as readonly string[]).includes(raw)) {
    return raw as ContextWindowPolicy;
  }
  console.warn(
    `[config] невалидное значение ${CONTEXT_WINDOW_POLICY_ENV}="${raw}" (ожидается ${CONTEXT_WINDOW_POLICY_VALUES.join('|')}) — игнорируется`,
  );
  return undefined;
}

/**
 * Эффективная политика контекстного окна — приоритет
 * **env > runtime > config.yaml > default**.
 *
 * Функция чистая (без I/O): оркестратор читает её перед **каждым** LLM-вызовом,
 * поэтому runtime-изменение из админки применяется без рестарта.
 */
export function resolveContextWindowPolicy(
  configValue?: ContextWindowPolicy,
  runtimeValue?: ContextWindowPolicy,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedContextWindowPolicy {
  const envValue = readContextWindowPolicyEnv(env);
  if (envValue) return { value: envValue, source: 'env', envLocked: true };
  if (runtimeValue) return { value: runtimeValue, source: 'runtime', envLocked: false };
  if (configValue) return { value: configValue, source: 'config', envLocked: false };
  return { value: DEFAULT_CONTEXT_WINDOW_POLICY, source: 'default', envLocked: false };
}

/**
 * Живое состояние политики контекстного окна процесса (ADR-023).
 *
 * Хранит runtime-значение в памяти (инициализируется из `settings.json`/PG при
 * старте, обновляется роутом `/api/v2/settings/context-window`). Резолвер
 * синхронный — его читает оркестратор перед каждым LLM-вызовом.
 */
export interface LiveContextWindowPolicy {
  getRuntime(): ContextWindowPolicy | undefined;
  setRuntime(next: ContextWindowPolicy | undefined): void;
  resolve(): ResolvedContextWindowPolicy;
  getPolicy(): ContextWindowPolicy;
}

/** Собрать живое состояние политики контекстного окна. */
export function createLiveContextWindowPolicy(params: {
  config?: ContextWindowPolicy;
  runtime?: ContextWindowPolicy;
  env?: NodeJS.ProcessEnv;
}): LiveContextWindowPolicy {
  let runtime = params.runtime;
  const env = params.env ?? process.env;
  const resolve = (): ResolvedContextWindowPolicy =>
    resolveContextWindowPolicy(params.config, runtime, env);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? undefined;
    },
    resolve,
    getPolicy: () => resolve().value,
  };
}

/**
 * Источник эффективного значения `agents.subagentMaxInputTokens`.
 */
export type SubagentMaxInputTokensSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга `agents.subagentMaxInputTokens` (env > runtime > config > default). */
export interface ResolvedSubagentMaxInputTokens {
  value: number;
  source: SubagentMaxInputTokensSource;
  /** Значение задано через env: runtime его не перекрывает. */
  envLocked: boolean;
}

/** Env-имя предохранителя объёма промпта саб-агента (ADR-023). */
export const SUBAGENT_MAX_INPUT_TOKENS_ENV = 'SYNTH_AGENTS_SUBAGENT_MAX_INPUT_TOKENS';

/** Прочитать значение из env (целое ≥ 0; невалидное — warn + игнор, fail-soft). */
function readSubagentMaxInputTokensEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[SUBAGENT_MAX_INPUT_TOKENS_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 0) return value;
  console.warn(
    `[config] невалидное значение ${SUBAGENT_MAX_INPUT_TOKENS_ENV}="${raw}" (ожидается целое ≥ 0) — игнорируется`,
  );
  return undefined;
}

/**
 * Эффективный предохранитель объёма промпта саб-агента — приоритет
 * **env > runtime > config.yaml > default (0)**.
 *
 * Функция чистая: оркестратор читает резолвер при сборке `task` extra, поэтому
 * runtime-изменение из админки применяется к следующим прогонам без рестарта.
 */
export function resolveSubagentMaxInputTokens(
  configValue?: number,
  runtimeValue?: number,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSubagentMaxInputTokens {
  const envValue = readSubagentMaxInputTokensEnv(env);
  if (envValue !== undefined) return { value: envValue, source: 'env', envLocked: true };
  if (runtimeValue !== undefined) return { value: runtimeValue, source: 'runtime', envLocked: false };
  if (configValue !== undefined) return { value: configValue, source: 'config', envLocked: false };
  return { value: DEFAULT_SUBAGENT_MAX_INPUT_TOKENS, source: 'default', envLocked: false };
}

/** Живое состояние предохранителя (runtime-значение + резолвер). */
export interface LiveSubagentMaxInputTokens {
  getRuntime(): number | undefined;
  setRuntime(next: number | undefined): void;
  resolve(): ResolvedSubagentMaxInputTokens;
  getValue(): number;
}

/** Собрать живое состояние предохранителя бюджета промпта саб-агента. */
export function createLiveSubagentMaxInputTokens(params: {
  config?: number;
  runtime?: number;
  env?: NodeJS.ProcessEnv;
}): LiveSubagentMaxInputTokens {
  let runtime = params.runtime;
  const env = params.env ?? process.env;
  const resolve = (): ResolvedSubagentMaxInputTokens =>
    resolveSubagentMaxInputTokens(params.config, runtime, env);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? undefined;
    },
    resolve,
    getValue: () => resolve().value,
  };
}

/**
 * Источник эффективного значения `limits.sessionOpsPerMinute`.
 */
export type SessionOpsPerMinuteSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга `limits.sessionOpsPerMinute` (env > runtime > config > default). */
export interface ResolvedSessionOpsPerMinute {
  value: number;
  source: SessionOpsPerMinuteSource;
  /** Значение задано через env: runtime его не перекрывает. */
  envLocked: boolean;
}

/** Env-имя лимита тяжёлых операций с сессиями (ADR-023). */
export const SESSION_OPS_PER_MINUTE_ENV = 'SYNTH_LIMITS_SESSION_OPS_PER_MINUTE';

/** Прочитать значение из env (целое ≥ 0; невалидное — warn + игнор, fail-soft). */
function readSessionOpsPerMinuteEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[SESSION_OPS_PER_MINUTE_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 0) return value;
  console.warn(
    `[config] невалидное значение ${SESSION_OPS_PER_MINUTE_ENV}="${raw}" (ожидается целое ≥ 0) — игнорируется`,
  );
  return undefined;
}

/**
 * Эффективный лимит тяжёлых операций с сессиями (import/export/fork/merge)
 * в минуту на креду — приоритет **env > runtime > config.yaml > default (10)**.
 *
 * **«Задано явно» vs «дефолт».** Схема конфига префилит дефолт
 * (`limitsConfigSchema.prefault({})` → 10), поэтому на чистом инстансе
 * `configValue` уже равен `DEFAULT_SESSION_OPS_PER_MINUTE` — хотя в `config.yaml`
 * значения нет. Чтобы ветка `source:'default'` была достижима (UI-бейдж
 * «по умолчанию»), значение, равное дефолту, трактуется как «не задано» и
 * отдаётся с `source:'default'`. Следствие: явное значение в `config.yaml`,
 * равное дефолту, неотличимо от его отсутствия — осознанное упрощение
 * (эффективное значение одно и то же — 10). На `value`/`envLocked` правило
 * не влияет: `0` (без лимита) явно отлично от дефолта и остаётся `config`.
 *
 * Функция чистая: лимитер вызывает её на каждый запрос, поэтому runtime-
 * изменение из админки применяется без рестарта. `0` — без ограничения.
 */
export function resolveSessionOpsPerMinute(
  configValue?: number,
  runtimeValue?: number,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSessionOpsPerMinute {
  const envValue = readSessionOpsPerMinuteEnv(env);
  if (envValue !== undefined) return { value: envValue, source: 'env', envLocked: true };
  if (runtimeValue !== undefined) return { value: runtimeValue, source: 'runtime', envLocked: false };
  // Значение конфига, равное дефолту схемы, считается «не заданным» (см. выше).
  if (configValue !== undefined && configValue !== DEFAULT_SESSION_OPS_PER_MINUTE) {
    return { value: configValue, source: 'config', envLocked: false };
  }
  return { value: DEFAULT_SESSION_OPS_PER_MINUTE, source: 'default', envLocked: false };
}

/** Живое состояние лимита тяжёлых операций (runtime-значение + резолвер). */
export interface LiveSessionOpsPerMinute {
  getRuntime(): number | undefined;
  setRuntime(next: number | undefined): void;
  resolve(): ResolvedSessionOpsPerMinute;
  getValue(): number;
}

/** Собрать живое состояние лимита тяжёлых операций с сессиями. */
export function createLiveSessionOpsPerMinute(params: {
  config?: number;
  runtime?: number;
  env?: NodeJS.ProcessEnv;
}): LiveSessionOpsPerMinute {
  let runtime = params.runtime;
  const env = params.env ?? process.env;
  const resolve = (): ResolvedSessionOpsPerMinute =>
    resolveSessionOpsPerMinute(params.config, runtime, env);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? undefined;
    },
    resolve,
    getValue: () => resolve().value,
  };
}

// ---------------------------------------------------------------------------
// Время жизни cookie-сессии (`auth.sessionMaxAgeMinutes`)
// ---------------------------------------------------------------------------

/**
 * Runtime-секция `auth` — часть конфига `auth`, управляемая из UI.
 *
 * Сейчас в секции одно поле — TTL cookie-сессии (минуты). Секция admin-owned:
 * меняется только через `GET/PUT/DELETE /api/v2/settings/auth` (ADMIN в
 * managed, `requireAuth` в standalone).
 *
 * Применяется **сразу** (`restartRequired: false`): cookie выдаётся с текущим
 * TTL на каждый логин. К уже выданным сессиям тот же TTL применяется по
 * проверке возраста (`iat`) против **текущего** значения — сокращение TTL
 * истекает их сразу, рост не продлевает (B1).
 */
export interface AuthRuntimeSettings {
  /** Время жизни cookie-сессии, минут (1 … 525600). */
  sessionMaxAgeMinutes?: number;
}

/** Источник эффективного значения `auth.sessionMaxAgeMinutes`. */
export type SessionMaxAgeSource = 'env' | 'runtime' | 'config' | 'default';

/**
 * Результат резолвинга `auth.sessionMaxAgeMinutes`
 * (env > runtime > config > default). `value` — в **минутах**.
 */
export interface ResolvedSessionMaxAge {
  value: number;
  source: SessionMaxAgeSource;
  /** Значение задано через env: runtime его не перекрывает. */
  envLocked: boolean;
}

/** Env-имя TTL cookie-сессии (минуты, ADR-023). */
export const SESSION_MAX_AGE_MINUTES_ENV = 'SYNTH_AUTH_SESSION_MAX_AGE_MINUTES';

/**
 * Прочитать TTL из env (целое в границах 1 … 525600).
 *
 * Невалидное значение — `warn` + игнор (fail-soft, как у остальных env-слоёв:
 * опечатка не должна превращать сессию в бессрочную или в нулевую).
 */
function readSessionMaxAgeEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[SESSION_MAX_AGE_MINUTES_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (
    Number.isInteger(value) &&
    value >= SESSION_MAX_AGE_MINUTES_RANGE.min &&
    value <= SESSION_MAX_AGE_MINUTES_RANGE.max
  ) {
    return value;
  }
  console.warn(
    `[config] невалидное значение ${SESSION_MAX_AGE_MINUTES_ENV}="${raw}" ` +
      `(ожидается целое ${SESSION_MAX_AGE_MINUTES_RANGE.min}…${SESSION_MAX_AGE_MINUTES_RANGE.max}, минуты) — игнорируется`,
  );
  return undefined;
}

/**
 * Эффективный TTL cookie-сессии (минуты) — приоритет
 * **env > runtime > config.yaml > default (1440)**.
 *
 * **«Задано явно» vs «дефолт».** Схема конфига префилит дефолт
 * (`authConfigSchema` → 1440), поэтому на чистом инстансе `configValue` уже
 * равен `DEFAULT_SESSION_MAX_AGE_MINUTES` — хотя в `config.yaml` значения нет.
 * Чтобы ветка `source:'default'` была достижима (UI-бейдж «по умолчанию»),
 * значение, равное дефолту, трактуется как «не задано» (тот же приём, что у
 * `resolveSessionOpsPerMinute`). На `value`/`envLocked` правило не влияет.
 *
 * Функция чистая: потребители (cookie-сеттеры standalone/managed) вызывают её
 * на каждую выдачу cookie, поэтому runtime-правка из админки применяется без
 * рестарта.
 */
export function resolveSessionMaxAge(
  configValue?: number,
  runtimeValue?: number,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSessionMaxAge {
  const envValue = readSessionMaxAgeEnv(env);
  if (envValue !== undefined) return { value: envValue, source: 'env', envLocked: true };
  if (runtimeValue !== undefined) return { value: runtimeValue, source: 'runtime', envLocked: false };
  // Значение конфига, равное дефолту схемы, считается «не заданным» (см. выше).
  if (configValue !== undefined && configValue !== DEFAULT_SESSION_MAX_AGE_MINUTES) {
    return { value: configValue, source: 'config', envLocked: false };
  }
  return { value: DEFAULT_SESSION_MAX_AGE_MINUTES, source: 'default', envLocked: false };
}

/**
 * Живое состояние TTL cookie-сессии: runtime-значение + резолвер.
 *
 * Один экземпляр на процесс: его читают cookie-сеттеры аутентификации (standalone
 * `auth/local.ts`, managed `auth/middleware.ts`) и роут `/api/v2/settings/auth`
 * (через `setRuntime`).
 */
export interface LiveSessionMaxAge {
  getRuntime(): number | undefined;
  setRuntime(next: number | undefined): void;
  resolve(): ResolvedSessionMaxAge;
  /** Эффективный TTL в минутах. */
  getMinutes(): number;
  /** Эффективный TTL в секундах (значение `Max-Age` cookie). */
  getSeconds(): number;
}

/** Собрать живое состояние TTL cookie-сессии. */
export function createLiveSessionMaxAge(params: {
  config?: number;
  runtime?: number;
  env?: NodeJS.ProcessEnv;
}): LiveSessionMaxAge {
  let runtime = params.runtime;
  const env = params.env ?? process.env;
  const resolve = (): ResolvedSessionMaxAge => resolveSessionMaxAge(params.config, runtime, env);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? undefined;
    },
    resolve,
    getMinutes: () => resolve().value,
    getSeconds: () => resolve().value * 60,
  };
}

/**
 * Этап 1 roadmap 0.13 (блок 4): runtime-патч секции `background` (реестр
 * фоновых прогонов), сохраняемый через админку.
 *
 * Состав — ровно шесть полей `backgroundConfigSchema`: мастер-выключатель,
 * три лимита одновременных прогонов, предел лога и срок хранения. Все поля
 * необязательны: `PUT /api/v2/settings/background` присылает только изменённые
 * (частичный патч), остальное берётся из слоёв ниже.
 *
 * Применяется **сразу**: сервисы реестра/процессов и pruner'ы читают резолвер
 * на каждый вызов/тик — рестарт не нужен.
 */
export interface BackgroundRuntimeSettings {
  /** Мастер-выключатель фоновой работы (тулы `task`/`execute_shell`). */
  enabled?: boolean;
  /** Максимум одновременно идущих фоновых саб-агентов на родительскую сессию. */
  maxSubagentsPerSession?: number;
  /** Максимум одновременно идущих фоновых шелл-процессов на сессию-владельца. */
  maxProcessesPerSession?: number;
  /** Максимум одновременно идущих прогонов любого вида на сессию-владельца. */
  maxRunsPerSession?: number;
  /** Предел размера лога фонового процесса, байт (`0` — без ограничения). */
  logMaxBytes?: number;
  /** Срок хранения терминальных записей реестра, дни (`<= 0` — без ограничения). */
  retentionDays?: number;
}

/** Поле (camelCase) секции `background`. */
export type BackgroundSettingsField = keyof BackgroundRuntimeSettings;

/** Источник эффективного значения поля секции `background`. */
export type BackgroundSettingsSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга секции `background` (env > runtime > config > defaults). */
export interface ResolvedBackgroundConfig {
  /** Эффективные значения — их читают сервисы реестра/процессов и pruner'ы. */
  effective: BackgroundConfig;
  /** Наиболее специфичный источник среди полей. */
  source: BackgroundSettingsSource;
  /** Источник **каждого** поля секции. */
  sources: Record<BackgroundSettingsField, BackgroundSettingsSource>;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: BackgroundConfig;
  /** Хотя бы одно поле задано через env: runtime его не перекрывает. */
  envLocked: boolean;
  /** Поля, зафиксированные env: из UI они `disabled` и не уходят в `PUT`. */
  envLockedFields: BackgroundSettingsField[];
}

/** Дефолты схемы — совпадают с `defaultConfig.background`. */
export const DEFAULT_BACKGROUND_CONFIG: BackgroundConfig = defaultConfig.background;

/** Канонический порядок полей секции (для `envLockedFields` и обхода). */
export const BACKGROUND_SETTINGS_FIELDS: readonly BackgroundSettingsField[] = [
  'enabled',
  'maxSubagentsPerSession',
  'maxProcessesPerSession',
  'maxRunsPerSession',
  'logMaxBytes',
  'retentionDays',
];

/** Env-ключи секции `background` (имена — по правилу `ENV_OVERRIDES`). */
const BACKGROUND_ENV_SCALARS: ReadonlyArray<{
  key: BackgroundSettingsField;
  env: string;
  type: 'boolean' | 'number';
  /** Допустимо отрицательное значение (`retentionDays <= 0` — без ограничения). */
  allowNegative?: boolean;
}> = [
  { key: 'enabled', env: 'SYNTH_BACKGROUND_ENABLED', type: 'boolean' },
  { key: 'maxSubagentsPerSession', env: 'SYNTH_BACKGROUND_MAX_SUBAGENTS_PER_SESSION', type: 'number' },
  { key: 'maxProcessesPerSession', env: 'SYNTH_BACKGROUND_MAX_PROCESSES_PER_SESSION', type: 'number' },
  { key: 'maxRunsPerSession', env: 'SYNTH_BACKGROUND_MAX_RUNS_PER_SESSION', type: 'number' },
  { key: 'logMaxBytes', env: 'SYNTH_BACKGROUND_LOG_MAX_BYTES', type: 'number' },
  { key: 'retentionDays', env: 'SYNTH_BACKGROUND_RETENTION_DAYS', type: 'number', allowNegative: true },
];

/**
 * Прочитать env-значения секции `background`.
 *
 * Валидное значение фиксируется в `envLockedFields` (runtime его не
 * перекрывает); невалидное — warn и игнор (fail-soft, как у `applyEnvOverrides`).
 */
function readBackgroundEnv(env: NodeJS.ProcessEnv): {
  values: BackgroundRuntimeSettings;
  locked: BackgroundSettingsField[];
} {
  const values: BackgroundRuntimeSettings = {};
  const locked: BackgroundSettingsField[] = [];

  for (const def of BACKGROUND_ENV_SCALARS) {
    const raw = env[def.env];
    if (raw === undefined || raw === '') continue;

    if (def.type === 'boolean') {
      const value = raw.toLowerCase();
      if (value === 'true' || value === '1') {
        values.enabled = true;
        locked.push(def.key);
      } else if (value === 'false' || value === '0') {
        values.enabled = false;
        locked.push(def.key);
      } else {
        console.warn(`[config] невалидное значение ${def.env}="${raw}" (ожидается boolean) — игнорируется`);
      }
      continue;
    }

    const n = Number(raw);
    const min = def.allowNegative ? Number.NEGATIVE_INFINITY : 0;
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
      const expected = def.allowNegative ? 'целое' : 'целое ≥ 0';
      console.warn(`[config] невалидное значение ${def.env}="${raw}" (ожидается ${expected}) — игнорируется`);
      continue;
    }
    (values as Record<string, unknown>)[def.key] = n;
    locked.push(def.key);
  }

  return { values, locked };
}

/**
 * Эффективные настройки секции `background` — приоритет
 * **env > runtime > config.yaml > дефолт схемы** (ADR-023).
 *
 * **«Задано явно» vs «дефолт».** Схема конфига префилит секцию
 * (`backgroundConfigSchema.prefault({})`), поэтому на чистом инстансе
 * `configValue` уже равен дефолтам — хотя в `config.yaml` значений нет.
 * Поле, значение которого равно дефолту схемы, отдаётся с `source:'default'`
 * (UI показывает бейдж «по умолчанию»); явное значение в конфиге, совпавшее
 * с дефолтом, неотличимо от его отсутствия — эффективное значение одно и то
 * же (тот же приём, что у `resolveSessionOpsPerMinute`).
 *
 * Функция чистая (без I/O): сервисы и pruner'ы читают её на каждый вызов, а
 * env-фиксация проверяется **по полю** (фиксация `enabled` не блокирует
 * правку `retentionDays`).
 */
export function resolveBackgroundConfig(params: {
  config?: Partial<BackgroundConfig>;
  runtime?: BackgroundRuntimeSettings;
  env?: NodeJS.ProcessEnv;
} = {}): ResolvedBackgroundConfig {
  const env = params.env ?? process.env;
  const config = params.config;
  const runtime = params.runtime ?? {};
  const { values: envValues, locked } = readBackgroundEnv(env);

  const effective: Record<string, unknown> = {};
  const defaults: Record<string, unknown> = {};
  const sources = {} as Record<BackgroundSettingsField, BackgroundSettingsSource>;

  for (const field of BACKGROUND_SETTINGS_FIELDS) {
    const fallback = DEFAULT_BACKGROUND_CONFIG[field];
    const configValue = config?.[field];
    defaults[field] = configValue ?? fallback;
    const envValue = envValues[field];
    const runtimeValue = runtime[field];
    if (envValue !== undefined) {
      effective[field] = envValue;
      sources[field] = 'env';
    } else if (runtimeValue !== undefined) {
      effective[field] = runtimeValue;
      sources[field] = 'runtime';
    } else if (configValue !== undefined && configValue !== fallback) {
      effective[field] = configValue;
      sources[field] = 'config';
    } else {
      effective[field] = fallback;
      sources[field] = 'default';
    }
  }

  // Общий `source` — самый специфичный слой среди полей.
  const order: BackgroundSettingsSource[] = ['env', 'runtime', 'config', 'default'];
  const source = order.find((layer) =>
    BACKGROUND_SETTINGS_FIELDS.some((field) => sources[field] === layer),
  ) ?? 'default';

  return {
    effective: effective as unknown as BackgroundConfig,
    source,
    sources,
    defaults: defaults as unknown as BackgroundConfig,
    envLocked: locked.length > 0,
    envLockedFields: BACKGROUND_SETTINGS_FIELDS.filter((field) => locked.includes(field)),
  };
}

/**
 * Живое состояние секции `background` процесса (ADR-023).
 *
 * Runtime-патч держится **в памяти** (инициализируется из `settings.json`/PG
 * при старте через `refresh()`, обновляется роутом
 * `/api/v2/settings/background`). Резолвер **синхронный**: его читают сервисы
 * реестра/процессов на каждый запуск и pruner'ы на каждом тике, а запись лога
 * фонового процесса — на каждый чанк. Поэтому в порт настроек здесь не ходим
 * (I/O на чанк лога недопустим): `refresh()` — единственная асинхронная точка
 * чтения, её зовёт точка сборки при старте.
 */
export interface LiveBackgroundSettings {
  getRuntime(): BackgroundRuntimeSettings;
  setRuntime(next: BackgroundRuntimeSettings | undefined): void;
  resolve(): ResolvedBackgroundConfig;
  /** Эффективные значения секции (полный объект). */
  getEffective(): BackgroundConfig;
  /** Мастер-выключатель фоновой работы. */
  isEnabled(): boolean;
  /** Срок хранения терминальных записей, дни (`<= 0` — без ограничения). */
  getRetentionDays(): number;
  /** Предел размера лога фонового процесса, байт (`0` — без ограничения). */
  getMaxLogBytes(): number;
  /** Лимиты одновременных прогонов (контракт `BackgroundRunLimits`). */
  getLimits(): {
    maxSubagentsPerSession: number;
    maxProcessesPerSession: number;
    maxRunsPerSession: number;
  };
  /** Перечитать runtime-патч из порта (старт/диагностика); без `store` — no-op. */
  refresh(): Promise<void>;
}

/**
 * Собрать живое состояние секции `background`.
 *
 * `store` нужен только для `refresh()`: значение загружается один раз при
 * старте (точка сборки `deps.ts`), дальше читается из памяти — см. JSDoc
 * `LiveBackgroundSettings`.
 */
export function createLiveBackgroundSettings(params: {
  store?: SettingsRepository;
  config?: Partial<BackgroundConfig>;
  runtime?: BackgroundRuntimeSettings;
  env?: NodeJS.ProcessEnv;
}): LiveBackgroundSettings {
  let runtime: BackgroundRuntimeSettings = params.runtime ?? {};
  const env = params.env ?? process.env;
  const resolve = (): ResolvedBackgroundConfig =>
    resolveBackgroundConfig({
      ...(params.config !== undefined ? { config: params.config } : {}),
      runtime,
      env,
    });
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? {};
    },
    resolve,
    getEffective: () => resolve().effective,
    isEnabled: () => resolve().effective.enabled,
    getRetentionDays: () => resolve().effective.retentionDays,
    getMaxLogBytes: () => resolve().effective.logMaxBytes,
    getLimits: () => {
      const effective = resolve().effective;
      return {
        maxSubagentsPerSession: effective.maxSubagentsPerSession,
        maxProcessesPerSession: effective.maxProcessesPerSession,
        maxRunsPerSession: effective.maxRunsPerSession,
      };
    },
    refresh: async () => {
      if (!params.store) return;
      try {
        // Деградация/ошибка хранилища (ADR-098) — остаёмся на текущем снимке.
        runtime = (await params.store.getBackground()) ?? {};
      } catch {
        // fail-soft: старт процесса не должен падать из-за настройки.
      }
    },
  };
}

/**
 * ADR-149 (остаток п.2): runtime-патч секции `recovery` — бюджет
 * автовосстановления прерванных ходов после рестарта инстанса.
 *
 * Состав — ровно четыре поля `recoveryConfigSchema` (`shared/config/types.ts`):
 * мастер-выключатель, попытки на ход и детект crash-loop (окно + число
 * рестартов в нём). Патч **частичный**, в том числе вложенный:
 * `crashLoop.windowMinutes` можно прислать без `maxRestarts`, незаданное поле
 * берётся из слоёв ниже.
 *
 * Применяется при **следующем** старте процесса: бюджет читается один раз в
 * boot-контуре (`resolveRecoveryBudgetFrom` в `deps.ts`), поэтому API отдаёт
 * `restartRequired: true` (инвариант 24: переинициализация на лету не делается).
 */
export interface RecoveryRuntimeSettings {
  /** Мастер-выключатель автовосстановления (`recovery.autoResume`). */
  autoResume?: boolean;
  /** Максимум автовосстановлений одного хода (`recovery.maxAttempts`). */
  maxAttempts?: number;
  /** Детект crash-loop: окно (минуты) и число рестартов в нём. */
  crashLoop?: {
    windowMinutes?: number;
    maxRestarts?: number;
  };
}

/**
 * Поле секции `recovery` в плоском виде (с вложенным `crashLoop`).
 *
 * Плоские имена нужны для `sources`/`envLockedFields` и валидации тела `PUT`:
 * `crashLoop` в запросе — вложенный объект, а в перечне полей он представлен
 * двумя ключами.
 */
export type RecoverySettingsField =
  | 'autoResume'
  | 'maxAttempts'
  | 'crashLoop.windowMinutes'
  | 'crashLoop.maxRestarts';

/** Источник эффективного значения поля секции `recovery`. */
export type RecoverySettingsSource = 'env' | 'runtime' | 'config' | 'default';

/** Канонический порядок полей секции (для `envLockedFields` и обхода). */
export const RECOVERY_SETTINGS_FIELDS: readonly RecoverySettingsField[] = [
  'autoResume',
  'maxAttempts',
  'crashLoop.windowMinutes',
  'crashLoop.maxRestarts',
];

/** Дефолты схемы — совпадают с `defaultConfig.recovery` (ADR-149). */
export const DEFAULT_RECOVERY_CONFIG: RecoveryConfig = defaultConfig.recovery;

/** Эффективные значения секции `recovery` (все поля заданы). */
export interface RecoveryBudgetSettings {
  autoResume: boolean;
  maxAttempts: number;
  crashLoop: { windowMinutes: number; maxRestarts: number };
}

/** Результат резолвинга секции `recovery` (env > runtime > config > defaults). */
export interface ResolvedRecoverySettings {
  /** Эффективные значения — их читает boot-контур при сборке бюджета. */
  effective: RecoveryBudgetSettings;
  /** Наиболее специфичный источник среди полей. */
  source: RecoverySettingsSource;
  /** Источник **каждого** поля секции. */
  sources: Record<RecoverySettingsField, RecoverySettingsSource>;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: RecoveryBudgetSettings;
  /** Сохранённый runtime-патч (`null` — не задан). */
  saved: RecoveryRuntimeSettings | null;
  /** Хотя бы одно поле задано через env: runtime его не перекрывает. */
  envLocked: boolean;
  /** Поля, зафиксированные env: из UI они `disabled` и не уходят в `PUT`. */
  envLockedFields: RecoverySettingsField[];
}

/**
 * Env-имя поля секции `recovery`.
 *
 * Строки env **не дублируются**: имя собирается из реестра `ENV_OVERRIDES`
 * (`shared/config/env-overrides.ts`) — единственного источника истины
 * (`SYNTH_RECOVERY_AUTO_RESUME`, `SYNTH_RECOVERY_MAX_ATTEMPTS`,
 * `SYNTH_RECOVERY_CRASH_LOOP_WINDOW_MINUTES`,
 * `SYNTH_RECOVERY_CRASH_LOOP_MAX_RESTARTS`).
 */
function recoveryEnvName(field: RecoverySettingsField): string | null {
  const key = field;
  const def = ENV_OVERRIDES.find((item) => item.section === 'recovery' && item.key === key);
  return def ? envOverrideName(def) : null;
}

/** Значение поля секции из вложенного объекта (плоское имя → значение). */
function readRecoveryField(
  source: { autoResume?: unknown; maxAttempts?: unknown; crashLoop?: unknown } | undefined,
  field: RecoverySettingsField,
): unknown {
  if (!source) return undefined;
  if (field === 'autoResume') return source.autoResume;
  if (field === 'maxAttempts') return source.maxAttempts;
  const crashLoop =
    source.crashLoop && typeof source.crashLoop === 'object'
      ? (source.crashLoop as { windowMinutes?: unknown; maxRestarts?: unknown })
      : undefined;
  if (!crashLoop) return undefined;
  return field === 'crashLoop.windowMinutes' ? crashLoop.windowMinutes : crashLoop.maxRestarts;
}

/**
 * Прочитать env-значения секции `recovery`.
 *
 * Валидное значение фиксируется в `envLockedFields` (runtime его не
 * перекрывает); невалидное — warn и игнор (fail-soft, как у
 * `applyEnvOverrides`: опечатка в env не должна ломать старт процесса).
 * Границы — как у схемы: `maxAttempts`/`windowMinutes`/`maxRestarts` — целые ≥ 1.
 */
function readRecoveryEnv(env: NodeJS.ProcessEnv): {
  values: RecoveryRuntimeSettings;
  locked: RecoverySettingsField[];
} {
  const values: RecoveryRuntimeSettings = {};
  const locked: RecoverySettingsField[] = [];

  for (const field of RECOVERY_SETTINGS_FIELDS) {
    const name = recoveryEnvName(field);
    if (!name) continue;
    const raw = env[name];
    if (raw === undefined || raw === '') continue;

    const parsed = parseEnvValue(raw, field === 'autoResume' ? 'boolean' : 'number');
    const value = parsed.ok ? parsed.value : undefined;
    const valid =
      field === 'autoResume'
        ? typeof value === 'boolean'
        : typeof value === 'number'
          && Number.isFinite(value)
          && Number.isInteger(value)
          && value >= 1;
    if (!valid) {
      const expected = field === 'autoResume' ? 'boolean' : 'целое ≥ 1';
      console.warn(
        `[config] невалидное значение ${name}="${raw}" (ожидается ${expected}) — игнорируется`,
      );
      continue;
    }

    if (field === 'crashLoop.windowMinutes' || field === 'crashLoop.maxRestarts') {
      const crashLoop = values.crashLoop ?? {};
      if (field === 'crashLoop.windowMinutes') crashLoop.windowMinutes = value as number;
      else crashLoop.maxRestarts = value as number;
      values.crashLoop = crashLoop;
    } else {
      (values as Record<string, unknown>)[field] = value;
    }
    locked.push(field);
  }

  return { values, locked };
}

/**
 * Эффективные настройки секции `recovery` — приоритет
 * **env > runtime > config.yaml > дефолт схемы** (ADR-023).
 *
 * **«Задано явно» vs «дефолт».** Схема префилит секцию
 * (`recoveryConfigSchema.prefault({})`), поэтому на чистом инстансе значение
 * из конфига уже равно дефолту — поле отдаётся с `source:'default'` (тот же
 * приём, что у `resolveBackgroundConfig`: эффективное значение одно и то же).
 *
 * Функция чистая (без I/O): boot-контур читает её один раз при старте, а
 * `GET/PUT /api/v2/settings/recovery` — на каждый запрос. Env-фиксация
 * проверяется **по полю**: фиксация `maxAttempts` не блокирует `autoResume`.
 */
export function resolveRecoverySettings(params: {
  config?: Partial<RecoveryConfig>;
  runtime?: RecoveryRuntimeSettings;
  env?: NodeJS.ProcessEnv;
} = {}): ResolvedRecoverySettings {
  const env = params.env ?? process.env;
  const config = params.config;
  const runtime = params.runtime ?? {};
  const { values: envValues, locked } = readRecoveryEnv(env);

  const effective = {} as RecoveryBudgetSettings;
  const defaults = {} as RecoveryBudgetSettings;
  const sources = {} as Record<RecoverySettingsField, RecoverySettingsSource>;

  for (const field of RECOVERY_SETTINGS_FIELDS) {
    const fallback = readRecoveryField(DEFAULT_RECOVERY_CONFIG, field) as number | boolean;
    const configValue = readRecoveryField(config, field) as number | boolean | undefined;
    const envValue = readRecoveryField(envValues, field) as number | boolean | undefined;
    const runtimeValue = readRecoveryField(runtime, field) as number | boolean | undefined;

    let value: number | boolean;
    if (envValue !== undefined) {
      value = envValue;
      sources[field] = 'env';
    } else if (runtimeValue !== undefined) {
      value = runtimeValue;
      sources[field] = 'runtime';
    } else if (configValue !== undefined && configValue !== fallback) {
      value = configValue;
      sources[field] = 'config';
    } else {
      value = fallback;
      sources[field] = 'default';
    }

    const base = configValue !== undefined ? configValue : fallback;
    if (field === 'crashLoop.windowMinutes' || field === 'crashLoop.maxRestarts') {
      const setValue = (target: RecoveryBudgetSettings, v: number | boolean): void => {
        target.crashLoop ??= { windowMinutes: 0, maxRestarts: 0 };
        if (field === 'crashLoop.windowMinutes') target.crashLoop.windowMinutes = v as number;
        else target.crashLoop.maxRestarts = v as number;
      };
      setValue(effective, value);
      setValue(defaults, base);
    } else {
      (effective as unknown as Record<string, number | boolean>)[field] = value;
      (defaults as unknown as Record<string, number | boolean>)[field] = base;
    }
  }

  // Общий `source` — самый специфичный слой среди полей.
  const order: RecoverySettingsSource[] = ['env', 'runtime', 'config', 'default'];
  const source = order.find((layer) =>
    RECOVERY_SETTINGS_FIELDS.some((field) => sources[field] === layer),
  ) ?? 'default';

  return {
    effective,
    source,
    sources,
    defaults,
    saved: Object.keys(runtime).length > 0 ? { ...runtime } : null,
    envLocked: locked.length > 0,
    envLockedFields: RECOVERY_SETTINGS_FIELDS.filter((field) => locked.includes(field)),
  };
}

/**
 * Runtime-настройки журнала **решений по подтверждениям прав**
 * (`scope:'permission'` security-аудита), сохраняемые через UI.
 *
 * Секция `audit` (`settings.json`/PG). Состав — только параметры журнала
 * решений: режим (`decisions` — только вопросы человеку; `all` — ещё и
 * автоматические решения по правилам) и срок хранения записей. Секции в
 * `config.yaml` **нет** (решение владельца): приоритет
 * **env > runtime > дефолт**.
 */
export interface AuditPermissionRuntimeSettings {
  /** Что журналить: только решения по подтверждениям (`decisions`) или все решения (`all`). */
  mode?: AuditPermissionMode;
  /** Срок хранения записей журнала решений, дни (1…3650). */
  retentionDays?: number;
}

/** Runtime-секция `audit` (журнал решений по подтверждениям прав). */
export interface AuditRuntimeSettings {
  permission?: AuditPermissionRuntimeSettings;
}

/** Режим журнала решений: `decisions` — только подтверждения, `all` — ещё и правила. */
export type AuditPermissionMode = 'decisions' | 'all';

/** Канонические режимы журнала решений (для валидации env/API). */
export const AUDIT_PERMISSION_MODES: readonly AuditPermissionMode[] = ['decisions', 'all'];

/** Режим журнала решений по умолчанию (только вопросы человеку). */
export const DEFAULT_AUDIT_PERMISSION_MODE: AuditPermissionMode = 'decisions';

/** Срок хранения записей журнала решений по умолчанию, дни. */
export const DEFAULT_AUDIT_RETENTION_DAYS = 30;

/** Границы срока хранения журнала решений, дни. */
export const AUDIT_RETENTION_DAYS_RANGE = { min: 1, max: 3650 } as const;

/** Env-имя режима журнала решений. */
export const AUDIT_PERMISSION_MODE_ENV = 'SYNTH_AUDIT_PERMISSION_MODE';

/** Env-имя срока хранения журнала решений, дни. */
export const AUDIT_RETENTION_DAYS_ENV = 'SYNTH_AUDIT_RETENTION_DAYS';

/** Поле секции `audit.permission`. */
export type AuditSettingsField = 'mode' | 'retentionDays';

/** Источник эффективного значения поля секции `audit.permission`. */
export type AuditSettingsSource = 'env' | 'runtime' | 'default';

/** Канонический порядок полей секции (для `envLockedFields` и обхода). */
export const AUDIT_SETTINGS_FIELDS: readonly AuditSettingsField[] = ['mode', 'retentionDays'];

/** Эффективные значения секции `audit.permission` (все поля заданы). */
export interface AuditPermissionSettings {
  mode: AuditPermissionMode;
  retentionDays: number;
}

/** Результат резолвинга `audit.permission` (env > runtime > default). */
export interface ResolvedAuditSettings {
  /** Эффективные значения — их читают журнал решений и retention-прунер. */
  effective: AuditPermissionSettings;
  /** Наиболее специфичный источник среди полей. */
  source: AuditSettingsSource;
  /** Источник **каждого** поля секции. */
  sources: Record<AuditSettingsField, AuditSettingsSource>;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: AuditPermissionSettings;
  /** Хотя бы одно поле задано через env: runtime его не перекрывает. */
  envLocked: boolean;
  /** Поля, зафиксированные env: из UI они `disabled` и не уходят в `PUT`. */
  envLockedFields: AuditSettingsField[];
}

/**
 * Прочитать env-значения секции `audit.permission`.
 *
 * Валидное значение фиксируется в `envLockedFields` (runtime его не
 * перекрывает); невалидное — warn и игнор (fail-soft, как у
 * `applyEnvOverrides`).
 */
function readAuditEnv(env: NodeJS.ProcessEnv): {
  values: AuditPermissionRuntimeSettings;
  locked: AuditSettingsField[];
} {
  const values: AuditPermissionRuntimeSettings = {};
  const locked: AuditSettingsField[] = [];

  const rawMode = env[AUDIT_PERMISSION_MODE_ENV];
  if (rawMode !== undefined && rawMode.trim() !== '') {
    if ((AUDIT_PERMISSION_MODES as readonly string[]).includes(rawMode)) {
      values.mode = rawMode as AuditPermissionMode;
      locked.push('mode');
    } else {
      console.warn(
        `[config] невалидное значение ${AUDIT_PERMISSION_MODE_ENV}="${rawMode}" (ожидается ${AUDIT_PERMISSION_MODES.join('|')}) — игнорируется`,
      );
    }
  }

  const rawDays = env[AUDIT_RETENTION_DAYS_ENV];
  if (rawDays !== undefined && rawDays.trim() !== '') {
    const value = Number(rawDays);
    if (
      Number.isFinite(value)
      && Number.isInteger(value)
      && value >= AUDIT_RETENTION_DAYS_RANGE.min
      && value <= AUDIT_RETENTION_DAYS_RANGE.max
    ) {
      values.retentionDays = value;
      locked.push('retentionDays');
    } else {
      console.warn(
        `[config] невалидное значение ${AUDIT_RETENTION_DAYS_ENV}="${rawDays}" (ожидается целое ${AUDIT_RETENTION_DAYS_RANGE.min}…${AUDIT_RETENTION_DAYS_RANGE.max}) — игнорируется`,
      );
    }
  }

  return { values, locked };
}

/**
 * Эффективные настройки журнала решений по подтверждениям прав — приоритет
 * **env > runtime (`settings.json`/PG) > дефолт** (`config.yaml` не участвует:
 * решение владельца).
 *
 * Функция чистая (без I/O): журнал и retention-прунер читают её на каждый
 * вызов/тик, поэтому runtime-изменение из админки применяется без рестарта.
 * Env-фиксация проверяется **по полю**: зафиксированный `mode` не блокирует
 * правку `retentionDays`.
 */
export function resolveAuditSettings(params: {
  runtime?: AuditRuntimeSettings;
  env?: NodeJS.ProcessEnv;
} = {}): ResolvedAuditSettings {
  const env = params.env ?? process.env;
  const runtime = params.runtime?.permission ?? {};
  const { values: envValues, locked } = readAuditEnv(env);

  const defaults: AuditPermissionSettings = {
    mode: DEFAULT_AUDIT_PERMISSION_MODE,
    retentionDays: DEFAULT_AUDIT_RETENTION_DAYS,
  };

  const sources = {} as Record<AuditSettingsField, AuditSettingsSource>;
  const effective = {} as AuditPermissionSettings;
  for (const field of AUDIT_SETTINGS_FIELDS) {
    const envValue = envValues[field];
    const runtimeValue = runtime[field];
    if (envValue !== undefined) {
      effective[field] = envValue as never;
      sources[field] = 'env';
    } else if (runtimeValue !== undefined) {
      effective[field] = runtimeValue as never;
      sources[field] = 'runtime';
    } else {
      effective[field] = defaults[field] as never;
      sources[field] = 'default';
    }
  }

  const order: AuditSettingsSource[] = ['env', 'runtime', 'default'];
  const source = order.find((layer) =>
    AUDIT_SETTINGS_FIELDS.some((field) => sources[field] === layer),
  ) ?? 'default';

  return {
    effective,
    source,
    sources,
    defaults,
    envLocked: locked.length > 0,
    envLockedFields: AUDIT_SETTINGS_FIELDS.filter((field) => locked.includes(field)),
  };
}

/**
 * Живое состояние секции `audit` процесса.
 *
 * Runtime-патч держится **в памяти** (инициализируется из `settings.json`/PG
 * при старте через `refresh()`, обновляется роутом
 * `/api/v2/settings/audit`). Резолвер **синхронный**: его читает журнал
 * решений на каждое решение по правилу и retention-прунер на каждом тике, а
 * I/O на этих путях недопустим — `refresh()` единственная асинхронная точка
 * чтения.
 */
export interface LiveAuditSettings {
  getRuntime(): AuditRuntimeSettings;
  setRuntime(next: AuditRuntimeSettings | undefined): void;
  resolve(): ResolvedAuditSettings;
  /** Эффективный режим журнала решений. */
  getMode(): AuditPermissionMode;
  /** Эффективный срок хранения записей, дни. */
  getRetentionDays(): number;
  /** Перечитать runtime-патч из порта (старт/диагностика); без `store` — no-op. */
  refresh(): Promise<void>;
}

/** Собрать живое состояние секции `audit` (журнал решений по подтверждениям). */
export function createLiveAuditSettings(params: {
  store?: SettingsRepository;
  runtime?: AuditRuntimeSettings;
  env?: NodeJS.ProcessEnv;
}): LiveAuditSettings {
  let runtime: AuditRuntimeSettings = params.runtime ?? {};
  const env = params.env ?? process.env;
  const resolve = (): ResolvedAuditSettings =>
    resolveAuditSettings({ runtime, env });
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? {};
    },
    resolve,
    getMode: () => resolve().effective.mode,
    getRetentionDays: () => resolve().effective.retentionDays,
    refresh: async () => {
      if (!params.store) return;
      try {
        // Деградация/ошибка хранилища (ADR-098) — остаёмся на текущем снимке.
        runtime = (await params.store.getAudit()) ?? {};
      } catch {
        // fail-soft: старт процесса не должен падать из-за настройки.
      }
    },
  };
}

/**
 * Runtime-секция `permission`: **правила подтверждений по умолчанию** инстанса
 * (`settings.json`/PG), редактируемые из UI.
 *
 * Заменяет собой `config.permission.rules` (карта правил) — это база для сессий
 * **без** собственного `settings.permission` и `fallback`/`instance`-слой
 * резолва прав (`engine/permission/effective.ts`). Сессии со своим снимком
 * `settings.permission` не перезаписываются.
 *
 * Секции в `config.yaml` **не добавляется** (решение владельца): приоритет
 * **runtime > `config.permission.rules` > пустая карта**. Env-слоя у правил
 * нет.
 *
 * `askTimeoutMs` **не входит** в секцию: таймаут подтверждения — отдельная
 * настройка (`security.askTimeoutMs`, `PUT /api/v2/settings/security`), и
 * правила её не трогают.
 */
export interface PermissionRuntimeSettings {
  /**
   * Правила прав: имя тула/группы/`'*'` → `allow|deny|ask` либо объект
   * glob-паттернов `{ '<pattern>': allow|deny|ask }`.
   *
   * `undefined` (ключа нет) — runtime не задан (действует база `config`);
   * `{}` — валидное значение «правил нет» (пустая карта, а не «не задано»).
   */
  rules?: Record<string, PermissionRule>;
}

/** Источник эффективных правил по умолчанию. */
export type PermissionRulesSource = 'runtime' | 'config' | 'default';

/** Результат резолвинга правил по умолчанию (`runtime > config > пусто`). */
export interface ResolvedPermissionRules {
  /** Эффективная карта правил — её получает оркестратор как `fallback`. */
  rules: Record<string, PermissionRule>;
  /** Источник эффективной карты. */
  source: PermissionRulesSource;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: Record<string, PermissionRule>;
}

/**
 * Эффективные правила подтверждений по умолчанию — приоритет
 * **runtime (`settings.json`/PG) > `config.permission.rules` > пустая карта**.
 *
 * Runtime **заменяет карту целиком** (не сливается с config): иначе снять
 * правило из UI было бы невозможно — оно «всплывало» бы из конфига. Пустой
 * объект `{}` в runtime — валидное значение «правил нет»; «не задано» — только
 * отсутствие ключа `rules`.
 *
 * Функция чистая (без I/O) — её читает живой держатель настроек.
 */
export function resolvePermissionRules(params: {
  config?: PermissionConfig;
  runtime?: PermissionRuntimeSettings;
} = {}): ResolvedPermissionRules {
  const configRules = params.config?.rules ?? {};
  const runtimeRules = params.runtime?.rules;
  if (runtimeRules !== undefined) {
    return { rules: { ...runtimeRules }, source: 'runtime', defaults: { ...configRules } };
  }
  return {
    rules: { ...configRules },
    source: Object.keys(configRules).length > 0 ? 'config' : 'default',
    defaults: { ...configRules },
  };
}

/**
 * Живое состояние правил подтверждений по умолчанию (процесс).
 *
 * Runtime-карта держится **в памяти** (инициализируется из `settings.json`/PG при
 * старте через `refresh()`, обновляется роутом
 * `/api/v2/settings/permissions`). Резолвер **синхронный**: оркестратор берёт
 * `getConfig()` при сборке хода, поэтому `refresh()` — единственная асинхронная
 * точка чтения.
 */
export interface LivePermissionSettings {
  getRuntime(): PermissionRuntimeSettings;
  setRuntime(next: PermissionRuntimeSettings | undefined): void;
  resolve(): ResolvedPermissionRules;
  /**
   * Permission-конфиг инстанса: эффективные правила + неизменяемый
   * `askTimeoutMs` (из `config.permission.askTimeoutMs`, иначе дефолт).
   */
  getConfig(): PermissionConfig;
  /** Перечитать runtime-секцию из порта (старт/диагностика); без `store` — no-op. */
  refresh(): Promise<void>;
}

/** Собрать живое состояние правил подтверждений по умолчанию. */
export function createLivePermissionSettings(params: {
  store?: SettingsRepository;
  /** База — `config.permission` (правила и таймаут подтверждения). */
  config?: PermissionConfig;
}): LivePermissionSettings {
  let runtime: PermissionRuntimeSettings = {};
  const resolve = (): ResolvedPermissionRules =>
    resolvePermissionRules({
      ...(params.config !== undefined ? { config: params.config } : {}),
      runtime,
    });
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? {};
    },
    resolve,
    getConfig: () => ({
      rules: resolve().rules,
      // `askTimeoutMs` этой секцией не управляется: берётся из базы (`config`)
      // и меняется только `PUT /api/v2/settings/security`.
      askTimeoutMs: params.config?.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS,
    }),
    refresh: async () => {
      if (!params.store) return;
      try {
        // Деградация/ошибка хранилища (ADR-098) — остаёмся на текущем снимке.
        const rules = await params.store.getPermissionRules();
        runtime = rules === undefined ? {} : { rules };
      } catch {
        // fail-soft: старт процесса не должен падать из-за настройки.
      }
    },
  };
}

/**
 * Источник эффективных дефолтов оптимизации контекста.
 *
 * env-оверрайда у этих значений нет (это дефолты новых сессий, а не политика
 * безопасности) — приоритет **runtime > config.yaml > default схемы**.
 */
export type ContextDefaultsSource = 'runtime' | 'config' | 'default';

/** Результат резолвинга `context.defaults` (runtime > config > default). */
export interface ResolvedContextDefaults {
  /** Эффективные значения — их получает `SessionManager.createSession`. */
  value: ContextDefaults;
  /** Источник эффективного значения. */
  source: ContextDefaultsSource;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaultsSource: Exclude<ContextDefaultsSource, 'runtime'>;
}

/** Дефолты схемы — совпадают с прежними литералами `createSession`. */
export const DEFAULT_CONTEXT_DEFAULTS: ContextDefaults = defaultConfig.context.defaults;

/** Мёржит заданные поля (undefined не перекрывает базу). */
function mergeContextDefaults(
  base: ContextDefaults,
  ...patches: Array<Partial<ContextDefaults> | undefined>
): ContextDefaults {
  const merged: Record<string, unknown> = { ...base };
  for (const patch of patches) {
    if (!patch) continue;
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged as unknown as ContextDefaults;
}

/**
 * Эффективные дефолты оптимизации контекста: runtime-патч мёржится поверх
 * config.yaml, отсутствие — дефолты схемы.
 *
 * Функция чистая (без I/O): менеджер сессий читает её при **создании** сессии,
 * поэтому runtime-изменение из админки действует на новые сессии без рестарта.
 */
export function resolveContextDefaults(
  configValue?: Partial<ContextDefaults>,
  runtimeValue?: Partial<ContextDefaults>,
): ResolvedContextDefaults {
  const hasConfig = !!configValue && Object.keys(configValue).length > 0;
  const hasRuntime = !!runtimeValue && Object.keys(runtimeValue).length > 0;
  return {
    value: mergeContextDefaults(DEFAULT_CONTEXT_DEFAULTS, configValue, runtimeValue),
    source: hasRuntime ? 'runtime' : hasConfig ? 'config' : 'default',
    defaultsSource: hasConfig ? 'config' : 'default',
  };
}

/**
 * Живое состояние дефолтов оптимизации контекста процесса (ADR-023).
 *
 * Хранит runtime-патч в памяти (инициализируется из `settings.json`/PG при
 * старте, обновляется роутом `/api/v2/settings/context-defaults`). Резолвер
 * синхронный — его читает `SessionManager` при создании сессии.
 */
export interface LiveContextDefaults {
  getRuntime(): Partial<ContextDefaults> | undefined;
  setRuntime(next: Partial<ContextDefaults> | undefined): void;
  resolve(): ResolvedContextDefaults;
  getDefaults(): ContextDefaults;
}

/** Собрать живое состояние дефолтов оптимизации контекста. */
export function createLiveContextDefaults(params: {
  config?: Partial<ContextDefaults>;
  runtime?: Partial<ContextDefaults>;
}): LiveContextDefaults {
  let runtime = params.runtime;
  const resolve = (): ResolvedContextDefaults => resolveContextDefaults(params.config, runtime);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next;
    },
    resolve,
    getDefaults: () => resolve().value,
  };
}

/**
 * Источник эффективных лимитов заметок сессии (`context.stickyNotes`).
 *
 * env-оверрайда у этих значений нет (это ограничения инстанса, а не секрет):
 * приоритет **runtime > config.yaml > default схемы**.
 */
export type StickyNotesLimitsSource = 'runtime' | 'config' | 'default';

/** Результат резолвинга `context.stickyNotes` (runtime > config > default). */
export interface ResolvedStickyNotesLimits {
  /** Эффективные лимиты — их читает core-фабрика сессий на каждый запрос. */
  value: StickyNotesLimits;
  /** Источник эффективного значения. */
  source: StickyNotesLimitsSource;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaultsSource: Exclude<StickyNotesLimitsSource, 'runtime'>;
}

/** Лимиты схемы — совпадают с дефолтами `contextConfigSchema`/`defaultConfig`. */
export const DEFAULT_STICKY_NOTES_LIMITS: StickyNotesLimits = defaultConfig.context.stickyNotes;

/**
 * Эффективные лимиты заметок: runtime-патч мёржится поверх config.yaml,
 * отсутствие — дефолты схемы.
 *
 * Функция чистая (без I/O): core-фабрика сессий читает резолвер на каждый
 * запрос, поэтому runtime-изменение из админки применяется без рестарта.
 */
export function resolveStickyNotesLimits(
  configValue?: Partial<StickyNotesLimits>,
  runtimeValue?: Partial<StickyNotesLimits>,
): ResolvedStickyNotesLimits {
  const hasConfig = !!configValue && Object.keys(configValue).length > 0;
  const hasRuntime = !!runtimeValue && Object.keys(runtimeValue).length > 0;
  return {
    value: {
      maxCount: runtimeValue?.maxCount ?? configValue?.maxCount ?? DEFAULT_STICKY_NOTES_LIMITS.maxCount,
      maxChars: runtimeValue?.maxChars ?? configValue?.maxChars ?? DEFAULT_STICKY_NOTES_LIMITS.maxChars,
    },
    source: hasRuntime ? 'runtime' : hasConfig ? 'config' : 'default',
    defaultsSource: hasConfig ? 'config' : 'default',
  };
}

/**
 * Живое состояние лимитов заметок процесса (ADR-023).
 *
 * Хранит runtime-патч в памяти (инициализируется из `settings.json`/PG при
 * старте, обновляется роутом `/api/v2/settings/sticky-notes`). Резолвер
 * синхронный — его читает core-фабрика сессий при каждой операции с заметкой.
 */
export interface LiveStickyNotesLimits {
  getRuntime(): Partial<StickyNotesLimits> | undefined;
  setRuntime(next: Partial<StickyNotesLimits> | undefined): void;
  resolve(): ResolvedStickyNotesLimits;
  getLimits(): StickyNotesLimits;
}

/** Собрать живое состояние лимитов заметок сессии. */
export function createLiveStickyNotesLimits(params: {
  config?: Partial<StickyNotesLimits>;
  runtime?: Partial<StickyNotesLimits>;
}): LiveStickyNotesLimits {
  let runtime = params.runtime;
  const resolve = (): ResolvedStickyNotesLimits => resolveStickyNotesLimits(params.config, runtime);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next;
    },
    resolve,
    getLimits: () => resolve().value,
  };
}

/**
 * Источник эффективных лимитов проектных инструкций (`instructions`).
 * env-оверрайда нет: приоритет runtime > config.yaml > default схемы.
 */
export type InstructionsLimitsSource = 'runtime' | 'config' | 'default';

/**
 * Источник эффективных лимитов с проектным слоем:
 * **project > runtime > config.yaml > default схемы**.
 */
export type EffectiveInstructionsLimitsSource = 'project' | InstructionsLimitsSource;

/** Результат резолвинга `instructions` (runtime > config > default). */
export interface ResolvedInstructionsLimits {
  value: InstructionsLimits;
  source: InstructionsLimitsSource;
  defaultsSource: Exclude<InstructionsLimitsSource, 'runtime'>;
}

/** Результат резолвинга лимитов с проектным слоем. */
export interface ResolvedEffectiveInstructionsLimits {
  value: InstructionsLimits;
  source: EffectiveInstructionsLimitsSource;
}

/** Дефолты схемы — совпадают с дефолтами `instructionsLimitsSchema`. */
export const DEFAULT_INSTRUCTIONS_LIMITS: InstructionsLimits = {
  maxChars: 10_000,
  lazyMaxChars: 3_000,
  // 512 KiB — как `MAX_BYTES` в эталоне (refs/opencode/.../session/instructions.ts).
  totalMaxChars: 524_288,
};

/**
 * Эффективные лимиты инструкций с проектным слоем — приоритет
 * **project > runtime > config.yaml > default схемы**.
 *
 * Каждый слой — `Partial<InstructionsLimits>`: отсутствующее поле у более
 * приоритетного слоя наследуется из нижнего. Чистая функция (без I/O): ею
 * пользуются и резолвер проектных инструкций (движок), и роут
 * `/projects/:id/instructions`, поэтому приоритет не может разъехаться.
 *
 * `totalMaxChars` — **только инстансная** настройка (жёсткий лимит суммарного
 * суммарном объёме инструкций): проектный слой его не перекрывает, поэтому
 * тип проектного слоя — `ProjectInstructionsSettings` (без этого поля).
 */
export function resolveEffectiveInstructionsLimits(
  params: {
    project?: ProjectInstructionsSettings;
    runtime?: Partial<InstructionsLimits>;
    config?: Partial<InstructionsLimits>;
  } = {},
): ResolvedEffectiveInstructionsLimits {
  const { project, runtime, config } = params;
  const hasProject = !!project && Object.keys(project).length > 0;
  const hasRuntime = !!runtime && Object.keys(runtime).length > 0;
  const hasConfig = !!config && Object.keys(config).length > 0;
  const value: InstructionsLimits = {
    maxChars: project?.maxChars ?? runtime?.maxChars ?? config?.maxChars ?? DEFAULT_INSTRUCTIONS_LIMITS.maxChars,
    lazyMaxChars:
      project?.lazyMaxChars ?? runtime?.lazyMaxChars ?? config?.lazyMaxChars ?? DEFAULT_INSTRUCTIONS_LIMITS.lazyMaxChars,
    // Проектного слоя нет: жёсткий лимит суммарного объёма — настройка инстанса.
    totalMaxChars: runtime?.totalMaxChars ?? config?.totalMaxChars ?? DEFAULT_INSTRUCTIONS_LIMITS.totalMaxChars,
  };
  return {
    value,
    source: hasProject ? 'project' : hasRuntime ? 'runtime' : hasConfig ? 'config' : 'default',
  };
}

/**
 * Эффективные лимиты инструкций: runtime-патч мёржится поверх config.yaml,
 * отсутствие — дефолты схемы. Чистая функция (без I/O): движок читает резолвер
 * на каждый ход, поэтому runtime-изменение применяется без рестарта.
 */
export function resolveInstructionsLimits(
  configValue?: Partial<InstructionsLimits>,
  runtimeValue?: Partial<InstructionsLimits>,
): ResolvedInstructionsLimits {
  const resolved = resolveEffectiveInstructionsLimits({
    project: undefined,
    runtime: runtimeValue,
    config: configValue,
  });
  const hasConfig = !!configValue && Object.keys(configValue).length > 0;
  return {
    value: resolved.value,
    source: resolved.source as InstructionsLimitsSource,
    defaultsSource: hasConfig ? 'config' : 'default',
  };
}

/** Живое состояние лимитов инструкций процесса (ADR-023). */
export interface LiveInstructionsLimits {
  getRuntime(): Partial<InstructionsLimits> | undefined;
  setRuntime(next: Partial<InstructionsLimits> | undefined): void;
  resolve(): ResolvedInstructionsLimits;
  getLimits(): InstructionsLimits;
  /** Эффективные лимиты с проектным слоем (project > runtime > config > default). */
  resolveWithProject(project?: ProjectInstructionsSettings): ResolvedEffectiveInstructionsLimits;
}

/** Собрать живое состояние лимитов инструкций. */
export function createLiveInstructionsLimits(params: {
  config?: Partial<InstructionsLimits>;
  runtime?: Partial<InstructionsLimits>;
}): LiveInstructionsLimits {
  let runtime = params.runtime;
  const resolve = (): ResolvedInstructionsLimits => resolveInstructionsLimits(params.config, runtime);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next;
    },
    resolve,
    getLimits: () => resolve().value,
    resolveWithProject: (project) =>
      resolveEffectiveInstructionsLimits({ project, runtime, config: params.config }),
  };
}

/**
 * PROP-124: режим работы инстанса с SSH-ключами (`ssh.mode`).
 *
 * Приоритет — **env `SYNTH_SSH_MODE` > runtime (`settings.json`/PG) >
 * config.yaml `ssh.mode` > `tools`**. При env-значении runtime заблокирован
 * (из UI не перекрывается) — как у остальных enum-настроек инстанса.
 *
 * Переменная `SYNTH_SSH_MODE` читается **только здесь** (дедикарованный
 * резолвер, как `SYNTH_EXECUTION_MODE`/`SYNTH_STORAGE_BACKEND`): второй путь
 * чтения env в общем реестре `ENV_OVERRIDES` убран — иначе невалидное
 * значение трактовалось бы двумя способами (старт падал бы в `loadConfig`,
 * а резолвер — тихо брал дефолт).
 */
export type SshModeSource = 'env' | 'runtime' | 'config' | 'default';

/** Результат резолвинга `ssh.mode`. */
export interface ResolvedSshMode {
  /** Эффективный режим инстанса. */
  value: SshMode;
  /** Источник эффективного значения. */
  source: SshModeSource;
  /** Режим задан через env: runtime его не перекрывает. */
  envLocked: boolean;
}

/** Env-имя режима инстанса (ADR-023). */
export const SSH_MODE_ENV = 'SYNTH_SSH_MODE';

/** Канонические значения режима (для валидации env/API). */
export const SSH_MODE_VALUES = SSH_MODES;

/** Значение по умолчанию (fail-closed): без явного выбора ключ не попадает в команды. */
export const DEFAULT_SSH_MODE: SshMode = 'tools';

/**
 * Прочитать режим из env.
 *
 * **Fail-closed**: невалидное значение — **ошибка конфигурации**, а не warn +
 * дефолт (как у соседних enum-параметров инстанса `SYNTH_EXECUTION_MODE`/
 * `SYNTH_STORAGE_BACKEND`): опечатка в переменной не должна молча оставить
 * инстанс в режиме по умолчанию. Ошибка всплывает при старте (живое состояние
 * `createLiveSshMode` собирается при инициализации процесса) — инстанс с
 * невалидным `SYNTH_SSH_MODE` не поднимается.
 */
function readSshModeEnv(env: NodeJS.ProcessEnv): SshMode | undefined {
  const raw = env[SSH_MODE_ENV];
  if (raw === undefined || raw === '') return undefined;
  if ((SSH_MODE_VALUES as readonly string[]).includes(raw)) {
    return raw as SshMode;
  }
  throw new Error(
    `[config] невалидное значение ${SSH_MODE_ENV}="${raw}": ` +
      `ожидается одно из ${SSH_MODE_VALUES.map((mode) => `'${mode}'`).join(', ')}`,
  );
}

/**
 * Эффективный режим инстанса — приоритет
 * **env > runtime > config.yaml > default**.
 *
 * Функция чистая (без I/O): её читает HTTP-роут runtime-настройки, поэтому
 * смена режима из UI применяется без рестарта.
 */
export function resolveSshMode(
  configValue?: SshMode,
  runtimeValue?: SshMode,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSshMode {
  const envValue = readSshModeEnv(env);
  if (envValue) return { value: envValue, source: 'env', envLocked: true };
  if (runtimeValue) return { value: runtimeValue, source: 'runtime', envLocked: false };
  if (configValue) return { value: configValue, source: 'config', envLocked: false };
  return { value: DEFAULT_SSH_MODE, source: 'default', envLocked: false };
}

/**
 * Живое состояние режима инстанса (ADR-023).
 *
 * Хранит runtime-значение в памяти (инициализируется из `settings.json`/PG при
 * старте, обновляется роутом `/api/v2/settings/ssh`).
 */
export interface LiveSshMode {
  getRuntime(): SshMode | undefined;
  setRuntime(next: SshMode | undefined): void;
  resolve(): ResolvedSshMode;
  getMode(): SshMode;
}

/**
 * Собрать живое состояние режима инстанса.
 *
 * Fail-closed: env проверяется **сразу** (при создании) — невалидный
 * `SYNTH_SSH_MODE` обрывает старт процесса (живое состояние собирается при
 * инициализации), а не всплывает позже, на первом же запросе.
 */
export function createLiveSshMode(params: {
  config?: SshMode;
  runtime?: SshMode;
  env?: NodeJS.ProcessEnv;
}): LiveSshMode {
  let runtime = params.runtime;
  const env = params.env ?? process.env;
  // Проверка env на старте: невалидное значение — ошибка конфигурации.
  resolveSshMode(params.config, runtime, env);
  const resolve = (): ResolvedSshMode => resolveSshMode(params.config, runtime, env);
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next;
    },
    resolve,
    getMode: () => resolve().value,
  };
}

/**
 * Модель по умолчанию инстанса — явная пара `provider` + `model`.
 *
 * Задаётся в UI (раздел «Модели») и хранится в runtime-настройках
 * (`{dataDir}/settings.json`, ключ `defaultModel`); config.yaml
 * (`llm.defaultProvider`/`llm.defaultModel`) — только fallback. Используется
 * для новых сессий (в т.ч. из внешних событий) и как признак «дефолтной»
 * модели/провайдера в ответах `/api/v2/models`/`/api/v2/providers`.
 */
export interface DefaultModelPair {
  provider: string;
  model: string;
}

export interface RuntimeSettings {
  /** Рабочий каталог по умолчанию, заданный через UI (раздел «Проекты»). */
  workspace?: string;
  /** Глобальные настройки доступности MCP-серверов по режимам plan/act. */
  mcpServers?: Record<string, McpServerToolSettings>;
  /** Глобальный тумблер LLM Gateway (ADR-036): включается/выключается через UI (только ADMIN). */
  llmGateway?: Partial<LlmGatewayRuntimeSettings>;
  /** Глобальные настройки секции «Безопасность» (защищённые пути). */
  security?: Partial<SecurityRuntimeSettings>;
  /** ADR-071 §2.3: глобальная политика включения встроенных инструментов (админка). */
  toolsPolicy?: ToolsPolicy;
  /** Режим предъявления инструментов (`tools.mode`, админка). */
  toolsMode?: ToolsMode;
  /** Порог `auto` (`tools.modeThreshold`, админка). */
  toolsModeThreshold?: number;
  /** Потолок загруженных через `tool_search` тулов (`tools.maxLoaded`, админка). */
  toolsMaxLoaded?: number;
  /** ADR-071 §2.3: глобальная политика включения MCP-инструментов (админка). */
  mcpPolicy?: ToolsPolicy;
  /** ADR-071 §2.6: instance-wide отключение инструментов (админка). */
  toolsDisabled?: ToolsDisabledConfig;
  /** ADR-126 §11: instance-wide отключение скиллов группами/точечно (админка). */
  skillsDisabled?: SkillsDisabledRequest;
  /**
   * ADR-126 §11: сид для НОВЫХ проектов — скиллы, отключённые по умолчанию
   * (снимок при создании проекта).
   */
  skillsDisabledForNewProjects?: SkillsDisabledRequest;
  /** ADR-126 §11: глобальная политика включения скиллов (админка). */
  skillsPolicy?: ToolsPolicy;
  /**
   * ADR-126/ADR-069: runtime-override project-trust гейта
   * (`skills.trustedProjectDirs`). Применяется при старте — `restartRequired`.
   */
  skillsTrustedProjectDirs?: string[];
  /** Разовые идемпотентные миграции: имя → `true` (выполнено). */
  migrations?: Record<string, boolean>;
  /** ADR-071 §2.3.1: runtime-политика сетевого доступа пользовательских HTTP MCP. */
  mcpNetworkPolicy?: McpNetworkPolicy;
  /** Egress-политика: runtime override для `tools`/`webhooks` (админка). */
  egress?: Partial<Record<EgressPolicyScope, EgressPolicy | WebhooksEgressPolicy>>;
  /**
   * ADR-071 §2.6: откалиброванный chars-per-token по модели (promptChars /
   * usage.inputTokens). Используется для `estTokens`; отсутствие — дефолт 4.
   */
  tokenRatios?: Record<string, number>;
  /** Агент по умолчанию (админка «Агенты»); отсутствие — `DEFAULT_AGENT_ID`. */
  defaultAgent?: string;
  /** Модель по умолчанию инстанса (админка «Модели»); отсутствие — fallback из config. */
  defaultModel?: DefaultModelPair;
  /**
   * ADR-075: политика для абсолютного workspace вне `workspacesRoot`
   * (`confirm` | `deny`); отсутствие — значение из config.yaml/env.
   */
  workspacePolicy?: WorkspaceOutsideRootPolicy;
  /** ADR-089: runtime-настройки раздела «События» (админка). */
  events?: Partial<EventsRuntimeSettings>;
  /** ADR-084: runtime-настройки decision-слоя (админка). */
  decision?: DecisionRuntimeSettings;
  /** ADR-094: runtime-настройки наблюдаемости (`metrics.enabled`). */
  metrics?: MetricsRuntimeSettings;
  /**
   * PROP-132: runtime-настройка мастер-выключателя терминалов
   * (`terminal.enabled`). Применяется сразу (`TerminalService.setEnabled`).
   */
  terminal?: TerminalRuntimeSettings;
  /** ADR-133: runtime-настройки проверки обновлений (`updates.check`). */
  updates?: UpdatesRuntimeSettings;
  /**
   * Этап 1 roadmap 0.13 (блок 4): runtime-патч секции `background` (реестр
   * фоновых прогонов: мастер-выключатель, лимиты, предел лога, retention).
   * Применяется **сразу** (сервисы и pruner'ы читают резолвер на каждый
   * вызов) — `restartRequired: false` в API.
   */
  background?: BackgroundRuntimeSettings;
  /**
   * ADR-149 (остаток п.2): runtime-патч секции `recovery` — бюджет
   * автовосстановления прерванных ходов (мастер-выключатель, попытки на ход,
   * детект crash-loop). Применяется при **следующем** старте процесса
   * (boot-контур читает бюджет один раз) — `restartRequired: true` в API.
   */
  recovery?: RecoveryRuntimeSettings;
  /**
   * Журнал решений по подтверждениям прав (`scope:'permission'`):
   * режим (`decisions`|`all`) и срок хранения записей. Применяется **сразу** —
   * журнал и retention-прунер читают резолвер, рестарт не нужен.
   * `config.yaml` секцию не задаёт (приоритет env > runtime > дефолт).
   */
  audit?: AuditRuntimeSettings;
  /**
   * Правила подтверждений **по умолчанию** (`permission.rules`): база для
   * сессий без собственного `settings.permission` и `fallback`-слой резолва
   * прав. Runtime **заменяет** карту `config.permission.rules` целиком,
   * применяется **сразу** (оркестратор получает её дефолтом при сборке хода);
   * `askTimeoutMs` этой секцией не управляется.
   */
  permission?: PermissionRuntimeSettings;
  /** ADR-090: runtime-настройки секции `plugins` (админка, слой плагинов). */
  plugins?: Partial<PluginsRuntimeSettings>;
  /**
   * ADR-099: runtime-override секции `proxy` (админка). Секретов не содержит:
   * пароль Basic — только `SYNTH_PROXY_PASSWORD`/`{dataDir}/secrets/proxy-password`.
   * Применяется при следующем старте процесса (dispatcher start-only).
   */
  proxy?: Partial<ProxyConfig>;
  /**
   * ADR-115: runtime-настройки вложений сообщений (админка). Частичный патч
   * секции `attachments`; применяется **сразу** (сервис вложений, промпт и
   * GC читают резолвер на каждый вызов), без рестарта. В `modalityModels`
   * допускается `null` — снятие записи семейства (ADR-115).
   */
  attachments?: AttachmentsRuntimeSettings;
  /**
   * Политика ограничения контекстного окна (`context.windowPolicy`):
   * `off` | `warn` | `enforce`. Применяется **сразу** — оркестратор читает
   * резолвер перед каждым LLM-вызовом (без рестарта).
   */
  contextWindowPolicy?: ContextWindowPolicy;
  /**
   * Предохранитель объёма промпта саб-агента (`agents.subagentMaxInputTokens`):
   * `0` — без ограничения. Применяется **сразу** — оркестратор читает
   * резолвер при сборке `task` extra (без рестарта).
   */
  subagentMaxInputTokens?: number;
  /**
   * Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`):
   * import/export/fork/merge, `0` — без ограничения. Применяется **сразу** —
   * лимитер читает резолвер на каждый запрос (без рестарта).
   */
  sessionOpsPerMinute?: number;
  /**
   * ADR-157: лимиты на пользователя/проект по стоимости и токенам
   * (`defaults`/`users`/`projects`). Применяются **сразу** — оценщик читает
   * правила на каждое решение (`restartRequired: false`); кеш расхода (30 с)
   * сбрасывается на мутации правил.
   */
  budgets?: BudgetsConfig;
  /**
   * Runtime-секция `auth` (TTL cookie-сессии, минуты).
   *
   * Применяется **сразу** (`restartRequired: false`) — cookie новых логинов
   * выдаётся с текущим TTL, а возраст уже выданных проверяется по `iat`
   * против **текущего** значения (B1: сокращение TTL истекает их сразу).
   * Приоритет — env `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES`
   * > runtime > config.yaml > 1440 (резолвер `resolveSessionMaxAge`).
   */
  auth?: AuthRuntimeSettings;
  /**
   * Дефолты оптимизации контекста для **новых** сессий (`context.defaults`).
   * Частичный патч: применяется сразу — менеджер сессий читает резолвер при
   * создании (без рестарта); существующие сессии не меняются.
   */
  contextDefaults?: Partial<ContextDefaults>;
  /**
   * Instance-wide лимиты заметок сессии (`context.stickyNotes`): максимум
   * заметок и символов. Применяются **сразу** — core-фабрика сессий читает
   * резолвер при каждой операции с заметкой (без рестарта); существующие
   * заметки не удаляются и не обрезаются.
   */
  stickyNotesLimits?: Partial<StickyNotesLimits>;
  /** Instance-wide лимиты проектных инструкций (`instructions`), live-резолвер. */
  instructionsLimits?: Partial<InstructionsLimits>;
  /**
   * PROP-124: режим работы инстанса с SSH-ключами (`tools`|`agent`).
   * Runtime-override секции `ssh` (админка «SSH-ключи»); применяется сразу.
   */
  sshMode?: SshMode;
  /**
   * ADR-135: runtime-каталог профилей исполнения и дефолты (`execution`).
   *
   * Секция **admin-owned**: администратор управляет каталогом профилей и
   * дефолтами через `GET/PUT/DELETE /api/v2/settings/execution`. Приоритет
   * эффективного значения — **env/CLI > runtime > config.yaml**; применяется
   * при старте процесса (`execution` — параметр запуска, инвариант 24 →
   * `restartRequired`).
   */
  execution?: ExecutionRuntimeSettings;
}

/**
 * Мёржит runtime-настройки LLM Gateway (из {dataDir}/settings.json) поверх
 * конфига из config.yaml. Runtime приоритетнее: включается/выключается шлюз
 * через UI без правки конфига. Возвращает undefined, если ни конфига, ни
 * runtime-настроек нет (шлюз не применяется — обратная совместимость).
 */
export function mergeLlmGatewayConfig(
  base: LLMGatewayConfig | undefined,
  runtime: Partial<LlmGatewayRuntimeSettings>,
): LLMGatewayConfig | undefined {
  const hasRuntime = !!runtime && Object.keys(runtime).length > 0;
  if (!base && !hasRuntime) return undefined;
  return {
    // ADR-147: единый дефолт для всех профилей — включён (opt-out явный).
    enabled: runtime.enabled ?? base?.enabled ?? true,
    inputMode: runtime.inputMode ?? base?.inputMode ?? 'obfuscate',
    logPayloads: runtime.logPayloads ?? base?.logPayloads ?? false,
    payloadLogPath: base?.payloadLogPath ?? '',
    rateLimit: {
      userPerMinute: runtime.rateLimit?.userPerMinute ?? base?.rateLimit?.userPerMinute ?? DEFAULT_LLM_GATEWAY_RATE_LIMIT.userPerMinute,
      providerPerMinute: runtime.rateLimit?.providerPerMinute ?? base?.rateLimit?.providerPerMinute ?? DEFAULT_LLM_GATEWAY_RATE_LIMIT.providerPerMinute,
    },
    audit: base?.audit ?? { enabled: true, logPath: '' },
  };
}

/**
 * Мёржит runtime-настройки секции «Безопасность» (`protectedPaths.enabled`,
 * `askTimeoutMs`, `promptInjection`) поверх конфига из config.yaml. Runtime
 * приоритетнее. Возвращает undefined, если ни конфига, ни runtime-настроек нет.
 *
 * `promptInjection` мёржится **по полям**: `enabled`/`mode` — runtime > base >
 * дефолты схемы (`enabled: true`, `mode: 'flag'`), а `wrapContent` — только из
 * базы (runtime его не перекрывает: это deployment-политика обёртки tool-контента).
 * Env-слой (`SYNTH_SECURITY_PROMPT_INJECTION_ENABLED`/`…_MODE`) здесь **не**
 * применяется — его накладывает `resolvePromptInjection` в точках сборки и в
 * роуте `/api/v2/settings/security` (единый приоритет env > runtime > config).
 *
 * askTimeoutMs не входит в SecurityConfig (это permission-настройка), поэтому
 * возвращается как доп. поле — потребитель (onSecurityChange) пробрасывает его
 * в дефолтный permission-конфиг оркестратора.
 *
 * ADR-099: `security.tls` **намеренно не входит** в runtime-настройки UI. Доверие
 * TLS/CA — стартовая конфигурация процесса: оно применяется один раз при старте
 * (`initTlsTrust`, до первого исходящего запроса) и строит глобальный
 * undici-dispatcher/читает PEM-файлы. Node не перечитывает CA на лету, а смена
 * политики доверия во время работы небезопасна (смена MITM-периметра без рестарта),
 * поэтому `tls` резолвится напрямую из `config.security.tls` + env `SYNTH_TLS_*`
 * (`resolveTlsTrust`, ADR-023), независимо от этой функции. Возвращаемый
 * `SecurityConfig` здесь несёт только runtime-изменяемые поля
 * (`promptInjection`/`protectedPaths`/`secretKey`/`askTimeoutMs`); потребители
 * (`onSecurityChange`, оркестратор) `tls` не читают — потери доверия нет.
 */
export function mergeSecurityConfig(
  base: SecurityConfig | undefined,
  runtime: Partial<SecurityRuntimeSettings>,
): (SecurityConfig & { askTimeoutMs?: number }) | undefined {
  const hasRuntime = !!runtime && Object.keys(runtime).length > 0;
  if (!base && !hasRuntime) return undefined;
  return {
    promptInjection: {
      enabled:
        runtime.promptInjection?.enabled
        ?? base?.promptInjection?.enabled
        ?? DEFAULT_PROMPT_INJECTION_CONFIG.enabled,
      // `wrapContent` — только база: runtime-настройкой не управляется.
      wrapContent: base?.promptInjection?.wrapContent ?? DEFAULT_PROMPT_INJECTION_CONFIG.wrapContent,
      mode:
        runtime.promptInjection?.mode
        ?? base?.promptInjection?.mode
        ?? DEFAULT_PROMPT_INJECTION_CONFIG.mode,
    },
    protectedPaths: {
      enabled: runtime.protectedPaths?.enabled ?? base?.protectedPaths?.enabled ?? true,
    },
    // PROP-136: журнал исполнений команд — не runtime-настройка, переносим из
    // config (иначе объект терял бы поле и тип `SecurityConfig` расходился).
    commandAudit: base?.commandAudit ?? { enabled: false, retentionDays: 30, path: '' },
    // PROP-136b: зеркальный чекер команд — стартовая конфигурация процесса
    // (провайдер строится при старте), runtime её не меняет.
    commandPolicy: base?.commandPolicy ?? {
      enabled: false,
      provider: 'http',
      url: '',
      tokenSecret: '',
      failMode: 'open',
      timeoutMs: 2_000,
      opaPath: '/v1/data/synth/exec/decision',
    },
    // PROP-145 (фаза 4b): авто-захват в vault — не runtime-настройка
    // (security-конфиг, применяется при старте). Переносим из config как есть:
    // без этого секция терялась бы, как только появились runtime-настройки
    // безопасности, и авто-захват молча выключался бы (дефолт `off`).
    obfuscation: base?.obfuscation,
    // ADR-076: мастер-ключ не относится к runtime-настройкам UI — переносим из config.
    secretKey: base?.secretKey ?? '',
    askTimeoutMs: runtime.askTimeoutMs
      ?? (base as SecurityConfig & { askTimeoutMs?: number })?.askTimeoutMs
      ?? DEFAULT_ASK_TIMEOUT_MS,
  };
}

/**
 * ADR-071 §2.3.1: мёржит runtime-политику сетевого доступа MCP поверх config.yaml.
 * Runtime приоритетнее; при отсутствии обоих возвращает undefined (вызывающий
 * подставляет дефолт `DEFAULT_MCP_NETWORK_POLICY`).
 */
export function mergeMcpNetworkPolicy(
  base: McpNetworkPolicy | undefined,
  runtime: McpNetworkPolicy | undefined,
): McpNetworkPolicy | undefined {
  if (!runtime && !base) return undefined;
  return {
    mode: runtime?.mode ?? base?.mode ?? 'deny',
    list: runtime?.list ?? base?.list ?? [],
    exceptions: runtime?.exceptions ?? base?.exceptions ?? [],
  };
}

/**
 * Egress-политика: runtime override поверх config.yaml. Runtime приоритетнее;
 * отсутствие обоих — undefined (вызывающий подставляет встроенный дефолт).
 */
export function mergeEgressPolicy<T extends EgressPolicy | WebhooksEgressPolicy>(
  base: T | undefined,
  runtime: T | undefined,
): T | undefined {
  if (!runtime && !base) return undefined;
  return {
    mode: runtime?.mode ?? base?.mode ?? 'deny',
    list: [...(runtime?.list ?? base?.list ?? [])],
    exceptions: [...(runtime?.exceptions ?? base?.exceptions ?? [])],
  } as T;
}

/**
 * ADR-089: мёржит runtime-настройки раздела «События» (админка) поверх config.yaml.
 * Runtime приоритетнее; отсутствие полей — значения из config, затем дефолты.
 */
export function mergeEventsConfig(
  base: SynthConfig['events'] | undefined,
  runtime: Partial<EventsRuntimeSettings>,
): EventsRuntimeSettings {
  const r = runtime ?? {};
  return {
    enabled: r.enabled ?? base?.enabled ?? true,
    defaultMode: r.defaultMode ?? base?.defaultMode ?? 'bound',
    ephemeralTtl: r.ephemeralTtl ?? base?.ephemeralTtl ?? '24h',
    journalRetentionDays: r.journalRetentionDays ?? base?.journalRetentionDays ?? 30,
    allowedSources: r.allowedSources ?? base?.allowedSources ?? [],
    unknownAgentTemplate: r.unknownAgentTemplate ?? base?.unknownAgentTemplate ?? 'drop',
    keyRateLimitPerMinute: r.keyRateLimitPerMinute ?? base?.keyRateLimitPerMinute ?? 0,
    decisionRouting: r.decisionRouting ?? base?.decisionRouting ?? false,
    autoBind: r.autoBind ?? base?.autoBind ?? false,
    autoBindAgentTemplate: r.autoBindAgentTemplate ?? base?.autoBindAgentTemplate ?? '',
    identityMap: r.identityMap ?? base?.identityMap ?? {},
  };
}

/**
 * ADR-084: мёржит runtime-настройки decision-слоя (админка) поверх config.yaml
 * `decision`. Runtime приоритетнее; отсутствие полей — значения из config,
 * затем дефолты схемы. Возвращает полный `DecisionConfig` (все поля заданы).
 */
export function mergeDecisionConfig(
  base: DecisionConfig | undefined,
  runtime: Partial<DecisionRuntimeSettings>,
): DecisionConfig {
  const r = runtime ?? {};
  return {
    enabled: r.enabled ?? base?.enabled ?? false,
    provider: r.provider ?? base?.provider ?? '',
    model: r.model ?? base?.model ?? '',
    confidenceThreshold: r.confidenceThreshold ?? base?.confidenceThreshold ?? 0.6,
    escalationProvider: r.escalationProvider ?? base?.escalationProvider ?? '',
    escalationModel: r.escalationModel ?? base?.escalationModel ?? '',
  };
}

/** Конвенциональный каталог deploy-плагинов в образе (Ф5в). */
export const DEFAULT_PLUGIN_DEPLOY_DIR = '/opt/synth/plugins';

/**
 * ADR-090 / ADR-023: мёржит runtime-настройки секции `plugins` поверх
 * config.yaml. Runtime приоритетнее; отсутствие поля — значения из config,
 * затем дефолты схемы `pluginsConfigSchema` (`defaults.ts`).
 *
 * Возвращает полный `PluginsConfig` (все ключи заданы) — потребитель
 * (загрузчик плагинов Ф1, `SystemPromptComposer` Ф3) не различает источник.
 */
export function mergePluginsConfig(
  base: PluginsConfig | undefined,
  runtime: Partial<PluginsRuntimeSettings>,
): PluginsConfig {
  const r = runtime ?? {};
  const registry =
    normalizePluginRegistry(r.registry ?? base?.registry ?? DEFAULT_PLUGIN_REGISTRY) ||
    DEFAULT_PLUGIN_REGISTRY;
  const trustedRegistries: string[] = [];
  for (const value of r.trustedRegistries ?? base?.trustedRegistries ?? DEFAULT_PLUGIN_TRUSTED_REGISTRIES) {
    const normalized = normalizePluginRegistry(value);
    if (normalized && !trustedRegistries.includes(normalized)) trustedRegistries.push(normalized);
  }
  return {
    registry,
    trustedRegistries,
    enabled: r.enabled ?? base?.enabled ?? true,
    runtimeInstall: r.runtimeInstall ?? base?.runtimeInstall ?? 'deny',
    trustFloor: r.trustFloor ?? base?.trustFloor ?? 'trusted',
    scan: r.scan ?? base?.scan ?? 'enabled',
    allowlist: r.allowlist ?? base?.allowlist ?? [],
    denylist: r.denylist ?? base?.denylist ?? [],
    remoteAllowlist: r.remoteAllowlist ?? base?.remoteAllowlist ?? [],
    exactHostExceptions: r.exactHostExceptions ?? base?.exactHostExceptions ?? '',
    promptBlockMaxChars: r.promptBlockMaxChars ?? base?.promptBlockMaxChars ?? 4000,
    executionEnabled: r.executionEnabled ?? base?.executionEnabled ?? false,
    llmFilterTimeoutMs: r.llmFilterTimeoutMs ?? base?.llmFilterTimeoutMs ?? DEFAULT_LLM_FILTER_TIMEOUT_MS,
    // Ф5в: deploy-каталог/PVC (путь внутри контейнера) и доверие deploy-бандлов.
    deployDir: r.deployDir ?? base?.deployDir ?? DEFAULT_PLUGIN_DEPLOY_DIR,
    // Дефолт — как в схеме (`pluginsConfigSchema`): образные бандлы доверены
    // ровно настолько, насколько доверен образ; при trustFloor=trusted (дефолт)
    // установка проходит.
    deployTrust: r.deployTrust ?? base?.deployTrust ?? 'trusted',
    managedReadonly: r.managedReadonly ?? base?.managedReadonly ?? true,
    // ADR-090 (WP-F): провайдер/модель эмбеддингов для `facade.embed`.
    // Пусто — сервис эмбеддингов не сконфигурирован (плагин получает ошибку
    // `plugin.embedding_not_configured` и решает сам, деградировать ли).
    embeddingProvider: r.embeddingProvider ?? base?.embeddingProvider ?? '',
    embeddingModel: r.embeddingModel ?? base?.embeddingModel ?? '',
    // ADR-160: инстансный дефолт провайдера памяти — только config.yaml/env
    // (runtime-секция его не управляет).
    memory: { defaultProvider: base?.memory?.defaultProvider ?? '' },
    // Ф7: серверная политика плагинов в гибриде. Режим и список мержатся
    // по отдельности (runtime может переключить режим, не затирая список).
    hybrid: {
      mode: r.hybrid?.mode ?? base?.hybrid?.mode ?? 'off',
      allow: r.hybrid?.allow ?? base?.hybrid?.allow ?? [],
    },
  };
}

/**
 * ADR-115: нормализовать назначения aux-моделей (только валидные ссылки,
 * канонический порядок ключей — иначе `sameAttachments` сравнивал бы разный
 * порядок ключей как разные секции).
 *
 * Невалидная ссылка (пустой `provider`/`model`) трактуется как отсутствие
 * настройки: значение из `config.yaml` не валидируется по каталогу (это
 * ответственность владельца конфига), но мусор в нём не должен попадать в
 * эффективные настройки.
 */
function normalizeModalityModels(
  assignments?: ModalityModelAssignments,
): ModalityModelAssignments {
  const result: ModalityModelAssignments = {};
  for (const family of ATTACHMENT_FAMILIES) {
    const ref = assignments?.[family];
    if (!ref) continue;
    const provider = typeof ref.provider === 'string' ? ref.provider.trim() : '';
    const model = typeof ref.model === 'string' ? ref.model.trim() : '';
    if (!provider || !model) continue;
    result[family] = { provider, model };
  }
  return result;
}

/**
 * ADR-115: наложить runtime-патч `modalityModels` на базу (config.yaml).
 *
 * - ключа семейства нет в патче → запись базы сохраняется (runtime дополняет);
 * - `null` → запись удаляется (настройка снимается, вложение снова
 *   отбрасывается с путём в workspace, если модель его не принимает);
 * - объект → заменяет запись семейства (валидность по каталогу проверяет
 *   `PUT /api/v2/settings/attachments`, не резолвер);
 * - пустая ссылка → запись считается снятой.
 */
export function mergeModalityModels(
  base: ModalityModelAssignments | undefined,
  patch: ModalityModelsRuntimePatch | undefined,
): ModalityModelAssignments {
  const merged = normalizeModalityModels(base);
  if (!patch) return merged;

  for (const family of ATTACHMENT_FAMILIES) {
    if (!(family in patch)) continue;
    const value = patch[family];
    if (value === undefined) continue;
    if (value === null) {
      delete merged[family];
      continue;
    }
    const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    if (!provider || !model) {
      delete merged[family];
      continue;
    }
    merged[family] = { provider, model };
  }
  return merged;
}

/**
 * ADR-115: нормализовать секцию `attachments` до полного вида (вложенные
 * `modalities`, назначения `modalityModels`, сжатие по семействам, миниатюры
 * и список префиксов мёржатся с дефолтами схемы).
 */
function normalizeAttachments(config?: AttachmentsConfigInput): AttachmentsSettings {
  const defaults = defaultConfig.attachments;
  return {
    ...defaults,
    ...(config ?? {}),
    modalities: { ...defaults.modalities, ...(config?.modalities ?? {}) },
    allowedMimePrefixes: [...(config?.allowedMimePrefixes ?? defaults.allowedMimePrefixes)],
    modalityModels: normalizeModalityModels(config?.modalityModels),
    compression: normalizeCompression(config?.compression),
    thumbnail: mergeDefined(defaults.thumbnail, config?.thumbnail),
    maxChunkBytes: config?.maxChunkBytes ?? defaults.maxChunkBytes,
    maxActiveUploadsPerSession:
      config?.maxActiveUploadsPerSession ?? defaults.maxActiveUploadsPerSession,
    maxActiveUploads: config?.maxActiveUploads ?? defaults.maxActiveUploads,
    maxStagingBytesPerOwner:
      config?.maxStagingBytesPerOwner ?? defaults.maxStagingBytesPerOwner,
    maxStagingObjectsPerOwner:
      config?.maxStagingObjectsPerOwner ?? defaults.maxStagingObjectsPerOwner,
  };
}

/**
 * ADR-115: нормализовать сжатие — дефолты схемы ← config.yaml, поле в поле и
 * по семействам (частичный конфиг не должен терять дефолты соседних полей).
 */
function normalizeCompression(config?: CompressionRuntimePatch): AttachmentsSettings['compression'] {
  const defaults = defaultConfig.attachments.compression;
  return {
    enabled: config?.enabled ?? defaults.enabled,
    image: mergeDefined(defaults.image, config?.image),
    video: mergeDefined(defaults.video, config?.video),
    audio: mergeDefined(defaults.audio, config?.audio),
  };
}

/** Наложить заданные поля патча на базу (`undefined` не перекрывает базу). */
function mergeDefined<T extends object>(base: T, patch?: Partial<T>): T {
  const merged = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined) merged[key] = value;
  }
  return merged as unknown as T;
}

/** Скалярные env-ключи секции `attachments` (ADR-115). */
const ATTACHMENTS_ENV_SCALARS: ReadonlyArray<{
  key: keyof AttachmentsSettings;
  env: string;
  type: 'boolean' | 'number';
  /** `gcDays` допускает 0; у лимитов — строго положительные. */
  allowZero?: boolean;
  /** Нижняя граница для числовых ключей (перекрывает `allowZero`). */
  min?: number;
}> = [
  { key: 'enabled', env: 'SYNTH_ATTACHMENTS_ENABLED', type: 'boolean' },
  { key: 'workspaceFallback', env: 'SYNTH_ATTACHMENTS_WORKSPACE_FALLBACK', type: 'boolean' },
  { key: 'maxBytesPerFile', env: 'SYNTH_ATTACHMENTS_MAX_BYTES_PER_FILE', type: 'number' },
  { key: 'maxFilesPerMessage', env: 'SYNTH_ATTACHMENTS_MAX_FILES_PER_MESSAGE', type: 'number' },
  { key: 'maxBytesPerSession', env: 'SYNTH_ATTACHMENTS_MAX_BYTES_PER_SESSION', type: 'number' },
  { key: 'gcDays', env: 'SYNTH_ATTACHMENTS_GC_DAYS', type: 'number', allowZero: true },
  // ADR-115: размер части chunked-загрузки — не меньше 1 КиБ (как в схеме).
  { key: 'maxChunkBytes', env: 'SYNTH_ATTACHMENTS_MAX_CHUNK_BYTES', type: 'number', min: 1024 },
  // ADR-115: пределы числа одновременных chunked-загрузок (на сессию и глобально).
  { key: 'maxActiveUploadsPerSession', env: 'SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS_PER_SESSION', type: 'number' },
  { key: 'maxActiveUploads', env: 'SYNTH_ATTACHMENTS_MAX_ACTIVE_UPLOADS', type: 'number' },
  // Квота staging-загрузок на владельца: `0` — без ограничения (как `gcDays`).
  { key: 'maxStagingBytesPerOwner', env: 'SYNTH_ATTACHMENTS_MAX_STAGING_BYTES_PER_OWNER', type: 'number', allowZero: true },
  { key: 'maxStagingObjectsPerOwner', env: 'SYNTH_ATTACHMENTS_MAX_STAGING_OBJECTS_PER_OWNER', type: 'number', allowZero: true },
];

/**
 * ADR-115: прочитать env-значения секции `attachments`.
 *
 * Валидное значение фиксируется в `envLocked` (runtime его не перекрывает);
 * невалидное — warn и игнор (fail-soft, как у `applyEnvOverrides`). Список
 * MIME-префиксов через env не задаётся (остаётся в config.yaml).
 */
function readAttachmentsEnv(env: NodeJS.ProcessEnv): {
  values: Partial<AttachmentsSettings>;
  locked: string[];
} {
  const values: Partial<AttachmentsSettings> = {};
  const locked: string[] = [];

  for (const def of ATTACHMENTS_ENV_SCALARS) {
    const raw = env[def.env];
    if (raw === undefined || raw === '') continue;

    if (def.type === 'boolean') {
      const value = raw.toLowerCase();
      if (value === 'true' || value === '1') {
        (values as Record<string, unknown>)[def.key] = true;
        locked.push(def.key);
      } else if (value === 'false' || value === '0') {
        (values as Record<string, unknown>)[def.key] = false;
        locked.push(def.key);
      } else {
        console.warn(`[config] невалидное значение ${def.env}="${raw}" (ожидается boolean) — игнорируется`);
      }
      continue;
    }

    const n = Number(raw);
    const min = def.min ?? (def.allowZero ? 0 : 1);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) {
      const expected = def.min !== undefined ? `≥ ${def.min}` : def.allowZero ? '≥ 0' : '> 0';
      console.warn(`[config] невалидное значение ${def.env}="${raw}" (ожидается целое ${expected}) — игнорируется`);
      continue;
    }
    (values as Record<string, unknown>)[def.key] = n;
    locked.push(def.key);
  }

  const rawModalities = env.SYNTH_ATTACHMENTS_MODALITIES;
  if (rawModalities !== undefined && rawModalities !== '') {
    const parsed = parseAttachmentsModalities(rawModalities);
    if (parsed) {
      values.modalities = parsed;
      locked.push('modalities');
    }
  }

  return { values, locked };
}

/** Сравнение двух полных секций `attachments` (для источника `config`). */
function sameAttachments(a: AttachmentsSettings, b: AttachmentsSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * ADR-115: эффективные настройки вложений — приоритет
 * **env > runtime > config.yaml > defaults**.
 *
 * Функция чистая (без I/O): её вызывают сервис вложений (`upload`), промпт
 * (`POST /sessions/:id/prompt`) и GC на **каждый** вызов — поэтому runtime-
 * изменения из админки применяются без рестарта. Поля, заданные env, попадают
 * в `envLocked` и не перезаписываются runtime.
 */
export function resolveAttachmentsSettings(params: {
  config?: AttachmentsConfigInput;
  runtime?: AttachmentsRuntimeSettings;
  env?: NodeJS.ProcessEnv;
}): ResolvedAttachmentsSettings {
  const defaults = normalizeAttachments(undefined);
  const base = normalizeAttachments(params.config);
  const runtime = params.runtime ?? {};
  const { values: envValues, locked } = readAttachmentsEnv(params.env ?? process.env);
  const lockedSet = new Set(locked);

  /** Runtime-патч без env-зафиксированных полей. */
  const patch: AttachmentsRuntimeSettings = {};
  for (const key of Object.keys(runtime) as Array<keyof AttachmentsSettings>) {
    if (lockedSet.has(key)) continue;
    (patch as Record<string, unknown>)[key] = runtime[key];
  }
  const patchModalities = patch.modalities
    ? { ...base.modalities, ...patch.modalities }
    : undefined;
  // ADR-115: назначения aux-моделей мержатся **по семействам** (runtime
  // дополняет config, `null` снимает запись семейства).
  const modalityModels = mergeModalityModels(
    base.modalityModels,
    patch.modalityModels as ModalityModelsRuntimePatch | undefined,
  );
  // ADR-115: сжатие и миниатюры — частичный runtime-патч мёржится поверх базы
  // **по полям и семействам** (патч `{image:{maxSidePx}}` не должен сбрасывать
  // остальные настройки сжатия).
  const compression: AttachmentsSettings['compression'] = patch.compression
    ? {
        enabled: patch.compression.enabled ?? base.compression.enabled,
        image: mergeDefined(base.compression.image, patch.compression.image),
        video: mergeDefined(base.compression.video, patch.compression.video),
        audio: mergeDefined(base.compression.audio, patch.compression.audio),
      }
    : base.compression;
  const thumbnail = patch.thumbnail
    ? mergeDefined(base.thumbnail, patch.thumbnail)
    : base.thumbnail;

  const effective: AttachmentsSettings = {
    enabled: envValues.enabled ?? patch.enabled ?? base.enabled,
    modalities: envValues.modalities ?? patchModalities ?? base.modalities,
    maxBytesPerFile: envValues.maxBytesPerFile ?? patch.maxBytesPerFile ?? base.maxBytesPerFile,
    maxFilesPerMessage: envValues.maxFilesPerMessage ?? patch.maxFilesPerMessage ?? base.maxFilesPerMessage,
    maxBytesPerSession: envValues.maxBytesPerSession ?? patch.maxBytesPerSession ?? base.maxBytesPerSession,
    allowedMimePrefixes: patch.allowedMimePrefixes
      ? [...patch.allowedMimePrefixes]
      : base.allowedMimePrefixes,
    workspaceFallback: envValues.workspaceFallback ?? patch.workspaceFallback ?? base.workspaceFallback,
    modalityModels,
    gcDays: envValues.gcDays ?? patch.gcDays ?? base.gcDays,
    compression,
    thumbnail,
    // env-скаляр приоритетнее runtime-патча (envLocked не даёт его перекрыть).
    maxChunkBytes: envValues.maxChunkBytes ?? patch.maxChunkBytes ?? base.maxChunkBytes,
    maxActiveUploadsPerSession:
      envValues.maxActiveUploadsPerSession
      ?? patch.maxActiveUploadsPerSession
      ?? base.maxActiveUploadsPerSession,
    maxActiveUploads: envValues.maxActiveUploads ?? patch.maxActiveUploads ?? base.maxActiveUploads,
    // Квота staging-загрузок: env-скаляр приоритетнее runtime-патча.
    maxStagingBytesPerOwner:
      envValues.maxStagingBytesPerOwner
      ?? patch.maxStagingBytesPerOwner
      ?? base.maxStagingBytesPerOwner,
    maxStagingObjectsPerOwner:
      envValues.maxStagingObjectsPerOwner
      ?? patch.maxStagingObjectsPerOwner
      ?? base.maxStagingObjectsPerOwner,
  };

  let source: AttachmentsSource;
  if (locked.length > 0) source = 'env';
  else if (Object.keys(patch).length > 0) source = 'runtime';
  else if (!sameAttachments(base, defaults)) source = 'config';
  else source = 'default';

  return { effective, source, envLocked: locked };
}

/**
 * ADR-115: живое состояние настроек вложений процесса.
 *
 * Хранит runtime-патч в памяти (инициализируется из `settings.json`/PG при
 * старте, обновляется роутом `/settings/attachments`). Резолвер синхронный —
 * его можно передавать в сервис вложений и pruner: они читают значение на
 * каждый вызов.
 */
export interface LiveAttachmentsSettings {
  /** Текущий runtime-патч. */
  getRuntime(): AttachmentsRuntimeSettings;
  /** Заменить runtime-патч (после записи в порт настроек). */
  setRuntime(next: AttachmentsRuntimeSettings): void;
  /** Полный резолв (источник + envLocked). */
  resolve(): ResolvedAttachmentsSettings;
  /** Эффективная секция (то, что читают сервис/промпт/pruner). */
  getConfig(): AttachmentsSettings;
}

/** Собрать живое состояние настроек вложений (ADR-115). */
export function createLiveAttachmentsSettings(params: {
  config?: AttachmentsConfigInput;
  runtime?: AttachmentsRuntimeSettings;
  env?: NodeJS.ProcessEnv;
}): LiveAttachmentsSettings {
  let runtime = params.runtime ?? {};
  const env = params.env ?? process.env;
  const resolve = (): ResolvedAttachmentsSettings =>
    resolveAttachmentsSettings({ config: params.config, runtime, env });
  return {
    getRuntime: () => runtime,
    setRuntime: (next) => {
      runtime = next ?? {};
    },
    resolve,
    getConfig: () => resolve().effective,
  };
}

/**
 * Runtime-настройки приложения (ADR-005).
 *
 * Хранятся одним JSON-файлом `{dataDir}/settings.json`. Запись атомарная:
 * временный файл `.tmp.{uuid}` → `rename()`. Значения переживают рестарт
 * сервера: при старте `createStandaloneApp` читает workspace отсюда и
 * применяет в приоритете над config.yaml.
 */
export class RuntimeSettingsStore implements SettingsRepository {
  private _locks = new Map<string, AsyncLock>();

  constructor(private _opts: { dataDir: string }) {}

  private _filePath(): string {
    return join(this._opts.dataDir, 'settings.json');
  }

  private _getLock(key: string): AsyncLock {
    if (!this._locks.has(key)) {
      this._locks.set(key, new AsyncLock());
    }
    return this._locks.get(key)!;
  }

  async load(): Promise<RuntimeSettings> {
    try {
      const data = await readFile(this._filePath(), 'utf-8');
      return JSON.parse(data) as RuntimeSettings;
    } catch {
      return {};
    }
  }

  async getWorkspace(): Promise<string | undefined> {
    const settings = await this.load();
    return settings.workspace;
  }

  async setWorkspace(workspace: string): Promise<void> {
    await this._update((current) => ({ ...current, workspace }));
  }

  async clearWorkspace(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.workspace;
      return next;
    });
  }

  async getMcpSettings(): Promise<Record<string, McpServerToolSettings>> {
    const settings = await this.load();
    return settings.mcpServers ?? {};
  }

  async setMcpSettings(servers: Record<string, McpServerToolSettings>): Promise<void> {
    await this._update((current) => ({ ...current, mcpServers: servers }));
  }

  async clearMcpSettings(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.mcpServers;
      return next;
    });
  }

  async getLlmGatewaySettings(): Promise<Partial<LlmGatewayRuntimeSettings>> {
    const settings = await this.load();
    return settings.llmGateway ?? {};
  }

  async setLlmGatewaySettings(config: Partial<LlmGatewayRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, llmGateway: config }));
  }

  async clearLlmGatewaySettings(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.llmGateway;
      return next;
    });
  }

  async getSecuritySettings(): Promise<Partial<SecurityRuntimeSettings>> {
    const settings = await this.load();
    return settings.security ?? {};
  }

  async setSecuritySettings(config: Partial<SecurityRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, security: config }));
  }

  async clearSecuritySettings(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.security;
      return next;
    });
  }

  /** ADR-071 §2.3: runtime-политика встроенных инструментов (админка), undefined — не задана. */
  async getToolsPolicy(): Promise<ToolsPolicy | undefined> {
    const settings = await this.load();
    return settings.toolsPolicy;
  }

  async setToolsPolicy(policy: ToolsPolicy): Promise<void> {
    await this._update((current) => ({ ...current, toolsPolicy: policy }));
  }

  async clearToolsPolicy(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.toolsPolicy;
      return next;
    });
  }

  /** Режим предъявления инструментов (`tools.mode`, админка), undefined — не задан. */
  async getToolsMode(): Promise<ToolsMode | undefined> {
    const settings = await this.load();
    return settings.toolsMode;
  }

  async setToolsMode(mode: ToolsMode): Promise<void> {
    await this._update((current) => ({ ...current, toolsMode: mode }));
  }

  async clearToolsMode(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.toolsMode;
      return next;
    });
  }

  /** Порог `auto` (`tools.modeThreshold`, админка), undefined — не задан. */
  async getToolsModeThreshold(): Promise<number | undefined> {
    const settings = await this.load();
    return settings.toolsModeThreshold;
  }

  async setToolsModeThreshold(threshold: number): Promise<void> {
    await this._update((current) => ({ ...current, toolsModeThreshold: threshold }));
  }

  async clearToolsModeThreshold(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.toolsModeThreshold;
      return next;
    });
  }

  /** Потолок загруженных через `tool_search` тулов (`tools.maxLoaded`, админка), undefined — не задан. */
  async getToolsMaxLoaded(): Promise<number | undefined> {
    const settings = await this.load();
    return settings.toolsMaxLoaded;
  }

  async setToolsMaxLoaded(maxLoaded: number): Promise<void> {
    await this._update((current) => ({ ...current, toolsMaxLoaded: maxLoaded }));
  }

  async clearToolsMaxLoaded(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.toolsMaxLoaded;
      return next;
    });
  }

  /** ADR-071 §2.3: runtime-политика MCP-инструментов (админка), undefined — не задана. */
  async getMcpPolicy(): Promise<ToolsPolicy | undefined> {
    const settings = await this.load();
    return settings.mcpPolicy;
  }

  async setMcpPolicy(policy: ToolsPolicy): Promise<void> {
    await this._update((current) => ({ ...current, mcpPolicy: policy }));
  }

  async clearMcpPolicy(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.mcpPolicy;
      return next;
    });
  }

  /** ADR-071 §2.6: instance-wide отключение инструментов (админка), undefined — не задано. */
  async getToolsDisabled(): Promise<ToolsDisabledConfig | undefined> {
    const settings = await this.load();
    return settings.toolsDisabled;
  }

  async setToolsDisabled(config: ToolsDisabledConfig): Promise<void> {
    await this._update((current) => ({ ...current, toolsDisabled: config }));
  }

  async clearToolsDisabled(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.toolsDisabled;
      return next;
    });
  }

  /** ADR-126 §11: instance-wide отключение скиллов (админка). */
  async getSkillsDisabled(): Promise<SkillsDisabledRequest | undefined> {
    const settings = await this.load();
    return settings.skillsDisabled;
  }

  async setSkillsDisabled(config: SkillsDisabledRequest): Promise<void> {
    await this._update((current) => ({ ...current, skillsDisabled: config }));
  }

  async clearSkillsDisabled(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.skillsDisabled;
      return next;
    });
  }

  /** ADR-126 §11: сид «отключено по умолчанию» для новых проектов. */
  async getSkillsDisabledForNewProjects(): Promise<SkillsDisabledRequest | undefined> {
    const settings = await this.load();
    return settings.skillsDisabledForNewProjects;
  }

  async setSkillsDisabledForNewProjects(config: SkillsDisabledRequest): Promise<void> {
    await this._update((current) => ({ ...current, skillsDisabledForNewProjects: config }));
  }

  async clearSkillsDisabledForNewProjects(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.skillsDisabledForNewProjects;
      return next;
    });
  }

  /** Разовые идемпотентные миграции: маркер выполненной миграции. */
  async getMigrationMarker(name: string): Promise<boolean> {
    const settings = await this.load();
    return settings.migrations?.[name] === true;
  }

  async setMigrationMarker(name: string): Promise<void> {
    await this._update((current) => ({
      ...current,
      migrations: { ...(current.migrations ?? {}), [name]: true },
    }));
  }

  /** ADR-126 §11: глобальная политика включения скиллов (админка). */
  async getSkillsPolicy(): Promise<ToolsPolicy | undefined> {
    const settings = await this.load();
    return settings.skillsPolicy;
  }

  async setSkillsPolicy(policy: ToolsPolicy): Promise<void> {
    await this._update((current) => ({ ...current, skillsPolicy: policy }));
  }

  async clearSkillsPolicy(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.skillsPolicy;
      return next;
    });
  }

  /**
   * ADR-126/ADR-069: runtime-override project-trust гейта
   * (`skills.trustedProjectDirs`); `undefined` — значение из config.yaml.
   */
  async getSkillsTrustedProjectDirs(): Promise<string[] | undefined> {
    const settings = await this.load();
    return settings.skillsTrustedProjectDirs;
  }

  async setSkillsTrustedProjectDirs(dirs: string[]): Promise<void> {
    await this._update((current) => ({ ...current, skillsTrustedProjectDirs: [...dirs] }));
  }

  async clearSkillsTrustedProjectDirs(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.skillsTrustedProjectDirs;
      return next;
    });
  }

  /** ADR-071 §2.6: chars-per-token модели (undefined — калибровки нет). */
  async getTokenRatio(model: string): Promise<number | undefined> {
    const settings = await this.load();
    return settings.tokenRatios?.[model];
  }

  async getTokenRatios(): Promise<Record<string, number>> {
    const settings = await this.load();
    return settings.tokenRatios ?? {};
  }

  /** ADR-071 §2.6: сохранить откалиброванный chars-per-token модели. */
  async setTokenRatio(model: string, ratio: number): Promise<void> {
    await this._update((current) => ({
      ...current,
      tokenRatios: { ...(current.tokenRatios ?? {}), [model]: ratio },
    }));
  }

  /** ADR-071 §2.3.1: runtime-политика сетевого доступа MCP (админка). */
  async getMcpNetworkPolicy(): Promise<McpNetworkPolicy | undefined> {
    const settings = await this.load();
    return settings.mcpNetworkPolicy;
  }

  async setMcpNetworkPolicy(policy: McpNetworkPolicy): Promise<void> {
    await this._update((current) => ({ ...current, mcpNetworkPolicy: policy }));
  }

  async clearMcpNetworkPolicy(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.mcpNetworkPolicy;
      return next;
    });
  }

  /** Egress-политика скоупа (`tools`/`webhooks`), undefined — не задана. */
  async getEgressPolicy(scope: EgressPolicyScope): Promise<EgressPolicy | WebhooksEgressPolicy | undefined> {
    const settings = await this.load();
    return settings.egress?.[scope];
  }

  async setEgressPolicy(scope: EgressPolicyScope, policy: EgressPolicy | WebhooksEgressPolicy): Promise<void> {
    await this._update((current) => ({
      ...current,
      egress: { ...(current.egress ?? {}), [scope]: policy },
    }));
  }

  async clearEgressPolicy(scope: EgressPolicyScope): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      if (next.egress) {
        const egress = { ...next.egress };
        delete egress[scope];
        if (Object.keys(egress).length > 0) next.egress = egress;
        else delete next.egress;
      }
      return next;
    });
  }

  /** Агент по умолчанию (админка «Агенты»), undefined — не задан. */
  async getDefaultAgent(): Promise<string | undefined> {
    const settings = await this.load();
    return settings.defaultAgent;
  }

  async setDefaultAgent(id: string): Promise<void> {
    await this._update((current) => ({ ...current, defaultAgent: id }));
  }

  async clearDefaultAgent(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.defaultAgent;
      return next;
    });
  }

  /** Модель по умолчанию инстанса (админка «Модели»), undefined — не задана. */
  async getDefaultModel(): Promise<DefaultModelPair | undefined> {
    const settings = await this.load();
    return settings.defaultModel;
  }

  async setDefaultModel(pair: DefaultModelPair): Promise<void> {
    await this._update((current) => ({ ...current, defaultModel: pair }));
  }

  async clearDefaultModel(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.defaultModel;
      return next;
    });
  }

  /** ADR-075: runtime-политика workspace вне root (админка), undefined — не задана. */
  async getWorkspacePolicy(): Promise<WorkspaceOutsideRootPolicy | undefined> {
    const settings = await this.load();
    return settings.workspacePolicy;
  }

  async setWorkspacePolicy(policy: WorkspaceOutsideRootPolicy): Promise<void> {
    await this._update((current) => ({ ...current, workspacePolicy: policy }));
  }

  async clearWorkspacePolicy(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.workspacePolicy;
      return next;
    });
  }

  /** ADR-089: runtime-настройки «События» (админка), undefined — не заданы. */
  async getEvents(): Promise<Partial<EventsRuntimeSettings>> {
    const settings = await this.load();
    return settings.events ?? {};
  }

  async setEvents(config: Partial<EventsRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, events: config }));
  }

  async clearEvents(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.events;
      return next;
    });
  }

  /** ADR-084: runtime-настройки decision-слоя (админка), {} — не заданы. */
  async getDecision(): Promise<Partial<DecisionRuntimeSettings>> {
    const settings = await this.load();
    return settings.decision ?? {};
  }

  async setDecision(config: Partial<DecisionRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, decision: config }));
  }

  async clearDecision(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.decision;
      return next;
    });
  }

  /** ADR-094: runtime-настройки наблюдаемости (админка), {} — не заданы. */
  async getMetrics(): Promise<Partial<MetricsRuntimeSettings>> {
    const settings = await this.load();
    return settings.metrics ?? {};
  }

  async setMetrics(config: Partial<MetricsRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, metrics: config }));
  }

  async clearMetrics(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.metrics;
      return next;
    });
  }

  /** PROP-132: runtime-настройки терминалов, {} — не заданы. */
  async getTerminal(): Promise<Partial<TerminalRuntimeSettings>> {
    const settings = await this.load();
    return settings.terminal ?? {};
  }

  async setTerminal(config: Partial<TerminalRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, terminal: config }));
  }

  async clearTerminal(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.terminal;
      return next;
    });
  }

  /** Этап 1 roadmap 0.13 (блок 4): runtime-патч секции `background`, {} — не задан. */
  async getBackground(): Promise<Partial<BackgroundRuntimeSettings>> {
    const settings = await this.load();
    return settings.background ?? {};
  }

  async setBackground(config: Partial<BackgroundRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, background: config }));
  }

  async clearBackground(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.background;
      return next;
    });
  }

  /** ADR-149: runtime-патч бюджета автовосстановления (`recovery`), {} — не задан. */
  async getRecovery(): Promise<Partial<RecoveryRuntimeSettings>> {
    const settings = await this.load();
    return settings.recovery ?? {};
  }

  async setRecovery(config: Partial<RecoveryRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, recovery: config }));
  }

  async clearRecovery(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.recovery;
      return next;
    });
  }

  /** Журнал решений по подтверждениям прав (`audit`), {} — не задан. */
  async getAudit(): Promise<Partial<AuditRuntimeSettings>> {
    const settings = await this.load();
    return settings.audit ?? {};
  }

  async setAudit(config: Partial<AuditRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, audit: config }));
  }

  async clearAudit(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.audit;
      return next;
    });
  }

  /**
   * Правила подтверждений по умолчанию (`permission.rules`), `undefined` —
   * секция/правила не заданы (`{}` — валидное «правил нет»).
   */
  async getPermissionRules(): Promise<Record<string, PermissionRule> | undefined> {
    const settings = await this.load();
    return settings.permission?.rules;
  }

  async setPermissionRules(rules: Record<string, PermissionRule>): Promise<void> {
    await this._update((current) => ({ ...current, permission: { rules } }));
  }

  async clearPermission(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.permission;
      return next;
    });
  }

  /** ADR-133: runtime-настройки проверки обновлений, {} — не заданы. */
  async getUpdates(): Promise<Partial<UpdatesRuntimeSettings>> {
    const settings = await this.load();
    return settings.updates ?? {};
  }

  async setUpdates(config: Partial<UpdatesRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, updates: config }));
  }

  async clearUpdates(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.updates;
      return next;
    });
  }

  /** ADR-090: runtime-настройки слоя плагинов, {} — не заданы. */
  async getPlugins(): Promise<Partial<PluginsRuntimeSettings>> {
    const settings = await this.load();
    return settings.plugins ?? {};
  }

  async setPlugins(config: Partial<PluginsRuntimeSettings>): Promise<void> {
    await this._update((current) => ({ ...current, plugins: config }));
  }

  async clearPlugins(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.plugins;
      return next;
    });
  }

  /** ADR-099: runtime-override прокси (админка), undefined — не задан. */
  async getProxySettings(): Promise<Partial<ProxyConfig> | undefined> {
    const settings = await this.load();
    return settings.proxy;
  }

  async setProxySettings(config: Partial<ProxyConfig>): Promise<void> {
    await this._update((current) => ({ ...current, proxy: config }));
  }

  async clearProxySettings(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.proxy;
      return next;
    });
  }

  /** ADR-115: runtime-настройки вложений, {} — не заданы. */
  async getAttachments(): Promise<AttachmentsRuntimeSettings> {
    const settings = await this.load();
    return settings.attachments ?? {};
  }

  async setAttachments(config: AttachmentsRuntimeSettings): Promise<void> {
    await this._update((current) => ({ ...current, attachments: config }));
  }

  async clearAttachments(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.attachments;
      return next;
    });
  }

  /** Политика контекстного окна (`context.windowPolicy`), undefined — не задана. */
  async getContextWindowPolicy(): Promise<ContextWindowPolicy | undefined> {
    const settings = await this.load();
    return settings.contextWindowPolicy;
  }

  async setContextWindowPolicy(policy: ContextWindowPolicy): Promise<void> {
    await this._update((current) => ({ ...current, contextWindowPolicy: policy }));
  }

  async clearContextWindowPolicy(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.contextWindowPolicy;
      return next;
    });
  }

  /** Бюджет промпта саб-агента (`agents.subagentMaxInputTokens`). */
  async getSubagentMaxInputTokens(): Promise<number | undefined> {
    const settings = await this.load();
    return settings.subagentMaxInputTokens;
  }

  async setSubagentMaxInputTokens(value: number): Promise<void> {
    await this._update((current) => ({ ...current, subagentMaxInputTokens: value }));
  }

  async clearSubagentMaxInputTokens(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.subagentMaxInputTokens;
      return next;
    });
  }

  /** ADR-157: runtime-секция `budgets` (лимиты по стоимости/токенам), `undefined` — не задана. */
  async getBudgets(): Promise<BudgetsConfig | undefined> {
    const settings = await this.load();
    return settings.budgets;
  }

  async setBudgets(config: BudgetsConfig): Promise<void> {
    await this._update((current) => ({ ...current, budgets: config }));
  }

  async clearBudgets(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.budgets;
      return next;
    });
  }

  /** Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`). */
  async getSessionOpsPerMinute(): Promise<number | undefined> {
    const settings = await this.load();
    return settings.sessionOpsPerMinute;
  }

  async setSessionOpsPerMinute(value: number): Promise<void> {
    await this._update((current) => ({ ...current, sessionOpsPerMinute: value }));
  }

  async clearSessionOpsPerMinute(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.sessionOpsPerMinute;
      return next;
    });
  }

  /**
   * Runtime-секция `auth` (TTL cookie-сессии, `auth.sessionMaxAgeMinutes`).
   *
   * Применяется сразу (cookie новых логинов) — `restartRequired: false`.
   */
  async getAuth(): Promise<AuthRuntimeSettings | undefined> {
    const settings = await this.load();
    return settings.auth;
  }

  async setAuth(auth: AuthRuntimeSettings): Promise<void> {
    await this._update((current) => ({ ...current, auth }));
  }

  async clearAuth(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.auth;
      return next;
    });
  }

  /** Дефолты оптимизации контекста новых сессий (`context.defaults`). */
  async getContextDefaults(): Promise<Partial<ContextDefaults> | undefined> {
    const settings = await this.load();
    return settings.contextDefaults;
  }

  async setContextDefaults(defaults: Partial<ContextDefaults>): Promise<void> {
    await this._update((current) => ({ ...current, contextDefaults: defaults }));
  }

  async clearContextDefaults(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.contextDefaults;
      return next;
    });
  }

  /** Instance-wide лимиты заметок сессии (`context.stickyNotes`). */
  async getStickyNotesLimits(): Promise<Partial<StickyNotesLimits> | undefined> {
    const settings = await this.load();
    return settings.stickyNotesLimits;
  }

  async setStickyNotesLimits(limits: Partial<StickyNotesLimits>): Promise<void> {
    await this._update((current) => ({ ...current, stickyNotesLimits: limits }));
  }

  async clearStickyNotesLimits(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.stickyNotesLimits;
      return next;
    });
  }

  /** Instance-wide лимиты проектных инструкций (`instructions`). */
  async getInstructionsLimits(): Promise<Partial<InstructionsLimits> | undefined> {
    const settings = await this.load();
    return settings.instructionsLimits;
  }

  async setInstructionsLimits(limits: Partial<InstructionsLimits>): Promise<void> {
    await this._update((current) => ({ ...current, instructionsLimits: limits }));
  }

  async clearInstructionsLimits(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.instructionsLimits;
      return next;
    });
  }

  /** PROP-124: режим инстанса для SSH-ключей (`ssh.mode`), undefined — не задан. */
  async getSshMode(): Promise<SshMode | undefined> {
    const settings = await this.load();
    return settings.sshMode;
  }

  async setSshMode(mode: SshMode): Promise<void> {
    await this._update((current) => ({ ...current, sshMode: mode }));
  }

  async clearSshMode(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.sshMode;
      return next;
    });
  }

  /**
   * ADR-135: runtime-каталог профилей исполнения (`execution`), `undefined` —
   * не задан (действует каталог config.yaml).
   */
  async getExecution(): Promise<ExecutionRuntimeSettings | undefined> {
    const settings = await this.load();
    return settings.execution;
  }

  async setExecution(execution: ExecutionRuntimeSettings): Promise<void> {
    await this._update((current) => ({ ...current, execution }));
  }

  async clearExecution(): Promise<void> {
    await this._update((current) => {
      const next = { ...current };
      delete next.execution;
      return next;
    });
  }

  private async _update(mutate: (current: RuntimeSettings) => RuntimeSettings): Promise<void> {
    const path = this._filePath();
    const lock = this._getLock('settings');

    await lock.acquire();
    try {
      const current = await this.load();
      const next = mutate(current);
      await mkdir(dirname(path), { recursive: true });
      const data = JSON.stringify(next, null, 2);
      await atomicWrite(
        (p, d) => writeFile(p, d, 'utf-8'),
        (o, n) => rename(o, n),
        path,
        data,
      );
    } finally {
      lock.release();
    }
  }
}

/**
 * ADR-135: прочитать runtime-каталог профилей исполнения из порта настроек.
 *
 * **Fail-soft**: недоступное хранилище (деградация, ADR-098) или невалидная
 * секция → `undefined` (действует каталог config.yaml, как раньше). Старт
 * процесса не должен падать из-за испорченной runtime-настройки.
 */
export async function readExecutionRuntimeSettings(
  store: SettingsRepository,
): Promise<ExecutionRuntimeSettings | undefined> {
  try {
    return parseExecutionRuntimeSettings(await store.getExecution());
  } catch {
    return undefined;
  }
}
