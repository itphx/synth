/**
 * Поиск по истории сессий (серверный, on-demand, без индекса).
 *
 * Модуль — **чистые функции + оркестрация**, как `message-page.ts`/`message-facts.ts`:
 * правила «что считается совпадением», «как строится сниппет» и «какая страница
 * хитов» должны совпадать у всех потребителей (HTTP-роуты, файловая и in-memory
 * реализации порта, фоллбек менеджера), поэтому они живут в доменном слое.
 *
 * Что ищется: реплики людей (`role: 'user'`, не служебные — `isServiceUserMessage`)
 * и текст ответов агента (`role: 'assistant'`). Не ищутся: reasoning, инструменты,
 * служебные сообщения, скрытые (`hidden`), эфемерные (`ephemeral`), ответы
 * локальных `/`-команд (`metadata.command`) и пустой `content`.
 *
 * Термины: split по пробелам, термин ≥ 3 символов, все термины AND,
 * case-insensitive, dedupe.
 */
import type { Message, Project, Session } from '@itphx/synth-shared';
import { MessageRole, isServiceUserMessage } from '@itphx/synth-shared';
import type {
  MessageSearchHit,
  MessageSearchPage,
} from '../storage/ports/session-repository.js';
import type { SessionManager } from './manager.js';

/** Минимальная длина термина поиска (символов). */
export const MIN_SEARCH_TERM_LENGTH = 3;

/** Размер страницы истории при сканировании (ранний стоп). */
export const SEARCH_PAGE_SIZE = 200;

/** Радиус сниппета вокруг первого совпадения (символов). */
export const SNIPPET_RADIUS = 60;

/**
 * Нормализация запроса: trim, split по пробелам, фильтр длины ≥ 3, lowercase,
 * dedupe (порядок первого появления сохраняется).
 */
export function normalizeSearchQuery(q: string): string[] {
  if (typeof q !== 'string') return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of q.trim().split(/\s+/)) {
    const term = raw.toLowerCase();
    if (term.length < MIN_SEARCH_TERM_LENGTH) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
  }
  return terms;
}

/**
 * Проверка текста на совпадение со всеми терминами (AND, case-insensitive).
 *
 * `count` — суммарное число вхождений всех терминов (неперекрывающиеся);
 * `firstIndex` — индекс самого раннего вхождения в тексте (`-1` — совпадений нет).
 */
