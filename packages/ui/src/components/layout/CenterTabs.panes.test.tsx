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
import { CenterTabs } from './CenterTabs'
import { Icon, type IconName } from '@/components/icon/Icon'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'

const confirmMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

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

/** `CursorMenu` рендерится порталом в `document.body`; берём последнее открытое меню. */
function queryMenu(): HTMLElement {
  const menus = document.querySelectorAll('[data-testid="center-tab-menu"]')
  return menus[menus.length - 1] as HTMLElement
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
  })
}

beforeEach(() => {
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
  setPanes(
    [
      { id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'a' },
      { id: 'pane-2', tabIds: ['c'], activeTabId: 'c' },
    ],
    'pane-1',
    [tab('a', 'A'), tab('b', 'B'), tab('c', 'C')],
  )
  useUIStore.setState({ centerPaneAxis: 'row' })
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
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('CenterTabs по paneId (PROP-165)', () => {
  it('рендерит только вкладки своей колонки', async () => {
    const container = await renderTabs('pane-1')
    expect(container.querySelector('[data-tab-id="a"]')).not.toBeNull()
    expect(container.querySelector('[data-tab-id="b"]')).not.toBeNull()
    expect(container.querySelector('[data-tab-id="c"]')).toBeNull()
  })

  it('вторая колонка рендерит свои вкладки', async () => {
    const container = await renderTabs('pane-2')
    expect(container.querySelector('[data-tab-id="c"]')).not.toBeNull()
    expect(container.querySelector('[data-tab-id="a"]')).toBeNull()
  })

  it('кнопка «Разделить» disabled при одной вкладке в колонке (одна колонка)', async () => {
    setPanes(
      [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      'pane-1',
      [tab('a', 'A')],
    )
    const container = await renderTabs('pane-1')
    const btn = container.querySelector('[data-action="split-pane"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.disabled).toBe(true)
    // Курсор не меняется (на disabled-кнопке тоже): нет cursor-not-allowed/pointer.
    expect(btn.className).not.toContain('cursor-')
  })

  it('в режиме разделения кнопка закрытия одна — у правой колонки, закрывает колонку целиком', async () => {
    // У левой колонки кнопки нет (закрытие разделения — однозначно у правой).
    const left = await renderTabs('pane-1')
    expect(left.querySelector('[data-action="split-pane"]')).toBeNull()
    expect(left.querySelector('[data-action="close-pane"]')).toBeNull()

    const container = await renderTabs('pane-2')
    const btn = container.querySelector('[data-action="close-pane"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.disabled).toBe(false)
    expect(btn.className).not.toContain('cursor-')

    await act(async () => {
      btn.click()
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'b', 'c'])
    // Активной остаётся вкладка оставшейся (левой) колонки.
    expect(s.centerPanes[0].activeTabId).toBe('a')
    expect(s.activeCenterTabId).toBe('a')
  })

  it('кнопка «Разделить» активна при двух вкладках и разделяет колонку', async () => {
    setPanes(
      [{ id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'b' }],
      'pane-1',
      [tab('a', 'A'), tab('b', 'B')],
    )
    const container = await renderTabs('pane-1')
    const btn = container.querySelector('[data-action="split-pane"]') as HTMLButtonElement
    expect(btn.disabled).toBe(false)

    await act(async () => {
      btn.click()
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerPanes[1].tabIds).toEqual(['b'])
    expect(s.activePaneId).toBe('pane-2')
  })

  it('контекстное меню вкладки: «Открыть в соседней колонке» переносит вкладку', async () => {
    setPanes(
      [{ id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'a' }],
      'pane-1',
      [tab('a', 'A'), tab('b', 'B')],
    )
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="a"]') as HTMLElement

    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })

    const menu = queryMenu()
    expect(menu).not.toBeNull()
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(labels).toEqual([
      enDict['center.pinTab'],
      enDict['center.moveToPaneRight'],
      'Close tab',
      enDict['center.closeOtherTabs'],
      enDict['center.closeTabsRight'],
      enDict['center.closeAllTabs'],
    ])

    const openOther = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['center.moveToPaneRight'],
    ) as HTMLButtonElement
    await act(async () => {
      openOther.click()
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerPanes[1].tabIds).toEqual(['a'])
    expect(s.activePaneId).toBe('pane-2')
  })

  it('меню правой колонки: перенос направлен влево (текст и иконка contract-left-line)', async () => {
    const container = await renderTabs('pane-2')
    const tabEl = container.querySelector('[data-tab-id="c"]') as HTMLElement
    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    // Первый пункт — закрепление, второй — направленный перенос (с иконкой).
    expect(labels[1]).toBe(enDict['center.moveToPaneLeft'])
    // Иконка направленного переноса — svg внутри пункта.
    const items = menu.querySelectorAll('[role="menuitem"]')
    expect(items[1]?.querySelector('svg')).not.toBeNull()
  })

  it('при column подписи направленного переноса — «ниже/выше»', async () => {
    useUIStore.setState({ centerPaneAxis: 'column' })
    const left = await renderTabs('pane-1')
    const tabA = left.querySelector('[data-tab-id="a"]') as HTMLElement
    await act(async () => {
      tabA.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menuLeft = queryMenu()
    const leftLabels = [...menuLeft.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(leftLabels[1]).toBe(enDict['center.moveToPaneDown'])
    expect(menuLeft.querySelectorAll('[role="menuitem"]')[1]?.querySelector('svg')).not.toBeNull()

    const right = await renderTabs('pane-2')
    const tabC = right.querySelector('[data-tab-id="c"]') as HTMLElement
    await act(async () => {
      tabC.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menuRight = queryMenu()
    const rightLabels = [...menuRight.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(rightLabels[1]).toBe(enDict['center.moveToPaneUp'])
  })

  it('контекстное меню второй колонки содержит «Закрыть колонку»', async () => {
    const container = await renderTabs('pane-2')
    const tabEl = container.querySelector('[data-tab-id="c"]') as HTMLElement

    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })

    const menu = queryMenu()
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(labels).toContain('Close section')

    const closePaneBtn = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === 'Close section',
    ) as HTMLButtonElement
    await act(async () => {
      closePaneBtn.click()
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'b', 'c'])
    // Активной остаётся вкладка оставшейся (левой) колонки.
    expect(s.activeCenterTabId).toBe('a')
  })

  it('контекстное меню вкладки addon-panel: «Закрепить слева/справа», «Открепить» (ADR-166 §3)', async () => {
    setPanes(
      [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      'pane-1',
      [
        {
          id: 'a',
          type: 'addon-panel',
          title: 'Черновики',
          data: { addonPack: 'synth-media', addonPanelId: 'drafts' },
        },
      ],
    )
    const pinSpy = vi
      .spyOn(useUserSettingsStore.getState(), 'setAddonRailPin')
      .mockResolvedValue()
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="a"]') as HTMLElement

    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(labels).toEqual([
      enDict['center.pinTab'],
      enDict['center.moveToPaneRight'],
      enDict['panelRail.pin.left'],
      enDict['panelRail.pin.right'],
      enDict['panelRail.pin.none'],
      'Close tab',
      enDict['center.closeOtherTabs'],
      enDict['center.closeTabsRight'],
      enDict['center.closeAllTabs'],
    ])

    const pinRight = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['panelRail.pin.right'],
    ) as HTMLButtonElement
    await act(async () => {
      pinRight.click()
    })
    expect(pinSpy).toHaveBeenCalledWith('synth-media', 'drafts', 'right')
    pinSpy.mockRestore()
  })

  it('singleTab-пак: pin из меню вкладки — по entry-панели (panels[0])', async () => {
    usePacksStore.setState({
      uiCatalog: [
        {
          name: 'synth-media',
          version: '1.0.0',
          configured: true,
          singleTab: true,
          panels: [
            { id: 'drafts', title: 'Черновики' },
            { id: 'ideas', title: 'Идеи' },
          ],
        },
      ],
    })
    setPanes(
      [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      'pane-1',
      [
        {
          id: 'addon-synth-media',
          type: 'addon-panel',
          title: 'Идеи',
          data: { addonPack: 'synth-media', addonPanelId: 'ideas' },
        },
      ],
    )
    const pinSpy = vi
      .spyOn(useUserSettingsStore.getState(), 'setAddonRailPin')
      .mockResolvedValue()
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="addon-synth-media"]') as HTMLElement

    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const pinRight = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['panelRail.pin.right'],
    ) as HTMLButtonElement
    await act(async () => {
      pinRight.click()
    })
    expect(pinSpy).toHaveBeenCalledWith('synth-media', 'drafts', 'right')
    pinSpy.mockRestore()
  })

  it('«Закрыть вкладки справа» закрывает только вкладки правее выбранной в этой секции', async () => {
    setPanes(
      [
        { id: 'pane-1', tabIds: ['a', 'b', 'c'], activeTabId: 'a' },
        { id: 'pane-2', tabIds: ['d'], activeTabId: 'd' },
      ],
      'pane-1',
      [tab('a', 'A'), tab('b', 'B'), tab('c', 'C'), tab('d', 'D')],
    )
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="a"]') as HTMLElement
    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const closeRight = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['center.closeTabsRight'],
    ) as HTMLButtonElement
    expect(closeRight.disabled).toBe(false)
    await act(async () => {
      closeRight.click()
    })

    const s = useUIStore.getState()
    // Вкладка слева от выбранной и вкладки другой секции не тронуты.
    expect(s.centerPanes[0].tabIds).toEqual(['a'])
    expect(s.centerPanes[1].tabIds).toEqual(['d'])
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'd'])
  })

  it('«Закрыть все вкладки» закрывает все вкладки текущей секции', async () => {
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="a"]') as HTMLElement
    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const closeAll = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['center.closeAllTabs'],
    ) as HTMLButtonElement
    await act(async () => {
      closeAll.click()
    })

    const s = useUIStore.getState()
    // Опустевшая секция схлопывается — остаётся только вторая со своей вкладкой.
    expect(s.centerPanes).toHaveLength(1)
    expect(s.centerPanes[0].tabIds).toEqual(['c'])
    expect(s.centerTabs.map((t) => t.id)).toEqual(['c'])
  })

  it('на последней вкладке «Закрыть вкладки справа» disabled', async () => {
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="b"]') as HTMLElement
    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const closeRight = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['center.closeTabsRight'],
    ) as HTMLButtonElement
    expect(closeRight.disabled).toBe(true)
  })

  it('грязная вкладка в наборе: один confirm, при отмене ничего не закрывается', async () => {
    setPanes(
      [
        { id: 'pane-1', tabIds: ['a', 'b', 'c'], activeTabId: 'a' },
        { id: 'pane-2', tabIds: ['d'], activeTabId: 'd' },
      ],
      'pane-1',
      [
        tab('a', 'A'),
        { ...tab('b', 'B'), editingState: 'dirty' },
        tab('c', 'C'),
        tab('d', 'D'),
      ],
    )
    confirmMock.mockResolvedValue(false)
    const container = await renderTabs('pane-1')
    const tabEl = container.querySelector('[data-tab-id="a"]') as HTMLElement
    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 20 }))
    })
    const menu = queryMenu()
    const closeRight = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['center.closeTabsRight'],
    ) as HTMLButtonElement
    await act(async () => {
      closeRight.click()
    })
    await act(async () => {})

    expect(confirmMock).toHaveBeenCalledTimes(1)
    expect(confirmMock).toHaveBeenCalledWith({
      title: enDict['center.closeTabsRight'],
      message: enDict['file.unsavedChanges'],
      variant: 'warning',
    })
    const s = useUIStore.getState()
    expect(s.centerPanes[0].tabIds).toEqual(['a', 'b', 'c'])
    expect(s.centerTabs.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('клик по вкладке другой колонки активирует её колонку', async () => {
    const container = await renderTabs('pane-2')
    const tabEl = container.querySelector('[data-tab-id="c"]') as HTMLElement
    await act(async () => {
      tabEl.click()
    })
    const s = useUIStore.getState()
    expect(s.activePaneId).toBe('pane-2')
    expect(s.activeCenterTabId).toBe('c')
  })
})

