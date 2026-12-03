// Осиротевшие фоновые шелл-процессы (PROP-097 × ADR-150).
//
// Реестр фоновых прогонов при старте переводит `running` → `orphaned`
// (`BackgroundRunService.recoverOnStart`): отслеживать прогон больше нечем —
// хэндлы отмены жили в памяти прошлого процесса. Но **сам процесс** остался
// жить в ОС: он не получал сигнала, продолжает писать в лог и занимать порт.
// Здесь — добивание таких процессов по `pid` из записи реестра.
//
// Главная опасность — переиспользование PID: через сутки после рестарта тот же
// номер может принадлежать чужому процессу, и «убить по pid» означало бы убить
// постороннюю программу. Поэтому перед сигналом проверяется **идентичность**
// (`isOurs`): командная строка из `/proc/<pid>/cmdline` содержит первый токен
// записанной команды **и** время старта процесса (`/proc/<pid>/stat`, поле 22)
// не раньше `startedAt` минус допуск. Нет `/proc` (не Linux) — не убиваем
// вовсе (fail-safe) и предупреждаем один раз.
import { readFileSync } from 'node:fs';
import type { BackgroundRunRecord } from '@itphx/synth-shared';

/** Пауза между SIGTERM и SIGKILL, мс. */
export const ORPHAN_KILL_GRACE_MS = 2_000;

/** Допуск сравнения времени старта процесса с записью реестра, мс. */
export const ORPHAN_START_TOLERANCE_MS = 5_000;

/**
 * USER_HZ — тики `/proc/<pid>/stat` (поле 22). В Linux это 100 на всех
 * поддерживаемых архитектурах; из Node значение не прочитать.
 */
const CLK_TCK = 100;

export interface OrphanKillDeps {
  /** Жив ли PID (по умолчанию `process.kill(pid, 0)`). */
  isAlive?: (pid: number) => boolean;
  /** Идентичность: наш ли это процесс (по умолчанию — `/proc/<pid>/cmdline` + `/proc/<pid>/stat`). */
  isOurs?: (pid: number, record: { command?: string; startedAt: string }) => boolean;
  /** Послать сигнал (по умолчанию `process.kill`). */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Пауза между сигналами (по умолчанию `setTimeout`). */
  sleep?: (ms: number) => Promise<void>;
  /** Диагностика (по умолчанию `console.warn`). */
  warn?: (message: string) => void;
}

