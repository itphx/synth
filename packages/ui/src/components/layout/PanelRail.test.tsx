import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) пишет в localStorage — в Node/vitest его нет.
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

const mocks = vi.hoisted(() => ({
  getAddonUiCatalog: vi.fn(),
  getUserSettings: vi.fn(),
  putUserSettings: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getAddonUiCatalog: mocks.getAddonUiCatalog,
    getUserSettings: mocks.getUserSettings,
    putUserSettings: mocks.putUserSettings,
  },
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { PanelRail, PanelRailAddonButtons } from './PanelRail'
import { LEFT_TABS, RIGHT_TABS } from './panelTabsConfig'
import { usePacksStore } from '@/stores/packsStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useWorkModalStore } from '@/stores/workModalStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Каталог UI-панелей: дефолт-панель, панель-направо и откреплённая. */
const CATALOG = [
  {
    name: 'synth-media',
    version: '1.0.0',
    configured: true,
    singleTab: false,
    panels: [
      { id: 'drafts', title: 'Черновики', icon: 'newspaper' },
      { id: 'ideas', title: 'Идеи' },
      { id: 'hidden', title: 'Скрыто' },
    ],
  },
]

const PINS = [
  { pack: 'synth-media', panel: 'ideas', side: 'right' as const },
  { pack: 'synth-media', panel: 'hidden', side: 'none' as const },
]

async function renderRail(side: 'left' | 'right'): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <PanelRail side={side} />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

// Контекстное меню (`CursorMenu`) рендерится порталом в `document.body`, поэтому
// ищем и в контейнере, и в документе.
const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  (container.querySelector(`[data-testid="${testId}"]`) ??
    document.querySelector(`[data-testid="${testId}"]`)) as HTMLElement | null

const railTab = (container: HTMLElement, id: string): HTMLButtonElement =>
  container.querySelector(`[data-panel-rail-tab="${id}"]`) as HTMLButtonElement

async function click(element: HTMLElement | null): Promise<void> {
  expect(element).toBeTruthy()
  await act(async () => {
    element!.click()
  })
}

function touchPointer(type: string, init: { clientX?: number; clientY?: number } = {}): Event {
  const base = {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: 0,
  }
  if (typeof PointerEvent !== 'undefined') {
    return new PointerEvent(type, { ...base, pointerId: 1, pointerType: 'touch' })
  }
  const event = new MouseEvent(type, base)
  Object.defineProperty(event, 'pointerId', { value: 1 })
  Object.defineProperty(event, 'pointerType', { value: 'touch' })
  return event
}

/** Мобильный горизонтальный ряд кнопок аддонов (без рейки). */
async function renderAddonRow(side: 'left' | 'right' = 'left'): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <PanelRailAddonButtons side={side} layout="row" />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.putUserSettings.mockResolvedValue({ settings: { addon_rail_pins: [] } })
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: CATALOG,
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useUserSettingsStore.setState({
    pinnedSessions: [],
    favoriteProjects: [],
    treeSortMode: 'updated',
    addonRailPins: PINS,
    loading: false,
    error: null,
  })
  const ui = useUIStore.getState()
  useUIStore.setState({
    leftPanel: { ...ui.leftPanel, isOpen: false },
    rightPanel: { ...ui.rightPanel, isOpen: false },
    leftPanelTab: 'projects',
    rightPanelTab: 'context',
    selectedProjectId: null,
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
  })
  useWorkModalStore.setState({ request: null })
  useSessionsStore.setState({ sessions: [] } as never)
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
})

