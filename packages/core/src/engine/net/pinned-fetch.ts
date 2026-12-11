/**
 * PROP-100 (вариант B): **пиннинг проверенного адреса** исходящих соединений.
 *
 * Проблема (TOCTOU / DNS-rebinding): policy-проверка и установка соединения —
 * это два независимых DNS-резолва. Если между ними DNS отдаёт другой ответ
 * (TTL≈0, flip-flop, авторитативный сервер атакующего), соединение уходит на
 * адрес, который политика не проверяла. Перепроверка редиректов окно не
 * закрывает: оно есть на каждом хопе, включая последний.
 *
 * Решение: резолв переносится **внутрь коннекта** — `undici.Agent({ connect })`
 * с кастомным `lookup`, который резолвит все A/AAAA, нормализует
 * (`normalizeIp`), сверяет **каждый** адрес с политикой и возвращает только
 * допущенные адреса; иначе — ошибка резолва (HTTP-запрос не уходит вовсе).
 * Проверка и коннект сливаются в одну операцию: адрес соединения — это ровно
 * тот адрес, который прошёл проверку в этом же вызове, окна нет по построению.
 *
 * Инварианты модуля:
 * - **единая точка** (PROP-100 п.3): другие модули не строят своих диспетчеров
 *   с резолвом — они берут транспорт отсюда (`createPinnedDispatcher` /
 *   `createPinnedFetch`) либо идут через `fetchWithEgressGuard`;
 * - политика и список CIDR — те же, что у guard'а (`EgressPolicy`,
 *   `DEFAULT_MCP_PRIVATE_CIDRS` через `egress-policy.ts`); локальных копий нет;
 * - **прокси-режим не пиннится**: при egress через прокси адрес резолвит прокси
 *   (ADR-099 п. 15/18), поэтому пиннинг применяется только к `direct` и хостам
 *   из `proxy.noProxy` (решение принимает вызывающий: `shouldProxyUrl`);
 * - **IP-литералы не пиннятся**: для литерала DNS-резолва нет вовсе (адрес
 *   известен и уже проверен guard'ом), а `connect.lookup` для него не
 *   вызывается;
 * - **fail-closed**: пустой резолв, невалидный адрес и любой адрес вне политики
 *   → ошибка резолва (`EgressPinnedDeniedError`, `code: 'EAGAIN'`), а не «серая»
 *   попытка соединения. Multi-A-ответ с запрещённым адресом отклоняется целиком
 *   (паритет с `evaluateMcpNetworkAccess`: в режиме `deny` достаточно одного
 *   запрещённого адреса);
 * - TLS к цели — по **hostname** (`servername`), а не по IP: `lookup` меняет
 *   только адрес соединения, имя в `Host`/SNI остаётся исходным, поэтому
 *   сертификат валидируется по имени (и per-host mTLS-профили `security.tls`
 *   продолжают применяться — коннектор выбирается по `servername`);
 * - кэш диспетчеров — по ключу `host + хеш политики` с коротким TTL (иначе
 *   `Agent` создавался бы на каждый хоп); закрытие — `dispatcher.close()` при
 *   eviction, сброс — `_resetPinnedDispatchersForTests`.
 */

import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import type { Dispatcher, buildConnector } from 'undici';
import { matchTlsHostPattern } from '@itphx/synth-shared';
import type { EgressPolicy } from '@itphx/synth-shared';
import {
  defaultHostResolver,
  hostFromUrl,
  isAddressRule,
  isIpInCidr,
  normalizeIp,
} from '../mcp/network-policy.js';
import type { HostResolver } from '../mcp/network-policy.js';
import { shouldProxyUrl } from '../../security/proxy-state.js';
import { egressFetch, getActiveTlsTrust } from '../../security/tls.js';
import type { FetchLike } from '../../security/tls.js';

/** TTL кэша диспетчеров по умолчанию: короткий — чтобы смена DNS/политики не залипала. */
export const PINNED_DISPATCHER_TTL_MS = 60_000;

/** Предел числа кэшированных диспетчеров (защита от роста карты на многих хостах). */
const PINNED_DISPATCHER_CACHE_MAX = 256;

/** Вердикт по одному адресу: допущен либо запрещён правилом политики. */
export interface PinnedAddressVerdict {
  allowed: boolean;
  /** Сработавшее правило (`CIDR`/IP/exception) — для журнала и текста ошибки. */
  matchedRule?: string;
}

/**
 * Политика в объёме, нужном пиннингу: `egress.tools`/`egress.webhooks` (`EgressPolicy`)
 * и `mcp.networkPolicy` (`McpNetworkPolicy`) — один формат, поэтому тип
 * структурный (нового источника политики не заводится).
 */
