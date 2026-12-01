// ADR-133 §apply: установка обновления — **фоновая серверная операция**.
//
// Раньше установка жила внутри SSE-ответа `POST /api/v2/updates/apply`: дочерний
// `npm` убивался по `abort` соединения, поэтому уход из раздела настроек
// (размонтирование карточки → `AbortController.abort()`) обрывал
// `npm install -g` на середине. Теперь исполнение отделено от подписчика:
//
// - сервис держит состояние операции (`idle|running|done|error|cancelled`) и
//   лог установки (`lines`, ограничен по числу строк и по размеру) — **включая
//   шапку**: сообщение операции и фактический argv дочернего npm кладёт сервер,
//   а не клиент (единственный источник истины — `lines` в снапшоте и кадре
//   `snapshot`; клиент шапку не реконструирует);
// - `subscribe` отдаёт live-события (`start`/`progress`/`stderr`/`snapshot`/
//   `done`/`error`) и **никем не владеет**: отписка (обрыв SSE, закрытие вкладки)
//   установку не трогает, отмена — только явный `cancel()`;
// - аудит (`update.applied`/`update.failed`), отметка кэша проверки
//   (`markUpdateApplied`) и запрос рестарта выполняются по завершении пути npm
//   независимо от того, есть ли подписчики.
//
// Admission-гейты (self-update, версия, реестр) остаются в роуте: это проверки
// запроса, а не исполнения. Экземпляр сервиса — **per-app** (создаётся в фабрике
// роутов), глобального singleton нет: иначе состояние установки протекало бы
// между инстансами в тестах.
import { spawn } from 'node:child_process';
import { SYNTH_VERSION } from '@itphx/synth-shared';
import type { MaintenanceAuditRepository } from '../storage/ports/maintenance-audit-repository.js';
import { requestRestart } from '../server/restart.js';
import { UPDATE_PACKAGE_NAME, type UpdateChannel } from '../update-checker.js';
import { recordMaintenanceAudit } from './audit.js';
import {
  describeNpmFailure,
  resolveNpmInstallEnvironment,
  resolveNpmVersion,
} from './update.js';

/** Состояние установки. */
export type UpdateApplyState = 'idle' | 'running' | 'done' | 'error' | 'cancelled';

/** Терминальные состояния: операция завершена, поток SSE можно закрывать. */
const TERMINAL_STATES: readonly UpdateApplyState[] = ['done', 'error', 'cancelled'];

/** `true` — операция завершена (успех/ошибка/отмена). */
export function isUpdateApplyFinished(state: UpdateApplyState): boolean {
  return TERMINAL_STATES.includes(state);
}

/**
 * Снапшот установки: то, что отдаётся `GET /updates/apply/status` и служит
 * источником для догона прогресса после возврата в раздел.
 */
export interface UpdateApplySnapshot {
  state: UpdateApplyState;
  /** Целевая версия. */
  version?: string;
  channel?: UpdateChannel;
  registry?: string;
  /** Фактический argv дочернего npm (без секретов). */
  command?: string;
  /** Версия npm, которой идёт установка. */
  npmVersion?: string;
  /** Рестарт запрошен (или запросится по завершении). */
  restartScheduled?: boolean;
  /** Человекочитаемое сообщение (идущая установка / успех / отмена). */
  message?: string;
  /** Причина ошибки. */
  error?: string;
  startedAt?: string;
  finishedAt?: string;
  /**
   * Лог установки: шапка (сообщение операции + `$ argv npm`) и далее вывод npm —
   * последние `UPDATE_APPLY_MAX_LINES` строк в бюджете `UPDATE_APPLY_MAX_BYTES`.
   */
  lines: string[];
}

