/**
 * GatewayProvider (ADR-036) — декоратор над BaseProvider.
 * Обфускация/блокировка секретов на входе, rate limit, аудит, output guard.
 * Если gateway выключен или что-то в обвязке падает — вызывает inner без изменений.
 */

import {
  isLlmFilterVerdictKind,
  nowISO,
  type LLMGatewayConfig,
  type LLMChunk,
  type LLMResponse,
  type ObfuscationSecretRef,
  type TokenUsage,
  type DecisionQuestion,
  type DecisionResponse,
  type LlmFilterInput,
  type LlmFilterMessage,
  type LlmFilterPhase,
  type LlmFilterVerdict,
  type LlmFilterVerdictKind,
} from '@itphx/synth-shared';

import { BaseProvider, resolveSystemPromptText, type DetailedModelInfo, type LLMMessage, type SystemPromptInput, type CancellationToken, type ChatOptions, type ModelCatalogOptions, type ModelCatalogResult } from '../../providers/base.js';
import { repairToolPairing } from '../../providers/tool-pairing.js';
import { ProviderError, RateLimitError } from '../../providers/exceptions.js';
import type { DebugCollector } from '../../debug.js';
import { warning } from '../../logger.js';
import { t as sm } from '../system-messages.js';
import { runInputGuard, type InputGuardResult } from './input-guard.js';
import { runOutputGuard } from './output-guard.js';
import { maskSecret } from './secret-detector.js';
import type { ObfuscationValueRef } from './obfuscator.js';
import { writePayloadLog } from './payload-logger.js';
import type { AuditLogger } from './audit-logger.js';
import type { RateLimiter } from './rate-limiter.js';
import type { SecretPattern } from './secret-pattern-store.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import {
  canVetoLlmFilter,
  type LlmFilterRegistry,
  type RegisteredLlmFilter,
} from './llm-filter-registry.js';
import {
  createLlmCallRecorder,
  type LlmCallInfo,
  type LlmCallOutcome,
} from '../../metrics/collectors/llm.js';
import {
  ProviderQueueCancelledError,
  type ProviderLoadRegistry,
  type ProviderSlotLease,
} from '../llm/concurrency.js';

/**
 * ADR-094: безопасный дефолт gateway-конфига, когда LLM Gateway выключен —
 * обёртка нужна только для метрик (`enabled: false` = прямой вызов inner).
 */
export const DISABLED_GATEWAY_CONFIG: LLMGatewayConfig = {
  enabled: false,
  inputMode: 'obfuscate',
  logPayloads: false,
  payloadLogPath: '',
  rateLimit: { userPerMinute: 60, providerPerMinute: 120 },
  audit: { enabled: true, logPath: '' },
};

export interface GatewayProviderOptions {
  /** Загрузка карты обфускации сессии. */
  getMap: () => Promise<Record<string, string>>;
  /**
   * Сохранение карты обфускации сессии (второй аргумент — ссылки на записи
   * vault, PROP-145 шаг 4a; не заданы — пишется только legacy-карта).
   */
  saveMap: (map: Record<string, string>, refs?: Record<string, ObfuscationSecretRef>) => Promise<void>;
  /**
   * PROP-145 шаг 4a: загрузка ссылок обфускации сессии
   * (плейсхолдер → запись vault). Не задана — работают только legacy-значения.
   */
  getRefs?: () => Promise<Record<string, ObfuscationSecretRef>>;
  /**
   * PROP-145 шаг 4a: значения секретов vault, доступных сессии (кэш значений).
   * Они маскируются **в любом случае** (даже без совпадения паттерна), а в
   * историю пишется ссылка, не значение. Не задан — прежнее поведение
   * (только паттерн-детект).
   */
  getKnownSecrets?: () => Promise<{
    values: string[];
    refsByValue: Map<string, ObfuscationValueRef>;
  } | null>;
  /**
   * PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
   *
   * Вызывается после обфускации с значениями, которые задетектированы
   * паттерном и **не** совпали с доступным секретом vault; возвращает
   * «значение → ссылка» для записей, которые удалось создать/переиспользовать.
   * По ним guard'ом заменяется носитель: плейсхолдер получает ссылку в `refs`,
   * а значение из legacy-карты убирается (в документе сессии значения нет).
   *
   * Не задан (или `autoCapture: 'off'`) — прежнее поведение: значение остаётся
   * в `obfuscationMap`. Сбой колбэка ход не ломает.
   */
  captureDetectedSecrets?: (
    values: readonly string[],
  ) => Promise<ReadonlyMap<string, ObfuscationSecretRef> | null>;
  getAudit: () => AuditLogger;
  getRateLimiter: () => RateLimiter;
  /** Актуальный список паттернов детекции (override ?? дефолт). Если не задан — дефолт детектора. */
  getPatterns?: () => SecretPattern[];
  /** Путь к JSONL полного лога запросов/ответов. Если не задан или logPayloads=false — лог не пишется. */
  payloadLogPath?: string;
  sessionId: string;
  userId: string;
  /**
   * ADR-094: колбэк на каждый LLM-вызов (ok/error/cancelled/rate_limited/
   * blocked + длительность/usage). Ошибка колбэка не влияет на вызов.
   */
  onCall?: (info: LlmCallInfo) => void;
  /**
   * ADR-094: реестр метрик — если `onCall` не задан, колбэк создаётся из него
   * (`synth_llm_requests_total`/`..._duration_seconds`/`..._tokens_total`).
   */
  metrics?: MetricsRegistry;
  /**
   * ADR-156: исход вызова для **здоровья вариантов** модель-групп
   * (`ok` — вызов прошёл, `fail` — retryable-сбой/rate-limit).
   *
   * Отдельный хук, а не второй потребитель `onCall`: `onCall` — контракт метрик
   * (ADR-094, свои лейблы и бюджеты), а окно здоровья — решение балансира
   * (деградация варианта). Сбой хука вызов не ломает.
   */
  onCallOutcome?: (info: { provider: string; model: string; outcome: 'ok' | 'fail' }) => void;
  /**
   * ADR-090: мутабельный реестр фильтров LLM-вызовов.
   * Не задан или пуст — поведение прежнее (никаких дополнительных задержек:
   * реестр обходится только если в нём есть фильтры нужной фазы).
   *
   * Фильтры выполняются **только при включённом gateway** (`config.enabled`):
   * выключен gateway — нет и его слоёв (ADR-090).
   */
  filters?: LlmFilterRegistry;
  /**
   * Планировщик обращений к провайдерам (п.9): реестр загрузки («физическая»
   * модель `provider:model:numCtx`).
   *
   * Не задан — планировщик не применяется (прежнее поведение: вызов уходит в
   * inner сразу). Задаётся точкой сборки (`deps`) и доезжает сюда через
   * `wrapWithGateway`/фабрики пула.
   */
  loadRegistry?: ProviderLoadRegistry;
  /**
   * Фоновый вызов (саб-агент в фоне, background-прогон) → **низкий** приоритет
   * в очереди планировщика: интерактивный ход человека идёт раньше.
   */
  isBackground?: boolean;
  /**
   * Роль агента вызова — только для диагностики (в метрики не попадает:
   * контракт лейблов ADR-094 — `provider`).
   */
  agentRole?: string;
  /**
   * Размер контекстного окна для ключа загрузки. Не задан — берётся из
   * inner-провайдера (`BaseProvider.numCtx`): именно он уезжает в тело запроса,
   * и именно его смена перезагружает веса локального раннера.
   */
  numCtx?: number;
}

