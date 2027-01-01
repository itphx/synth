/**
 * Единая классификация транспортных сбоев исполнителя (PROP-135).
 *
 * Сбои делятся на два класса по последствиям для операции:
 *
 * - **connect-класс** («до исполнителя не достучались»: `ECONNREFUSED`,
 *   `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`, `ENETUNREACH`, …) — запрос
 *   гарантированно не выполнен, поэтому его можно повторить и прогревать пул
 *   (ленивый порт повторяет такие ошибки по коду `EUNREACHABLE`);
 * - **неоднозначные** (таймаут/обрыв: `ECONNRESET`, `EPIPE`, `ETIMEDOUT`,
 *   `socket hang up`) — запрос мог уйти и выполниться: повтор задублировал бы
 *   действие, поэтому такие ошибки не считаются connect-классом.
 *
 * HTTP-статусы `502/503/504` — пул ещё не поднят (прокси/пода нет): тот же
 * connect-класс, ошибка собирается через `poolUnavailableError` (код
 * `EUNREACHABLE`, причина `spawn_failed`).
 *
 * Неоднозначный сбой — `ExecutionError` с кодом из **цепочки причины**
 * (`cause`/`errors`: например, у undici верхняя ошибка — `TypeError: fetch
 * failed` без кода, а `ECONNRESET`/`UND_ERR_SOCKET` лежит в `err.cause`),
 * код неоднозначного класса из первого найденного в цепочке (`ECONNRESET`,
 * `UND_ERR_SOCKET`, …), фолбэк — `ETRANSPORT` (неизвестная причина/некорректный
 * ответ исполнителя): ленивый порт повторяет его **только** для идемпотентных
 * операций (тот же код в `WARMUP_AMBIGUOUS_CODES` в
 * `packages/core/src/execution/pooled-port.ts`).
 */

import type { ExecutionError } from '@itphx/synth-core';

/** Тип функции-транспорта (совместим с `egressFetch` и обычным `fetch`). */
export type ExecutorFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Коды отказа соединения: до исполнителя не достучались (запрос не выполнен). */
const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Коды обрыва после отправки: запрос мог уйти, судьба неизвестна. */
const AMBIGUOUS_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * Признаки connect-сбоя в тексте ошибки (если код не выставлен).
 *
 * Обёртка undici `TypeError: fetch failed` сюда **не** входит: она без
 * подробностей, класс определяет её причина из цепочки `cause` (у обрыва —
 * `ECONNRESET`/`UND_ERR_SOCKET`, у отказа — `ECONNREFUSED`).
 */
const CONNECT_MESSAGE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|connection refused|getaddrinfo/i;

/** Признаки обрыва/таймаута в тексте ошибки (запрос мог выполниться). */
const AMBIGUOUS_MESSAGE = /ECONNRESET|ECONNABORTED|socket hang up|EPIPE|ETIMEDOUT|aborted/i;

/** HTTP-статусы «пул ещё не поднят / недоступен» (прокси, под без ответа). */
export function isPoolUnavailableStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/** Ошибка соединения — повод переключиться на следующий адрес. */
export class ConnectionFailure extends Error {
  constructor(readonly cause: unknown) {
    super('executor connection failed');
    this.name = 'ConnectionFailure';
  }
}

/**
 * Классификация причины сетевой ошибки: `true` — connect-класс (запрос не
 * выполнен), `false` — обрыв/таймаут (судьба неизвестна) или неизвестная
 * причина. Обходит цепочку `cause` и `AggregateError.errors`.
 */
export function isConnectCause(err: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  let ambiguous = false;
  let saysConnect = false;
  while (queue.length > 0) {
    const item = queue.shift();
    if (typeof item === 'string') {
      if (AMBIGUOUS_MESSAGE.test(item)) ambiguous = true;
      if (CONNECT_MESSAGE.test(item)) saysConnect = true;
      continue;
    }
    if (typeof item !== 'object' || item === null) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    const e = item as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    const code = typeof e.code === 'string' ? e.code : '';
    if (CONNECT_CODES.has(code)) return true;
    if (AMBIGUOUS_CODES.has(code)) ambiguous = true;
    const message = typeof e.message === 'string' ? e.message : '';
    if (AMBIGUOUS_MESSAGE.test(message)) ambiguous = true;
    if (CONNECT_MESSAGE.test(message)) saysConnect = true;
    if (e.cause !== undefined) queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors);
  }
  return saysConnect && !ambiguous;
}

/** Ленивая загрузка рантайм-части core (точечный runtime-импорт). */
let coreModule: typeof import('@itphx/synth-core') | undefined;

export async function loadCore(): Promise<typeof import('@itphx/synth-core')> {
  coreModule ??= await import('@itphx/synth-core');
  return coreModule;
}

/** Транспорт по умолчанию — `egressFetch` из core (ADR-099). */
export async function resolveFetch(override?: ExecutorFetch): Promise<ExecutorFetch> {
  if (override) return override;
  const core = await loadCore();
  return core.egressFetch as unknown as ExecutorFetch;
}

