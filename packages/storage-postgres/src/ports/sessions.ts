/**
 * Порт `SessionRepository` поверх PostgreSQL (ADR-097, волна 3b).
 *
 * Группа портов **сессий** PostgreSQL-драйвера: единственная фабрика
 * `buildSessionPorts(deps)` собирает `StorageContext['sessions']`.
 *
 * Семантика — паритет с файловой (`FileStore`) и in-memory
 * (`MemorySessionRepository`) реализациями:
 *   - `save` — **одна транзакция**: upsert строки `sessions` + **полная замена**
 *     child-таблиц (`messages`/`session_references`/`checkpoints`/`sticky_notes`):
 *     `DELETE … WHERE session_id` + массовый `INSERT` (по чанкам);
 *   - `appendMessage`/`updateMessage` — **точечные** операции над одной строкой
 *     `messages` в транзакции под тем же per-session advisory-локом, без
 *     перезаписи истории: append берёт `seq = MAX(seq)+1`, update целится по
 *     `seq` (fallback — `id`) и не меняет `id`/`seq`/`created_at`; обе операции
 *     обновляют `sessions.updated_at`;
 *   - `mutateHistory` пишет историю **диффом** относительно снимка, прочитанного
 *     в той же транзакции до мутатора (ADR-148 этап 1): изменившиеся строки —
 *     `UPDATE` по `message_uid`, новые позиции — `INSERT`, пропавшие —
 *     `DELETE`; неизменённые строки не пишутся вовсе. Сопоставление — по
 *     доменному `id` (жадно, в порядке появления), поэтому вставка/удаление в
 *     середине не «съедает» соседа, а `message_uid`/`created_at` неизменённых
 *     записей сохраняются;
 *   - `seq` сообщений — **позиционный**: при записи драйвер нормализует его по
 *     порядку массива `1..n`. Это снимает legacy-коллизию `UNIQUE (session_id, seq)`
 *     (у старых сессий у всех сообщений `seq = 0`) и делает порядок однозначным;
 *     домен и так переставляет `seq = i+1` при ветвлении/merge — приведение к
 *     позиции смысла не меняет;
 *   - ADR-118 §2: `ord` — **монотонный** счётчик порядка записи в историю
 *     (выдаётся портом при материализации: `MAX(ord)+1` по сессии, под тем же
 *     per-session advisory-локом). Ранее выданные значения **не
 *     перенумеровываются**: `save()` сохраняет `ord` сообщения как есть, а
 *     `updateMessage` пишет `ord = COALESCE(messages.ord, …)` (уже выданное
 *     значение сохраняется; ещё не выданное — legacy-строка — может его
 *     получить: так проставляет `ord` миграция данных ядра). Рядом живут
 *     аддитивные поля хода/шага/статуса (`turn_id`/`step_index`/`status`);
 *   - `id` сообщения **не уникален** в пределах сессии (legacy-дубликаты):
 *     PK `messages` — суррогатный `message_uid`, поэтому дубликаты `id`
 *     сохраняются без потерь (upsert по `id` их молча схлопывал);
 *   - per-session сериализация записи — транзакционный `pg_advisory_xact_lock`
 *     (держится до `COMMIT`; аналог per-session `AsyncLock` файловой реализации);
 *   - чтения (`load`/`list`/`listForUser`/`listForUserScope`/`search`) отдают
 *     **полную** `Session`; сообщения/child-строки подгружаются **батчем**
 *     (`WHERE session_id = ANY($1)`, без N+1); порядок сообщений — по `seq` с
 *     тайбрейкером `created_at`, затем `id` (детерминированное чтение);
 *   - `listLight` — метаданные без истории (`messages`/`checkpoints` пусты,
 *     child-таблицы не читаются; очередь `pendingMessages`/`steerInbox` —
 *     jsonb-колонки самой `sessions` — сохраняется): одна выборка из `sessions`
 *     тем же `WHERE`/порядком, что у `list`; `loadLight` — та же проекция по
 *     одному id (одна выборка по PK), но **без очереди** (`pendingMessages`/
 *     `steerInbox` пусты) — контракт порта: очередь нужна только recovery/
 *     автозапуску через `listLight`;
 *   - `loadMeta` — то же, что `loadLight`, но **с очередью** (`deserializeSessionLight`,
 *     ADR-148 этап 2): метаданные для сводки/«Стопа» без чтения истории;
 *   - `loadExtras` — child-наборы `references`/`stickyNotes` без истории
 *     (ADR-148 этап 5): две малые выборки по child-таблицам + `EXISTS` по
 *     сессии; нужны сводке сессии и заметкам, где история не нужна;
 *   - `getMessagesPage` — страница истории **прямо из таблицы `messages`**
 *     (`WHERE session_id = $1 [AND seq < $before] ORDER BY seq DESC LIMIT n`,
 *     `COUNT(*) OVER ()` — для `start_index`/`has_more`), без загрузки документа
 *     (ADR-148 этап 2);
 *   - точечные факты истории — тоже без документа (ADR-148 этап 4):
 *     `getMessageById` (одна строка по `id`), `countMessages` (`COUNT(*)` +
 *     `EXISTS`), `sumMediaBytes` (агрегат по jsonb `parts`),
 *     `getMessagesTail` (`ORDER BY seq DESC LIMIT n` с разворотом окна);
 *     все четыре — **чтения** без advisory-лока;
 *   - `list`/`listForUser*` сортируют `updated_at DESC`; архивированные сессии
 *     **не** отфильтровываются — это ответственность менеджера
 *     (`SessionManager.listSessions`, как и у файловой/memory реализаций);
 *   - `delete` отсутствующей — не ошибка; `load` отсутствующей → `null`;
 *     `list` пустого → `[]`; `addReference`/`removeReference` отсутствующей
 *     сессии → `throw`; `getReferences` отсутствующей → `[]`.
 *
 * `search` — подстрока без учёта регистра (`ILIKE`) по `title` и `content`
 * сообщений; индекс `messages_content_trgm_idx` (`pg_trgm`) уже заведён в
 * `001_init`. Символы `%`/`_`/`\` экранируются — семантика «подстрока», как у
 * `includes` файловой/memory реализаций.
 */

import type { PostgresConnection, PostgresExecutor } from '../pool.js';
import { jsonbParam } from '../json-param.js';
import type { Message, Session, SessionMeta, SessionReference } from '@itphx/synth-shared';
import { generateId, isServiceUserMessage, makeTextPart, nowISO, stripNullBytesDeep } from '@itphx/synth-shared';
import type {
  MessagesPage,
  MessagesPageOptions,
  MessageSearchHit,
  MessageSearchOptions,
  MessageSearchPage,
  MutateHistoryOptions,
  MutateHistoryResult,
  MutateMessageOptions,
  MutateMessageResult,
  MutateMetaOptions,
  MutateMetaResult,
  SessionExtras,
  SessionFilter,
  SessionRepository,
  StorageContext,
} from '@itphx/synth-core';
import type { PortDeps } from './deps.js';
import {
  checkpointRow,
  deserializeMessage,
  deserializeReference,
  deserializeSession,
  deserializeSessionLight,
  deserializeSessionMeta,
  deserializeSessionMetaDocument,
  deserializeStickyNote,
  emptySessionChildren,
  messageRow,
  referenceRow,
  serializeSession,
  stickyNoteRow,
  toMessageStatus,
  type CheckpointRow,
  type MessageRow,
  type SessionChildren,
  type SessionReferenceRow,
  type SessionRow,
  type StickyNoteRow,
} from './sessions-mapping.js';

/** Часть `StorageContext`, которой владеет группа `sessions`. */
export type SessionPorts = Pick<StorageContext, 'sessions'>;

/**
 * Колонки `sessions` (порядок — как в `001_init`).
 *
 * Экспортируется для unit-тестов сериализации (как `MESSAGE_MUTABLE_FIELDS`):
 * тест проверяет, что новая колонка (`worktree`, ADR-114) реально попадает в
 * `INSERT` и читается обратно.
 */
export const SESSION_FIELDS = [
  'id',
  'title',
  'icon',
  'color',
  'session_origin',
  'parent_id',
  // ADR-155 п. 5: id tool-вызова `task`, создавшего дочернюю сессию (миграция 052).
  'parent_call_id',
  'branch_point',
  'plan_approved',
  'mode',
  'mode_by_principal',
  'user_id',
  'owner_id',
  'project_id',
  // Маркер источника переноса — ключ дедупликации повторного импорта (миграция 033).
  'source_session_id',
  // ADR-114: привязка сессии к worktree (jsonb, миграция 023).
  'worktree',
  'todos',
  'prompt_states',
  'obfuscation_map',
  // PROP-145 (шаг 4a): ссылки обфускации сессии (jsonb, миграция 043).
  'obfuscation_refs',
  'status',
  'settings',
  'mcp_servers',
  'pending_messages',
  'steer_inbox',
  'current_stream',
  // Персистентное состояние ретрая (jsonb, миграция 030).
  'retry',
  'summarization_pending',
  'can_summarize',
  'created_at',
  'updated_at',
  'expires_at',
  'archived_at',
  // PROP-154 (Ф4): сессию погасил каскад архивации проекта (миграция 051).
  'archived_by_project',
  // PROP-154 (Ф3): отметка «сессия завершена» (момент + кто поставил; NULL — отметки нет).
  'completed_at',
  'completed_by',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
  'input_cost',
  'output_cost',
  'cache_read_cost',
  'cache_write_cost',
  'cache_hit_rate',
  // ADR-148 (этап 5): кэш занятости контекста (миграция 039).
  'context_tokens',
  'context_window',
] as const;

