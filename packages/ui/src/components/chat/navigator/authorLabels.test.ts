/**
 * Отображаемые имена авторов промптов: свой — из профиля, чужой — из каталога
 * пользователей, неизвестный — логин как есть.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { useAuthStore } from '@/stores/authStore'
import { resolveAuthorDisplayName } from './authorLabels'

describe('resolveAuthorDisplayName', () => {
  beforeEach(() => {
    useAuthStore.setState({
      user: { id: 'admin', username: 'admin' } as never,
      profile: { display_name: 'Дмитрий' } as never,
    })
  })

  it('свой логин и local/user — имя из профиля', () => {
    expect(resolveAuthorDisplayName('admin', {})).toBe('Дмитрий')
    expect(resolveAuthorDisplayName('local', {})).toBe('Дмитрий')
    expect(resolveAuthorDisplayName('user', {})).toBe('Дмитрий')
  })

  it('чужой автор — из каталога пользователей, неизвестный — логин', () => {
    const directory = { bob: 'Борис', alice: 'Алиса' }
    expect(resolveAuthorDisplayName('bob', directory)).toBe('Борис')
    expect(resolveAuthorDisplayName('carol', directory)).toBe('carol')
  })

  it('пустой автор — undefined', () => {
    expect(resolveAuthorDisplayName(undefined, {})).toBeUndefined()
    expect(resolveAuthorDisplayName('  ', {})).toBeUndefined()
  })
})
