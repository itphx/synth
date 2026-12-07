/**
 * Единый сервис реестра фоновых прогонов (этап 1 roadmap 0.13 — блок 4).
 *
 * Обслуживает оба вида фоновой работы (PROP-096 — фоновые саб-агенты,
 * PROP-097 — фоновые шелл-процессы): запись прогона живёт в порте
 * `BackgroundRunRepository` (ADR-096) и переживает рестарт сервиса, а
 * «живые» хэндлы отмены (abort) — в памяти процесса.
 *
 * Инварианты:
 * 1. **Один переход состояния**: `running → completed | failed | cancelled |
 *    limit | orphaned`. Повторный `finish` — no-op (идемпотентно): уведомление
 *    родителя не дублируется.
 * 2. **Лимит — свойство сессии и считается по живым прогонам**: одновременные
 *    фоновые дети на родительскую сессию (`maxSubagentsPerSession`),
 *    одновременные процессы (`maxProcessesPerSession`) и все одновременно
 *    идущие прогоны обоих видов на сессию-владельца (`maxRunsPerSession`).
 *    Терминальные записи лимитом не считаются — их чистит retention.
 * 3. **Уведомление родителя** — сообщение в историю родителя (роль USER,
 *    видно модели) + автоход (постановка в очередь). Колбэк
 *    `onNotifyParent` задаёт **точка сборки** (composition root) — глобальных
 *    синглтонов здесь нет.
 */
