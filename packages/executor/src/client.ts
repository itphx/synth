/**
 * Клиент удалённого порта исполнения (ADR-077, шаг 7a).
 *
 * `createRemoteExecutionPort(opts)` возвращает реализацию **`ExecutionPort` из
 * core** — того же интерфейса, что и `InlineExecutionPort`. Домен (тулы
 * `execute_shell`/`grep_files`, git-тулы, inline-shell, детект зависимостей)
 * не различает физических исполнителей: поведение удалённого режима должно
 * совпадать с inline (тексты ошибок, коды, поля `ExecutionError`).
 *
 * ## Транспорт
 *
 * Исходящие запросы — **только через `egressFetch` из core** (ADR-099):
 * единый источник доверия TLS/CA и прокси. Собственных `Agent`/диспетчеров
 * пакет не создаёт (инвариант 22).
 *
 * ## Адреса и отказоустойчивость
 *
 * - адреса перебираются **по кругу** (round-robin) — нагрузка распределяется;
 * - при **ошибке соединения** (исполнитель недоступен) — следующий адрес;
 * - ответ исполнителя (включая ошибку исполнения) — **не** повод для failover:
 *   команда уже выполнена, повтор изменит её семантику (побочные эффекты);
 * - когда недоступны все адреса — `failMode`:
 *   - `fail` (по умолчанию) — `ExecutionError` (fail-closed);
 *   - `inline-fallback` — делегирование в `InlineExecutionPort` (явная
 *     настройка оператора, не дефолт: тихий возврат к исполнению в процессе
 *     означал бы, что удалённый режим на деле не работает). Оговорка: в
 *     fallback команда выполняется **в процессе control plane**, поэтому
 *     `cwd` — локальный путь (в удалённом режиме пути исполнителя могут
 *     отличаться), а containment исполнителя не действует.
 *
 * ## Инвентарь пула и маршрутизация по возможностям (ADR-077)
 *
 * Состав пула известен из `GET /capabilities` каждого адреса: порт собирает
 * **карту «адрес → множество программ»** и обновляет её по TTL
 * (`REMOTE_CAPABILITIES_TTL_MS`). На этой карте решаются две задачи:
 *
 * 1. **Доступность инструмента** — `probe(bin)`: программа доступна, если она
 *    есть хотя бы у одного **ответившего** адреса. Так доступность тула
 *    определяется составом пула, а не одиночной пробой в control plane.
 * 2. **Маршрутизация команды** — `ExecRequest.requires`: команда уходит в
 *    адрес, чей инвентарь покрывает все требуемые бинари. Адрес, который не
 *    ответил на `/capabilities`, в маршрутизации **не участвует** (его состав
 *    неизвестен — fail-closed); если подходящего адреса нет, команда падает с
 *    различимой причиной `dependency_missing`.
 *
 * ## Отмена
 *
 * `req.signal` («Стоп») → разрыв HTTP-запроса → на стороне исполнителя
 * процесс команды убивается (SIGTERM). Клиент бросает `ExecutionError` с
 * причиной `aborted` — как и в inline-режиме.
 *
 * ## Фоновые процессы (ADR-077, шаг 7c)
 *
 * Фоновой процесс **живёт на исполнителе** (там, где есть toolchain и рабочий
 * каталог), а control plane наблюдает его опросом — стриминга на проводе нет:
 *
 * - журнал — `GET /exec/:processId/logs` каждые `REMOTE_BACKGROUND_LOG_POLL_MS`
 *   (300 мс), отрезки приходят по смещениям (`stdoutOffset`/`stderrOffset`);
 * - состояние — `GET /exec/:processId` каждые `REMOTE_BACKGROUND_STATUS_POLL_MS`
 *   (500 мс) до терминального статуса;
 * - каждый запрос опроса несёт прикладной `AbortSignal` с таймаутом
 *   `REMOTE_BACKGROUND_POLL_TIMEOUT_MS` (транспорт `egressFetchLong` без
 *   сигнала запрос не принимает);
 * - остановка — `POST /exec/:processId/stop` (best-effort, без исключений).
 * - перестановка срока — `POST /exec/:processId/timeout` (протокол 10): метод
 *   `retime` есть у хэндла **только** при признаке `features.backgroundRetime`
 *   (иначе — «не умеет», и перевод прогона в фон отклоняется).
 *
 * Выбор адреса — **тем же** механизмом, что у `execute` (по `requires`;
 * адрес без нужного бинаря и не ответивший адрес исключаются), плюс требование
 * `features.background` (протокол v3): старый исполнитель фоновых процессов
 * не знает.
 *
 * Секреты вызова в фоне (PROP-124 §7) — адрес должен объявлять
 * `features.secretsSpawn` (а для агентного режима — `features.sshAgent`):
 * нет признака — адрес не выбирается, а отказ — `ESECRETS` (тихого фоллбека
 * нет: процесс не должен пойти без ключа).
 *
 * Секреты вызова в **синхронном** `/exec` — то же правило, но с признаком
 * `features.secrets` (протокол 4); для режима `agent` (PROP-124 §2) —
 * ещё и `features.sshAgent` (протокол 6): без него исполнитель материализует
 * ключ **файлом**, а вызов ждёт `SSH_AUTH_SOCK` — ехать «не как заказано»
 * нельзя, поэтому адрес не выбирается, а отказ — `ESECRETS`.
 */

import { MAX_EXECUTION_BROWSER_TIMEOUT_MS } from '@itphx/synth-shared';
import type {
  BrowserCallRequest,
  BrowserCallResult,
  ExecBackgroundChunk,
  ExecBackgroundExit,
  ExecBackgroundProcess,
  ExecRequest,
  ExecResult,
  ExecutionCapabilitySummary,
  ExecutionFs,
  ExecutionMetricsOutcome,
  ExecutionMetricsSink,
  ExecutionPort,
  FsBytesResult,
  FsDirEntry,
  FsErrorCode,
  FsRawTextResult,
  FsSniffResult,
  FsStat,
  FsTextOptions,
  FsTextPage,
  FsUploadOptions,
  FsWriteOptions,
  PtyHandle,
  PtyOpenRequest,
} from '@itphx/synth-core';
import {
  EXECUTOR_PROTOCOL_VERSION,
  isPortFailureReason,
  type BackgroundLogsResponse,
  type BackgroundProcessStatus,
  type BackgroundStatusResponse,
  type ExecErrorBody,
  type ExecRequestBody,
  type ExecSuccessBody,
  type ExecutorLimits,
  type FsBytesResponse,
  type FsHashResponse,
  type FsListResponse,
  type FsRawTextResponse,
  type FsRealpathResponse,
  type FsSniffResponse,
  type FsStatResponse,
  type FsTextResponse,
  type SpawnExecRequest,
  type SpawnExecResponse,
} from './protocol.js';
import { PtyConnectionError, RemotePtyClient } from './pty-client.js';

/**
 * FS-операция на проводе (роут `/fs/<op>`).
 *
 * `read-text`/`sniff`/`read-bytes`/`write-file`/`mkdir`/`remove`/`read-raw`/
 * `rename`/`download`/`hash` — часть той же фичи `fs` (протокол 7): версия
 * протокола не повышается, признак `features.fs` прежний.
 *
 * `upload` — **вне** набора: это `PUT` с **бинарным** телом (сырые байты),
 * поэтому у него отдельный вызов (`_fsUpload`), а не общий JSON-шлюз.
 */
type FsOp =
  | 'stat'
  | 'realpath'
  | 'list'
  | 'read-text'
  | 'sniff'
  | 'read-bytes'
  | 'write-file'
  | 'mkdir'
  | 'remove'
  | 'read-raw'
  | 'rename'
  | 'download'
  | 'hash';

/** Тип функции-транспорта (совместим с `egressFetch` и обычным `fetch`). */
export type ExecutorFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Лимиты исполнителя (`limits` в `/capabilities`) — аддитивное поле. */
export type { ExecutorLimits } from './protocol.js';

/** Поведение при недоступности всех исполнителей. */
export type RemoteFailMode = 'fail' | 'inline-fallback';

/** Параметры удалённого порта. */
export interface RemoteExecutionPortOptions {
  /** Адреса исполнителей (`http://host:port`). */
  urls: string[];
  /** Bearer-токен доступа к исполнителям (в логи не пишется). */
  token: string;
  /** Таймаут HTTP-запроса, мс (по умолчанию — 30 c). */
  timeoutMs?: number;
  /** Лимит одновременных вызовов (остальные — в очереди). */
  concurrency?: number;
  /** Поведение при недоступности всех адресов (по умолчанию — `fail`). */
  failMode?: RemoteFailMode;
  /** Транспорт (по умолчанию — `egressFetch` из core; для тестов). */
  fetchImpl?: ExecutorFetch;
  /**
   * ADR-094: приёмник метрик исполнения (очередь/занятость/ожидание/исход).
   *
   * Приёмник — **узкий интерфейс** из core: реестр метрик в пакет
   * исполнителя не попадает (клиент не знает про подсистему наблюдаемости).
   * Не задан — метрики пула не собираются (поведение прежнее).
   */
  metricsSink?: ExecutionMetricsSink;
  /**
   * Имя MCP-сервера браузера в поде исполнителя (`execution.remote.browserMcpServer`,
   * дефолт `playwright`): встроенные `browser_*`-тулы вызывают его по имени
   * (`POST /mcp/call`), без MCP-discovery.
   */
  browserMcpServer?: string;
  /**
   * Таймаут одного вызова браузерного MCP-инструмента, мс
   * (`execution.remote.browserTimeoutMs`).
   *
   * Не задан — `BROWSER_MCP_CALL_TIMEOUT_MS` (2 мин). Потолок —
   * `MAX_EXECUTION_BROWSER_TIMEOUT_MS` (10 мин).
   */
  browserTimeoutMs?: number;
}

/** Таймаут HTTP-запроса по умолчанию, мс (как `execution.remote.timeoutMs`). */
export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;

/** Запас к таймауту команды: HTTP-запрос живёт дольше самой команды. */
export const REMOTE_TIMEOUT_GRACE_MS = 5_000;

/**
 * TTL инвентаря пула, мс (ADR-077).
 *
 * Состав пула меняется редко (образ исполнителя фиксирован), но узнать его
 * заново перед каждой командой — лишний round-trip. Инвентарь обновляется
 * лениво: перед `probe`/маршрутизацией, если он просрочен.
 */
export const REMOTE_CAPABILITIES_TTL_MS = 120_000;

/** Таймаут запроса `/capabilities`, мс — запрос лёгкий, ждать долго незачем. */
export const REMOTE_CAPABILITIES_TIMEOUT_MS = 5_000;

/**
 * Интервал опроса журнала фонового процесса, мс (ADR-077, шаг 7c).
 *
 * Журнал приходит отрезками (стриминга на проводе нет) — чаще 300 мс ждать
 * незачем: тик добавляет трафик пулу без заметного выигрыша в задержке.
 */
export const REMOTE_BACKGROUND_LOG_POLL_MS = 300;

/**
 * Интервал опроса состояния фонового процесса, мс.
 *
 * Состояние нужно нечасто (терминальный статус — редкое событие), а журнал
 * читается чаще: отсюда разные интервалы.
 */
export const REMOTE_BACKGROUND_STATUS_POLL_MS = 500;