export function matchText(text: string, terms: string[]): { count: number; firstIndex: number } {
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

/**
 * Сниппет вокруг первого совпадения: ±`radius` символов, пробелы схлопнуты,
 * `…` по краям, если фрагмент обрезан.
 */
export function buildSnippet(text: string, terms: string[], radius = SNIPPET_RADIUS): string {
  const collapsed = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return '';
  const { firstIndex } = matchText(collapsed, terms);
  const idx = firstIndex >= 0 ? firstIndex : 0;
  // Длина совпавшего термина: фрагмент обязан включать само совпадение, даже
  // если термин длиннее радиуса.
  const lower = collapsed.toLowerCase();
  let matchedLength = 0;
  for (const term of terms) {
    if (term && lower.startsWith(term, idx)) matchedLength = Math.max(matchedLength, term.length);
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(collapsed.length, Math.max(idx + radius, idx + matchedLength));
  const prefix = start > 0 ? '…' : '';
  const suffix = end < collapsed.length ? '…' : '';
  return `${prefix}${collapsed.slice(start, end).trim()}${suffix}`;
}

/**
 * Сообщение участвует в поиске: реплика человека (не служебная) или ответ
 * агента; не скрытое, не эфемерное, не `/`-команда, с непустым `content`.
 */
export function isSearchableMessage(message: Message): boolean {
  if (message.hidden === true) return false;
  if (message.ephemeral === true) return false;
  if (message.metadata?.command === true) return false;
  if (typeof message.content !== 'string' || message.content.length === 0) return false;
  if (message.role === MessageRole.ASSISTANT) return true;
  if (message.role === MessageRole.USER) return !isServiceUserMessage(message);
  return false;
}

/** Хит поиска из сообщения (общий конструктор для всех реализаций). */
export function toMessageSearchHit(
  message: Message,
  terms: string[],
  count: number,
): MessageSearchHit {
  return {
    messageId: message.id,
    seq: message.seq,
    role: message.role === MessageRole.ASSISTANT ? 'assistant' : 'user',
    ...(message.author !== undefined ? { author: message.author } : {}),
    createdAt: message.createdAt,
    snippet: buildSnippet(message.content, terms),
    matchCount: count,
  };
}

/**
 * Поиск по списку сообщений (чистая функция для фоллбека и файлового backend).
 *
 * Идём от новых к старым; `before` — `seq` последнего хита предыдущей страницы
 * (строго старше). `hasMore` — остались ли ещё совпадения старше;
 * `nextBefore` — `seq` последнего хита страницы (если `hasMore`, иначе `null`).
 */
export function searchMessagesInList(
  messages: Message[],
  terms: string[],
  opts: { limit: number; before?: number },
): MessageSearchPage {
  const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0;
  const before = typeof opts.before === 'number' && Number.isFinite(opts.before)
    ? Math.floor(opts.before)
    : undefined;
  if (terms.length === 0) return { hits: [], hasMore: false, nextBefore: null };

  const hits: MessageSearchHit[] = [];
  let hasMore = false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (before !== undefined && message.seq >= before) continue;
    if (!isSearchableMessage(message)) continue;
    const { count } = matchText(message.content, terms);
    if (count === 0) continue;
    if (hits.length >= limit) {
      hasMore = true;
      break;
    }
    hits.push(toMessageSearchHit(message, terms, count));
  }
  const nextBefore = hasMore && hits.length > 0 ? hits[hits.length - 1]!.seq : null;
  return { hits, hasMore, nextBefore };
}

/**
 * Поиск по истории сессии через страницы `getMessagesPage` (размер страницы
 * 200) от новых к старым с ранним стопом при наборе `limit` хитов.
 *
 * `hasMore` — остановились раньше конца истории (есть ещё совпадения старше).
 * `null` — сессии нет.
 */
export async function searchSessionMessages(
  sessionManager: Pick<SessionManager, 'getMessagesPage'>,
  sessionId: string,
  opts: { query: string; limit: number; before?: number },
): Promise<MessageSearchPage | null> {
  const terms = normalizeSearchQuery(opts.query);
  const limit = Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : 0;
  const before = typeof opts.before === 'number' && Number.isFinite(opts.before)
    ? Math.floor(opts.before)
    : undefined;

  if (terms.length === 0) {
    // Пустой запрос: сессии нет → null, иначе пустая страница (валидацию делает роут).
    const probe = await sessionManager.getMessagesPage(sessionId, { limit: 1 });
    return probe ? { hits: [], hasMore: false, nextBefore: null } : null;
  }

  const hits: MessageSearchHit[] = [];
  let cursor = before;
  let hasMore = false;
  let sawPage = false;

  for (;;) {
    const page = await sessionManager.getMessagesPage(sessionId, {
      limit: SEARCH_PAGE_SIZE,
      ...(cursor !== undefined ? { before: cursor } : {}),
    });
    if (!page) {
      return sawPage ? { hits, hasMore, nextBefore: null } : null;
    }
    sawPage = true;
    // Страница — в порядке истории (старые → новые); идём от новых к старым.
    for (let i = page.messages.length - 1; i >= 0; i -= 1) {
      const message = page.messages[i]!;
      if (!isSearchableMessage(message)) continue;
      const { count } = matchText(message.content, terms);
      if (count === 0) continue;
      if (hits.length >= limit) {
        hasMore = true;
        break;
      }
      hits.push(toMessageSearchHit(message, terms, count));
    }
    if (hasMore) break;
    if (!page.hasMore || page.nextBefore === null) break;
    cursor = page.nextBefore;
  }

  const nextBefore = hasMore && hits.length > 0 ? hits[hits.length - 1]!.seq : null;
  return { hits, hasMore, nextBefore };
}

/** Вход глобального поиска: видимые сущности уже отфильтрованы вызывающим. */
export interface GlobalSearchInput {
  /** Сырой запрос (термины через пробел). */
  query: string;
  /** Лимит на категорию (проекты / сессии / сообщения). */
  limit: number;
  /** Видимые пользователю проекты. */
  projects: Project[];
  /** Видимые пользователю сессии (лёгкие, без истории). */
  sessions: Session[];
  /** Менеджер сессий — поиск сообщений по сессии (порт/фоллбек). */
  sessionManager: Pick<SessionManager, 'searchMessages'>;
}

export interface GlobalSearchProjectHit {
  id: string;
  name: string;
  description: string;
  matchCount: number;
}

export interface GlobalSearchSessionHit {
  id: string;
  title: string;
  projectId?: string;
  updatedAt: string;
  matchCount: number;
}

export interface GlobalSearchMessageHit {
  sessionId: string;
  sessionTitle?: string;
  projectId?: string;
  messageId: string;
  seq: number;
  role: 'user' | 'assistant';
  author?: string;
  createdAt: string;
  snippet: string;
  matchCount: number;
}

export interface GlobalSearchResult {
  projects: GlobalSearchProjectHit[];
  sessions: GlobalSearchSessionHit[];
  messages: GlobalSearchMessageHit[];
  /** `true`, если хоть одна категория обрезана лимитом. */
  hasMore: boolean;
}

/**
 * Глобальный поиск: проекты (имя/описание), сессии (заголовок), сообщения (по
 * видимым сессиям от свежих к старым, ранний стоп на `limit`).
 *
 * Архивные и саб-агентские сессии в сообщения не попадают (вызывающий их тоже
 * отфильтровывает — здесь страховка на случай прямого вызова).
 */
export async function searchGlobal(input: GlobalSearchInput): Promise<GlobalSearchResult> {
  const terms = normalizeSearchQuery(input.query);
  const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
  if (terms.length === 0) {
    return { projects: [], sessions: [], messages: [], hasMore: false };
  }

  let hasMore = false;

  // Проекты: имя + описание (термины могут распределяться по обоим полям).
  const projects: GlobalSearchProjectHit[] = [];
  for (const project of input.projects) {
    const { count } = matchText(`${project.name ?? ''}\n${project.description ?? ''}`, terms);
    if (count === 0) continue;
    if (projects.length >= limit) {
      hasMore = true;
      break;
    }
    projects.push({
      id: project.id,
      name: project.name ?? '',
      description: project.description ?? '',
      matchCount: count,
    });
  }

  // Сессии: заголовок.
  const sessions: GlobalSearchSessionHit[] = [];
  for (const session of input.sessions) {
    const { count } = matchText(session.title ?? '', terms);
    if (count === 0) continue;
    if (sessions.length >= limit) {
      hasMore = true;
      break;
    }
    sessions.push({
      id: session.id,
      title: session.title ?? '',
      ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
      updatedAt: session.updatedAt,
      matchCount: count,
    });
  }

  // Сообщения: по видимым сессиям от свежих к старым, ранний стоп.
  const ordered = [...input.sessions].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const messages: GlobalSearchMessageHit[] = [];
  let remaining = limit;
  for (let i = 0; i < ordered.length; i += 1) {
    const session = ordered[i]!;
    if (session.archivedAt || session.sessionOrigin === 'subagent') continue;
    if (remaining === 0) {
      // Лимит набран: проверяем, есть ли ещё совпадения в оставшихся сессиях
      // (иначе `has_more` врал бы при точном попадании в лимит).
      const probe = await input.sessionManager.searchMessages(session.id, {
        query: input.query,
        limit: 1,
      });
      if (probe && probe.hits.length > 0) hasMore = true;
      if (hasMore) break;
      continue;
    }
    // `remaining + 1` — чтобы отличить «ровно набрали лимит» от «есть ещё».
    const page = await input.sessionManager.searchMessages(session.id, {
      query: input.query,
      limit: remaining + 1,
    });
    if (!page) continue;
    const take = page.hits.slice(0, remaining);
    for (const hit of take) {
      messages.push({
        sessionId: session.id,
        ...(session.title !== undefined ? { sessionTitle: session.title } : {}),
        ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
        messageId: hit.messageId,
        seq: hit.seq,
        role: hit.role,
        ...(hit.author !== undefined ? { author: hit.author } : {}),
        createdAt: hit.createdAt,
        snippet: hit.snippet,
        matchCount: hit.matchCount,
      });
    }
    remaining -= take.length;
    if (page.hits.length > take.length || page.hasMore) {
      hasMore = true;
      break;
    }
  }

  return { projects, sessions, messages, hasMore };
}