export type PinnedPolicy = Pick<EgressPolicy, 'mode' | 'list'> & { exceptions?: string[] };

/**
 * Сверка **одного** адреса с политикой (тот же смысл, что `isBlockedIp` guard'а,
 * но с вердиктом и правилом):
 *
 * - адресное исключение (`exceptions`, CIDR/IP) — допускает;
 * - `deny`: адрес в `list` → запрещён, иначе допущен;
 * - `allow`: адрес вне `list` → запрещён (список пуст — запрещено всё);
 * - не IP-литерал → запрещён (`invalid-address`): резолв вернул мусор.
 *
 * Hostname-правила списка здесь не участвуют: они относятся к имени, а не к
 * адресу соединения (имя проверяет `checkEgressUrl` до коннекта).
 */
export function evaluatePinnedAddress(address: string, policy: PinnedPolicy): PinnedAddressVerdict {
  const normalized = normalizeIp(address);
  if (normalized === null) return { allowed: false, matchedRule: 'invalid-address' };
  const exception = (policy.exceptions ?? []).find(
    (rule) => isAddressRule(rule) && isIpInCidr(normalized, rule),
  );
  if (exception) return { allowed: true, matchedRule: exception };
  const rule = policy.list.find((entry) => isIpInCidr(normalized, entry));
  if (policy.mode === 'deny') {
    return rule ? { allowed: false, matchedRule: rule } : { allowed: true };
  }
  return rule ? { allowed: true, matchedRule: rule } : { allowed: false };
}

/**
 * Отказ пиннинга: резолв при коннекте не дал ни одного допустимого адреса.
 *
 * `code: 'EAGAIN'` — транспортная семантика ошибки резолва: undici/`node:net`
 * прекращают попытку соединения и **не отправляют HTTP-запрос** (в отличие от
 * таймаута). Маркер `pinnedDenied` позволяет найти причину в цепочке `cause`
 * (транспорт оборачивает ошибку коннекта в свою).
 */
export class EgressPinnedDeniedError extends Error {
  readonly code = 'EAGAIN';
  /** Маркер причины для `findPinnedDenial` (не зависит от `instanceof`). */
  readonly pinnedDenied = true;
  /** Запрошенный hostname. */
  readonly host: string;
  /** Адрес, который политика не пропустила (если был). */
  readonly address?: string;
  /** Сработавшее правило политики. */
  readonly matchedRule?: string;

  constructor(
    message: string,
    details: { host: string; address?: string; matchedRule?: string },
  ) {
    super(message);
    this.name = 'EgressPinnedDeniedError';
    this.host = details.host;
    if (details.address !== undefined) this.address = details.address;
    if (details.matchedRule !== undefined) this.matchedRule = details.matchedRule;
  }
}

