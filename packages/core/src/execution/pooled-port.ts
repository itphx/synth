/**
 * Ленивый порт исполнения на динамический пул (PROP-135, Ф4b-1).
 *
 * ## Зачем
 *
 * При `provider: http` адрес пула известен **только в момент обращения** к
 * provisioner'у: пул может быть создан, пересоздан или отменён между ходами.
 * Поэтому порт нельзя собрать на старте (как при `provider: static`) — он
 * собирается **лениво**, при первом обращении.
 *
 * ## Что делает порт
 *
 * - `execute`/`spawnBackground`/`probe`/`capabilitySummary`/`fs.*` сначала
 *   `await resolve()` — дождаться адреса пула и собрать реальный порт, —
 *   затем делегируют вызов. **Порт резолвится на каждой попытке прогрева**:
 *   после сброса кэша (`resetPort`/`resetPool`) адрес пула мог смениться —
 *   старый клиент остался бы со своим закэшированным инвентарём (TTL 120 с)
 *   и продолжал бы отвечать «адрес недоступен»;
 * - адрес пула запрашивается **один раз**: кэшируется промис; при ошибке
 *   кэш **сбрасывается**, и следующий вызов повторяет `ensure` (пул мог
 *   появиться позже). Сам `ensure` повторяется ограниченно на временных
 *   ошибках (сеть/таймаут/5xx; не 4xx) — см. `pool-ensure-retry.ts`;
 * - `touchIntervalMs` — 1/3 idle-таймаута пула из лимитов provisioner'а
 *   (`GET /v1/capabilities` → `limits`, лениво/фоново; до получения — `undefined`);
 * - `executorMcp` **не выставляется**: состав MCP-серверов пула на динамике
 *   не разбирается (остаток слайсов) — порт без этого поля работает, но
 *   MCP-серверы исполнителя через него не подключаются;
 * - `isRemote = true` — команды уходят за пределы процесса control plane
 *   (ADR-077), значит локальная конфигурация окружения (CA, ключи) к ним
 *   неприменима;
 * - после **любой** активности (`execute` — и при успехе, и при ошибке;
 *   успешный `spawnBackground` — долгий процесс тоже активность) пул
 *   «трогается» (`provider.touch`) **fire-and-forget**: иначе provisioner
 *   снял бы пул по idle, хотя им пользуются. Задержки в горячий путь это не
 *   добавляет, ошибки `touch` игнорируются. `ensure` уже обновляет
 *   `lastUsedAt` — там `touch` не нужен;
 * - `touch` — **явный** heartbeat: владелец долгоживущего ресурса (терминал)
 *   сообщает об активности сам, когда команд в пуле нет (иначе пул сняли бы
 *   по idle вместе с PTY).
 *
 * ## Единый паттерн операции на пуле (любой класс: exec/browser/sandbox)
 *
 * Все операции порта идут **одним путём** (`runPooledOperation`):
 *
 * 1. `resolve()` — `ensureWithRetry` у провайдера и сборка реального порта
 *    (fail-fast при ошибке provisioner'а);
 * 2. `waitReady()` — готовность пула **своего класса** (`poolReadiness` порта:
 *    exec/sandbox — отвечающий `/capabilities`, browser — браузерный MCP-сервер
 *    `up` в `/mcp/servers`), иначе прежняя эвристика `capabilitySummary`/`probe`;
 *    **один раз на операцию** (бюджет 10 с), результат кэшируется до сброса пула;
 * 3. `withWarmup` — повтор **connect-класса** (запрос не выполнен):
 *    `EUNREACHABLE`, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`,
 *    `ENETUNREACH`, `EADDRNOTAVAIL`, `UND_ERR_CONNECT_TIMEOUT`, «не ответил»/`503`;
 *    после каждой неудачи — `resetPool()` (кэш адреса и готовности), после
 *    исчерпания попыток — `healPool()` (`provider.release` + сброс) и повтор
 *    всего цикла с новым адресом. Внутри ретраев готовность не перепроверяется.
 *
 * Неоднозначный класс (обрыв/таймаут после отправки: `ECONNRESET`,
 * `ECONNABORTED`, `EPIPE`, `ETIMEDOUT`, `ETRANSPORT`, `socket hang up`,
 * `fetch failed`) — повторяется **только** для идемпотентных операций
 * (`allowNetwork`: read-only FS, `browserCall` с `idempotent: true`): иначе
 * операция могла уже выполниться. Ответ инструмента (`isError`) — не
 * транспортный сбой: возвращается как есть.
 *
 * Время в тексте ошибки — реальное время от начала операции (ожидание
 * готовности + паузы), а не сумма пауз.
 *
 * Низкоуровневые проверки (`probe`/`capabilitySummary`/готовность) в
 * `waitReady()` не заходят — рекурсии нет.
 *
 * ## Самолечение мёртвого пула
 *
 * Если прогрев исчерпал все попытки по **connect-классу** ошибок, пул признаётся
 * мёртвым: ресурс мог исчезнуть у provisioner'а (под вытеснен, нода выведена,
 * адрес устарел). Делается **одна** попытка лечения — `provider.release(key)`
 * (если провайдер это умеет), сброс кэшей (`resetPool`) и повтор всего цикла
 * прогрева с новым адресом; вторая неудача отдаётся понятной ошибкой с
 * пометкой о пересоздании.
 *
 * Лечение включается **только** для connect-класса: это ровно те ошибки, при
 * которых операция гарантированно не выполнилась, — поэтому команда/мутация не
 * выполняется дважды.
 */

