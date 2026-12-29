// PROP-154: **архивная сессия и архивный проект — read-only**.
//
// Основные гейты живут на границе фабрик: prefix-guard сессий
// (`server/routes/sessions.ts` → `createSessionAccessGuard`) и guard фабрики
// проектов (`server/routes/projects.ts` → `projectArchivedGuard`). Но часть
// write-роутов живёт **вне** этих фабрик (сниппеты, секреты, MCP-реестр,
// таймеры, расписания, процессы, терминалы, пайплайны, события, память,
// скиллы, git, перенос) — у них своя адресация сессии/проекта (query,
// тело, `:id` записи), поэтому prefix-guard их не покрывает.
//
// Здесь — **один переиспользуемый шов** проверки архива для таких роутов:
// единый формат ответа (`{error:{code,message}}`, 409), единые коды
// (`SESSION_ARCHIVED`/`PROJECT_ARCHIVED`) и единые сообщения — ровно те же,
// что отдают существующие гейты (`sessions.ts`/`projects.ts`). Роут не
// копирует литералы и не изобретает свой формат: ошибка приходит из
// `sessionArchivedError`/`projectArchivedError`, а отдаётся через
// `archivedJson` (или напрямую `c.json(err.body, err.status)`).
//
// Семантика:
// - проверка — **до записи** (fail-closed): обработчик вызывает её сразу после
//   того, как адрес (проект/сессия) разрешён, и до обращения к порту/сервису;
// - отсутствующая запись/загрузчик — **не** архив (`null`): 404/403 отдаёт
//   хендлер или RBAC, как у существующих гейтов (не плодим расхождение
//   «есть проект / нет проекта»);
// - `remote:`-id локально не загружается — правила удалённого мира проверяет
//   удалённая сторона (ADR-042), поэтому загрузчик вернёт `null`.
import type { Context } from 'hono';
import type { Project, Session } from '@itphx/synth-shared';

/** Сообщение 409 у архивной сессии — как у prefix-guard сессий. */
export const SESSION_ARCHIVED_MESSAGE = 'Сессия в архиве — изменения запрещены';

/** Сообщение 409 у архивного проекта — как у guard'а фабрики проектов. */
export const PROJECT_ARCHIVED_MESSAGE = 'Проект в архиве — изменения запрещены';

/** Готовый ответ об архиве: статус и тело в общем формате API v2. */
export interface ArchivedHttpError {
  status: 409;
  body: { error: { code: 'SESSION_ARCHIVED' | 'PROJECT_ARCHIVED'; message: string } };
}

/** Минимальный контракт загрузчика проекта (структурно — `ProjectRepository.load`). */
export interface ArchivedProjectSource {
  load(id: string): Promise<Pick<Project, 'archivedAt'> | null>;
}

/**
 * Минимальный контракт загрузчика сессии (структурно — `SessionManager`):
 * достаточно любого из `getSessionMeta`/`getSession`.
 */
export interface ArchivedSessionSource {
  getSessionMeta?(id: string): Promise<Pick<Session, 'archivedAt'> | null>;
  getSession?(id: string): Promise<Pick<Session, 'archivedAt'> | null>;
}

/**
 * Сессия в архиве → `{status:409, body:{error:{code:'SESSION_ARCHIVED',message}}}`;
 * активная/отсутствующая — `null` (проверка не сработала).
 */
export function sessionArchivedError(
  session: Pick<Session, 'archivedAt'> | null | undefined,
  message: string = SESSION_ARCHIVED_MESSAGE,
): ArchivedHttpError | null {
  if (!session?.archivedAt) return null;
  return { status: 409, body: { error: { code: 'SESSION_ARCHIVED', message } } };
}

/**
 * Проект в архиве → `{status:409, body:{error:{code:'PROJECT_ARCHIVED',message}}}`;
 * активный/отсутствующий — `null`.
 */
export function projectArchivedError(
  project: Pick<Project, 'archivedAt'> | null | undefined,
  message: string = PROJECT_ARCHIVED_MESSAGE,
): ArchivedHttpError | null {
  if (!project?.archivedAt) return null;
  return { status: 409, body: { error: { code: 'PROJECT_ARCHIVED', message } } };
}

/** Отдать ошибку архива HTTP-ответом (единый формат тела). */
export function archivedJson(c: Context, err: ArchivedHttpError): Response {
  return c.json(err.body, err.status);
}

/** Загрузить проект по id и вернуть ошибку архива (нет проекта/загрузчика — `null`). */
export async function projectArchivedErrorOf(
  source: ArchivedProjectSource | undefined,
  projectId: string | null | undefined,
  message?: string,
): Promise<ArchivedHttpError | null> {
  if (!source || !projectId) return null;
  const project = await source.load(projectId).catch(() => null);
  return projectArchivedError(project, message);
}

/** Загрузить сессию по id и вернуть ошибку архива (нет сессии/загрузчика — `null`). */
export async function sessionArchivedErrorOf(
  source: ArchivedSessionSource | undefined,
  sessionId: string | null | undefined,
  message?: string,
): Promise<ArchivedHttpError | null> {
  if (!source || !sessionId) return null;
  const loader = source.getSessionMeta ?? source.getSession;
  if (!loader) return null;
  const session = await loader.call(source, sessionId).catch(() => null);
  return sessionArchivedError(session, message);
}

/**
 * Хелпер-предикат: `true`, если запись архивная (для роутов, которым нужен
 * только факт, а не готовый ответ). `null`/`undefined` — не архив.
 */
export function isArchived(entity: { archivedAt?: string | null } | null | undefined): boolean {
  return !!entity?.archivedAt;
}
