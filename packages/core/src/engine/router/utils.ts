/**
 * Общие утилиты для подсистемы роутинга (ADR-034).
 */

import type { ProviderConfig as SharedProviderConfig, ReasoningLevel, ModelCompatibility } from '@itphx/synth-shared';
import { mergeModelCompatibility } from '@itphx/synth-shared';
import type { ProviderConfig as CoreProviderConfig } from '../../providers/base.js';

/**
 * Размер контекстного окна для провайдера: явный `provider.numCtx` важнее,
 * иначе — окно модели из каталога (`ModelConfig.contextWindow`).
 *
 * Правило **одно на все пути** создания провайдера (шаг агента, саб-агент,
 * сжатие контекста, aux-модели вложений): локальный раннер (Ollama) выделяет
 * контекст **на запрос**, и два вызова с разным `num_ctx` заставляют его
 * перезагрузить модель — десятки секунд, полная перекладка весов и давление на
 * память хоста. Пустое окно (раннер подставляет свой дефолт, у Ollama 4096)
 * рядом с окном модели (например 65536) — это и есть та самая перезагрузка
 * посреди хода (инцидент: сжатие контекста уходило без `num_ctx`).
 */
export function resolveNumCtx(
  shared: SharedProviderConfig,
  contextWindow?: number,
): number | undefined {
  if (shared.numCtx !== undefined && shared.numCtx > 0) return shared.numCtx;
  return contextWindow !== undefined && contextWindow > 0 ? contextWindow : undefined;
}

/**
 * Конфиг инстанса → конфиг ядра.
 *
 * `compatibility` собирается из двух уровней: `provider.compatibility` (из
 * JSON провайдера) + переданный `compatibility` модели (резолвер по каталогу
 * моделей). Модель перекрывает провайдера по каждому полю; недостающее
 * добирает эвристика в провайдере (`resolveProviderCompatibility`).
 *
 * `numCtx` — по общему правилу `resolveNumCtx`.
 */
export function toCoreProviderConfig(
  shared: SharedProviderConfig,
  model: string,
  reasoningLevel?: ReasoningLevel,
  compatibility?: ModelCompatibility,
  /** Окно модели из каталога — fallback для `provider.numCtx` (см. `resolveNumCtx`). */
  contextWindow?: number,
): CoreProviderConfig {
  const merged = mergeModelCompatibility(shared.compatibility, compatibility);
  return {
    name: shared.name,
    type: shared.type,
    url: shared.baseUrl || '',
    apiKey: shared.apiKey || '',
    model,
    timeout: shared.timeout,
    reasoningLevel,
    ...(Object.keys(merged).length > 0 ? { compatibility: merged } : {}),
    numCtx: resolveNumCtx(shared, contextWindow),
    // Расширенные параметры провайдера (пакет «расширенные параметры»):
    // `keepAlive` — время жизни модели в нативном раннере Ollama; `extraBody` —
    // провайдерские поля тела запроса. Оба меняют тело запроса, но не состав
    // инстанса — в ключ кеша `ProviderPool` не входят (как `timeout`/`retry`).
    ...(shared.keepAlive !== undefined ? { keepAlive: shared.keepAlive } : {}),
    ...(shared.extraBody ? { extraBody: shared.extraBody } : {}),
    // `concurrency` — будущий планировщик; пока только пробрасывается в инстанс.
    ...(shared.concurrency !== undefined ? { concurrency: shared.concurrency } : {}),
    // Индивидуальная политика ретраев провайдера (пакет «индивидуальные
    // параметры провайдера»): запись каталога → провайдер → цикл хода.
    ...(shared.retry ? { retry: shared.retry } : {}),
  };
}
