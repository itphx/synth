/**
 * Один browser-вызов к исполнителю (`POST /mcp/call`, PROP-135).
 *
 * Вынесено из `client.ts` (бюджет размера): здесь весь цикл одного адреса —
 * таймаут, разбор ответа/вложений и классификация ошибок транспорта.
 *
 * Контракт ошибок:
 * - connect-класс (ошибка соединения) → `ConnectionFailure` (failover);
 * - HTTP 502/503/504 (пул/прокси ещё не готов) → `EUNREACHABLE`;
 * - обрыв/неизвестная причина/таймаут/не-JSON ответ →
 *   `BrowserTransportFailure` (код неоднозначного класса из цепочки
 *   `cause`/`errors`, таймаут — `ETIMEDOUT`, фолбэк — `ETRANSPORT`):
 *   запрос мог выполниться — клиент оборачивает это в `ExecutionError`, а
 *   ленивый порт повторяет только идемпотентные вызовы (`idempotent: true`);
 * - 404/500/`isError` инструмента → результат `{isError:true}` (повтор не поможет).
 */

import { MAX_EXECUTION_BROWSER_TIMEOUT_MS } from '@itphx/synth-shared';
import type { BrowserCallRequest, BrowserCallResult } from '@itphx/synth-core';
import {
  ambiguousTransportCode,
  ConnectionFailure,
  describeTransportCause,
  EXEC_TIMEOUT_ERROR_CODE,
  EXEC_TRANSPORT_ERROR_CODE,
  isConnectCause,
  isPoolUnavailableStatus,
  poolUnavailableError,
  type ExecutorFetch,
} from './transport-failure.js';

/**
 * Транспортный сбой неоднозначного класса (обрыв/таймаут/некорректный ответ):
 * запрос мог выполниться. `client.browserCall` превращает его в
 * `ExecutionError` с тем же кодом — повтор решает вызывающий (ленивый порт
 * повторяет только идемпотентные вызовы).
 */
export class BrowserTransportFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'BrowserTransportFailure';
  }
}

/** Запас к таймауту команды: HTTP-запрос живёт дольше самой команды. */
export const REMOTE_TIMEOUT_GRACE_MS = 5_000;

/**
 * Лимит таймаута одного browser-вызова, мс.
 *
 * Явный `req.timeoutMs` (параметр `timeout` у тулов) — с запасом
 * `REMOTE_TIMEOUT_GRACE_MS` (иначе клиент обрывал бы вызов раньше, чем
 * исполнитель ответит) и с потолком `MAX_EXECUTION_BROWSER_TIMEOUT_MS`.
 *
 * Не задан — таймаут инстанса (`execution.remote.browserTimeoutMs`, дефолт
 * `BROWSER_MCP_CALL_TIMEOUT_MS`): это **общий** лимит вызова, а не лимит
 * конкретной команды, поэтому запас к нему не добавляется.
 */
export function browserCallTimeoutMs(
  requested: number | undefined,
  defaultTimeoutMs: number,
): number {
  if (requested === undefined) return defaultTimeoutMs;
  return Math.min(Math.max(1, requested), MAX_EXECUTION_BROWSER_TIMEOUT_MS) + REMOTE_TIMEOUT_GRACE_MS;
}

/** Ответ исполнителя на `POST /mcp/call` (поля аддитивные). */
interface BrowserCallResponse {
  content?: unknown;
  isError?: unknown;
  attachments?: unknown;
}

/** Параметры одного вызова `/mcp/call` на конкретном адресе (без failover). */
export interface BrowserCallAtOptions {
  /** Адрес исполнителя. */
  url: string;
  /** Bearer-токен пула (в сообщения не попадает). */
  token: string;
  /** Имя браузерного MCP-сервера в поде. */
  serverName: string;
  /** Таймаут инстанса (`execution.remote.browserTimeoutMs`). */
  defaultTimeoutMs: number;
  /** Транспорт. */
  fetchImpl: ExecutorFetch;
  /** Запрос тула. */
  req: BrowserCallRequest;
}

