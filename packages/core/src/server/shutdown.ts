// Graceful shutdown: дренаж HTTP/WS, ожидание остановки ходов и общий дедлайн.
//
// `process.exit` в конце shutdown обрывает всё, что ещё не завершилось:
// in-flight HTTP-запросы, живые WS/SSE-соединения, недописанную историю ходов.
// Здесь — **тестируемые** примитивы, которые `main.ts` вызывает по порядку
// (сам `main.ts` — CLI, напрямую не тестируется):
//
// - `closeServers` — закрыть WS, перестать принимать соединения и дождаться
//   завершения in-flight запросов (таймаут → принудительное закрытие);
// - `waitForStreamsStop` — дождаться снятия маркера `currentStream` у сессий,
//   чьи ходы отменены (опрос `getSessionMeta`);
// - `runShutdownSteps` — общий дедлайн последовательности шагов shutdown;
// - `resolveShutdownTimeoutMs` — бюджет из `SYNTH_SHUTDOWN_TIMEOUT_MS`.
//
// Порядок, который держит `main.ts`: сначала остановить приём (процессоры
// очереди), затем отменить ходы, затем дренаж HTTP — и только потом
// `process.exit(exitCode)`.

/** Предел ожидания закрытия HTTP/WS по умолчанию, мс. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/** Общий бюджет graceful shutdown по умолчанию, мс (env `SYNTH_SHUTDOWN_TIMEOUT_MS`). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** Ожидание снятия маркера `currentStream` после отмены ходов, мс. */
export const DEFAULT_STREAM_STOP_TIMEOUT_MS = 2_000;

/** Такт опроса маркера `currentStream`, мс. */
export const DEFAULT_STREAM_POLL_INTERVAL_MS = 100;

/** Диагностика (по умолчанию — `console.warn`). */
export type ShutdownWarn = (message: string) => void;

const defaultWarn: ShutdownWarn = (message) => console.warn(message);

/** Текст ошибки без стектрейса (в лог shutdown не тащим лишнего). */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Минимальный контракт HTTP-сервера, нужный дренажу (Node `http.Server`). */
export interface CloseableServer {
  close(cb?: (err?: Error) => void): void;
  /** Node ≥ 18.2: закрыть простаивающие keep-alive соединения. */
  closeIdleConnections?(): void;
  /** Node ≥ 18.2: закрыть все соединения (в т.ч. активные). */
  closeAllConnections?(): void;
}

/** Минимальный контракт WS-сервера (`ws.WebSocketServer`). */
export interface CloseableWss {
  close(cb?: (err?: Error) => void): void;
  /** Живые клиенты (`ws` отдаёт `Set<WebSocket>`). */
  clients?: Iterable<unknown>;
}

export interface CloseServerOptions {
  /** Предел ожидания закрытия, мс (default 5000). */
  timeoutMs?: number;
  /** Диагностика (по умолчанию console.warn). */
  warn?: ShutdownWarn;
}

export interface CloseServerResult {
  /** Сервер закрылся сам (in-flight запросы доиграны). */
  closed: boolean;
  /** Ожидание истекло — соединения закрыты принудительно. */
  timedOut: boolean;
}

/**
 * Закрыть WS-клиентов штатным close-фреймом.
 *
 * `ws.WebSocketServer.close()` **не рвёт** соединения: он ждёт, пока клиенты
 * уйдут сами, и только тогда зовёт колбэк. Живой UI держит WS постоянно,
 * поэтому без этого шага дренаж гарантированно упирается в таймаут.
 */
function closeWsClients(wss: CloseableWss): void {
  if (!wss.clients) return;
  for (const client of wss.clients) {
    try {
      const socket = client as {
        close?: (code?: number, reason?: string) => void;
        terminate?: () => void;
      };
      if (typeof socket.close === 'function') {
        // 1001 «going away» — штатное завершение при остановке сервера.
        socket.close(1001, 'shutdown');
      } else if (typeof socket.terminate === 'function') {
        socket.terminate();
      }
    } catch {
      // Клиент уже закрыт — не мешает остановке.
    }
  }
}