/**
 * ADR-090: коды решений хоста по фильтрам.
 *
 * Пишутся в аудит gateway (`type: 'plugin_filter'`, поле `filterCode`).
 * `plugin_filter.denied`/`plugin_filter.deny_downgraded`/`plugin_filter.unavailable`
 * — канонические коды журнала плагинов (`PLUGIN_AUDIT_REASONS`, shared);
 * остальные — коды хоста, живущие только в аудите gateway (в журнал плагинов
 * не идут: там закрытый перечень).
 */
const FILTER_CODES = {
  /** Вердикт `allow` — вызов пропущен. */
  allowed: 'plugin_filter.allowed',
  /** Блокировка вызова доверенным фильтром. */
  denied: 'plugin_filter.denied',
  /** Блокирующий вердикт понижен хостом (нет права вето у владельца). */
  downgraded: 'plugin_filter.deny_downgraded',
  /** Сбой/таймаут фильтра (что именно — `timeout`/`error`). */
  unavailable: 'plugin_filter.unavailable',
  /** Фильтр не уложился в бюджет времени. */
  timeout: 'plugin_filter.timeout',
  /** Фильтр бросил исключение или вернул неизвестный вердикт. */
  error: 'plugin_filter.error',
  /** `redact` в `pre_request` не поддерживается (требует переписывания запроса). */
  redactUnsupported: 'plugin_filter.redact_unsupported',
  /** `redact` в `post_response` не поддерживается (требует буферизации ответа). */
  bufferingRequired: 'plugin_filter.buffering_required',
  /** `redact` в `embedding` вернул массив неверной длины/типа — fail-closed. */
  redactInvalid: 'plugin_filter.redact_invalid',
} as const;

/** Коды, которые дублируются в журнал плагинов (`PluginAuditRepository`). */
const PLUGIN_JOURNAL_CODES: ReadonlySet<string> = new Set([
  FILTER_CODES.denied,
  FILTER_CODES.downgraded,
  FILTER_CODES.unavailable,
]);

/** Итог одного вызова фильтра: вердикт или сбой (таймаут/исключение). */
type FilterInspection =
  | { readonly verdict: LlmFilterVerdict }
  | { readonly failure: 'timeout' | 'error' };

interface PreparedCall {
  messages: LLMMessage[];
  systemPrompt?: SystemPromptInput;
  tools?: Record<string, unknown>[];
  secretsFound: string[];
  placeholders: string[];
  blocked?: { reason: string; message: string };
  rateLimited?: boolean;
  patterns?: SecretPattern[];
}

const RATE_LIMIT_WARNING = sm('gateway.rate_limit_warning');

export class GatewayProvider extends BaseProvider {
  private readonly _inner: BaseProvider;
  private readonly _config: LLMGatewayConfig;
  private readonly _opts: GatewayProviderOptions;
  private readonly _onCall?: (info: LlmCallInfo) => void;

  constructor(inner: BaseProvider, config: LLMGatewayConfig, opts: GatewayProviderOptions) {
    super({
      url: inner.url,
      apiKey: inner.apiKey,
      model: inner.model,
      timeout: inner.timeout,
      temperature: inner.temperature,
      topP: inner.topP,
      topK: inner.topK,
      name: inner.name,
      type: inner.type,
      reasoningLevel: inner.reasoningLevel,
    });
    this._inner = inner;
    this._config = config;
    this._opts = opts;
    this._onCall = opts.onCall ?? (opts.metrics ? createLlmCallRecorder(opts.metrics) : undefined);
  }

  /** ADR-094: best-effort отчёт о вызове — метрики не должны ломать LLM-поток. */
  private _reportCall(
    outcome: LlmCallOutcome,
    startedAt: number,
    usage?: TokenUsage,
  ): void {
    // ADR-156: здоровье вариантов модель-групп — только исходы, влияющие на
    // выбор варианта (отмена/блокировка — не признак плохого провайдера).
    const onCallOutcome = this._opts.onCallOutcome;
    if (onCallOutcome) {
      try {
        const health: 'ok' | 'fail' | null = outcome === 'ok'
          ? 'ok'
          : (outcome === 'error' || outcome === 'rate_limited' ? 'fail' : null);
        if (health) {
          onCallOutcome({ provider: this.getProviderName(), model: this.model, outcome: health });
        }
      } catch {
        // ignore
      }
    }
    if (!this._onCall) return;
    try {
      this._onCall({
        provider: this.getProviderName(),
        model: this.model,
        outcome,
        durationMs: performance.now() - startedAt,
        ...(usage ? { usage } : {}),
      });
    } catch {
      // ignore
    }
  }

