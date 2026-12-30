/**
 * CenterTabs — контекстное меню вкладки, закрепление (pinned) и временные
 * (preview) вкладки.
 *
 * Проверяем решения владельца:
 * - «Закрепить/Открепить вкладку» — первым пунктом меню;
 * - у закреплённой вкладки нет крестика (вместо него иконка булавки), пункта
 *   «Закрыть вкладку» в меню нет, средний клик её не закрывает;
 * - «Закрыть другие» / «Закрыть вкладки справа» / «Закрыть все вкладки» не
 *   трогают закреплённые; «Закрыть все вкладки» — красным и за разделителем;
 * - временная вкладка — курсивом, двойной клик делает её постоянной.
 */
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

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Icon, type IconName } from '@/components/icon/Icon'
import { CenterTabs } from './CenterTabs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'

const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// jsdom не реализует scrollIntoView — его зовёт эффект CenterTabs.
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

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

const tab = (id: string, extra: Partial<CenterTab> = {}): CenterTab => ({
  id,
  type: 'chat',
  title: id.toUpperCase(),
  data: { sessionId: id },
  ...extra,
})

/** Одна секция с перечисленными вкладками и активной `activeId`. */
function setTabs(tabs: CenterTab[], activeId?: string): void {
  const active = activeId ?? tabs[0]?.id ?? null
  useUIStore.setState({
    centerTabs: tabs,
    centerPanes: [{ id: 'pane-1', tabIds: tabs.map((t) => t.id), activeTabId: active }],
    activePaneId: 'pane-1',
    activeCenterTabId: active,
  })
}

/** Две секции: pane-1 и pane-2. */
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
  })
}

async function openMenu(container: HTMLElement, tabId: string): Promise<HTMLElement> {
  const el = container.querySelector(`[data-tab-id="${tabId}"]`) as HTMLElement | null
  expect(el, `вкладка ${tabId}`).not.toBeNull()
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
  })
  const menu = container.querySelector('[data-testid="center-tab-menu"]') as HTMLElement | null
  expect(menu).not.toBeNull()
  return menu!
}

function menuLabels(menu: HTMLElement): string[] {
  return [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent ?? '')
}

function menuItem(menu: HTMLElement, label: string): HTMLButtonElement {
  const found = [...menu.querySelectorAll('[role="menuitem"]')].find(
    (b) => b.textContent === label,
  )
  expect(found, `пункт меню «${label}»`).toBeTruthy()
  return found as HTMLButtonElement
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await act(async () => {})
}

async function iconMarkup(name: IconName): Promise<string> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<Icon name={name} className="size-3" />)
  })
  return container.innerHTML
}

beforeEach(() => {
  confirmMock.mockReset()
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: [],
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useSessionsStore.setState({ sessions: [] } as never)
  setTabs([tab('a'), tab('b'), tab('c')], 'a')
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
  vi.clearAllMocks()
})

describe('CenterTabs — закрепление вкладок', () => {
  it('«Закрепить вкладку» — первый пункт меню; закрепление переносит вкладку в начало секции', async () => {
    const container = await renderTabs()
    const menu = await openMenu(container, 'b')
    expect(menuLabels(menu)[0]).toBe(enDict['center.pinTab'])

    await click(menuItem(menu, enDict['center.pinTab']))

    const state = useUIStore.getState()
    expect(state.centerTabs.find((t) => t.id === 'b')?.pinned).toBe(true)
    expect(state.centerPanes[0].tabIds).toEqual(['b', 'a', 'c'])
  })

  it('у закреплённой вкладки нет кнопки закрытия, вместо неё — иконка булавки', async () => {
    setTabs([tab('a', { pinned: true }), tab('b')], 'b')
    const container = await renderTabs()

    const pinnedTab = container.querySelector('[data-tab-id="a"]') as HTMLElement
    expect(pinnedTab.querySelector('button')).toBeNull()
    const pinIcon = pinnedTab.querySelector('[data-testid="tab-pinned-icon"]') as HTMLElement | null
    expect(pinIcon).not.toBeNull()
    expect(pinIcon!.innerHTML).toBe(await iconMarkup('pushpin'))

    // У обычной вкладки крестик на месте.
    const normalTab = container.querySelector('[data-tab-id="b"]') as HTMLElement
    expect(normalTab.querySelector('button')).not.toBeNull()
    expect(normalTab.querySelector('[data-testid="tab-pinned-icon"]')).toBeNull()
  })

  it('меню закреплённой вкладки: «Открепить вкладку» есть, «Закрыть вкладку» — нет', async () => {
    setTabs([tab('a', { pinned: true }), tab('b')], 'a')
    const container = await renderTabs()
    const menu = await openMenu(container, 'a')
    const labels = menuLabels(menu)

    expect(labels).toContain(enDict['center.unpinTab'])
    expect(labels).not.toContain(enDict['center.closeTab'])

    await click(menuItem(menu, enDict['center.unpinTab']))
    expect(useUIStore.getState().centerTabs.find((t) => t.id === 'a')?.pinned).toBeUndefined()
  })

  it('средний клик не закрывает закреплённую вкладку, но закрывает обычную', async () => {
    setTabs([tab('a', { pinned: true }), tab('b')], 'a')
    const container = await renderTabs()

    const pinnedTab = container.querySelector('[data-tab-id="a"]') as HTMLElement
    await act(async () => {
      pinnedTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 1 }))
    })
    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['a', 'b'])

    const normalTab = container.querySelector('[data-tab-id="b"]') as HTMLElement
    await act(async () => {
      normalTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 1 }))
    })
    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['a'])
  })
})

