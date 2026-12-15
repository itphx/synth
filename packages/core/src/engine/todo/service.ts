/**
 * Доменный сервис списка задач сессии (ADR-039, PROP-054).
 *
 * Единая точка правки `session.todos`: её зовут **и** инструменты
 * (`todo_add`/`todo_update`/`todo_delete`/`todo_reorder`/`todo_clear`),
 * **и** HTTP-роуты (`/api/v2/sessions/:id/todos*`).
 *
 * Правила:
 * - все операции — точечные мутации **метаданных** (`SessionRepository.mutateMeta`:
 *   чтение и запись под одним локом хранилища, история не переписывается);
 * - отдельной версии ToDo нет (операции атомарны, конфликтов не бывает);
 * - `order` принимает только существующие id: неизвестные игнорируются, новые
 *   пункты дописываются в конец (воскрешения удалённых нет);
 * - порядок списка = порядок массива (модель ToItem формы не меняем);
 * - лимит Markdown-текста (`MARKDOWN_LIMITS.todoContent`) проверяется здесь —
 *   и HTTP, и инструменты берут одну и ту же проверку.
 */
import { randomUUID } from 'node:crypto';
import { MARKDOWN_LIMITS, nowISO } from '@itphx/synth-shared';
import type { SessionMeta, TodoItem, TodoStatus, TodoPriority } from '@itphx/synth-shared';
import type {
  MutateMetaOptions,
  MutateMetaResult,
} from '../../storage/ports/session-repository.js';

/**
 * Минимальный контракт менеджера сессий, нужный сервису ToDo.
 *
 * Только `mutateMeta`: правка `session.todos` — запись **метаданных** (история
 * и child-наборы не читаются и не переписываются), поэтому полная запись
 * снимка (`saveSession`) здесь не нужна и опасна (затёрла бы параллельную
 * дозапись сообщений).
 */
export interface TodoSessionManager {
  mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>>;
}

/**
 * PROP-154 (Ф3): колбэк авто-снятия отметки «сессия завершена».
 *
 * Вызывается **после** успешной записи, когда отметка `completedAt` была снята
 * из-за появления не-`completed` пункта (единый шов — `_mutateTodos`). Роуты
 * и тулы передают публикацию `session.updated` (дерево/плашка у всех
 * клиентов без перезагрузки). Ошибка колбэка не ломает мутацию (best-effort).
 */
export type TodoCompletedClearedHook = (sessionId: string) => void | Promise<void>;

/** Пункт ToDo не найден (HTTP 404). */
export class TodoNotFoundError extends Error {
  constructor(readonly todoId: string) {
    super(`Todo item "${todoId}" not found`);
    this.name = 'TodoNotFoundError';
  }
}

