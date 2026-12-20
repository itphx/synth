/**
 * Кнопка входа в поиск в шапке левой колонки: иконка лупы перед «Свернуть
 * все» (через разделитель) открывает плавающую панель поиска.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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
import { useUIStore } from '@/stores/useUIStore'
import { ProjectsTabToolbar } from './ProjectsTabToolbar'

vi.mock('@/components/panels/CreateProjectPopover', () => ({
  CreateProjectPopover: ({ trigger }: { trigger: React.ReactNode }) => <>{trigger}</>,
}))
vi.mock('@/components/panels/SessionCreateDialog', () => ({
  SessionCreateDialog: () => null,
}))
vi.mock('@/hooks/useNotification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useNotification')>()
  return { ...actual, useNotification: () => ({ notify: vi.fn() }) }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>)
  })
  return host
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  useUIStore.setState({ chatSearchOpen: false, chatSearchFocusRequest: 0 })
})

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  document.body.innerHTML = ''
})

describe('ProjectsTabToolbar: кнопка поиска', () => {
  it('иконка лупы стоит перед «Свернуть все» через разделитель', async () => {
    const host = await render(<ProjectsTabToolbar />)
    const search = host.querySelector<HTMLButtonElement>('[data-testid="projects-search"]')
    expect(search).not.toBeNull()
    expect(search!.getAttribute('aria-label')).toBe('Search chat and projects')

    const separator = search!.nextElementSibling as HTMLElement | null
    expect(separator?.className).toContain('bg-sidebar-border')
    const collapse = separator?.nextElementSibling as HTMLButtonElement | null
    expect(collapse?.getAttribute('title')).toBe('Collapse all')
  })

  it('клик открывает панель поиска (openChatSearch)', async () => {
    const host = await render(<ProjectsTabToolbar />)
    const search = host.querySelector<HTMLButtonElement>('[data-testid="projects-search"]')!

    await act(async () => {
      search.click()
    })

    const state = useUIStore.getState()
    expect(state.chatSearchOpen).toBe(true)
    expect(state.chatSearchFocusRequest).toBe(1)
  })

  it('пока панель открыта, лупа подсвечена; повторный клик закрывает панель', async () => {
    const host = await render(<ProjectsTabToolbar />)
    const search = () => host.querySelector<HTMLButtonElement>('[data-testid="projects-search"]')!

    await act(async () => {
      search().click()
    })
    expect(useUIStore.getState().chatSearchOpen).toBe(true)
    expect(search().getAttribute('data-active')).toBe('true')
    expect(search().getAttribute('aria-pressed')).toBe('true')
    expect(search().className).toContain('text-primary')

    await act(async () => {
      search().click()
    })
    expect(useUIStore.getState().chatSearchOpen).toBe(false)
    expect(search().getAttribute('data-active')).toBeNull()
    expect(search().getAttribute('aria-pressed')).toBe('false')
    expect(search().className).toContain('text-muted-foreground')
  })
})