/** Отказ пиннинга в цепочке `cause` (транспорт оборачивает ошибку коннекта). */
export function findPinnedDenial(error: unknown): EgressPinnedDeniedError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    if (current instanceof EgressPinnedDeniedError) return current;
    if ((current as { pinnedDenied?: unknown }).pinnedDenied === true) {
      return current as EgressPinnedDeniedError;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Адрес с семейством — формат `dns.lookup(..., {all: true})`, которого ждёт `node:net`. */
export interface PinnedAddress {
  address: string;
  family: number;
}

/** Callback `lookup`: массив (`all: true`, так вызывает `node:net`) либо один адрес. */
export type PinnedLookupCallback = (
  error: Error | null,
  addressesOrAddress?: PinnedAddress[] | string,
  family?: number,
) => void;

/** Резолвер коннекта: `lookup` из `undici.Agent({ connect })` / `node:net`. */
export type PinnedLookup = (
  hostname: string,
  options: { all?: boolean } | undefined,
  callback: PinnedLookupCallback,
) => void;

export interface PinnedLookupOptions {
  /** Resolved-политика (обязательна: без неё резолв не выполняется — fail-closed). */
  policy: PinnedPolicy;
  /** Инъекция DNS-резолвера (тесты); по умолчанию — системный `dns.lookup({all:true})`. */
  resolveHost?: HostResolver;
  /** Наблюдаемость: отказ пиннинга (хост, адрес, правило). */
  onDenied?: (error: EgressPinnedDeniedError) => void;
}

/** Хост без квадратных скобок (IPv6-литерал в `URL.hostname` приходит в них). */
function bareHost(hostname: string): string {
  return hostname.trim().replace(/^\[/, '').replace(/\]$/, '');
}

/**
 * `lookup` с пиннингом: резолв → нормализация → сверка **каждого** адреса с
 * политикой → возвращаются только допущенные адреса (или ошибка резолва).
 *
 * Резолв здесь **единственный** на попытку соединения: guard для direct-хостов
 * не резолвит DNS отдельно (`deferAddressCheck`), поэтому второй резолв вне
 * policy-хука не выполняется, а адрес соединения — ровно проверенный.
 *
 * Multi-A с запрещённым адресом отклоняется целиком (fail-closed): фильтрация
 * «оставить разрешённые» ослабила бы `deny`-режим, где по документации
 * достаточно одного запрещённого адреса среди resolved. Семантика адресных
 * правил — та же, что у `evaluateMcpNetworkAccess` (в т.ч. «allow без адресных
 * правил ничего не разрешает», «deny без адресных правил ничего не запрещает»).
 */
export function createPinnedLookup(options: PinnedLookupOptions): PinnedLookup {
  const resolveHost = options.resolveHost ?? defaultHostResolver;
  const policy = options.policy;

  return (hostname, lookupOptions, callback) => {
    const host = bareHost(hostname);
    const deny = (
      reason: string,
      details: { address?: string; matchedRule?: string } = {},
    ): EgressPinnedDeniedError => {
      const where = details.address !== undefined ? ` (${details.address})` : '';
      const rule = details.matchedRule !== undefined ? ` (${details.matchedRule})` : '';
      const error = new EgressPinnedDeniedError(
        `Адрес "${host}"${where} запрещён сетевой политикой${rule} при подключении: ${reason}`,
        { host, ...details },
      );
      options.onDenied?.(error);
      return error;
    };

    void (async (): Promise<void> => {
      let resolved: string[];
      try {
        resolved = await resolveHost(host);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw deny(`резолв не удался: ${reason}`);
      }
      if (resolved.length === 0) throw deny('резолв не вернул ни одного адреса');
      const verified: PinnedAddress[] = [];
      for (const address of resolved) {
        const verdict = evaluatePinnedAddress(address, policy);
        if (!verdict.allowed) {
          throw deny('резолв при коннекте вернул запрещённый адрес', {
            address,
            ...(verdict.matchedRule !== undefined ? { matchedRule: verdict.matchedRule } : {}),
          });
        }
        const normalized = normalizeIp(address) ?? address;
        verified.push({ address: normalized, family: isIP(normalized) === 6 ? 6 : 4 });
      }
      if (lookupOptions?.all === true) callback(null, verified);
      else callback(null, verified[0]!.address, verified[0]!.family);
    })().catch((err: unknown) => {
      callback(err instanceof Error ? err : new Error(String(err)));
    });
  };
}

/** Пер-host клиентский TLS-профиль (`security.tls.mappings`, mTLS). */
export interface PinnedTlsProfile {
  id: string;
  /** Host-паттерны (`host`, `*.suffix`); пусто — только default. */
  hosts: string[];
  ca?: string;
  cert?: string;
  key?: string;
  rejectUnauthorized?: boolean;
}

/** TLS-доверие к цели (по умолчанию — активное доверие процесса, `security.tls`). */
export interface PinnedTls {
  ca?: string;
  cert?: string;
  key?: string;
  rejectUnauthorized?: boolean;
  /** Per-host профили: первый совпавший по имени используется для коннекта. */
  profiles?: PinnedTlsProfile[];
}

export interface PinnedDispatcherOptions {
  /** Resolved-политика egress (обязательна). */
  policy: PinnedPolicy;
  /** Инъекция DNS-резолвера (тесты). */
  resolveHost?: HostResolver;
  /** Хост назначения — часть ключа кэша (`host + хеш политики`). */
  host?: string;
  /**
   * URL прокси, если запрос пойдёт через прокси: адрес резолвит прокси
   * (ADR-099 п. 15/18), пиннинг не применяется — возвращается обычный агент.
   */
  proxyUrl?: string;
  /** TLS-доверие к цели; не задано — активное доверие процесса. */
  tls?: PinnedTls;
  /** TTL кэша диспетчера, мс (по умолчанию `PINNED_DISPATCHER_TTL_MS`). */
  ttlMs?: number;
  /** Источник времени (тесты). */
  now?: () => number;
  /** Наблюдаемость: отказ пиннинга. */
  onDenied?: (error: EgressPinnedDeniedError) => void;
}

interface CachedDispatcher {
  dispatcher: Dispatcher;
  expiresAt: number;
}

const _cache = new Map<string, CachedDispatcher>();

/** Отпечаток политики для ключа кэша (порядок записей не важен). */
export function pinnedPolicyFingerprint(policy: PinnedPolicy): string {
  const list = [...policy.list].sort().join(',');
  const exceptions = [...(policy.exceptions ?? [])].sort().join(',');
  return createHash('sha256').update(`${policy.mode}|${list}|${exceptions}`).digest('hex').slice(0, 16);
}

/**
 * Сброс кэша диспетчеров (изоляция тестов; в рантайме не нужен — eviction по TTL).
 * Закрывает соединения, чтобы не держать сокеты после теста.
 */
export function _resetPinnedDispatchersForTests(): void {
  for (const entry of _cache.values()) void entry.dispatcher.close();
  _cache.clear();
}

/** Ленивая загрузка `undici` (пакет — тот же, что у `egressFetch`; ADR-099 §3). */
let _undici: Promise<typeof import('undici')> | null = null;

async function loadUndici(): Promise<typeof import('undici')> {
  if (!_undici) {
    _undici = import('undici').catch((err: unknown) => {
      _undici = null;
      throw err;
    });
  }
  return _undici;
}

/** Активное доверие процесса → TLS-опции пиннинг-диспетчера. */
function tlsFromActiveTrust(): PinnedTls {
  const trust = getActiveTlsTrust();
  const tls: PinnedTls = { rejectUnauthorized: trust.rejectUnauthorized };
  if (trust.ca !== undefined) tls.ca = trust.ca;
  if (trust.cert !== undefined) tls.cert = trust.cert;
  if (trust.key !== undefined) tls.key = trust.key;
  const profiles = trust.profiles ?? [];
  if (profiles.length > 0) {
    tls.profiles = profiles.map((profile) => ({
      id: profile.id,
      hosts: [...profile.hosts],
      ...(profile.ca !== undefined ? { ca: profile.ca } : {}),
      ...(profile.cert !== undefined ? { cert: profile.cert } : {}),
      ...(profile.key !== undefined ? { key: profile.key } : {}),
      rejectUnauthorized: profile.rejectUnauthorized,
    }));
  }
  return tls;
}

/** TLS-опции профиля (default — сам `tls`). */
function profileTls(tls: PinnedTls, profile: PinnedTlsProfile | undefined): PinnedTls {
  if (profile === undefined) return tls;
  return {
    ...(profile.ca !== undefined ? { ca: profile.ca } : {}),
    ...(profile.cert !== undefined ? { cert: profile.cert } : {}),
    ...(profile.key !== undefined ? { key: profile.key } : {}),
    rejectUnauthorized: profile.rejectUnauthorized ?? tls.rejectUnauthorized,
  };
}

/**
 * `connect` для `undici.Agent`: TLS-опции (per-host профиль по `servername`) +
 * `lookup` с пиннингом. Без профилей и без пиннинга — обычный объект опций.
 */
function pinnedConnect(
  undici: typeof import('undici'),
  tls: PinnedTls,
  lookup: PinnedLookup | undefined,
): buildConnector.BuildOptions | buildConnector.connector {
  const profiles = tls.profiles ?? [];
  if (lookup === undefined && profiles.length === 0) {
    return {
      ca: tls.ca,
      cert: tls.cert,
      key: tls.key,
      rejectUnauthorized: tls.rejectUnauthorized ?? true,
    };
  }
  const connectors = new Map<string, buildConnector.connector>();
  const connectorFor = (id: string, tlsOptions: PinnedTls): buildConnector.connector => {
    const cached = connectors.get(id);
    if (cached) return cached;
    const connector = undici.buildConnector({
      ca: tlsOptions.ca,
      cert: tlsOptions.cert,
      key: tlsOptions.key,
      rejectUnauthorized: tlsOptions.rejectUnauthorized ?? true,
      ...(lookup !== undefined ? { lookup: lookup as unknown as LookupFunction } : {}),
    });
    connectors.set(id, connector);
    return connector;
  };
  return (connectorOptions, callback) => {
    const name = connectorOptions.servername ?? connectorOptions.hostname;
    const profile = profiles.find((entry) => entry.hosts.some((pattern) => matchTlsHostPattern(pattern, name)));
    connectorFor(profile?.id ?? 'default', profileTls(tls, profile))(connectorOptions, callback);
  };
}

/** Удаляет истёкшие записи кэша (закрывая соединения) и держит предел карты. */
function evictExpired(now: number): void {
  for (const [key, entry] of _cache) {
    if (entry.expiresAt > now) continue;
    void entry.dispatcher.close();
    _cache.delete(key);
  }
  if (_cache.size <= PINNED_DISPATCHER_CACHE_MAX) return;
  const oldest = [..._cache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [key, entry] of oldest.slice(0, _cache.size - PINNED_DISPATCHER_CACHE_MAX)) {
    void entry.dispatcher.close();
    _cache.delete(key);
  }
}

/**
 * Диспетчер с пиннингом: `undici.Agent`, у которого `connect.lookup` резолвит,
 * нормализует и сверяет адреса с политикой (см. `createPinnedLookup`).
 *
 * Кэш — по `host + хеш политики` с TTL `ttlMs`: без него `Agent` создавался бы
 * на каждый хоп (и на каждый запрос MCP). По истечении TTL запись закрывается
 * (`dispatcher.close()`) и создаётся заново — смена DNS/политики не залипает
 * дольше TTL.
 *
 * `proxyUrl` задан → пиннинг **не** применяется (адрес резолвит прокси,
 * ADR-099 п. 15/18): возвращается обычный агент с теми же TLS-опциями.
 */
export async function createPinnedDispatcher(options: PinnedDispatcherOptions): Promise<Dispatcher> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? PINNED_DISPATCHER_TTL_MS;
  const host = (options.host ?? '').toLowerCase();
  const pin = options.proxyUrl === undefined;
  const key = `${host}|${pinnedPolicyFingerprint(options.policy)}|${pin ? 'pin' : 'plain'}`;

  evictExpired(now());
  const cached = _cache.get(key);
  if (cached && cached.expiresAt > now()) return cached.dispatcher;
  if (cached) {
    void cached.dispatcher.close();
    _cache.delete(key);
  }

  const undici = await loadUndici();
  const tls = options.tls ?? tlsFromActiveTrust();
  const lookup = pin
    ? createPinnedLookup({
        policy: options.policy,
        ...(options.resolveHost !== undefined ? { resolveHost: options.resolveHost } : {}),
        ...(options.onDenied !== undefined ? { onDenied: options.onDenied } : {}),
      })
    : undefined;
  const dispatcher = new undici.Agent({ connect: pinnedConnect(undici, tls, lookup) });
  _cache.set(key, { dispatcher, expiresAt: now() + ttlMs });
  return dispatcher;
}

