import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

/**
 * PROP-145 (закрытие долга): блок «Секреты сессии» показывает **плейсхолдеры с
 * источником**, а значения запрашивает только по явному «Показать значения»
 * (`with_secrets=1`).
 *
 * Ценно: по умолчанию ни одного значения не приходит (маска `•••` от сервера), а
 * vault-ссылки не раскрываются вовсе — их значение живёт в разделе «Секреты».
 * Отдельно проверяется, что отказ сервера (`403`) виден текстом, а не выглядит
 * как «секретов нет»: раньше ошибка проглатывалась молча.
 */

const mocks = vi.hoisted(() => ({
  getSessionSecrets: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useAuthStore } from '@/stores/authStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { SessionSecretsSection } from './SessionSecretsSection'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PLACEHOLDER_LEGACY = '⟦SYNTH_SECRET_1⟧'
const PLACEHOLDER_VAULT = '⟦SYNTH_SECRET_2⟧'

/** Ответ маршрута без раскрытия: плейсхолдеры + маска legacy-значения. */
function maskedPayload() {
  return {
    sessionId: 's1',
    placeholders: [
      { placeholder: PLACEHOLDER_LEGACY, source: 'legacy' as const },
      {
        placeholder: PLACEHOLDER_VAULT,
        source: 'vault' as const,
        secretId: 'vs_1',
        scope: 'instance' as const,
        projectId: null,
      },
    ],
    secrets: { [PLACEHOLDER_LEGACY]: '•••' },
  }
}

/** Ответ с явным раскрытием: значение legacy-записи. */
function revealedPayload() {
  return {
    ...maskedPayload(),
    secrets: { [PLACEHOLDER_LEGACY]: 'sk-real-value' },
  }
}

/** Доводит отложенные промисы эффектов до завершения. */
async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderSection(sessionId: string | null = 's1'): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SessionSecretsSection sessionId={sessionId} />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await flush()
  return container
}

/** Пользователь и его сессия: владелец — `ownerId` (по умолчанию сам `u1`). */
function setUser(roles: string[], ownerId = 'u1') {
  useAuthStore.setState({
    user: { id: 'u1', username: 'u1', email: null, roles },
    isAuthenticated: true,
  } as never)
  useSessionsStore.setState({
    sessions: [
      { id: 's1', name: 'S', project_id: 'p1', user_id: ownerId, owner_id: ownerId },
    ],
  } as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionSecrets.mockResolvedValue(maskedPayload())
  setUser(['ADMIN'])
})

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('SessionSecretsSection — плейсхолдеры и раскрытие (PROP-145)', () => {
  it('по умолчанию: плейсхолдеры с источником, значения — маска, vault не раскрыт', async () => {
    const container = await renderSection()

    // Значения не запрашивались вовсе.
    expect(mocks.getSessionSecrets).toHaveBeenCalledWith('s1', { withSecrets: false })

    const text = container.textContent ?? ''
    expect(text).toContain(PLACEHOLDER_LEGACY)
    expect(text).toContain(PLACEHOLDER_VAULT)
    // Источник виден: legacy — «session», vault-ссылка — «vault».
    expect(text).toContain(enDict['secrets.session.sourceSession'])
    expect(text).toContain(enDict['secrets.session.sourceVault'])
    // Маска от сервера, не значение.
    expect(text).toContain('•••')
    expect(text).not.toContain('sk-real-value')

    // Строки адресуются плейсхолдером — по нему потребитель находит запись.
    const rows = [...container.querySelectorAll('[data-testid="secrets-session-row"]')]
    expect(rows.map((row) => row.getAttribute('data-placeholder'))).toEqual([
      PLACEHOLDER_LEGACY,
      PLACEHOLDER_VAULT,
    ])
  })

  it('«Показать значения» запрашивает withSecrets: true и показывает значение legacy', async () => {
    mocks.getSessionSecrets.mockResolvedValueOnce(maskedPayload())
    mocks.getSessionSecrets.mockResolvedValueOnce(revealedPayload())
    const container = await renderSection()

    const button = container.querySelector('[data-testid="secrets-session-reveal"]')
    expect(button, 'кнопка раскрытия не найдена').toBeTruthy()
    expect(button!.textContent).toContain(enDict['secrets.session.showValues'])

    await act(async () => {
      ;(button as HTMLElement).click()
    })
    await flush()

    expect(mocks.getSessionSecrets).toHaveBeenLastCalledWith('s1', { withSecrets: true })
    const text = container.textContent ?? ''
    expect(text).toContain('sk-real-value')
    // Vault-ссылка значения не отдаёт даже при раскрытии — там только адрес.
    expect(text).toContain(enDict['secrets.session.inVault'])
  })

  it('AUDITOR не видит кнопку раскрытия: сервер отдал бы 403', async () => {
    // Сессия принадлежит другому пользователю — права раскрытия у аудитора нет.
    setUser(['AUDITOR'], 'u9')
    const container = await renderSection()

    expect(container.querySelector('[data-testid="secrets-session-reveal"]')).toBeNull()
    // Сами плейсхолдеры при этом видны: маски читает AUDITOR.
    expect(container.querySelectorAll('[data-testid="secrets-session-row"]').length).toBe(2)
  })

  it('403 — текст «нет доступа», а не пустое состояние', async () => {
    mocks.getSessionSecrets.mockRejectedValue({ status: 403 })
    const container = await renderSection()

    const error = container.querySelector('[data-testid="secrets-session-error"]')
    expect(error).toBeTruthy()
    expect(error!.getAttribute('role')).toBe('alert')
    expect(error!.textContent).toBe(enDict['secrets.session.forbidden'])
    expect(container.querySelector('[data-testid="secrets-session-empty"]')).toBeNull()
  })

  it('прочий сбой чтения — текст «не удалось прочитать»', async () => {
    mocks.getSessionSecrets.mockRejectedValue({ status: 500 })
    const container = await renderSection()

    expect(container.querySelector('[data-testid="secrets-session-error"]')!.textContent).toBe(
      enDict['secrets.session.loadFailed'],
    )
  })

  it('пустой набор плейсхолдеров — пустое состояние', async () => {
    mocks.getSessionSecrets.mockResolvedValue({ sessionId: 's1', placeholders: [], secrets: {} })

    const container = await renderSection()

    const emptyText = container.querySelector('[data-testid="secrets-session-empty"]')!.textContent
    expect(emptyText).toContain(enDict['secrets.session.empty'])
    expect(emptyText).toContain(enDict['secrets.session.emptyHint'])
  })

  it('без сессии — «нужна сессия» и ни одного запроса', async () => {
    const container = await renderSection(null)

    expect(
      container.querySelector('[data-testid="secrets-session-requires-session"]')!.textContent,
    ).toBe(enDict['secrets.session.requiresSession'])
    expect(mocks.getSessionSecrets).not.toHaveBeenCalled()
  })
})
