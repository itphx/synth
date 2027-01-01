import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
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

vi.mock('@/lib/confirm', () => ({ confirm: vi.fn() }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CenterTabs } from './CenterTabs'
import { Icon, type IconName } from '@/components/icon/Icon'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'

const roots: Array<{ root: Root; container: HTMLElement }> = []

type MediaListener = () => void
const media = { phone: false, tablet: false }
const listeners = new Set<MediaListener>()

/** Мок `matchMedia` для device-зон (`useDevice`): телефон / планшет / десктоп. */
function installMatchMedia(): void {
  const matchMedia = (query: string) => ({
    media: query,
    matches: query.includes('max-width: 768px')
      ? media.phone
      : query.includes('(min-width: 769px)')
        ? media.tablet
        : false,
    onchange: null,
    addEventListener: (_type: 'change', listener: MediaListener) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: MediaListener) => listeners.delete(listener),
    addListener: (listener: MediaListener) => listeners.add(listener),
    removeListener: (listener: MediaListener) => listeners.delete(listener),
    dispatchEvent: () => false,
  })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMedia })
}

async function iconMarkup(name: IconName): Promise<string> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Icon name={name} className="size-4" />)
  })
  return container.innerHTML
}

async function renderTabs(paneId?: string): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <CenterTabs paneId={paneId} />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

const tab = (id: string, title = id): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId: id },
})

function setPanes(
  panes: Array<{ id: string; tabIds: string[]; activeTabId: string | null }>,
  activePaneId: string,
  tabs: CenterTab[],
): void {
  useUIStore.setState({
    centerTabs: tabs,
    centerPanes: panes,
    activePaneId,
    activeCenterTabId: panes.find((p) => p.id === activePaneId)?.activeTabId ?? null,
    centerExpandedPaneId: null,
    centerFullscreenPaneId: null,
  })
}

function onePane(): void {
  setPanes(
    [{ id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'a' }],
    'pane-1',
    [tab('a', 'A'), tab('b', 'B')],
  )
}

function twoPanes(): void {
  setPanes(
    [
      { id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'a' },
      { id: 'pane-2', tabIds: ['c'], activeTabId: 'c' },
    ],
    'pane-1',
    [tab('a', 'A'), tab('b', 'B'), tab('c', 'C')],
  )
}

function actions(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-action]')].map(
    (el) => el.getAttribute('data-action') ?? '',
  )
}

function button(container: HTMLElement, action: string): HTMLButtonElement {
  return container.querySelector(`[data-action="${action}"]`) as HTMLButtonElement
}

beforeEach(() => {
  media.phone = false
  media.tablet = false
  listeners.clear()
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: [],
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useUserSettingsStore.setState({ addonRailPins: [] })
  useSessionsStore.setState({ sessions: [] } as never)
  useUIStore.setState({ centerPaneAxis: 'row' })
  onePane()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
  delete (window as unknown as { matchMedia?: unknown }).matchMedia
  listeners.clear()
  vi.clearAllMocks()
})