  getProviderName(): string {
    return this._inner.getProviderName();
  }

  /**
   * Клон gateway-обёртки с другой температурой (см. `BaseProvider.withTemperature`).
   *
   * Внутренний провайдер клонируется тоже: температура читается именно им при
   * сборке тела запроса, поэтому клон одной обёртки (с прежним `_inner`)
   * оставил бы старую температуру. Оригиналы не мутируются.
   */
  withTemperature(temperature: number | undefined): this {
    return new GatewayProvider(
      this._inner.withTemperature(temperature),
      this._config,
      this._opts,
    ) as this;
  }

  /**
   * Клон gateway-обёртки с другим sampling (`topP`/`topK`).
   *
   * Как и `withTemperature`: `top_p`/`top_k` в тело запроса кладёт внутренний
   * провайдер, поэтому клонируется и он. Оригиналы не мутируются.
   */
  withSampling(topP: number | undefined, topK: number | undefined): this {
    return new GatewayProvider(
      this._inner.withSampling(topP, topK),
      this._config,
      this._opts,
    ) as this;
  }

  /**
   * Клон обёртки с другим приоритетом планировщика (п.9).
   *
   * Нужен там, где один и тот же экземпляр провайдера кэшируется и
   * разделяется между сессиями (`ProviderPool`): приоритет — свойство **вызова**
   * (ход человека или фон), а не экземпляра. Кэшированный экземпляр не
   * мутируется — возвращается новый.
   */
  withBackground(isBackground: boolean): this {
    return new GatewayProvider(this._inner, this._config, {
      ...this._opts,
      ...(isBackground ? { isBackground: true } : { isBackground: false }),
    }) as this;
  }

  /**
   * ADR-155: защитный слой непарных tool-пар — **на отправке в провайдера**.
   *
   * Стоит в самом начале `chat`/`chatAsync`, **до** ветвления по
   * `config.enabled`: провайдер (DeepSeek и прочие OpenAI-совместимые) требует,
   * чтобы каждое `assistant(tool_calls)` сразу сопровождалось `tool`-результатом
   * на каждый `tool_call_id`. Разорванная пара — `400 invalid_request_error` на
   * **каждом** следующем ходе сессии. Слой лечит и уже сломанные истории в
   * данных (подтверждённый случай: resume саб-агента писал `user`-сообщения
   * между `assistant(tool_calls ×3)` и его результатами).
   *
   * Turn-контекста здесь нет — в лог уходят только счётчики ремонта.
   */
  private _repairToolPairing(messages: LLMMessage[]): LLMMessage[] {
    try {
      const { messages: repaired, repair } = repairToolPairing(messages);
      if (!repair.repaired) return messages;
      warning(
        'GATEWAY',
        'непарные tool-пары в истории починены: '
        + `синтетических результатов ${repair.synthetic}, `
        + `отброшено результатов ${repair.droppedToolResults}, `
        + `переставлено посторонних ${repair.movedInterleaved}`,
      );
      return repaired;
    } catch (e) {
      // Ремонт — вспомогательный слой: его сбой не должен ломать вызов
      // (история уйдёт как есть, прежнее поведение).
      warning('GATEWAY', `не удалось починить tool-пары: ${this._errorMessage(e)}`);
      return messages;
    }
  }

  /**
   * Планировщик обращений к провайдерам (п.9): занять слот «физической» модели.
   *
   * Ключ — `provider:model:numCtx` (смена `num_ctx` перезагружает веса
   * локального раннера), лимит — `ProviderConfig.concurrency` → дефолт по типу
   * провайдера (`llm.defaultConcurrency`) → без ограничения. Приоритет — из
   * `isBackground` (фон/саб-агент — низкий).
   *
   * Реестр не задан — слот не нужен (`undefined`), вызов идёт как раньше.
   */
  private async _acquireLoadSlot(token?: CancellationToken): Promise<ProviderSlotLease | undefined> {
    const registry = this._opts.loadRegistry;
    if (!registry) return undefined;
    const numCtx = this._opts.numCtx ?? this._inner.numCtx;
    return await registry.acquire(
      {
        provider: this.getProviderName(),
        providerType: this._inner.type,
        model: this.model,
        ...(typeof numCtx === 'number' && Number.isFinite(numCtx) && numCtx > 0 ? { numCtx } : {}),
      },
      {
        ...(typeof this._inner.concurrency === 'number' ? { limit: this._inner.concurrency } : {}),
        ...(this._opts.isBackground ? { isBackground: true } : {}),
        ...(token ? { token } : {}),
      },
    );
  }

  async chat(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    stream?: boolean,
    debugCollector?: DebugCollector,
    options?: ChatOptions,
  ): Promise<LLMResponse> {
    const startedAt = performance.now();
    let outcome: LlmCallOutcome = 'ok';
    let usage: TokenUsage | undefined;

    // ADR-155: до ветвления по `enabled` — слой работает и при выключенном шлюзе.
    messages = this._repairToolPairing(messages);

    try {
      if (!this._config.enabled) {
        const lease = await this._acquireLoadSlot();
        try {
          const response = await this._inner.chat(messages, systemPrompt, tools, stream, debugCollector, options);
          usage = response.usage;
          return response;
        } finally {
          lease?.release();
        }
      }

      let prepared: PreparedCall | null = null;
      try {
        prepared = await this._prepare(messages, systemPrompt, tools);
      } catch (e) {
        warning('GATEWAY', `Ошибка обфускации, вызов inner напрямую: ${this._errorMessage(e)}`);
      }

      if (prepared?.rateLimited) {
        outcome = 'rate_limited';
        return this._rateLimitedResponse();
      }
      if (prepared?.blocked) {
        outcome = 'blocked';
        return this._blockedResponse(prepared.blocked.message);
      }

      const effective = prepared ?? { messages, systemPrompt, tools, secretsFound: [], placeholders: [] };
      // Планировщик (п.9): слот берётся **только на время вызова провайдера** —
      // обфускация/guard/фильтры слот не занимают.
      const lease = await this._acquireLoadSlot();
      let response: LLMResponse;
      try {
        response = await this._inner.chat(
          effective.messages,
          effective.systemPrompt,
          effective.tools,
          stream,
          debugCollector,
          options,
        );
      } finally {
        lease?.release();
      }
      usage = response.usage;

      await this._auditCompletion(
        response.content,
        response.usage,
        effective.secretsFound,
        effective.placeholders,
        effective.patterns,
      );
      await this._logPayload(effective.messages, effective.systemPrompt, response.content, response.usage);
      return response;
    } catch (e) {
      outcome = 'error';
      throw e;
    } finally {
      this._reportCall(outcome, startedAt, usage);
    }
  }