/** События потока установки (контракт SSE `POST /updates/apply` не менялся). */
export type UpdateApplyEvent =
  | {
      type: 'start';
      message: string;
      version: string;
      channel: UpdateChannel;
      registry: string;
      command: string;
      npmVersion?: string;
    }
  | { type: 'progress'; data: string }
  | { type: 'stderr'; data: string }
  /**
   * Накопленный лог **одним кадром** (догон подписки).
   *
   * Идёт сразу после `start` и **заменяет** лог клиента целиком (включая шапку:
   * сервер уже положил её в `lines`): раньше догон повторял хвост отдельными
   * `progress`-кадрами, и потеря любого из них (обрыв/переподключение SSE)
   * оставляла у клиента пустой лог. Live-вывод по-прежнему приходит только
   * новыми `progress`/`stderr`.
   */
  | { type: 'snapshot'; lines: string[] }
  | {
      type: 'done';
      version: string;
      channel: UpdateChannel;
      registry: string;
      restartScheduled: boolean;
      message: string;
    }
  | { type: 'error'; message: string };

/** Подписчик live-событий. */
export type UpdateApplyListener = (event: UpdateApplyEvent) => void;

/** Вход исполнения: всё, что роут уже проверил и разрешил. */
export interface UpdateApplyInput {
  /** Точная версия (валидирована роутом по реестру канала). */
  version: string;
  channel: UpdateChannel;
  registry: string;
  /** argv дочернего npm. */
  args: string[];
  /** Человекочитаемая команда установки. */
  command: string;
  /**
   * Запрашивать рестарт после успешной установки. Гейт режима рестарта
   * (`getRestartStatus().supported`) роут применяет до вызова — сервис политику
   * рестарта не знает и не переспрашивает.
   */
  restart: boolean;
}

/** Что реально уходит дочернему npm (без секретов: креды прокси — только в `env`). */
export interface NpmInstallContext {
  /** argv (`npm install -g … --@itphx:registry=… --prefer-online`). */
  args: string[];
  /** Дополнительный env: `NODE_EXTRA_CA_CERTS`, `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`. */
  env: Record<string, string>;
}

/** Исход установки (инъекция): код возврата и stderr для диагностики. */
export interface NpmInstallOutcome {
  code: number;
  stderr?: string;
}

/**
 * Дочерний процесс npm — структурный контракт: `spawn` инжектируется в тестах
 * (реальный `npm install -g` в тестах не запускается).
 */