/**
 * Таймаут одного HTTP-запроса опроса фонового процесса (статуса и журнала), мс.
 *
 * Не путать с интервалом опроса (`REMOTE_BACKGROUND_STATUS_POLL_MS` /
 * `REMOTE_BACKGROUND_LOG_POLL_MS`): интервал — пауза между тиками, а таймаут —
 * предел ожидания ответа на один запрос (прикладной `AbortSignal`; длинный
 * транспорт `egressFetchLong` без сигнала запрос не принимает).
 */
export const REMOTE_BACKGROUND_POLL_TIMEOUT_MS = 10_000;

/** Таймаут запроса остановки фонового процесса, мс (best-effort). */
export const REMOTE_BACKGROUND_STOP_TIMEOUT_MS = 5_000;

/** Имя MCP-сервера браузера по умолчанию (`execution.remote.browserMcpServer`). */
export const DEFAULT_BROWSER_MCP_SERVER = 'playwright';

/**
 * Таймаут вызова browser-инструмента по умолчанию, мс.
 *
 * Как у MCP-вызова в core (120 с): навигация и снимок страницы бывают
 * медленными, но зависший вызов не должен держать ход бесконечно.
 *
 * Значение инстанса — `execution.remote.browserTimeoutMs`
 * (`SYNTH_EXECUTION_BROWSER_TIMEOUT_MS`); дефолт применяется, если оно не
 * задано. Потолок — `MAX_EXECUTION_BROWSER_TIMEOUT_MS`.
 */
export const BROWSER_MCP_CALL_TIMEOUT_MS = 120_000;

/**
 * Снимок состава одного адреса пула (ADR-077).
 *
 * `reachable: false` — адрес не ответил на `/capabilities`: его состав
 * неизвестен, поэтому в маршрутизации он не участвует.
 */
interface PoolEntry {
  reachable: boolean;
  binaries: Set<string>;
  /** Версия wire-протокола исполнителя (`0` — неизвестна). */
  protocol: number;
  /** Умеет ли исполнитель фоновые процессы (`features.background`, протокол v3). */
  background: boolean;
  /** Умеет ли исполнитель принимать секреты вызова (`features.secrets`, протокол v4). */
  secrets: boolean;
  /**
   * Умеет ли исполнитель агентный режим секрета вызова (`features.sshAgent`,
   * протокол v6, PROP-124 §2): эфемерный `ssh-agent` вместо файла ключа.
   */
  sshAgent: boolean;
  /**
   * Умеет ли исполнитель принимать секреты вызова в **фоновом** запуске
   * (`features.secretsSpawn`, протокол v6, PROP-124 §7).
   *
   * Признак **явный**: у старого исполнителя протокола 6 его нет — такой
   * адрес в кандидаты на фоновый запуск с секретами не попадает (тихого
   * фоллбека нет: процесс не должен пойти без ключа).
   */
  secretsSpawn: boolean;
  /**
   * Эффективные лимиты исполнителя (`limits` в `/capabilities`) — **не
   * обязательны**: у старого исполнителя поля нет (тогда `undefined`).
   */
  limits?: ExecutorLimits;
  /**
   * Умеет ли исполнитель FS-операции (`features.fs`, протокол 7, PROP-135).
   *
   * Признак **явный**: у старого исполнителя протокола 6 его нет — такой
   * адрес в кандидаты на файловые операции **не попадает** (тихого возврата
   * в control plane нет: рабочий каталог живёт на исполнителе).
   */
  fs: boolean;
  /**
   * Умеет ли исполнитель PTY-сессии (`features.pty`, протокол 8, Ф2a/Ф2b).
   *
   * Признак **явный** и **совместимость версии**: и `features.pty === true`,
   * и протокол ≥ 8. Исполнитель протокола ≤ 7 PTY не знает — такой адрес в
   * кандидаты на терминал **не попадает** (тихого возврата к неинтерактивной
   * команде нет: пользователь получил бы не терминал).
   */
  pty: boolean;
  /**
   * Умеет ли исполнитель переставлять таймаут запущенного фонового процесса
   * (`POST /exec/:id/timeout`, `features.backgroundRetime`, протокол 10).
   *
   * Признак **явный**: у старого исполнителя его нет — хэндл такого адреса не
   * получает метод `retime`, а перевод прогона в фон отклоняется (без
   * перестановки срока фон умер бы через foreground-таймаут хода).
   */
  backgroundRetime: boolean;
}

/**
 * Минимальная версия протокола с фоновыми процессами (`/exec/spawn`).
 */
const EXECUTOR_PROTOCOL_BACKGROUND = 3;

/**
 * Минимальная версия протокола с секретами вызова (`secrets[]` в `POST /exec`).
 */
const EXECUTOR_PROTOCOL_SECRETS = 4;

/**
 * Минимальная версия протокола с агентным режимом секрета вызова
 * (`mode: 'agent'`, PROP-124 §2): эфемерный `ssh-agent` (`SSH_AUTH_SOCK`).
 */
const EXECUTOR_PROTOCOL_SSH_AGENT = 6;

/**
 * Минимальная версия протокола с PTY-сессиями (`/pty/*`, протокол 8).
 *
 * Исполнитель протокола ≤ 7 псевдотерминалы не знает: адрес с таким
 * протоколом в кандидаты на терминал не попадает (fail-closed).
 */
const EXECUTOR_PROTOCOL_PTY = 8;

/**
 * Минимальная версия протокола с пробой переднего плана PTY
 * (`GET /pty/:id/foreground`, протокол 9).
 *
 * Маршрута нет у исполнителя ≤ 8: хэндл такого адреса **не получает** метод
 * `inspect` (контракт порта: «нет метода — не умеет»). Сам терминал при этом
 * работает как раньше — версия не блокирует открытие сессии, только пробу.
 */
const EXECUTOR_PROTOCOL_PTY_FOREGROUND = 9;

/** Ошибка соединения — повод переключиться на следующий адрес. */
class ConnectionFailure extends Error {
  constructor(readonly cause: unknown) {
    super('executor connection failed');
    this.name = 'ConnectionFailure';
  }
}

/** Ленивая загрузка рантайм-части core (точечный runtime-импорт). */
let coreModule: typeof import('@itphx/synth-core') | undefined;

async function loadCore(): Promise<typeof import('@itphx/synth-core')> {
  coreModule ??= await import('@itphx/synth-core');
  return coreModule;
}

/** Транспорт по умолчанию — `egressFetch` из core (ADR-099). */
async function resolveFetch(override?: ExecutorFetch): Promise<ExecutorFetch> {
  if (override) return override;
  const core = await loadCore();
  return core.egressFetch as unknown as ExecutorFetch;
}

/** Собрать `ExecutionError` из core (класс нужен рантаймом). */
async function buildExecutionError(init: {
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
}): Promise<import('@itphx/synth-core').ExecutionError> {
  const core = await loadCore();
  return new core.ExecutionError(init);
}

/** Протокольная причина → код ошибки порта (`reason` закрыт типом core). */
const PROTOCOL_REASON_CODE: Record<string, string> = {
  invalid_request: 'EINVAL',
  cwd_outside_workspace: 'EWORKSPACE',
  unauthorized: 'EAUTH',
  too_many_requests: 'ELIMIT',
  // PROP-136b: отказ внешнего чекера команд — отдельный код, чтобы вызывающий
  // отличал политику от прочих протокольных отказов.
  policy_denied: 'EPOLICY',
  internal_error: 'EINTERNAL',
};

/**
 * Ошибка провода → `ExecutionError` (те же поля, что у inline).
 *
 * Общая для вызовов порта и для методов хэндла (`retime`): маппинг причин
 * один, иначе разные точки давали бы разные коды на одну и ту же ошибку.
 */
async function wireExecutionError(
  body: ExecErrorBody,
): Promise<import('@itphx/synth-core').ExecutionError> {
  const wireReason = typeof body.reason === 'string' ? body.reason : 'internal_error';
  const reason = isPortFailureReason(wireReason) ? wireReason : 'spawn_failed';
  const code =
    body.code !== undefined && body.code !== null
      ? body.code
      : (PROTOCOL_REASON_CODE[wireReason] ?? 'EINTERNAL');
  return buildExecutionError({
    reason,
    message: body.message ?? 'команда завершилась с ошибкой',
    code,
    stdout: body.stdout ?? '',
    stderr: body.stderr ?? '',
    killed: body.killed === true,
    signal: body.signal ?? null,
    truncated: body.truncated === true,
    durationMs: body.durationMs ?? 0,
  });
}

/**
 * Сигнал остановки, который принимает исполнитель.
 *
 * Протокол берёт белый список (`SIGTERM`/`SIGKILL`), прочие сигналы
 * отклоняются (`400 invalid_request`) — а значит, запрос с таким сигналом
 * молча ничего не остановил бы. Поэтому unsupported-сигнал приводится к
 * `SIGTERM` (мягкое завершение): процесс останавливается в любом случае.
 */
function executorStopSignal(signal: NodeJS.Signals): 'SIGTERM' | 'SIGKILL' {
  return signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
}

/** Нормализация адреса: без завершающих слэшей. */
function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Исход неудачного вызова → исход метрики (ADR-094).
 *
 * Проверка — **структурная** (по имени класса `ExecutionError`), а не
 * `instanceof`: ошибка создана другой копией модуля core (`src` против
 * `dist`), поэтому `instanceof` не срабатывает (см. `isExecutionError` в
 * core). Причина (`reason`) — единственный признак, по которому таймаут
 * отличается от отмены; всё прочее — `error`.
 */
function outcomeFromError(err: unknown): ExecutionMetricsOutcome {
  if (typeof err === 'object' && err !== null) {
    const e = err as { name?: unknown; reason?: unknown };
    if (e.name === 'ExecutionError') {
      if (e.reason === 'timeout') return 'timeout';
      if (e.reason === 'aborted') return 'cancelled';
    }
  }
  return 'error';
}

/**
 * Реализация `ExecutionPort` поверх удалённых исполнителей.
 *
 * Экземпляр можно создавать на каждый вызов (инстанс без процесс-глобального
 * состояния) — состояние счётчиков относится к одному порту.
 */
export class RemoteExecutionPort implements ExecutionPort {
  /** Исполнение — на удалённом исполнителе (ADR-077). */
  readonly isRemote = true;