import { ExecutionError, ExecutionFsUnavailableError, EXECUTION_BACKGROUND_UNSUPPORTED_CODE, EXECUTION_PTY_UNSUPPORTED_CODE, isExecutionFsUnavailableError } from './ports/index.js';
import { warning } from '../logger.js';
import type {
  BrowserCallRequest,
  BrowserCallResult,
  ExecutionCapabilitySummary,
  ExecutionFs,
  ExecutionMetricsSink,
  ExecutionPort,
  ExecBackgroundProcess,
  ExecRequest,
  ExecResult,
  PtyHandle,
  PtyOpenRequest,
} from './ports/index.js';
import { poolKeyString } from './pool-provider.js';
import type {
  ExecutionPoolKey,
  ExecutionPoolProviderLimits,
  ExecutionPoolRef,
} from './pool-provider.js';
import {
  ensureWithRetry,
  poolTouchIntervalMs,
  sleep,
} from './pool-ensure-retry.js';

/** Опции ленивого порта на пул. */
export interface PooledExecutionPortOptions {
  /** Ключ пула (область/идентификатор/класс/профиль). */
  key: ExecutionPoolKey;
  /** Провайдер пулов (адрес и токен пула). */
  provider: {
    ensure(key: ExecutionPoolKey): Promise<ExecutionPoolRef>;
    /**
     * Продлить жизнь пула (PROP-135): вызывается после активности порта.
     * Best-effort, fire-and-forget — не задан, активность не сообщается.
     */
    touch?(key: ExecutionPoolKey): Promise<void>;
    /**
     * Снять ресурс пула (самолечение мёртвого пула): вызывается, когда прогрев
     * исчерпан connect-ошибками. Best-effort — не задан, лечение не делается
     * (поведение прежнее: понятная ошибка после цикла прогрева).
     */
    release?(key: ExecutionPoolKey): Promise<void>;
    /**
     * Лимиты provisioner'а (idle-таймауты пулов) — для расчёта интервала
     * heartbeat (`touchIntervalMs`). Best-effort: сбой/отсутствие метода —
     * лимиты неизвестны (`undefined`).
     */
    limits?(): Promise<ExecutionPoolProviderLimits | undefined>;
    /** Синхронный кэш лимитов (провайдер мог получить их через `capabilities`). */
    cachedLimits?(): ExecutionPoolProviderLimits | undefined;
  };
  /** Приёмник метрик исполнения (ADR-094) — достаётся до клиента порта. */
  metricsSink?: ExecutionMetricsSink;
  /** Шов: собрать реальный порт по адресу пула. */
  createPort: (ref: ExecutionPoolRef) => Promise<ExecutionPort>;
}

/**
 * Задержки прогрева пула перед повтором (мс): ~27 с суммарно
 * (7 повторов: 1+2+4+5+5+5+5); холодный пул (под + процесс) успевает подняться.
 */