describe('PaneHeaderActions — состав кнопок шапки секции', () => {
  it('одна секция: split-pane, split-pane-column, pane-fullscreen', async () => {
    const container = await renderTabs('pane-1')
    expect(actions(container)).toEqual(['split-pane', 'split-pane-column', 'pane-fullscreen'])
    expect(button(container, 'toggle-pane-axis')).toBeNull()
    expect(button(container, 'pane-expand')).toBeNull()
    expect(button(container, 'close-pane')).toBeNull()
  })

  it('две секции, первая: pane-expand, pane-fullscreen', async () => {
    twoPanes()
    const container = await renderTabs('pane-1')
    expect(actions(container)).toEqual(['pane-expand', 'pane-fullscreen'])
    expect(button(container, 'toggle-pane-axis')).toBeNull()
    expect(button(container, 'split-pane')).toBeNull()
    expect(button(container, 'split-pane-column')).toBeNull()
    expect(button(container, 'close-pane')).toBeNull()
  })

  it('две секции, вторая: toggle-pane-axis, pane-expand, pane-fullscreen, close-pane', async () => {
    twoPanes()
    const container = await renderTabs('pane-2')
    expect(actions(container)).toEqual([
      'toggle-pane-axis',
      'pane-expand',
      'pane-fullscreen',
      'close-pane',
    ])
    expect(button(container, 'split-pane')).toBeNull()
    expect(button(container, 'split-pane-column')).toBeNull()
  })

  it('aria-label кнопок — ключи enDict (split/fullscreen/expand/close)', async () => {
    const one = await renderTabs('pane-1')
    expect(button(one, 'split-pane').getAttribute('aria-label')).toBe(enDict['center.splitPane'])
    expect(button(one, 'split-pane-column').getAttribute('aria-label')).toBe(
      enDict['center.splitPaneHorizontal'],
    )
    expect(button(one, 'pane-fullscreen').getAttribute('aria-label')).toBe(
      enDict['center.paneFullscreen'],
    )

    await act(async () => {
      twoPanes()
    })
    const first = await renderTabs('pane-1')
    expect(button(first, 'pane-expand').getAttribute('aria-label')).toBe(
      enDict['center.paneExpand'],
    )
    expect(button(first, 'pane-fullscreen').getAttribute('aria-label')).toBe(
      enDict['center.paneFullscreen'],
    )

    const second = await renderTabs('pane-2')
    expect(button(second, 'toggle-pane-axis').getAttribute('aria-label')).toBe(
      enDict['center.paneAxisToColumn'],
    )
    expect(button(second, 'pane-expand').getAttribute('aria-label')).toBe(
      enDict['center.paneExpand'],
    )
    expect(button(second, 'pane-fullscreen').getAttribute('aria-label')).toBe(
      enDict['center.paneFullscreen'],
    )
    expect(button(second, 'close-pane').getAttribute('aria-label')).toBe(enDict['center.closePane'])
  })
})

describe('PaneHeaderActions — иконки и клики pane-expand / pane-fullscreen', () => {
  it('pane-fullscreen: иконка fullscreen, клик ставит centerFullscreenPaneId и активирует секцию', async () => {
    twoPanes()
    const first = await renderTabs('pane-1')
    const fs = button(first, 'pane-fullscreen')
    expect(fs.innerHTML).toBe(await iconMarkup('fullscreen'))

    await act(async () => {
      fs.click()
    })

    const s = useUIStore.getState()
    expect(s.centerFullscreenPaneId).toBe('pane-1')
    expect(s.activePaneId).toBe('pane-1')

    // Повторный клик — выход из полноэкранного режима.
    const after = button(first, 'pane-fullscreen')
    await act(async () => {
      after.click()
    })
    expect(useUIStore.getState().centerFullscreenPaneId).toBeNull()
  })

  it('pane-expand (ось row): клик расширяет секцию, aria-pressed=true, иконка contract-left-right-line', async () => {
    twoPanes()
    const container = await renderTabs('pane-1')

    const before = button(container, 'pane-expand')
    expect(before.getAttribute('aria-pressed')).toBe('false')
    expect(before.innerHTML).toBe(await iconMarkup('expand-left-right-line'))
    expect(before.getAttribute('aria-label')).toBe(enDict['center.paneExpand'])

    await act(async () => {
      before.click()
    })
    expect(useUIStore.getState().centerExpandedPaneId).toBe('pane-1')

    const expanded = button(container, 'pane-expand')
    expect(expanded.getAttribute('aria-pressed')).toBe('true')
    expect(expanded.getAttribute('aria-label')).toBe(enDict['center.paneCollapse'])
    expect(expanded.innerHTML).toBe(await iconMarkup('contract-left-right-line'))

    // Повторный клик — вернуть разделение.
    await act(async () => {
      expanded.click()
    })
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()

    const restored = button(container, 'pane-expand')
    expect(restored.getAttribute('aria-pressed')).toBe('false')
    expect(restored.getAttribute('aria-label')).toBe(enDict['center.paneExpand'])
    expect(restored.innerHTML).toBe(await iconMarkup('expand-left-right-line'))
  })

  it('pane-expand (ось column): иконки expand-up-down-line / contract-up-down-line', async () => {
    twoPanes()
    useUIStore.setState({ centerPaneAxis: 'column' })
    const container = await renderTabs('pane-2')

    const before = button(container, 'pane-expand')
    expect(before.innerHTML).toBe(await iconMarkup('expand-up-down-line'))

    await act(async () => {
      before.click()
    })
    expect(useUIStore.getState().centerExpandedPaneId).toBe('pane-2')

    const expanded = button(container, 'pane-expand')
    expect(expanded.getAttribute('aria-pressed')).toBe('true')
    expect(expanded.innerHTML).toBe(await iconMarkup('contract-up-down-line'))
    expect(expanded.getAttribute('aria-label')).toBe(enDict['center.paneCollapse'])

    await act(async () => {
      expanded.click()
    })
    expect(useUIStore.getState().centerExpandedPaneId).toBeNull()
    expect(button(container, 'pane-expand').innerHTML).toBe(
      await iconMarkup('expand-up-down-line'),
    )
  })

  it('расширение секции 1: у секции 2 aria-pressed=false, у секции 1 — true', async () => {
    twoPanes()
    const first = await renderTabs('pane-1')
    const second = await renderTabs('pane-2')

    await act(async () => {
      button(second, 'pane-expand').click()
    })

    expect(useUIStore.getState().centerExpandedPaneId).toBe('pane-2')
    expect(button(first, 'pane-expand').getAttribute('aria-pressed')).toBe('false')
    expect(button(second, 'pane-expand').getAttribute('aria-pressed')).toBe('true')
  })
})