  /**
   * FS-операции — на исполнителе (протокол 7, PROP-135).
   *
   * Адрес выбирается по признаку `features.fs`: у старого исполнителя его
   * нет, и такой адрес в кандидаты **не попадает** (тихого возврата к чтению
   * ФС в control plane нет). Если в пуле нет ни одного такого адреса —
   * `ExecutionFsUnavailableError` (fail-closed).
   */
  readonly fs: ExecutionFs = {
    realpath: async (path: string): Promise<string> => {
      const body = await this._fsRequest<FsRealpathResponse>('realpath', path);
      if (typeof body?.path !== 'string') {
        throw new Error('исполнитель не вернул канонический путь');
      }
      return body.path;
    },
    stat: async (path: string): Promise<FsStat> => {
      const body = await this._fsRequest<FsStatResponse>('stat', path);
      const stat = body?.stat;
      if (!stat || typeof stat.kind !== 'string') {
        throw new Error('исполнитель не вернул сведения о пути');
      }
      return { kind: stat.kind, size: stat.size, mtimeMs: stat.mtimeMs };
    },
    readdir: async (path: string): Promise<FsDirEntry[]> => {
      const body = await this._fsRequest<FsListResponse>('list', path);
      const entries = body?.entries;
      if (!Array.isArray(entries)) {
        throw new Error('исполнитель не вернул записи каталога');
      }
      return entries.map((entry) => ({
        name: entry.name,
        kind: entry.kind,
        size: entry.size,
      }));
    },
    readText: async (path: string, opts?: FsTextOptions): Promise<FsTextPage> => {
      const body = await this._fsRequest<FsTextResponse>('read-text', path, {
        ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
      });
      const page = body?.page;
      if (!page || !Array.isArray(page.lines)) {
        throw new Error('исполнитель не вернул страницу текста');
      }
      return {
        lines: page.lines,
        totalLines: typeof page.totalLines === 'number' ? page.totalLines : page.lines.length,
        truncated: page.truncated === true,
        bytes: typeof page.bytes === 'number' ? page.bytes : 0,
      };
    },
    sniff: async (path: string, maxBytes?: number): Promise<FsSniffResult> => {
      const body = await this._fsRequest<FsSniffResponse>('sniff', path, {
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      });
      const sniff = body?.sniff;
      if (!sniff || typeof sniff.binary !== 'boolean') {
        throw new Error('исполнитель не вернул признак бинарного файла');
      }
      return {
        binary: sniff.binary,
        ...(typeof sniff.mime === 'string' ? { mime: sniff.mime } : {}),
      };
    },
    readBytes: async (path: string, maxBytes: number): Promise<FsBytesResult> => {
      const body = await this._fsRequest<FsBytesResponse>('read-bytes', path, { maxBytes });
      const bytes = body?.bytes;
      if (!bytes || typeof bytes.dataBase64 !== 'string') {
        throw new Error('исполнитель не вернул байты файла');
      }
      return {
        dataBase64: bytes.dataBase64,
        size: typeof bytes.size === 'number' ? bytes.size : 0,
      };
    },
    // Запись/создание каталога/удаление (PROP-135 Ф2): исполнитель отвечает
    // `204` — тела нет, поэтому проверять нечего: успех — это и есть «204».
    writeFile: async (path: string, content: string, opts?: FsWriteOptions): Promise<void> => {
      await this._fsRequest<unknown>('write-file', path, {
        content,
        ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
      });
    },
    mkdir: async (path: string): Promise<void> => {
      await this._fsRequest<unknown>('mkdir', path);
    },
    remove: async (path: string): Promise<void> => {
      await this._fsRequest<unknown>('remove', path);
    },
    // Текст файла **как есть** (PROP-135 Ф2): нужен тулам правки
    // (`edit_file`/`patch`) — они сопоставляют правку с точным содержимым.
    readRawText: async (path: string, maxBytes: number): Promise<FsRawTextResult> => {
      const body = await this._fsRequest<FsRawTextResponse>('read-raw', path, { maxBytes });
      const raw = body?.raw;
      if (!raw || typeof raw.text !== 'string') {
        throw new Error('исполнитель не вернул текст файла');
      }
      return { text: raw.text, size: typeof raw.size === 'number' ? raw.size : 0 };
    },
    // Перенос файла: источник — `path`, цель — `to` (тот же разбор путей, что
    // у прочих FS-операций: обе стороны резолвятся у исполнителя).
    rename: async (from: string, to: string): Promise<void> => {
      await this._fsRequest<unknown>('rename', from, { to });
    },
    // Бинарная передача файла (PROP-135 Ф3): байты едут **без** base64 —
    // вложения идут бинарно (base64 раздувал бы 100 МиБ до 133 МиБ).
    download: async (path: string, maxBytes: number): Promise<Buffer> => {
      return await this._fsDownload(path, maxBytes);
    },
    // Публикация байтов в файл (PROP-135 Ф3): обратное направление — файл
    // публикуется **на исполнителе** (в split-топологии там рабочий каталог).
    upload: async (path: string, bytes: Buffer, opts?: FsUploadOptions): Promise<void> => {
      await this._fsUpload(path, bytes, opts);
    },
    // SHA-256 файла (PROP-135 Ф3): считается на точке исполнения — там, где
    // файл лежит (в control plane его может не быть вовсе).
    hash: async (path: string): Promise<string> => {
      const body = await this._fsRequest<FsHashResponse>('hash', path);
      const sha256 = body?.sha256;
      if (typeof sha256 !== 'string' || sha256.length === 0) {
        throw new Error('исполнитель не вернул хэш файла');
      }
      return sha256;
    },
  };

  private readonly _urls: string[];
  private readonly _token: string;
  private readonly _timeoutMs: number;
  private readonly _concurrency: number;
  private readonly _failMode: RemoteFailMode;
  private readonly _fetchImpl: ExecutorFetch | undefined;
  /** ADR-094: приёмник метрик исполнения (не задан — метрики не собираются). */
  private readonly _metricsSink: ExecutionMetricsSink | undefined;
  /** Имя MCP-сервера браузера в поде (`POST /mcp/call`). */
  private readonly _browserMcpServer: string;
  /** Таймаут одного browser-вызова, мс (`execution.remote.browserTimeoutMs`). */
  private readonly _browserTimeoutMs: number;
  private _cursor = 0;
  private _active = 0;
  private readonly _waiting: Array<() => void> = [];
  /** Инвентарь пула: адрес → состав (ADR-077). */
  private _inventory: Map<string, PoolEntry> | undefined;
  /** Момент последнего обновления инвентаря, мс. */
  private _inventoryAt = 0;
  /** Промис текущего обновления инвентаря (дедупликация параллельных запросов). */
  private _inventoryPromise: Promise<Map<string, PoolEntry>> | undefined;
  /** Адрес, выбранный для FS-операций (PROP-135). */
  private _fsAddress: string | undefined;
  /**
   * Умеет ли пул PTY-сессии (протокол 8) — по последнему снимку инвентаря.
   *
   * `undefined` — **состав пула ещё неизвестен** (снимка не было): это не
   * «не умеет» (вызывающий решит по вызову `openPty`: там недоступный пул —
   * `EUNREACHABLE`/`spawn_failed`, а отсутствие PTY — `EPTY`/
   * `dependency_missing`), а «неизвестно». `false` — известно, что
   * терминалов в пуле нет.
   */
  private _ptySupported: boolean | undefined;

