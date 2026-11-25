import { describe, it, expect } from 'vitest'
import { CATEGORIES } from './SettingsModal'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { dict as ruDict } from '@/lib/i18n/messages/ru'

function visibleFor(roles: string[]) {
  return CATEGORIES.filter((cat) => !cat.roles || cat.roles.some((r) => roles.includes(r)))
}

describe('SettingsModal — MCP-категории (ADR-071 §2.5/§2.6, PROP-146)', () => {
  it('личной MCP-категории нет: реестр живёт в ADMIN-категории `mcpAdmin`', () => {
    // PROP-146: скоуп `user` выведен из обращения — instance-записи заводит
    // ADMIN, проектные — в панели проекта. Отдельная «Мои MCP-серверы» вводила
    // бы в заблуждение (создать там запись не-админ уже не может).
    expect(CATEGORIES.find((cat) => cat.id === 'mcp')).toBeUndefined()

    const mcpAdmin = CATEGORIES.find((cat) => cat.id === 'mcpAdmin')!
    expect(mcpAdmin.roles).toEqual(['ADMIN'])
  })

  it('ADMIN видит `mcpAdmin`, USER — нет', () => {
    const adminIds = visibleFor(['ADMIN']).map((cat) => cat.id)
    expect(adminIds).toContain('mcpAdmin')

    const userIds = visibleFor(['USER']).map((cat) => cat.id)
    expect(userIds).not.toContain('mcpAdmin')
    expect(userIds).not.toContain('mcp')
  })

  it('«Встроенные инструменты» — отдельная ADMIN-категория рядом с «MCP (админ)»', () => {
    const builtin = CATEGORIES.find((cat) => cat.id === 'builtinTools')!
    expect(builtin).toBeDefined()
    expect(builtin.roles).toEqual(['ADMIN'])
    expect(builtin.labelKey).toBe('settings.category.builtinTools')

    const order = CATEGORIES.map((cat) => cat.id)
    expect(order.indexOf('builtinTools')).toBe(order.indexOf('mcpAdmin') + 1)

    const userIds = visibleFor(['USER']).map((cat) => cat.id)
    expect(userIds).not.toContain('builtinTools')
  })

  it('заголовок категории и страницы — «MCP-серверы» (ru/en)', () => {
    expect(enDict['settings.category.mcpAdmin']).toBe('MCP Servers')
    expect(ruDict['settings.category.mcpAdmin']).toBe('MCP-серверы')

    expect(enDict['mcp.title']).toBe('MCP Servers')
    expect(ruDict['mcp.title']).toBe('MCP-серверы')

    // PROP-146: ключей «личных» серверов больше нет.
    const en = enDict as Record<string, string | undefined>
    const ru = ruDict as Record<string, string | undefined>
    expect(en['mcp.user.title']).toBeUndefined()
    expect(ru['mcp.user.title']).toBeUndefined()
    expect(en['settings.category.mcp']).toBeUndefined()
    expect(ru['settings.category.mcp']).toBeUndefined()
  })
})