  async *chatAsync(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    debugCollector?: DebugCollector,
    cancellationToken?: CancellationToken,
    options?: ChatOptions,
  ): AsyncGenerator<LLMChunk> {
    const startedAt = performance.now();
    let outcome: LlmCallOutcome = 'ok';
    let usage: TokenUsage | undefined;

    // ADR-155: до ветвления по `enabled` — слой работает и при выключенном шлюзе.
    messages = this._repairToolPairing(messages);

    try {
      if (!this._config.enabled) {
        const lease = await this._acquireLoadSlot(cancellationToken);
        try {
          for await (const chunk of this._inner.chatAsync(
            messages,
            systemPrompt,
            tools,
            debugCollector,
            cancellationToken,
            options,
          )) {
            if (chunk.usage) usage = chunk.usage;
            yield chunk;
          }
        } finally {
          lease?.release();
        }
        return;
      }

      let prepared: PreparedCall | null = null;
      try {
        prepared = await this._prepare(messages, systemPrompt, tools);
      } catch (e) {
        warning('GATEWAY', `Ошибка обфускации, стрим напрямую: ${this._errorMessage(e)}`);
      }

      if (prepared?.rateLimited) {
        outcome = 'rate_limited';
        yield* this._yieldWarning(RATE_LIMIT_WARNING);
        return;
      }
      if (prepared?.blocked) {
        outcome = 'blocked';
        yield* this._yieldWarning(prepared.blocked.message);
        return;
      }

      const effective = prepared ?? { messages, systemPrompt, tools, secretsFound: [], placeholders: [] };
      let accumulated = '';
      let finalUsage: TokenUsage | undefined;

      // Планировщик (п.9): слот берётся перед вызовом провайдера и снимается
      // в `finally` генератора (в т.ч. при `return()` потребителя — «Стоп»).
      // Ожидание слота отменяется токеном: отмена не доходит до провайдера.
      const lease = await this._acquireLoadSlot(cancellationToken);
      try {
        for await (const chunk of this._inner.chatAsync(
          effective.messages,
          effective.systemPrompt,
          effective.tools,
          debugCollector,
          cancellationToken,
          options,
        )) {
          // Финальный чанк несёт полный накопленный контент — заменяем, а не складываем
          // (иначе контент удваивается: delta-чанки + финальный полный).
          accumulated = chunk.isFinal && chunk.content ? chunk.content : accumulated + chunk.content;
          if (chunk.usage) finalUsage = chunk.usage;
          yield chunk;
        }
      } finally {
        lease?.release();
      }
      usage = finalUsage;

      await this._auditCompletion(
        accumulated,
        finalUsage,
        effective.secretsFound,
        effective.placeholders,
        effective.patterns,
      );
      await this._logPayload(effective.messages, effective.systemPrompt, accumulated, finalUsage);
    } catch (e) {
      // Отмена/прерывание во время ожидания слота — штатное завершение потока
      // (провайдер закрывает стрим без ошибки): ход отменён, а не сломан.
      if (e instanceof ProviderQueueCancelledError) {
        outcome = 'cancelled';
        return;
      }
      outcome = 'error';
      throw e;
    } finally {
      if (outcome === 'ok' && cancellationToken?.cancelled) outcome = 'cancelled';
      this._reportCall(outcome, startedAt, usage);
    }
  }

  /**
   * ADR-090: эмбеддинг проходит gateway-контур.
   *
   * До Ф3 `embed` был прямым вызовом `_inner.embed` мимо guard'ов, аудита и
   * метрик — дыра инварианта 3 («любой LLM-вызов — через `GatewayProvider`»).
   * Теперь: фильтры фазы `embedding` (блокировка/переписывание текстов) +
   * учёт вызова (`onCall`) + аудит решений фильтров. Обфускация и rate-limit
   * к эмбеддингам не применяются (нечего маскировать — корпус может быть
   * произвольным; лимит считается в chat-путях), но вызов больше не «невидим».
   *
   * Выключенный gateway — прежнее поведение (прямой вызов `_inner.embed`):
   * выключен gateway — нет и его слоёв (ADR-090).
   */
  async embed(text: string): Promise<number[]> {
    if (!this._config.enabled) return this._inner.embed(text);

    const startedAt = performance.now();
    let outcome: LlmCallOutcome = 'ok';

    try {
      const prepared = await this._prepareEmbedding([text]);
      if (prepared.blocked) {
        outcome = 'blocked';
        throw new ProviderError(prepared.blocked.message, this.getProviderName());
      }
      return await this._inner.embed(prepared.texts[0] ?? text);
    } catch (e) {
      if (outcome === 'ok') outcome = 'error';
      throw e;
    } finally {
      this._reportCall(outcome, startedAt);
    }
  }

