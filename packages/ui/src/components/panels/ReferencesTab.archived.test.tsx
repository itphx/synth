/**
 * PROP-154: архивная сессия — вкладка «Ссылки» read-only.
 *
 * Что закреплено:
 * - баннер `archive-readonly-banner` (текст `archive.readOnly.session`);
 * - кнопка «Удалить» ссылку disabled, `removeSessionReference` не вызывается;
 * - активная сессия — кнопка активна, удаление работает как раньше.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getSessionReferences: vi.fn(),
  getSessionFiles: vi.fn(),
  getSession: vi.fn(),
  getSessionMessages: vi.fn(),
  removeSessionReference: vi.fn(),
  confirm: vi.fn(),
}))

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/stores/transportStore', () => ({ applyHistoryPage: vi.fn() }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ReferencesTab } from './ReferencesTab'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderTab(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <ReferencesTab sessionId="s1" />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.confirm.mockResolvedValue(true)
  mocks.getSessionReferences.mockResolvedValue({
    references: [
      { sessionId: 'ref-1', label: 'Источник', messageRange: [1, 5], createdAt: '2026-01-01T00:00:00Z' },
    ],
  })
  mocks.getSession.mockResolvedValue({ id: 'ref-1', name: 'Источник' })
  mocks.getSessionMessages.mockResolvedValue({ messages: [], session_id: 's1' })
  mocks.removeSessionReference.mockResolvedValue({ ok: true })
  mocks.getSessionFiles.mockResolvedValue({ files: [] })
  useUIStore.setState({
    forwardMode: { active: false, sourceSessionId: null, sourceIndices: [], mode: 'forward' },
  })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: null }],
  } as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => { root.unmount() })
    container.remove()
  }
  document.body.innerHTML = ''
})

describe('ReferencesTab — архивная сессия (PROP-154)', () => {
  const removeButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('button[title="Remove reference"]')

  it('баннер есть, «Удалить» disabled, DELETE не вызван', async () => {
    await act(async () => {
      useSessionsStore.setState({
        sessions: [
          { id: 's1', name: 'S', project_id: null, archived_at: '2026-01-01T00:00:00Z' },
        ],
      } as never)
    })
    const container = await renderTab()

    const banner = container.querySelector('[data-testid="archive-readonly-banner"]')
    expect(banner, 'баннер архива').not.toBeNull()
    expect(banner!.textContent).toContain(enDict['archive.readOnly.session'])
    // Кнопка слияния у read-only скрыта.
    expect(container.querySelector('[data-testid="references-merge"]')).toBeNull()

    const del = removeButton(container)
    expect(del, 'кнопка удаления ссылки').not.toBeNull()
    expect(del!.disabled).toBe(true)

    await act(async () => { del!.click() })
    await act(async () => {})

    expect(mocks.confirm).not.toHaveBeenCalled()
    expect(mocks.removeSessionReference).not.toHaveBeenCalled()
  })

  it('активная сессия — без баннера, «Удалить» активна', async () => {
    const container = await renderTab()

    expect(container.querySelector('[data-testid="archive-readonly-banner"]')).toBeNull()
    const del = removeButton(container)!
    expect(del.disabled).toBe(false)

    await act(async () => { del.click() })
    await act(async () => {})
    expect(mocks.removeSessionReference).toHaveBeenCalledWith('s1', 'ref-1')
  })
})