/**
 * Закрыть HTTP-сервер и WS-сервер, дождаться (с таймаутом).
 *
 * Порядок: `wss.close()` (WS-клиенты долгоживущие — иначе `server.close` не
 * завершится) → `server.closeIdleConnections()` → `server.close(cb)`. По
 * таймауту — `server.closeAllConnections()` + предупреждение.
 *
 * Остаток (осознанно, реестра нет): SSE-соединения (`GET /api/v2/events`)
 * живут в потоке Hono и не имеют реестра клиентов — их закрывает только
 * `closeAllConnections()` по таймауту (сокет → `res.close` → abort сигнала
 * запроса → стрим завершается).
 */
export async function closeServers(
  server: CloseableServer,
  wss: CloseableWss,
  opts: CloseServerOptions = {},
): Promise<CloseServerResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const warn = opts.warn ?? defaultWarn;

  // 1. WS — первым: клиенты долгоживущие, и пока их сокеты висят, `server.close`
  //    не завершится (upgraded-соединения учитываются сервером как живые).
  const wssClosed = new Promise<void>((resolve) => {
    try {
      wss.close((err?: Error) => {
        if (err) warn(`[Shutdown] закрытие WS-сервера: ${errorText(err)}`);
        resolve();
      });
    } catch (err) {
      warn(`[Shutdown] закрытие WS-сервера не выполнено: ${errorText(err)}`);
      resolve();
    }
  });
  closeWsClients(wss);

  // 2. Простаивающие keep-alive соединения закрываем сразу — ждать их незачем.
  try {
    server.closeIdleConnections?.();
  } catch {
    // Не критично: соединения закроются по таймауту/принудительно.
  }

  // 3. HTTP: новые соединения не принимаем, in-flight запросы доигрываем.
  const serverClosed = new Promise<void>((resolve) => {
    try {
      server.close((err?: Error) => {
        if (err) warn(`[Shutdown] закрытие HTTP-сервера: ${errorText(err)}`);
        resolve();
      });
    } catch (err) {
      warn(`[Shutdown] закрытие HTTP-сервера не выполнено: ${errorText(err)}`);
      resolve();
    }
  });

  const closed = await settleWithin(Promise.all([wssClosed, serverClosed]), timeoutMs);
  if (closed) return { closed: true, timedOut: false };

  warn(`[Shutdown] HTTP/WS не закрылись за ${timeoutMs} мс — закрываю соединения принудительно`);
  try {
    server.closeAllConnections?.();
  } catch (err) {
    warn(`[Shutdown] принудительное закрытие соединений не выполнено: ${errorText(err)}`);
  }
  return { closed: false, timedOut: true };
}

/** Дождаться промиса не дольше `timeoutMs`; `false` — не успел. */
async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => true as const), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface StreamStopOptions {
  /** Предел ожидания, мс (default 2000). */
  timeoutMs?: number;
  /** Такт опроса, мс (default 100). */
  intervalMs?: number;
  /** Снимок метаданных сессии (`SessionManager.getSessionMeta`). */
  getMeta: (sessionId: string) => Promise<{ currentStream?: unknown } | null>;
  /** Пауза между опросами (тестовый шов). */
  sleep?: (ms: number) => Promise<void>;
  /** Диагностика (по умолчанию console.warn). */
  warn?: ShutdownWarn;
}

/**
 * Дождаться, пока у сессий снимется маркер `currentStream` (ход завершился).
 *
 * Возвращает **залипшие** сессии — у них маркер остался: вызывающий закрывает
 * их историю сразу (`recoverStreamingMessages`), не дожидаясь следующего хода
 * или рестарта. Сессия, которую не удалось прочитать (удалена/хранилище
 * недоступно), считается залипшей — попытка восстановления безопасна.
 */
export async function waitForStreamsStop(
  sessionIds: readonly string[],
  opts: StreamStopOptions,
): Promise<string[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STREAM_STOP_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_STREAM_POLL_INTERVAL_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const pending = new Set(sessionIds);
  const deadline = Date.now() + timeoutMs;

  while (pending.size > 0) {
    for (const sessionId of [...pending]) {
      try {
        const meta = await opts.getMeta(sessionId);
        if (!meta || !meta.currentStream) pending.delete(sessionId);
      } catch {
        // Прочитать не удалось — оставляем в списке: восстановление истории
        // идемпотентно и не зависит от того, что мы не смогли прочитать.
      }
    }
    if (pending.size === 0) break;
    if (Date.now() >= deadline) break;
    await sleep(intervalMs);
  }

  return [...pending];
}

