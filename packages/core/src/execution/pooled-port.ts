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
 * ## Самолечение мёртвого пула
 *
 * Если прогрев исчерпал все попытки по **connect-классу** ошибок
 * (`isWarmupRetryable`: нет ответа на `/capabilities`, `ECONNREFUSED`,
 * `fetch failed`), пул признаётся мёртвым: ресурс мог исчезнуть на стороне
 * provisioner'а (под вытеснен, нода выведена, адрес устарел). Делается **одна**
 * попытка лечения — `provider.release(key)` (если провайдер это умеет),
 * сброс кэшей (`resetPool`) и повтор всего цикла прогрева с новым адресом;
 * вторая неудача отдаётся прежней понятной ошибкой с пометкой о пересоздании.
 *
 * Лечение включается **только** для connect-класса: это ровно те ошибки, при
 * которых операция гарантированно не выполнилась, — поэтому команда/мутация не
 * выполняется дважды (тот же набор ошибок уже повторяется в `withWarmup`).
 * Поведение `allowNetwork`-веток для изменяющих операций не меняется.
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

/** Ошибка означает «пул ещё не отвечает», а не отказ самой операции. */
function isWarmupRetryable(err: unknown, allowNetwork = false): boolean {
  // Исполнитель ещё не отдал `/capabilities` — клиент считает, что FS-адреса
  // нет. Это тот же прогрев, а не «FS не поддерживается»: повторяем.
  if (isExecutionFsUnavailableError(err)) return true;
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : '';
  if (code === 'EUNREACHABLE' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH') {
    return true;
  }
  const message = typeof e?.message === 'string' ? e.message : String(err);
  // Только «процесс ещё не слушает»: инвентарь не собрался / соединение
  // отклонено / исполнитель ответил 503. Для read-only операций сюда же
  // относятся сетевые сбои (`fetch failed`, reset) — действие можно повторить;
  // для команд/записи такие ошибки не повторяем (могли уже выполниться).
  if (/ECONNREFUSED|capabilities|не ответил|503 Service Unavailable|503/i.test(message)) return true;
  return allowNetwork && /fetch failed|ECONNRESET|socket hang up|network error/i.test(message);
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
): Promise<T> {
  let attempt = 0;
  let elapsed = 0;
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
      elapsed += delay;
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
   * Дождаться готовности исполнителя после выдачи пула.
   *
   * Provisioner возвращает адрес, когда под Ready, но процессу нужно ещё
   * мгновение, чтобы начать отвечать. Первый `execute`/`browserCall` иначе
   * падает `fetch failed`. Проверка read-only (`capabilities`/`probe`) идёт
   * через `withWarmup` с сетевыми повторами; неудача не блокирует вызов —
   * ошибку покажет сама операция.
   *
   * Проверки внутри `withWarmup` резолвят порт **на каждой попытке**: после
   * сброса кэша адрес пула мог смениться, а старый клиент держит свой
   * инвентарь (TTL 120 с) и продолжал бы отвечать как недоступный.
   */
  const waitReady = (): Promise<void> => {
    if (!readyPromise) {
      readyPromise = (async () => {
        // `probe` при недоступном адресе возвращает `true`, а
        // `capabilitySummary` — `total: 0`: ждём именно непустой инвентарь.
        // До 10 с быстрого ожидания; если пул ещё не отвечает — операция
        // повторит попытки через withWarmup (~27 с).
        const deadline = Date.now() + 10_000;
        for (;;) {
          const port = await resolve().catch(() => null);
          if (port) {
            if (port.capabilitySummary) {
              const summary = await withWarmup(
                key,
                async () => {
                  const p = await resolve();
                  return p.capabilitySummary ? p.capabilitySummary('sh') : null;
                },
                true,
                resetPort,
              ).catch(() => null);
              // `total` включает и недоступные адреса — готовность = хотя бы
              // один reachable (unreachable < total).
              if (summary && summary.total > 0 && summary.unreachable < summary.total) return;
            } else if (port.probe) {
              const ok = await withWarmup(
                key,
                async () => {
                  const p = await resolve();
                  return p.probe ? p.probe('sh') : true;
                },
                true,
                resetPort,
              ).catch(() => false);
              if (ok) return;
            } else {
              return;
            }
          }
          if (Date.now() >= deadline) return;
          // Адрес мог устареть (под пересоздан) — берём новый через ensure.
          resetPort();
          await new Promise((r) => setTimeout(r, 500));
        }
      })();
    }
    return readyPromise;
  };

  const fs = createPooledFs(resolve, key, resetPool, healPool);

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
      // Первый резолв — fail-fast при ошибке provisioner'а (пул не выдан).
      // Дальше порт резолвится **на каждой попытке**: после `resetPool` адрес
      // мог смениться, а старый клиент держит свой инвентарь (TTL 120 с).
      await resolve();
      await waitReady();
      try {
        return await withWarmup(
          key,
          async () => (await resolve()).execute(req),
          false,
          resetPool,
          healPool,
        );
      } finally {
        // Активность была в любом исходе: успех и ошибка команды одинаково
        // означают, что пул использовался.
        markActive();
      }
    },

    async spawnBackground(req: ExecRequest): Promise<ExecBackgroundProcess> {
      // Fail-fast при ошибке provisioner'а; в повторах — резолв заново
      // (адрес мог смениться после reset).
      await resolve();
      await waitReady();
      const process = await withWarmup(
        key,
        async () => {
          const p = await resolve();
          if (!p.spawnBackground) {
            // Тот же машинный код, что у удалённого порта старой версии
            // (протокол < 3): «фон не поддерживается» — не «есть метод, но падает».
            throw new ExecutionError({
              message: 'executor does not support background processes (features.background)',
              code: EXECUTION_BACKGROUND_UNSUPPORTED_CODE,
              reason: 'spawn_failed',
            });
          }
          return p.spawnBackground(req);
        },
        false,
        resetPool,
        healPool,
      );
      // Долгий фоновый процесс — тоже активность пула (пул живёт, пока
      // процесс работает).
      markActive();
      return process;
    },

    async browserCall(req: BrowserCallRequest): Promise<BrowserCallResult> {
      // Внешний резолв — только чтобы отличить «порта без browser-вызова»
      // (тихий отказ без обращения к пулу) от рабочего вызова.
      const port = await resolve();
      await waitReady();
      if (!port.browserCall) {
        // Внутренний порт без browser-вызова (не удалённый клиент либо
        // старая реализация): понятный отказ, а не «тихий» пустой результат.
        return {
          content: 'browser execution is unavailable in the current execution environment',
          isError: true,
        };
      }
      try {
        // Интерактивные действия не повторяем (двойной клик); навигацию,
        // снимок, ожидание и скриншот — можно.
        const readOnly = !['browser_click','browser_type','browser_press_key'].includes(req.tool);
        return await withWarmup(
          key,
          async () => {
            const p = await resolve();
            if (!p.browserCall) {
              return {
                content: 'browser execution is unavailable in the current execution environment',
                isError: true,
              };
            }
            return p.browserCall(req);
          },
          readOnly,
          resetPool,
          healPool,
        );
      } finally {
        // Обращение к пулу — активность (как у execute): provisioner не должен
        // снять пул по idle между вызовами браузера.
        markActive();
      }
    },

    async probe(bin: string, args?: string[]): Promise<boolean> {
      // Fail-fast при ошибке provisioner'а; в повторах — резолв заново.
      await resolve();
      return withWarmup(
        key,
        async () => {
          const p = await resolve();
          return p.probe ? p.probe(bin, args) : true;
        },
        true,
        resetPool,
        healPool,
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
      // Fail-fast при ошибке provisioner'а; в повторах — резолв заново.
      await resolve();
      await waitReady();
      const handle = await withWarmup(
        key,
        async () => {
          const p = await resolve();
          if (!p.openPty) {
            throw new ExecutionError({
              message: 'executor does not support PTY sessions (features.pty)',
              code: EXECUTION_PTY_UNSUPPORTED_CODE,
              reason: 'dependency_missing',
            });
          }
          return p.openPty(req);
        },
        false,
        resetPool,
        healPool,
      );
      // Терминал читает `touchIntervalMs` сразу после возврата `openPty` -
      // best-effort дожидаемся лимитов с ограниченным бюджетом (ошибка/таймаут
      // не ломают открытие PTY; `execute`/fs не блокируются).
      if (touchInterval === undefined) {
        await waitWithTimeout(loadLimits(), LIMITS_WAIT_MS);
      }
      markActive();
      return handle;
    },
    async capabilitySummary(bin: string): Promise<ExecutionCapabilitySummary> {
      // Fail-fast при ошибке provisioner'а; в повторах — резолв заново.
      await resolve();
      return withWarmup(
        key,
        async () => {
          const p = await resolve();
          if (!p.capabilitySummary) {
            throw new Error('capabilitySummary не поддерживается портом');
          }
          return p.capabilitySummary(bin);
        },
        true,
        resetPool,
        healPool,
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
  resolve: () => Promise<ExecutionPort>,
  key: ExecutionPoolKey,
  resetPool: () => void,
  heal?: () => Promise<void>,
): ExecutionFs {
  const fsOf = async (): Promise<ExecutionFs> => {
    const port = await resolve();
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

  /** Вызов FS-операции с прогревом пула (connect-ошибки повторяются). */
  const call = async <T>(fn: (fs: ExecutionFs) => Promise<T>, allowNetwork = false): Promise<T> => {
    try {
      return await withWarmup(key, async () => fn(await fsOf()), allowNetwork, resetPool, heal);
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
