/**
 * Единый шов готовности пула исполнителя (PROP-135).
 *
 * Пул готов принимать рабочие вызовы не тогда, когда под уже выдан
 * provisioner'ом, а когда нужный класс сервисов в нём поднят:
 *
 * - **browser** — браузерный MCP-сервер в поде (`GET /mcp/servers`) в
 *   статусе `up` хотя бы на одном отвечающем адресе;
 * - **exec/sandbox** — хотя бы один адрес отвечает на `GET /capabilities`.
 *
 * Ошибки наружу не бросаются: результат — `{ready:false, detail}` (без
 * токена), а решение «ждать/повторить» принимает вызывающий (ленивый порт).
 */

import type { ExecutionPoolReadiness } from '@itphx/synth-core';
import { describeCause, resolveFetch, type ExecutorFetch } from './transport-failure.js';

/** Таймаут запроса готовности, мс (лёгкий GET). */
const READINESS_TIMEOUT_MS = 5_000;

/** Параметры проверки готовности браузерного пула. */
export interface BrowserPoolReadinessOptions {
  /** Адреса пула. */
  urls: string[];
  /** Bearer-токен пула (в диагностику не попадает). */
  token: string;
  /** Имя браузерного MCP-сервера в поде. */
  serverName: string;
  /** Транспорт (по умолчанию — `egressFetch` из core; для тестов). */
  fetchImpl?: ExecutorFetch;
  /**
   * Fallback на проверку доступности: исполнитель отвечает, но сервера в
   * списке нет (404/пусто/старый исполнитель без `/mcp/servers`) — это может
   * быть конфигурационная ошибка, и ждать готовности вечно нельзя.
   */
  fallback: () => Promise<ExecutionPoolReadiness>;
}

/** Результат опроса `/mcp/servers` одного адреса. */
type ServerProbe =
  | { kind: 'up' }
  | { kind: 'status'; detail: string }
  | { kind: 'no_server' }
  | { kind: 'unreachable'; detail: string };

/** Разбор списка серверов одного адреса: `up` / статус сервера / нет сервера. */
function classifyServers(body: unknown, serverName: string): ServerProbe {
  if (!Array.isArray(body)) return { kind: 'no_server' };
  const entry = (body as Array<Record<string, unknown>>).find(
    (item) => item && typeof item === 'object' && item.name === serverName,
  );
  if (!entry) return { kind: 'no_server' };
  if (entry.status === 'up') return { kind: 'up' };
  const status = typeof entry.status === 'string' ? entry.status : 'неизвестно';
  const error = typeof entry.error === 'string' && entry.error.length > 0 ? `, ${entry.error}` : '';
  return {
    kind: 'status',
    detail: `MCP-сервер "${serverName}" не готов (статус: ${status}${error})`,
  };
}

/** Опросить `GET /mcp/servers` на одном адресе. */
async function probeServers(
  fetchImpl: ExecutorFetch,
  url: string,
  token: string,
  serverName: string,
): Promise<ServerProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), READINESS_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetchImpl(`${url}/mcp/servers`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    // Старый исполнитель без `/mcp/servers` — списка нет, решает fallback.
    if (response.status === 404) return { kind: 'no_server' };
    if (!response.ok) {
      return { kind: 'unreachable', detail: `executor responded ${response.status}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { kind: 'no_server' };
    }
    return classifyServers(body, serverName);
  } catch (err) {
    return { kind: 'unreachable', detail: describeCause(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Готовность браузерного пула: браузерный MCP-сервер `up` хотя бы на одном
 * адресе. Отвечает, но сервера нет → fallback; никто не ответил — `false`.
 */
export async function browserPoolReadiness(
  opts: BrowserPoolReadinessOptions,
): Promise<ExecutionPoolReadiness> {
  if (opts.urls.length === 0) {
    return { ready: false, detail: 'не задано ни одного адреса исполнителя' };
  }
  const fetchImpl = await resolveFetch(opts.fetchImpl);
  const results = await Promise.all(
    opts.urls.map((url) => probeServers(fetchImpl, url, opts.token, opts.serverName)),
  );
  if (results.some((result) => result.kind === 'up')) return { ready: true };
  const status = results.find((result) => result.kind === 'status');
  if (status) return { ready: false, detail: status.detail };
  if (results.some((result) => result.kind === 'no_server')) {
    try {
      return await opts.fallback();
    } catch (err) {
      return { ready: false, detail: describeCause(err) };
    }
  }
  const details = results
    .filter((result): result is { kind: 'unreachable'; detail: string } => result.kind === 'unreachable')
    .map((result) => result.detail);
  return {
    ready: false,
    detail:
      `MCP-сервер "${opts.serverName}" недоступен: ` +
      (details.length > 0 ? details.join('; ') : 'ни один адрес не ответил'),
  };
}
