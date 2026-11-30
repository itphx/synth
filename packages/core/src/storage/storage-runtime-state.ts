/**
 * A2 «Живой обрыв связи с БД»: состояние связи с хранилищем **работающего**
 * инстанса.
 *
 * ## Зачем отдельный шов
 *
 * `StorageContext.degraded` (ADR-098) описывает *старт*: сервис поднялся на
 * файловом фоллбеке (A1 — только в явном режиме восстановления) или не поднялся
 * вовсе. Обрыв связи у **уже работающего** инстанса — другое состояние: контекст
 * хранения жив и указывает на БД, но запросы к ней падают (`ECONNREFUSED`,
 * класс SQLSTATE `08`, `57P01-03`), простаивающие клиенты пула эмитят `error`.
 * Раньше это выглядело как набор случайных 500 без кода: UI не знал, что
 * происходит, тулы продолжали пытаться писать, а `pg.Pool` без обработчика
 * `'error'` мог уронить процесс необработанным исключением.
 *
 * ## Контракт
 *
 * - состояние `ok` | `disconnected` + `since` / `reason` / `lastOkAt` / `recovery`;
 *   `recovery` читается из рантайм-флага A1 (`engine/permission/storage-state.ts`),
 *   чтобы признак не дублировался в двух местах;
 * - **единственная точка записи** — `markDisconnected`/`markConnected`; вызывают
 *   её три шва детекта: `app.onError` standalone и managed (ошибка запроса) и
 *   `pool.on('error')` драйвера PostgreSQL (ошибка простаивающего клиента);
 * - подписчики (`subscribe`) получают снимок **только при смене** состояния —
 *   повторный `markDisconnected` во время той же аварии событий не порождает
 *   (иначе плашка мигала бы на каждом упавшем запросе);
 * - логи: одна строка на переход `ok → disconnected` (с причиной) и одна на
 *   `disconnected → ok` (с длительностью);
 * - модульное состояние (не синглтон порта, ADR-096): одна сборка приложения —
 *   одно состояние, как у рантайм-флага деградации и отчёта о старте БД.
 *   Пишется и читается в рамках процесса; в тестах сбрасывается
 *   `resetStorageRuntimeStateForTests()`.
 */
import type { StorageConnectionState, StorageStateEventData } from '@itphx/synth-shared';
import { getStorageDegradedState } from '../engine/permission/storage-state.js';

/** Снимок состояния связи с хранилищем (payload `storage.state`, поля `/health`). */
export interface StorageRuntimeStateSnapshot {
  /** Текущее состояние связи. */
  state: StorageConnectionState;
  /** Момент входа в `disconnected` (ISO-8601); в `ok` — отсутствует. */
  since?: string;
  /** Причина обрыва (текст ошибки драйвера без кредов/DSN). */
  reason?: string;
  /** Момент последней успешной связи (ISO-8601). */
  lastOkAt?: string;
  /** A1: инстанс в явном режиме восстановления (`--recovery`, read-only). */
  recovery?: boolean;
}

/** Подписчик смены состояния: получает снимок **после** применения изменения. */
export type StorageRuntimeStateListener = (snapshot: StorageRuntimeStateSnapshot) => void;

/**
 * Сетевые коды Node, означающие недоступность/обрыв соединения с БД
 * (тот же набор, что у маппинга драйвера — `storage-postgres/src/errors.ts`).
 */
const CONNECTION_ERRNO: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
]);

/** Код доменной ошибки драйвера «сбой соединения с БД» (`PostgresConnectionError`). */
export const STORAGE_CONNECTION_ERROR_CODE = 'STORAGE_POSTGRES_CONNECTION';

/** Имя класса доменной ошибки драйвера (страховка, если `code` потерян). */
const STORAGE_CONNECTION_ERROR_NAME = 'PostgresConnectionError';

/** Глубина просмотра цепочки `cause` (драйвер сохраняет исходную ошибку в `cause`). */
const MAX_CAUSE_DEPTH = 5;

