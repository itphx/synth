/**
 * Heartbeat хода и heartbeat вызова (ADR-118 §5, addendum «живость хода»).
 *
 * ## Зачем
 *
 * Клиент считает ход живым **только** по событиям хода: точка у названия
 * сессии в дереве мигает, пока тишина (`sessionSilenceMs`) не больше 120 с
 * (`STALE_TURN_SILENCE_MS` в UI; порог сознательно **не** менялся). Но у хода
 * есть легальные паузы, в которые событий нет вообще:
 *
 * - foreground-инструмент исполняется до 10 минут (`TIMEOUT_FG_MAX_SEC`):
 *   `tool_call.started` → долгий `await execute()` → `tool_call.result`;
 * - вызов модели молчит (провайдер думает, стрима ещё нет).
 *
 * Без сигнала живости индикатор гас на 120-й секунде легальной работы — и это
 * читалось как «сервер бросил ход» (репорт владельца). Отсюда два сигнала:
 * `tool_call.progress` (публикует обёртка исполнения инструмента, см.
 * `TOOL_PROGRESS_INTERVAL_MS`) и `turnheartbeat` (этот модуль).
 *
 * ## Что здесь
 *
 * `startTurnHeartbeat` — таймер, который **только при тишине** публикует
 * `turnheartbeat` в канал сессии: «ход жив, событий по существу нет».
 * Публикация — не состояние: в историю ничего не пишется, терминальных
 * последствий нет, своего обработчика у клиента нет (событие лишь продлевает
 * живость).
 *
 * Три предохранителя, чтобы сигнал не стал вечным:
 *
 * 1. `isQuiet()` — публикуем только если в канал давно ничего не приходило
 *    (`EventBus.lastPublishAt`): на здоровом ходе heartbeat не забивает канал;
 * 2. `TURN_HEARTBEAT_MAX_MS` — жёсткий предел жизни таймера: патологически
 *    зависший ход не должен «жить» вечно, после предела heartbeat замолкает и
 *    сторож зависших ходов (`useStaleTurnGuard`) снова работает как раньше;
 * 3. `stop()` + `unref()` — таймер гаснет на любом исходе хода (в т.ч. на
 *    исключении) и не держит процесс.
 */

/**
 * Период heartbeat'а хода (мс).
 *
 * 20 с — заметно меньше порога тишины (120 с): три сигнала на порог, поэтому
 * одиночный пропуск (событийная петля занята) не гасит индикатор.
 */
export const TURN_HEARTBEAT_INTERVAL_MS = 20_000;

/**
 * Жёсткий предел жизни heartbeat'а (мс) — час.
 *
 * Ход, который «висит» час без событий по существу, — патология (сетевой
 * тупик, зависший провайдер); такой ход не должен выглядеть живым вечно.
 * После предела heartbeat молчит, тишина растёт и сторож закрывает ход — ровно
 * как до этого механизма.
 */
export const TURN_HEARTBEAT_MAX_MS = 3_600_000;

/**
 * Период heartbeat'а **инструмента** (мс) — событие `tool_call.progress`.
 *
 * Тот же такт, что у heartbeat'а хода: оба сигнала закрывают одну дыру
 * (легальная тишина до 10 минут foreground-вызова), поэтому порознь их крутить
 * незачем. Константа живёт здесь, а не в оркестраторе: она нужна **двум**
 * обёрткам исполнения (основной ход и цикл саб-агента), а импорт оркестратора
 * в `run-cycle` завёл бы цикл модулей.
 */
export const TOOL_PROGRESS_INTERVAL_MS = 20_000;

/** Параметры heartbeat'а. */
export interface TurnHeartbeatOptions {
  /**
   * Публикация сигнала живости. Вызывается только при тишине и до `maxMs`;
   * ошибка публикации глушится — heartbeat это наблюдение, а не работа хода.
   */
  publish: () => void;
  /**
   * «В канале давно ничего не было» — решение вызывающего (обычно
   * `Date.now() - eventBus.lastPublishAt(sessionId) >= intervalMs`).
   */
  isQuiet: () => boolean;
  /** Часы (тесты подменяют). По умолчанию `Date.now`. */
  now?: () => number;
  /** Период проверки/публикации, мс. По умолчанию `TURN_HEARTBEAT_INTERVAL_MS`. */
  intervalMs?: number;
  /** Жёсткий предел жизни heartbeat'а, мс. По умолчанию `TURN_HEARTBEAT_MAX_MS`. */
  maxMs?: number;
}

/** Ручка управления heartbeat'ом: `stop()` идемпотентен и обязателен. */
export interface TurnHeartbeatHandle {
  stop(): void;
}

/**
 * Запустить heartbeat хода.
 *
 * Таймер `unref`-нут: ход закончился, а интервал не держит процесс живым
 * (паритет с `startGateTimeout`). `stop()` идемпотентен — вызывать его в
 * `finally` безопасно даже там, где ход завершился исключением.
 */
export function startTurnHeartbeat(opts: TurnHeartbeatOptions): TurnHeartbeatHandle {
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? TURN_HEARTBEAT_INTERVAL_MS;
  const maxMs = opts.maxMs ?? TURN_HEARTBEAT_MAX_MS;
  const startedAt = now();
  let stopped = false;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  const timer = setInterval(() => {
    if (stopped) return;
    // Предел жизни: замолкаем и снимаем таймер — иначе интервал жил бы до
    // остановки хода, которой может не быть никогда.
    if (now() - startedAt >= maxMs) {
      stop();
      return;
    }
    // Тишины нет — событий по существу достаточно, heartbeat не нужен.
    if (!opts.isQuiet()) return;
    try {
      opts.publish();
    } catch {
      // heartbeat — наблюдение: сбой публикации не должен ронять ход
    }
  }, intervalMs);
  // `unref` есть у таймеров Node; в тестовых средах может отсутствовать.
  if (typeof timer.unref === 'function') timer.unref();

  return { stop };
}