const WARMUP_DELAYS_MS = [1000, 2000, 4000, 5000, 5000, 5000, 5000] as const;

/**
 * Коды connect-класса: до исполнителя не достучались — запрос не выполнен,
 * повтор безопасен для любой операции (тот же словарь —
 * `packages/executor/src/transport-failure.ts`).
 */
const WARMUP_CONNECT_CODES = new Set([
  'EUNREACHABLE',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Коды неоднозначного класса: обрыв/таймаут после отправки — повтор только по `allowNetwork`. */
const WARMUP_AMBIGUOUS_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  // Обрыв/неизвестная причина/некорректный ответ без явного кода
  // (`packages/executor/src/transport-failure.ts`, `EXEC_TRANSPORT_ERROR_CODE`).
  'ETRANSPORT',
]);

/** Ошибка означает «пул ещё не отвечает», а не отказ самой операции. */
function isWarmupRetryable(err: unknown, allowNetwork = false): boolean {
  // Исполнитель ещё не отдал `/capabilities` — клиент считает, что FS-адреса
  // нет. Это тот же прогрев, а не «FS не поддерживается»: повторяем.
  if (isExecutionFsUnavailableError(err)) return true;
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : '';
  if (WARMUP_CONNECT_CODES.has(code)) return true;
  const message = typeof e?.message === 'string' ? e.message : String(err);
  // Текстовые признаки connect-класса: инвентарь не собрался / соединение
  // отклонено / исполнитель ответил 503 (пул ещё не поднят).
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|capabilities|не ответил|503 Service Unavailable|503/i.test(message)) {
    return true;
  }
  // Неоднозначный класс: запрос мог уйти и выполниться — повторяем только
  // идемпотентную/read-only операцию (`allowNetwork`).
  if (WARMUP_AMBIGUOUS_CODES.has(code)) return allowNetwork;
  return allowNetwork && /fetch failed|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|socket hang up|network error/i.test(message);
}

/** Срок кулдауна между повторами загрузки лимитов после сбоя, мс. */
const LIMITS_RETRY_COOLDOWN_MS = 5_000;

/** Бюджет ожидания лимитов в `openPty` (терминал читает `touchIntervalMs` сразу после), мс. */
const LIMITS_WAIT_MS = 3_000;

/** Дождаться промиса не дольше `ms`; таймер снимается, если промис успел раньше. */
async function waitWithTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Повторить операцию, пока пул прогревается (под создан, процесс ещё не
 * слушает). Повторяются только connect-ошибки — ошибки самой операции
 * возвращаются как есть (иначе можно выполнить команду дважды).
 *
 * После исчерпания попыток делается **одна** попытка лечения пула (`heal`:
 * снять ресурс у провайдера и получить свежий адрес), после чего весь цикл
 * прогрева повторяется один раз. Лечение включается только для connect-класса
 * ошибок — операция гарантированно не выполнилась, — поэтому повтор не
 * выполняет команду дважды; без `heal` поведение прежнее.
 *
 * Затем — понятная ошибка с профилем и ключом пула.
 */
