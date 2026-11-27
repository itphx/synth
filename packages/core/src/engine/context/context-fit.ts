/**
 * Предохранитель контекстного окна — **единый шов** «влезает ли промпт».
 *
 * Одна функция (`assertContextFits`) на все точки, где решение о блокировке
 * принимается: приём сообщения (`POST /sessions/:id/prompt`) и старт хода в
 * движке. Своих проверок в обработчиках быть не должно — иначе правила
 * расходятся (та же причина, что у prefix-guard доступа, инвариант 16).
 *
 * ## Правило (решение владельца)
 *
 * ```text
 * allowLimit = windowTokens − reserveTokens
 * block ⟺ policy === 'enforce' && windowSource === 'catalog' && estimatedTokens > allowLimit
 * ```
 *
 * - **Только реальное превышение**: «примерное» окно (справочник известных
 *   моделей/`DEFAULT_CONTEXT_WINDOW`) не блокирует никогда — оценка против
 *   оценки даёт ложные запреты на ровном месте. Такое окно даёт максимум
 *   предупреждение (`windowSource: 'fallback'` в `details`).
 * - Политика инстанса (`context.windowPolicy`) по умолчанию `warn`: блокировка
 *   действует только при `enforce`; `off` — проверок нет.
 * - Арифметику лимита не дублируем: её считает `checkContextWindowWindow`
 *   (`window-guard.ts`) — здесь только интерпретация решения с учётом
 *   источника окна.
 */
import type { ContextWindowPolicy } from '@itphx/synth-shared';
import { checkContextWindowWindow } from './window-guard.js';
import type { ContextWindowCheckResult } from './window-guard.js';

/** Код ошибки/события превышения контекстного окна (машинный контракт). */
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED';

/**
 * Источник размера окна:
 * - `catalog` — окно задано в каталоге моделей (`ModelConfig.context_window > 0`):
 *   это факт о модели, по нему можно блокировать;
 * - `fallback` — окно получено из справочника известных моделей либо не
 *   известно вовсе: это оценка, блокировать по ней нельзя.
 */
export type ContextWindowSource = 'catalog' | 'fallback';

/** Вход проверки: политика, оценка объёма промпта и окно модели. */
export interface ContextFitInput {
  /** Эффективная политика инстанса (`env > runtime > config > default`). */
  policy: ContextWindowPolicy;
  /** Оценка объёма промпта в токенах (сообщения + системный блок + тулы). */
  estimatedTokens: number;
  /** Размер окна модели в токенах (`0`/`<= 0` — неизвестно). */
  windowTokens: number;
  /** Резерв под вывод (эффективный `max_tokens` вызова). */
  reserveTokens?: number;
  /** Источник окна (`catalog` — можно блокировать). */
  windowSource: ContextWindowSource;
  /** Модель — для тела ошибки и диагностики. */
  model?: string;
}

/**
 * Детали превышения — ровно тот набор, который уходит в тело `409`
 * (`error.details`) и в лог: клиент и оператор видят одно и то же.
 */
export interface ContextFitDetails {
  /** Модель, для которой считалось окно. */
  model?: string;
  /** Размер окна модели (токены). */
  windowTokens: number;
  /** Оценка промпта (токены). */
  estimatedTokens: number;
  /** Допустимый объём промпта: `windowTokens − reserveTokens`. */
  allowLimit: number;
  /** На сколько оценка превышает лимит (`estimatedTokens − allowLimit`). */
  overBy: number;
  /** Источник окна: блокировать можно только по `catalog`. */
  windowSource: ContextWindowSource;
}

/** Результат проверки: `ok` — ход разрешён, иначе — машинный код и детали. */
export type ContextFitResult =
  | { ok: true; decision: ContextWindowCheckResult }
  | {
    ok: false;
    code: typeof CONTEXT_WINDOW_EXCEEDED_CODE;
    details: ContextFitDetails;
    decision: ContextWindowCheckResult;
  };

/**
 * Проверить, влезает ли оценка промпта в окно модели **для блокировки**.
 *
 * Решение об арифметике принимает `checkContextWindowWindow`; здесь оно
 * сужается правилом «блокировать можно только по окну из каталога». Поэтому
 * `enforce` + окно из справочника даёт `ok: true` (расхождение с политикой
 * осознано: политика говорит «как строго», источник окна — «можно ли вообще»).
 */
export function assertContextFits(input: ContextFitInput): ContextFitResult {
  const decision = checkContextWindowWindow({
    policy: input.policy,
    estimatedTokens: input.estimatedTokens,
    windowTokens: input.windowTokens,
    ...(input.reserveTokens !== undefined ? { reserveTokens: input.reserveTokens } : {}),
  });

  // Блокировка — только при реальном превышении по окну ИЗ КАТАЛОГА.
  // `decision.action === 'block'` уже включает `policy === 'enforce'` и
  // известное окно; отсутствующий `allowLimit` (неизвестное окно) блокировать
  // не может по определению.
  const canBlock = input.windowSource === 'catalog' && decision.allowLimit !== undefined;
  if (decision.action !== 'block' || !canBlock) return { ok: true, decision };

  const allowLimit = decision.allowLimit!;
  return {
    ok: false,
    code: CONTEXT_WINDOW_EXCEEDED_CODE,
    decision,
    details: {
      ...(input.model ? { model: input.model } : {}),
      windowTokens: input.windowTokens,
      estimatedTokens: input.estimatedTokens,
      allowLimit,
      overBy: Math.max(0, input.estimatedTokens - allowLimit),
      windowSource: input.windowSource,
    },
  };
}

/**
 * Источник размера окна модели — структурный минимум оптимизатора контекста.
 *
 * `getCatalogContextWindow` — окно **из каталога** (`ModelConfig.contextWindow`),
 * `0` — не задано; `getContextWindow` — любое известное окно (каталог либо
 * справочник), `0` — неизвестно.
 */
export interface ContextWindowProbe {
  getCatalogContextWindow?(modelId?: string): number;
  getContextWindow?(modelId?: string): number;
}

/** Окно модели и его источник — для `assertContextFits`. */
export interface ContextWindowInfo {
  windowTokens: number;
  windowSource: ContextWindowSource;
}

/**
 * Определить окно модели и его источник.
 *
 * Различать каталог и справочник умеет только источник, который знает про
 * каталог (`getCatalogContextWindow`). Если такого метода нет (частичные
 * моки/альтернативные реализации), известное окно трактуется как `catalog`:
 * это окно, за которое источник ручается, — прежнее поведение проверок
 * сохраняется.
 */
export function resolveContextWindowInfo(
  probe: ContextWindowProbe | null | undefined,
  modelId?: string,
): ContextWindowInfo {
  const knowsCatalog = typeof probe?.getCatalogContextWindow === 'function';
  if (knowsCatalog) {
    const catalog = probe!.getCatalogContextWindow!(modelId);
    if (typeof catalog === 'number' && catalog > 0) {
      return { windowTokens: catalog, windowSource: 'catalog' };
    }
  }
  const window = typeof probe?.getContextWindow === 'function'
    ? probe.getContextWindow(modelId)
    : 0;
  const windowTokens = typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : 0;
  return { windowTokens, windowSource: knowsCatalog ? 'fallback' : 'catalog' };
}
