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

describe('ReferencesTab — удаление ссылки', () => {
  it('без подтверждения removeSessionReference не вызывается; после — вызывается', async () => {
    const container = await renderTab()
    const del = container.querySelector('button[title="Remove reference"]') as HTMLButtonElement | null
    expect(del, 'кнопка удаления ссылки').toBeTruthy()

    mocks.confirm.mockResolvedValueOnce(false)
    await act(async () => { del!.click() })
    await act(async () => {})
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['reference.deleteConfirmTitle'],
        message: enDict['reference.deleteConfirmMessage'].replace('{name}', 'Источник'),
        variant: 'danger',
      }),
    )
    expect(mocks.removeSessionReference).not.toHaveBeenCalled()

    await act(async () => { del!.click() })
    await act(async () => {})
    expect(mocks.removeSessionReference).toHaveBeenCalledWith('s1', 'ref-1')
    expect(container.querySelector('button[title="Remove reference"]')).toBeNull()
  })
})

describe('ReferencesTab — кнопка «Слияние»', () => {
  const mergeButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>('[data-testid="references-merge"]')

  it('есть при непустом списке и выставляет forwardMode mode=merge', async () => {
    const container = await renderTab()
    const btn = mergeButton(container)
    expect(btn, 'кнопка слияния').toBeTruthy()
    expect(btn!.getAttribute('title')).toBe(enDict['reference.merge'])

    await act(async () => { btn!.click() })

    expect(useUIStore.getState().forwardMode).toEqual({
      active: true,
      sourceSessionId: 's1',
      sourceIndices: [],
      mode: 'merge',
    })
  })

  it('есть и при пустом списке ссылок', async () => {
    mocks.getSessionReferences.mockResolvedValue({ references: [] })
    const container = await renderTab()
    expect(container.querySelector('[data-testid="reference-empty"]')).not.toBeNull()
    expect(mergeButton(container), 'кнопка слияния при пустом списке').toBeTruthy()
  })

  it('скрыта для read-only сессии (субагент и архив)', async () => {
    await act(async () => {
      useSessionsStore.setState({
        sessions: [{ id: 's1', name: 'S', project_id: null, session_origin: 'subagent' }],
      } as never)
    })
    let container = await renderTab()
    expect(mergeButton(container)).toBeNull()

    await act(async () => {
      useSessionsStore.setState({
        sessions: [
          { id: 's1', name: 'S', project_id: null, archived_at: '2026-01-01T00:00:00Z' },
        ],
      } as never)
    })
    container = await renderTab()
    expect(mergeButton(container)).toBeNull()
  })
})