async function withWarmup<T>(
  key: ExecutionPoolKey,
  operation: () => Promise<T>,
  allowNetwork = false,
  refresh?: () => void,
  heal?: () => Promise<void>,
  /** Момент начала операции (для реального времени в тексте ошибки). */
  startedAt: number = Date.now(),
): Promise<T> {
  let attempt = 0;
  let healed = false;
  for (;;) {
    try {
      return await operation();
    } catch (err) {
      if (!isWarmupRetryable(err, allowNetwork)) throw err;
      if (attempt >= WARMUP_DELAYS_MS.length) {
        if (!healed && heal !== undefined) {
          // Пул мёртв (connect-класс: операция не выполнена) — снимаем ресурс и
          // повторяем весь цикл прогрева с новым адресом.
          healed = true;
          attempt = 0;
          await heal();
          continue;
        }
        // Реальное время от начала операции: ожидание готовности + паузы.
        const elapsed = Math.max(0, Date.now() - startedAt);
        const detail = err instanceof Error ? err.message : String(err);
        // Пометка о пересоздании — только если лечение действительно было.
        const recreated = healed ? ' Пул пересоздан принудительно.' : '';
        if (isExecutionFsUnavailableError(err)) {
          throw new ExecutionFsUnavailableError(
            `исполнитель профиля «${key.profile}» не отдал FS за ${Math.round(elapsed / 100) / 10} с ` +
            `(пул ${poolKeyString(key)}): ${detail}. Повторите запрос; если повторяется — ` +
            `проверьте provisioner, образ и features.fs исполнителя.${recreated}`,
          );
        }
        throw new ExecutionError({
          message:
            `исполнитель профиля «${key.profile}» не ответил за ${Math.round(elapsed / 100) / 10} с ` +
            `(пул ${poolKeyString(key)}): ${detail}. ` +
            'Пул мог не успеть запуститься — повторите запрос через несколько секунд; ' +
            `если повторяется — проверьте provisioner и образ профиля.${recreated}`,
          code: 'EUNREACHABLE',
          reason: 'spawn_failed',
          durationMs: elapsed,
        });
      }
      // Пул мог быть пересоздан (idle/reaper) — адрес в кэше устарел.
      // Сбрасываем его и на следующей попытке получаем новый `ensure`.
      refresh?.();
      const delay = WARMUP_DELAYS_MS[attempt]!;
      attempt += 1;
      await sleep(delay);
    }
  }
}

/**
 * Ленивый порт на динамический пул.
 *
 * Порт **не** создаёт пул сам: адрес запрашивает провайдер (`ensure`), порт
 * только собирается по этому адресу. Ошибка `ensure` **не** кэшируется —
 * следующий вызов повторяет попытку (пул мог появиться после сбоя).
 */