/** jsonb-колонки `sessions` (экспортируется для unit-тестов сериализации). */
export const SESSION_JSON_FIELDS: ReadonlySet<string> = new Set([
  'mode_by_principal',
  // ADR-114: привязка сессии к worktree (jsonb, миграция 023).
  'worktree',
  'todos',
  'prompt_states',
  'obfuscation_map',
  // PROP-145 (шаг 4a): ссылки обфускации сессии (jsonb, миграция 043).
  'obfuscation_refs',
  'status',
  'settings',
  'mcp_servers',
  'pending_messages',
  'steer_inbox',
  'current_stream',
  // Персистентное состояние ретрая (jsonb, миграция 030).
  'retry',
]);

/** Колонки `messages` (порядок — как в `001_init`; `028` — reasoning-подпись). */
export const MESSAGE_FIELDS = [
  'id',
  'session_id',
  'seq',
  // ADR-118 (миграция `029`): монотонный порядок записи, ход, шаг, статус.
  'ord',
  'role',
  'origin',
  'source_msg_id',
  'content',
  'parts',
  'tool_calls',
  'tool_call_id',
  'usage',
  'metadata',
  'prompt_meta',
  'debug_data',
  'summary_of',
  'model',
  'provider',
  'provider_type',
  'reasoning',
  'reasoning_signature',
  'reasoning_redacted',
  'source',
  'author',
  'agent_role',
  'mentions',
  'qa_pass',
  'qa_reason',
  'disabled',
  'pinned',
  'hidden',
  'ephemeral',
  'turn_id',
  'step_index',
  'status',
  'created_at',
] as const;

export const MESSAGE_JSON_FIELDS: ReadonlySet<string> = new Set([
  'parts',
  'tool_calls',
  'usage',
  'metadata',
  'prompt_meta',
  'debug_data',
  'summary_of',
  'reasoning_redacted',
  'mentions',
]);

/**
 * Колонки `messages`, которые заменяет `updateMessage`. Неизменяемые —
 * суррогатный `message_uid` (PK), доменный `id`, `session_id`, позиционный
 * `seq` и `created_at`: они сохраняются от исходной строки (цель ищется по
 * `seq`, fallback по `id`).
 *
 * ADR-118: `ord` — **не** перенумеровывается обновлением (он иммутабелен
 * после выдачи), поэтому в общий список изменяемых колонок он не входит:
 * `updateMessage` пишет его отдельной фразой `COALESCE(messages.ord, …)` —
 * уже выданное значение сохраняется, а ещё не выданное (legacy-строка) может
 * получить его (так проставляет `ord` миграция данных ядра).
 */
export const MESSAGE_MUTABLE_FIELDS = MESSAGE_FIELDS.filter(
  (field) => field !== 'id' && field !== 'session_id' && field !== 'seq'
    && field !== 'created_at' && field !== 'ord',
);

/**
 * Потолок хвоста истории (`getMessagesTail`, ADR-148 этап 4).
 *
 * Паритет с контрактом порта: источник истины — `MESSAGES_TAIL_MAX` и
 * `resolveMessagesTailLimit` в `packages/core/src/storage/ports/session-repository.ts`
 * (file/memory/менеджер используют его напрямую). Драйвер не тянет core
 * рантаймом (только `import type`, ADR-097), поэтому потолок и нормализация `n`
 * продублированы здесь — при правке синхронизируйте оба места.
 */
const MESSAGES_TAIL_LIMIT = 1000;

/** Обязательные поля сообщения: безопасные дефолты (паритет с file/memory). */
function prepareMessage(message: Message): Message {
  return {
    ...message,
    id: message.id || generateId(),
    origin: message.origin || 'local',
    parts: message.parts && message.parts.length > 0
      ? message.parts
      : [makeTextPart(message.content ?? '')],
    createdAt: message.createdAt || nowISO(),
  };
}

/**
 * ADR-118 §5: запись черновика частичного стрима — статус `streaming` либо
 * `metadata.streaming === true`.
 *
 * **Паритет с портом**: источник истины — `isDraftMessageWrite` в
 * `packages/core/src/storage/message-write.ts` (file/memory используют его
 * напрямую). Драйвер не тянет core рантаймом (только `import type`,
 * ADR-097), поэтому предикат продублирован здесь — при правке синхронизируйте
 * оба места.
 */
function isDraftMessageWrite(message: Message): boolean {
  return message.status === 'streaming' || message.metadata?.streaming === true;
}

/**
 * ADR-118 §5: поздняя запись черновика поверх **закрытого** сообщения
 * (терминальный статус `completed`/`cancelled`/`error`). Такая запись
 * игнорируется целиком — иначе черновик откатит шаг в `streaming` и затрёт
 * финальный текст.
 *
 * Паритет с `isStaleDraftWrite`/`isTerminalMessageStatus` из
 * `packages/core/src/storage/message-write.ts` (см. комментарий выше).
 * `target` принимает частичную запись (драйверу достаточно `status` из
 * `SELECT`), поэтому тип — `{ status }`, а не полный `Message`.
 */
function isStaleDraftWrite(target: { status: Message['status'] | null }, incoming: Message): boolean {
  const terminal = target.status === 'completed'
    || target.status === 'cancelled'
    || target.status === 'error';
  return terminal && isDraftMessageWrite(incoming);
}

/**
 * Максимальный выданный `ord` в истории (`0`, если `ord` ни у кого нет).
 * Нужен оптимистичной проверке `mutateHistory({ expectMaxOrd })`; считается по
 * свежему снимку в той же транзакции (отдельный `MAX(ord)` не требуется).
 */
function maxOrdOf(messages: Message[]): number {
  return messages.reduce((acc, message) => {
    const ord = Number.isFinite(message.ord) ? (message.ord as number) : 0;
    return ord > acc ? ord : acc;
  }, 0);
}

/**
 * `seq` — позиционный (порядок массива истории), нормализация `1..n`.
 * `ord` не трогается: монотонный и иммутабельный после выдачи (ADR-118 §2).
 */
function normalizeMessageSeq(messages: Message[]): void {
  messages.forEach((message, index) => {
    message.seq = index + 1;
  });
}

/**
 * Выдать `ord` сообщениям без него (`mutateHistory`: добавление
 * мутатором/импортом) — подряд в порядке массива, от `max(ord)+1`. Ранее
 * выданные значения не перенумеровываются; иначе новые записи сортировались бы
 * в начало истории. Возвращает число выданных `ord`.
 */
function assignMissingOrd(messages: Message[]): number {
  let next = maxOrdOf(messages) + 1;
  let assigned = 0;
  for (const message of messages) {
    if (Number.isFinite(message.ord)) continue;
    message.ord = next++;
    assigned++;
  }
  return assigned;
}

/**
 * ADR-118 §2: `ord` — **монотонный** счётчик порядка записи в историю сессии
 * (выдаётся при материализации, ранее выданные значения не перенумеровываются).
 *
 * Правило выдачи — инвариант «**никогда не назад**», проверяется здесь, на
 * границе хранения: принимается `max(запрошенный, nextOrd)`, где `nextOrd`
 * (`COALESCE(MAX(ord), 0) + 1`) посчитан в той же транзакции под per-session
 * advisory-локом — два параллельных append'а не получат один `ord`.
 *
 * Запрошенный номер может оказаться меньше последнего выданного: материализация
 * записи не совпадает с моментом приёма (реплика ждёт в очереди, пока шаги
 * текущего хода получают свои `ord`). Сохранить его — значит поставить
 * сообщение выше записи, созданной раньше (порядок ленты против порядка чтения).
 * Растёт только счётчик: уже выданные значения не перенумеровываются, а импорт
 * и миграция пишут возрастающие `ord`, для которых `Math.max` — тождество.
 *
 * Экспортируется для unit-тестов (живая БД не нужна).
 */
export function resolveOrd(requested: unknown, nextOrd: number): number {
  return Number.isFinite(requested) ? Math.max(requested as number, nextOrd) : nextOrd;
}

const REFERENCE_FIELDS = [
  'id',
  'session_id',
  'ref_session_id',
  'label',
  'message_range',
  'auto_summary',
  'ordinal',
  'created_at',
] as const;

const REFERENCE_JSON_FIELDS: ReadonlySet<string> = new Set(['message_range']);

const CHECKPOINT_FIELDS = ['id', 'session_id', 'messages', 'created_at'] as const;

const CHECKPOINT_JSON_FIELDS: ReadonlySet<string> = new Set(['messages']);

const NOTE_FIELDS = ['id', 'session_id', 'content', 'disabled', 'created_at', 'updated_at'] as const;

const NOTE_JSON_FIELDS: ReadonlySet<string> = new Set();

