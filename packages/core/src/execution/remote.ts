/**
 * Загрузчик удалённого порта исполнения (ADR-077, шаг 7b).
 *
 * Физический исполнитель — **опциональный пакет** `@itphx/synth-executor`
 * (по образцу драйвера хранилища, ADR-096/ADR-097): core **не может**
 * импортировать его статически — иначе typecheck core требовал бы `dist`
 * исполнителя, а сборка исполнителя требует `dist` core (цикл сборки).
 * Поэтому пакет подключается **динамическим `import()`** по строке-константе:
 *
 * ```ts
 * const EXECUTOR_CLIENT_PACKAGE: string = '@itphx/synth-executor/client';
 * mod = (await import(EXECUTOR_CLIENT_PACKAGE)) as ExecutorClientModule;
 * ```
 *
 * Аннотация `string` намеренная: путь не должен резолвиться TypeScript'ом на
 * этапе типов (пакет опционален). Пакет объявлен в `optionalDependencies`
 * core — `pnpm deploy` core включает его.
 *
 * ## Fail-closed
 *
 * Нет пакета / не читается токен / пустой список адресов → **понятная ошибка**,
 * а **не** молчаливый откат в `inline`: тихий возврат означал бы, что оператор
 * запросил удалённое исполнение, а получил локальное (команда ушла бы в
 * control plane с его toolchain'ом — ровно то, чего split-топология исключает).
 *
 * ## Токен
 *
 * `execution.remote.tokenSecret` — это **путь/ссылка**, а не значение
 * (инвариант 13: секреты не хранятся в конфиге). Значение читается из файла
 * по этому пути, **не логируется** и **не попадает в конфиг/ошибки**: в текст
 * ошибки идёт только путь и техническая причина.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import { egressFetchLong } from '../security/tls.js';
import type { ExecutionFs, ExecutionMetricsSink, ExecutionPort } from './ports/index.js';

/**
 * Пакет исполнителя (клиент удалённого порта). Аннотация `string`
 * намеренная — путь не должен резолвиться TypeScript'ом на этапе типов
 * (пакет опционален), `import()` выполняется только в рантайме.
 */
const EXECUTOR_CLIENT_PACKAGE: string = '@itphx/synth-executor/client';

/** Локальный тип формы модуля пакета (типы пакета не резолвятся статически). */
interface ExecutorClientModule {
  createRemoteExecutionPort(opts: {
    urls: string[];
    token: string;
    timeoutMs?: number;
    concurrency?: number;
    failMode?: 'fail' | 'inline-fallback';
    /**
     * ADR-094: приёмник метрик исполнения (очередь/занятость/ожидание/исход).
     * Реестр метрик в пакет исполнителя **не** попадает — только узкий
     * интерфейс (ADR-077, инвариант «клиент не знает про наблюдаемость»).
     */
    metricsSink?: ExecutionMetricsSink;
    /** Имя MCP-сервера браузера в поде исполнителя (встроенные `browser_*`). */
    browserMcpServer?: string;
    /** Таймаут одного вызова браузерного MCP-инструмента, мс. */
    browserTimeoutMs?: number;
    /** Класс пула (exec/browser/sandbox) — что считать готовностью пула. */
    poolClass?: 'exec' | 'browser' | 'sandbox';
    /**
     * Транспорт клиента: длинный egress-fetch (undici-таймауты отключены) —
     * иначе дефолтные 300 с рвут `/exec` (>5 мин) и PTY-поток.
     */
    fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  }): ExecutionPort;
}

/**
 * Техническая причина недоступности удалённого режима (подставляется в
 * ключ `execution.remote_unavailable` — `{reason}`). Тексты движка — EN
 * (ADR-041), поэтому причины — тоже EN.
 */
export const EXECUTOR_PACKAGE_UNAVAILABLE_REASON =
  `executor package '${EXECUTOR_CLIENT_PACKAGE}' is not installed`;

export const EXECUTOR_TOKEN_UNAVAILABLE_REASON =
  'executor token could not be read (execution.remote.tokenSecret / SYNTH_EXECUTION_TOKEN)';

export const EXECUTOR_URL_REQUIRED_REASON =
  'no executor address is configured (execution.remote.url / SYNTH_EXECUTION_REMOTE_URL)';

/**
 * Ошибка недоступности удалённого режима — **fail-closed**.
 *
 * Отдельный класс (как `StorageBackendUnavailableError` в слое хранения):
 * вызывающий отличает «удалённый режим недоступен» от прочих ошибок и не
 * путает её с ошибкой исполнения команды.
 */