/** URL строкой из входа `fetch` (`string`/`URL`/`Request`). */
function urlOf(input: string | URL | Request): string | undefined {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  const request = input as { url?: unknown };
  return typeof request.url === 'string' ? request.url : undefined;
}

export interface PinnedFetchOptions {
  /**
   * Живой резолвер политики (per-request): MCP берёт его из `McpManager`
   * (`mcp.networkPolicy`), поэтому смена политики применяется без рестарта.
   */
  resolvePolicy: () => Promise<PinnedPolicy | undefined>;
  /** Инъекция DNS-резолвера (тесты). */
  resolveHost?: HostResolver;
  /** Наблюдаемость: отказ пиннинга. */
  onDenied?: (error: EgressPinnedDeniedError) => void;
  /** Источник времени/TTL кэша (тесты). */
  now?: () => number;
  ttlMs?: number;
}

/**
 * `fetch` с пиннингом для транспортов, у которых нет своего guard'а (MCP-SDK
 * принимает `fetch`-опцию — PROP-100).
 *
 * Маршрут решается **по URL** той же точкой, что и в guard'е:
 * - прокси (`shouldProxyUrl`) → обычный `egressFetch` (адрес резолвит прокси);
 * - IP-литерал → обычный `egressFetch` (DNS нет, адрес проверяется до коннекта);
 * - политики нет / URL нечитаем → обычный `egressFetch` (fail-closed остаётся
 *   за вызывающим: у MCP это `McpManager._assertNetworkAllowed`);
 * - иначе → `egressFetch` с пиннинг-диспетчером в `init.dispatcher`.
 */
export function createPinnedFetch(options: PinnedFetchOptions): FetchLike {
  return async (input, init) => {
    const url = urlOf(input);
    const policy = await options.resolvePolicy();
    const host = url === undefined ? null : hostFromUrl(url);
    if (!policy || !url || !host || isIP(host) !== 0 || shouldProxyUrl(url)) {
      return egressFetch(input, init);
    }
    const dispatcher = await createPinnedDispatcher({
      policy,
      host,
      ...(options.resolveHost !== undefined ? { resolveHost: options.resolveHost } : {}),
      ...(options.onDenied !== undefined ? { onDenied: options.onDenied } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    });
    return egressFetch(input, { ...(init ?? {}), dispatcher } as unknown as RequestInit);
  };
}