export interface NpmChildProcess {
  stdout: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

/** Запуск дочернего npm (инъекция в тестах). */
export type NpmSpawn = (args: string[], env: NodeJS.ProcessEnv) => NpmChildProcess;

/** Хвост stderr для диагностики (не раздуваем память длинным выводом npm). */
const STDERR_TAIL_LIMIT = 16_384;

/** Сколько последних строк вывода npm хранится в снапшоте. */
export const UPDATE_APPLY_MAX_LINES = 200;

/** Бюджет снапшота по суммарному размеру вывода npm (байты). */
export const UPDATE_APPLY_MAX_BYTES = 32 * 1024;

/** Инъекция операций (тесты): без spawn/npm и без реального рестарта. */
export interface UpdateApplyServiceDeps {
  /** Аудит обслуживания (`update.applied`/`update.failed`). */
  audit?: MaintenanceAuditRepository;
  /**
   * Установка (тесты): код возврата либо `{code, stderr}` (stderr — для
   * диагностики TLS/ETARGET); при задании spawn не используется.
   */
  npmInstall?: (
    version: string,
    registry: string,
    context: NpmInstallContext,
  ) => Promise<number | NpmInstallOutcome>;
  /**
   * Env дочернего npm (ADR-099): CA инстанса (`security.tls`) и прокси-маршрут
   * реестра. По умолчанию — `resolveNpmInstallEnvironment`.
   */
  npmEnvironment?: (registryUrl: string) => Promise<Record<string, string>>;
  /** Версия npm для события `start` (тесты). По умолчанию — `npm --version`. */
  npmVersion?: () => Promise<string | undefined>;
  /** Запуск дочернего npm (тесты). По умолчанию — `spawn('npm', …)`. */
  spawn?: NpmSpawn;
  /** Запрос рестарта (тесты). */
  requestRestart?: () => Promise<unknown>;
  /** Env дочернего npm (тесты). */
  env?: NodeJS.ProcessEnv;
  /** Инициатор операции в аудите (по умолчанию `'api'`). */
  actor?: string;
  /**
   * Отметка успешной установки в кэше проверки обновлений
   * (`markUpdateApplied`). Инжектируется фабрикой роутов (у неё есть `dataDir`),
   * поэтому сервис не знает путей хранения. Ошибка отметки установку **не**
   * ломает — только `warn`.
   */
  markApplied?: (input: { channel: UpdateChannel; version: string }) => Promise<unknown>;
}

/** Запуск дочернего npm по умолчанию (`spawn`, stdout/stderr — пайпы). */
const defaultSpawn: NpmSpawn = (args, env) =>
  spawn('npm', args, { stdio: ['ignore', 'pipe', 'pipe'], env }) as unknown as NpmChildProcess;

/** Снапшот «ничего не идёт». */
function idleSnapshot(): UpdateApplySnapshot {
  return { state: 'idle', lines: [] };
}

/** Байты строки в UTF-8 (+1 на перевод строки при склейке). */
function lineBytes(line: string): number {
  return Buffer.byteLength(line, 'utf8') + 1;
}

/**
 * Человекочитаемое сообщение операции установки: первая строка шапки лога и
 * поле `message` кадра `start`/снапшота (один шаблон, чтобы формулировки не
 * расходились между запуском и догоном).
 */
function updateApplyMessage(
  version: string,
  channel: UpdateChannel,
  registry: string,
): string {
  return `Установка ${UPDATE_PACKAGE_NAME}@${version} (канал ${channel}, реестр ${registry})...`;
}

/**
 * Шапка лога установки — **первые** строки `lines`:
 *
 * 1. сообщение операции («Установка @itphx/synth@X (канал …, реестр …)…»),
 * 2. фактический argv дочернего npm (`$ npm install -g …`).
 *
 * Формирует её **сервер**: раньше эти строки реконструировал клиент из кадра
 * `start`, и первый же кадр `snapshot` (в момент запуска он был пуст — npm ещё
 * ничего не вывел) стирал шапку: в логе не оставалось ничего.
 *
 * Кладётся **синхронно** с состоянием `running` (без суффикса версии npm):
 * подписчик, пришедший в окно до ответа `npm --version` (вторая вкладка,
 * возврат в раздел), иначе получил бы `snapshot{lines: []}` — ровно «пустой лог».
 * Версию npm дописывает {@link withNpmVersion}, когда диагностика ответит.
 */
function applyHeaderLines(message: string, command: string): string[] {
  return [message, `$ ${command}`];
}

/**
 * Дописывает версию npm во **вторую строку шапки** (`$ argv (npm N)`).
 *
 * Правится именно строка шапки (индекс 1), а не `lines` целиком: пока шла
 * диагностика, npm мог успеть вывести свои строки — перезапись массива
 * потеряла бы их. Если шапку уже вытеснил лимит (`lines[0]` — не наше
 * сообщение), она не восстанавливается: лог принадлежит выводу npm.
 */
function withNpmVersion(
  lines: readonly string[],
  message: string,
  npmVersion?: string,
): string[] {
  const next = [...lines];
  if (npmVersion === undefined) return next;
  const [first, second, ...rest] = next;
  if (first !== message || second === undefined || !second.startsWith('$ ')) return next;
  const suffix = ` (npm ${npmVersion})`;
  if (second.endsWith(suffix)) return next;
  return [first, `${second}${suffix}`, ...rest];
}

/**
 * Синтетическое `start`-событие из снапшота — для догона уже идущей установки
 * (клиент, вернувшийся в раздел, получает тот же кадр `start`, что и первый).
 *
 * Кадр остаётся ради обратной совместимости полей (`message`/`command`/
 * `npmVersion`); лог из него **не** собирается — источник лога только `lines`.
 */
export function applyStartEvent(snapshot: UpdateApplySnapshot): UpdateApplyEvent | null {
  if (snapshot.version === undefined || snapshot.channel === undefined) return null;
  if (snapshot.registry === undefined) return null;
  return {
    type: 'start',
    message:
      snapshot.message ??
      updateApplyMessage(snapshot.version, snapshot.channel, snapshot.registry),
    version: snapshot.version,
    channel: snapshot.channel,
    registry: snapshot.registry,
    command: snapshot.command ?? '',
    ...(snapshot.npmVersion !== undefined ? { npmVersion: snapshot.npmVersion } : {}),
  };
}

/**
 * Сервис установки обновления: единственный владелец дочернего npm и состояния
 * операции. Живёт в фабрике роутов (`createUpdateRoutes`), не глобально.
 */
export class UpdateApplyService {
  private snapshot: UpdateApplySnapshot = idleSnapshot();