describe('PanelRail — системные вкладки (ADR-166 §3)', () => {
  it('левая рейка: состав LEFT_TABS и всегда видна в DOM', async () => {
    const container = await renderRail('left')
    expect(byTestId(container, 'panel-rail-left')).toBeTruthy()
    const ids = [...container.querySelectorAll('[data-panel-rail-tab]')].map((b) =>
      b.getAttribute('data-panel-rail-tab'),
    )
    expect(ids).toEqual(LEFT_TABS.map((tab) => tab.id))
    // Свёрнутая панель — рейка всё равно на месте.
    expect(useUIStore.getState().leftPanel.isOpen).toBe(false)
  })

  it('правая рейка: состав RIGHT_TABS (9 вкладок)', async () => {
    const container = await renderRail('right')
    const ids = [...container.querySelectorAll('[data-panel-rail-tab]')].map((b) =>
      b.getAttribute('data-panel-rail-tab'),
    )
    expect(ids).toEqual(RIGHT_TABS.map((tab) => tab.id))
    expect(ids).toHaveLength(9)
  })

  it('клик по системной вкладке: свёрнутая панель открывается на этой вкладке', async () => {
    const container = await renderRail('left')
    await click(railTab(container, 'files'))

    const s = useUIStore.getState()
    expect(s.leftPanel.isOpen).toBe(true)
    expect(s.leftPanelTab).toBe('files')
  })

  it('открытая на другой вкладке — переключает; на активной — сворачивает панель', async () => {
    useUIStore.setState({
      leftPanel: { ...useUIStore.getState().leftPanel, isOpen: true },
      leftPanelTab: 'projects',
    })
    const container = await renderRail('left')

    await click(railTab(container, 'git'))
    expect(useUIStore.getState().leftPanelTab).toBe('git')
    expect(useUIStore.getState().leftPanel.isOpen).toBe(true)

    await click(railTab(container, 'git'))
    expect(useUIStore.getState().leftPanel.isOpen).toBe(false)
  })

  it('правая панель: клик открывает на вкладке, повторный — сворачивает', async () => {
    const container = await renderRail('right')
    await click(railTab(container, 'params'))
    expect(useUIStore.getState().rightPanel.isOpen).toBe(true)
    expect(useUIStore.getState().rightPanelTab).toBe('params')

    await click(railTab(container, 'params'))
    expect(useUIStore.getState().rightPanel.isOpen).toBe(false)
  })

  it('режим выделенного проекта: сессионные вкладки правой рейки disabled с подсказкой', async () => {
    useUIStore.setState({ selectedProjectId: 'p1' })
    const container = await renderRail('right')

    const params = railTab(container, 'params')
    expect(params.disabled).toBe(true)
    expect(params.getAttribute('title')).toBe(enDict['rightPanel.tab.requiresSession'])

    const project = railTab(container, 'project')
    expect(project.disabled).toBe(false)
  })
})