  /**
   * ADR-084: decision-запрос через gateway-обвязку. В отличие от `chat`/`chatAsync`
   * guard прогоняется всегда (обфускация `state` обязательна): `runInputGuard`
   * сам безопасно no-op'ит при `config.enabled=false`. При rate limit/блокировке
   * бросаем `RateLimitError`/`ProviderError` — вызывающий слой делает fail-safe
   * откат к текущему поведению.
   */
  async decide(
    state: unknown,
    questions: Record<string, DecisionQuestion>,
    opts?: { model?: string },
  ): Promise<DecisionResponse> {
    const startedAt = performance.now();
    let outcome: LlmCallOutcome = 'ok';
    let usage: TokenUsage | undefined;

    try {
      const stateText = this._serializeState(state);
      const synthetic: LLMMessage = {
        id: 'decision-state',
        role: 'user',
        content: stateText,
        usage: this._zeroUsage(),
        disabled: false,
        pinned: false,
        branchId: 'decision',
      };

      let prepared: PreparedCall | null = null;
      try {
        prepared = await this._prepare([synthetic], undefined, undefined);
      } catch (e) {
        warning('GATEWAY', `Ошибка обфускации decision-state, вызов inner напрямую: ${this._errorMessage(e)}`);
      }

      if (prepared?.rateLimited) {
        outcome = 'rate_limited';
        throw new RateLimitError();
      }
      if (prepared?.blocked) {
        outcome = 'blocked';
        throw new ProviderError(prepared.blocked.message, this.getProviderName());
      }

      const guardedText = prepared?.messages[0]?.content ?? stateText;
      const effectiveState = this._restoreState(state, guardedText);

      const response = await this._inner.decide(effectiveState, questions, opts);

      const inputTokens = response.usage?.input_tokens ?? 0;
      const outputTokens = response.usage?.output_tokens ?? 0;
      usage = {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      };
      const answersJson = JSON.stringify(response.answers);

      await this._auditCompletion(
        answersJson,
        usage,
        prepared?.secretsFound ?? [],
        prepared?.placeholders ?? [],
        prepared?.patterns,
      );
      await this._logPayload(
        prepared?.messages ?? [synthetic],
        undefined,
        answersJson,
        usage,
      );

      return response;
    } catch (e) {
      if (outcome === 'ok') outcome = 'error';
      throw e;
    } finally {
      this._reportCall(outcome, startedAt, usage);
    }
  }

  /** Сериализация `state` в текст для guard'а (строка — как есть, иначе JSON). */
  private _serializeState(state: unknown): string {
    return typeof state === 'string' ? state : JSON.stringify(state ?? null);
  }

  /** Возврат `state` к исходному виду после обфускации (объект → JSON.parse). */
  private _restoreState(original: unknown, guardedText: string): unknown {
    if (typeof original === 'string') return guardedText;
    try {
      return JSON.parse(guardedText);
    } catch {
      return guardedText;
    }
  }

  async listModels(): Promise<string[]> {
    return this._inner.listModels();
  }

  async listModelsDetailed(): Promise<DetailedModelInfo[]> {
    return this._inner.listModelsDetailed();
  }

  /**
   * Каталог с причиной неудачи — прозрачно во внутренний провайдер: это
   * диагностическое чтение (проверка провайдера/синхронизация каталога), а не
   * LLM-вызов, поэтому guard/аудит сюда не применяются (инвариант 3 касается
   * `.chat`/`.chatAsync`/`.embed`).
   */
  async listModelsChecked(opts?: ModelCatalogOptions): Promise<ModelCatalogResult> {
    return this._inner.listModelsChecked(opts);
  }

  private async _prepare(
    messages: LLMMessage[],
    systemPrompt: SystemPromptInput | undefined,
    tools: Record<string, unknown>[] | undefined,
  ): Promise<PreparedCall> {
    const originalMap = await this._opts.getMap();
    const originalRefs = (await this._opts.getRefs?.()) ?? {};
    const rateLimiter = this._opts.getRateLimiter();
    const patterns = this._opts.getPatterns?.();

    if (!rateLimiter.checkUser(this._opts.userId)) {
      await this._auditRateLimited();
      return { messages, systemPrompt, tools, secretsFound: [], placeholders: [], rateLimited: true };
    }
    if (!rateLimiter.checkProvider(this.getProviderName())) {
      await this._auditRateLimited();
      return { messages, systemPrompt, tools, secretsFound: [], placeholders: [], rateLimited: true };
    }

    // PROP-145 шаг 4a: значения доступных сессии секретов vault — маскируются
    // даже без совпадения паттерна; ссылка пишется в `obfuscationRefs`.
    // Сбой получения значений не блокирует вызов: guard продолжит с
    // паттерн-детектом (fail-open только здесь — сама маскировка значений
    // остаётся обязательной для валидных секретов).
    let knownSecrets: { values: string[]; refsByValue: Map<string, ObfuscationValueRef> } | null = null;
    try {
      knownSecrets = (await this._opts.getKnownSecrets?.()) ?? null;
    } catch (e) {
      warning('GATEWAY', `Не удалось получить значения секретов vault: ${this._errorMessage(e)}`);
    }

    const guard = await runInputGuard(
      this._config,
      messages,
      systemPrompt,
      tools,
      originalMap,
      this._opts.getAudit(),
      {
        sessionId: this._opts.sessionId,
        userId: this._opts.userId,
        provider: this.getProviderName(),
        model: this.model,
      },
      patterns,
      {
        refs: originalRefs,
        ...(knownSecrets ? { knownSecrets: knownSecrets.values, refsByValue: knownSecrets.refsByValue } : {}),
      },
    );

    // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault —
    // **до** `saveMap`, чтобы ссылка и удаление значения из legacy-карты ушли
    // одной мутацией метаданных сессии (второй записи нет).
    await this._captureDetectedSecrets(guard, knownSecrets);

    await this._opts.saveMap(guard.map, guard.refs);
    const placeholders = [
      ...Object.keys(guard.map).filter((key) => !(key in originalMap)),
      ...Object.keys(guard.refs).filter((key) => !(key in originalRefs)),
    ];

    if (!guard.ok && guard.blocked) {
      return {
        messages,
        systemPrompt,
        tools,
        secretsFound: guard.secretsFound,
        placeholders: [],
        blocked: guard.blocked,
        patterns,
      };
    }

    // ADR-090, фаза `pre_request`: фильтры видят уже
    // обфусцированные сообщения/промпт/tools (после guard'а и сохранения карты).
    const filtered = await this._applyPreRequestFilters(guard.messages, guard.systemPrompt, guard.tools);
    if (filtered.blocked) {
      return {
        messages,
        systemPrompt,
        tools,
        secretsFound: guard.secretsFound,
        placeholders: [],
        blocked: filtered.blocked,
        patterns,
      };
    }

    return {
      messages: guard.messages,
      systemPrompt: guard.systemPrompt,
      tools: guard.tools,
      secretsFound: guard.secretsFound,
      placeholders,
      patterns,
    };
  }