export class RemoteExecutionUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RemoteExecutionUnavailableError';
  }
}

/**
 * Прочитать токен исполнителя из файла, указанного в `tokenSecret`.
 *
 * `tokenSecret` — **путь** (инвариант 13), а не значение: пустое значение
 * означает «токен не настроен» → fail-closed. Само значение токена в ошибки
 * не попадает (в текст идёт только путь).
 *
 * @param tokenSecret путь к файлу с bearer-токеном
 * @returns значение токена (без окружающих пробелов)
 */
export async function readExecutorToken(tokenSecret: string): Promise<string> {
  const rawPath = (tokenSecret ?? '').trim();
  if (rawPath.length === 0) {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_TOKEN_UNAVAILABLE_REASON} (path is not set)`,
    );
  }
  const path = resolve(rawPath);
  let content: string;
  try {
    content = await readFile(path, 'utf-8');
  } catch (err) {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_TOKEN_UNAVAILABLE_REASON} (path '${path}')`,
      { cause: err },
    );
  }
  const token = content.trim();
  if (token.length === 0) {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_TOKEN_UNAVAILABLE_REASON} (file '${path}' is empty)`,
    );
  }
  return token;
}

/**
 * Доступен ли пакет исполнителя (для стартовой проверки режима).
 *
 * Пакет опционален: в standalone-инстансе без исполнителя его может не быть
 * — это не ошибка сама по себе (режим `inline` не требует пакета), но при
 * `execution.mode=remote` — fail-closed.
 */
export async function isExecutorPackageAvailable(): Promise<boolean> {
  try {
    await import(EXECUTOR_CLIENT_PACKAGE);
    return true;
  } catch {
    return false;
  }
}

/**
 * Удалённый порт + дескриптор MCP-пула (ADR-077, шаг B2).
 *
 * Обёртка нужна, чтобы домен (оркестратор) мог подключить MCP-серверы
 * исполнителя, не зная деталей загрузки пакета. Она прозрачно делегирует порт
 * и добавляет неизменяемый дескриптор `executorMcp` (адреса + токен); токен в
 * логи/ошибки не попадает.
 *
 * **Фоновый запуск** (`spawnBackground`, ADR-077 шаг 7c) пробрасывается
 * **только если его умеет внутренний порт**: обёртка не должна превращать
 * «фон не поддерживается» в «есть метод, но он падает» — иначе вызывающий
 * (реестр фоновых прогонов) не сможет отличить одно от другого.
 */
export class RemoteExecutionPortWithExecutorMcp implements ExecutionPort {
  readonly executorMcp: { readonly urls: string[]; readonly token: string };
  /** Обёртка всегда удалённая (ADR-077): CA control plane не применяется. */
  readonly isRemote = true;
  /**
   * FS-операции (PROP-135): **делегируются** внутреннему порту — в remote-режиме
   * файловые операции исполняются там же, где команды. Поле не задано, если
   * внутренний порт его не имеет (исполнитель без поддержки FS): файловые тулы
   * работают fail-closed, а не молча ищут файлы в control plane.
   */
  readonly fs?: ExecutionFs;
  /**
   * Фоновый запуск — есть только если внутренний порт его умеет.
   *
   * Хэндл возвращается **как есть** (без обёртки): необязательный
   * `retime` — деталь самого хэндла, поэтому «умеет ли точка исполнения
   * переставлять таймаут» видно вызывающему прямо по методу. Обёртка его не
   * подменяет и не добавляет: иначе «не умеет» стало бы неотличимо от «есть
   * метод, но падает» (то же правило, что у `openPty`/`browserCall`).
   */
  readonly spawnBackground?: ExecutionPort['spawnBackground'];
  /** Browser-вызов — есть только если внутренний порт его умеет. */
  readonly browserCall?: ExecutionPort['browserCall'];
  /**
   * Открытие PTY-сессии — есть только если внутренний порт его умеет.
   *
   * Как и `spawnBackground`: обёртка не превращает «PTY не поддерживается» в
   * «есть метод, но падает» — иначе вызывающий не отличит одно от другого.
   * Сам отказ (исполнитель без `features.pty`) приходит из внутреннего порта
   * как `ExecutionError` с кодом `EPTY` и причиной `dependency_missing`.
   */
  readonly openPty?: ExecutionPort['openPty'];
  /** Готовность пула — есть только если внутренний порт её умеет. */
  readonly poolReadiness?: ExecutionPort['poolReadiness'];
  private readonly _inner: ExecutionPort;

  constructor(inner: ExecutionPort, urls: string[], token: string) {
    this._inner = inner;
    this.executorMcp = { urls: [...urls], token };
    this.fs = inner.fs;
    const spawn = inner.spawnBackground;
    if (spawn) {
      this.spawnBackground = (req) => spawn.call(inner, req);
    }
    const browserCall = inner.browserCall;
    if (browserCall) {
      this.browserCall = (req) => browserCall.call(inner, req);
    }
    const openPty = inner.openPty;
    if (openPty) {
      this.openPty = (req) => openPty.call(inner, req);
    }
    const poolReadiness = inner.poolReadiness;
    if (poolReadiness) {
      this.poolReadiness = () => poolReadiness.call(inner);
    }
  }

  /**
   * Признак «порт умеет PTY» (план терминалов, Ф1/Ф2b).
   *
   * Зеркалит признак внутреннего порта: у удалённого исполнителя — это
   * `features.pty` вместе с совместимостью версии протокола (≥ 8).
   *
   * `undefined` — «состав пула неизвестен» (не «не умеет»): неизвестное не
   * значит «нет». Авторитетная проверка — при вызове `openPty` (отказ
   * приходит как `ExecutionError` с кодом `EPTY`).
   */
  get pty(): boolean | undefined {
    return this._inner.pty;
  }

  execute(req: Parameters<ExecutionPort['execute']>[0]): ReturnType<ExecutionPort['execute']> {
    return this._inner.execute(req);
  }

  probe(bin: string, args?: string[]): Promise<boolean> {
    return this._inner.probe ? this._inner.probe(bin, args) : Promise.resolve(true);
  }

  capabilitySummary(bin: string): ReturnType<NonNullable<ExecutionPort['capabilitySummary']>> {
    if (!this._inner.capabilitySummary) {
      return Promise.reject(new Error('capabilitySummary не поддерживается портом'));
    }
    return this._inner.capabilitySummary(bin);
  }
}

/**
 * Собрать удалённый порт исполнения по конфигурации (`execution.mode=remote`).
 *
 * Порядок проверок — от дешёвых к дорогим, все **fail-closed**:
 * адреса → пакет → токен.
 *
 * @param config эффективная секция `execution` (`resolveExecutionConfig`)
 * @param opts приёмник метрик исполнения (ADR-094) — достаётся до клиента
 *             удалённого порта; не задан — метрики пула не собираются
 * @returns порт исполнения поверх HTTP-клиента пакета исполнителя
 */
export async function createRemoteExecutionPortFromConfig(
  config: ResolvedExecutionConfig,
  opts?: { metricsSink?: ExecutionMetricsSink },
): Promise<ExecutionPort> {
  const remote = config.remote;
  const urls = (remote.url ?? []).map((url) => url.trim()).filter((url) => url.length > 0);
  if (urls.length === 0) {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_URL_REQUIRED_REASON}`,
    );
  }

  // Токен читается до импорта пакета: чтение локального файла дешево и не
  // зависит от установленного пакета, а значение токена в сообщения об
  // ошибках не попадает (см. `readExecutorToken`).
  const token = await readExecutorToken(remote.tokenSecret);

  return createRemoteExecutionPort({
    urls,
    token,
    timeoutMs: remote.timeoutMs,
    concurrency: remote.concurrency,
    failMode: remote.failMode,
    browserMcpServer: remote.browserMcpServer,
    browserTimeoutMs: remote.browserTimeoutMs,
    ...(opts?.metricsSink ? { metricsSink: opts.metricsSink } : {}),
  });
}