describe('PanelRail — панели аддонов и закрепления (ADR-166 §3)', () => {
  it('левая рейка: панель без записи в пинах (дефолт left); right/none не показываются', async () => {
    const container = await renderRail('left')

    expect(byTestId(container, 'panel-rail-addon-synth-media-drafts')).toBeTruthy()
    expect(byTestId(container, 'panel-rail-addon-synth-media-ideas')).toBeNull()
    expect(byTestId(container, 'panel-rail-addon-synth-media-hidden')).toBeNull()
  })

  it('правая рейка: только явно закреплённая за правую сторону панель', async () => {
    const container = await renderRail('right')

    expect(byTestId(container, 'panel-rail-addon-synth-media-ideas')).toBeTruthy()
    expect(byTestId(container, 'panel-rail-addon-synth-media-drafts')).toBeNull()
    expect(byTestId(container, 'panel-rail-addon-synth-media-hidden')).toBeNull()
  })

  it('иконка панели — из каталога, без валидного имени — fallback rocket', async () => {
    useUserSettingsStore.setState({ addonRailPins: [] })
    const container = await renderRail('left')
    const drafts = byTestId(container, 'panel-rail-addon-synth-media-drafts')!
    const ideas = byTestId(container, 'panel-rail-addon-synth-media-ideas')!
    // У drafts в каталоге icon: 'newspaper', у ideas имя не задано — rocket.
    expect(drafts.querySelector('svg')).toBeTruthy()
    expect(ideas.querySelector('svg')).toBeTruthy()
    expect(drafts.getAttribute('title')).toBe('Черновики')
  })

  it('клик по кнопке аддона открывает center-вкладку addon-panel с projectId выделенного проекта', async () => {
    useUIStore.setState({ selectedProjectId: 'p9' })
    const container = await renderRail('left')

    await click(byTestId(container, 'panel-rail-addon-synth-media-drafts'))

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'addon-synth-media-drafts')
    expect(tab).toBeTruthy()
    expect(tab?.type).toBe('addon-panel')
    expect(tab?.title).toBe('Черновики')
    expect(tab?.data).toEqual({
      addonPack: 'synth-media',
      addonPanelId: 'drafts',
      projectId: 'p9',
    })
  })

  it('ПКМ по кнопке аддона: «Открыть в соседней колонке» вызывает openInOtherPane', async () => {
    const openOtherSpy = vi.spyOn(useUIStore.getState(), 'openInOtherPane')
    const container = await renderRail('left')
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')!

    await act(async () => {
      button.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 30 }),
      )
    })
    const menu = byTestId(container, 'panel-rail-addon-menu') as HTMLElement
    expect(menu).toBeTruthy()

    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(labels).toEqual([
      enDict['panelRail.openInOtherPane'],
      enDict['center.openBelow'],
      enDict['panelRail.moveLeft'],
      enDict['panelRail.moveRight'],
      enDict['panelRail.unpin'],
    ])

    const item = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['panelRail.openInOtherPane'],
    ) as HTMLButtonElement
    await act(async () => {
      item.click()
    })

    expect(openOtherSpy).toHaveBeenCalledTimes(1)
    const arg = openOtherSpy.mock.calls[0]![0]
    expect(arg.id).toBe('addon-synth-media-drafts')
    expect(arg.type).toBe('addon-panel')
    openOtherSpy.mockRestore()
  })

  it('ПКМ по кнопке аддона: «Открыть внизу» вызывает openInOtherPane с axis column', async () => {
    const openOtherSpy = vi.spyOn(useUIStore.getState(), 'openInOtherPane')
    const container = await renderRail('left')
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')!

    await act(async () => {
      button.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 30 }),
      )
    })
    const menu = byTestId(container, 'panel-rail-addon-menu') as HTMLElement
    const item = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['center.openBelow'],
    ) as HTMLButtonElement
    expect(item).toBeTruthy()
    await act(async () => {
      item.click()
    })

    expect(openOtherSpy).toHaveBeenCalledTimes(1)
    expect(openOtherSpy.mock.calls[0]![1]).toEqual({ axis: 'column' })
    const arg = openOtherSpy.mock.calls[0]![0]
    expect(arg.id).toBe('addon-synth-media-drafts')
    openOtherSpy.mockRestore()
  })

  it('ПКМ: «Переместить направо/налево» и «Открепить» пишут пин через userSettingsStore', async () => {
    const pinSpy = vi
      .spyOn(useUserSettingsStore.getState(), 'setAddonRailPin')
      .mockResolvedValue()
    useUserSettingsStore.setState({ addonRailPins: [] })
    const container = await renderRail('left')
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')!

    const openMenu = async () => {
      await act(async () => {
        button.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 30 }),
        )
      })
      return byTestId(container, 'panel-rail-addon-menu') as HTMLElement
    }
    const clickItem = async (label: string) => {
      const menu = await openMenu()
      const item = [...menu.querySelectorAll('[role="menuitem"]')].find(
        (b) => b.textContent === label,
      ) as HTMLButtonElement
      await act(async () => {
        item.click()
      })
    }

    await clickItem(enDict['panelRail.moveRight'])
    await clickItem(enDict['panelRail.moveLeft'])
    await clickItem(enDict['panelRail.unpin'])

    expect(pinSpy.mock.calls).toEqual([
      ['synth-media', 'drafts', 'right'],
      ['synth-media', 'drafts', 'left'],
      ['synth-media', 'drafts', 'none'],
    ])
    pinSpy.mockRestore()
  })
})