  /**
   * PROP-145 (фаза 4b): перенос задетектированных значений из legacy-карты в
   * vault (`obfuscationRefs`) — вызывается **после** guard'а и **до** `saveMap`.
   *
   * Кандидаты — значения `guard.map`, для которых у сессии ещё **нет** ссылки
   * (`knownSecrets.refsByValue`): они найдены паттерном и живут в карте
   * реальным значением. Колбэк `captureDetectedSecrets` (слой
   * `SecretAutoCapture`) создаёт/переиспользует записи в разрешённом скоупе и
   * возвращает «значение → ссылка»; по ним плейсхолдер получает ссылку, а
   * значение из карты **удаляется** — в документе сессии его больше нет.
   *
   * Fail-safe: сбой колбэка (или отказ слоя) оставляет значения в карте —
   * секрет всё равно замаскирован, ход не ломается. Значения не логируются.
   */
  private async _captureDetectedSecrets(
    guard: InputGuardResult,
    knownSecrets: { values: string[]; refsByValue: Map<string, ObfuscationValueRef> } | null,
  ): Promise<void> {
    const capture = this._opts.captureDetectedSecrets;
    if (!capture) return;

    const refsByValue = knownSecrets?.refsByValue;
    const candidates: string[] = [];
    for (const value of Object.values(guard.map)) {
      if (typeof value !== 'string' || value.trim() === '') continue;
      if (refsByValue?.has(value)) continue;
      if (!candidates.includes(value)) candidates.push(value);
    }
    if (candidates.length === 0) return;

    let captured: ReadonlyMap<string, ObfuscationSecretRef> | null;
    try {
      captured = await capture(candidates);
    } catch (e) {
      // Значение остаётся в legacy-карте — секрет всё равно замаскирован.
      warning('GATEWAY', `Авто-захват секретов не удался, значения остаются в карте: ${this._errorMessage(e)}`);
      return;
    }
    if (!captured || captured.size === 0) return;

    for (const [placeholder, value] of Object.entries(guard.map)) {
      const ref = captured.get(value);
      if (!ref) continue;
      // Носитель меняется: ссылка вместо значения (PROP-145 шаг 4a).
      guard.refs[placeholder] = { ...ref };
      delete guard.map[placeholder];
    }
  }

  /**
   * ADR-090: фильтры фазы в порядке регистрации.
   *
   * Пустой реестр (или выключенный gateway) → пустой список: поведение
   * побайтово прежнее, дополнительных `await` нет.
   */
  private _filtersFor(phase: LlmFilterPhase): RegisteredLlmFilter[] {
    const registry = this._opts.filters;
    if (!registry || registry.size === 0) return [];
    if (!this._config.enabled) return [];
    return registry.list(phase);
  }

  /** Базовый вход фильтра (общий для фаз): провайдер/модель/сессия. */
  private _filterInput(
    phase: LlmFilterPhase,
    extra: Pick<LlmFilterInput, 'messages' | 'systemPrompt' | 'tools' | 'content' | 'usage' | 'texts'>,
  ): LlmFilterInput {
    return {
      phase,
      provider: this.getProviderName(),
      model: this.model,
      ...(this._opts.sessionId ? { sessionId: this._opts.sessionId } : {}),
      ...extra,
    };
  }