/** Состояние «связь есть» (модульная константа, чтобы не аллоцировать на чтение). */
const OK_STATE: StorageConnectionState = 'ok';

let currentState: StorageConnectionState = OK_STATE;
let disconnectedSince: string | undefined;
let disconnectReason: string | undefined;
let lastOkAt: string | undefined;

const listeners = new Set<StorageRuntimeStateListener>();

/** Снимок текущего состояния. */
export function getStorageRuntimeState(): StorageRuntimeStateSnapshot {
  const degraded = getStorageDegradedState();
  return {
    state: currentState,
    ...(disconnectedSince ? { since: disconnectedSince } : {}),
    ...(currentState === 'disconnected' && disconnectReason ? { reason: disconnectReason } : {}),
    ...(lastOkAt ? { lastOkAt } : {}),
    ...(degraded.recovery ? { recovery: true } : {}),
  };
}

/**
 * Подписка на смену состояния. Возвращает функцию отписки.
 * Начальное состояние подписчику **не** доставляется: вызывающий читает его
 * через `getStorageRuntimeState()`.
 */
export function subscribeStorageRuntimeState(
  listener: StorageRuntimeStateListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Разослать снимок подписчикам (падение подписчика не ломает остальных). */
function notify(snapshot: StorageRuntimeStateSnapshot): void {
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch (err) {
      console.warn(
        `[storage] подписчик состояния связи упал: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * Отметить обрыв связи с хранилищем.
 *
 * Идемпотентно по эффекту: повторный вызов во время той же аварии обновляет
 * причину (последняя ошибка информативнее первой), но `since` не сдвигает и
 * событие не публикует — плашка в UI не должна мигать на каждом упавшем запросе.
 *
 * @param reason причина (текст ошибки драйвера; креды/DSN сюда попадать не должны —
 *   `describeStorageError` их не переносит).
 */
export function markDisconnected(reason: string): void {
  const nowIso = new Date().toISOString();
  if (currentState === 'disconnected') {
    disconnectReason = reason;
    return;
  }
  currentState = 'disconnected';
  disconnectedSince = nowIso;
  disconnectReason = reason;
  console.warn(`[storage] связь с БД потеряна: ${reason}`);
  notify(getStorageRuntimeState());
}

/**
 * Отметить успешную связь (восстановление либо штатная работа).
 *
 * Переход `disconnected → ok` пишет одну строку с длительностью аварии и
 * публикует событие; повторный вызов в состоянии `ok` только обновляет
 * `lastOkAt` (событий не порождает).
 */
export function markConnected(): void {
  const nowIso = new Date().toISOString();
  const wasDisconnected = currentState === 'disconnected';
  const sinceMs = wasDisconnected && disconnectedSince ? Date.parse(disconnectedSince) : NaN;
  lastOkAt = nowIso;
  if (!wasDisconnected) return;
  currentState = OK_STATE;
  disconnectedSince = undefined;
  disconnectReason = undefined;
  const duration =
    Number.isFinite(sinceMs) ? ` через ${formatDuration(Date.now() - sinceMs)}` : '';
  console.log(`[storage] связь с БД восстановлена${duration}`);
  notify(getStorageRuntimeState());
}

/** Связь с хранилищем сейчас потеряна? */
export function isStorageDisconnected(): boolean {
  return currentState === 'disconnected';
}

/**
 * Сброс состояния (герметичные тесты): состояние `ok` без меток времени,
 * подписчики сохраняются (их снимает владелец через отписку).
 */
export function resetStorageRuntimeStateForTests(): void {
  currentState = OK_STATE;
  disconnectedSince = undefined;
  disconnectReason = undefined;
  lastOkAt = undefined;
  listeners.clear();
}

/** Длительность по-человечески: `850 мс`, `12 с`, `3 мин 5 с`, `2 ч 10 мин`. */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 мс';
  if (ms < 1000) return `${Math.round(ms)} мс`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} с`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds > 0 ? `${totalMinutes} мин ${seconds} с` : `${totalMinutes} мин`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} ч ${minutes} мин` : `${hours} ч`;
}

/** Признак «ошибка означает потерю связи» (код ошибки/SQLSTATE в цепочке `cause`). */
function isConnectionFailureCode(code: unknown): boolean {
  if (typeof code !== 'string' || code === '') return false;
  if (CONNECTION_ERRNO.has(code)) return true;
  // SQLSTATE: класс 08 — connection exceptions; 57P01/57P02/57P03 — сервер
  // останавливается/рвёт сессию (админ-шатдаун, `idle_in_transaction`).
  if (/^08[0-9A-Z]{3}$/.test(code)) return true;
  return code === '57P01' || code === '57P02' || code === '57P03';
}

/** Глубина просмотра: код ошибки есть на текущем уровне (без рекурсии). */
function matchesConnectionAt(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; name?: unknown };
  if (isConnectionFailureCode(candidate.code)) return true;
  if (candidate.code === STORAGE_CONNECTION_ERROR_CODE) return true;
  return candidate.name === STORAGE_CONNECTION_ERROR_NAME;
}

/**
 * Ошибка хранилища означает **потерю связи** (а не логическую/SQL-ошибку)?
 *
 * Разбирается цепочка `cause` (драйвер мапит сырую ошибку `pg` в доменный класс
 * и сохраняет оригинал): так распознаются и `PostgresConnectionError` из
 * драйвера, и «голая» ошибка `pg` (`ECONNRESET`, SQLSTATE `57P01`), пришедшая
 * из пула или из обработчика HTTP.
 */
export function isStorageConnectionError(err: unknown, depth = 0): boolean {
  if (!err || depth > MAX_CAUSE_DEPTH) return false;
  if (matchesConnectionAt(err)) return true;
  if (typeof err !== 'object') return false;
  const cause = (err as { cause?: unknown }).cause;
  return cause !== undefined && cause !== null ? isStorageConnectionError(cause, depth + 1) : false;
}

/** Максимальная длина причины в состоянии/событии (кадр не должен пухнуть). */
const MAX_REASON_LENGTH = 500;

/**
 * Человекочитаемая причина обрыва без «сырых» подробностей.
 *
 * Строка подключения/пароль в лог и событие не попадают: берётся только текст
 * сообщения (драйвер `pg` кредов в сообщениях не печатает) и код, обрезанный по
 * длине.
 */
export function describeStorageError(err: unknown): string {
  const code = (() => {
    let cursor: unknown = err;
    for (let depth = 0; depth <= MAX_CAUSE_DEPTH && cursor && typeof cursor === 'object'; depth += 1) {
      const value = (cursor as { code?: unknown }).code;
      if (typeof value === 'string' && value !== '' && value !== STORAGE_CONNECTION_ERROR_CODE) {
        return value;
      }
      cursor = (cursor as { cause?: unknown }).cause;
    }
    return undefined;
  })();
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.trim() === '' ? 'связь с БД потеряна' : raw.trim();
  const withCode = code && !message.includes(code) ? `${code}: ${message}` : message;
  return withCode.length > MAX_REASON_LENGTH
    ? `${withCode.slice(0, MAX_REASON_LENGTH - 1)}…`
    : withCode;
}

/** Payload события `storage.state` / аддитивных полей `/health` из снимка. */
export function toStorageStateEventData(
  snapshot: StorageRuntimeStateSnapshot,
): StorageStateEventData {
  return {
    state: snapshot.state,
    ...(snapshot.reason ? { reason: snapshot.reason } : {}),
    ...(snapshot.since ? { since: snapshot.since } : {}),
    ...(snapshot.lastOkAt ? { lastOkAt: snapshot.lastOkAt } : {}),
    ...(snapshot.recovery ? { recovery: true } : {}),
  };
}