/** PROP-154 (Ф1): сессия в архиве — read-only, правка ToDo запрещена (409 `SESSION_ARCHIVED`). */
export class SessionArchivedError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} is archived — changes are forbidden`);
    this.name = 'SessionArchivedError';
  }
}

/** Некорректные данные правки (HTTP 400 `VALIDATION_ERROR`). */
export class TodoValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TodoValidationError';
  }
}

/** Превышен лимит Markdown-текста пункта (HTTP 400 `VALIDATION_ERROR`). */
export class TodoLimitExceededError extends Error {
  constructor(
    readonly limit: number,
    readonly actual: number,
  ) {
    super(`Todo content exceeds the limit of ${limit} bytes (${actual})`);
    this.name = 'TodoLimitExceededError';
  }
}

/** Приоритет по умолчанию (в компактном выводе не печатается). */
export const DEFAULT_TODO_PRIORITY: TodoPriority = 'medium';

/** Статусы, очищаемые по умолчанию (`todo_clear`). */
export const DEFAULT_TODO_CLEAR_STATUSES: readonly TodoStatus[] = ['completed', 'cancelled'];

/** Ввод: создание пункта ToDo. */
export interface TodoCreateInput {
  /** Готовый id пункта (не задан — генерируется). */
  id?: string;
  content: string;
  status?: TodoStatus;
  priority?: TodoPriority;
  planItemId?: string;
}

/** Ввод: точечная правка пункта ToDo (`planItemId: null` — отвязать, `priority: null` — снять приоритет). */
export interface TodoUpdateInput {
  content?: string;
  status?: TodoStatus;
  priority?: TodoPriority | null;
  planItemId?: string | null;
}

/**
 * Приводит пункт к каноническому виду: генерирует id, если его нет.
 * Экспортируется — тем же контрактом пользуется стартовый список саб-агента
 * (`task.todos`): id, пришедшие от модели, сохраняются как есть.
 */
export function toTodoItem(input: {
  id?: string;
  content: string;
  status: TodoStatus;
  priority?: TodoPriority;
  planItemId?: string;
  createdBy?: string;
  createdAt?: string;
}): TodoItem {
  return {
    id: input.id || randomUUID(),
    content: input.content,
    status: input.status,
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.planItemId !== undefined ? { planItemId: input.planItemId } : {}),
    // Аддитивные поля авторства/времени создания (legacy-пункты без них
    // остаются без них — `normalizeTodos` ничего не дорисовывает).
    ...(input.createdBy !== undefined ? { createdBy: input.createdBy } : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
  };
}

/** Нормализует сохранённый список: старые пункты без id получают id на лету. */
export function normalizeTodos(todos: TodoItem[] | undefined): TodoItem[] {
  return (todos ?? []).map((t) => toTodoItem(t));
}

/** Проверка лимита Markdown-текста пункта. */
export function assertTodoContentLimit(content: string): void {
  const bytes = Buffer.byteLength(content, 'utf-8');
  if (bytes > MARKDOWN_LIMITS.todoContent) {
    throw new TodoLimitExceededError(MARKDOWN_LIMITS.todoContent, bytes);
  }
}

/**
 * Доменный сервис списка задач сессии.
 */
export class TodoService {
  constructor(
    private readonly sessions: TodoSessionManager,
    private readonly opts?: { onCompletedCleared?: TodoCompletedClearedHook },
  ) {}

  /**
   * Точечная мутация `session.todos` (`mutateMeta`: только метаданные).
   *
   * Паритет с прежним поведением (`withLock` + `saveSession`): `updatedAt`
   * **не** меняется (`touchUpdatedAt:false` — правка ToDo не «оживляет»
   * сессию в списках), история не переписывается. Отсутствие сессии —
   * ошибка, как и прежде (`withLock` бросал).
   *
   * PROP-154 (Ф3): единый шов авто-снятия отметки «завершена» — если
   * `meta.completedAt` задан и после мутации не все пункты `completed`
   * (пустой список — «нечего завершать», отметка остаётся: снятие только
   * реальным появлением не-`completed` пункта), отметка снимается тем же
   * локом и колбэк `onCompletedCleared` зовётся после записи (best-effort).
   */
  private async _mutateTodos<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<T> {
    let cleared = false;
    const result = await this.sessions.mutateMeta(sessionId, (meta) => {
      // PROP-154 (Ф1): архивная сессия — read-only (единый шов правки ToDo,
      // HTTP и тулы; guard покрывает HTTP, это — путь движка).
      if (meta.archivedAt !== undefined) throw new SessionArchivedError(sessionId);
      const value = mutator(meta);
      // PROP-154 (Ф3): авто-снятие — только метаданные, тем же локом.
      if (meta.completedAt !== undefined) {
        const todos = meta.todos ?? [];
        const allCompleted = todos.length > 0 && todos.every((t) => t.status === 'completed');
        if (!allCompleted) {
          meta.completedAt = undefined;
          meta.completedBy = undefined;
          cleared = true;
        }
      }
      return value;
    }, {
      ...opts,
      touchUpdatedAt: false,
    });
    if (cleared) {
      try {
        await this.opts?.onCompletedCleared?.(sessionId);
      } catch (err) {
        console.warn(
          `[todo] событие снятия отметки «завершена» не опубликовано: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
    return result.value;
  }

  /** Текущий список задач сессии (с ленивой нормализацией legacy-пунктов). */
  async list(sessionId: string): Promise<TodoItem[]> {
    const { current } = await this._mutateTodos(sessionId, (meta) => {
      const normalized = normalizeTodos(meta.todos);
      // Ленивая миграция legacy-пунктов без id: пишем только если id реально
      // не хватало (иначе повторный вызов ничего не сохраняет — идемпотентно).
      const missingId = (meta.todos ?? []).some((t) => !t.id);
      if (missingId) meta.todos = normalized;
      return { current: normalized, missingId };
    }, { shouldWrite: ({ missingId }) => missingId });
    return current;
  }

  /** Полная замена списка (legacy-инструмент `todo_write`). */
  async replaceAll(
    sessionId: string,
    items: TodoItem[],
    opts?: { actor?: string },
  ): Promise<TodoItem[]> {
    for (const item of items) assertTodoContentLimit(item.content);
    // Пунктам без `createdAt` проставляем время/автора; уже имеющиеся поля
    // не затираются (повторная запись/перетасовка создателя не меняет).
    const now = nowISO();
    const stamped = items.map((item) =>
      item.createdAt !== undefined
        ? item
        : {
            ...item,
            createdAt: now,
            ...(item.createdBy === undefined && opts?.actor !== undefined
              ? { createdBy: opts.actor }
              : {}),
          },
    );
    return this._mutateTodos(sessionId, (meta) => {
      meta.todos = stamped;
      return stamped;
    });
  }

  /** Добавить пункт(ы) в конец списка. */
  async add(
    sessionId: string,
    input: TodoCreateInput | TodoCreateInput[],
    opts?: { actor?: string },
  ): Promise<TodoItem[]> {
    const inputs = Array.isArray(input) ? input : [input];
    for (const one of inputs) {
      if (!one.content?.trim()) throw new TodoValidationError('Todo content is required');
      assertTodoContentLimit(one.content);
    }
    const now = nowISO();
    const items = inputs.map((one) =>
      toTodoItem({
        ...(one.id !== undefined ? { id: one.id } : {}),
        content: one.content,
        status: one.status ?? 'pending',
        priority: one.priority ?? DEFAULT_TODO_PRIORITY,
        ...(one.planItemId !== undefined ? { planItemId: one.planItemId } : {}),
        createdAt: now,
        ...(opts?.actor !== undefined ? { createdBy: opts.actor } : {}),
      }),
    );
    return this._mutateTodos(sessionId, (meta) => {
      const current = normalizeTodos(meta.todos);
      const next = [...current, ...items];
      meta.todos = next;
      return next;
    });
  }

  /** Точечная правка пункта. */
  async update(
    sessionId: string,
    todoId: string,
    patch: TodoUpdateInput,
  ): Promise<TodoItem[]> {
    if (patch.content !== undefined) {
      if (!patch.content.trim()) throw new TodoValidationError('Todo content is required');
      assertTodoContentLimit(patch.content);
    }
    return this._mutateTodos(sessionId, (meta) => {
      const current = normalizeTodos(meta.todos);
      const index = current.findIndex((t) => t.id === todoId);
      if (index < 0) throw new TodoNotFoundError(todoId);
      const item = current[index]!;
      current[index] = {
        ...item,
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.priority !== undefined
          ? patch.priority === null
            ? { priority: undefined }
            : { priority: patch.priority }
          : {}),
        ...(patch.planItemId !== undefined
          ? patch.planItemId === null
            ? { planItemId: undefined }
            : { planItemId: patch.planItemId }
          : {}),
      };
      meta.todos = current;
      return current;
    });
  }

  /** Удалить пункт. */
  async remove(sessionId: string, todoId: string): Promise<TodoItem[]> {
    return this._mutateTodos(sessionId, (meta) => {
      const current = normalizeTodos(meta.todos);
      const remaining = current.filter((t) => t.id !== todoId);
      if (remaining.length === current.length) throw new TodoNotFoundError(todoId);
      meta.todos = remaining;
      return remaining;
    });
  }

  /**
   * Новый порядок пунктов: `ids` — желаемый порядок существующих пунктов.
   * Неизвестные id игнорируются, не названные пункты дописываются в конец.
   */
  async reorder(sessionId: string, ids: string[]): Promise<TodoItem[]> {
    return this._mutateTodos(sessionId, (meta) => {
      const current = normalizeTodos(meta.todos);
      const byId = new Map(current.map((t) => [t.id, t]));
      const ordered: TodoItem[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        const item = byId.get(id);
        if (!item || seen.has(id)) continue;
        seen.add(id);
        ordered.push(item);
      }
      for (const item of current) {
        if (!seen.has(item.id)) ordered.push(item);
      }
      meta.todos = ordered;
      return ordered;
    });
  }

  /** Очистить пункты по статусам (по умолчанию — `completed` + `cancelled`). */
  async clear(sessionId: string, statuses?: readonly TodoStatus[]): Promise<TodoItem[]> {
    const targets = new Set<TodoStatus>(statuses?.length ? statuses : DEFAULT_TODO_CLEAR_STATUSES);
    return this._mutateTodos(sessionId, (meta) => {
      const current = normalizeTodos(meta.todos);
      const remaining = current.filter((t) => !targets.has(t.status));
      meta.todos = remaining;
      return remaining;
    });
  }
}
