/**
 * ADR-099: исходящие egress-запросы процесса — `egressFetch` (диспетчер доверия
 * процесса) и `egressFetchLong` (то же доверие/прокси, но undici-таймауты
 * заголовков/тела отключены).
 *
 * Зачем «длинный» вариант: дефолты undici — `headersTimeout`/`bodyTimeout` по
 * 300 с. Они рвали долгие запросы с прикладным `AbortSignal`: `POST /exec` к
 * исполнителю (таймаут `execute_shell` до 600 с), `POST /v1/pools` к
 * provisioner'у (холодный pull образа может занять >300 с) и PTY-поток. Для них
 * таймаут задаёт только клиент, транспорт ждёт сколько нужно.
 *
 * Диспетчеры строятся из **одной** конфигурации доверия/прокси (`security.tls`,
 * `security/proxy-dispatcher`) — сторонних агентов нет (инвариант 22, ADR-099).
 */
import { emptyResolvedProxyConfig, type ResolvedProxyConfig } from '@itphx/synth-shared';
import { wrapDispatcherWithVia, type EgressVia } from './proxy-state.js';
import type { TlsTrust } from './tls.js';

/** Транспорт с явным dispatcher (undici-совместимый `fetch`). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Ленивая загрузка undici (инъекция — тесты на отсутствие зависимости). */
export type LoadUndici = () => Promise<typeof import('undici')>;

export interface EgressFetchDeps {
  /** Явный транспорт (тесты) — по умолчанию глобальный `fetch`. */
  fetchImpl?: FetchLike;
  /** Явный undici-dispatcher (тесты) — по умолчанию dispatcher доверия процесса. */
  dispatcher?: unknown;
  /**
   * Ленивая загрузка undici (тесты на отсутствие зависимости). По умолчанию —
   * `import('undici')`: пакет, из которого построен dispatcher доверия.
   */
  loadUndici?: LoadUndici;
  /**
   * ADR-099 (D1): фактический маршрут запроса (`proxy`/`direct`/`fallback`) —
   * для журнала egress. Вызывается dispatcher'ом; без прокси не вызывается.
   */
  onVia?: (via: EgressVia) => void;
}

/** Ошибка отсутствия зависимости: доверие задано, но применить его нечем (ADR-078-подобно). */
export class TlsDependencyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TlsDependencyUnavailableError';
  }
}

/**
 * Инвариант «длинный транспорт — только с прикладным `AbortSignal`»:
 * `egressFetchLong` снимает undici `headersTimeout`/`bodyTimeout`, поэтому без
 * `signal` ожидание ответа не ограничено ничем. Ошибка — не синхронный throw,
 * а rejected Promise (сигнатура `egressFetchLong` — `Promise<Response>`).
 */
export class EgressLongSignalRequiredError extends Error {
  constructor(
    message = 'egressFetchLong без AbortSignal: длинный транспорт дольше не имеет таймаута — передайте signal',
  ) {
    super(message);
    this.name = 'EgressLongSignalRequiredError';
  }
}

/** Понятная ошибка: доверие/прокси заданы, а применить их нечем (ADR-078-подобно). */
export function undiciUnavailableError(reason: string): TlsDependencyUnavailableError {
  return new TlsDependencyUnavailableError(
    'security.tls/proxy задан, но пакет undici недоступен: без него нельзя применить ' +
      'ca/cert/key/rejectUnauthorized и HTTP-прокси к исходящим https-запросам. ' +
      `Установите undici@^7 (${reason})`,
  );
}

/** Таймауты undici-агентов egress-слоя (мс); `0` — отключены. */
export interface EgressTimeouts {
  headersTimeout: number;
  bodyTimeout: number;
}

/**
 * Таймауты «длинного» транспорта: undici `headersTimeout`/`bodyTimeout`
 * отключены (`0`), ждать ответа — сколько нужно; предел задаёт прикладной
 * `AbortSignal` клиента.
 */
export const LONG_EGRESS_TIMEOUTS: EgressTimeouts = { headersTimeout: 0, bodyTimeout: 0 };

/**
 * Построить dispatcher из эффективного доверия/прокси (глобальный либо длинный).
 * `timeouts` не задано — дефолты undici (300 с); `LONG_EGRESS_TIMEOUTS` — сняты.
 */
