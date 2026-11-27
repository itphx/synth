/**
 * ADR-070 §2.8: режим/план/todo — durable chronological-сообщения истории, а не
 * блоки system prompt. Сообщение в хранилище имеет `role: system`,
 * `metadata: { type, state: true }` и скрыто только в UI; в LLM-запрос оно
 * отдаётся как синтетическое user-сообщение с обёрткой
 * `<system-state type="…">…</system-state>` (Anthropic не принимает role system
 * в messages) — см. `ChatOrchestrator._sessionMessagesToLlm`.
 *
 * `syncStateMessages` идемпотентен: он сравнивает актуальный контент с последним
 * сообщением каждого типа и **обновляет существующее** сообщение при отличии
 * (`mutateMessage` через `applyStateMessageSync`), а не добавляет новое. Пустые
 * контент не добавляются.
 *
 * Почему обновление, а не дозапись: state-сообщение живёт в контексте модели
 * постоянно и переотправляется каждый ход, а старые копии не вытесняются
 * (`ContextOptimizer.getMessagesForLlm` фильтрует только `disabled`/`hidden`/
 * `ephemeral`/`info`). Дозапись на каждое изменение плана/todo давала в живой
 * сессии сообщение `plan_updated` на 121 051 символ и десятки его копий в
 * запросе. Полное обновление на месте возможно только для локального сообщения
 * (`origin !== 'remote:…'`); иначе — прежнее поведение (новое сообщение +
 * предыдущее `disabled: true`).
 */

import type { Message, ProjectPlan, Session, SessionMode, PlanMode, TodoItem } from '@itphx/synth-shared';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { MutateMessageOptions, MutateMessageResult } from '../../storage/ports/session-repository.js';
import { renderPlanMarkdown } from '../tools/plan.js';
import { renderTodosMarkdown } from '../tools/todo.js';

export type StateMessageType = 'mode_change' | 'plan_updated' | 'todos_updated' | 'agent_switch';

/** ADR-070 §2.9.1: недоступный тул и причина — режим, роль, зависимость окружения, отсутствие workspace, деградация хранилища или политика инстанса. */
export interface UnavailableTool {
  name: string;
  reason: 'mode' | 'role' | 'dependency' | 'workspace' | 'storage' | 'policy';
  /** Для `dependency` — человекочитаемое имя отсутствующей программы. */
  binary?: string;
  /**
   * Для `dependency` — техническая деталь недоступности (ADR-077): в
   * remote-режиме «в пуле: 2 из 3 адресов», в inline-режиме «программа не
   * установлена». Не переводится — это данные о составе окружения.
   */
  detail?: string;
}

/** Обёртка state-сообщения для LLM: role system недопустим в messages. */
export function wrapStateContent(type: string, content: string): string {
  return `<system-state type="${type}">\n${content}\n</system-state>`;
}

/** Создаёт durable state-сообщение (роль system, скрыто только в UI). */
export function createStateMessage(type: StateMessageType, content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.SYSTEM,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    metadata: { type, state: true },
  };
}

/**
 * ADR-070 §2.9.1: компактная секция недоступных сейчас тулов с причиной и
 * подсказкой. Одна строка на тул; пустой список → '' (секции нет).
 */
