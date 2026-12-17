import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import {
  DEFAULT_INSTRUCTIONS_LIMITS,
  resetInstructionsLimitsCache,
} from '@/lib/api/instructionsLimits'
import { useInstructionsStore } from '@/stores/instructionsStore'
import { InstructionsWarningPanel } from './InstructionsWarningPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
}

async function renderPanel(sessionId = 's1'): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <InstructionsWarningPanel sessionId={sessionId} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

function setTotal(sessionId: string, total: number, limited = false): void {
  useInstructionsStore.setState({
    totalBySession: { [sessionId]: total },
    totalLimitedBySession: { [sessionId]: limited },
  })
}

beforeEach(() => {
  // Кэш лимитов живёт на модуль: без сброса тесты влияли бы друг на друга.
  resetInstructionsLimitsCache(DEFAULT_INSTRUCTIONS_LIMITS)
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  useInstructionsStore.setState({ usedBySession: {}, totalBySession: {}, totalLimitedBySession: {} })
  resetInstructionsLimitsCache(null)
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('InstructionsWarningPanel — баннер над композером', () => {
  it('молчит, пока жёсткий лимит не сработал', async () => {
    setTotal('s1', DEFAULT_INSTRUCTIONS_LIMITS.totalMaxChars)
    const container = await renderPanel()
    expect(byTestId(container, 'instructions-warning-panel')).toBeNull()
  })

  it('молчит без данных сессии', async () => {
    const container = await renderPanel()
    expect(byTestId(container, 'instructions-warning-panel')).toBeNull()
  })

  it('показывает объём и лимит, когда жёсткий лимит сработал', async () => {
    const total = DEFAULT_INSTRUCTIONS_LIMITS.totalMaxChars + 1_000
    setTotal('s1', total, true)
    const container = await renderPanel()

    const banner = byTestId(container, 'instructions-warning-panel')
    expect(banner).not.toBeNull()
    expect(banner!.getAttribute('data-variant')).toBe('warning')
    expect(banner!.textContent).toContain(
      enDict['chat.instructionsWarning.title']
        .replace('{total}', total.toLocaleString('en'))
        .replace('{max}', DEFAULT_INSTRUCTIONS_LIMITS.totalMaxChars.toLocaleString('en')),
    )
    expect(banner!.textContent).toContain(enDict['chat.instructionsWarning.hint'])
  })

  it('берёт лимит из настройки инстанса, а не только дефолт', async () => {
    resetInstructionsLimitsCache({ ...DEFAULT_INSTRUCTIONS_LIMITS, totalMaxChars: 1_000 })
    setTotal('s1', 1_500, true)
    const container = await renderPanel()

    const banner = byTestId(container, 'instructions-warning-panel')
    expect(banner).not.toBeNull()
    expect(banner!.textContent).toContain('1,000')
  })
})
