/**
 * ADR-094: метрики одного LLM-вызова (GatewayProvider).
 *
 * Контракт лейблов ограничен: `provider`/`model`/`outcome` и `kind` токенов.
 * Значения берутся из фактического вызова; `usage` — финальный (у стрима —
 * последний чанк с usage). Ошибки метрик не влияют на вызов.
 */
import type { TokenUsage } from '@itphx/synth-shared';
import type { MetricsRegistry } from '../registry.js';

/** Исход одного LLM-вызова (контракт ADR-094). */
export type LlmCallOutcome = 'ok' | 'error' | 'cancelled' | 'rate_limited' | 'blocked';

/** Информация о завершённом LLM-вызове. */
export interface LlmCallInfo {
  provider: string;
  model: string;
  outcome: LlmCallOutcome;
  durationMs: number;
  usage?: TokenUsage;
}

/** Набор метрик одного LLM-вызова (ленивая идемпотентная регистрация). */
export function createLlmCallRecorder(registry: MetricsRegistry): (info: LlmCallInfo) => void {
  const requests = registry.counter(
    'synth_llm_requests_total',
    'Total number of LLM requests.',
    ['provider', 'model', 'outcome'],
  );
  const durations = registry.histogram(
    'synth_llm_duration_seconds',
    'LLM request duration in seconds.',
    ['provider', 'model'],
  );
  const tokens = registry.counter(
    'synth_llm_tokens_total',
    'Total number of LLM tokens.',
    ['provider', 'model', 'kind'],
  );

  return (info: LlmCallInfo): void => {
    try {
      const provider = info.provider || 'unknown';
      const model = info.model || 'unknown';
      requests.inc({ provider, model, outcome: info.outcome });
      if (Number.isFinite(info.durationMs)) {
        durations.observe({ provider, model }, Math.max(0, info.durationMs) / 1000);
      }

      const usage = info.usage;
      if (!usage) return;
      const kinds: Array<[string, number | undefined]> = [
        ['input', usage.inputTokens],
        ['output', usage.outputTokens],
        ['cache_read', usage.cacheReadTokens],
        ['cache_write', usage.cacheWriteTokens],
        ['reasoning', usage.reasoningTokens],
      ];
      for (const [kind, value] of kinds) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
          tokens.inc({ provider, model, kind }, value);
        }
      }
    } catch {
      // Метрики не должны ломать LLM-вызов.
    }
  };
}

/** Корзины ожидания слота в очереди планировщика (секунды). */
export const LLM_QUEUE_WAIT_BUCKETS: readonly number[] = [
  0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300,
];

/**
 * Планировщик обращений к провайдерам (п.9): метрики загрузки и очереди.
 *
 * Контракт лейблов ADR-094 — **только** `provider` (имя провайдера каталога).
 * `session_id`/`user_id`/`model` сюда не идут: загрузка — свойство раннера, а не
 * пользователя, и кардинальность по сессиям недопустима.
 *
 * - `synth_llm_in_flight{provider}` — сколько LLM-вызовов к провайдеру сейчас
 *   в полёте (занятые слоты);
 * - `synth_llm_queue_depth{provider}` — сколько ждут слот;
 * - `synth_llm_wait_seconds{provider}` — сколько ждали слот до его получения.
 */
export interface LlmSchedulerRecorder {
  inFlight(provider: string, value: number): void;
  queueDepth(provider: string, value: number): void;
  waitSeconds(provider: string, seconds: number): void;
}

/** Собрать рекордер метрик планировщика (ленивая идемпотентная регистрация). */
export function createLlmSchedulerRecorder(registry: MetricsRegistry): LlmSchedulerRecorder {
  const inFlight = registry.gauge(
    'synth_llm_in_flight',
    'Number of LLM requests currently in flight to the provider.',
    ['provider'],
  );
  const queueDepth = registry.gauge(
    'synth_llm_queue_depth',
    'Number of LLM requests waiting for a provider slot.',
    ['provider'],
  );
  const waitSeconds = registry.histogram(
    'synth_llm_wait_seconds',
    'Time spent waiting for a provider slot in seconds.',
    ['provider'],
    LLM_QUEUE_WAIT_BUCKETS,
  );

  return {
    inFlight: (provider, value) => {
      try {
        inFlight.set({ provider: provider || 'unknown' }, Math.max(0, value));
      } catch {
        // Метрики не должны ломать LLM-поток.
      }
    },
    queueDepth: (provider, value) => {
      try {
        queueDepth.set({ provider: provider || 'unknown' }, Math.max(0, value));
      } catch {
        // см. выше
      }
    },
    waitSeconds: (provider, seconds) => {
      try {
        if (Number.isFinite(seconds)) waitSeconds.observe({ provider: provider || 'unknown' }, Math.max(0, seconds));
      } catch {
        // см. выше
      }
    },
  };
}