/** Шаг последовательности shutdown. */
export interface ShutdownStep {
  /** Имя шага (в логе и в списке незавершённых). */
  name: string;
  /** Работа шага; ошибка не прерывает последовательность. */
  run: () => Promise<unknown> | unknown;
  /**
   * Собственный предел шага, мс. Задан — по истечении шаг пропускается, а
   * последовательность идёт дальше (общий дедлайн при этом не тратится).
   */
  timeoutMs?: number;
}

export interface RunShutdownStepsOptions {
  /** Общий бюджет последовательности, мс (default 10000). */
  timeoutMs?: number;
  /** Диагностика (по умолчанию console.warn). */
  warn?: ShutdownWarn;
}

export interface ShutdownStepsResult {
  /** Шаги, завершившиеся успешно. */
  completed: string[];
  /** Шаги, бросившие ошибку (последовательность продолжена). */
  failed: string[];
  /** Шаги, не завершившиеся в отведённое время. */
  timedOut: string[];
}

/**
 * Выполнить шаги shutdown последовательно под общим дедлайном.
 *
 * Гарантии: ошибка шага не прерывает последовательность и **не меняет**
 * запрошенный код выхода; по истечении общего бюджета оставшиеся шаги
 * помечаются незавершёнными, пишется предупреждение со списком — вызывающий
 * всё равно завершает процесс (`process.exit(exitCode)`).
 */
export async function runShutdownSteps(
  steps: readonly ShutdownStep[],
  opts: RunShutdownStepsOptions = {},
): Promise<ShutdownStepsResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const warn = opts.warn ?? defaultWarn;
  const deadline = Date.now() + timeoutMs;
  const completed: string[] = [];
  const failed: string[] = [];
  const timedOut: string[] = [];
  let deadlineHit = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      timedOut.push(...steps.slice(i).map((item) => item.name));
      deadlineHit = true;
      break;
    }
    const budget = step.timeoutMs === undefined ? remaining : Math.min(remaining, step.timeoutMs);
    const outcome = await runStep(step, budget, warn);
    if (outcome === 'ok') {
      completed.push(step.name);
      continue;
    }
    if (outcome === 'failed') {
      failed.push(step.name);
      continue;
    }
    // Таймаут: собственный предел шага — идём дальше, общий дедлайн — выходим.
    timedOut.push(step.name);
    if (step.timeoutMs !== undefined && step.timeoutMs < remaining) {
      warn(`[Shutdown] шаг «${step.name}» не завершился за ${step.timeoutMs} мс — пропущен`);
      continue;
    }
    timedOut.push(...steps.slice(i + 1).map((item) => item.name));
    deadlineHit = true;
    break;
  }

  if (deadlineHit) {
    warn(`[Shutdown] общий таймаут ${timeoutMs} мс: не завершены шаги: ${timedOut.join(', ')}`);
  }
  return { completed, failed, timedOut };
}

/** Выполнить шаг с бюджетом: `ok` | `failed` | `timeout`. */
async function runStep(
  step: ShutdownStep,
  budgetMs: number,
  warn: ShutdownWarn,
): Promise<'ok' | 'failed' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), budgetMs);
  });
  // Работа шага не отменяется (в Node нет отмены промиса): по таймауту мы
  // просто перестаём её ждать, а её возможная ошибка гасится здесь же —
  // иначе она всплыла бы unhandled rejection уже после выхода.
  const work = (async (): Promise<'ok' | 'failed'> => {
    try {
      await step.run();
      return 'ok';
    } catch (err) {
      warn(`[Shutdown] шаг «${step.name}» завершился ошибкой: ${errorText(err)}`);
      return 'failed';
    }
  })();
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Бюджет graceful shutdown из окружения (`SYNTH_SHUTDOWN_TIMEOUT_MS`).
 *
 * Невалидное/неположительное значение — дефолт (fail-safe: shutdown не должен
 * зависнуть из-за опечатки в env).
 */
export function resolveShutdownTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.SYNTH_SHUTDOWN_TIMEOUT_MS;
  if (!raw) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  return Math.floor(parsed);
}