/**
 * Собрать удалённый порт по **явному** адресу и токену (PROP-135 Ф4b-1).
 *
 * Тот же порт, что и `createRemoteExecutionPortFromConfig`, но адрес и токен
 * приходят **извне** — их выдал provisioner пулов (см.
 * `execution/pool-provider.ts`). Общая часть (динамический `import()`
 * пакета исполнителя + обёртка `RemoteExecutionPortWithExecutorMcp`) — одна,
 * дублирования нет.
 *
 * @param opts адрес пула, токен пула и параметры клиента
 * @returns порт исполнения поверх HTTP-клиента пакета исполнителя
 */
export async function createRemoteExecutionPortForPool(opts: {
  url: string;
  token: string;
  timeoutMs?: number;
  concurrency?: number;
  failMode?: 'fail' | 'inline-fallback';
  metricsSink?: ExecutionMetricsSink;
  /** Имя MCP-сервера браузера в поде (`execution.remote.browserMcpServer`). */
  browserMcpServer?: string;
  /** Таймаут одного вызова браузерного MCP-инструмента, мс. */
  browserTimeoutMs?: number;
  /** Класс пула (exec/browser/sandbox) — что считать готовностью пула. */
  poolClass?: 'exec' | 'browser' | 'sandbox';
}): Promise<ExecutionPort> {
  const url = opts.url.trim();
  if (url === '') {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_URL_REQUIRED_REASON}`,
    );
  }
  const token = opts.token.trim();
  if (token === '') {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_TOKEN_UNAVAILABLE_REASON} (pool token is empty)`,
    );
  }
  return createRemoteExecutionPort({
    urls: [url],
    token,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    ...(opts.failMode !== undefined ? { failMode: opts.failMode } : {}),
    ...(opts.browserMcpServer !== undefined ? { browserMcpServer: opts.browserMcpServer } : {}),
    ...(opts.browserTimeoutMs !== undefined
      ? { browserTimeoutMs: opts.browserTimeoutMs }
      : {}),
    ...(opts.poolClass !== undefined ? { poolClass: opts.poolClass } : {}),
    ...(opts.metricsSink ? { metricsSink: opts.metricsSink } : {}),
  });
}