  /**
   * Вызов одного фильтра с бюджетом времени (`timeoutMs`).
   *
   * Таймер `unref()`-нут — повисший фильтр не держит процесс. Сбой и таймаут
   * различаются кодом (`plugin_filter.timeout`/`plugin_filter.error`) — по ним
   * применяется `failMode` вызывающей стороны.
   */
  private async _inspectFilter(
    entry: RegisteredLlmFilter,
    input: LlmFilterInput,
  ): Promise<FilterInspection> {
    const timeoutMs = entry.filter.timeoutMs ?? entry.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        if (typeof timer === 'object') timer.unref();
      });
      const result = await Promise.race([
        Promise.resolve().then(() => entry.filter.inspect(input)),
        timeout,
      ]);
      if (result === 'timeout') return { failure: 'timeout' };
      if (!result || !isLlmFilterVerdictKind(result.verdict)) return { failure: 'error' };
      return { verdict: result };
    } catch {
      return { failure: 'error' };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Запись решения фильтра: аудит gateway (`type: 'plugin_filter'`) плюс —
   * для канонических кодов — событие журнала плагинов (`action: 'filter'`)
   * через колбэк владельца. **Текст запроса/ответа/эмбеддингов не пишется.**
   */
  private async _recordFilterDecision(
    entry: RegisteredLlmFilter,
    input: LlmFilterInput,
    decision: {
      verdict?: LlmFilterVerdictKind;
      effective: LlmFilterVerdictKind | 'ignored';
      code: string;
      downgraded?: boolean;
      reason?: string;
    },
  ): Promise<void> {
    try {
      await this._opts.getAudit().append({
        ts: nowISO(),
        type: 'plugin_filter',
        sessionId: this._opts.sessionId,
        userId: this._opts.userId,
        provider: this.getProviderName(),
        model: this.model,
        ...(decision.reason ? { reason: decision.reason } : {}),
        filterId: entry.filter.id,
        filterPhase: input.phase,
        filterTrust: entry.trustLevel,
        ...(decision.verdict ? { filterVerdict: decision.verdict } : {}),
        filterEffectiveVerdict: decision.effective,
        ...(decision.downgraded ? { filterDowngraded: true } : {}),
        filterCode: decision.code,
        filterTimeoutMs: entry.timeoutMs,
      });
    } catch (e) {
      warning('GATEWAY', `Ошибка аудита фильтра: ${this._errorMessage(e)}`);
    }

    if (!entry.onAudit || !PLUGIN_JOURNAL_CODES.has(decision.code)) return;
    try {
      await entry.onAudit({
        filterId: entry.filter.id,
        ...(entry.pluginName ? { pluginName: entry.pluginName } : {}),
        ...(entry.pluginVersion ? { pluginVersion: entry.pluginVersion } : {}),
        phase: input.phase,
        verdict: decision.verdict ?? 'allow',
        ...(decision.effective !== 'ignored' ? { effectiveVerdict: decision.effective } : {}),
        ...(decision.downgraded ? { downgraded: true } : {}),
        code: decision.code,
        ...(decision.reason ? { reason: decision.reason } : {}),
        provider: this.getProviderName(),
        model: this.model,
        ...(this._opts.sessionId ? { sessionId: this._opts.sessionId } : {}),
      });
    } catch (e) {
      warning('GATEWAY', `Ошибка журнала плагинов (фильтр): ${this._errorMessage(e)}`);
    }
  }

  /**
   * Фаза `pre_request`: сообщения/промпт/tools уже обфусцированы.
   *
   * - `allow` → дальше;
   * - `deny` доверенного фильтра → вызов **не уходит** провайдеру;
   * - `deny`/`redact` фильтра без права вето → понижается до `allow`
   *   (`plugin_filter.deny_downgraded` — в аудит и журнал плагинов);
   * - `redact` в `pre_request` **не реализован** (нужно переписывать запрос) —
   *   вердикт отклоняется хостом (`plugin_filter.redact_unsupported`);
   * - сбой/таймаут → по `failMode` (`closed` — блокировка).
   */
  private async _applyPreRequestFilters(
    messages: LLMMessage[],
    systemPrompt: SystemPromptInput | undefined,
    tools: Record<string, unknown>[] | undefined,
  ): Promise<{ blocked?: { reason: string; message: string } }> {
    const entries = this._filtersFor('pre_request');
    if (entries.length === 0) return {};

    const systemText = resolveSystemPromptText(systemPrompt);
    const input = this._filterInput('pre_request', {
      messages: messages.map(
        (message): LlmFilterMessage => ({
          role: message.role,
          content: message.content,
          ...(message.toolUse ? { toolCalls: message.toolUse } : {}),
        }),
      ),
      ...(systemText ? { systemPrompt: systemText } : {}),
      ...(tools ? { tools } : {}),
    });

    for (const entry of entries) {
      const inspected = await this._inspectFilter(entry, input);

      if ('failure' in inspected) {
        const blocking = entry.failMode === 'closed';
        const code = inspected.failure === 'timeout' ? FILTER_CODES.timeout : FILTER_CODES.error;
        await this._recordFilterDecision(entry, input, {
          effective: blocking ? 'deny' : 'allow',
          code: FILTER_CODES.unavailable,
          reason: code,
        });
        if (blocking) {
          return {
            blocked: {
              reason: code,
              message: sm('gateway.filter_unavailable', { reason: code }),
            },
          };
        }
        continue;
      }

      const verdict = inspected.verdict;
      const reason = verdict.reason ?? verdict.code ?? entry.filter.id;

      if (verdict.verdict === 'allow') {
        await this._recordFilterDecision(entry, input, {
          verdict: 'allow',
          effective: 'allow',
          code: FILTER_CODES.allowed,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      if (verdict.verdict === 'redact') {
        // Переписывание запроса в первой волне не поддерживается.
        await this._recordFilterDecision(entry, input, {
          verdict: 'redact',
          effective: 'ignored',
          code: FILTER_CODES.redactUnsupported,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      // deny
      if (!canVetoLlmFilter(entry.trustLevel)) {
        await this._recordFilterDecision(entry, input, {
          verdict: 'deny',
          effective: 'allow',
          downgraded: true,
          code: FILTER_CODES.downgraded,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      await this._recordFilterDecision(entry, input, {
        verdict: 'deny',
        effective: 'deny',
        code: FILTER_CODES.denied,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
      return {
        blocked: {
          reason,
          message: sm('gateway.filter_denied', { reason }),
        },
      };
    }

    return {};
  }

  /**
   * Фаза `embedding` (до `_inner.embed`): `deny` — эмбеддинг не уходит;
   * `redact` — тексты заменяются на `redactedTexts` (несовпадение длины или
   * нестроковые элементы — `deny`, fail-closed). Право вето — как в
   * `pre_request`. Сбой/таймаут — по `failMode`.
   */
  private async _prepareEmbedding(
    texts: string[],
  ): Promise<{ texts: string[]; blocked?: { reason: string; message: string } }> {
    const entries = this._filtersFor('embedding');
    if (entries.length === 0) return { texts };

    let current = [...texts];

    for (const entry of entries) {
      const input = this._filterInput('embedding', { texts: current });
      const inspected = await this._inspectFilter(entry, input);

      if ('failure' in inspected) {
        const blocking = entry.failMode === 'closed';
        const code = inspected.failure === 'timeout' ? FILTER_CODES.timeout : FILTER_CODES.error;
        await this._recordFilterDecision(entry, input, {
          effective: blocking ? 'deny' : 'allow',
          code: FILTER_CODES.unavailable,
          reason: code,
        });
        if (blocking) {
          return {
            texts: current,
            blocked: { reason: code, message: sm('gateway.filter_unavailable', { reason: code }) },
          };
        }
        continue;
      }

      const verdict = inspected.verdict;
      const reason = verdict.reason ?? verdict.code ?? entry.filter.id;

      if (verdict.verdict === 'allow') {
        await this._recordFilterDecision(entry, input, {
          verdict: 'allow',
          effective: 'allow',
          code: FILTER_CODES.allowed,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      if (!canVetoLlmFilter(entry.trustLevel)) {
        await this._recordFilterDecision(entry, input, {
          verdict: verdict.verdict,
          effective: 'allow',
          downgraded: true,
          code: FILTER_CODES.downgraded,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      if (verdict.verdict === 'redact') {
        const redacted = verdict.redactedTexts;
        const valid =
          Array.isArray(redacted) &&
          redacted.length === current.length &&
          redacted.every((item) => typeof item === 'string');
        if (!valid) {
          await this._recordFilterDecision(entry, input, {
            verdict: 'redact',
            effective: 'deny',
            code: FILTER_CODES.redactInvalid,
            ...(verdict.reason ? { reason: verdict.reason } : {}),
          });
          return {
            texts: current,
            blocked: {
              reason: FILTER_CODES.redactInvalid,
              message: sm('gateway.filter_denied', { reason: FILTER_CODES.redactInvalid }),
            },
          };
        }
        current = [...(redacted as readonly string[])];
        await this._recordFilterDecision(entry, input, {
          verdict: 'redact',
          effective: 'redact',
          code: FILTER_CODES.allowed,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      // deny доверенного фильтра — эмбеддинг не уходит провайдеру.
      await this._recordFilterDecision(entry, input, {
        verdict: 'deny',
        effective: 'deny',
        code: FILTER_CODES.denied,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
      return {
        texts: current,
        blocked: { reason, message: sm('gateway.filter_denied', { reason }) },
      };
    }

    return { texts: current };
  }

  /**
   * Фаза `post_response`: **только наблюдение** (ADR-036 запрещает буферизацию
   * ответа). Блокировки и переписывания нет: `deny`/`redact` фиксируются в
   * аудите как отклонённые хостом (`plugin_filter.buffering_required`).
   * Сбой фильтра — по `failMode`, вызов уже не блокируется (ответ отдан).
   */
  private async _applyPostResponseFilters(content: string, usage: TokenUsage | undefined): Promise<void> {
    const entries = this._filtersFor('post_response');
    if (entries.length === 0) return;

    const input = this._filterInput('post_response', {
      content,
      ...(usage ? { usage } : {}),
    });

    for (const entry of entries) {
      const inspected = await this._inspectFilter(entry, input);

      if ('failure' in inspected) {
        const code = inspected.failure === 'timeout' ? FILTER_CODES.timeout : FILTER_CODES.error;
        await this._recordFilterDecision(entry, input, {
          effective: 'allow',
          code: FILTER_CODES.unavailable,
          reason: code,
        });
        continue;
      }

      const verdict = inspected.verdict;

      if (verdict.verdict === 'allow') {
        await this._recordFilterDecision(entry, input, {
          verdict: 'allow',
          effective: 'allow',
          code: FILTER_CODES.allowed,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
        });
        continue;
      }

      await this._recordFilterDecision(entry, input, {
        verdict: verdict.verdict,
        effective: 'ignored',
        code: FILTER_CODES.bufferingRequired,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
  }

  private async _auditRateLimited(): Promise<void> {
    try {
      await this._opts.getAudit().append({
        ts: nowISO(),
        type: 'rate_limited',
        sessionId: this._opts.sessionId,
        userId: this._opts.userId,
        provider: this.getProviderName(),
        model: this.model,
        reason: RATE_LIMIT_WARNING,
      });
    } catch (e) {
      warning('GATEWAY', `Ошибка аудита rate limit: ${this._errorMessage(e)}`);
    }
  }

  private async _auditCompletion(
    content: string,
    usage: TokenUsage | undefined,
    secretsFound: string[],
    placeholders: string[],
    patterns?: SecretPattern[],
  ): Promise<void> {
    try {
      const output = runOutputGuard(content, patterns);
      if (output.found.length > 0) {
        await this._opts.getAudit().append({
          ts: nowISO(),
          type: 'output_guard',
          sessionId: this._opts.sessionId,
          userId: this._opts.userId,
          provider: this.getProviderName(),
          model: this.model,
          secretsFound: output.found.map(maskSecret),
          reason: sm('gateway.output_secrets_reason'),
        });
      }

      if (secretsFound.length > 0) {
        await this._opts.getAudit().append({
          ts: nowISO(),
          type: 'obfuscated',
          sessionId: this._opts.sessionId,
          userId: this._opts.userId,
          provider: this.getProviderName(),
          model: this.model,
          secretsFound: secretsFound.map(maskSecret),
          placeholders,
          tokensIn: usage?.inputTokens,
          tokensOut: usage?.outputTokens,
        });
      }
    } catch (e) {
      warning('GATEWAY', `Ошибка аудита завершения: ${this._errorMessage(e)}`);
    }

    // ADR-090, фаза `post_response`: только наблюдение —
    // ответ уже отдан, блокировать/переписывать нельзя (ADR-036).
    try {
      await this._applyPostResponseFilters(content, usage);
    } catch (e) {
      warning('GATEWAY', `Ошибка фильтра ответа: ${this._errorMessage(e)}`);
    }
  }

  private async _logPayload(
    messages: LLMMessage[],
    systemPrompt: SystemPromptInput | undefined,
    content: string,
    usage: TokenUsage | undefined,
  ): Promise<void> {
    if (!this._config.logPayloads || !this._opts.payloadLogPath) return;
    try {
      await writePayloadLog(this._opts.payloadLogPath, {
        ts: nowISO(),
        sessionId: this._opts.sessionId,
        userId: this._opts.userId,
        provider: this.getProviderName(),
        model: this.model,
        request: { messages, systemPrompt },
        response: { content, usage },
      });
    } catch (e) {
      warning('GATEWAY', `Ошибка полного лога: ${this._errorMessage(e)}`);
    }
  }

  private _zeroUsage(): TokenUsage {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }

  private _rateLimitedResponse(): LLMResponse {
    return { content: RATE_LIMIT_WARNING, model: this.model, usage: this._zeroUsage() };
  }

  private _blockedResponse(message: string): LLMResponse {
    return { content: message, model: this.model, usage: this._zeroUsage() };
  }

  private async *_yieldWarning(message: string): AsyncGenerator<LLMChunk> {
    yield { content: message, isFinal: false, usage: this._zeroUsage() };
    yield { content: '', isFinal: true, usage: this._zeroUsage() };
  }

  private _errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }
}