export function createPooledExecutionPort(opts: PooledExecutionPortOptions): ExecutionPort {
  const { key, provider, createPort } = opts;

  /** Кэш промиса сборки порта (`null` — ещё не собирали). */
  let pending: Promise<ExecutionPort> | null = null;
  let readyPromise: Promise<void> | null = null;

  /**
   * Интервал heartbeat пула (1/3 idle-таймаута) — заполняется лениво из
   * лимитов provisioner'а; до получения `undefined`.
   */
  let touchInterval: number | undefined;
  /** Идущая загрузка лимитов (дедупликация одновременных обращений). */
  let limitsInFlight: Promise<void> | null = null;
  /** Момент последнего неуспешного получения лимитов (кулдаун повтора), мс. */
  let limitsFailedAt: number | null = null;

  const applyLimits = (limits: ExecutionPoolProviderLimits | undefined): void => {
    const interval = poolTouchIntervalMs(key, limits);
    if (interval !== undefined) touchInterval = interval;
  };

  /**
   * Загрузка лимитов: горячий путь не блокируется, ошибка проглатывается.
   * Сбой не защёлкивается навсегда — следующая попытка после кулдауна (иначе
   * транзиентный сбой provisioner'а оставил бы порт без `touchIntervalMs`).
   */
  const loadLimits = (): Promise<void> => {
    if (touchInterval !== undefined) return Promise.resolve();
    if (typeof provider.limits !== 'function') return Promise.resolve();
    if (limitsInFlight !== null) return limitsInFlight;
    if (
      limitsFailedAt !== null &&
      Date.now() - limitsFailedAt < LIMITS_RETRY_COOLDOWN_MS
    ) {
      return Promise.resolve();
    }
    const request: Promise<void> = Promise.resolve()
      .then(() => provider.limits?.())
      .then((limits) => {
        if (limits === undefined) {
          limitsFailedAt = Date.now();
          return;
        }
        limitsFailedAt = null;
        applyLimits(limits);
        if (touchInterval === undefined) limitsFailedAt = Date.now();
      })
      .catch(() => {
        limitsFailedAt = Date.now();
      })
      .finally(() => {
        if (limitsInFlight === request) limitsInFlight = null;
      });
    limitsInFlight = request;
    return request;
  };

  /** Синхронное чтение интервала: из локального кэша или кэша провайдера. */
  const readTouchInterval = (): number | undefined => {
    if (touchInterval !== undefined) return touchInterval;
    if (typeof provider.cachedLimits === 'function') {
      const fromCache = poolTouchIntervalMs(key, provider.cachedLimits());
      if (fromCache !== undefined) {
        touchInterval = fromCache;
        return touchInterval;
      }
    }
    // Ленивая загрузка при первом обращении: не ждём, вернём на следующем.
    void loadLimits();
    return touchInterval;
  };

  /** Сбросить кэш порта (пул мог быть пересоздан). */
  const resetPort = (): void => {
    pending = null;
  };
  /** Сбросить кэш порта и readiness. */
  const resetPool = (): void => {
    resetPort();
    readyPromise = null;
  };

  const resolve = (): Promise<ExecutionPort> => {
    if (!pending) {
      const promise = (async (): Promise<ExecutionPort> => {
        const ref = await ensureWithRetry(provider, key);
        // Лимиты для heartbeat пула — фоново (горячий путь не блокируем).
        void loadLimits();
        return createPort(ref);
      })();
      pending = promise;
      // Сбой не кэшируем: следующий вызов повторяет `ensure`.
      void promise.catch(() => {
        if (pending === promise) pending = null;
      });
    }
    return pending;
  };

  /**
   * Вылечить мёртвый пул: снять ресурс у провайдера и сбросить кэш адреса.
   *
   * Вызывается только после исчерпания прогрева по connect-ошибкам (операция
   * гарантированно не выполнилась). `release` — best-effort: сбой подчистки не
   * мешает повтору, `ensure` всё равно запросит адрес заново (пул мог быть
   * снят уборщиком). Провайдер без `release` лечения не делает — `undefined`
   * (поведение прежнее: одна серия попыток и понятная ошибка).
   */
  const healPool: (() => Promise<void>) | undefined =
    provider.release === undefined
      ? undefined
      : async () => {
          try {
            await provider.release?.(key);
          } catch {
            // best-effort: подчистка не должна ломать повтор
          }
          resetPool();
        };

  /**
   * Низкоуровневая проверка (`probe`/`capabilitySummary`/готовность): с прогревом
   * connect-ошибок, но **без** `waitReady()` — иначе рекурсия (ready → probe →
   * ready). Сброс — только `resetPort` (кэш адреса): `readyPromise` может быть
   * в полёте и обнулять его нельзя. `heal` — лечение пула для явных
   * `probe`/`capabilitySummary`; в ветке готовности — без него (готовность — не
   * операция: пул мог просто ещё не подняться).
   */
  const probePort = <T>(
    fn: (port: ExecutionPort) => Promise<T>,
    options: { heal?: boolean } = {},
  ): Promise<T> =>
    withWarmup(
      key,
      async () => fn(await resolve()),
      true,
      resetPort,
      options.heal === true ? healPool : undefined,
    );

  /**
   * Дождаться готовности исполнителя после выдачи пула.
   *
   * Provisioner возвращает адрес, когда под Ready, но процессу нужно ещё
   * мгновение, чтобы начать отвечать (у браузерного пула — пока поднимется
   * MCP-сервер). Готовность — **своего класса** через `poolReadiness()`
   * (единый шов); порт без него — прежняя эвристика (`capabilitySummary`/
   * `probe` по `sh`). Неудача не блокирует вызов — ошибку покажет сама
   * операция.
   *
   * Ждётся **один раз на операцию** (бюджет 10 с); результат кэшируется до
   * сброса пула (`resetPool` обнуляет `readyPromise`). Внутри ретраев
   * `withWarmup` готовность не перепроверяется: после сброса пул всё равно
   * прогревается connect-ретраями (у браузера — 503-ретраи MCP-сервера).
   */
  const waitReady = (): Promise<void> => {
    if (!readyPromise) {
      readyPromise = (async () => {
        // До 10 с быстрого ожидания; если пул ещё не отвечает — операция
        // повторит попытки через withWarmup (~27 с).
        const deadline = Date.now() + 10_000;
        for (;;) {
          const port = await resolve().catch(() => null);
          if (port) {
            if (port.poolReadiness) {
              // Единый шов готовности пула (PROP-135): порт сам знает, что
              // считать готовностью своего класса (exec — `/capabilities`,
              // browser — браузерный MCP-сервер в статусе `up`).
              const readiness = await probePort((p) =>
                p.poolReadiness ? p.poolReadiness() : Promise.resolve({ ready: true }),
              ).catch(() => null);
              if (readiness?.ready) return;
            } else if (port.capabilitySummary) {
              // `probe` при недоступном адресе возвращает `true`, а
              // `capabilitySummary` — `total: 0`: ждём именно непустой инвентарь.
              const summary = await probePort((p) =>
                p.capabilitySummary ? p.capabilitySummary('sh') : Promise.resolve(null),
              ).catch(() => null);
              // `total` включает и недоступные адреса — готовность = хотя бы
              // один reachable (unreachable < total).
              if (summary && summary.total > 0 && summary.unreachable < summary.total) return;
            } else if (port.probe) {
              const ok = await probePort((p) =>
                p.probe ? p.probe('sh') : Promise.resolve(true),
              ).catch(() => false);
              if (ok) return;
            } else {
              return;
            }
          }
          if (Date.now() >= deadline) return;
          // Адрес в окне готовности не пере-запрашиваем: connect-класс внутри
          // `probePort` сам сбрасывает кэш адреса (и берёт новый `ensure`), а
          // после дедлайна адрес обновляют ретраи `withWarmup` (resetPool).
          await sleep(500);
        }
      })();
    }
    return readyPromise;
  };

  /**
   * Единый путь «операция на пуле» (PROP-135) для всех классов пулов.
   *
   * `resolve()` (fail-fast у провайдера) → `waitReady()` (**один раз** на
   * операцию, бюджет 10 с) → `withWarmup` (повтор connect-ошибок, сброс кэша
   * адреса `resetPool` после каждой неудачи, лечение `healPool` и повтор
   * цикла). Внутри ретраев готовность не перепроверяется: новый пул
   * прогревается самими ретраями connect-класса.
   *
   * `activity` — когда сообщать провайдеру об активности (`touch`):
   * `'always'` — и при успехе, и при ошибке (команда/браузерный вызов),
   * `'success'` — только при успехе (долгоживущий ресурс: PTY/фон), не задано —
   * не сообщать (FS, низкоуровневые пробы).
   */
  const runPooledOperation = async <T>(
    op: (port: ExecutionPort) => Promise<T>,
    options: { allowNetwork?: boolean; activity?: 'always' | 'success' } = {},
  ): Promise<T> => {
    // Время начала операции: в текст ошибки идёт реальное время (готовность + паузы).
    const startedAt = Date.now();
    // Первый резолв — fail-fast при ошибке provisioner'а (пул не выдан).
    await resolve();
    // Готовность ждём один раз на операцию (после сброса пула — заново).
    await waitReady();
    try {
      const result = await withWarmup(
        key,
        async () => op(await resolve()),
        options.allowNetwork === true,
        resetPool,
        healPool,
        startedAt,
      );
      if (options.activity !== undefined) markActive();
      return result;
    } catch (err) {
      if (options.activity === 'always') markActive();
      throw err;
    }
  };

  const fs = createPooledFs(runPooledOperation, resolve, key);

  /**
   * Сообщить провайдеру об активности пула (PROP-135).
   *
   * Fire-and-forget: результат/латентность вызова не зависят от `touch`
   * (горячий путь — исполнение команды), ошибки проглатываются —
   * `touch` best-effort по контракту провайдера. `ensure` уже обновляет
   * `lastUsedAt`, поэтому при сборке порта `touch` не нужен.
   */
  const markActive = (): void => {
    if (!provider.touch) return;
    try {
      void provider.touch(key).catch(() => {});
    } catch {
      // Провайдер может бросить синхронно — активность всё равно сообщена
      // не будет, но ход ломать нечем.
    }
  };

  return {
    // Пул динамический — команды уходят за пределы control plane (ADR-077).
    isRemote: true,
    fs,
    // Интервал heartbeat пула (1/3 idle-таймаута из лимитов provisioner'а).
    get touchIntervalMs(): number | undefined {
      return readTouchInterval();
    },

    async execute(req: ExecRequest): Promise<ExecResult> {
      return runPooledOperation((port) => port.execute(req), {
        allowNetwork: false,
        // Активность была в любом исходе: успех и ошибка команды одинаково
        // означают, что пул использовался.
        activity: 'always',
      });
    },

    async spawnBackground(req: ExecRequest): Promise<ExecBackgroundProcess> {
      return runPooledOperation(
        async (port) => {
          if (!port.spawnBackground) {
            // Тот же машинный код, что у удалённого порта старой версии
            // (протокол < 3): «фон не поддерживается» — не «есть метод, но падает».
            throw new ExecutionError({
              message: 'executor does not support background processes (features.background)',
              code: EXECUTION_BACKGROUND_UNSUPPORTED_CODE,
              reason: 'spawn_failed',
            });
          }
          return port.spawnBackground(req);
        },
        // Долгий фоновый процесс — активность пула (успех запуска).
        { allowNetwork: false, activity: 'success' },
      );
    },

    async browserCall(req: BrowserCallRequest): Promise<BrowserCallResult> {
      // Внешний резолв — только чтобы отличить «порта без browser-вызова»
      // (отказ без обращения к пулу) от рабочего вызова.
      const port = await resolve();
      if (!port.browserCall) {
        // Внутренний порт без browser-вызова (не удалённый клиент либо
        // старая реализация): понятный отказ, а не «тихий» пустой результат.
        return {
          content: 'browser execution is unavailable in the current execution environment',
          isError: true,
        };
      }
      // Идемпотентность задаёт тул (`idempotent`); эвристика по имени — только
      // fallback для запросов без поля (интерактивные действия не повторяем).
      const idempotent =
        req.idempotent ?? !['browser_click', 'browser_type', 'browser_press_key'].includes(req.tool);
      // Обращение к пулу — активность (как у execute): provisioner не должен
      // снять пул по idle между вызовами браузера.
      return runPooledOperation(
        async (p) => (p.browserCall ? p.browserCall(req) : { content: 'browser execution is unavailable in the current execution environment', isError: true }),
        { allowNetwork: idempotent, activity: 'always' },
      );
    },

    async probe(bin: string, args?: string[]): Promise<boolean> {
      // Низкоуровневая проба: без `waitReady()` (иначе рекурсия), но с лечением.
      await resolve();
      return probePort(
        (port) => Promise.resolve(port.probe ? port.probe(bin, args) : true),
        { heal: true },
      );
    },

    /**
     * Открытие PTY-сессии на исполнителе пула (план терминалов, Ф2b).
     *
     * Пул собирается лениво, поэтому признак «умеет PTY» у порта **не
     * объявляется** (`pty` — `false` до первого разрешения пула): вызывающий
     * ориентируется на сам вызов. Отказы различимы и приходят из клиента
     * пула: недоступный адрес (никто не ответил на `/capabilities`) —
     * `EUNREACHABLE` (повторяется прогревом: под мог ещё подниматься), а
     * отсутствие `features.pty` у ответившего пула — `EPTY`/
     * `dependency_missing` (fail-closed, тихого возврата к неинтерактивной
     * команде нет). Порт в повторах резолвится заново: после `resetPool`
     * адрес мог смениться.
     */
    async openPty(req: PtyOpenRequest): Promise<PtyHandle> {
      const handle = await runPooledOperation(
        async (port) => {
          if (!port.openPty) {
            throw new ExecutionError({
              message: 'executor does not support PTY sessions (features.pty)',
              code: EXECUTION_PTY_UNSUPPORTED_CODE,
              reason: 'dependency_missing',
            });
          }
          return port.openPty(req);
        },
        { allowNetwork: false, activity: 'success' },
      );
      // Терминал читает `touchIntervalMs` сразу после возврата `openPty` -
      // best-effort дожидаемся лимитов с ограниченным бюджетом (ошибка/таймаут
      // не ломают открытие PTY; `execute`/fs не блокируются).
      if (touchInterval === undefined) {
        await waitWithTimeout(loadLimits(), LIMITS_WAIT_MS);
      }
      return handle;
    },
    async capabilitySummary(bin: string): Promise<ExecutionCapabilitySummary> {
      // Низкоуровневая сводка: без `waitReady()` (иначе рекурсия), но с лечением.
      await resolve();
      return probePort(
        async (port) => {
          if (!port.capabilitySummary) {
            throw new Error('capabilitySummary не поддерживается портом');
          }
          return port.capabilitySummary(bin);
        },
        { heal: true },
      );
    },

    /**
     * Сообщить provisioner'у об активности пула (PROP-135).
     *
     * Отдельный от `markActive` метод: heartbeat дергает его **сам** —
     * владелец долгоживущего ресурса (терминальный сервис) шлёт `touch` раз
     * в несколько минут, пока ресурс жив. Команды при этом не идут, а пул
     * всё равно должен считаться используемым — иначе provisioner снимет его
     * по idle вместе с PTY.
     *
     * Провайдер без `touch` — no-op (такого пула нет / старая версия).
     */
    async touch(): Promise<void> {
      if (!provider.touch) return;
      await provider.touch(key);
    },
  };
}