/** Собрать `ExecutionError` из core (класс нужен рантаймом). */
export async function buildExecutionError(init: {
  reason:
    | 'timeout'
    | 'aborted'
    | 'spawn_failed'
    | 'nonzero_exit'
    | 'max_output'
    | 'dependency_missing'
    | 'policy_denied';
  message: string;
  code?: string | number | null;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
  signal?: string | null;
  truncated?: boolean;
  durationMs?: number;
}): Promise<ExecutionError> {
  const core = await loadCore();
  return new core.ExecutionError(init);
}

/**
 * Ошибка «пул недоступен» (`EUNREACHABLE`/`spawn_failed`) — connect-класс,
 * который ленивый порт повторяет прогревом и лечит пересозданием пула.
 */
export async function poolUnavailableError(
  message: string,
  cause?: unknown,
): Promise<ExecutionError> {
  const error = await buildExecutionError({
    message,
    code: 'EUNREACHABLE',
    reason: 'spawn_failed',
  });
  if (cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = cause;
  }
  return error;
}

/**
 * Код ошибки неоднозначного транспортного класса без явной причины:
 * обрыв/неизвестная причина или некорректный ответ исполнителя.
 */
export const EXEC_TRANSPORT_ERROR_CODE = 'ETRANSPORT';

/** Код ошибки таймаута вызова (клиентский `AbortController`). */
export const EXEC_TIMEOUT_ERROR_CODE = 'ETIMEDOUT';

/**
 * Ошибка неоднозначного транспортного класса (`ECONNRESET`/`ETIMEDOUT`/…):
 * запрос мог уйти и выполниться — повтор безопасен только для идемпотентных
 * операций. Бросается клиентом (текст — тот, что увидел бы тул).
 */
export async function transportAmbiguousError(
  code: string,
  message: string,
  cause?: unknown,
): Promise<ExecutionError> {
  const error = await buildExecutionError({
    reason: code === EXEC_TIMEOUT_ERROR_CODE ? 'timeout' : 'spawn_failed',
    code,
    message,
  });
  if (cause !== undefined) {
    (error as Error & { cause?: unknown }).cause = cause;
  }
  return error;
}

/** Текст причины недоступности (без токена и внутренних деталей). */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code ? `${code} (${cause.message})` : cause.message;
  }
  if (typeof cause === 'string') return cause;
  return 'причина неизвестна';
}

/** Узел цепочки причины (код/сообщение). */
interface CauseNode {
  code?: string;
  message?: string;
}

/**
 * Обойти цепочку `cause`/`AggregateError.errors` по образцу `isConnectCause`.
 *
 * Порядок — от верхней ошибки к причинам (BFS). Строковая причина — тоже узел
 * с сообщением: `throw 'ECONNRESET'` — норма для части библиотек.
 */
function collectCauseChain(err: unknown): CauseNode[] {
  const nodes: CauseNode[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const item = queue.shift();
    if (typeof item === 'string') {
      if (item.length > 0) nodes.push({ message: item });
      continue;
    }
    if (typeof item !== 'object' || item === null) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    const e = item as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    const code = typeof e.code === 'string' && e.code.length > 0 ? e.code : undefined;
    const message = typeof e.message === 'string' && e.message.length > 0 ? e.message : undefined;
    nodes.push({
      ...(code !== undefined ? { code } : {}),
      ...(message !== undefined ? { message } : {}),
    });
    if (e.cause !== undefined) queue.push(e.cause);
    if (Array.isArray(e.errors)) queue.push(...e.errors);
  }
  return nodes;
}

/**
 * Код неоднозначного класса из **цепочки** `cause`/`errors`: первый найденный в
 * цепочке код из `AMBIGUOUS_CODES` (например `ECONNRESET`, `UND_ERR_SOCKET`) —
 * верхняя обёртка undici (`TypeError: fetch failed`) своего кода не несёт.
 * Нет такого кода — `ETRANSPORT` (ленивый порт повторяет его только для
 * идемпотентных вызовов).
 */
export function ambiguousTransportCode(err: unknown): string {
  for (const node of collectCauseChain(err)) {
    if (node.code !== undefined && AMBIGUOUS_CODES.has(node.code)) return node.code;
  }
  return EXEC_TRANSPORT_ERROR_CODE;
}

/**
 * Текст причины неоднозначного сбоя — по **цепочке** `cause`/`errors`: берётся
 * самая глубокая причина с кодом (`код (сообщение)`), иначе самое глубокое
 * сообщение (обёртка `fetch failed` без причины информации не несёт).
 */
export function describeTransportCause(err: unknown): string {
  const nodes = collectCauseChain(err);
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i]!;
    if (node.code === undefined) continue;
    return node.message !== undefined ? `${node.code} (${node.message})` : node.code;
  }
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const message = nodes[i]!.message;
    if (message !== undefined) return message;
  }
  return 'причина неизвестна';
}