export async function buildEgressDispatcher(opts: {
  trust: TlsTrust;
  proxy: ResolvedProxyConfig | undefined;
  /** Ленивая загрузка undici (нужна только direct-ветке — `Agent`). */
  loadUndici: LoadUndici;
  timeouts?: EgressTimeouts;
}): Promise<unknown> {
  const { trust, proxy, timeouts } = opts;
  const profiles = trust.profiles ?? [];
  if (proxy?.enabled || profiles.length > 0) {
    // Прокси и/или per-host профили — единый dispatcher egress-слоя.
    const { EgressDispatcher } = await import('./proxy-dispatcher.js');
    return new EgressDispatcher({
      proxy: proxy ?? emptyResolvedProxyConfig(),
      tls: {
        ca: trust.ca,
        cert: trust.cert,
        key: trust.key,
        rejectUnauthorized: trust.rejectUnauthorized,
      },
      tlsProfiles: profiles.map((profile) => ({
        id: profile.id,
        hosts: profile.hosts,
        tls: {
          ca: profile.ca,
          cert: profile.cert,
          key: profile.key,
          rejectUnauthorized: profile.rejectUnauthorized,
        },
      })),
      ...(timeouts ? { timeouts } : {}),
    });
  }
  const undici = await opts.loadUndici();
  return new undici.Agent({
    connect: {
      ca: trust.ca,
      cert: trust.cert,
      key: trust.key,
      rejectUnauthorized: trust.rejectUnauthorized,
    },
    ...(timeouts ?? {}),
  });
}

// ─── состояние egress-транспорта (задаёт `applyGlobalTlsTrust` в tls.ts) ────

let _dispatcher: unknown | null = null;
let _longDispatcher: unknown | null = null;
let _trust: TlsTrust | null = null;
let _proxy: ResolvedProxyConfig | null = null;
let _loadUndici: LoadUndici | null = null;

/**
 * Установить активный транспорт процесса (`applyGlobalTlsTrust`). Сбрасывает
 * закэшированный «длинный» диспетчер: новый `initTlsTrust`/смена доверия → новый.
 */
export function setEgressTransport(state: {
  dispatcher: unknown | null;
  trust: TlsTrust;
  proxy?: ResolvedProxyConfig | null;
  loadUndici?: LoadUndici;
}): void {
  _dispatcher = state.dispatcher;
  _longDispatcher = null;
  _trust = state.trust;
  _proxy = state.proxy ?? null;
  _loadUndici = state.loadUndici ?? null;
}

/** Сброс состояния (изоляция тестов, `_resetTlsTrustForTests`). */
export function resetEgressTransport(): void {
  _dispatcher = null;
  _longDispatcher = null;
  _trust = null;
  _proxy = null;
  _loadUndici = null;
}

/**
 * «Длинный» диспетчер: лениво (на первом длинном запросе) из тех же
 * доверия/прокси, что и глобальный, с отключёнными undici-таймаутами.
 */
async function longDispatcher(deps: EgressFetchDeps): Promise<unknown | null> {
  if (_dispatcher === null) return null;
  if (_longDispatcher !== null) return _longDispatcher;
  const loader = deps.loadUndici ?? _loadUndici;
  _longDispatcher = await buildEgressDispatcher({
    trust: _trust ?? { rejectUnauthorized: true },
    proxy: _proxy ?? undefined,
    loadUndici: () => loadUndiciForEgress(loader ? { loadUndici: loader } : {}),
    timeouts: LONG_EGRESS_TIMEOUTS,
  });
  return _longDispatcher;
}

/**
 * `fetch` с **явным** dispatcher доверия процесса (если задано) — не зависит от
 * глобального состояния `setGlobalDispatcher`. Без заданного доверия — обычный
 * `fetch`. Тесты инжектят `fetchImpl`/`dispatcher`.
 *
 * ADR-099 (фикс egress): при заданном dispatcher'е используется `fetch` из **того
 * же** пакета `undici`, из которого dispatcher построен. Глобальный `fetch` Node —
 * это встроенный undici другой версии (Node 22 → 6.x, Node 26 → 8.x), и его
 * контракт диспетчера несовместим с диспетчером из `undici@7`: ответ приходит
 * **без заголовков** (`content-type: null`). На этом ломались HTTP-MCP-серверы
 * (ADR-071, «Unexpected content type: null») и любые потребители заголовков
 * ответа. Dispatcher и fetch одного происхождения — заголовки на месте.
 */
