import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getSessionReferences: vi.fn(),
  getSession: vi.fn(),
  getSessionMessages: vi.fn(),
  removeSessionReference: vi.fn(),
  confirm: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/stores/transportStore', () => ({ applyHistoryPage: vi.fn() }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ReferencesTab } from './ReferencesTab'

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