describe('PanelRail — provides.ui.singleTab (решение владельца 2026-12-29)', () => {
  const SINGLE_CATALOG = [
    {
      name: 'synth-slides',
      version: '0.1.5',
      configured: true,
      singleTab: true,
      panels: [
        { id: 'catalog', title: 'Каталог', icon: 'file-list' },
        { id: 'present', title: 'Показ', icon: 'play' },
      ],
    },
  ]

  beforeEach(() => {
    usePacksStore.setState({ uiCatalog: SINGLE_CATALOG })
    useUserSettingsStore.setState({ addonRailPins: [] })
  })

  it('одна кнопка на пак — entry-панель (panels[0]); остальные панели кнопок не дают', async () => {
    const container = await renderRail('left')

    const entry = byTestId(container, 'panel-rail-addon-synth-slides-catalog')
    expect(entry).toBeTruthy()
    expect(entry?.getAttribute('title')).toBe('Каталог')
    expect(entry?.getAttribute('data-addon-rail-panel')).toBe('catalog')
    expect(byTestId(container, 'panel-rail-addon-synth-slides-present')).toBeNull()
  })

  it('клик открывает вкладку addon-<pack>; повторный клик — только фокус, раздел не сбрасывается', async () => {
    useUIStore.setState({ selectedProjectId: 'p9' })
    const container = await renderRail('left')

    await click(byTestId(container, 'panel-rail-addon-synth-slides-catalog'))
    const opened = useUIStore.getState().centerTabs.find((t) => t.id === 'addon-synth-slides')
    expect(opened).toBeTruthy()
    expect(opened?.type).toBe('addon-panel')
    expect(opened?.title).toBe('Каталог')
    expect(opened?.data).toEqual({
      addonPack: 'synth-slides',
      addonPanelId: 'catalog',
      projectId: 'p9',
    })
    expect(useUIStore.getState().activeCenterTabId).toBe('addon-synth-slides')

    // Глубинный переход на другую панель внутри той же вкладки + фокус на чат.
    await act(async () => {
      useUIStore.getState().openTab({
        id: 'addon-synth-slides',
        type: 'addon-panel',
        title: 'Показ',
        data: { addonPack: 'synth-slides', addonPanelId: 'present', projectId: 'p9' },
      })
      useUIStore.getState().openTab({
        id: 'chat-1',
        type: 'chat',
        title: 'Чат',
        data: { sessionId: 's1' },
      })
    })

    await click(byTestId(container, 'panel-rail-addon-synth-slides-catalog'))
    const s = useUIStore.getState()
    expect(s.activeCenterTabId).toBe('addon-synth-slides')
    const tab = s.centerTabs.find((t) => t.id === 'addon-synth-slides')!
    expect(tab.title).toBe('Показ')
    expect(tab.data.addonPanelId).toBe('present')
  })

  it('активность кнопки — по addon-<pack>; ПКМ-меню без «Открыть в соседней секции/внизу», pin — по entry-панели', async () => {
    useUIStore.setState({
      centerTabs: [
        {
          id: 'addon-synth-slides',
          type: 'addon-panel',
          title: 'Показ',
          data: { addonPack: 'synth-slides', addonPanelId: 'present' },
        },
      ],
      centerPanes: [{ id: 'pane-1', tabIds: ['addon-synth-slides'], activeTabId: 'addon-synth-slides' }],
      activePaneId: 'pane-1',
      activeCenterTabId: 'addon-synth-slides',
    })
    const pinSpy = vi
      .spyOn(useUserSettingsStore.getState(), 'setAddonRailPin')
      .mockResolvedValue()
    const openOtherSpy = vi.spyOn(useUIStore.getState(), 'openInOtherPane')
    const container = await renderRail('left')
    const button = byTestId(container, 'panel-rail-addon-synth-slides-catalog')!
    expect(button.getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      button.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 30 }),
      )
    })
    const menu = byTestId(container, 'panel-rail-addon-menu') as HTMLElement
    const labels = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
    expect(labels).toEqual([
      enDict['panelRail.moveLeft'],
      enDict['panelRail.moveRight'],
      enDict['panelRail.unpin'],
    ])
    expect(openOtherSpy).not.toHaveBeenCalled()

    const moveRight = [...menu.querySelectorAll('[role="menuitem"]')].find(
      (b) => b.textContent === enDict['panelRail.moveRight'],
    ) as HTMLButtonElement
    await act(async () => {
      moveRight.click()
    })
    expect(pinSpy).toHaveBeenCalledWith('synth-slides', 'catalog', 'right')
    pinSpy.mockRestore()
    openOtherSpy.mockRestore()
  })
})