describe('PaneHeaderActions — мобильный режим (телефон и планшет, ось column)', () => {
  it('телефон, одна секция: только split-pane-column и pane-fullscreen', async () => {
    media.phone = true
    installMatchMedia()
    const container = await renderTabs('pane-1')

    expect(actions(container)).toEqual(['split-pane-column', 'pane-fullscreen'])
    expect(button(container, 'split-pane')).toBeNull()
    expect(button(container, 'split-pane-column').disabled).toBe(false)
  })

  it('телефон, две секции, вторая: pane-expand, pane-fullscreen, close-pane; без toggle-pane-axis', async () => {
    twoPanes()
    media.phone = true
    installMatchMedia()
    const container = await renderTabs('pane-2')

    expect(actions(container)).toEqual(['pane-expand', 'pane-fullscreen', 'close-pane'])
    expect(button(container, 'toggle-pane-axis')).toBeNull()
    // Ось на мобильном — column: иконка expand — вверх/вниз.
    expect(button(container, 'pane-expand').innerHTML).toBe(
      await iconMarkup('expand-up-down-line'),
    )
  })

  it('телефон, две секции, первая: pane-expand, pane-fullscreen (без переключателя оси)', async () => {
    twoPanes()
    media.phone = true
    installMatchMedia()
    const container = await renderTabs('pane-1')

    expect(actions(container)).toEqual(['pane-expand', 'pane-fullscreen'])
    expect(button(container, 'toggle-pane-axis')).toBeNull()
    expect(button(container, 'pane-expand').innerHTML).toBe(
      await iconMarkup('expand-up-down-line'),
    )
  })

  it('планшет: то же самое — ось column, без toggle-pane-axis и без split-pane', async () => {
    media.tablet = true
    installMatchMedia()
    const one = await renderTabs('pane-1')
    expect(actions(one)).toEqual(['split-pane-column', 'pane-fullscreen'])
    expect(button(one, 'split-pane')).toBeNull()

    await act(async () => {
      twoPanes()
    })
    const second = await renderTabs('pane-2')
    expect(actions(second)).toEqual(['pane-expand', 'pane-fullscreen', 'close-pane'])
    expect(button(second, 'toggle-pane-axis')).toBeNull()
    expect(button(second, 'pane-expand').innerHTML).toBe(
      await iconMarkup('expand-up-down-line'),
    )
  })
})