export function renderUnavailableTools(tools: UnavailableTool[], language: string): string {
  if (tools.length === 0) return '';
  const en = language === 'en';
  const header = en ? '[UNAVAILABLE TOOLS]' : '[НЕДОСТУПНЫЕ ТУЛЫ]';
  const lines: string[] = [];
  // ADR-098 (W5): деградированное хранилище — все несейфовые тулы схлопываются
  // в одну строку с указанием аварийного режима.
  if (tools.some((t) => t.reason === 'storage')) {
    lines.push(en
      ? '- tools are unavailable: the storage backend is down and Synth runs read-only in degraded mode. Restore the database connection and restart the instance'
      : '- инструменты недоступны: хранилище (PostgreSQL) недоступно, сервис работает в аварийном read-only режиме. Восстановите подключение к БД и перезапустите инстанс');
  }
  // ADR-075: все file/shell/git-тулы без workspace схлопываются в одну строку —
  // их десятки, перечислять имена бессмысленно и шумно.
  if (tools.some((t) => t.reason === 'workspace')) {
    lines.push(en
      ? '- file/shell/git tools — unavailable: the project working directory is not set. Create/attach a project and set its working directory (project_create/project_attach + project_workspace_set)'
      : '- file/shell/git-инструменты — недоступны: не задан рабочий каталог проекта. Создайте/привяжите проект и задайте рабочий каталог (project_create/project_attach + project_workspace_set)');
  }
  for (const { name, reason, binary, detail } of tools) {
    if (reason === 'workspace' || reason === 'storage') continue;
    if (reason === 'policy') {
      // PROP-124 §0: в режиме `ssh.mode = 'agent'` адресные ssh-тулы
      // недоступны — ключ выдаётся командам через `execute_shell`.
      const cause = en
        ? 'unavailable by the instance policy'
        : 'недоступно по политике инстанса';
      const hint = en
        ? 'addressed SSH tools are available in the "tools" mode (ssh.mode)'
        : 'адресные ssh-тулы доступны в режиме «tools» (ssh.mode)';
      lines.push(`- ${name} — ${cause}: ${hint}`);
      continue;
    }
    if (reason === 'dependency') {
      const program = binary ?? (en ? 'required program' : 'необходимая программа');
      const cause = en
        ? `the required program "${program}" is not installed`
        : `не установлена программа «${program}»`;
      const hint = en
        ? 'install the program or contact the administrator'
        : 'установите программу или обратитесь к администратору';
      // ADR-077: деталь (состав пула исполнителей) — технический текст.
      const suffix = detail ? ` (${detail})` : '';
      lines.push(`- ${name} — ${cause}: ${hint}${suffix}`);
      continue;
    }
    const cause = reason === 'mode'
      ? (en ? 'unavailable in the current mode' : 'недоступно в текущем режиме')
      : (en ? 'unavailable for the current agent' : 'недоступно для текущего агента');
    const hint = reason === 'mode'
      ? (en ? 'switch the mode (plan/act/yolo)' : 'переключите режим (plan/act/yolo)')
      : (en ? 'delegate via @' : 'делегируйте через @');
    lines.push(`- ${name} — ${cause}: ${hint}`);
  }
  return [header, ...lines].join('\n');
}

/**
 * ADR-025/ADR-028: текст смены режима — промпт текущего режима (plan/act/yolo) и
 * строгость цикла Plan→Build. Раньше это были блоки `mode.prompt`/
 * `plan.strictness` в system prompt.
 *
 * ADR-070 §2.9.1: дополнительно перечисляет недоступные сейчас тулы с причиной
 * (`mode` → предложить переключение, `role` → делегировать через `@`).
 */
export function buildModeChangeContent(
  sessionMode: SessionMode,
  planMode: PlanMode,
  planApproved: boolean,
  language: string,
  contextConfig: ContextFileRepository | null | undefined,
  unavailableTools?: UnavailableTool[],
): string {
  if (!contextConfig) return '';
  const modePrompt = contextConfig.getModePrompt(sessionMode, language) ?? '';
  const planModePrompt = contextConfig.getPlanModePrompt(planMode, planApproved, language) ?? '';
  const base = [modePrompt, planModePrompt].filter((part) => part !== '').join('\n\n');
  const unavailable = renderUnavailableTools(unavailableTools ?? [], language);
  return [base, unavailable].filter((part) => part !== '').join('\n\n');
}

/**
 * ADR-070 §2.8/§2.9.1: текст переключения агента — активный агент и
 * недоступные ему по роли тулы (причина `role`), которые можно делегировать
 * через `@`.
 */
export function buildAgentSwitchContent(
  agentRole: string,
  language: string,
  unavailableTools?: UnavailableTool[],
): string {
  if (!agentRole) return '';
  const en = language === 'en';
  const header = en ? '[AGENT]' : '[АГЕНТ]';
  const activeLine = en ? `Active agent: ${agentRole}.` : `Активный агент: ${agentRole}.`;
  const roleTools = (unavailableTools ?? []).filter((tool) => tool.reason === 'role');
  const section = renderUnavailableTools(roleTools, language);
  return [header, activeLine, section].filter((part) => part !== '').join('\n');
}