/**
 * Общая сборка удалённого порта: динамический `import()` пакета исполнителя
 * + обёртка с дескриптором MCP-пула.
 *
 * Вынесена отдельно, чтобы `createRemoteExecutionPortFromConfig` (адреса из
 * конфигурации) и `createRemoteExecutionPortForPool` (адрес от provisioner'а)
 * не расходились в деталях загрузки пакета и обёртки.
 */
async function createRemoteExecutionPort(opts: {
  urls: string[];
  token: string;
  timeoutMs?: number;
  concurrency?: number;
  failMode?: 'fail' | 'inline-fallback';
  metricsSink?: ExecutionMetricsSink;
  browserMcpServer?: string;
  browserTimeoutMs?: number;
  poolClass?: 'exec' | 'browser' | 'sandbox';
}): Promise<ExecutionPort> {
  const { urls, token } = opts;

  let mod: ExecutorClientModule;
  try {
    mod = (await import(EXECUTOR_CLIENT_PACKAGE)) as ExecutorClientModule;
  } catch (err) {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: ${EXECUTOR_PACKAGE_UNAVAILABLE_REASON} ` +
        `(install it: npm i ${EXECUTOR_CLIENT_PACKAGE})`,
      { cause: err },
    );
  }
  if (!mod || typeof mod.createRemoteExecutionPort !== 'function') {
    throw new RemoteExecutionUnavailableError(
      `remote execution is unavailable: executor package '${EXECUTOR_CLIENT_PACKAGE}' ` +
        `does not export createRemoteExecutionPort()`,
    );
  }

  return new RemoteExecutionPortWithExecutorMcp(
    mod.createRemoteExecutionPort({
      urls,
      token,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts.failMode !== undefined ? { failMode: opts.failMode } : {}),
      ...(opts.browserMcpServer !== undefined
        ? { browserMcpServer: opts.browserMcpServer }
        : {}),
      ...(opts.browserTimeoutMs !== undefined
        ? { browserTimeoutMs: opts.browserTimeoutMs }
        : {}),
      // Класс пула: клиент по нему определяет готовность (`poolReadiness`).
      ...(opts.poolClass !== undefined ? { poolClass: opts.poolClass } : {}),
      // Единый egress-транспорт (ADR-099), но без undici-таймаутов: долгие
      // `/exec` (до 600 с), фоновые/PTY-запросы ограничивает AbortSignal клиента.
      fetchImpl: egressFetchLong,
      // ADR-094: приёмник метрик достаётся до клиента удалённого порта.
      // Обёртка (`RemoteExecutionPortWithExecutorMcp`) делегирует `execute`
      // внутреннему порту — поэтому метрики считает именно он, второй раз
      // обёртка их не дублирует.
      ...(opts.metricsSink ? { metricsSink: opts.metricsSink } : {}),
    }),
    urls,
    token,
  );
}
