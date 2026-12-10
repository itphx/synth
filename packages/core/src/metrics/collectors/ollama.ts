/**
 * ADR-094: метрики локального раннера (Ollama).
 *
 * Единственная метрика — `synth_ollama_loaded_models`: сколько моделей прямо
 * сейчас загружено в память раннера. Лейбл один — `provider` (имя провайдера
 * из каталога инстанса); `session_id`/`user_id` и прочие измерения контрактом
 * ADR-094 запрещены: метрика описывает состояние раннера, а не запрос.
 *
 * Значение ставится по факту чтения `GET /api/ps` (роут статуса провайдера);
 * «эндпоинт недоступен» (старый Ollama) метрику не трогает — неизвестное
 * состояние не равно нулю загруженных моделей.
 */
import type { MetricsRegistry } from '../registry.js';

/** Имя метрики (контракт наблюдаемости). */
export const OLLAMA_LOADED_MODELS_METRIC = 'synth_ollama_loaded_models';

/**
 * Рекордер `synth_ollama_loaded_models`: регистрация gauge ленивая и
 * идемпотентная (реестр возвращает тот же инструмент).
 *
 * Ошибки метрик не влияют на ответ роута — вызывающий оборачивает вызов в
 * `try/catch` (как остальные доменные коллекторы).
 */
export function createOllamaLoadedModelsRecorder(
  registry: MetricsRegistry,
): (provider: string, loaded: number) => void {
  const gauge = registry.gauge(
    OLLAMA_LOADED_MODELS_METRIC,
    'Number of models currently loaded in the local Ollama runner.',
    ['provider'],
  );
  return (provider: string, loaded: number): void => {
    try {
      const value = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
      gauge.set({ provider: provider || 'unknown' }, value);
    } catch {
      // Метрики не должны ломать статус провайдера.
    }
  };
}