describe('CenterTabs — две кнопки разделения в одной секции', () => {
  const twoTabsInOnePane = (): void => {
    setPanes(
      [{ id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'b' }],
      'pane-1',
      [tab('a', 'A'), tab('b', 'B')],
    )
  }

  it('в одной секции с двумя вкладками обе кнопки активны, aria-label и иконки соответствуют', async () => {
    twoTabsInOnePane()
    const container = await renderTabs('pane-1')

    const splitVertical = container.querySelector('[data-action="split-pane"]') as HTMLButtonElement | null
    const splitHorizontal = container.querySelector(
      '[data-action="split-pane-column"]',
    ) as HTMLButtonElement | null

    expect(splitVertical).not.toBeNull()
    expect(splitHorizontal).not.toBeNull()
    expect(splitVertical!.disabled).toBe(false)
    expect(splitHorizontal!.disabled).toBe(false)
    expect(splitVertical!.getAttribute('aria-label')).toBe(enDict['center.splitPane'])
    expect(splitHorizontal!.getAttribute('aria-label')).toBe(enDict['center.splitPaneHorizontal'])

    // Иконки внутри кнопок: layout-column-fill (вертикальное разделение) и layout-row-fill (горизонтальное).
    expect(splitVertical!.innerHTML).toBe(await iconMarkup('layout-column-fill'))
    expect(splitHorizontal!.innerHTML).toBe(await iconMarkup('layout-row-fill'))
  })

  it('при одной вкладке обе кнопки разделения disabled', async () => {
    setPanes(
      [{ id: 'pane-1', tabIds: ['a'], activeTabId: 'a' }],
      'pane-1',
      [tab('a', 'A')],
    )
    const container = await renderTabs('pane-1')
    const splitVertical = container.querySelector('[data-action="split-pane"]') as HTMLButtonElement
    const splitHorizontal = container.querySelector(
      '[data-action="split-pane-column"]',
    ) as HTMLButtonElement

    expect(splitVertical).not.toBeNull()
    expect(splitHorizontal).not.toBeNull()
    expect(splitVertical.disabled).toBe(true)
    expect(splitHorizontal.disabled).toBe(true)
  })

  it('клик по split-pane-column создаёт вторую секцию с осью column', async () => {
    twoTabsInOnePane()
    useUIStore.setState({ centerPaneAxis: 'row' })
    const container = await renderTabs('pane-1')
    const btn = container.querySelector('[data-action="split-pane-column"]') as HTMLButtonElement

    await act(async () => {
      btn.click()
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerPanes[1].tabIds).toEqual(['b'])
    expect(s.activePaneId).toBe('pane-2')
    expect(s.centerPaneAxis).toBe('column')
  })

  it('клик по split-pane создаёт вторую секцию с осью row', async () => {
    twoTabsInOnePane()
    // Исходно другая ось — проверяем, что splitPane() без аргумента выставляет именно 'row'.
    useUIStore.setState({ centerPaneAxis: 'column' })
    const container = await renderTabs('pane-1')
    const btn = container.querySelector('[data-action="split-pane"]') as HTMLButtonElement

    await act(async () => {
      btn.click()
    })

    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerPanes[1].tabIds).toEqual(['b'])
    expect(s.activePaneId).toBe('pane-2')
    expect(s.centerPaneAxis).toBe('row')
  })
})