  constructor(opts: RemoteExecutionPortOptions) {
    this._urls = (opts.urls ?? [])
      .map((url) => normalizeUrl(url))
      .filter((url) => url.length > 0);
    this._token = opts.token;
    this._timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS);
    this._concurrency = Math.max(1, opts.concurrency ?? 1);
    this._failMode = opts.failMode ?? 'fail';
    this._fetchImpl = opts.fetchImpl;
    this._metricsSink = opts.metricsSink;
    this._browserMcpServer =
      (opts.browserMcpServer ?? '').trim() || DEFAULT_BROWSER_MCP_SERVER;
    this._browserTimeoutMs = Math.min(
      Math.max(1, opts.browserTimeoutMs ?? BROWSER_MCP_CALL_TIMEOUT_MS),
      MAX_EXECUTION_BROWSER_TIMEOUT_MS,
    );
  }

  /** Адреса исполнителей (нормализованные). */
  get urls(): string[] {
    return [...this._urls];
  }

  /**
   * Признак «порт умеет PTY» (протокол 8, план терминалов Ф1/Ф2b).
   *
   * Зеркалит `features.pty` удалённого исполнителя **вместе** с совместимостью
   * версии протокола (≥ 8): старый исполнитель PTY не знает, поэтому такой
   * адрес в кандидаты на терминал не попадает.
   *
   * Значение — по последнему снимку инвентаря; **до первого снимка**
   * `undefined` («состав пула неизвестен» — это не «не умеет»: неизвестное не
   * значит «нет»). **Авторитетная** проверка — при вызове `openPty`: там
   * недоступный пул даёт `EUNREACHABLE` (повторяется прогревом), а отсутствие
   * `features.pty` — `EPTY`/`dependency_missing`.
   */
  get pty(): boolean | undefined {
    return this._ptySupported;
  }

  /**
   * ADR-077: доступность программы в окружении порта.
   *
   * Ответ — по **инвентарю пула**: программа доступна, если она есть хотя бы
   * у одного ответившего адреса. Если ни один адрес не ответил, состав пула
   * неизвестен — fail-open (ADR-078): неоднозначная ошибка не должна блокировать
   * инструмент (команда упадёт с `EUNREACHABLE` — ошибка видна модели).
   */
  async probe(bin: string): Promise<boolean> {
    const inventory = await this._ensureInventory();
    const reachable = [...inventory.values()].filter((entry) => entry.reachable);
    if (reachable.length === 0) return true;
    return reachable.some((entry) => entry.binaries.has(bin));
  }

  /**
   * ADR-077: сводка о составе пула по программе — для объяснения модели, где
   * программы нет («в пуле: 2 из 3 адресов»).
   */
  async capabilitySummary(bin: string): Promise<ExecutionCapabilitySummary> {
    const inventory = await this._ensureInventory();
    const entries = [...inventory.values()];
    const reachable = entries.filter((entry) => entry.reachable);
    const missing = reachable.filter((entry) => !entry.binaries.has(bin)).length;
    return {
      available: reachable.some((entry) => entry.binaries.has(bin)),
      missing,
      total: entries.length,
      unreachable: entries.length - reachable.length,
    };
  }

  /**
   * Эффективные лимиты пула (`limits` в `/capabilities`).
   *
   * Берётся **минимум по ответившим адресам**: команда может уйти на любой
   * из них, поэтому потолок пула — наименьший из объявленных. Адрес, который
   * не ответил, в расчёт не входит (его состав и лимиты неизвестны).
   *
   * **Смешанный пул — лимиты неизвестны.** Если среди ответивших есть адрес
   * без `limits` (старый исполнитель, у которого аддитивного поля нет), его
   * потолок неизвестен, а команда может уйти именно туда ⇒ объявлять потолок
   * пула по известным нельзя (иначе control plane поверит в 600 c, а команда
   * будет убита по 120 c). Тогда — `undefined`: лимиты пула неизвестны.
   *
   * Поле аддитивное: у старого исполнителя его нет — тогда лимиты пула
   * неизвестны (`undefined`), а поведение клиента прежнее.
   */
  async poolLimits(): Promise<ExecutorLimits | undefined> {
    const inventory = await this._ensureInventory();
    const reachable = [...inventory.values()].filter((entry) => entry.reachable);
    // Хотя бы один ответивший адрес не объявил `limits` — потолок пула
    // неизвестен (fail-closed: лучше не объявить лимит, чем объявить неверный).
    if (reachable.some((entry) => entry.limits === undefined)) return undefined;
    const reported = reachable.map((entry) => entry.limits as ExecutorLimits);
    if (reported.length === 0) return undefined;
    return {
      timeoutMs: Math.min(...reported.map((limits) => limits.timeoutMs)),
      maxOutputBytes: Math.min(...reported.map((limits) => limits.maxOutputBytes)),
    };
  }

  /** Выполнить команду на удалённом исполнителе. */
  async execute(req: ExecRequest): Promise<ExecResult> {
    // ADR-094: запрос поставлен в очередь на отправку исполнителю.
    this._metricsSink?.onQueued?.();
    const queuedAt = Date.now();
    await this._acquire();
    // Слот получен: время ожидания в очереди — в гистограмму ожидания.
    this._metricsSink?.onDequeued?.(Date.now() - queuedAt);
    this._metricsSink?.onStarted?.();
    const startedAt = Date.now();
    try {
      const result = await this._execute(req);
      this._metricsSink?.onFinished?.('ok', Date.now() - startedAt);
      return result;
    } catch (err) {
      this._metricsSink?.onFinished?.(outcomeFromError(err), Date.now() - startedAt);
      throw err;
    } finally {
      this._release();
    }
  }

  /**
   * Вызов встроенного browser-инструмента на исполнителе (D1).
   *
   * Идёт в адрес пула, где поднят браузерный MCP-сервер (`POST /mcp/call` с
   * `{server: browserMcpServer, tool, arguments}`). Адреса перебираются
   * round-robin; ошибка **соединения** — повод взять следующий адрес, ответ
   * исполнителя (404/500/текст ошибки) — нет: браузерный вызов мог уже
   * изменить состояние страницы, повтор его задублировал бы.
   *
   * Любая ошибка возвращается полем `isError` — метод **не бросает**:
   * браузерный вызов не роняет шаг хода.
   */
  async browserCall(req: BrowserCallRequest): Promise<BrowserCallResult> {
    if (this._urls.length === 0) {
      return {
        content: 'browser execution is unavailable: no executor address is configured',
        isError: true,
      };
    }

    const start = this._cursor;
    this._cursor = (this._cursor + 1) % this._urls.length;

    let lastCause: unknown;
    for (let i = 0; i < this._urls.length; i += 1) {
      const url = this._urls[(start + i) % this._urls.length] as string;
      try {
        return await this._browserCallAt(url, req);
      } catch (err) {
        if (err instanceof ConnectionFailure) {
          // Адрес не отвечает — вызов не выполнялся, пробуем следующий.
          lastCause = err.cause;
          continue;
        }
        return {
          content: `browser tool "${req.tool}" failed: ${describeCause(err)}`,
          isError: true,
        };
      }
    }
    return {
      content: `browser execution is unavailable: ${describeCause(lastCause)}`,
      isError: true,
    };
  }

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
  private _browserCallTimeoutMs(req: BrowserCallRequest): number {
    const requested = req.timeoutMs;
    if (requested === undefined) return this._browserTimeoutMs;
    return (
      Math.min(Math.max(1, requested), MAX_EXECUTION_BROWSER_TIMEOUT_MS) +
      REMOTE_TIMEOUT_GRACE_MS
    );
  }

  /** Один вызов `/mcp/call` на конкретном адресе (без failover). */
  private async _browserCallAt(
    url: string,
    req: BrowserCallRequest,
  ): Promise<BrowserCallResult> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const controller = new AbortController();
    const timeoutMs = this._browserCallTimeoutMs(req);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${url}/mcp/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this._token}`,
        },
        body: JSON.stringify({
          server: this._browserMcpServer,
          tool: req.tool,
          arguments: req.arguments,
        }),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (err) {
      if (controller.signal.aborted) {
        return {
          content: `browser tool "${req.tool}" timed out after ${timeoutMs} ms`,
          isError: true,
        };
      }
      // Ошибка соединения — единственный повод для failover (см. browserCall).
      throw new ConnectionFailure(err);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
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
      return {
        content: `browser tool "${req.tool}" failed: executor returned a non-JSON response`,
        isError: true,
      };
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
   * ADR-077 (шаг 7c): фоновый запуск на удалённом исполнителе.
   *
   * Процесс живёт **на исполнителе**; control plane получает хэндл и
   * наблюдает процесс опросом (журнал — каждые 300 мс, состояние — каждые
   * 500 мс). Поток вывода собирается из отрезков журнала.
   *
   * Отличия от `execute` (портовый контракт):
   *
   * - `ExecRequest.signal` **не поддерживается** — отмена фонового процесса
   *   делается только через `stop()` хэндла;
   * - `ExecRequest.maxOutputBytes` **не применяется** — вывод не буферизуется
   *   портом, а приходит кусками в `output`;
   * - `ExecRequest.timeoutMs` уходит исполнителю (таймер процесса), а не
   *   клиенту.
   *
   * Слот одновременных вызовов **не занимается**: фоновой процесс переживает
   * запрос, а держать слот до его конца — значит заблокировать пул.
   */
  async spawnBackground(req: ExecRequest): Promise<ExecBackgroundProcess> {
    if (this._urls.length === 0) {
      return this._unreachableBackground(new Error('не задано ни одного адреса исполнителя'), req);
    }
    // PROP-124 §7: секреты вызова в фоне принимают только исполнители с
    // `features.secretsSpawn` (и `features.sshAgent` — для агентного режима).
    // Адрес без признака в кандидаты не попадает: «тихо» запустить процесс
    // без ключа нельзя.
    const needsSecrets = (req.secrets?.length ?? 0) > 0;
    const needsAgent = needsSecrets && (req.secrets ?? []).some((s) => s.mode === 'agent');
    const requires = req.requires ?? [];
    const candidates = await this._backgroundCandidates(requires, needsSecrets, needsAgent);
    if (candidates.length === 0) {
      throw await this._backgroundSelectionError(requires, needsSecrets, needsAgent);
    }

    let lastCause: unknown;
    // Инвентарь уже собран `_backgroundCandidates` (снимок закэширован):
    // признак `backgroundRetime` берётся из того же снимка capabilities, что и
    // `features.background`. Нет признака — у хэндла не будет метода `retime`,
    // и вызывающий (detach) откажется переводить прогон в фон.
    const inventory = await this._ensureInventory();
    for (const url of candidates) {
      try {
        return await this._spawnBackground(url, req, inventory.get(url)?.backgroundRetime === true);
      } catch (err) {
        if (err instanceof ConnectionFailure) {
          // Ошибка соединения — процесс не запустился, пробуем следующего.
          lastCause = err.cause;
          continue;
        }
        throw err;
      }
    }
    return this._unreachableBackground(lastCause, req);
  }

  /**
   * Открытие PTY-сессии на удалённом исполнителе (протокол 8, Ф2b).
   *
   * Псевдотерминал живёт **на исполнителе** (там, где toolchain и рабочий
   * каталог проекта), поэтому control plane управляет им по проводу:
   * открытие (`POST /pty/open`), поток вывода (`GET /pty/:id/stream`, NDJSON),
   * ввод (`POST /pty/:id/input`), размер (`POST /pty/:id/resize`), закрытие
   * (`POST /pty/:id/close`).
   *
   * ## Выбор адреса
   *
   * Порядок отказов важен: **сначала недоступность, потом отсутствие PTY**.
   *
   * 1. Ни один адрес не ответил на `/capabilities` (под стартует, тянется
   *    образ) — состав пула неизвестен, и это **не** «PTY не поддерживается»:
   *    `EUNREACHABLE`/`spawn_failed`. Причина **повторяемая** — прогрев пула
   *    (ленивый порт) повторит вызов, а не сообщит «нет PTY».
   * 2. Пул ответил, но ни у одного адреса нет `features.pty` при протоколе ≥ 8
   *    — старый исполнитель терминалы не умеет, а тихого возврата к
   *    неинтерактивной команде нет (пользователь получил бы не терминал):
   *    **fail-closed** `EPTY`/`dependency_missing` (слой доступности
   *    превращает её в `unavailable(dependency)`).
   *
   * ## Проба переднего плана (протокол 9)
   *
   * Хэндл получает метод `inspect`, только если **этот** адрес объявил
   * протокол ≥ 9 (`GET /pty/:id/foreground`). Исполнитель 8 маршрута не знает,
   * поэтому у его хэндла метода **нет** (а не «есть, но всегда `null`»):
   * вызывающий отличает «не умеет» от «проба не удалась». Терминал при этом
   * работает как раньше — деградация без отказа.
   *
   * ## Слот одновременных вызовов
   *
   * **Не занимается**: терминал живёт дольше запроса — держать слот до его
   * конца значило бы заблокировать пул (как у фоновых процессов).
   */
  async openPty(req: PtyOpenRequest): Promise<PtyHandle> {
    const core = await loadCore();
    const inventory = await this._ensureInventory();
    const reachable = [...inventory.values()].filter((entry) => entry.reachable);
    // Пул целиком не ответил (холодный под / тянется образ) — это
    // недоступность, а не «нет PTY»: состав пула неизвестен. Код
    // `EUNREACHABLE` повторяемый — прогрев повторит вызов.
    if (reachable.length === 0) {
      throw new core.ExecutionError({
        message: 'исполнитель пула недоступен: ни один адрес не ответил на /capabilities',
        code: 'EUNREACHABLE',
        reason: 'spawn_failed',
      });
    }
    const candidates: string[] = [];
    for (const [url, entry] of inventory) {
      if (entry.reachable && entry.pty) candidates.push(url);
    }
    if (candidates.length === 0) {
      throw new core.ExecutionError({
        message:
          'в пуле нет исполнителя с features.pty (протокол ≥ 8): ' +
          'терминал недоступен в этом пуле',
        code: core.EXECUTION_PTY_UNSUPPORTED_CODE,
        reason: 'dependency_missing',
      });
    }

    const fetchImpl = await resolveFetch(this._fetchImpl);
    let lastCause: unknown;
    for (const url of candidates) {
      const entry = inventory.get(url);
      const client = new RemotePtyClient({
        url,
        token: this._token,
        fetchImpl,
        timeoutMs: this._timeoutMs,
        supportsForeground: (entry?.protocol ?? 0) >= EXECUTOR_PROTOCOL_PTY_FOREGROUND,
      });
      try {
        return await client.open(req);
      } catch (err) {
        if (err instanceof PtyConnectionError) {
          // Адрес не ответил — сессия не открыта, пробуем следующий.
          lastCause = err.cause;
          continue;
        }
        throw err;
      }
    }
    throw new core.ExecutionError({
      message: `исполнитель недоступен: ${describeCause(lastCause)}`,
      code: 'EUNREACHABLE',
      reason: 'spawn_failed',
    });
  }

  // --- внутреннее ---------------------------------------------------------

  /**
   * FS-запрос к исполнителю (протокол 7, PROP-135).
   *
   * Порядок: выбранный адрес → запрос; при **транспортной** ошибке —
   * обновление инвентаря и **одна** повторная попытка (исполнитель мог
   * перезапуститься с другим составом пула). Отказ по существу операции
   * (`not_found`/`not_directory`/`permission`/`unresolvable`/`too_large`)
   * повтором **не** сопровождается — это ответ исполнителя, а не сбой связи.
   */
  private async _fsRequest<T>(
    op: FsOp,
    path: string,
    extra?: Record<string, unknown>,
  ): Promise<T> {
    const url = await this._fsTarget();
    try {
      return await this._fsCall<T>(url, op, path, extra);
    } catch (err) {
      // Отказ по существу операции (`not_found`/`not_directory`/`permission`/
      // `unresolvable`/`too_large`) и «исполнитель не умеет FS» повтором **не**
      // сопровождаются — это ответ исполнителя, а не сбой связи.
      const core = await loadCore();
      if (core.isFsPathError(err) || core.isExecutionFsUnavailableError(err)) throw err;
      // Сбой связи/ответа — обновляем инвентарь (состав пула мог измениться)
      // и делаем одну повторную попытку.
      this._fsAddress = undefined;
      this._invalidateInventory();
      const retryUrl = await this._fsTarget();
      return await this._fsCall<T>(retryUrl, op, path, extra);
    }
  }

  /** Адрес для FS-операции: запомненный либо выбранный по `features.fs`. */
  private async _fsTarget(): Promise<string> {
    if (this._fsAddress !== undefined) return this._fsAddress;
    return this._selectFsAddress();
  }

  /**
   * Бинарная передача файла (`POST /fs/download`, протокол 7, PROP-135 Ф3).
   *
   * Ответ — **бинарный** (`application/octet-stream`), не JSON: вложения идут
   * бинарно (base64 раздувал бы 100 МиБ до 133 МиБ). Размер файла известен
   * **до** чтения тела — он едет в `content-length`/`x-synth-size`, поэтому
   * файл больше потолка отбрасывается **без** чтения тела.
   *
   * Повтор при **транспортной** ошибке — один (как у прочих FS-операций):
   * исполнитель мог перезапуститься с другим составом пула. Отказ по
   * существу операции (`too_large`/`not_found`/…) повтором **не**
   * сопровождается — это ответ исполнителя, а не сбой связи.
   */
  private async _fsDownload(path: string, maxBytes: number): Promise<Buffer> {
    const url = await this._fsTarget();
    try {
      return await this._fsDownloadCall(url, path, maxBytes);
    } catch (err) {
      const core = await loadCore();
      if (core.isFsPathError(err) || core.isExecutionFsUnavailableError(err)) throw err;
      this._fsAddress = undefined;
      this._invalidateInventory();
      const retryUrl = await this._fsTarget();
      return await this._fsDownloadCall(retryUrl, path, maxBytes);
    }
  }

  /**
   * Публикация байтов в файл на исполнителе (`PUT /fs/upload`, протокол 7).
   *
   * Тело — **сырые байты** (`application/octet-stream`), параметры — в query
   * (путь может содержать `/` и не-ASCII ⇒ URL-encoded).
   *
   * Повтор при **транспортной** ошибке — один (как у прочих FS-операций):
   * исполнитель мог перезапуститься с другим составом пула. Отказ по
   * существу операции (`exists`/`permission`/…) повтором **не**
   * сопровождается — это ответ исполнителя, а не сбой связи.
   *
   * Повтор после **обрыва на середине** может прийти на уже опубликованный
   * файл: при `ifExists: 'fail'` исполнитель ответит `exists` — вызывающий
   * сверяет содержимое и считает операцию выполненной (идемпотентность).
   */
  private async _fsUpload(
    path: string,
    bytes: Buffer,
    opts?: FsUploadOptions,
  ): Promise<void> {
    const url = await this._fsTarget();
    try {
      await this._fsUploadCall(url, path, bytes, opts);
    } catch (err) {
      const core = await loadCore();
      if (core.isFsPathError(err) || core.isExecutionFsUnavailableError(err)) throw err;
      this._fsAddress = undefined;
      this._invalidateInventory();
      const retryUrl = await this._fsTarget();
      await this._fsUploadCall(retryUrl, path, bytes, opts);
    }
  }

  /** Один запрос публикации байтов к конкретному адресу. */
  private async _fsUploadCall(
    url: string,
    path: string,
    bytes: Buffer,
    opts?: FsUploadOptions,
  ): Promise<void> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);
    timer.unref?.();

    const params = new URLSearchParams({ path });
    if (opts?.ifExists) params.set('ifExists', opts.ifExists);

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${url}/fs/upload?${params.toString()}`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: `Bearer ${this._token}`,
        },
        body: bytes,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (err) {
      throw new ConnectionFailure(err);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      let parsed: unknown = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      const errorBody = (parsed as { error?: ExecErrorBody } | null)?.error;
      throw await this._toFsError(errorBody, response.status, path);
    }
  }

  /**
   * Один бинарный FS-запрос к конкретному адресу: HTTP + разбор ответа.
   */
  private async _fsDownloadCall(
    url: string,
    path: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);
    timer.unref?.();

    let response: Response;
    try {
      response = await fetchImpl(`${url}/fs/download`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this._token}`,
        },
        body: JSON.stringify({ path, maxBytes }),
        signal: controller.signal,
      });
    } catch (err) {
      throw new ConnectionFailure(err);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      // Ошибка — JSON, как у прочих FS-роутов: причина разбирается по
      // `reason`, а не по тексту.
      let parsed: unknown = null;
      try {
        const text = await response.text();
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      const errorBody = (parsed as { error?: ExecErrorBody } | null)?.error;
      throw await this._toFsError(errorBody, response.status, path);
    }

    // Размер известен **до** чтения тела: файл больше потолка отбрасываем
    // сейчас — тело не читаем вовсе.
    const declared = downloadDeclaredSize(response);
    if (declared !== null && declared > maxBytes) {
      const core = await loadCore();
      throw new core.FsPathError(
        'too_large',
        path,
        `файл больше лимита: ${declared} байт (лимит ${maxBytes} байт)`,
      );
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      const core = await loadCore();
      throw new core.FsPathError(
        'too_large',
        path,
        `файл больше лимита: ${buffer.length} байт (лимит ${maxBytes} байт)`,
      );
    }
    return buffer;
  }
  /**
   * Выбрать адрес пула, умеющий FS-операции.
   *
   * Ни одного такого адреса → `ExecutionFsUnavailableError` (fail-closed):
   * файловые тулы в remote-режиме не читают ФС control plane.
   */
  private async _selectFsAddress(): Promise<string> {
    const inventory = await this._ensureInventory();
    for (const [url, entry] of inventory) {
      if (entry.reachable && entry.fs) {
        this._fsAddress = url;
        return url;
      }
    }
    this._fsAddress = undefined;
    const core = await loadCore();
    throw new core.ExecutionFsUnavailableError();
  }

  /** Один FS-запрос к конкретному адресу: HTTP + разбор ответа. */
  private async _fsCall<T>(
    url: string,
    op: FsOp,
    path: string,
    extra?: Record<string, unknown>,
  ): Promise<T> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this._timeoutMs);
    timer.unref?.();

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${url}/fs/${op}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this._token}`,
        },
        // Путь абсолютный (резолвит вызывающий тул от `workingDir`) — «cwd» на
        // проводе нужен только для относительных путей.
        body: JSON.stringify({ path, ...(extra ?? {}) }),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (err) {
      throw new ConnectionFailure(err);
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      throw new Error('исполнитель вернул невалидный ответ');
    }

    if (!response.ok) {
      const errorBody = (parsed as { error?: ExecErrorBody } | null)?.error;
      throw await this._toFsError(errorBody, response.status, path);
    }
    return parsed as T;
  }

  /** Ошибка FS на проводе → `FsPathError` (по причине, без разбора текста). */
  private async _toFsError(
    errorBody: ExecErrorBody | undefined,
    status: number,
    path: string,
  ): Promise<unknown> {
    const reason = errorBody?.reason;
    const code = mapFsReasonToCode(reason);
    if (code) {
      const core = await loadCore();
      return new core.FsPathError(code, path, errorBody?.message ?? path);
    }
    // Причина не распознана (сбой исполнителя, лимит, таймаут) — это не
    // «путь не найден»: обычная ошибка, её можно повторить.
    return new Error(
      errorBody?.message ?? `исполнитель ответил статусом ${status} на FS-запрос`,
    );
  }

  /** Сбросить снимок инвентаря (следующая выборка — свежая). */
  private _invalidateInventory(): void {
    this._inventory = undefined;
    this._inventoryAt = 0;
  }

  private async _execute(req: ExecRequest): Promise<ExecResult> {
    if (this._urls.length === 0) {
      return this._unreachable(new Error('не задано ни одного адреса исполнителя'), req);
    }

    const requires = req.requires ?? [];
    // ADR-077 (протокол 4): доставка секретов — только исполнителю, который
    // их понимает; иначе команда выполнилась бы «без ключа» (тихий сбой
    // аутентификации). Старый исполнитель → fail-closed (см. `_executeWithRequirements`).
    const needsSecrets = (req.secrets?.length ?? 0) > 0;
    // PROP-124 §2: секрет в режиме `agent` требует ещё и `features.sshAgent`
    // (протокол 6) — иначе исполнитель материализует ключ файлом, а вызов
    // ожидает `SSH_AUTH_SOCK`.
    const needsAgent = (req.secrets ?? []).some((secret) => secret.mode === 'agent');
    if (requires.length > 0 || needsSecrets) {
      return this._executeWithRequirements(req, requires, needsSecrets, needsAgent);
    }

    const start = this._cursor;
    this._cursor = (this._cursor + 1) % this._urls.length;

    let lastCause: unknown;
    for (let i = 0; i < this._urls.length; i += 1) {
      const url = this._urls[(start + i) % this._urls.length] as string;
      try {
        return await this._call(url, req);
      } catch (err) {
        if (err instanceof ConnectionFailure) {
          // Ошибка соединения — следующий адрес (команда не выполнялась).
          lastCause = err.cause;
          continue;
        }
        throw err;
      }
    }
    return this._unreachable(lastCause, req);
  }

  /**
   * ADR-077: маршрутизация команды по бинарным требованиям **и** по поддержке
   * секретов вызова.
   *
   * Команда уходит в адрес, чей инвентарь покрывает **все** требуемые
   * бинари. Адреса, не ответившие на `/capabilities`, не участвуют (состав
   * неизвестен — fail-closed). Если подходящего адреса нет:
   *
   * - ни один адрес не ответил — поведение по `failMode` (пул недоступен);
   * - пул ответил, но нужной программы нет ни у кого — ошибка
   *   `dependency_missing` (различимая причина: слой доступности превращает
   *   её в `unavailable(dependency)`);
   * - секреты вызова нужны, а никто их не принимает — ошибка `ESECRETS`
   *   («нужен протокол 4»): выполнять команду без ключа нельзя;
   * - секрет в режиме `agent` нужен, а `features.sshAgent` нет ни у кого —
   *   тоже `ESECRETS`: без поддержки агента ключ уехал бы файлом, а вызов
   *   ждал бы `SSH_AUTH_SOCK` (тихо ехать «не как заказано» нельзя).
   */
  private async _executeWithRequirements(
    req: ExecRequest,
    requires: string[],
    needsSecrets = false,
    needsAgent = false,
  ): Promise<ExecResult> {
    const inventory = await this._ensureInventory();
    const start = this._cursor;
    this._cursor = (this._cursor + 1) % this._urls.length;

    const candidates: string[] = [];
    for (let i = 0; i < this._urls.length; i += 1) {
      const url = this._urls[(start + i) % this._urls.length] as string;
      const entry = inventory.get(url);
      if (!entry || !entry.reachable) continue;
      if (needsSecrets && !entry.secrets) continue;
      if (needsAgent && !entry.sshAgent) continue;
      if (!requires.every((bin) => entry.binaries.has(bin))) continue;
      candidates.push(url);
    }

    if (candidates.length === 0) {
      const reachable = [...inventory.values()].filter((entry) => entry.reachable);
      if (reachable.length === 0) {
        // Пул целиком недоступен — как при обычной недоступности адресов.
        return this._unreachable(
          new Error('исполнители не ответили на /capabilities'),
          req,
        );
      }
      if (needsSecrets && !reachable.some((entry) => entry.secrets)) {
        // Код отказа — из core (источник истины для обеих сторон).
        const core = await loadCore();
        throw await buildExecutionError({
          reason: 'spawn_failed',
          code: core.EXECUTION_SECRETS_UNSUPPORTED_CODE,
          message:
            `исполнитель не поддерживает доставку секретов: ` +
            `нужен протокол ${EXECUTOR_PROTOCOL_SECRETS}`,
        });
      }
      if (needsAgent && !reachable.some((entry) => entry.sshAgent)) {
        // Агентный режим секрета (PROP-124 §2) — нужен `features.sshAgent`
        // (протокол 6): без него ключ ушёл бы файлом, а вызов ждёт агента.
        const core = await loadCore();
        throw await buildExecutionError({
          reason: 'spawn_failed',
          code: core.EXECUTION_SECRETS_UNSUPPORTED_CODE,
          message:
            `исполнитель не поддерживает агентный режим секрета вызова: ` +
            `нужен протокол ${EXECUTOR_PROTOCOL_SSH_AGENT} / features.sshAgent`,
        });
      }
      throw await buildExecutionError({
        reason: 'dependency_missing',
        code: 'EDEPENDENCY',
        message: `необходимый бинарь недоступен в пуле: ${describeMissing(requires, inventory)}`,
      });
    }

    let lastCause: unknown;
    for (const url of candidates) {
      try {
        return await this._call(url, req);
      } catch (err) {
        if (err instanceof ConnectionFailure) {
          // Адрес не отвечает — пробуем следующего кандидата (команда не выполнялась).
          lastCause = err.cause;
          continue;
        }
        throw err;
      }
    }
    return this._unreachable(lastCause, req);
  }

  /**
   * Адреса-кандидаты для фонового запуска (ADR-077, шаг 7c).
   *
   * Механизм — **тот же**, что у `execute`: по `requires` выбирается адрес,
   * чей инвентарь покрывает требуемые бинари; адрес без нужного бинаря и адрес,
   * не ответивший на `/capabilities`, в кандидаты не попадают (fail-closed).
   * Дополнительное условие — адрес должен уметь фоновые процессы
   * (`features.background` / протокол v3): старый исполнитель `/exec/spawn`
   * не знает.
   *
   * Секреты вызова в фоне (PROP-124 §7) — ещё одно условие: адрес должен
   * объявлять `features.secretsSpawn`, а для агентного режима (`mode:'agent'`)
   * — ещё и `features.sshAgent`. Нет признака — адрес не выбирается (тихого
   * фоллбека нет).
   */
  private async _backgroundCandidates(
    requires: string[],
    needsSecrets = false,
    needsAgent = false,
  ): Promise<string[]> {
    const inventory = await this._ensureInventory();
    const start = this._cursor;
    this._cursor = (this._cursor + 1) % this._urls.length;

    const candidates: string[] = [];
    for (let i = 0; i < this._urls.length; i += 1) {
      const url = this._urls[(start + i) % this._urls.length] as string;
      const entry = inventory.get(url);
      if (!entry || !entry.reachable) continue;
      if (!entry.background) continue;
      if (needsSecrets && !entry.secretsSpawn) continue;
      if (needsAgent && !entry.sshAgent) continue;
      if (!requires.every((bin) => entry.binaries.has(bin))) continue;
      candidates.push(url);
    }
    return candidates;
  }

  /**
   * Отказать в фоновом запуске: различаем причины.
   *
   * - пул целиком недоступен → `EUNREACHABLE` (сеть недоступна);
   * - исполнитель не умеет фоновые процессы (протокол < 3) → `EBACKGROUND`
   *   (core превращает это в `background_unsupported`);
   * - исполнитель не принимает секреты вызова в фоне (нет
   *   `features.secretsSpawn`) или агентный режим (нет `features.sshAgent`) →
   *   `ESECRETS` (выполнять процесс без ключа нельзя);
   * - нужной программы нет ни у кого → `dependency_missing`/`EDEPENDENCY`.
   */
  private async _backgroundSelectionError(
    requires: string[],
    needsSecrets = false,
    needsAgent = false,
  ): Promise<import('@itphx/synth-core').ExecutionError> {
    const inventory = await this._ensureInventory();
    const reachable = [...inventory.values()].filter((entry) => entry.reachable);
    if (reachable.length === 0) {
      return buildExecutionError({
        reason: 'spawn_failed',
        code: 'EUNREACHABLE',
        message: 'исполнитель недоступен: исполнители не ответили на /capabilities',
      });
    }
    if (needsSecrets && !reachable.some((entry) => entry.secretsSpawn)) {
      // Код отказа — из core (источник истины для обеих сторон).
      const core = await loadCore();
      return buildExecutionError({
        reason: 'spawn_failed',
        code: core.EXECUTION_SECRETS_UNSUPPORTED_CODE,
        message:
          `исполнитель не принимает секреты вызова в фоновом запуске ` +
          `(нужен признак features.secretsSpawn)`,
      });
    }
    if (needsAgent && !reachable.some((entry) => entry.sshAgent)) {
      const core = await loadCore();
      return buildExecutionError({
        reason: 'spawn_failed',
        code: core.EXECUTION_SECRETS_UNSUPPORTED_CODE,
        message:
          `исполнитель не поддерживает агентный режим секрета вызова ` +
          `(нужен признак features.sshAgent)`,
      });
    }
    if (reachable.every((entry) => !entry.background)) {
      // Код отказа — из core (источник истины для обеих сторон): core превращает
      // его в `background_unsupported`.
      const core = await loadCore();
      return buildExecutionError({
        reason: 'spawn_failed',
        code: core.EXECUTION_BACKGROUND_UNSUPPORTED_CODE,
        message:
          `исполнитель не поддерживает фоновые процессы ` +
          `(нужен протокол ${EXECUTOR_PROTOCOL_VERSION} / features.background)`,
      });
    }
    return buildExecutionError({
      reason: 'dependency_missing',
      code: 'EDEPENDENCY',
      message: `необходимый бинарь недоступен в пуле: ${describeMissing(requires, inventory)}`,
    });
  }

  /** Запуск фонового процесса на конкретном адресе (`POST /exec/spawn`). */
  private async _spawnBackground(
    url: string,
    req: ExecRequest,
    retimeAvailable = false,
  ): Promise<ExecBackgroundProcess> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const timeoutController = new AbortController();
    const timeoutMs = this._effectiveTimeout(req.timeoutMs);
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref?.();

    const body: SpawnExecRequest = {
      command: req.command,
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.env !== undefined ? { env: req.env } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.requires !== undefined && req.requires.length > 0
        ? { requires: [...req.requires] }
        : {}),
      // PROP-124 §7: секреты вызова в фоне — телом запроса (значение, а не
      // путь: путь control plane в контейнере исполнителя не существует).
      ...(req.secrets && req.secrets.length > 0 ? { secrets: req.secrets } : {}),
    };

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${url}/exec/spawn`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this._token}`,
        },
        body: JSON.stringify(body),
        signal: timeoutController.signal,
      });
      text = await response.text();
    } catch (err) {
      if (timeoutController.signal.aborted) {
        throw await buildExecutionError({
          reason: 'timeout',
          code: 'ETIMEDOUT',
          message: `превышен таймаут запроса к исполнителю (${timeoutMs} мс)`,
        });
      }
      throw new ConnectionFailure(err);
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      throw await buildExecutionError({
        reason: 'spawn_failed',
        code: 'EBADRESPONSE',
        message: 'исполнитель вернул невалидный ответ',
      });
    }

    if (!response.ok) {
      const errorBody = (parsed as { error?: ExecErrorBody } | null)?.error;
      if (!errorBody) {
        throw await buildExecutionError({
          reason: 'spawn_failed',
          code: 'EBADRESPONSE',
          message: `исполнитель вернул ошибку без описания (HTTP ${response.status})`,
        });
      }
      // Текст исполнителя сохраняется дословно (его видит модель).
      throw await this._toExecutionError(errorBody);
    }

    const ok = parsed as SpawnExecResponse | null;
    const processId = ok?.processId;
    if (typeof processId !== 'string' || processId.length === 0) {
      throw await buildExecutionError({
        reason: 'spawn_failed',
        code: 'EBADRESPONSE',
        message: 'исполнитель не вернул идентификатор фонового процесса',
      });
    }
    return new RemoteBackgroundProcess({
      url,
      token: this._token,
      fetchImpl,
      processId,
      ...(typeof ok?.pid === 'number' ? { pid: ok.pid } : {}),
      // Метод `retime` появляется **только** если исполнитель объявил
      // `features.backgroundRetime` (протокол 10): контракт порта — «нет
      // метода — не умеет», а не «есть, но падает».
      retime: retimeAvailable,
    });
  }

  /** Все адреса недоступны — поведение по `failMode` (фоновый запуск). */
  private async _unreachableBackground(
    cause: unknown,
    req: ExecRequest,
  ): Promise<ExecBackgroundProcess> {
    if (this._failMode === 'inline-fallback') {
      // Явная настройка оператора: процесс выполняется в процессе control plane
      // (та же оговорка, что у `execute` — про `cwd` и containment).
      const core = await loadCore();
      return new core.InlineExecutionPort().spawnBackground(req);
    }
    const message = `исполнитель недоступен: ${describeCause(cause)}`;
    throw await buildExecutionError({
      reason: 'spawn_failed',
      code: 'EUNREACHABLE',
      message,
    });
  }

  /**
   * Инвентарь пула — карта «адрес → состав» (ADR-077).
   *
   * Обновление **ленивое**: перед `probe`/маршрутизацией, если инвентарь
   * просрочен (TTL). Не ответивший адрес помечается недоступным — это не
   * фатально, пока есть другие.
   */
  private async _ensureInventory(): Promise<Map<string, PoolEntry>> {
    const now = Date.now();
    if (this._inventory && now - this._inventoryAt < REMOTE_CAPABILITIES_TTL_MS) {
      return this._inventory;
    }
    this._inventoryPromise ??= this._refreshInventory();
    try {
      return await this._inventoryPromise;
    } finally {
      this._inventoryPromise = undefined;
    }
  }

  /** Опросить `GET /capabilities` у всех адресов и собрать инвентарь. */
  private async _refreshInventory(): Promise<Map<string, PoolEntry>> {
    const entries = await Promise.all(
      this._urls.map((url) => this._fetchCapabilities(url)),
    );
    const inventory = new Map<string, PoolEntry>();
    this._urls.forEach((url, index) => {
      inventory.set(url, entries[index] ?? unreachableEntry());
    });
    this._inventory = inventory;
    this._inventoryAt = Date.now();
    // Признак «пул умеет PTY» — по этому снимку: хотя бы один ответивший
    // адрес объявил `features.pty` при протоколе ≥ 8.
    this._ptySupported = [...inventory.values()].some((entry) => entry.reachable && entry.pty);
    return inventory;
  }

  /** Состав одного адреса (`GET /capabilities`); ошибка — адрес недоступен. */
  private async _fetchCapabilities(url: string): Promise<PoolEntry> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_CAPABILITIES_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetchImpl(`${url}/capabilities`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this._token}` },
        signal: controller.signal,
      });
      if (!response.ok) return unreachableEntry();
      const body = (await response.json()) as {
        toolchain?: Record<string, unknown>;
        protocol?: number;
        features?: {
          background?: boolean;
          secrets?: boolean;
          sshAgent?: boolean;
          secretsSpawn?: boolean;
          fs?: boolean;
          pty?: boolean;
          backgroundRetime?: boolean;
        };
        limits?: { timeoutMs?: unknown; maxOutputBytes?: unknown };
      } | null;
      const toolchain = body?.toolchain;
      const binaries = new Set<string>();
      if (toolchain && typeof toolchain === 'object') {
        for (const key of Object.keys(toolchain)) binaries.add(key);
      }
      const protocol = typeof body?.protocol === 'number' ? body.protocol : 0;
      // Фоновые процессы — протокол v3 (`/exec/spawn` и далее). Признак
      // `features.background` — аддитивный: исполнитель может объявить его
      // явно, но и версия протокола ≥ 3 уже означает поддержку.
      const background = body?.features?.background === true || protocol >= EXECUTOR_PROTOCOL_BACKGROUND;
      // Секреты вызова — протокол v4 (`secrets[]` в `POST /exec`).
      const secrets = body?.features?.secrets === true || protocol >= EXECUTOR_PROTOCOL_SECRETS;
      // Агентный режим секрета — протокол v6 (`mode: 'agent'`, PROP-124 §2):
      // эфемерный `ssh-agent` вместо файла в `GIT_SSH_COMMAND`.
      const sshAgent = body?.features?.sshAgent === true || protocol >= EXECUTOR_PROTOCOL_SSH_AGENT;
      // Секреты вызова в **фоновом** запуске (`features.secretsSpawn`, протокол
      // v6, PROP-124 §7): признак **явный** — фоллбэка по версии протокола
      // нет (иначе старый исполнитель протокола 6 был бы выбран, а секреты в
      // фоне он не понимает).
      const secretsSpawn = body?.features?.secretsSpawn === true;
      // FS-операции (`features.fs`, протокол 7, PROP-135): признак **явный** —
      // фоллбэка по версии протокола нет (старый исполнитель протокола 6 FS
      // не умеет, и выбирать его для файловых тулов нельзя).
      const fs = body?.features?.fs === true;
      // PTY-сессии (протокол 8, Ф2a): признак **явный** (`features.pty`) и
      // версия протокола ≥ 8. Исполнитель протокола ≤ 7 терминалы не умеет —
      // такой адрес в кандидаты на терминал не попадает (fail-closed).
      const pty = body?.features?.pty === true && protocol >= EXECUTOR_PROTOCOL_PTY;
      // Переустановка таймаута фонового процесса (`features.backgroundRetime`,
      // протокол 10) — признак **явный**: фоллбэка по версии протокола нет.
      // Без него у хэндла нет метода `retime`, и перевод в фон отклоняется:
      // молча оставить foreground-срок нельзя (процесс умер бы в фоне).
      const backgroundRetime = body?.features?.backgroundRetime === true;
      // Лимиты исполнителя (`limits`) — аддитивное поле: у старого
      // исполнителя его нет, тогда разбор терпимый (значение `undefined`).
      const limits = parseExecutorLimits(body?.limits);
      return {
        reachable: true,
        binaries,
        protocol,
        background,
        secrets,
        sshAgent,
        secretsSpawn,
        fs,
        pty,
        backgroundRetime,
        ...(limits ? { limits } : {}),
      };
    } catch {
      // Адрес не ответил — состав неизвестен (в маршрутизации не участвует).
      return unreachableEntry();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Один вызов исполнителя: HTTP-запрос + разбор ответа. */
  private async _call(url: string, req: ExecRequest): Promise<ExecResult> {
    const fetchImpl = await resolveFetch(this._fetchImpl);
    const timeoutController = new AbortController();
    const timeoutMs = this._effectiveTimeout(req.timeoutMs);
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    timer.unref?.();

    const signals: AbortSignal[] = [timeoutController.signal];
    if (req.signal) signals.push(req.signal);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : timeoutController.signal;

    const body: ExecRequestBody = {
      command: req.command,
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.env !== undefined ? { env: req.env } : {}),
      ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      ...(req.maxOutputBytes !== undefined ? { maxOutputBytes: req.maxOutputBytes } : {}),
      // ADR-077 (протокол 4): секреты вызова — телом запроса (значение, а не
      // путь: путь control plane в контейнере исполнителя не существует).
      ...(req.secrets && req.secrets.length > 0 ? { secrets: req.secrets } : {}),
    };

    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${url}/exec`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this._token}`,
        },
        body: JSON.stringify(body),
        signal,
      });
      text = await response.text();
    } catch (err) {
      if (req.signal?.aborted) {
        throw await buildExecutionError({
          reason: 'aborted',
          message: 'выполнение команды отменено',
        });
      }
      if (timeoutController.signal.aborted) {
        throw await buildExecutionError({
          reason: 'timeout',
          code: 'ETIMEDOUT',
          message: `превышен таймаут запроса к исполнителю (${timeoutMs} мс)`,
        });
      }
      throw new ConnectionFailure(err);
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      throw await buildExecutionError({
        reason: 'spawn_failed',
        code: 'EBADRESPONSE',
        message: 'исполнитель вернул невалидный ответ',
      });
    }

    if (response.ok) {
      const ok = parsed as ExecSuccessBody | null;
      return {
        stdout: ok?.stdout ?? '',
        stderr: ok?.stderr ?? '',
        exitCode: ok?.exitCode ?? 0,
        truncated: ok?.truncated ?? false,
        durationMs: ok?.durationMs ?? 0,
      };
    }

    const errorBody = (parsed as { error?: ExecErrorBody } | null)?.error;
    if (!errorBody) {
      throw await buildExecutionError({
        reason: 'spawn_failed',
        code: 'EBADRESPONSE',
        message: `исполнитель вернул ошибку без описания (HTTP ${response.status})`,
      });
    }
    throw await this._toExecutionError(errorBody);
  }

  /** Ошибка провода → `ExecutionError` (те же поля, что у inline). */
  private async _toExecutionError(body: ExecErrorBody): Promise<import('@itphx/synth-core').ExecutionError> {
    return wireExecutionError(body);
  }

  /** Все адреса недоступны — поведение по `failMode`. */
  private async _unreachable(cause: unknown, req: ExecRequest): Promise<ExecResult> {
    if (this._failMode === 'inline-fallback') {
      // Явная настройка оператора: исполнение в процессе (как inline-режим).
      const core = await loadCore();
      return new core.InlineExecutionPort().execute(req);
    }
    const message = `исполнитель недоступен: ${describeCause(cause)}`;
    throw await buildExecutionError({
      reason: 'spawn_failed',
      code: 'EUNREACHABLE',
      message,
    });
  }

  /** Таймаут HTTP-запроса: не меньше заданного и не меньше таймаута команды. */
  private _effectiveTimeout(commandTimeoutMs: number | undefined): number {
    if (commandTimeoutMs === undefined) return this._timeoutMs;
    return Math.max(this._timeoutMs, commandTimeoutMs + REMOTE_TIMEOUT_GRACE_MS);
  }

  /** Занять слот (лимит одновременных вызовов). */
  private async _acquire(): Promise<void> {
    if (this._active < this._concurrency) {
      this._active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this._waiting.push(resolve);
    });
  }

  /** Освободить слот (передав его ожидающему, если есть). */
  private _release(): void {
    const next = this._waiting.shift();
    if (next) {
      next();
      return;
    }
    this._active -= 1;
  }
}

/** Текст причины недоступности (без токена и внутренних деталей). */
function describeCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code ? `${code} (${cause.message})` : cause.message;
  }
  if (typeof cause === 'string') return cause;
  return 'причина неизвестна';
}

/** Ответ исполнителя на `POST /mcp/call` (поля аддитивные). */
interface BrowserCallResponse {
  content?: unknown;
  isError?: unknown;
  attachments?: unknown;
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

/**
 * Причина на проводе → машинный код ошибки FS-операции.
 *
 * `null` — причина не FS-ошибка (сбой исполнителя, лимит, таймаут): такие
 * ответы не превращаются в «путь не найден» — иначе вызывающий получил бы
 * неверную причину.
 */
function mapFsReasonToCode(reason: string | undefined): FsErrorCode | undefined {
  switch (reason) {
    case 'not_found':
      return 'not_found';
    case 'not_directory':
      return 'not_directory';
    case 'permission':
      return 'permission';
    case 'unresolvable':
      return 'unresolvable';
    case 'too_large':
      return 'too_large';
    case 'exists':
      // Цель занята (публикация байтов) — это не «путь не найден»:
      // вызывающий различает «занято» и «нет такого пути».
      return 'exists';
    case 'invalid_request':
      return 'invalid';
    case 'unauthorized':
      return 'permission';
    case 'cwd_outside_workspace':
      return 'invalid';
    default:
      return undefined;
  }
}

/**
 * Размер бинарного ответа `/fs/download`, объявленный **заголовками**.
 *
 * `x-synth-size` — наш собственный заголовок (размер файла, известный до
 * чтения), `content-length` — стандартный. Берём **больший** из известных:
 * файл не должен быть прочитан целиком, если он заведомо больше потолка.
 *
 * `null` — размер неизвестен (заголовков нет — например, chunked-ответ):
 * тогда файл читается и проверяется по факту.
 */
function downloadDeclaredSize(response: Response): number | null {
  const candidates: number[] = [];
  for (const header of [response.headers.get('x-synth-size'), response.headers.get('content-length')]) {
    if (header === null) continue;
    const value = Number(header);
    if (Number.isInteger(value) && value >= 0) candidates.push(value);
  }
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

/** Запись инвентаря для адреса, не ответившего на `/capabilities`. */
function unreachableEntry(): PoolEntry {
  return {
    reachable: false,
    binaries: new Set(),
    protocol: 0,
    background: false,
    secrets: false,
    sshAgent: false,
    secretsSpawn: false,
    fs: false,
    pty: false,
    backgroundRetime: false,
  };
}

/**
 * Разбор лимитов исполнителя (`limits` в `/capabilities`).
 *
 * Поле **аддитивное**: у старого исполнителя его нет — тогда разбор
 * терпимый (результат `undefined`), и клиент работает как прежде. Нечисловое
 * или неположительное значение тоже игнорируется: «тихий» неверный лимит
 * хуже отсутствия лимита.
 */
function parseExecutorLimits(raw: unknown): ExecutorLimits | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as { timeoutMs?: unknown; maxOutputBytes?: unknown };
  const timeoutMs = record.timeoutMs;
  const maxOutputBytes = record.maxOutputBytes;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  if (
    typeof maxOutputBytes !== 'number' ||
    !Number.isFinite(maxOutputBytes) ||
    maxOutputBytes <= 0
  ) {
    return undefined;
  }
  return { timeoutMs, maxOutputBytes };
}

/** Терминальный статус фонового процесса (процесс завершился). */
function isTerminalBackgroundStatus(status: BackgroundProcessStatus): boolean {
  return status === 'exited' || status === 'failed' || status === 'killed';
}

/**
 * Ожидание с прерыванием (ADR-077, шаг 7c).
 *
 * `interrupt()` завершает **текущие** ожидания немедленно: `stop()` должен
 * разбудить опрос состояния, чтобы терминальный статус увидели сразу, а не
 * через полный интервал. После прерывания следующие ожидания снова полные
 * (иначе опрос «пел бы» вхолостую).
 *
 * Таймер ожидания **не** `unref`-ится: класс используется только
 * `RemoteBackgroundProcess` (опрос состояния и журнала фонового процесса), и
 * пока наблюдение активно, ожидание обязано держать event loop. Иначе в
 * потребителе без другой ref'нутой работы (CLI-скрипт, короткий smoke-тест)
 * Node завершает процесс с «unsettled top-level await» — поток вывода
 * `bg.output` не доходит до конца, и контракт порта работает только внутри
 * долгоживущего HTTP-сервера.
 */
class InterruptibleWait {
  private _waiters: Array<() => void> = [];

  /** Ожидание не дольше `ms` (или до прерывания). */
  wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const state: { timer?: NodeJS.Timeout } = {};
      const wake = (): void => {
        if (state.timer) clearTimeout(state.timer);
        this._waiters = this._waiters.filter((item) => item !== wake);
        resolve();
      };
      state.timer = setTimeout(wake, ms);
      this._waiters.push(wake);
    });
  }

  /** Завершить все текущие ожидания. */
  interrupt(): void {
    const waiters = this._waiters;
    this._waiters = [];
    for (const wake of waiters) wake();
  }
}

/**
 * Хэндл фонового процесса на удалённом исполнителе (ADR-077, шаг 7c).
 *
 * Процесс живёт **на исполнителе**; control plane наблюдает его опросом:
 * журнал — `GET /exec/:processId/logs` (каждые 300 мс, отрезки по смещениям),
 * состояние — `GET /exec/:processId` (каждые 500 мс) до терминального статуса.
 * Каждый запрос опроса несёт прикладной `AbortSignal` с таймаутом
 * `REMOTE_BACKGROUND_POLL_TIMEOUT_MS`. Стриминга на проводе нет, поэтому
 * поток вывода собирается из отрезков.
 *
 * Оговорка: журнал дублируется — он лежит на исполнителе (до `prune`) и
 * одновременно пишется в control plane через `BlobStore` (реестр фоновых
 * прогонов, ADR-111).
 */
class RemoteBackgroundProcess implements ExecBackgroundProcess {
  readonly processId: string;
  readonly pid: number | undefined;
  readonly output: AsyncIterable<ExecBackgroundChunk>;
  readonly exited: Promise<ExecBackgroundExit>;
  /**
   * Перестановка таймаута процесса (протокол 10) — метода нет, если
   * исполнитель не объявил `features.backgroundRetime`: контракт порта
   * «нет метода — не умеет».
   */
  retime?: (timeoutMs: number) => Promise<void>;

  private readonly _url: string;
  private readonly _token: string;
  private readonly _fetchImpl: ExecutorFetch;
  private readonly _wait = new InterruptibleWait();
  /** Промис остановки (best-effort) — перед первым опросом ждём его. */
  private _stopPromise: Promise<void> | undefined;
  private _stopped = false;

  constructor(opts: {
    url: string;
    token: string;
    fetchImpl: ExecutorFetch;
    processId: string;
    pid?: number;
    /** Исполнитель объявил `features.backgroundRetime` (протокол 10). */
    retime?: boolean;
  }) {
    this._url = opts.url;
    this._token = opts.token;
    this._fetchImpl = opts.fetchImpl;
    this.processId = opts.processId;
    this.pid = opts.pid;
    this.output = { [Symbol.asyncIterator]: () => this._pollLogs() };
    this.exited = this._pollStatus();
    // Метод появляется только при признаке: иначе `retime` остаётся
    // `undefined` (не «есть, но падает»).
    if (opts.retime === true) {
      this.retime = (timeoutMs: number) => this._retime(timeoutMs);
    }
  }

  /**
   * Остановить процесс (по умолчанию — SIGTERM).
   *
   * Best-effort: сетевая ошибка, неизвестный процесс или уже завершённый
   * процесс — не бросаем (контракт порта: `stop()` не бросает). Повторный
   * вызов — no-op.
   */
  stop(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this._stopped) return;
    this._stopped = true;
    // Опрос состояния просыпается сразу — терминальный статус увидим раньше.
    this._wait.interrupt();
    this._stopPromise = this._stop(signal);
  }

  /** Запрос остановки на исполнителе (`POST /exec/:processId/stop`). */
  private async _stop(signal: NodeJS.Signals): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_BACKGROUND_STOP_TIMEOUT_MS);
    timer.unref?.();
    try {
      await this._fetchImpl(`${this._url}/exec/${encodeURIComponent(this.processId)}/stop`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this._token}`,
        },
        body: JSON.stringify({ signal: executorStopSignal(signal) }),
        signal: controller.signal,
      });
    } catch {
      // Процесс уже завершён или исполнитель недоступен — останавливать нечем.
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Переставить таймаут процесса на исполнителе
   * (`POST /exec/:processId/timeout`, протокол 10).
   *
   * `0` — снять таймаут; `> 0` — отсчёт от момента вызова. Ошибка `404`
   * (`not_found`) — процесс уже завершился или останавливается: переставлять
   * нечему, это **no-op** (процесс всё равно уже не бежит). Прочие ошибки
   * провода — `ExecutionError` с существующим маппингом причин.
   */
  private async _retime(timeoutMs: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_BACKGROUND_STOP_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this._fetchImpl(
        `${this._url}/exec/${encodeURIComponent(this.processId)}/timeout`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this._token}`,
          },
          body: JSON.stringify({ timeoutMs }),
          signal: controller.signal,
        },
      );
      if (response.ok) return;
      // Процесс уже завершён/останавливается — переставлять нечего.
      if (response.status === 404) return;
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      const errorBody = (parsed as { error?: ExecErrorBody } | null)?.error;
      if (!errorBody) {
        throw await buildExecutionError({
          reason: 'spawn_failed',
          code: 'EBADRESPONSE',
          message: `исполнитель вернул ошибку без описания (HTTP ${response.status})`,
        });
      }
      throw await wireExecutionError(errorBody);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Опрос состояния до терминального статуса.
   *
   * Сеть/404 — состояние недоступно: промис резолвится с `exitCode: -1`, чтобы
   * хэндл **не висел** (иначе реестр ждал бы завершения процесса навсегда).
   */
  private async _pollStatus(): Promise<ExecBackgroundExit> {
    // Если процесс уже остановлен через `stop()`, сначала дожидаемся отправки
    // сигнала — иначе опрос увидел бы «running» раньше, чем сигнал доедет.
    if (this._stopPromise) await this._stopPromise;
    for (;;) {
      try {
        const body = await this._fetchStatus();
        if (isTerminalBackgroundStatus(body.status)) {
          return {
            exitCode: body.exitCode ?? null,
            signal: body.signal ?? null,
            durationMs: typeof body.durationMs === 'number' ? body.durationMs : 0,
          };
        }
      } catch {
        return { exitCode: -1, signal: null, durationMs: 0 };
      }
      await this._wait.wait(REMOTE_BACKGROUND_STATUS_POLL_MS);
    }
  }

  /** Снимок состояния фонового процесса. */
  private async _fetchStatus(): Promise<BackgroundStatusResponse> {
    const response = await this._fetchImpl(
      `${this._url}/exec/${encodeURIComponent(this.processId)}`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${this._token}` },
        signal: AbortSignal.timeout(REMOTE_BACKGROUND_POLL_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`исполнитель ответил статусом ${response.status}`);
    }
    return (await response.json()) as BackgroundStatusResponse;
  }

  /**
   * Опрос журнала: отрезки stdout/stderr по смещениям.
   *
   * Порядок внутри тика — сначала stdout, затем stderr. Поток завершается,
   * когда статус терминальный **и** оба потока дочитаны до конца (за тик не
   * пришло ни байта — файлы журнала уже финальны).
   */
  private async *_pollLogs(): AsyncGenerator<ExecBackgroundChunk> {
    let stdoutOffset = 0;
    let stderrOffset = 0;
    for (;;) {
      let body: BackgroundLogsResponse;
      try {
        body = await this._fetchLogs(stdoutOffset, stderrOffset);
      } catch {
        // Журнал недоступен — поток вывода заканчивается (процесс не «висит»).
        return;
      }
      const stdout = body.stdout;
      const stderr = body.stderr;
      if (stdout.nextOffset > stdout.offset) {
        stdoutOffset = stdout.nextOffset;
        yield { stream: 'stdout', data: stdout.content };
      }
      if (stderr.nextOffset > stderr.offset) {
        stderrOffset = stderr.nextOffset;
        yield { stream: 'stderr', data: stderr.content };
      }
      const drained = stdout.nextOffset <= stdout.offset && stderr.nextOffset <= stderr.offset;
      if (isTerminalBackgroundStatus(body.status) && drained) return;
      await this._wait.wait(REMOTE_BACKGROUND_LOG_POLL_MS);
    }
  }

  /** Отрезки журнала фонового процесса. */
  private async _fetchLogs(
    stdoutOffset: number,
    stderrOffset: number,
  ): Promise<BackgroundLogsResponse> {
    const query = `stdoutOffset=${stdoutOffset}&stderrOffset=${stderrOffset}`;
    const response = await this._fetchImpl(
      `${this._url}/exec/${encodeURIComponent(this.processId)}/logs?${query}`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${this._token}` },
        signal: AbortSignal.timeout(REMOTE_BACKGROUND_POLL_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`исполнитель ответил статусом ${response.status}`);
    }
    return (await response.json()) as BackgroundLogsResponse;
  }
}

/**
 * Описание отсутствующих требований по составу пула (ADR-077).
 *
 * Модель видит, **какой** бинарь отсутствует и **в скольких** адресах его
 * нет, — иначе ошибка «программа недоступна» неотличима от «исполнитель
 * упал».
 */
function describeMissing(
  requires: string[],
  inventory: Map<string, PoolEntry>,
): string {
  const entries = [...inventory.values()];
  const reachable = entries.filter((entry) => entry.reachable);
  const unreachable = entries.length - reachable.length;
  const parts = requires.map((bin) => {
    const missing = reachable.filter((entry) => !entry.binaries.has(bin)).length;
    return `${bin} отсутствует в ${missing} из ${reachable.length} доступных адресов`;
  });
  if (unreachable > 0) parts.push(`${unreachable} адресов не ответили`);
  return parts.join('; ');
}

/**
 * Фабрика удалённого порта исполнения.
 *
 * @param opts адреса/токен/лимиты/поведение при недоступности
 * @returns реализация `ExecutionPort` из core
 */
export function createRemoteExecutionPort(opts: RemoteExecutionPortOptions): ExecutionPort {
  return new RemoteExecutionPort(opts);
}

/** Версия wire-протокола, на которую рассчитан клиент. */
export const REMOTE_PROTOCOL_VERSION = EXECUTOR_PROTOCOL_VERSION;