export interface OrphanKillResult {
  /** Процессов погашено (SIGTERM или SIGKILL). */
  killed: number;
  /** Пропущено: уже мёртв, PID переиспользован, `/proc` недоступен, ESRCH. */
  skipped: number;
  /** Ошибка сигнала (EPERM и прочее) — процесс остался жив. */
  failed: number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Жив ли PID: `EPERM` — процесс есть, но не наш (идентичность проверяет `isOurs`). */
function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Прочитать файл `/proc` как текст; любая ошибка — `null`. */
function readProcText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Чтение файла `/proc` (тестовый шов: на не-Linux и в тестах — подменяется). */
export type ProcReader = (path: string) => string | null;

/** Время загрузки системы (`btime` из `/proc/stat`), мс epoch. */
function bootTimeMs(readProc: ProcReader): number | null {
  const stat = readProc('/proc/stat');
  if (stat === null) return null;
  const match = /^btime\s+(\d+)$/m.exec(stat);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}

/**
 * Время старта процесса, мс epoch: `btime` + `starttime` (поле 22 `/proc/<pid>/stat`).
 *
 * Поле `comm` (2-е) может содержать пробелы и скобки, поэтому разбор идёт
 * после **последней** `)`: там начинается поле 3 (`state`), а `starttime` —
 * 22-е поле → индекс 19 в остатке.
 */
function processStartMs(pid: number, readProc: ProcReader): number | null {
  const stat = readProc(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  const raw = fields[19];
  if (!raw) return null;
  const ticks = Number(raw);
  if (!Number.isFinite(ticks)) return null;
  const boot = bootTimeMs(readProc);
  if (boot === null) return null;
  return boot + (ticks * 1000) / CLK_TCK;
}

/** Первый токен записанной команды (по нему сверяется `cmdline`). */
function firstCommandToken(command: string | undefined): string | null {
  if (!command) return null;
  const token = command.trim().split(/\s+/)[0];
  return token ? token : null;
}

/**
 * Идентичность по умолчанию: наш ли процесс занимает `pid`.
 *
 * `false` — не наш (или проверить нечем): убивать нельзя. `/proc` недоступен
 * (не Linux) — предупреждаем **один раз** и больше не пытаемся: молча
 * «убить по pid» здесь означало бы убить чужой процесс.
 *
 * `readProc` — шов для тестов (на не-Linux `/proc` нет, а поведение
 * fail-safe надо проверить).
 */
export function createDefaultIsOurs(
  warn: (message: string) => void,
  readProc: ProcReader = readProcText,
): NonNullable<OrphanKillDeps['isOurs']> {
  let warnedNoProc = false;
  // Доступность `/proc` проверяется один раз на инстанс проверки.
  let procAvailable: boolean | null = null;
  return (pid, record) => {
    if (procAvailable === null) procAvailable = readProc('/proc/stat') !== null;
    if (!procAvailable) {
      if (!warnedNoProc) {
        warnedNoProc = true;
        warn(
          '[background] /proc недоступен (не Linux) — осиротевшие процессы не гасятся: '
            + 'идентичность PID проверить нечем',
        );
      }
      return false;
    }
    const token = firstCommandToken(record.command);
    if (!token) return false;
    const cmdline = readProc(`/proc/${pid}/cmdline`);
    // Процесса нет либо читать нечего — не наш.
    if (cmdline === null || !cmdline.includes(token)) return false;
    const startMs = processStartMs(pid, readProc);
    if (startMs === null) return false;
    const recordedMs = Date.parse(record.startedAt);
    if (!Number.isFinite(recordedMs)) return false;
    // Процесс стартовал раньше записи реестра — PID переиспользован.
    return startMs >= recordedMs - ORPHAN_START_TOLERANCE_MS;
  };
}

/** Послать сигнал: `ok` | `failed` (EPERM и прочее) | `skipped` (ESRCH — уже нет). */
function tryKill(
  kill: (pid: number, signal: NodeJS.Signals) => void,
  pid: number,
  signal: NodeJS.Signals,
  warn: (message: string) => void,
): 'ok' | 'failed' | 'skipped' {
  try {
    kill(pid, signal);
    return 'ok';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'skipped';
    warn(`[background] не удалось послать ${signal} процессу ${pid}: ${code ?? errorText(err)}`);
    return 'failed';
  }
}

/**
 * Убить процессы осиротевших прогонов: SIGTERM → пауза → SIGKILL.
 *
 * Берутся только записи `kind: 'process'`, `status: 'orphaned'` с заданным
 * `pid`; остальные игнорируются (в счётчики не попадают). Ничего не бросает:
 * ошибка сигнала — `failed`, отсутствие процесса/чужой PID — `skipped`.
 */
export async function killOrphanProcesses(
  records: readonly BackgroundRunRecord[],
  deps: OrphanKillDeps = {},
): Promise<OrphanKillResult> {
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); });
  const sleep = deps.sleep ?? defaultSleep;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const isOurs = deps.isOurs ?? createDefaultIsOurs(warn);

  const result: OrphanKillResult = { killed: 0, skipped: 0, failed: 0 };

  for (const record of records) {
    if (record.kind !== 'process' || record.status !== 'orphaned') continue;
    const pid = record.pid;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) continue;

    // Процесс уже умер сам — трогать нечего.
    if (!isAlive(pid)) {
      result.skipped++;
      continue;
    }
    // PID переиспользован другим процессом — убивать нельзя.
    if (!isOurs(pid, { command: record.command, startedAt: record.startedAt })) {
      result.skipped++;
      continue;
    }

    const term = tryKill(kill, pid, 'SIGTERM', warn);
    if (term !== 'ok') {
      result[term]++;
      continue;
    }
    await sleep(ORPHAN_KILL_GRACE_MS);
    // Штатное завершение по SIGTERM — SIGKILL не нужен.
    if (!isAlive(pid)) {
      result.killed++;
      continue;
    }
    const hard = tryKill(kill, pid, 'SIGKILL', warn);
    if (hard !== 'ok') {
      result[hard]++;
      continue;
    }
    result.killed++;
  }

  return result;
}