/**
 * ADR-070 §2.8: кап объёма одного state-сообщения (символы).
 *
 * State-сообщения не вытесняются из контекста и переотправляются каждый ход,
 * поэтому «снимок» состояния обязан быть компактным: один `plan_updated` с
 * полным `renderPlanMarkdown` занимал 121 051 символ. Полная версия плана
 * доступна модели тулом `plan_read`, списка — `todo_list`.
 */
export const STATE_MESSAGE_MAX_CHARS = 32_000;

/** Кап описания пункта плана / текста пункта todo в state-сообщении. */
export const STATE_ITEM_DESCRIPTION_MAX_CHARS = 200;

/** Хвост усечённого state-сообщения: где взять полную версию. */
const PLAN_STATE_TAIL = {
  ru: '… (план сокращён; полный план — `plan_read`)',
  en: '... (plan abridged; the full plan — `plan_read`)',
} as const;
const TODOS_STATE_TAIL = {
  ru: '… (список сокращён; полный список — `todo_list`)',
  en: '... (list abridged; the full list — `todo_list`)',
} as const;

/** Усечение текста с многоточием: длина результата ≤ `max`. */
function truncateText(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Кап объёма state-сообщения с явным хвостом-подсказкой.
 *
 * `abridged` — содержимое уже усечено по пунктам: хвост нужен даже если общий
 * объём влезает в кап (модель должна знать, что видит не полный текст). Режем
 * по границе строки — иначе markdown рвётся посреди пункта.
 */
function capStateContent(content: string, tail: string, abridged: boolean): string {
  const budget = STATE_MESSAGE_MAX_CHARS - tail.length - 1;
  if (content.length <= budget) return abridged ? `${content}\n${tail}` : content;
  const cut = content.slice(0, Math.max(0, budget));
  const newline = cut.lastIndexOf('\n');
  const head = (newline > 0 ? cut.slice(0, newline) : cut).trimEnd();
  return `${head}\n${tail}`;
}

/**
 * ADR-039: актуальное состояние плана проекта (`[APPROVED PLAN]` + markdown).
 *
 * ADR-070 §2.8: описания пунктов усекаются до
 * {@link STATE_ITEM_DESCRIPTION_MAX_CHARS}, общий объём — до
 * {@link STATE_MESSAGE_MAX_CHARS}; усечённое сообщение несёт хвост
 * «полный план — `plan_read`».
 */
export function buildPlanUpdatedContent(
  plan: ProjectPlan | null | undefined,
  language: string = 'ru',
): string {
  if (!plan || plan.items.length === 0) return '';
  let abridged = false;
  const compact: ProjectPlan = {
    ...plan,
    items: plan.items.map((item) => {
      if (!item.description) return item;
      const description = truncateText(item.description, STATE_ITEM_DESCRIPTION_MAX_CHARS);
      if (description === item.description) return item;
      abridged = true;
      return { ...item, description };
    }),
  };
  const tail = language === 'en' ? PLAN_STATE_TAIL.en : PLAN_STATE_TAIL.ru;
  const body = capStateContent(renderPlanMarkdown(compact), tail, abridged);
  return `[APPROVED PLAN]\n${body}`;
}

/**
 * ADR-039: актуальный список todo сессии (`[TODO]` + markdown). Пустой → ''.
 *
 * ADR-070 §2.8: тексты пунктов усекаются до {@link STATE_ITEM_DESCRIPTION_MAX_CHARS},
 * общий объём — до {@link STATE_MESSAGE_MAX_CHARS}; усечённое сообщение несёт
 * хвост «полный список — `todo_list`».
 */
export function buildTodosUpdatedContent(
  todos: TodoItem[] | null | undefined,
  language: string = 'ru',
): string {
  const list = todos ?? [];
  if (list.length === 0) return '';
  let abridged = false;
  const compact = list.map((item) => {
    const content = truncateText(item.content ?? '', STATE_ITEM_DESCRIPTION_MAX_CHARS);
    if (content === item.content) return item;
    abridged = true;
    return { ...item, content };
  });
  const markdown = renderTodosMarkdown(compact);
  if (!markdown) return '';
  const tail = language === 'en' ? TODOS_STATE_TAIL.en : TODOS_STATE_TAIL.ru;
  return `[TODO]\n${capStateContent(markdown, tail, abridged)}`;
}

export interface SyncStateMessagesDeps {
  contextConfig?: ContextFileRepository | null;
  language?: string;
  /** Актуальный план проекта (`project.plan`) — источник `plan_updated`. */
  plan?: ProjectPlan | null;
  /** ADR-070 §2.8: активный агент — источник `agent_switch` (если задан). */
  agentRole?: string;
  /** ADR-070 §2.9.1: недоступные сейчас тулы (причина `mode`/`role`). */
  unavailableTools?: UnavailableTool[];
}

/**
 * Изменение содержимого уже существующего state-сообщения (ADR-070 §2.8).
 *
 * `appendRequired` — обновление на месте **невозможно** без мутации: сообщение
 * принадлежит другому миру/сессии (`origin !== 'local'` либо `remote:`-id).
 * Вызывающая сторона добавляет новое сообщение и помечает предыдущее
 * `disabled: true` (прежнее поведение).
 */
export interface StateMessageUpdate {
  /** `id` существующего state-сообщения. */
  id: string;
  /** Тип state-сообщения (нужен для fallback-дозаписи). */
  type: StateMessageType;
  /** Новое содержимое. */
  content: string;
  /** Обновление на месте невозможно (чужой мир/сессия) — нужно новое сообщение. */
  appendRequired: boolean;
}

export interface SyncStateMessagesResult {
  /** Новые state-сообщения (мутаций не требуют). */
  added: Message[];
  /** Существующие локальные state-сообщения с изменившимся содержимым. */
  updated: StateMessageUpdate[];
  changed: boolean;
}

/** Последнее state-сообщение указанного типа в истории (или null). */
export function findLastStateMessage(messages: Message[], type: StateMessageType): Message | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.metadata?.state === true && msg.metadata?.type === type) return msg;
  }
  return null;
}

