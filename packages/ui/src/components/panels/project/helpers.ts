/** Дефолтные колонки нового плана (PROP-054). */
export const DEFAULT_PLAN_COLUMN_KEYS = [
  'work.plan.defaultColumn.backlog',
  'work.plan.defaultColumn.todo',
  'work.plan.defaultColumn.doing',
  'work.plan.defaultColumn.done',
] as const

/** Текст ошибки из неизвестного исключения. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Нужен ли явный `force` для удаления: сервер отдаёт `409 WORKTREE_DIRTY` с
 * `error.forceRequired = true` (ADR-114 §7.2) — молча снести незакоммиченные
 * изменения нельзя, поэтому UI показывает второй шаг подтверждения.
 */
export function isForceRequired(err: unknown): boolean {
  const e = err as { forceRequired?: unknown; code?: unknown } | null
  return e?.forceRequired === true || e?.code === 'WORKTREE_DIRTY'
}