import { MessageRole, generateId as generateMessageId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { BackgroundRunRecord, BackgroundRunStatus, Message, TodoItem } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';
import type { EventType } from '@itphx/synth-shared';
import type { HookBus } from '../hooks/hook-bus.js';
import type { BackgroundRunRepository } from '../../storage/ports/background-run-repository.js';
import { COLLECTION_LIMIT_MAX } from '../../storage/ports/collection-limit.js';
import { renderTodosSection } from '../tools/todo.js';
import {
  BackgroundLimitExceededError,
  type BackgroundFinishPatch,
  type BackgroundFinalState,
  type BackgroundLogger,
  type BackgroundProcessInput,
  type BackgroundRunLimits,
  type BackgroundSubagentInput,
} from './types.js';

/** Префикс id фонового прогона. */
export const BACKGROUND_RUN_ID_PREFIX = 'bgr_';

/**
 * Каталог логов фоновых процессов в BlobStore (PROP-097).
 *
 * Путь лога — `processes/<id>.log`, где `id` — id записи реестра.
 */
export const PROCESS_LOG_DIR = 'processes';

/** Путь лога фонового процесса по id записи реестра. */
export function processLogPath(runId: string): string {
  return `${PROCESS_LOG_DIR}/${runId}.log`;
}

/**
 * Путь лога **потока** фонового процесса по id записи реестра.
 *
 * Разделение потоков (ADR-113): кроме общего лога `processes/<id>.log`
 * пишутся файлы потоков `processes/<id>.stdout.log` и
 * `processes/<id>.stderr.log`. Общий лог не меняется — он остаётся
 * источником «как было» (порядок прихода чанков).
 */
export function processStreamLogPath(runId: string, stream: 'stdout' | 'stderr'): string {
  return `${PROCESS_LOG_DIR}/${runId}.${stream}.log`;
}

/**
 * Предел глубины обхода дочерних сессий в `stopBySession`.
 *
 * «Стоп» родителя останавливает и живые прогоны детей (решение 2026-10-28,
 * ADR-111 §detach): глубина ограничена, чтобы патологическое дерево (цикл
 * `parentId` в повреждённых данных) не превратилось в бесконечный обход.
 */
export const STOP_BY_SESSION_MAX_DEPTH = 5;

export interface BackgroundRunServiceOptions {
  /** Порт реестра фоновых прогонов (ADR-096) — единственный источник истины. */
  repository: BackgroundRunRepository;
  /** Шина событий сессии (ADR-009) — публикация `child.*`/`process.*`. */
  eventBus: EventBus;
  /** Шина хуков (ADR-030) — `agent_completed`/`agent_failed` (опционально). */
  hooks?: HookBus;
  /** Логгер (по умолчанию — console). */
  logger?: BackgroundLogger;
  /**
   * Лимиты фоновой работы — **снимок** конструктора (fallback).
   *
   * Если задан `getLimits`, лимиты читаются из живого резолвера на каждый
   * запуск (runtime-настройка `background.*` применяется без рестарта), а
   * снимок остаётся значением по умолчанию.
   */
  limits: BackgroundRunLimits;
  /**
   * Живой резолвер лимитов (`LiveBackgroundSettings.getLimits`): читается в
   * момент запуска прогона, поэтому `PUT /api/v2/settings/background`
   * действует сразу. Не задан — поведение прежнее (снимок `limits`).
   */
  getLimits?: () => BackgroundRunLimits;
  /** Генератор id (тесты подменяют). */
  generateId?: () => string;
  /** Источник времени (тесты подменяют). */
  now?: () => string;
  /**
   * Уведомление родителя о завершении фонового прогона: запись сообщения в
   * историю родителя + постановка в очередь (автоход). Точка сборки
   * (`server/app/deps.ts`, `backend/app/deps.ts`) — здесь только вызов.
   */
  onNotifyParent?: (sessionId: string, message: Message) => void | Promise<void>;
  /**
   * Дочерние сессии по `parentId` — для `stopBySession` (решение 2026-10-28:
   * «Стоп» останавливает и детей). Точка сборки задаёт обёртку над
   * `SessionManager.getChildren`. Не задан — обход ограничивается прогонами
   * самой сессии.
   */
  getChildSessionIds?: (sessionId: string) => Promise<string[]>;
  /**
   * ADR-111/ADR-113: идёт ли ход в сессии-владельце. Если прогон запущен в
   * **дочерней** сессии и её ход не идёт — результат ретранслируется в корень
   * (дочернюю не будим). Не задан — поведение прежнее (доставка владельцу).
   */
  isTurnActive?: (sessionId: string) => Promise<boolean>;
  /**
   * ADR-111/ADR-113: корень дерева сессий по `parentId` (глубина ≤ 5, защита от
   * циклов). Не задан — ретрансляции нет (обратная совместимость). Ошибка
   * резолва — fail-safe: доставка владельцу.
   */
  resolveRootSessionId?: (
    sessionId: string,
  ) => Promise<{ id: string; title?: string } | null>;
}

/**
 * Сервис реестра фоновых прогонов.
 *
 * «Живая» часть (хэндлы отмены) — в памяти процесса: после рестарта
 * прерванные прогоны помечаются `orphaned` (`recoverOnStart`) — их уже не
 * отследить, но запись в реестре остаётся.
 */
export class BackgroundRunService {
  private readonly _repository: BackgroundRunRepository;
  private readonly _eventBus: EventBus;
  private readonly _hooks?: HookBus;
  private readonly _logger: BackgroundLogger;
  private readonly _limits: BackgroundRunLimits;
  /** Живой резолвер лимитов (не задан — снимок `_limits`). */
  private readonly _getLimits?: () => BackgroundRunLimits;
  private readonly _generateId: () => string;
  private readonly _now: () => string;
  private readonly _onNotifyParent?: (sessionId: string, message: Message) => void | Promise<void>;
  /** Дочерние сессии по `parentId` (не задан — `stopBySession` без рекурсии). */
  private readonly _getChildSessionIds?: (sessionId: string) => Promise<string[]>;
  /** Идёт ли ход в сессии (не задан — ретрансляции нет). */
  private readonly _isTurnActive?: (sessionId: string) => Promise<boolean>;
  /** Резолвер корня дерева сессий (не задан — ретрансляции нет). */
  private readonly _resolveRootSessionId?: (
    sessionId: string,
  ) => Promise<{ id: string; title?: string } | null>;
  /** Активные прогоны: `id` → хэндл отмены. */
  private readonly _aborts = new Map<string, { abort: (reason?: string) => void }>();

  constructor(options: BackgroundRunServiceOptions) {
    this._repository = options.repository;
    this._eventBus = options.eventBus;
    this._hooks = options.hooks;
    this._logger = options.logger ?? {
      warn: (message: string) => console.warn(message),
      error: (message: string) => console.error(message),
    };
    this._limits = options.limits;
    this._getLimits = options.getLimits;
    this._generateId = options.generateId ?? defaultGenerateId;
    this._now = options.now ?? defaultNow;
    this._onNotifyParent = options.onNotifyParent;
    this._getChildSessionIds = options.getChildSessionIds;
    this._isTurnActive = options.isTurnActive;
    this._resolveRootSessionId = options.resolveRootSessionId;
  }

  /**
   * Зарегистрировать фоновый саб-агента.
   *
   * Порядок: проверка лимитов → запись `running` в реестр → событие
   * `child.started` в канал владельца. Возвращает запись реестра (её id —
   * `background_run_id` в уведомлении и tool_result).
   *
   * @throws BackgroundLimitExceededError — лимит исчерпан.
   */
  async startSubagent(input: BackgroundSubagentInput): Promise<BackgroundRunRecord> {
    await this._assertLimits(input.sessionId, 'subagent');

    const now = this._now();
    const record: BackgroundRunRecord = {
      id: `${BACKGROUND_RUN_ID_PREFIX}${this._generateId()}`,
      kind: 'subagent',
      status: 'running',
      sessionId: input.sessionId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      childSessionId: input.childSessionId,
      ...(input.agentRole ? { agentRole: input.agentRole } : {}),
      ...(input.description ? { description: input.description } : {}),
      startedAt: now,
      updatedAt: now,
    };
    await this._repository.save(record);
    this._publishStarted(record);
    return record;
  }

  /**
   * Зарегистрировать фоновый шелл-процесс (PROP-097).
   *
   * Порядок: проверка лимитов → запись `running` в реестр → событие
   * `process.started` в канал владельца.
   *
   * Вызывается **после** фактического старта процесса портом исполнения:
   * тогда известны `pid` и `processId` (идентификатор у порта).
   *
   * @throws BackgroundLimitExceededError — лимит исчерпан.
   */
  async startProcess(input: BackgroundProcessInput): Promise<BackgroundRunRecord> {
    await this._assertLimits(input.sessionId, 'process');

    const now = this._now();
    const id = `${BACKGROUND_RUN_ID_PREFIX}${this._generateId()}`;
    const record: BackgroundRunRecord = {
      id,
      kind: 'process',
      status: 'running',
      sessionId: input.sessionId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      command: input.command,
      cwd: input.cwd,
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
      ...(input.processId ? { processId: input.processId } : {}),
      logPath: input.logPath ?? processLogPath(id),
      // ADR-126 §5: метаданные прогона (`origin` — «запуск человеком»).
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
      startedAt: now,
      updatedAt: now,
    };
    await this._repository.save(record);
    this._publishStarted(record, { detached: input.detached === true });
    return record;
  }

  /**
   * Зарегистрировать хэндл отмены прогона (в памяти процесса).
   *
   * `stop()` вызывает его; после `finish()` хэндл снимается.
   */
  registerAbort(id: string, abort: (reason?: string) => void): void {
    this._aborts.set(id, { abort });
  }

  /**
   * Завершить прогон: обновить запись, снять хэндл отмены, опубликовать
   * терминальное событие и (для `subagent`) уведомить родителя.
   *
   * Идемпотентно: повторный вызов для уже терминальной записи — no-op.
   */
  async finish(id: string, patch: BackgroundFinishPatch): Promise<BackgroundRunRecord | null> {
    const record = await this._repository.get(id);
    if (!record) return null;
    if (record.status !== 'running') return record;

    const now = this._now();
    const updated: BackgroundRunRecord = {
      ...record,
      status: patch.status,
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.exitCode !== undefined ? { exitCode: patch.exitCode } : {}),
      ...(patch.signal !== undefined ? { signal: patch.signal } : {}),
      ...(patch.metadata !== undefined
        ? { metadata: { ...(record.metadata ?? {}), ...patch.metadata } }
        : {}),
      finishedAt: now,
      updatedAt: now,
    };
    await this._repository.save(updated);
    this._aborts.delete(id);

    this._publishTerminal(updated);
    await this._notifyParent(updated);
    return updated;
  }

  /**
   * Остановить прогон: вызвать хэндл отмены.
   *
   * `false` — хэндла нет (прогон не в этом процессе: уже завершён или
   * пережил рестарт).
   */
  async stop(id: string, reason = 'stopped'): Promise<boolean> {
    const handle = this._aborts.get(id);
    if (!handle) return false;
    try {
      handle.abort(reason);
    } catch (err) {
      this._logger.warn?.(
        `[BackgroundRunService] отмена прогона ${id} не удалась: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return true;
  }

  /**
   * Удалить запись реестра (тонкий делегат порта, ADR-096).
   *
   * Guard'а здесь нет намеренно: право решает вызывающий (тул
   * `process_delete` проверяет скоуп/статус, HTTP-роут — доступ на границе).
   * `false` — записи не было.
   */
  async remove(id: string): Promise<boolean> {
    return this._repository.remove(id);
  }

  /**
   * Остановить **все живые** прогоны сессии и её дочерних сессий.
   *
   * «Стоп» сессии останавливает и фоновую работу её детей — фоновых
   * саб-агентов и фоновые процессы (решение 2026-10-28, ADR-111 §detach;
   * прежде отмена родителя переведённый прогон не трогала). Обход дерева —
   * по `getChildSessionIds` (точка сборки: `SessionManager.getChildren`),
   * глубина ≤ {@link STOP_BY_SESSION_MAX_DEPTH}.
   *
   * Трогаются **только `running`-прогоны**: терминальные записи и прогоны
   * чужих сессий не затрагиваются (`list` фильтруется по `sessionId` +
   * `status`, иначе в выборку попали бы и завершённые).
   *
   * Best-effort: ошибка стора на одной сессии не мешает остальным — она
   * логируется, обход продолжается.
   *
   * @returns число прогонов, у которых сработал хэндл отмены (прогон,
   *          переживший рестарт/уже завершившийся, не считается — его нечем
   *          остановить в этом процессе).
   */
  async stopBySession(sessionId: string, reason = 'parent_aborted'): Promise<number> {
    const sessionIds = await this._collectSessionTree(sessionId);
    const stopped = new Set<string>();
    for (const id of sessionIds) {
      let running: BackgroundRunRecord[];
      try {
        running = await this._repository.list({ sessionId: id, status: 'running' });
      } catch (err) {
        this._logger.warn?.(
          `[BackgroundRunService] список прогонов сессии ${id} не получен: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      for (const record of running) {
        // Запись могла прийти дважды (одна сессия в дереве через разные ветки).
        if (stopped.has(record.id)) continue;
        if (await this.stop(record.id, reason)) stopped.add(record.id);
      }
    }
    return stopped.size;
  }

  /**
   * Сессия + её потомки (обход в ширину, глубина ≤ {@link STOP_BY_SESSION_MAX_DEPTH}).
   *
   * Без `getChildSessionIds` — только сама сессия. Ошибка резолвера детей на
   * одной ветке не обрывает обход: ветка считается листом.
   */
  private async _collectSessionTree(rootId: string): Promise<string[]> {
    const ids: string[] = [rootId];
    const seen = new Set<string>([rootId]);
    if (!this._getChildSessionIds) return ids;

    let frontier: string[] = [rootId];
    for (let depth = 0; depth < STOP_BY_SESSION_MAX_DEPTH && frontier.length > 0; depth += 1) {
      const next: string[] = [];
      for (const parentId of frontier) {
        let children: string[];
        try {
          children = await this._getChildSessionIds(parentId);
        } catch (err) {
          this._logger.warn?.(
            `[BackgroundRunService] дочерние сессии ${parentId} не получены: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
        for (const childId of children) {
          if (seen.has(childId)) continue;
          seen.add(childId);
          ids.push(childId);
          next.push(childId);
        }
      }
      frontier = next;
    }
    return ids;
  }

  /** Запись прогона по id (прокси к порту). */
  async get(id: string): Promise<BackgroundRunRecord | null> {
    return this._repository.get(id);
  }

  /**
   * Запись прогона по id процесса у порта исполнения (`proc_<uuid>`).
   *
   * Совместимость с уведомлениями старого формата: раньше конверт
   * `<process processID="proc_…">` нёс id порта, а тулы `process_logs`/
   * `process_stop` ищут запись по `bgr_…` — модель, передавшая `proc_…`,
   * получала «не найден». По `proc_…` ищем среди свежих записей (список
   * «свежие первыми»): адрес процесса — недавно созданный прогон, он в
   * голове выборки, поэтому потолка `COLLECTION_LIMIT_MAX` достаточно.
   */
  async getByProcessId(processId: string): Promise<BackgroundRunRecord | null> {
    if (!processId) return null;
    const runs = await this._repository.list({ limit: COLLECTION_LIMIT_MAX });
    return runs.find((r) => r.processId === processId) ?? null;
  }

  /** Список прогонов (прокси к порту) — свежие первыми. */
  async list(filter?: Parameters<BackgroundRunRepository['list']>[0]): Promise<BackgroundRunRecord[]> {
    return this._repository.list(filter);
  }

  /**
   * Восстановление при старте: все `running`-прогоны (прошлый процесс) →
   * `orphaned` с пометкой `interrupted by restart`.
   *
   * Их нельзя отследить и отменить — но запись в реестре должна честно
   * показывать, что прогон не завершился штатно. Идемпотентно.
   *
   * @returns записи **после** перевода (`status: 'orphaned'`, summary
   *          `interrupted by restart`) — их переведено в этом вызове. Нужны
   *          вызывающему для лога и durable-записи в историю сессии-владельца
   *          (ADR-150 п.3): родитель/человек должен видеть, что
   *          исполнение прервано рестартом, а не только запись в реестре.
   */
  async recoverOnStart(): Promise<BackgroundRunRecord[]> {
    const running = await this._repository.list({ status: 'running' });
    const recovered: BackgroundRunRecord[] = [];
    for (const record of running) {
      try {
        const now = this._now();
        const updated: BackgroundRunRecord = {
          ...record,
          status: 'orphaned',
          summary: 'interrupted by restart',
          finishedAt: now,
          updatedAt: now,
        };
        await this._repository.save(updated);
        recovered.push(updated);
      } catch (err) {
        this._logger.warn?.(
          `[BackgroundRunService] восстановление прогона ${record.id} не удалось: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return recovered;
  }

  /**
   * Retention-очистка: удалить терминальные записи старше отсечки.
   *
   * `before` — метка ISO-8601; по умолчанию — retention из опций сервиса.
   */
  async prune(before: string): Promise<number> {
    return this._repository.prune(before);
  }

  /**
   * Проверка лимитов сессии-владельца (бросок при превышении).
   *
   * Все лимиты считаются по **живым** прогонам (`status: 'running'`):
   * терминальные записи реестра лимит не занимают — их чистит retention
   * (`prune`), и история завершённой работы не должна блокировать новые
   * запуски. Лимит одновременных прогонов — **по виду** работы
   * (`subagents`/`processes`): фоновые саб-агенты и шелл-процессы считаются
   * раздельно (у них разные лимиты в конфигурации `background.*`);
   * `maxRunsPerSession` — общий потолок одновременно идущих прогонов обоих
   * видов на сессию-владельца.
   */
  private async _assertLimits(sessionId: string, kind: 'subagent' | 'process'): Promise<void> {
    // Лимиты — из живого резолвера (runtime-настройка применяется без
    // рестарта); без него — снимок конструктора (прежнее поведение).
    const limits = this._getLimits ? this._getLimits() : this._limits;
    if (kind === 'subagent') {
      const maxSubagents = limits.maxSubagentsPerSession;
      if (maxSubagents > 0) {
        const running = await this._repository.list({ kind: 'subagent', status: 'running', sessionId });
        if (running.length >= maxSubagents) {
          throw new BackgroundLimitExceededError(
            'subagents',
            maxSubagents,
            `Превышен лимит фоновых саб-агентов для сессии ${sessionId} (${maxSubagents})`,
          );
        }
      }
    } else {
      const maxProcesses = limits.maxProcessesPerSession;
      if (maxProcesses > 0) {
        const running = await this._repository.list({ kind: 'process', status: 'running', sessionId });
        if (running.length >= maxProcesses) {
          throw new BackgroundLimitExceededError(
            'processes',
            maxProcesses,
            `Превышен лимит фоновых процессов для сессии ${sessionId} (${maxProcesses})`,
          );
        }
      }
    }
    const maxRuns = limits.maxRunsPerSession;
    if (maxRuns > 0) {
      // Только идущие прогоны (обоих видов): терминальные записи — история
      // реестра, её чистит retention и лимитом она не считается.
      const running = await this._repository.list({ sessionId, status: 'running' });
      if (running.length >= maxRuns) {
        throw new BackgroundLimitExceededError(
          'runs',
          maxRuns,
          `Превышен лимит одновременно идущих фоновых прогонов для сессии ${sessionId} (${maxRuns})`,
        );
      }
    }
  }

  /**
   * Стартовое событие прогона в канал владельца.
   *
   * `process.started` — шелл-процесс (PROP-097); `child.started` — фоновый
   * саб-агент (PROP-096). Событие нужно UI: по нему показывается уведомление
   * о старте фоновой работы.
   *
   * `detached: true` (ADR-111 §detach) — процесс принят в фон из идущего
   * блокирующего прогона: запись в реестре создаётся как обычно, но тост
   * «запущен» клиент не показывает (перевод подтверждается своим действием).
   */
  private _publishStarted(record: BackgroundRunRecord, opts?: { detached?: boolean }): void {
    if (record.kind === 'subagent') {
      this._eventBus.publish(record.sessionId, 'child.started', {
        child_session_id: record.childSessionId,
        parent_session_id: record.sessionId,
        description: record.description ?? '',
        agent_role: record.agentRole ?? '',
        background_run_id: record.id,
      });
      return;
    }
    this._eventBus.publish(record.sessionId, 'process.started', {
      process_id: record.processId ?? record.id,
      session_id: record.sessionId,
      command: record.command ?? '',
      cwd: record.cwd ?? '',
      pid: record.pid,
      background_run_id: record.id,
      log_path: record.logPath ?? '',
      ...(opts?.detached ? { detached: true } : {}),
    });
  }

  /** Терминальное событие прогона в канал владельца. */
  private _publishTerminal(record: BackgroundRunRecord): void {
    const state = record.status as 'completed' | 'failed' | 'cancelled' | 'limit' | 'orphaned';
    if (record.kind === 'subagent') {
      // `limit` — прогон завершён (не ошибка и не остановка): тип события
      // остаётся `child.completed`, а факт ограничения уходит в `state`.
      const type: EventType =
        state === 'failed' ? 'child.failed'
          : state === 'cancelled' || state === 'orphaned' ? 'child.cancelled'
            : 'child.completed';
      this._eventBus.publish(record.sessionId, type, {
        child_session_id: record.childSessionId,
        parent_session_id: record.sessionId,
        state,
        background_run_id: record.id,
        description: record.description ?? '',
      });
    } else {
      this._eventBus.publish(record.sessionId, 'process.exited', {
        process_id: record.processId ?? record.id,
        session_id: record.sessionId,
        state,
        exit_code: record.exitCode,
        signal: record.signal,
        background_run_id: record.id,
      });
    }
  }

  /**
   * Уведомление родителя о завершении фонового прогона.
   *
   * Сообщение — **роль USER** (видно модели), автор `Subagent`/`Process`, не
   * скрытое и не эфемерное: результат фоновой работы должен попасть в контекст
   * родителя. Колбэк точки сборки кладёт его в историю и ставит в очередь
   * (автоход).
   */
  private async _notifyParent(record: BackgroundRunRecord): Promise<void> {
    if (!this._onNotifyParent) return;
    if (record.kind !== 'process' && record.kind !== 'subagent') return;
    // ADR-126 §5: запуск человеком (`origin: 'user'`) **не будит агента** —
    // терминальный переход не инжектит USER-сообщение и не ставит автоход.
    // Уведомление родителя (ADR-113 §4) остаётся для запусков агента и
    // саб-агента: там результат работы должен попасть в контекст агента.
    if (record.metadata?.origin === 'user') return;
    const state = backgroundStateOf(record);

    // ADR-111/ADR-113: матрица доставки. Прогон в дочерней сессии без
    // активного хода → только в корень (компактное ретранслированное
    // сообщение); иначе — владельцу, как раньше (steer/очередь решает нотификатор).
    const relayTarget = await this._resolveRelayTarget(record.sessionId);
    const targetId = relayTarget?.id ?? record.sessionId;
    const message = relayTarget
      ? record.kind === 'process'
        ? buildRelayedProcessNotification(record, state, relayTarget)
        : buildRelayedSubagentNotification(record, state, relayTarget)
      : record.kind === 'process'
        ? buildProcessNotification(record, state)
        : buildSubagentNotification(record, state);

    try {
      await this._onNotifyParent(targetId, message);
    } catch (err) {
      this._logger.warn?.(
        `[BackgroundRunService] уведомление о ${record.kind === 'process' ? 'процессе' : 'прогоне'} ${record.id} не удалось: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Куда ретранслировать результат (ADR-111/ADR-113).
   *
   * `null` — доставляем владельцу (корень, ход владельца идёт, резолвер не
   * задан или упал). Иначе — id корня и подпись «где запускалось».
   *
   * Fail-safe: ошибка резолва корня/состояния хода — доставка владельцу
   * (уведомление не теряем) + `warn`.
   */
  private async _resolveRelayTarget(
    ownerSessionId: string,
  ): Promise<{ id: string; sessionId: string; title?: string } | null> {
    if (!this._resolveRootSessionId || !this._isTurnActive) return null;
    let root: { id: string; title?: string } | null;
    try {
      root = await this._resolveRootSessionId(ownerSessionId);
    } catch (err) {
      this._logger.warn?.(
        `[BackgroundRunService] корень сессии ${ownerSessionId} не определён: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    if (!root || root.id === ownerSessionId) return null;

    let active: boolean;
    try {
      active = await this._isTurnActive(ownerSessionId);
    } catch (err) {
      this._logger.warn?.(
        `[BackgroundRunService] состояние хода ${ownerSessionId} не определено: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
    // Ход дочерней идёт — доставляем только ей (steer), ретрансляции нет.
    if (active) return null;
    // Дочернюю не будим: результат уходит в корень.
    return { id: root.id, sessionId: ownerSessionId, ...(root.title ? { title: root.title } : {}) };
  }
}

/**
 * Терминальное состояние прогона (единая нормализация для уведомлений).
 *
 * `limit` проходит как есть: родитель различает «завершён» и «завершён с
 * ограничением по лимиту шагов» (тело отчёта у них одно и то же).
 */
function backgroundStateOf(record: BackgroundRunRecord): BackgroundFinalState {
  if (record.status === 'completed') return 'completed';
  if (record.status === 'cancelled') return 'cancelled';
  if (record.status === 'limit') return 'limit';
  return 'failed';
}

/**
 * Сообщение-уведомление родителя о завершении фонового саб-агента.
 *
 * Формат — компактный XML-блок (его удобно прочитать и модели, и человеку):
 * `<subagent sessionID="…" state="…" description="…">\n<summary>\n</subagent>`.
 */
export function buildSubagentNotification(
  record: BackgroundRunRecord,
  state: BackgroundFinalState,
): Message {
  const summary = record.summary ?? '';
  // ADR-039: итоговый список задач прогона (если он есть в метаданных записи) —
  // секция `<todos>` после `<summary>`; рендер капнутый (см. tools/todo.ts).
  const todos = Array.isArray(record.metadata?.todos)
    ? (record.metadata.todos as TodoItem[])
    : [];
  const todosSection = renderTodosSection(todos);
  const content = [
    `<subagent sessionID="${record.childSessionId ?? ''}" state="${state}" description="${record.description ?? ''}">`,
    '<summary>',
    summary,
    '</summary>',
    ...(todosSection ? [todosSection] : []),
    '</subagent>',
  ].join('\n');
  return {
    id: generateMessageId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
    author: 'Subagent',
    metadata: {
      type: 'background_run_result',
      background_run_id: record.id,
      kind: record.kind,
      child_session_id: record.childSessionId,
      state,
      // ADR-111/ADR-113: описание прогона — для подписи системного блока в UI
      // (в чате показывается «Фоновый саб-агент · <описание>»). Формат
      // сообщения для модели не меняется — конверт остаётся в `content`.
      ...(record.description ? { description: record.description } : {}),
      // Метки прогона — UI рисует по ним карточку результата (как у тула):
      // время старта/финиша, длительность, роль агента.
      ...(record.agentRole ? { agent_role: record.agentRole } : {}),
      // ADR-039: итоговый список задач ребёнка — данные для UI/аналитики
      // (в конверте модели — только капнутый рендер).
      ...(todos.length > 0 ? { todos } : {}),
      started_at: record.startedAt,
      ...(record.finishedAt ? { finished_at: record.finishedAt } : {}),
      ...durationMetadata(record),
    },
  };
}

/**
 * Сообщение-уведомление родителя о завершении фонового шелл-процесса
 * (PROP-097).
 *
 * Формат — компактный XML-блок (его удобно прочитать и модели, и человеку):
 * `<process processID="…" [execId="…"] state="exited|failed|killed" command="…">\n<хвост лога>\n</process>`.
 *
 * `processID` — **адрес записи реестра** (`bgr_…`): по нему модель обращается
 * к `process_logs`/`process_stop`. `execId` — id процесса у порта исполнения
 * (`proc_…`), отдельным атрибутом: раньше его подставляли в `processID`, из-за
 * чего тулы искали запись по `proc_…` и отвечали «не найден».
 *
 * Тело — **хвост лога** (запись `summary`, ≤4000 символов). Лог — сырой вывод
 * процесса: обфускация (ADR-036) применяется к тому, что уходит в LLM-запрос
 * (Gateway), сам лог намеренно не обфусцируется — иначе его нельзя читать.
 */
export function buildProcessNotification(
  record: BackgroundRunRecord,
  state: BackgroundFinalState,
): Message {
  // `limit` у процессов не бывает (лимит шагов — свойство саб-агента), но
  // неизвестный/лимитный статус не должен превращаться в «killed»: прогон
  // закончился, а не был убит.
  const stateLabel = state === 'failed' ? 'failed'
    : state === 'cancelled' ? 'killed'
      : 'exited';
  const tail = record.summary ?? '';
  const execIdAttr = record.processId ? ` execId="${escapeXmlAttr(record.processId)}"` : '';
  const content = [
    `<process processID="${escapeXmlAttr(record.id)}"${execIdAttr} state="${stateLabel}" command="${escapeXmlAttr(record.command ?? '')}">`,
    tail,
    '</process>',
  ].join('\n');
  return {
    id: generateMessageId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
    author: 'Process',
    metadata: {
      type: 'background_run_result',
      background_run_id: record.id,
      kind: record.kind,
      process_id: record.processId ?? record.id,
      state,
      // ADR-111/ADR-113: команда прогона — для подписи системного блока в UI
      // (в чате показывается «Фоновый процесс · <команда>»). Формат сообщения
      // для модели не меняется — конверт остаётся в `content`.
      ...(record.command ? { command: record.command } : {}),
      // Метки прогона — UI рисует по ним карточку результата (как у тула):
      // время старта/финиша, длительность, код завершения и сигнал.
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(record.exitCode !== undefined ? { exit_code: record.exitCode } : {}),
      ...(record.signal ? { signal: record.signal } : {}),
      started_at: record.startedAt,
      ...(record.finishedAt ? { finished_at: record.finishedAt } : {}),
      ...durationMetadata(record),
    },
  };
}

/** Куда ретранслирован результат (ADR-111/ADR-113). */
export interface RelayedNotificationTarget {
  /** Сессия, в которую доставляем (корень дерева). */
  id: string;
  /** Сессия-владелец прогона (где он запускался) — для `started_in`. */
  sessionId: string;
  /** Заголовок сессии-владельца (если известен). */
  title?: string;
}

/** Общие metadata ретранслированного уведомления (ADR-111/ADR-113). */
function relayedMetadata(
  record: BackgroundRunRecord,
  state: BackgroundFinalState,
  target: RelayedNotificationTarget,
): Record<string, unknown> {
  return {
    type: 'background_run_result',
    relayed: true,
    relayed_from_session_id: target.sessionId,
    ...(target.title ? { relayed_from_title: target.title } : {}),
    ...(record.agentRole ? { relayed_agent_role: record.agentRole } : {}),
    background_run_id: record.id,
    kind: record.kind,
    state,
    ...(record.command ? { command: record.command } : {}),
    ...(record.description ? { description: record.description } : {}),
    ...(record.processId ? { process_id: record.processId } : {}),
    ...(record.childSessionId ? { child_session_id: record.childSessionId } : {}),
    started_at: record.startedAt,
    ...(record.finishedAt ? { finished_at: record.finishedAt } : {}),
    ...durationMetadata(record),
  };
}

/**
 * Компактное ретранслированное уведомление о фоновом **процессе**
 * (ADR-111/ADR-113).
 *
 * Формат — данные для модели, без прозы: в конверте есть `started_in` /
 * `started_in_title` (где запускалось) и `<log background_run_id=…/>` вместо
 * хвоста лога. Хвост (`<tail>`) добавляется **только при `failed`**.
 */
export function buildRelayedProcessNotification(
  record: BackgroundRunRecord,
  state: BackgroundFinalState,
  target: RelayedNotificationTarget,
): Message {
  // `limit` у процессов не бывает (лимит шагов — свойство саб-агента), но
  // неизвестный/лимитный статус не должен превращаться в «killed»: прогон
  // закончился, а не был убит.
  const stateLabel = state === 'failed' ? 'failed'
    : state === 'cancelled' ? 'killed'
      : 'exited';
  const attrs = [
    `processID="${escapeXmlAttr(record.id)}"`,
    ...(record.processId ? [`execId="${escapeXmlAttr(record.processId)}"`] : []),
    `state="${stateLabel}"`,
    `command="${escapeXmlAttr(record.command ?? '')}"`,
    ...(record.exitCode !== undefined ? [`exit="${record.exitCode}"`] : []),
    `started_in="${escapeXmlAttr(target.sessionId)}"`,
    ...(target.title ? [`started_in_title="${escapeXmlAttr(target.title)}"`] : []),
    ...(record.agentRole ? [`agent="${escapeXmlAttr(record.agentRole)}"`] : []),
  ];
  const tail = record.summary ?? '';
  const content = [
    `<process ${attrs.join(' ')}>`,
    `<log background_run_id="${escapeXmlAttr(record.id)}"/>`,
    ...(state === 'failed' && tail ? ['<tail>', tail, '</tail>'] : []),
    '</process>',
  ].join('\n');
  return {
    id: generateMessageId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
    author: 'Process',
    metadata: relayedMetadata(record, state, target),
  };
}

/**
 * Компактное ретранслированное уведомление о фоновом **саб-агенте**
 * (ADR-111/ADR-113): конверт с `started_in`/`started_in_title`/`agent`,
 * итог (`summary`) — целиком (это результат сабагента, не лог).
 */
export function buildRelayedSubagentNotification(
  record: BackgroundRunRecord,
  state: BackgroundFinalState,
  target: RelayedNotificationTarget,
): Message {
  const attrs = [
    `sessionID="${record.childSessionId ?? ''}"`,
    `state="${state}"`,
    `description="${escapeXmlAttr(record.description ?? '')}"`,
    `started_in="${escapeXmlAttr(target.sessionId)}"`,
    ...(target.title ? [`started_in_title="${escapeXmlAttr(target.title)}"`] : []),
    ...(record.agentRole ? [`agent="${escapeXmlAttr(record.agentRole)}"`] : []),
  ];
  const content = [
    `<subagent ${attrs.join(' ')}>`,
    '<summary>',
    record.summary ?? '',
    '</summary>',
    '</subagent>',
  ].join('\n');
  return {
    id: generateMessageId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ephemeral: false,
    author: 'Subagent',
    metadata: relayedMetadata(record, state, target),
  };
}

/**
 * Длительность прогона в миллисекундах (по меткам старта/финиша).
 *
 * Пусто — если метки не разбираются или финиша ещё не было.
 */
function durationMetadata(record: BackgroundRunRecord): { duration_ms?: number } {
  if (!record.finishedAt) return {};
  const started = Date.parse(record.startedAt);
  const finished = Date.parse(record.finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return {};
  const ms = finished - started;
  if (ms < 0) return {};
  return { duration_ms: ms };
}

/** Экранирование значения XML-атрибута (кавычки и спецсимволы). */
function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');
}

/** Генератор id по умолчанию (uuid). */
function defaultGenerateId(): string {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
}

/** Источник времени по умолчанию — ISO-8601. */
function defaultNow(): string {
  return new Date().toISOString();
}

/** Терминальные статусы реестра (для prune) — из shared-контракта. */
export const BACKGROUND_TERMINAL_STATUSES: readonly BackgroundRunStatus[] = [
  'completed',
  'failed',
  'cancelled',
  'limit',
  'orphaned',
];
