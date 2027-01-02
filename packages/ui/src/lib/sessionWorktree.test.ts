import { describe, it, expect } from 'vitest'
import { isWorktreeBound, scopeSessionId } from './sessionWorktree'

const worktree = {
  worktree_id: 'w1',
  project_id: 'p1',
  repo_path: null,
  directory: '/ws/.worktrees/p1/w1',
  branch: 'feature/x',
}

describe('lib/sessionWorktree — session-scoped только при привязанном worktree', () => {
  it('worktree-сессия: scopeSessionId возвращает её id', () => {
    const session = { id: 's1', worktree }
    expect(isWorktreeBound(session)).toBe(true)
    expect(scopeSessionId(session)).toBe('s1')
  })

  it('сессия без worktree (null/undefined/нет поля): проектный режим', () => {
    expect(isWorktreeBound({ worktree: null })).toBe(false)
    expect(isWorktreeBound({ worktree: undefined })).toBe(false)
    expect(isWorktreeBound(null)).toBe(false)
    expect(scopeSessionId({ id: 's1', worktree: null })).toBeUndefined()
    expect(scopeSessionId({ id: 's1' })).toBeUndefined()
    expect(scopeSessionId(null)).toBeUndefined()
  })
})