/** Размер пакета строк в одном `INSERT` (лимит параметров протокола — 65535). */
const INSERT_CHUNK_SIZE = 200;

/** Значение для jsonb-колонки: нативный объект/массив → JSON-строка (NUL — вычищены). */
export function jsonParam(value: unknown): string | null {
  return jsonbParam(value);
}

/**
 * Значения строки в порядке колонок (jsonb — сериализуются, `undefined` → `NULL`).
 * Экспортирован для unit-тестов сериализации (NUL не должен доходить до PG).
 */
export function rowValues(
  row: Record<string, unknown>,
  fields: readonly string[],
  jsonFields: ReadonlySet<string>,
): unknown[] {
  return fields.map((field) => (jsonFields.has(field) ? jsonParam(row[field]) : row[field] ?? null));
}

/** Экранирование спецсимволов `LIKE` — подстрока ищется буквально. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Поиск по истории (`searchMessages`): минимальная длина термина, радиус
 * сниппета и размер выборки строк за один SQL-запрос.
 *
 * Паритет с core `sessions/search.ts` (`MIN_SEARCH_TERM_LENGTH`,
 * `SNIPPET_RADIUS`): драйвер не тянет core рантаймом (только `import type`,
 * ADR-097), поэтому нормализация терминов и сниппет продублированы здесь —
 * при правке синхронизируйте оба места.
 */
const SEARCH_MIN_TERM_LENGTH = 3;
const SEARCH_SNIPPET_RADIUS = 60;
/** Запас выборки строк: JS-фильтр (`isServiceUserMessage`/`metadata.command`) отсеивает часть. */
const SEARCH_FETCH_BATCH = 200;

/** Нормализация запроса: trim, split по пробелам, длина ≥ 3, lowercase, dedupe. */
function normalizeSearchTerms(query: string): string[] {
  if (typeof query !== 'string') return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of query.trim().split(/\s+/)) {
    const term = raw.toLowerCase();
    if (term.length < SEARCH_MIN_TERM_LENGTH) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

/** Совпадение всех терминов (AND, case-insensitive): число вхождений и первый индекс. */
function matchSearchText(text: string, terms: string[]): { count: number; firstIndex: number } {
  if (typeof text !== 'string' || text.length === 0 || terms.length === 0) {
    return { count: 0, firstIndex: -1 };
  }
  const lower = text.toLowerCase();
  let count = 0;
  let firstIndex = -1;
  for (const term of terms) {
    if (!term) return { count: 0, firstIndex: -1 };
    let from = 0;
    let found = false;
    while (from <= lower.length - term.length) {
      const idx = lower.indexOf(term, from);
      if (idx < 0) break;
      found = true;
      count += 1;
      if (firstIndex < 0 || idx < firstIndex) firstIndex = idx;
      from = idx + term.length;
    }
    if (!found) return { count: 0, firstIndex: -1 };
  }
  return { count, firstIndex };
}

/** Сниппет вокруг первого совпадения (±60 символов, пробелы схлопнуты, `…` по краям). */
function buildSearchSnippet(text: string, terms: string[]): string {
  const collapsed = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return '';
  const { firstIndex } = matchSearchText(collapsed, terms);
  const idx = firstIndex >= 0 ? firstIndex : 0;
  const lower = collapsed.toLowerCase();
  let matchedLength = 0;
  for (const term of terms) {
    if (term && lower.startsWith(term, idx)) matchedLength = Math.max(matchedLength, term.length);
  }
  const start = Math.max(0, idx - SEARCH_SNIPPET_RADIUS);
  const end = Math.min(collapsed.length, Math.max(idx + SEARCH_SNIPPET_RADIUS, idx + matchedLength));
  const prefix = start > 0 ? '…' : '';
  const suffix = end < collapsed.length ? '…' : '';
  return `${prefix}${collapsed.slice(start, end).trim()}${suffix}`;
}

/** Пакетный upsert строк (по частям, чтобы не упираться в лимит параметров). */
async function upsertRows(
  tx: PostgresExecutor,
  table: string,
  fields: readonly string[],
  rows: Array<Record<string, unknown>>,
  jsonFields: ReadonlySet<string>,
  conflictKey: readonly string[],
): Promise<void> {
  if (rows.length === 0) return;

  const updatable = fields.filter((field) => !conflictKey.includes(field));
  const conflictAction = updatable.length > 0
    ? `DO UPDATE SET ${updatable.map((field) => `${field} = EXCLUDED.${field}`).join(', ')}`
    : 'DO NOTHING';

  for (let offset = 0; offset < rows.length; offset += INSERT_CHUNK_SIZE) {
    const chunk = rows.slice(offset, offset + INSERT_CHUNK_SIZE);
    const valuesSql = chunk
      .map((_row, rowIndex) =>
        `(${fields.map((_field, colIndex) => `$${rowIndex * fields.length + colIndex + 1}`).join(', ')})`,
      )
      .join(', ');
    const params = chunk.flatMap((row) => rowValues(row, fields, jsonFields));

    await tx.query(
      `INSERT INTO ${table} (${fields.join(', ')}) VALUES ${valuesSql} ` +
        `ON CONFLICT (${conflictKey.join(', ')}) ${conflictAction}`,
      params,
    );
  }
}

/**
 * Пакетный `INSERT` строк без `ON CONFLICT` (по частям, чтобы не упираться в
 * лимит параметров). Вызывается после `DELETE … WHERE session_id` — полная
 * замена child-строк в той же транзакции.
 */
async function insertRows(
  tx: PostgresExecutor,
  table: string,
  fields: readonly string[],
  rows: Array<Record<string, unknown>>,
  jsonFields: ReadonlySet<string>,
): Promise<void> {
  if (rows.length === 0) return;

  for (let offset = 0; offset < rows.length; offset += INSERT_CHUNK_SIZE) {
    const chunk = rows.slice(offset, offset + INSERT_CHUNK_SIZE);
    const valuesSql = chunk
      .map((_row, rowIndex) =>
        `(${fields.map((_field, colIndex) => `$${rowIndex * fields.length + colIndex + 1}`).join(', ')})`,
      )
      .join(', ');
    const params = chunk.flatMap((row) => rowValues(row, fields, jsonFields));

    await tx.query(
      `INSERT INTO ${table} (${fields.join(', ')}) VALUES ${valuesSql}`,
      params,
    );
  }
}

/**
 * Канонический вид значения для сравнения строк: `jsonb` в PostgreSQL **не
 * сохраняет порядок ключей** (объект читается с отсортированными ключами),
 * поэтому сравнение через `JSON.stringify` давало бы ложные «изменения» у
 * каждой записи с jsonb-полем (`parts`/`metadata`/`usage`…).
 */
function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalValue(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Равны ли значения колонки в снимке и в новой записи (jsonb — канонически). */
function sameColumnValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || left === undefined || right === null || right === undefined) return false;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  return canonicalValue(left) === canonicalValue(right);
}

/** Полная замена child-строк сессии: `DELETE` + массовый `INSERT`. */
async function replaceRows(
  tx: PostgresExecutor,
  table: string,
  fields: readonly string[],
  rows: Array<Record<string, unknown>>,
  jsonFields: ReadonlySet<string>,
  sessionId: string,
): Promise<void> {
  await tx.query(`DELETE FROM ${table} WHERE session_id = $1`, [sessionId]);
  await insertRows(tx, table, fields, rows, jsonFields);
}