/**
 * Сообщение нельзя обновить на месте: оно принадлежит другому миру/сессии.
 *
 * ADR-042: id удалённых сущностей — `remote:<uuid>`, а `origin` сообщения
 * говорит о его происхождении (`inherited`/`merged`/`crosspost`) — такая
 * запись — чужая копия, и переписывать её локально нельзя.
 */
function isForeignStateMessage(message: Message): boolean {
  const origin = typeof message.origin === 'string' ? message.origin : '';
  if (origin !== '' && origin !== 'local') return true;
  return typeof message.id === 'string' && message.id.startsWith('remote:');
}

/**
 * Идемпотентно синхронизирует состояние режима/плана/todo с историей.
 *
 * Возвращает **дескрипторы** изменений, ничего не записывая: добавленные
 * сообщения и список существующих сообщений, у которых изменилось содержимое.
 * Применяет их `applyStateMessageSync` (точечные записи порта).
 */
export function syncStateMessages(
  session: Session,
  deps: SyncStateMessagesDeps,
): SyncStateMessagesResult {
  const language = deps.language || session.settings.language || 'ru';
  const unavailableTools = deps.unavailableTools ?? [];
  const candidates: Array<{ type: StateMessageType; content: string }> = [
    {
      type: 'mode_change',
      content: buildModeChangeContent(
        session.mode ?? 'act',
        session.settings.planMode ?? 'auto',
        Boolean(session.planApproved),
        language,
        deps.contextConfig,
        unavailableTools,
      ),
    },
  ];
  if (deps.agentRole) {
    candidates.push({
      type: 'agent_switch',
      content: buildAgentSwitchContent(deps.agentRole, language, unavailableTools),
    });
  }
  candidates.push(
    { type: 'plan_updated', content: buildPlanUpdatedContent(deps.plan ?? null, language) },
    { type: 'todos_updated', content: buildTodosUpdatedContent(session.todos ?? [], language) },
  );

  const added: Message[] = [];
  const updated: StateMessageUpdate[] = [];
  for (const { type, content } of candidates) {
    if (content === '') continue; // пустые не добавляем
    const last = findLastStateMessage(session.messages, type);
    // Без изменений — идемпотентно. Отключённое сообщение актуальным не
    // считается: активной копии нет — нужна новая.
    if (last && !last.disabled && last.content === content) continue;
    if (last && !last.disabled) {
      // ADR-070 §2.8: обновляем существующее — иначе каждое изменение плана/todo
      // оставляло бы в контексте ещё одну копию снимка состояния.
      updated.push({ id: last.id, type, content, appendRequired: isForeignStateMessage(last) });
      continue;
    }
    added.push(createStateMessage(type, content));
  }

  return { added, updated, changed: added.length > 0 || updated.length > 0 };
}

