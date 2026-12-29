// PROP-154: архивная сессия и архивный проект — read-only.
//
// Единый признак архива для UI (сервер отвечает `409 SESSION_ARCHIVED`/
// `PROJECT_ARCHIVED`). Предикат намеренно один: раньше в панелях жили его
// копии (`typeof x.archived_at === 'string' && x.archived_at !== ''`), и
// каждая новая вкладка легко забывала про архив.
//
// `archived_at` — серверный факт: `null`/отсутствие поля — сущность активна.

/** Минимальная форма сущности с меткой архива (проект, сессия, сводка). */
export interface ArchivedEntity {
  archived_at?: string | null
}

/**
 * Сущность в архиве?
 *
 * Записи в сторе может ещё не быть (сессия/проект не загружены) — тогда
 * признак архива неизвестен и считаем «активна» (fail-open: read-only-режим
 * включается только по серверному факту, а не по отсутствию данных).
 */
export function isArchived(entity: ArchivedEntity | null | undefined): boolean {
  const archivedAt = entity?.archived_at
  return typeof archivedAt === 'string' && archivedAt !== ''
}

/** Алиас для читаемости на местах про сессии. */
export const isSessionArchived = isArchived

/** Алиас для читаемости на местах про проекты. */
export const isProjectArchived = isArchived