/** Один вызов `/mcp/call` на конкретном адресе (без failover). */
export async function browserCallAt(opts: BrowserCallAtOptions): Promise<BrowserCallResult> {
  const { req, fetchImpl } = opts;
  const controller = new AbortController();
  const timeoutMs = browserCallTimeoutMs(req.timeoutMs, opts.defaultTimeoutMs);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(`${opts.url}/mcp/call`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${opts.token}`,
      },
      body: JSON.stringify({
        server: opts.serverName,
        tool: req.tool,
        arguments: req.arguments,
      }),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (err) {
    if (controller.signal.aborted) {
      // Таймаут вызова — судьба неизвестна: ошибка транспортного класса.
      throw new BrowserTransportFailure(
        EXEC_TIMEOUT_ERROR_CODE,
        `browser tool "${req.tool}" timed out after ${timeoutMs} ms`,
      );
    }
    if (isConnectCause(err)) {
      // Ошибка соединения — повод для failover (см. `browserCall`).
      throw new ConnectionFailure(err);
    }
    // Обрыв/неизвестная причина: запрос мог уйти. Код и текст — из **цепочки**
    // `cause`/`errors` (у undici верхняя ошибка — `TypeError: fetch failed` без
    // кода, а `ECONNRESET`/`UND_ERR_SOCKET` лежит в `err.cause`); нет кода —
    // `ETRANSPORT`.
    throw new BrowserTransportFailure(
      ambiguousTransportCode(err),
      `browser tool "${req.tool}" failed: ${describeTransportCause(err)}`,
      err,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    if (isPoolUnavailableStatus(response.status)) {
      // 502/503/504 — пул/прокси ещё не готов: connect-класс, повторяем.
      throw await poolUnavailableError(
        `browser execution is unavailable: browser tool "${req.tool}" failed: ` +
          `executor responded ${response.status}${browserServerMessage(text)}`,
      );
    }
    // 404 (нет сервера/инструмента), 500 (ошибка MCP) — результат вызова,
    // а не сбой транспорта: повтор не поможет.
    return {
      content:
        `browser tool "${req.tool}" failed: executor responded ${response.status}` +
        browserServerMessage(text),
      isError: true,
    };
  }

  let parsed: BrowserCallResponse | null;
  try {
    parsed = (text.length > 0 ? JSON.parse(text) : null) as BrowserCallResponse | null;
  } catch {
    // Ответ 200, но не JSON: вызов мог выполниться — ошибка транспортного класса.
    throw new BrowserTransportFailure(
      EXEC_TRANSPORT_ERROR_CODE,
      `browser tool "${req.tool}" failed: executor returned a non-JSON response`,
    );
  }

  const isError = parsed?.isError === true;
  const raw = typeof parsed?.content === 'string' ? parsed.content : '';
  // При `isError` вложения не считаются доставленными (как у MCP-результата).
  const attachments = isError ? undefined : parseBrowserAttachments(parsed?.attachments);
  const content =
    raw ||
    (isError
      ? 'Browser tool returned an error'
      : attachments
        ? `Browser tool returned ${attachments.length} attachment(s) without text`
        : 'Browser tool completed (empty result)');
  return { content, isError, ...(attachments ? { attachments } : {}) };
}

/**
 * Разбор `attachments` ответа browser-вызова.
 *
 * Валидация структурная: `mime`/`base64` — непустые строки. Байты заново не
 * декодируются (кап объёма уже применил исполнитель), некорректные записи
 * пропускаются — результат вызова важнее.
 */
function parseBrowserAttachments(
  raw: unknown,
): { dataBase64: string; mime: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const attachments: { dataBase64: string; mime: string }[] = [];
  for (const item of raw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') continue;
    const mime = typeof item.mime === 'string' && item.mime.length > 0 ? item.mime : undefined;
    const base64 =
      typeof item.base64 === 'string' && item.base64.length > 0 ? item.base64 : undefined;
    if (!mime || !base64) continue;
    attachments.push({ mime, dataBase64: base64 });
  }
  return attachments.length > 0 ? attachments : undefined;
}

/** Текст ошибки исполнителя (`{error:{message}}`) — без разбора всего тела. */
function browserServerMessage(text: string): string {
  if (!text) return '';
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    const message = parsed?.error?.message;
    if (typeof message === 'string' && message.length > 0) return `: ${message}`;
  } catch {
    // не JSON — детали не добавляем
  }
  return '';
}