/**
 * Порт точечной записи сессии, нужный применению state-сообщений.
 * Структурно совместим с `SessionManager` (инвариант 2/ADR-144: только
 * точечные мутации — ни `save`, ни `saveSession`).
 */
export interface StateMessageWritePort {
  appendMessage(sessionId: string, message: Message): Promise<Message>;
  mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>>;
}

export interface ApplyStateMessagesResult {
  /** Сколько сообщений обновлено на месте. */
  updated: number;
  /** Сколько сообщений добавлено (включая fallback-путь после неудачи мутации). */
  added: number;
}

/**
 * Применяет результат `syncStateMessages` к истории и к локальной сессии хода.
 *
 * - `updated` → `mutateMessage` (`content`/`parts`); локальный объект в
 *   `session.messages` правится в том же ходе, иначе сборка запроса следующего
 *   шага увидела бы старое содержимое;
 * - обновление невозможно (`appendRequired` / сообщение исчезло / ошибка
 *   записи) — прежнее поведение: добавляем новое сообщение, предыдущее
 *   помечаем `disabled: true` (best-effort);
 * - `added` → `appendMessage` (ADR-148: точечная дозапись, история не читается).
 *
 * Мутация идёт без `touchUpdatedAt`: служебное состояние не должно «оживлять»
 * сессию в списках (паритет с прежним `saveSession`).
 */
export async function applyStateMessageSync(
  session: Session,
  sync: SyncStateMessagesResult,
  port: StateMessageWritePort,
): Promise<ApplyStateMessagesResult> {
  let updated = 0;
  let added = 0;

  for (const change of sync.updated) {
    const previous = session.messages.find((message) => message.id === change.id) ?? null;
    const applied = change.appendRequired
      ? false
      : await mutateStateMessageContent(port, session.id, change);
    if (applied) {
      // Локальная синхронизация: тот же объект, что в `session.messages`.
      if (previous) {
        previous.content = change.content;
        previous.parts = [makeTextPart(change.content)];
      }
      updated += 1;
      continue;
    }
    // Fallback (remote/ошибка мутации) — прежнее поведение.
    if (previous && !previous.disabled) {
      await disableStateMessage(port, session.id, previous);
    }
    const created = createStateMessage(change.type, change.content);
    await port.appendMessage(session.id, created);
    session.messages.push(created);
    added += 1;
  }

  for (const message of sync.added) {
    await port.appendMessage(session.id, message);
    session.messages.push(message);
    added += 1;
  }

  return { updated, added };
}

/** Точечная мутация содержимого state-сообщения. `false` — не удалось. */
async function mutateStateMessageContent(
  port: StateMessageWritePort,
  sessionId: string,
  change: StateMessageUpdate,
): Promise<boolean> {
  try {
    const result = await port.mutateMessage(sessionId, change.id, (message) => {
      message.content = change.content;
      message.parts = [makeTextPart(change.content)];
    });
    return result.found;
  } catch {
    // Ошибка записи обновления не роняет ход: сработает fallback-ветка.
    return false;
  }
}

/** Пометить предыдущее state-сообщение отключённым (best-effort). */
async function disableStateMessage(
  port: StateMessageWritePort,
  sessionId: string,
  message: Message,
): Promise<void> {
  try {
    const result = await port.mutateMessage(sessionId, message.id, (target) => {
      target.disabled = true;
    });
    if (result.found) message.disabled = true;
  } catch {
    // Сбой отключения старой копии не должен ломать ход.
  }
}