describe('CenterTabs — переключатель ориентации секций (toggle-pane-axis)', () => {
  it('кнопки toggle-pane-axis и close-pane есть только у второй секции', async () => {
    const left = await renderTabs('pane-1')
    expect(left.querySelector('[data-action="toggle-pane-axis"]')).toBeNull()
    expect(left.querySelector('[data-action="close-pane"]')).toBeNull()
    expect(left.querySelector('[data-action="split-pane"]')).toBeNull()
    expect(left.querySelector('[data-action="split-pane-column"]')).toBeNull()

    const right = await renderTabs('pane-2')
    expect(right.querySelector('[data-action="toggle-pane-axis"]')).not.toBeNull()
    expect(right.querySelector('[data-action="close-pane"]')).not.toBeNull()
  })

  it('aria-label и иконка переключателя соответствуют оси: row → paneAxisToColumn, column → paneAxisToRow', async () => {
    useUIStore.setState({ centerPaneAxis: 'row' })
    const right = await renderTabs('pane-2')
    const btnRow = right.querySelector('[data-action="toggle-pane-axis"]') as HTMLButtonElement
    expect(btnRow).not.toBeNull()
    expect(btnRow.getAttribute('aria-label')).toBe(enDict['center.paneAxisToColumn'])
    expect(btnRow.innerHTML).toBe(await iconMarkup('layout-row-fill'))

    await act(async () => {
      useUIStore.setState({ centerPaneAxis: 'column' })
    })
    const btnColumn = right.querySelector('[data-action="toggle-pane-axis"]') as HTMLButtonElement
    expect(btnColumn).not.toBeNull()
    expect(btnColumn.getAttribute('aria-label')).toBe(enDict['center.paneAxisToRow'])
    expect(btnColumn.innerHTML).toBe(await iconMarkup('layout-column-fill'))
  })

  it('клик переключает centerPaneAxis row → column → row (оба направления)', async () => {
    useUIStore.setState({ centerPaneAxis: 'row' })
    const right = await renderTabs('pane-2')

    const first = right.querySelector('[data-action="toggle-pane-axis"]') as HTMLButtonElement
    expect(first.getAttribute('aria-label')).toBe(enDict['center.paneAxisToColumn'])
    await act(async () => {
      first.click()
    })
    expect(useUIStore.getState().centerPaneAxis).toBe('column')
    const afterFirst = right.querySelector('[data-action="toggle-pane-axis"]') as HTMLButtonElement
    expect(afterFirst.getAttribute('aria-label')).toBe(enDict['center.paneAxisToRow'])

    await act(async () => {
      afterFirst.click()
    })
    expect(useUIStore.getState().centerPaneAxis).toBe('row')
    const afterSecond = right.querySelector('[data-action="toggle-pane-axis"]') as HTMLButtonElement
    expect(afterSecond.getAttribute('aria-label')).toBe(enDict['center.paneAxisToColumn'])
  })
})