/**
 * FS-часть ленивого порта: каждый метод сначала дожидается порта, затем
 * делегирует реальному порту.
 *
 * Реального порта без `fs` (исполнитель без `features.fs`) → **fail-closed**
 * (`ExecutionFsUnavailableError`): тихого возврата к чтению ФС в control
 * plane нет (PROP-135 Ф1).
 */
function createPooledFs(
  runOperation: <T>(
    op: (port: ExecutionPort) => Promise<T>,
    options?: { allowNetwork?: boolean },
  ) => Promise<T>,
  resolve: () => Promise<ExecutionPort>,
  key: ExecutionPoolKey,
): ExecutionFs {
  /** FS-часть конкретного порта (нет `fs` — fail-closed, тихого возврата нет). */
  const fsOf = (port: ExecutionPort): ExecutionFs => {
    if (!port.fs) {
      warning(
        'EXECUTION',
        `pooled fs unavailable: inner port ${port.constructor?.name ?? 'unknown'} ` +
        `(isRemote=${String(port.isRemote)}, key=${poolKeyString(key)})`,
      );
      throw new ExecutionFsUnavailableError();
    }
    return port.fs;
  };

  /** Вызов FS-операции тем же путём `runPooledOperation` (ready → прогрев). */
  const call = async <T>(fn: (fs: ExecutionFs) => Promise<T>, allowNetwork = false): Promise<T> => {
    try {
      return await runOperation(async (port) => fn(fsOf(port)), { allowNetwork });
    } catch (err) {
      if (isExecutionFsUnavailableError(err)) {
        const port = await resolve().catch(() => null);
        const urls = (port as { executorMcp?: { urls?: string[] } } | null)?.executorMcp?.urls;
        warning(
          'EXECUTION',
          `fs failed after warmup: pool=${poolKeyString(key)} ` +
          `remote=${String(port?.isRemote)} urls=${urls?.join(',') ?? '-'}`,
        );
      }
      throw err;
    }
  };

  return {
    realpath: (path: string) => call((fs) => fs.realpath(path), true),
    stat: (path: string) => call((fs) => fs.stat(path), true),
    readdir: (path: string) => call((fs) => fs.readdir(path), true),
    readText: (path: string, opts) => call((fs) => fs.readText(path, opts), true),
    sniff: (path: string, maxBytes?: number) => call((fs) => fs.sniff(path, maxBytes), true),
    readBytes: (path: string, maxBytes: number) => call((fs) => fs.readBytes(path, maxBytes), true),
    writeFile: (path: string, content: string, opts) =>
      call((fs) => fs.writeFile(path, content, opts)),
    mkdir: (path: string) => call((fs) => fs.mkdir(path)),
    remove: (path: string) => call((fs) => fs.remove(path)),
    readRawText: (path: string, maxBytes: number) => call((fs) => fs.readRawText(path, maxBytes), true),
    rename: (from: string, to: string) => call((fs) => fs.rename(from, to)),
    download: (path: string, maxBytes: number) => call((fs) => fs.download(path, maxBytes), true),
    upload: (path: string, bytes: Buffer, opts) => call((fs) => fs.upload(path, bytes, opts)),
    hash: (path: string) => call((fs) => fs.hash(path), true),
  };
}