  private readonly listeners = new Set<UpdateApplyListener>();

  /** Дочерний процесс текущей установки (`null` — не запущен/уже закрыт). */
  private child: NpmChildProcess | null = null;

  /** Идентификатор запуска: события прошлого прогона игнорируются. */
  private runId = 0;

  /** Хвост stderr текущей установки (для диагностики провала). */
  private stderrTail = '';

  public constructor(private readonly deps: UpdateApplyServiceDeps = {}) {}

  /**
   * Запускает установку. Если операция уже идёт — **второй npm не
   * запускается** (`started: false`): подписчик получает поток текущей операции
   * с догоном, а не параллельную установку.
   */
  async start(input: UpdateApplyInput): Promise<{ started: boolean }> {
    if (this.snapshot.state === 'running') return { started: false };

    this.stderrTail = '';
    this.child = null;
    this.runId += 1;
    const runId = this.runId;

    const message = updateApplyMessage(input.version, input.channel, input.registry);
    // Шапка лога — **синхронно** вместе с состоянием: между постановкой в
    // `running` и ответом `npm --version` (~100 мс) подписчик успевает прийти
    // (вторая вкладка, возврат в раздел) и получил бы `snapshot{lines: []}`.
    this.snapshot = {
      state: 'running',
      version: input.version,
      channel: input.channel,
      registry: input.registry,
      command: input.command,
      restartScheduled: input.restart,
      message,
      startedAt: new Date().toISOString(),
      lines: applyHeaderLines(message, input.command),
    };

    // Диагностика до `start`: версия npm нужна и в снапшоте, и в кадре `start`, и
    // в шапке лога (в `~/.npm/_logs` лезть не нужно).
    const npmVersion = await this.detectNpmVersion();
    if (runId === this.runId) {
      this.snapshot = {
        ...this.snapshot,
        ...(npmVersion !== undefined ? { npmVersion } : {}),
        // Только суффикс во второй строке шапки: накопленный за диагностику
        // вывод npm остаётся на месте (перезапись `lines` его бы стёрла).
        lines: withNpmVersion(this.snapshot.lines, message, npmVersion),
      };
    }

    const startEvent = applyStartEvent(this.snapshot);
    if (startEvent) this.emit(startEvent);

    // Установка — фоновая: ответ (SSE) не ждёт завершения npm.
    void this.run(runId, input);
    return { started: true };
  }

  /** Текущий снапшот (копия: подписчик не должен править состояние сервиса). */
  getSnapshot(): UpdateApplySnapshot {
    return { ...this.snapshot, lines: [...this.snapshot.lines] };
  }