describe('CenterTabs — телефон: гейт горизонтального разделения по высоте области', () => {
  type RoCb = (entries: Array<{ contentRect: { width: number; height: number } }>) => void

  /** Высота центральной области (`[data-center-workspace]`), которую вернёт мок. */
  let hostHeight = 0

  class StubResizeObserver {
    private cb: RoCb
    constructor(cb: RoCb) {
      this.cb = cb
    }
    observe(el: Element): void {
      const isHost = el.hasAttribute('data-center-workspace')
      this.cb([
        {
          contentRect: isHost
            ? { width: 1000, height: hostHeight }
            : { width: 360, height: 36 },
        },
      ])
    }
    unobserve(): void {}
    disconnect(): void {}
  }

  function installPhone(): void {
    const matchMedia = (query: string) => ({
      media: query,
      matches: query.includes('max-width: 768px'),
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMedia })
  }

  /** Рендер `CenterTabs` внутри хоста центральной области (высота — из `hostHeight`). */
  async function renderTabsInWorkspace(paneId?: string): Promise<HTMLElement> {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    const container = document.createElement('div')
    container.setAttribute('data-center-workspace', '')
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

  beforeEach(() => {
    hostHeight = 0
    installPhone()
    vi.stubGlobal('ResizeObserver', StubResizeObserver)
    setPanes(
      [{ id: 'pane-1', tabIds: ['a', 'b'], activeTabId: 'a' }],
      'pane-1',
      [tab('a', 'A'), tab('b', 'B')],
    )
  })

  it('высота области ≥ 368: split-pane-column активна, split-pane нет', async () => {
    hostHeight = 400
    const container = await renderTabsInWorkspace('pane-1')

    expect(container.querySelector('[data-action="split-pane"]')).toBeNull()
    const btn = container.querySelector('[data-action="split-pane-column"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.disabled).toBe(false)
    expect(btn.getAttribute('aria-label')).toBe(enDict['center.splitPaneHorizontal'])

    await act(async () => {
      btn.click()
    })
    const s = useUIStore.getState()
    expect(s.centerPanes).toHaveLength(2)
    expect(s.centerPaneAxis).toBe('column')
  })

  it('высота области < 368: split-pane-column disabled', async () => {
    hostHeight = 300
    const container = await renderTabsInWorkspace('pane-1')

    expect(container.querySelector('[data-action="split-pane"]')).toBeNull()
    const btn = container.querySelector('[data-action="split-pane-column"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.disabled).toBe(true)
  })
})