/** `WHERE` для `list`/`search` (фильтры — по колонкам `sessions`). */
function buildListWhere(filter?: SessionFilter): { sql: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filter?.projectId) {
    params.push(filter.projectId);
    conditions.push(`s.project_id = $${params.length}`);
  }
  if (filter?.userId) {
    params.push(filter.userId);
    conditions.push(`s.user_id = $${params.length}`);
  }
  if (filter?.parentId !== undefined) {
    if (filter.parentId === null) {
      conditions.push('s.parent_id IS NULL');
    } else {
      params.push(filter.parentId);
      conditions.push(`s.parent_id = $${params.length}`);
    }
  }
  if (filter?.search) {
    params.push(`%${escapeLike(filter.search)}%`);
    const pattern = `$${params.length}`;
    conditions.push(
      `(s.title ILIKE ${pattern} OR EXISTS (` +
        `SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content ILIKE ${pattern}))`,
    );
  }

  return { sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

/** `SessionRepository` поверх PostgreSQL. */
export class PostgresSessionRepository implements SessionRepository {
  constructor(private readonly _connection: PostgresConnection) {}

  async load(sessionId: string): Promise<Session | null> {
    const rows = await this._connection.query<SessionRow>(
      'SELECT * FROM sessions WHERE id = $1',
      [sessionId],
    );
    const row = rows[0];
    if (!row) return null;

    const children = await this._loadChildren([sessionId]);
    return deserializeSession(row, children.get(sessionId) ?? emptySessionChildren());
  }

  /**
   * Запись сессии: одна транзакция, per-session advisory-лок, **полная замена**
   * истории и child-таблиц. `seq` сообщений нормализуется позиционно (`1..n`),
   * дубликаты `id` сохраняются как есть.
   */
  async save(session: Session): Promise<void> {
    await this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, session.id);
      await this._writeSession(tx, session);
    });
  }

  /**
   * Запись полного документа сессии под уже взятым advisory-локом: upsert
   * строки `sessions` + запись child-таблиц. Общий помощник `save` (полная
   * замена) и `mutateHistory` (дифф истории).
   *
   * `opts.baselineMessages` — снимок истории, прочитанный **в этой же
   * транзакции до мутатора** (`mutateHistory`): с ним `messages` пишутся
   * диффом (`_writeMessagesDiff`) — только изменившиеся строки, а не вся
   * таблица (ADR-148 этап 1). Путь `save`
   * (create/import/migrate/перенос backend'а) baseline не передаёт и остаётся
   * полной заменой.
   */
  private async _writeSession(
    tx: PostgresExecutor,
    session: Session,
    opts?: { baselineMessages?: MessageRow[] },
  ): Promise<void> {
    const sessionRow = serializeSession(session);
    const referenceRows = (session.references ?? []).map((ref, index) =>
      referenceRow(session.id, ref, index),
    );
    const checkpointRows = (session.checkpoints ?? []).map(checkpointRow);
    const noteRows = (session.stickyNotes ?? []).map((note) => stickyNoteRow(session.id, note));

    await upsertRows(tx, 'sessions', SESSION_FIELDS, [sessionRow], SESSION_JSON_FIELDS, ['id']);

    if (opts?.baselineMessages) {
      // Мутация истории: пишем диффом — неизменённые записи не трогаются вовсе.
      await this._writeMessagesDiff(tx, session.id, opts.baselineMessages, session.messages ?? []);
    } else {
      // `seq` — позиция сообщения в массиве (`1..n`): снимает legacy-коллизию
      // `UNIQUE (session_id, seq)` (у старых сессий `seq = 0` у всех) и делает
      // порядок однозначным. Дубликаты `id` сообщений сохраняются (PK — суррогатный).
      const messageRows = (session.messages ?? []).map((msg, index) =>
        messageRow(msg, session.id, index + 1),
      );
      // Сообщения — полная замена в той же транзакции: `DELETE` + массовый
      // `INSERT`. Дубликаты `id` допустимы (суррогатный PK `message_uid`);
      // уникальность `(session_id, seq)` выполняется по построению (позиция).
      await replaceRows(tx, 'messages', MESSAGE_FIELDS, messageRows, MESSAGE_JSON_FIELDS, session.id);
    }

    // Ссылки — полная замена (паритет с файловой реализацией: `save`
    // перезаписывает `session.references` целиком); `id`/`ordinal` — свежие,
    // дубликаты одной `ref_session_id` допустимы (разные диапазоны).
    await replaceRows(
      tx,
      'session_references',
      REFERENCE_FIELDS,
      referenceRows,
      REFERENCE_JSON_FIELDS,
      session.id,
    );

    await replaceRows(tx, 'checkpoints', CHECKPOINT_FIELDS, checkpointRows, CHECKPOINT_JSON_FIELDS, session.id);

    await replaceRows(tx, 'sticky_notes', NOTE_FIELDS, noteRows, NOTE_JSON_FIELDS, session.id);
  }

  /**
   * Диффная запись истории (ADR-148 этап 1): в таблицу `messages` попадают
   * только строки, которые действительно изменились.
   *
   * `baseline` — строки истории, прочитанные в этой же транзакции **до**
   * мутатора (порядок — `seq, created_at, id`); `next` — история после
   * мутатора с уже нормализованными `seq` (`1..n`, позиция) и выданными `ord`.
   *
   * Сопоставление — по доменному `id` (жадно, в порядке появления): так
   * вставка/удаление в середине не «съедает» соседа, а неизменённые записи
   * остаются со своим `message_uid`, `created_at` и `id`. Legacy-дубли `id`
   * разводятся очередью (первая неиспользованная строка с тем же `id`), то
   * есть дубликаты сохраняются, как и при полной замене.
   *
   * Порядок операций важен: сначала `DELETE` пропавших строк (освобождает
   * позиции), затем увод `seq`-сдвигаемых строк в отрицательные значения
   * (`UNIQUE (session_id, seq)` проверяется построчно — сдвиг одним `UPDATE`
   * невозможен), затем точечные `UPDATE` по `message_uid` и `INSERT` новых
   * позиций.
   */
  private async _writeMessagesDiff(
    tx: PostgresExecutor,
    sessionId: string,
    baseline: MessageRow[],
    next: Message[],
  ): Promise<void> {
    if (baseline.length === 0 && next.length === 0) return;

    // Целевые строки: `seq` — позиция в массиве (`1..n`), как у полной записи.
    const targets = next.map((message, index) => messageRow(message, sessionId, index + 1));

    const byId = new Map<string, MessageRow[]>();
    for (const row of baseline) {
      const bucket = byId.get(row.id);
      if (bucket) bucket.push(row);
      else byId.set(row.id, [row]);
    }

    const matched = new Set<MessageRow>();
    const updates: Array<{ row: MessageRow; index: number }> = [];
    const inserts: number[] = [];

    for (let index = 0; index < next.length; index++) {
      const target = next[index]!;
      const bucket = byId.get(target.id);
      const row = bucket && bucket.length > 0 ? bucket.shift()! : undefined;
      if (!row) {
        inserts.push(index);
        continue;
      }
      matched.add(row);
      updates.push({ row, index });
    }

    const removed = baseline
      .filter((row) => !matched.has(row))
      .map((row) => row.message_uid ?? null)
      .filter((uid): uid is string | number => uid !== null);

    // 1. Пропавшие строки (укоротили/вырезали историю) — `DELETE` по PK.
    if (removed.length > 0) {
      await tx.query('DELETE FROM messages WHERE message_uid = ANY($1::bigint[])', [removed]);
    }

    // 2. Сдвигаемые позиции временно уводим в отрицательные `seq`: позиция
    //    позиционна (`1..n`), а уникальность `(session_id, seq)` проверяется
    //    построчно, поэтому сдвиг нельзя выполнить одним `UPDATE`.
    const shifted = updates.filter(({ row, index }) => Number(row.seq) !== index + 1);
    for (let offset = 0; offset < shifted.length; offset += INSERT_CHUNK_SIZE) {
      const chunk = shifted.slice(offset, offset + INSERT_CHUNK_SIZE);
      const valuesSql = chunk
        .map((_item, rowIndex) => `($${rowIndex * 2 + 1}::bigint, $${rowIndex * 2 + 2}::integer)`)
        .join(', ');
      const params = chunk.flatMap(({ row, index }) => [row.message_uid ?? null, -(index + 1)]);
      await tx.query(
        `UPDATE messages AS m SET seq = v.seq FROM (VALUES ${valuesSql}) AS v(uid, seq) `
          + 'WHERE m.message_uid = v.uid',
        params,
      );
    }

    // 3. Изменившиеся поля — точечный `UPDATE` по `message_uid`; неизменённые
    //    строки не пишутся вовсе. Иммутабельные `id`/`created_at` сохраняются
    //    от исходной строки; `seq` — позиционный, пишется вместе с диффом.
    for (const { row, index } of updates) {
      const target = targets[index]!;
      // Снимок строки в той же сериализованной форме, что и целевая: сравнение
      // не зависит от того, как домен разложил `content`/`parts` при чтении.
      const current = messageRow(deserializeMessage(row), sessionId, Number(row.seq));
      const changed = MESSAGE_FIELDS.filter(
        (field) => field !== 'session_id' && !sameColumnValue(current[field], target[field]),
      );
      if (changed.length === 0) continue;

      const params = rowValues(target, changed, MESSAGE_JSON_FIELDS);
      const setSql = changed.map((field, paramIndex) => `${field} = $${paramIndex + 1}`).join(', ');
      await tx.query(
        `UPDATE messages SET ${setSql} WHERE message_uid = $${params.length + 1}`,
        [...params, row.message_uid ?? null],
      );
    }

    // 4. Новые позиции — `INSERT` с позиционным `seq` и выданным `ord`.
    if (inserts.length > 0) {
      await insertRows(
        tx,
        'messages',
        MESSAGE_FIELDS,
        inserts.map((index) => targets[index]!),
        MESSAGE_JSON_FIELDS,
      );
    }
  }

  /**
   * Точечная дозапись сообщения (`SessionRepository.appendMessage`): одна
   * транзакция + per-session advisory-лок (как у `save`), `seq = MAX(seq)+1`
   * вычисляется в той же транзакции, `INSERT` одной строки, обновление
   * `sessions.updated_at`. Остальная история не перезаписывается.
   *
   * ADR-118 §2: `ord` — **монотонный** счётчик сессии (`MAX(ord)+1` по
   * сессии), выдаётся в момент материализации записи в историю; ранее
   * выданные значения не перенумеровываются. Инвариант «никогда не назад»
   * enforced здесь (`resolveOrd`): запрошенный вызывающим `ord` принимается,
   * только если он больше последнего выданного, иначе запись получает
   * `MAX(ord)+1`. `MAX(ord)` считается в этой же транзакции под advisory-локом
   * сессии, поэтому два параллельных append'а не получат один номер.
   */
  async appendMessage(sessionId: string, message: Message): Promise<Message | null> {
    const prepared = prepareMessage(message);

    return this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);

      const present = await tx.query<{ present: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present',
        [sessionId],
      );
      if (present[0]?.present !== true) return null;

      const next = await tx.query<{ seq: string | number; ord: string | number }>(
        'SELECT COALESCE(MAX(seq), 0) + 1 AS seq, COALESCE(MAX(ord), 0) + 1 AS ord '
          + 'FROM messages WHERE session_id = $1',
        [sessionId],
      );
      const seq = Number(next[0]?.seq ?? 1);
      prepared.ord = resolveOrd(prepared.ord, Number(next[0]?.ord ?? 1));

      const row = messageRow(prepared, sessionId, seq);
      const placeholders = MESSAGE_FIELDS.map((_, index) => `$${index + 1}`).join(', ');
      const inserted = await tx.query<MessageRow>(
        `INSERT INTO messages (${MESSAGE_FIELDS.join(', ')}) VALUES (${placeholders}) RETURNING *`,
        rowValues(row, MESSAGE_FIELDS, MESSAGE_JSON_FIELDS),
      );

      await tx.query('UPDATE sessions SET updated_at = now() WHERE id = $1', [sessionId]);

      const insertedRow = inserted[0];
      return insertedRow ? deserializeMessage(insertedRow) : null;
    });
  }

  /**
   * Точечное обновление сообщения (`SessionRepository.updateMessage`): одна
   * транзакция + per-session advisory-лок; цель — по `seq` (первая по
   * `seq, created_at, id`), fallback по `id`. `message_uid`/`id`/`seq`/
   * `created_at` исходной строки не меняются, `sessions.updated_at` обновляется.
   *
   * ADR-118: `ord` не перенумеровывается — уже выданное значение сохраняется
   * (`COALESCE(messages.ord, …)`), а ещё не выданное (legacy-строка без
   * `ord`) может быть проставлено (миграция данных ядра).
   */
  async updateMessage(sessionId: string, message: Message): Promise<Message | null> {
    const prepared = prepareMessage(message);
    const row = messageRow(prepared, sessionId, prepared.seq);
    const setClauses = MESSAGE_MUTABLE_FIELDS.map(
      (field, index) => `${field} = $${index + 1}`,
    );
    const params = rowValues(row, MESSAGE_MUTABLE_FIELDS, MESSAGE_JSON_FIELDS);
    if (prepared.ord !== undefined && prepared.ord !== null) {
      params.push(prepared.ord);
      setClauses.push(`ord = COALESCE(messages.ord, $${params.length})`);
    }
    const setSql = setClauses.join(', ');

    return this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);

      const target = await this._findMessageTarget(tx, sessionId, prepared);
      if (!target) return null;

      // ADR-118 §5: поздняя запись черновика не «воскрешает» закрытый шаг —
      // ни строки, ни `sessions.updated_at` не трогаем, отдаём текущую запись.
      if (isStaleDraftWrite(target, prepared)) {
        const current = await tx.query<MessageRow>(
          'SELECT * FROM messages WHERE message_uid = $1',
          [target.uid],
        );
        const currentRow = current[0];
        return currentRow ? deserializeMessage(currentRow) : null;
      }

      const updated = await tx.query<MessageRow>(
        `UPDATE messages SET ${setSql} WHERE message_uid = $${params.length + 1} RETURNING *`,
        [...params, target.uid],
      );
      await tx.query('UPDATE sessions SET updated_at = now() WHERE id = $1', [sessionId]);

      const updatedRow = updated[0];
      return updatedRow ? deserializeMessage(updatedRow) : null;
    });
  }

  /**
   * Атомарная правка метаданных (порт `SessionRepository.mutateMeta`): одна
   * транзакция, `pg_advisory_xact_lock` **до** чтения строки `sessions`.
   *
   * Пишется только строка `sessions` (`UPDATE` по `SESSION_FIELDS`); child-таблицы
   * (`messages`/`session_references`/`checkpoints`/`sticky_notes`) не трогаются —
   * параллельный `appendMessage` не теряется. Очередь (`pending_messages`/
   * `steer_inbox`) — колонки самой записи, читаются свежими и пишутся обратно.
   */
  async mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>> {
    return this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);

      const rows = await tx.query<SessionRow>('SELECT * FROM sessions WHERE id = $1', [sessionId]);
      const row = rows[0];
      if (!row) return { found: false };

      // `shouldWrite`: мутатор работает с клоном; при отказе от записи `UPDATE`
      // не выполняется, а `session` — снимок **до** мутатора (без алиасинга).
      const snapshot = deserializeSessionMetaDocument(row);
      const baseline = opts?.shouldWrite ? structuredClone(snapshot) : undefined;
      const meta = opts?.shouldWrite ? structuredClone(snapshot) : snapshot;
      const value = mutator(meta);
      if (opts?.shouldWrite && !opts.shouldWrite(value)) {
        return { found: true, value, session: baseline! };
      }
      // Идентичность сессии неизменяема (строку адресует `id`).
      meta.id = sessionId;
      if (opts?.touchUpdatedAt !== false) meta.updatedAt = nowISO();

      // Паритет с file/memory: возврат — санитизированное значение (NUL-байты
      // несовместимы с PostgreSQL; так же их чистит `jsonParam` при записи).
      const sanitized = stripNullBytesDeep(meta);
      // `serializeSession` строит значения по колонкам `sessions`; child-наборы
      // сюда не входят. `id` в SET — то же значение (строку уже заблокировали).
      const values = rowValues(serializeSession(sanitized), SESSION_FIELDS, SESSION_JSON_FIELDS);
      const setClauses = SESSION_FIELDS.map((field, index) => `${field} = $${index + 1}`);
      await tx.query(
        `UPDATE sessions SET ${setClauses.join(', ')} WHERE id = $${SESSION_FIELDS.length + 1}`,
        [...values, sessionId],
      );

      return { found: true, value, session: sanitized };
    });
  }

  /**
   * Атомарная правка истории (порт `SessionRepository.mutateHistory`): свежий
   * полный документ читается **внутри транзакции** под advisory-локом, затем
   * синхронный мутатор и запись child-наборов. История пишется **диффом**
   * относительно прочитанного снимка (`_writeMessagesDiff`, ADR-148 этап 1):
   * изменившиеся строки — `UPDATE` по `message_uid`, новые — `INSERT`,
   * пропавшие — `DELETE`; неизменённые строки не пишутся вовсе (раньше путь
   * удалял и вставлял заново всю историю — O(длины) на каждую правку).
   * `session_references`/`checkpoints`/`sticky_notes` остаются полной заменой
   * (они малы).
   *
   * `seq` нормализуется позиционно `1..n`; `ord` не перенумеровывается.
   * `expectMaxOrd` проверяется по свежему снимку; `shouldWrite === false` —
   * запись не выполняется (транзакция завершается без изменений);
   * `touchUpdatedAt === false` — запись есть, `sessions.updated_at` не меняется.
   */
  async mutateHistory<T>(
    sessionId: string,
    mutator: (session: Session) => T,
    opts?: MutateHistoryOptions<T>,
  ): Promise<MutateHistoryResult<T>> {
    return this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);

      const loaded = await this._loadSessionInTx(tx, sessionId);
      if (!loaded) return { ok: false, reason: 'not_found' };
      const { session, messageRows: baselineMessages } = loaded;
      if (opts?.expectMaxOrd !== undefined && maxOrdOf(session.messages) > opts.expectMaxOrd) {
        return { ok: false, reason: 'stale' };
      }

      const value = mutator(session);
      if (opts?.shouldWrite && !opts.shouldWrite(value)) return { ok: true, value };

      session.id = sessionId;
      // Новым записям (добавлены мутатором/импортом) порт выдаёт `ord` сам:
      // без него сортировка по `ord` поставила бы их в начало истории.
      assignMissingOrd(session.messages);
      normalizeMessageSeq(session.messages);
      // `touchUpdatedAt:false` — служебная запись истории не «оживляет» сессию:
      // `updated_at` пишется как прочитан (паритет с file/memory).
      if (opts?.touchUpdatedAt !== false) session.updatedAt = nowISO();
      await this._writeSession(tx, session, { baselineMessages });
      return { ok: true, value };
    });
  }

  /**
   * Атомарная правка одного сообщения по `id` (порт
   * `SessionRepository.mutateMessage`): одна транзакция + advisory-лок; цель —
   * по доменному `id` (при legacy-дублях — первая по `seq, created_at, id`).
   * `id`/`seq`/`created_at`/`ord` исходной строки сохраняются, поздняя запись
   * черновика поверх терминального сообщения не применяется.
   */
  async mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>> {
    return this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);

      const rows = await tx.query<MessageRow>(
        'SELECT * FROM messages WHERE session_id = $1 AND id = $2 '
          + 'ORDER BY seq, created_at, id LIMIT 1',
        [sessionId, messageId],
      );
      const row = rows[0];
      if (!row) return { found: false };

      const original = deserializeMessage(row);
      const target = structuredClone(original);
      const value = mutator(target);

      // ADR-118 §5: поздняя запись черновика не «воскрешает» закрытый шаг.
      if (isStaleDraftWrite({ status: toMessageStatus(row.status) ?? null }, target)) {
        return { found: true, value, message: original };
      }

      // Иммутабельные поля берутся из исходной строки, изменяются только
      // `MESSAGE_MUTABLE_FIELDS`; `ord` — `COALESCE` (уже выданный не перебить).
      const prepared = prepareMessage({
        ...target,
        id: original.id,
        seq: original.seq,
        createdAt: original.createdAt,
        ord: original.ord,
      });
      const updatedRow = messageRow(prepared, sessionId, original.seq);
      const setClauses = MESSAGE_MUTABLE_FIELDS.map(
        (field, index) => `${field} = $${index + 1}`,
      );
      const params = rowValues(updatedRow, MESSAGE_MUTABLE_FIELDS, MESSAGE_JSON_FIELDS);
      if (prepared.ord !== undefined && prepared.ord !== null) {
        params.push(prepared.ord);
        setClauses.push(`ord = COALESCE(messages.ord, $${params.length})`);
      }

      const updated = await tx.query<MessageRow>(
        `UPDATE messages SET ${setClauses.join(', ')} WHERE message_uid = $${params.length + 1} RETURNING *`,
        [...params, row.message_uid],
      );
      // `touchUpdatedAt:false` — служебные метки (`turnId`/`last_error`) не
      // «оживляют» сессию: строка `sessions` не трогается.
      if (opts?.touchUpdatedAt !== false) {
        await tx.query('UPDATE sessions SET updated_at = now() WHERE id = $1', [sessionId]);
      }

      const updatedRowResult = updated[0];
      return {
        found: true,
        value,
        message: updatedRowResult ? deserializeMessage(updatedRowResult) : original,
      };
    });
  }

  /**
   * Метаданные сессии без истории и без очереди (`SessionRepository.loadLight`):
   * одна выборка по PK, child-таблицы не читаются, `pendingMessages`/`steerInbox`
   * пусты (очередь отдаёт только `listLight` — recovery/автозапуску).
   */
  async loadLight(sessionId: string): Promise<Session | null> {
    const rows = await this._connection.query<SessionRow>(
      'SELECT * FROM sessions WHERE id = $1',
      [sessionId],
    );
    const row = rows[0];
    return row ? deserializeSessionMeta(row) : null;
  }

  /**
   * Метаданные **с очередью** и без истории (`SessionRepository.loadMeta`,
   * ADR-148 этап 2): одна выборка строки `sessions` по PK, история
   * (`messages`/`checkpoints`) и child-таблицы не читаются вовсе.
   *
   * В отличие от `loadLight` очередь (`pending_messages`/`steer_inbox` —
   * jsonb-колонки самой записи) **сохраняется**: она нужна сводке сессии
   * (`pending_messages`/`pending_count` в DTO) и «Стопу». Отсюда `deserializeSessionLight`
   * (та же проекция, что у `listLight`), а не `deserializeSessionMeta`.
   */
  async loadMeta(sessionId: string): Promise<Session | null> {
    const rows = await this._connection.query<SessionRow>(
      'SELECT * FROM sessions WHERE id = $1',
      [sessionId],
    );
    const row = rows[0];
    return row ? deserializeSessionLight(row) : null;
  }

  /**
   * Child-наборы без истории (`SessionRepository.loadExtras`, ADR-148 этап 5):
   * ссылки и заметки сессии двумя малыми выборками по `session_id`
   * (индексы child-таблиц) + проверка существования сессии.
   *
   * История (`messages`) не читается вовсе — именно поэтому метод живёт
   * отдельно от `load`: сводке сессии (`GET /sessions/:id`) и списку заметок
   * нужны `references`/`stickyNotes`, а не тысячи сообщений.
   *
   * `null` — сессии нет; пустые наборы — валидный ответ (сессия есть).
   * Порядок — как у `getReferences`/`load` (`references`: `ordinal`, заметки:
   * `created_at, id`) — DTO не меняется.
   */
  async loadExtras(sessionId: string): Promise<SessionExtras | null> {
    if (!(await this.exists(sessionId))) return null;
    const [referenceRows, noteRows] = await Promise.all([
      this._connection.query<SessionReferenceRow>(
        'SELECT * FROM session_references WHERE session_id = $1 ORDER BY ordinal',
        [sessionId],
      ),
      this._connection.query<StickyNoteRow>(
        'SELECT * FROM sticky_notes WHERE session_id = $1 ORDER BY created_at, id',
        [sessionId],
      ),
    ]);
    return {
      references: referenceRows.map(deserializeReference),
      stickyNotes: noteRows.map(deserializeStickyNote),
    };
  }

  /**
   * Страница истории прямо из таблицы `messages` (`SessionRepository.getMessagesPage`,
   * ADR-148 этап 2): весь документ сессии не читается.
   *
   * SQL: `WHERE session_id = $1 [AND seq < $before]` + `ORDER BY seq DESC
   * LIMIT $limit` (самые новые) — окно переворачивается в порядок истории.
   * `COUNT(*) OVER ()` даёт число записей **выборки** (окно считается до
   * `LIMIT`), из него — `start_index` (позиция первой записи страницы в полной
   * истории) и `has_more`.
   *
   * Ключ порядка — `seq`: в этом драйвере он **позиционный** (`1..n` по порядку
   * массива истории, `UNIQUE (session_id, seq)`), поэтому всегда монотонен и
   * совпадает с ключом, который выбирает `resolveMessagePageKey` для полной
   * истории; `before` — то же непрозрачное значение `next_before`. Тайбрейкеры
   * `created_at, id` — как у чтения (`load`): порядок детерминирован.
   *
   * Сессии нет — `null` (отдельный `EXISTS`, чтобы не спутать с пустой
   * историей).
   */
  async getMessagesPage(
    sessionId: string,
    opts: MessagesPageOptions,
  ): Promise<MessagesPage | null> {
    const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0;
    const before = typeof opts.before === 'number' && Number.isFinite(opts.before)
      ? Math.floor(opts.before)
      : null;

    // Пустая страница (`limit = 0`): строки не нужны, но `start_index`/`has_more`
    // считаются по числу записей выборки — как в `selectMessagePage`.
    if (limit === 0) {
      const counted = await this._connection.query<{ eligible: number; present: boolean }>(
        `SELECT (SELECT COUNT(*)::int FROM messages
                  WHERE session_id = $1 AND ($2::int IS NULL OR seq < $2)) AS eligible,
                EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present`,
        [sessionId, before],
      );
      const row = counted[0];
      if (!row?.present) return null;
      const eligible = Number(row.eligible ?? 0);
      return { messages: [], hasMore: eligible > 0, nextBefore: null, startIndex: eligible };
    }

    const rows = await this._connection.query<MessageRow & { eligible_count: number }>(
      'SELECT m.*, (COUNT(*) OVER ())::int AS eligible_count FROM messages m '
        + 'WHERE m.session_id = $1 AND ($2::int IS NULL OR m.seq < $2) '
        + 'ORDER BY m.seq DESC, m.created_at DESC, m.id DESC LIMIT $3',
      [sessionId, before, limit],
    );
    if (rows.length === 0) {
      const present = await this.exists(sessionId);
      if (!present) return null;
      return { messages: [], hasMore: false, nextBefore: null, startIndex: 0 };
    }

    const eligible = Number(rows[0]!.eligible_count ?? rows.length);
    // Окно пришло «новые → старые»; страница DTO — в порядке истории.
    const page = rows.slice().reverse();
    const hasMore = eligible > page.length;
    const nextBefore = hasMore ? Number(page[0]!.seq) : null;
    return {
      messages: page.map(deserializeMessage),
      hasMore,
      nextBefore,
      startIndex: Math.max(0, eligible - page.length),
    };
  }

  /**
   * Поиск по истории сессии (`SessionRepository.searchMessages`): SQL по
   * таблице `messages` (индекс `messages_content_trgm_idx` уже заведён),
   * без загрузки документа.
   *
   * SQL отбирает кандидатов (`role IN ('user','assistant')`, `hidden = false`,
   * `ephemeral IS NOT TRUE`, непустой `content`, все термины через `ILIKE`),
   * затем JS-фильтр отсеивает служебные user-сообщения (`isServiceUserMessage`)
   * и ответы `/`-команд (`metadata.command`) и строит сниппеты/`matchCount`.
   * Из-за JS-фильтра строки выбираются с запасом (`SEARCH_FETCH_BATCH`) и
   * добираются, пока не набрано `limit` хитов или не кончились строки.
   *
   * `before` — `seq` последнего хита предыдущей страницы (строго старше);
   * `hasMore` — остались ли ещё совпадения старше; `nextBefore` — `seq`
   * последнего хита страницы (если `hasMore`, иначе `null`); `null` — сессии нет.
   */
  async searchMessages(
    sessionId: string,
    opts: MessageSearchOptions,
  ): Promise<MessageSearchPage | null> {
    const terms = normalizeSearchTerms(opts.query);
    const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0;
    const before = typeof opts.before === 'number' && Number.isFinite(opts.before)
      ? Math.floor(opts.before)
      : null;

    if (terms.length === 0) {
      const present = await this.exists(sessionId);
      return present ? { hits: [], hasMore: false, nextBefore: null } : null;
    }

    const patterns = terms.map((term) => `%${escapeLike(term)}%`);
    const likeClauses = patterns
      .map((_pattern, index) => `content ILIKE $${index + 3}`)
      .join(' AND ');
    const limitParam = patterns.length + 3;

    const hits: MessageSearchHit[] = [];
    let hasMore = false;
    let cursor = before;
    let sawRow = false;

    for (;;) {
      const rows = await this._connection.query<MessageRow>(
        'SELECT * FROM messages WHERE session_id = $1 AND ($2::int IS NULL OR seq < $2) '
          + "AND role IN ('user','assistant') AND hidden = false AND ephemeral IS NOT TRUE "
          + `AND content <> '' AND (${likeClauses}) `
          + `ORDER BY seq DESC, created_at DESC, id DESC LIMIT $${limitParam}`,
        [sessionId, cursor, ...patterns, SEARCH_FETCH_BATCH],
      );
      if (rows.length === 0) break;
      sawRow = true;
      for (const row of rows) {
        const message = deserializeMessage(row);
        // JS-фильтр: служебные user-сообщения и ответы `/`-команд не ищем.
        if (message.metadata?.command === true) continue;
        if (message.role !== 'assistant' && isServiceUserMessage(message)) continue;
        const { count } = matchSearchText(message.content, terms);
        if (count === 0) continue;
        if (hits.length >= limit) {
          hasMore = true;
          break;
        }
        hits.push({
          messageId: message.id,
          seq: message.seq,
          role: message.role === 'assistant' ? 'assistant' : 'user',
          ...(message.author !== undefined ? { author: message.author } : {}),
          createdAt: message.createdAt,
          snippet: buildSearchSnippet(message.content, terms),
          matchCount: count,
        });
      }
      if (hasMore) break;
      if (rows.length < SEARCH_FETCH_BATCH) break;
      cursor = Number(rows[rows.length - 1]!.seq);
    }

    if (!sawRow) {
      const present = await this.exists(sessionId);
      if (!present) return null;
    }
    const nextBefore = hasMore && hits.length > 0 ? hits[hits.length - 1]!.seq : null;
    return { hits, hasMore, nextBefore };
  }

  /**
   * Сообщение по доменному `id` (`SessionRepository.getMessageById`, ADR-148
   * этап 4): одна выборка из `messages`, история сессии не читается.
   *
   * `id` **не уникален** в пределах сессии (legacy-дубликаты; PK — суррогатный
   * `message_uid`), поэтому `ORDER BY seq … LIMIT 1` — то же правило, что у
   * `find` по массиву истории. Тайбрейкеры (`created_at`, `id`) — как у чтения.
   *
   * Отсутствие **сессии** отдельным `EXISTS` не проверяется: результат тот же
   * (`null`), а вызывающему различие не нужно — контракт порта описан именно так
   * (совпадает с фоллбеком менеджера на `find` по истории).
   */
  async getMessageById(sessionId: string, messageId: string): Promise<Message | null> {
    const rows = await this._connection.query<MessageRow>(
      'SELECT * FROM messages WHERE session_id = $1 AND id = $2 '
        + 'ORDER BY seq, created_at, id LIMIT 1',
      [sessionId, messageId],
    );
    const row = rows[0];
    return row ? deserializeMessage(row) : null;
  }

  /**
   * Число сообщений истории (`SessionRepository.countMessages`, ADR-148 этап 4):
   * `COUNT(*)` по `messages` + `EXISTS` по сессии **одним запросом** — пустая
   * история (`0`) и отсутствующая сессия (`null`) различаются.
   *
   * Счётчик в метаданных сознательно не вводится: он дрейфует при диффной
   * записи истории (ADR-148 этап 1) и требует миграции на каждом пути записи.
   */
  async countMessages(sessionId: string): Promise<number | null> {
    const rows = await this._connection.query<{ total: number; present: boolean }>(
      `SELECT (SELECT COUNT(*)::int FROM messages WHERE session_id = $1) AS total,
        EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present`,
      [sessionId],
    );
    const row = rows[0];
    if (!row?.present) return null;
    return Number(row.total ?? 0);
  }

  /**
   * Суммарный размер медиа-вложений (`SessionRepository.sumMediaBytes`, ADR-148
   * этап 4, ADR-115): агрегат по jsonb `messages.parts`, без десериализации
   * документов.
   *
   * Правила учёта — паритет с `mediaPartsOf` (`core/src/server/routes/sessions.ts`)
   * и `message-facts.ts`: части `image`/`audio`/`video`/`file` с `blobPath`
   * (строкой), `size` число → размер, иначе `0`. Части без `blobPath`,
   * текст/`reasoning`/`tool_*` не учитываются.
   *
   * `jsonb_array_elements` с защитой от не-массива/`NULL`: у legacy-строк `parts`
   * может быть `[]` или `NULL` (история собрана из `content`/`reasoning`).
   * Сессии нет — `null` (тот же запрос даёт `presence`).
   */
  async sumMediaBytes(sessionId: string): Promise<number | null> {
    const rows = await this._connection.query<{ bytes: string | number; present: boolean }>(
      `SELECT COALESCE(SUM(
          CASE WHEN p ? 'data' AND jsonb_typeof(p->'data') = 'object'
                    AND jsonb_typeof(p->'data'->'blobPath') = 'string'
               THEN COALESCE(
                 CASE WHEN jsonb_typeof(p->'data'->'size') = 'number'
                      THEN FLOOR((p->'data'->'size')::numeric)::bigint
                      ELSE 0 END, 0)
               ELSE 0 END), 0)::bigint AS bytes,
        EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present
        FROM messages m
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(m.parts) = 'array' THEN m.parts ELSE '[]'::jsonb END
        ) AS p
        WHERE m.session_id = $1 AND p->>'type' IN ('image', 'audio', 'video', 'file')`,
      [sessionId],
    );
    const row = rows[0];
    if (!row?.present) return null;
    // `bigint` приходит строкой (`pg`): приводим к числу явно.
    return Number(row.bytes ?? 0);
  }

  /**
   * Хвост истории (`SessionRepository.getMessagesTail`, ADR-148 этап 4):
   * `ORDER BY seq DESC LIMIT n` — окно переворачивается в порядок истории
   * (возрастание `seq`, как `session.messages`). Тайбрейкеры — как у чтения.
   *
   * `n` нормализуется тем же правилом, что у прочих backend'ов
   * (`resolveMessagesTailLimit` в core): `NaN`/`<= 0` → пустой хвост, выше
   * потолка (`Infinity` тоже) — потолок. Две строки логики продублированы:
   * драйвер не тянет core рантаймом (ADR-097).
   *
   * Сессии нет — `null` (`EXISTS` только когда строк не нашлось или `n = 0`).
   */
  async getMessagesTail(sessionId: string, n: number): Promise<Message[] | null> {
    const raw = Number.isNaN(n) ? 0 : Math.floor(n);
    const limit = raw <= 0 ? 0 : Math.min(raw, MESSAGES_TAIL_LIMIT);

    if (limit === 0) {
      const rows = await this._connection.query<{ present: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present',
        [sessionId],
      );
      return rows[0]?.present === true ? [] : null;
    }

    const rows = await this._connection.query<MessageRow>(
      'SELECT * FROM messages WHERE session_id = $1 '
        + 'ORDER BY seq DESC, created_at DESC, id DESC LIMIT $2',
      [sessionId, limit],
    );
    if (rows.length === 0) {
      const present = await this.exists(sessionId);
      return present ? [] : null;
    }
    return rows.reverse().map(deserializeMessage);
  }

  async delete(sessionId: string): Promise<void> {
    await this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);
      // Child-таблицы уходят каскадом (`ON DELETE CASCADE`).
      await tx.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
    });
  }

  async exists(sessionId: string): Promise<boolean> {
    const rows = await this._connection.query<{ present: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present',
      [sessionId],
    );
    return rows[0]?.present === true;
  }

  async list(filter?: SessionFilter): Promise<Session[]> {
    const { sql, params } = buildListWhere(filter);
    return this._listByWhere(sql, params);
  }

  /**
   * Лёгкий список (`SessionRepository.listLight`): тот же `WHERE`/порядок, что у
   * `list`, но **без** батчевой подгрузки child-таблиц — сообщения/чекпоинты не
   * читаются вовсе. SQL содержит только `FROM sessions` (для `filter.search`
   * добавляется `EXISTS (SELECT 1 FROM messages …)` — подзапрос-предикат, не join).
   */
  async listLight(filter?: SessionFilter): Promise<Session[]> {
    const { sql, params } = buildListWhere(filter);
    const rows = await this._connection.query<SessionRow>(
      `SELECT s.* FROM sessions s ${sql} ORDER BY s.updated_at DESC, s.id ASC`,
      params,
    );
    return rows.map(deserializeSessionLight);
  }

  /** Поиск по содержимому — тот же скан, что у `list` (паритет с файловой реализацией). */
  async search(query: string, filter?: SessionFilter): Promise<Session[]> {
    return this.list({ ...filter, search: query });
  }

  async listForUser(userId: string, ownerIds: string[] = []): Promise<Session[]> {
    // `ownerIds` — дополнительные id владельца (legacy-UUID профиля `local`, ADR-089).
    const ids = [userId, ...ownerIds];
    return this._listByWhere(
      'WHERE (s.user_id = ANY($1::text[]) OR s.owner_id = ANY($1::text[]))',
      [ids],
    );
  }

  /** «Свои + сессии проектов участия» (ADR-089); пустой `projectIds` → `listForUser`. */
  async listForUserScope(
    userId: string,
    projectIds: string[],
    ownerIds: string[] = [],
  ): Promise<Session[]> {
    if (projectIds.length === 0) return this.listForUser(userId, ownerIds);
    const ids = [userId, ...ownerIds];
    return this._listByWhere(
      'WHERE ((s.user_id = ANY($1::text[]) OR s.owner_id = ANY($1::text[])) '
        + 'OR s.project_id = ANY($2::text[]))',
      [ids, projectIds],
    );
  }

  async addReference(sessionId: string, ref: SessionReference): Promise<void> {
    await this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);
      await this._assertSessionExists(tx, sessionId);
      // Append (дубликаты разрешены): новая ссылка получает следующий `ordinal`.
      const next = await tx.query<{ ordinal: string | number }>(
        'SELECT COALESCE(MAX(ordinal), -1) + 1 AS ordinal FROM session_references WHERE session_id = $1',
        [sessionId],
      );
      const ordinal = Number(next[0]?.ordinal ?? 0);
      await tx.query(
        `INSERT INTO session_references
           (${REFERENCE_FIELDS.join(', ')})
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        rowValues(referenceRow(sessionId, ref, ordinal), REFERENCE_FIELDS, REFERENCE_JSON_FIELDS),
      );
    });
  }

  async removeReference(sessionId: string, refSessionId: string): Promise<void> {
    await this._connection.withTransaction(async (tx) => {
      await this._lockSession(tx, sessionId);
      await this._assertSessionExists(tx, sessionId);
      // Удаляются **все** совпадения (паритет с file/memory: `filter` по refSessionId).
      await tx.query(
        'DELETE FROM session_references WHERE session_id = $1 AND ref_session_id = $2',
        [sessionId, refSessionId],
      );
    });
  }

  async getReferences(sessionId: string): Promise<SessionReference[]> {
    if (!(await this.exists(sessionId))) return [];
    const rows = await this._connection.query<SessionReferenceRow>(
      'SELECT * FROM session_references WHERE session_id = $1 ORDER BY ordinal',
      [sessionId],
    );
    return rows.map(deserializeReference);
  }

  /** Список по готовому `WHERE` + батчевая подгрузка child-данных. */
  private async _listByWhere(whereSql: string, params: unknown[]): Promise<Session[]> {
    const rows = await this._connection.query<SessionRow>(
      `SELECT s.* FROM sessions s ${whereSql} ORDER BY s.updated_at DESC, s.id ASC`,
      params,
    );
    if (rows.length === 0) return [];

    const children = await this._loadChildren(rows.map((row) => row.id));
    return rows.map((row) =>
      deserializeSession(row, children.get(row.id) ?? emptySessionChildren()),
    );
  }

  /**
   * Полный документ сессии внутри готовой транзакции (для `mutateHistory`).
   * Чтение — тем же кодом, что у `load`; лок уже держит вызывающий.
   *
   * Возвращает и **строки** `messages` снимка (`message_uid`/`seq`): они нужны
   * диффной записи истории (`_writeMessagesDiff`, ADR-148 этап 1) — без них
   * пришлось бы читать таблицу повторно.
   */
  private async _loadSessionInTx(
    tx: PostgresExecutor,
    sessionId: string,
  ): Promise<{ session: Session; messageRows: MessageRow[] } | null> {
    const rows = await tx.query<SessionRow>('SELECT * FROM sessions WHERE id = $1', [sessionId]);
    const row = rows[0];
    if (!row) return null;
    const children = await this._loadChildren([sessionId], tx, true);
    const bucket = children.get(sessionId) ?? emptySessionChildren();
    return { session: deserializeSession(row, bucket), messageRows: bucket.messages };
  }

  /**
   * Child-данные набора сессий — четыре запроса с `ANY($1)` (никакого N+1),
   * `ORDER BY session_id, …` для стабильного порядка внутри каждой сессии.
   *
   * `db` — исполнитель запросов: соединение (обычное чтение) либо транзакция
   * (`mutateHistory` — читать нужно в той же транзакции, что и запись).
   * `sequential` обязателен для транзакции: `pg` запрещает параллельные запросы
   * на одном клиенте (пул — можно, транзакция — один клиент).
   */
  private async _loadChildren(
    sessionIds: string[],
    db: PostgresExecutor = this._connection,
    sequential = false,
  ): Promise<Map<string, SessionChildren>> {
    const buckets = new Map<string, SessionChildren>();
    for (const sessionId of sessionIds) buckets.set(sessionId, emptySessionChildren());
    if (sessionIds.length === 0) return buckets;

    const loadMessages = (): Promise<MessageRow[]> => db.query<MessageRow>(
      'SELECT * FROM messages WHERE session_id = ANY($1::text[]) '
        + 'ORDER BY session_id, seq, created_at, id',
      [sessionIds],
    );
    const loadReferences = (): Promise<SessionReferenceRow[]> => db.query<SessionReferenceRow>(
      'SELECT * FROM session_references WHERE session_id = ANY($1::text[]) '
        + 'ORDER BY session_id, ordinal',
      [sessionIds],
    );
    const loadCheckpoints = (): Promise<CheckpointRow[]> => db.query<CheckpointRow>(
      'SELECT * FROM checkpoints WHERE session_id = ANY($1::text[]) '
        + 'ORDER BY session_id, created_at, id',
      [sessionIds],
    );
    const loadNotes = (): Promise<StickyNoteRow[]> => db.query<StickyNoteRow>(
      'SELECT * FROM sticky_notes WHERE session_id = ANY($1::text[]) '
        + 'ORDER BY session_id, created_at, id',
      [sessionIds],
    );

    let messages: MessageRow[];
    let references: SessionReferenceRow[];
    let checkpoints: CheckpointRow[];
    let notes: StickyNoteRow[];
    if (sequential) {
      messages = await loadMessages();
      references = await loadReferences();
      checkpoints = await loadCheckpoints();
      notes = await loadNotes();
    } else {
      [messages, references, checkpoints, notes] = await Promise.all([
        loadMessages(),
        loadReferences(),
        loadCheckpoints(),
        loadNotes(),
      ]);
    }

    for (const row of messages) buckets.get(row.session_id ?? '')?.messages.push(row);
    for (const row of references) buckets.get(row.session_id)?.references.push(row);
    for (const row of checkpoints) buckets.get(row.session_id)?.checkpoints.push(row);
    for (const row of notes) buckets.get(row.session_id)?.stickyNotes.push(row);
    return buckets;
  }

  /**
   * Цель `updateMessage`: `message_uid` строки + её текущий `status`
   * (ADR-118 §5 — для проверки «поздняя запись черновика поверх закрытого
   * шага»). Сначала по `seq` (при legacy-дублях — первая по
   * `seq, created_at, id`), затем fallback по доменному `id`.
   */
  private async _findMessageTarget(
    tx: PostgresExecutor,
    sessionId: string,
    message: Message,
  ): Promise<{ uid: string; status: Message['status'] | null } | null> {
    if (Number.isFinite(message.seq)) {
      const rows = await tx.query<{ message_uid: string; status: unknown }>(
        'SELECT message_uid, status FROM messages WHERE session_id = $1 AND seq = $2 '
          + 'ORDER BY seq, created_at, id LIMIT 1',
        [sessionId, message.seq],
      );
      if (rows[0]) return { uid: rows[0].message_uid, status: toMessageStatus(rows[0].status) ?? null };
    }

    if (message.id) {
      const rows = await tx.query<{ message_uid: string; status: unknown }>(
        'SELECT message_uid, status FROM messages WHERE session_id = $1 AND id = $2 '
          + 'ORDER BY seq, created_at, id LIMIT 1',
        [sessionId, message.id],
      );
      if (rows[0]) return { uid: rows[0].message_uid, status: toMessageStatus(rows[0].status) ?? null };
    }

    return null;
  }

  /** ADR-097: per-session сериализация записи — транзакционный advisory-лок. */
  private async _lockSession(tx: PostgresExecutor, sessionId: string): Promise<void> {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1::text)::bigint)', [sessionId]);
  }

  /** `addReference`/`removeReference` отсутствующей сессии → ошибка (как в file/memory). */
  private async _assertSessionExists(tx: PostgresExecutor, sessionId: string): Promise<void> {
    const rows = await tx.query<{ present: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1) AS present',
      [sessionId],
    );
    if (rows[0]?.present !== true) throw new Error(`Session ${sessionId} not found`);
  }
}

/** Собрать порты группы `sessions`. */
export function buildSessionPorts(deps: PortDeps): SessionPorts {
  return {
    sessions: new PostgresSessionRepository(deps.connection),
  };
}