describe('CenterTabs — временные (preview) вкладки', () => {
  it('заголовок временной вкладки — курсивом, у постоянной — нет', async () => {
    setTabs([tab('a', { preview: true }), tab('b')], 'a')
    const container = await renderTabs()

    const previewTitle = container.querySelector('[data-tab-id="a"] span.truncate') as HTMLElement
    expect(previewTitle.classList.contains('italic')).toBe(true)
    const permanentTitle = container.querySelector('[data-tab-id="b"] span.truncate') as HTMLElement
    expect(permanentTitle.classList.contains('italic')).toBe(false)
  })

  it('двойной клик по временной вкладке снимает preview', async () => {
    setTabs([tab('a', { preview: true }), tab('b')], 'b')
    const container = await renderTabs()
    const el = container.querySelector('[data-tab-id="a"]') as HTMLElement

    await act(async () => {
      el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })

    const state = useUIStore.getState()
    expect(state.centerTabs.find((t) => t.id === 'a')?.preview).toBeUndefined()
  })
})

describe('CenterTabs — «Закрыть другие»', () => {
  it('закрывает прочие незакреплённые вкладки секции, оставляет выбранную и закреплённые, активирует выбранную', async () => {
    setPanes(
      [
        { id: 'pane-1', tabIds: ['a', 'b', 'c', 'd'], activeTabId: 'd' },
        { id: 'pane-2', tabIds: ['e'], activeTabId: 'e' },
      ],
      'pane-1',
      [tab('a', { pinned: true }), tab('b'), tab('c'), tab('d'), tab('e')],
    )
    const container = await renderTabs('pane-1')
    const menu = await openMenu(container, 'c')
    const closeOthers = menuItem(menu, enDict['center.closeOtherTabs'])
    expect(closeOthers.disabled).toBe(false)

    await click(closeOthers)

    const state = useUIStore.getState()
    expect(state.centerTabs.map((t) => t.id)).toEqual(['a', 'c', 'e'])
    expect(state.centerPanes[0].tabIds).toEqual(['a', 'c'])
    // Вкладки другой секции не тронуты.
    expect(state.centerPanes[1].tabIds).toEqual(['e'])
    // Выбранная вкладка стала активной в своей секции.
    expect(state.centerPanes[0].activeTabId).toBe('c')
    expect(state.activeCenterTabId).toBe('c')
  })

  it('disabled, когда закрывать нечего', async () => {
    setTabs([tab('a', { pinned: true }), tab('b')], 'b')
    const container = await renderTabs()
    const menu = await openMenu(container, 'b')
    expect(menuItem(menu, enDict['center.closeOtherTabs']).disabled).toBe(true)
  })
})

describe('CenterTabs — «Закрыть вкладки справа»', () => {
  it('закреплённые справа не закрывает', async () => {
    setTabs(
      [tab('a', { pinned: true }), tab('p2', { pinned: true }), tab('b'), tab('c')],
      'a',
    )
    const container = await renderTabs()
    const menu = await openMenu(container, 'a')
    const closeRight = menuItem(menu, enDict['center.closeTabsRight'])
    expect(closeRight.disabled).toBe(false)

    await click(closeRight)

    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['a', 'p2'])
  })

  it('disabled, когда справа только закреплённые', async () => {
    setTabs([tab('a', { pinned: true }), tab('p2', { pinned: true })], 'a')
    const container = await renderTabs()
    const menu = await openMenu(container, 'a')
    expect(menuItem(menu, enDict['center.closeTabsRight']).disabled).toBe(true)
  })
})

describe('CenterTabs — «Закрыть все вкладки»', () => {
  it('красный пункт за разделителем, закрывает только незакреплённые', async () => {
    setTabs([tab('a', { pinned: true }), tab('b'), tab('c')], 'b')
    const container = await renderTabs()
    const menu = await openMenu(container, 'b')
    const closeAll = menuItem(menu, enDict['center.closeAllTabs'])

    expect(closeAll.className).toContain('text-status-error')
    // Перед пунктом «Закрыть все вкладки» — разделитель (не кнопка меню).
    const prev = closeAll.previousElementSibling as HTMLElement | null
    expect(prev).not.toBeNull()
    expect(prev!.getAttribute('role')).not.toBe('menuitem')
    expect(prev!.className).toContain('h-px')

    await click(closeAll)

    const state = useUIStore.getState()
    expect(state.centerTabs.map((t) => t.id)).toEqual(['a'])
    expect(state.centerPanes[0].tabIds).toEqual(['a'])
  })

  it('disabled, когда все вкладки закреплены', async () => {
    setTabs([tab('a', { pinned: true }), tab('b', { pinned: true })], 'a')
    const container = await renderTabs()
    const menu = await openMenu(container, 'a')
    expect(menuItem(menu, enDict['center.closeAllTabs']).disabled).toBe(true)
  })

  it('dirty среди закрываемых — один confirm; закреплённая в набор закрытия не попадает', async () => {
    setTabs(
      [
        tab('a', { pinned: true, editingState: 'dirty' }),
        tab('b', { editingState: 'dirty' }),
        tab('c'),
      ],
      'b',
    )
    const container = await renderTabs()

    confirmMock.mockResolvedValue(false)
    let menu = await openMenu(container, 'b')
    await click(menuItem(menu, enDict['center.closeAllTabs']))

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(confirmMock).toHaveBeenCalledWith({
      title: enDict['center.closeAllTabs'],
      message: enDict['file.unsavedChanges'],
      variant: 'warning',
    })
    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['a', 'b', 'c'])

    // Согласие: закрываются только незакреплённые, закреплённая (даже dirty) остаётся.
    confirmMock.mockResolvedValue(true)
    menu = await openMenu(container, 'b')
    await click(menuItem(menu, enDict['center.closeAllTabs']))
    await act(async () => {})

    expect(useUIStore.getState().centerTabs.map((t) => t.id)).toEqual(['a'])
  })
})