describe('PanelRail — быстрая кнопка «Канбан» (ADR-166 §3)', () => {
  const kanbanButton = (container: HTMLElement): HTMLButtonElement =>
    byTestId(container, 'panel-rail-kanban') as HTMLButtonElement

  it('правая рейка содержит «Канбан»; без сессии она disabled с подсказкой, кнопки «Терминал» нет', async () => {
    const container = await renderRail('right')
    const kanban = kanbanButton(container)

    expect(kanban).toBeTruthy()
    expect(byTestId(container, 'panel-rail-terminal')).toBeNull()
    expect(kanban.disabled).toBe(true)
    expect(kanban.getAttribute('title')).toBe(enDict['panelRail.needsSession'])
    expect(kanban.querySelector('svg')).toBeTruthy()
  })

  it('сессия без проекта — кнопка disabled с подсказкой «нужен проект»', async () => {
    useUIStore.setState({
      centerTabs: [{ id: 'chat-s1', type: 'chat', title: 'S', data: { sessionId: 's1' } }],
      activeCenterTabId: 'chat-s1',
    })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: null }],
    } as never)
    const container = await renderRail('right')

    expect(kanbanButton(container).disabled).toBe(true)
    expect(kanbanButton(container).getAttribute('title')).toBe(enDict['panelRail.needsProject'])
  })

  it('сессия с проектом: «Канбан» просит WorkModal на board', async () => {
    useUIStore.setState({
      centerTabs: [{ id: 'chat-s1', type: 'chat', title: 'S', data: { sessionId: 's1' } }],
      activeCenterTabId: 'chat-s1',
    })
    useSessionsStore.setState({
      sessions: [{ id: 's1', name: 'S', project_id: 'p1' }],
    } as never)
    const container = await renderRail('right')

    expect(kanbanButton(container).disabled).toBe(false)
    expect(kanbanButton(container).getAttribute('title')).toBe(enDict['panelRail.kanban'])

    await click(kanbanButton(container))
    expect(useWorkModalStore.getState().request?.tab).toBe('board')
    expect(useWorkModalStore.getState().request?.nonce).toBe(1)

    // Повторное нажатие — новый запрос (nonce растёт: окно сбросит вкладку на board).
    await click(kanbanButton(container))
    expect(useWorkModalStore.getState().request?.nonce).toBe(2)
  })
})

describe('PanelRail — меню кнопки аддона: долгий тап и клавиатура', () => {
  it('долгий тап по кнопке аддона на рейке открывает panel-rail-addon-menu', async () => {
    const container = await renderRail('left')
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')!

    vi.useFakeTimers()
    try {
      await act(async () => {
        button.dispatchEvent(touchPointer('pointerdown', { clientX: 25, clientY: 35 }))
      })
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      const menu = byTestId(container, 'panel-rail-addon-menu') as HTMLElement | null
      expect(menu).not.toBeNull()
      expect(menu!.style.left).toBe('25px')
      expect(menu!.style.top).toBe('35px')
      expect(menu!.getAttribute('aria-label')).toBe(enDict['common.moreActions'])
      const labels = [...menu!.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
      expect(labels).toContain(enDict['panelRail.moveLeft'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('Shift+F10 на кнопке аддона открывает меню у кнопки', async () => {
    const container = await renderRail('left')
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')!
    button.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 15,
        right: 46,
        bottom: 51,
        width: 36,
        height: 36,
        x: 10,
        y: 15,
        toJSON: () => ({}),
      }) as DOMRect

    const event = new KeyboardEvent('keydown', {
      key: 'ContextMenu',
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      button.dispatchEvent(event)
    })

    expect(event.defaultPrevented).toBe(true)
    const menu = byTestId(container, 'panel-rail-addon-menu') as HTMLElement | null
    expect(menu).not.toBeNull()
    expect(menu!.style.left).toBe('18px')
    expect(menu!.style.top).toBe('55px')
  })

  it('мобильный ряд (layout="row"): долгий тап по кнопке аддона тоже открывает меню', async () => {
    const container = await renderAddonRow('left')
    const button = byTestId(container, 'panel-rail-addon-synth-media-drafts')!

    vi.useFakeTimers()
    try {
      await act(async () => {
        button.dispatchEvent(touchPointer('pointerdown', { clientX: 40, clientY: 30 }))
      })
      await act(async () => {
        vi.advanceTimersByTime(500)
      })
      const menu = byTestId(container, 'panel-rail-addon-menu') as HTMLElement | null
      expect(menu).not.toBeNull()
      const labels = [...menu!.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)
      expect(labels).toContain(enDict['panelRail.moveLeft'])
    } finally {
      vi.useRealTimers()
    }
  })
})
