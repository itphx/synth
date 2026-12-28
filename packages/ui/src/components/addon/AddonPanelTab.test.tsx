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

const mocks = vi.hoisted(() => ({
  getPacks: vi.fn(),
  notify: vi.fn(),
  notifyMessage: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: { getPacks: mocks.getPacks } }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
  notifyMessage: mocks.notifyMessage,
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { usePacksStore } from '@/stores/packsStore'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { AddonPanelTab } from './AddonPanelTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PACK = {
  name: 'synth-media',
  version: '1.0.0',
  kind: 'addon',
  status: 'active' as const,
  requiresApproval: false,
  provides: { agents: [], skills: [], mcp: [], pipelines: [] },
  ui: {
    basePath: '/',
    panels: [
      { id: 'drafts', title: 'Черновики', icon: 'newspaper', path: '/#/drafts', scope: 'project' as const },
      { id: 'presenter', title: 'Показ', path: '/present', scope: 'session' as const },
    ],
  },
  uiBaseUrl: 'https://media.local:8080',
  installedAt: '2026-10-19T10:00:00.000Z',
  updatedAt: '2026-10-19T10:00:00.000Z',
}

const tabOf = (data: CenterTab['data']): CenterTab => ({
  id: 'addon-synth-media-drafts',
  type: 'addon-panel',
  title: 'Черновики',
  data,
})

function okResponse(): Response {
  return { ok: true, status: 200 } as unknown as Response
}

async function flush(): Promise<void> {
  await act(async () => {})
  await act(async () => {})
}

async function renderTab(tab: CenterTab): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <AddonPanelTab tab={tab} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', mocks.fetch)
  mocks.fetch.mockResolvedValue(okResponse())
  mocks.getPacks.mockResolvedValue([PACK])
  document.documentElement.className = ''
  usePacksStore.setState({ packs: [PACK], status: 'ready', error: null, revision: 0 })
  useUIStore.setState({
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
    selectedProjectId: null,
  })
  useSessionsStore.setState({ sessions: [] } as never)
  useProjectsStore.setState({ projects: [] } as never)
})

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()
  }
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('AddonPanelTab — состояния и iframe (PROP-165 §3)', () => {
  it('успешная проверка → iframe с ожидаемым src (query + scope project + хеш в конце)', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1', sessionId: 's1' }),
    )

    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement | null
    expect(iframe).toBeTruthy()
    expect(iframe?.tagName).toBe('IFRAME')
    const src = iframe!.getAttribute('src') ?? ''
    expect(src.startsWith('/api/v2/addons/synth-media/ui/?')).toBe(true)
    expect(src.endsWith('#/drafts')).toBe(true)
    const params = new URLSearchParams(src.split('#')[0]!.split('?')[1])
    expect(params.get('embed')).toBe('1')
    expect(params.get('theme')).toBe('light')
    expect(params.get('device')).toBe('desktop')
    // scope=project: projectId есть, sessionId нет.
    expect(params.get('projectId')).toBe('p1')
    expect(params.get('sessionId')).toBeNull()

    // Проверка доступности — обычный GET same-origin.
    expect(mocks.fetch).toHaveBeenCalledWith(
      src,
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
    )
  })

  it('scope session передаёт и sessionId; тёмная тема уходит в query', async () => {
    document.documentElement.classList.add('dark')
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'presenter', projectId: 'p1', sessionId: 's1' }),
    )

    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement | null
    expect(iframe).toBeTruthy()
    const src = iframe!.getAttribute('src') ?? ''
    const params = new URLSearchParams(src.split('?')[1])
    expect(params.get('theme')).toBe('dark')
    expect(params.get('projectId')).toBe('p1')
    expect(params.get('sessionId')).toBe('s1')
    expect(src.startsWith('/api/v2/addons/synth-media/ui/present?')).toBe(true)
  })

  it('не задан адрес UI → карточка «не задан адрес UI аддона», fetch не вызывается', async () => {
    usePacksStore.setState({ packs: [{ ...PACK, uiBaseUrl: undefined }] })
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts' }),
    )

    expect(byTestId(container, 'addon-panel-not-configured')).toBeTruthy()
    expect(byTestId(container, 'addon-panel-iframe')).toBeNull()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('пакет не найден → карточка noPack', async () => {
    usePacksStore.setState({ packs: [] })
    const container = await renderTab(tabOf({ addonPack: 'nope', addonPanelId: 'drafts' }))

    expect(byTestId(container, 'addon-panel-no-pack')).toBeTruthy()
    expect(byTestId(container, 'addon-panel-iframe')).toBeNull()
  })

  it('ошибка проверки → карточка недоступности; «Повторить» перепроверяет и показывает iframe', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 502 } as unknown as Response)
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )

    const card = byTestId(container, 'addon-panel-unavailable')
    expect(card).toBeTruthy()
    expect(byTestId(container, 'addon-panel-iframe')).toBeNull()
    expect(card?.textContent).toContain('Addon is unavailable')
    expect(card?.textContent).toContain('Open in a new tab')

    const retry = Array.from(card!.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Retry',
    ) as HTMLButtonElement | undefined
    expect(retry).toBeTruthy()

    mocks.fetch.mockResolvedValueOnce(okResponse())
    await act(async () => {
      retry!.click()
    })
    await flush()

    expect(byTestId(container, 'addon-panel-iframe')).toBeTruthy()
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })

  it('synth:hello → postMessage synth:context в iframe (контекст по scope панели)', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1', sessionId: 's1' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement
    expect(iframe.contentWindow).toBeTruthy()
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'synth:hello', protocol: 1 },
          origin: window.location.origin,
          source: iframe.contentWindow,
        }),
      )
    })

    expect(postMessage).toHaveBeenCalledWith(
      {
        type: 'synth:context',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
        projectId: 'p1',
      },
      window.location.origin,
    )
  })

  it('synth:toast → notify с уровнем в поле type', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'synth:toast', text: 'Сохранено', level: 'warning' },
          origin: window.location.origin,
          source: iframe.contentWindow,
        }),
      )
    })

    expect(mocks.notify).toHaveBeenCalledWith({
      text: 'Сохранено',
      type: 'warning',
      category: 'system',
    })
  })

  it('synth:navigate kind=session → открывает chat-вкладку сессии', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'synth:navigate', kind: 'session', id: 'sess-42' },
          origin: window.location.origin,
          source: iframe.contentWindow,
        }),
      )
    })

    const tabs = useUIStore.getState().centerTabs
    const chat = tabs.find((t) => t.id === 'chat-sess-42')
    expect(chat).toBeTruthy()
    expect(chat?.type).toBe('chat')
    expect(chat?.data.sessionId).toBe('sess-42')
  })

  it('synth:navigate kind=file → открывает файловую вкладку в проекте панели', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'synth:navigate', kind: 'file', path: 'src/a.ts' },
          origin: window.location.origin,
          source: iframe.contentWindow,
        }),
      )
    })

    const fileTab = useUIStore.getState().centerTabs.find((t) => t.type === 'file-viewer')
    expect(fileTab).toBeTruthy()
    expect(fileTab?.data.projectId).toBe('p1')
    expect(fileTab?.data.filePath).toBe('src/a.ts')
  })
})