  /** Подписка на live-события. Возвращает функцию отписки. */
  subscribe(listener: UpdateApplyListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Явная отмена: SIGTERM дочернему npm и состояние `cancelled`. Обрыв
   * SSE-потока этим путём **не** идёт — клиент отписывается и ничего не гасит.
   */
  cancel(): UpdateApplySnapshot {
    if (this.snapshot.state !== 'running') return this.getSnapshot();
    // Прогон считается завершённым: `close`/`error` убитого процесса не должны
    // переписать `cancelled` на `done`/`error`.
    this.runId += 1;
    const child = this.child;
    this.child = null;
    try {
      child?.kill('SIGTERM');
    } catch {
      // Процесс уже завершился — отменять нечего.
    }
    const message = 'Установка отменена';
    this.snapshot = {
      ...this.snapshot,
      state: 'cancelled',
      message,
      finishedAt: new Date().toISOString(),
    };
    // Финальный кадр для подписчиков: поток SSE закрывается по `error`
    // (отдельного типа `cancelled` в контракте нет — состояние берётся из
    // `GET /updates/apply/status`).
    this.emit({ type: 'error', message });
    return this.getSnapshot();
  }

  /** Сброс в `idle` (новый запуск после завершённой операции). */
  reset(): void {
    this.stderrTail = '';
    this.child = null;
    this.runId += 1;
    this.snapshot = idleSnapshot();
  }

  /** Версия npm: инъекция, иначе `npm --version` (при инъекции установки — не зовём). */
  private async detectNpmVersion(): Promise<string | undefined> {
    const detect = this.deps.npmVersion ?? (this.deps.npmInstall ? undefined : resolveNpmVersion);
    if (!detect) return undefined;
    try {
      return (await detect()) || undefined;
    } catch {
      return undefined;
    }
  }

  /** Исполнение npm: инъекция (тесты) либо дочерний процесс. */
  private async run(runId: number, input: UpdateApplyInput): Promise<void> {
    // ADR-099: дочерний npm не наследует доверие TLS/прокси процесса — env
    // собирается из `security.tls` (CA) и маршрута прокси реестра.
    const resolveEnv = this.deps.npmEnvironment ?? resolveNpmInstallEnvironment;
    let extraEnv: Record<string, string> = {};
    try {
      extraEnv = await resolveEnv(input.registry);
    } catch (err) {
      // Политика доверия не собралась — установка всё равно пробуется;
      // причина провала всплывёт диагностикой TLS.
      console.warn(
        `[updates] env дочернего npm не собран: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (runId !== this.runId) return;

    if (this.deps.npmInstall) {
      try {
        const outcome = await this.deps.npmInstall(input.version, input.registry, {
          args: input.args,
          env: extraEnv,
        });
        const code = typeof outcome === 'number' ? outcome : outcome.code;
        const stderr = typeof outcome === 'number' ? '' : outcome.stderr ?? '';
        await this.finish(runId, code, stderr);
      } catch (err) {
        await this.fail(runId, err);
      }
      return;
    }

    let child: NpmChildProcess;
    try {
      child = (this.deps.spawn ?? defaultSpawn)(input.args, {
        ...(this.deps.env ?? process.env),
        ...extraEnv,
      });
    } catch (err) {
      await this.fail(runId, err);
      return;
    }
    this.child = child;

    child.stdout?.on('data', (chunk) => {
      this.pushLines(chunk.toString(), 'progress');
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_LIMIT);
      this.pushLines(text, 'stderr');
    });
    child.on('close', (code) => {
      void this.finish(runId, code ?? 1, this.stderrTail);
    });
    child.on('error', (err) => {
      void this.fail(runId, err);
    });
  }

  /** Завершение npm: `done` + аудит `update.applied` (+ рестарт) либо `error`. */
  private async finish(runId: number, code: number, stderr: string): Promise<void> {
    if (!this.isCurrent(runId)) return;
    this.child = null;
    const { version, channel, registry, restartScheduled } = this.snapshot;
    const finishedAt = new Date().toISOString();

    if (code === 0 && version !== undefined && channel !== undefined && registry !== undefined) {
      const scheduled = restartScheduled === true;
      const message = scheduled
        ? 'Обновление установлено — инстанс перезапускается'
        : 'Обновление установлено. Перезапустите инстанс вручную.';
      this.snapshot = {
        ...this.snapshot,
        state: 'done',
        restartScheduled: scheduled,
        message,
        finishedAt,
      };
      this.emit({ type: 'done', version, channel, registry, restartScheduled: scheduled, message });
      // Аудит и рестарт — независимо от подписчиков: обрыв SSE их не отменяет.
      await recordMaintenanceAudit(this.deps.audit, {
        op: 'update.applied',
        status: 'ok',
        actor: this.deps.actor ?? 'api',
        details: { from: SYNTH_VERSION, to: version, channel, registry, version },
      });
      // Кэш проверки больше не должен предлагать установленную версию. Делаем
      // это **до** запроса рестарта (процесс завершится) и не роняем установку
      // при сбое записи — кэш производный.
      await this.markApplied(version, channel);
      if (scheduled) {
        try {
          await (this.deps.requestRestart ?? requestRestart)();
        } catch (err) {
          console.warn(
            `[updates] рестарт после обновления не запрошен: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      return;
    }

    // Сырое «код 1» бесполезно: TLS-недоверие/ETARGET объясняем по stderr.
    const failure = describeNpmFailure({ code, stderr, registry: registry ?? '' });
    console.warn(
      `[updates] установка ${UPDATE_PACKAGE_NAME}@${version ?? '?'} не удалась: ${failure.message}`,
    );
    this.snapshot = {
      ...this.snapshot,
      state: 'error',
      error: failure.message,
      message: failure.message,
      finishedAt,
    };
    this.emit({ type: 'error', message: failure.message });
    await recordMaintenanceAudit(this.deps.audit, {
      op: 'update.failed',
      status: 'failed',
      actor: this.deps.actor ?? 'api',
      details: { from: SYNTH_VERSION, to: version, channel, registry, version },
      error: failure.message,
    });
  }

  /** Провал запуска/исполнения (spawn error, исключение инъекции). */
  private async fail(runId: number, err: unknown): Promise<void> {
    if (!this.isCurrent(runId)) return;
    this.child = null;
    const message = err instanceof Error ? err.message : String(err);
    const { version, channel, registry } = this.snapshot;
    this.snapshot = {
      ...this.snapshot,
      state: 'error',
      error: message,
      message,
      finishedAt: new Date().toISOString(),
    };
    this.emit({ type: 'error', message });
    await recordMaintenanceAudit(this.deps.audit, {
      op: 'update.failed',
      status: 'failed',
      actor: this.deps.actor ?? 'api',
      details: { from: SYNTH_VERSION, to: version, channel, registry, version },
      error: message,
    });
  }

  /**
   * Отметка установки в кэше проверки: `currentVersion = latestVersion = version`.
   *
   * Сбой записи (нет файла канала, нет прав, диск) — только `warn`: установка
   * уже состоялась, а кэш — производные данные.
   */
  private async markApplied(version: string, channel: UpdateChannel): Promise<void> {
    const apply = this.deps.markApplied;
    if (!apply) return;
    try {
      await apply({ channel, version });
    } catch (err) {
      console.warn(
        `[updates] кэш проверки не обновлён после установки: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Прогон ещё актуален и не завершён (отмена/новый запуск гасят старые события). */
  private isCurrent(runId: number): boolean {
    return runId === this.runId && this.snapshot.state === 'running';
  }

  /** Добавляет строки вывода в снапшот (с ограничениями) и эмитит их. */
  private pushLines(raw: string, kind: 'progress' | 'stderr'): void {
    const fresh = raw
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    if (fresh.length === 0) return;

    // Шапка — обычная часть `lines` и при переполнении уходит **первой**
    // (осознанно: свежий вывод npm важнее заголовка, а версия/канал/команда
    // остаются в полях снапшота). Отдельно закреплять её не нужно: 200 строк
    // вывода npm переполняют лог только на длинной установке.
    let kept = [...this.snapshot.lines, ...fresh];
    if (kept.length > UPDATE_APPLY_MAX_LINES) kept = kept.slice(-UPDATE_APPLY_MAX_LINES);
    // Ограничение по суммарному размеру: режем с начала, свежие строки важнее.
    let bytes = kept.reduce((sum, line) => sum + lineBytes(line), 0);
    let from = 0;
    while (bytes > UPDATE_APPLY_MAX_BYTES && from < kept.length - 1) {
      bytes -= lineBytes(kept[from]!);
      from += 1;
    }
    if (from > 0) kept = kept.slice(from);

    this.snapshot = { ...this.snapshot, lines: kept };
    for (const line of fresh) {
      this.emit(kind === 'stderr' ? { type: 'stderr', data: line } : { type: 'progress', data: line });
    }
  }

  /** Доставка события подписчикам: сбой одного не мешает остальным. */
  private emit(event: UpdateApplyEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.warn(
          `[updates] подписчик установки упал: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
}