export function egressFetch(
  input: string | URL | Request,
  init?: RequestInit,
  deps: EgressFetchDeps = {},
): Promise<Response> {
  // PROP-100: явный диспетчер можно передать и через `init` — так пиннинг-транспорт
  // доезжает до call-site'ов, передающих `egressFetch` как `FetchLike`.
  const fromInit = (init as { dispatcher?: unknown } | undefined)?.dispatcher;
  const dispatcher =
    deps.dispatcher !== undefined ? deps.dispatcher : fromInit !== undefined ? fromInit : _dispatcher;
  if (dispatcher === null || dispatcher === undefined) {
    // Диспетчер не задан — прежнее поведение: системный `fetch` без dispatcher.
    const impl = deps.fetchImpl ?? (globalThis.fetch as FetchLike);
    return impl(input, init);
  }
  // ADR-099 (D1): при запросе фактического маршрута (`onVia`) dispatcher
  // оборачивается лёгким шимом, который передаёт колбэк в DispatchOptions.
  const effective = deps.onVia ? wrapDispatcherWithVia(dispatcher, deps.onVia) : dispatcher;
  const requestInit = { ...(init ?? {}), dispatcher: effective } as unknown as RequestInit;
  if (deps.fetchImpl) {
    // Явный транспорт (тесты) — используется он; dispatcher уходит в init как раньше.
    return deps.fetchImpl(input, requestInit);
  }
  // ADR-099: dispatcher задан → `fetch` из ТОГО ЖЕ пакета `undici` (иначе теряются
  // заголовки ответа — см. докстринг выше).
  return loadUndiciForEgress(deps).then((undici) =>
    (undici.fetch as unknown as FetchLike)(input, requestInit),
  );
}

/**
 * Как `egressFetch`, но с «длинным» диспетчером: undici `headersTimeout` и
 * `bodyTimeout` отключены (`0`). Явный dispatcher/транспорт (тесты, пиннинг) —
 * семантика `egressFetch` без изменений. Без доверия/прокси (тесты) — фоллбэк
 * как у `egressFetch`.
 *
 * **Инвариант:** production-путь (без инъекций `deps.fetchImpl`/`deps.dispatcher`
 * /`init.dispatcher`) требует прикладной `init.signal` — иначе rejected Promise
 * с `EgressLongSignalRequiredError`: длинный транспорт не имеет собственного
 * таймаута заголовков/тела, и без `signal` ожидание было бы неограниченным.
 */
export function egressFetchLong(
  input: string | URL | Request,
  init?: RequestInit,
  deps: EgressFetchDeps = {},
): Promise<Response> {
  const fromInit = (init as { dispatcher?: unknown } | undefined)?.dispatcher;
  if (deps.dispatcher !== undefined || fromInit !== undefined || deps.fetchImpl) {
    return egressFetch(input, init, deps);
  }
  if (init?.signal == null) {
    return Promise.reject(new EgressLongSignalRequiredError());
  }
  if (_dispatcher === null) return egressFetch(input, init, deps);
  return longDispatcher(deps).then((dispatcher) =>
    egressFetch(input, init, { ...deps, ...(dispatcher !== null ? { dispatcher } : {}) }),
  );
}

/**
 * Кэш загруженного модуля `undici` для `egressFetch` (ленивый импорт; при ошибке
 * кэш сбрасывается, чтобы следующий вызов мог повторить попытку).
 */
let _undiciModule: Promise<typeof import('undici')> | null = null;

/**
 * Ленивая загрузка `undici` для `egressFetch` — пакета, из которого построен
 * dispatcher доверия. Отсутствие пакета → `TlsDependencyUnavailableError`
 * (ADR-078-подобно), а не тихий фоллбэк на недоверенный транспорт.
 */
export function loadUndiciForEgress(deps: EgressFetchDeps): Promise<typeof import('undici')> {
  if (deps.loadUndici) return safeLoadUndici(deps.loadUndici);
  if (!_undiciModule) {
    _undiciModule = safeLoadUndici(() => import('undici')).catch((err: unknown) => {
      _undiciModule = null;
      throw err;
    });
  }
  return _undiciModule;
}

/** Импорт `undici` с понятной ошибкой отсутствия зависимости. */
async function safeLoadUndici(load: LoadUndici): Promise<typeof import('undici')> {
  try {
    return await load();
  } catch (err) {
    throw undiciUnavailableError(err instanceof Error ? err.message : String(err));
  }
}
