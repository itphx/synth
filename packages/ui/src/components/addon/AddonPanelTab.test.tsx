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
  getAddonUiCatalog: vi.fn(),
  createAddonUiSession: vi.fn(),
  notify: vi.fn(),
  notifyMessage: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getAddonUiCatalog: mocks.getAddonUiCatalog,
    createAddonUiSession: mocks.createAddonUiSession,
  },
}))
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
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { resetAddonCheckCache } from '@/lib/addonAvailabilityCache'
import { AddonPanelTab } from './AddonPanelTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PACK = {
  name: 'synth-media',
  version: '1.0.0',
  configured: true,
  singleTab: false,
  panels: [
    { id: 'drafts', title: 'Черновики', icon: 'newspaper', path: '/#/drafts', scope: 'project' as const },
    { id: 'presenter', title: 'Показ', path: '/present', scope: 'session' as const },
  ],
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

/** Литерал capability-токена собирается в рантайме (secret-scan: generic-credential-literal). */
const panelToken = (...parts: string[]): string => ['synth', 'uipt', ...parts].join('_')

const PANEL_TOKEN = panelToken('test', 'token', '0123456789')

beforeEach(() => {
  vi.clearAllMocks()
  // Кэш готовности проверок — модульный: между тестами его сбрасываем.
  resetAddonCheckCache()
  vi.stubGlobal('fetch', mocks.fetch)
  mocks.fetch.mockResolvedValue(okResponse())
  mocks.getAddonUiCatalog.mockResolvedValue([PACK])
  mocks.createAddonUiSession.mockResolvedValue({
    token: PANEL_TOKEN,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  })
  document.documentElement.className = ''
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: [PACK],
    uiCatalogStatus: 'ready',
    uiCatalogError: null,
  })
  useUIStore.setState({
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
    selectedProjectId: null,
  })
  useSessionsStore.setState({ sessions: [] } as never)
  useProjectsStore.setState({ projects: [] } as never)
  useInstanceCapabilitiesStore.setState({ capabilities: null })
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
    usePacksStore.setState({ uiCatalog: [{ ...PACK, configured: false }] })
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts' }),
    )

    expect(byTestId(container, 'addon-panel-not-configured')).toBeTruthy()
    expect(byTestId(container, 'addon-panel-iframe')).toBeNull()
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('пакет не найден → карточка noPack', async () => {
    usePacksStore.setState({ uiCatalog: [] })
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
        host: 'synth',
        embedded: true,
        base: '/api/v2/addons/synth-media/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
        projectId: 'p1',
        token: PANEL_TOKEN,
      },
      '*',
    )
  })

  it('synth:context несёт hostVersion, если мета инстанса уже загружена', async () => {
    useInstanceCapabilitiesStore.setState({
      capabilities: {
        messageModel: 2,
        eventSeq: true,
        replay: false,
        version: '0.14.12',
      } as never,
    })
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement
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

    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.hostVersion).toBe('0.14.12')
    expect(payload.base).toBe('/api/v2/addons/synth-media/ui')
  })

  it('«Открыть в новой вкладке» — hosted-URL без embed=1; iframe — с embed=1', async () => {
    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 502 } as unknown as Response)
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    const card = byTestId(container, 'addon-panel-unavailable')
    expect(card).toBeTruthy()
    const openBtn = Array.from(card!.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Open in a new tab',
    ) as HTMLButtonElement | undefined
    expect(openBtn).toBeTruthy()

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    await act(async () => {
      openBtn!.click()
    })
    expect(openSpy).toHaveBeenCalledTimes(1)
    const [openedUrl, target, features] = openSpy.mock.calls[0]!
    expect(target).toBe('_blank')
    expect(features).toBe('noopener,noreferrer')
    const [beforeHash] = String(openedUrl).split('#')
    const params = new URLSearchParams(beforeHash!.split('?')[1])
    expect(String(openedUrl).startsWith('/api/v2/addons/synth-media/ui/?')).toBe(true)
    expect(params.get('embed')).toBeNull()
    expect(params.get('theme')).toBe('light')
    expect(params.get('device')).toBe('desktop')
    expect(params.get('projectId')).toBe('p1')

    // Повторная успешная проверка — iframe по-прежнему с embed=1.
    mocks.fetch.mockResolvedValueOnce(okResponse())
    const retry = Array.from(card!.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Retry',
    ) as HTMLButtonElement | undefined
    await act(async () => {
      retry!.click()
    })
    await flush()
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement | null
    expect(iframe).toBeTruthy()
    const iframeSrc = iframe!.getAttribute('src') ?? ''
    expect(new URLSearchParams(iframeSrc.split('#')[0]!.split('?')[1]).get('embed')).toBe('1')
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

  it('sandbox без allow-same-origin; allow — только clipboard-write/fullscreen (без clipboard-read)', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement
    expect(iframe).toBeTruthy()
    expect(iframe.getAttribute('sandbox')).toBe(
      'allow-scripts allow-forms allow-popups allow-modals allow-downloads',
    )
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    const allow = iframe.getAttribute('allow') ?? ''
    expect(allow).toContain('clipboard-write')
    expect(allow).toContain('fullscreen')
    expect(allow).not.toContain('clipboard-read')
  })

  it('панельный токен запрашивается перед показом iframe и уходит в synth:context.token', async () => {
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    expect(mocks.createAddonUiSession).toHaveBeenCalledWith('synth-media')
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'synth:hello', protocol: 1 },
          // sandboxed iframe — opaque origin `'null'`.
          origin: 'null',
          source: iframe.contentWindow,
        }),
      )
    })

    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.token).toBe(PANEL_TOKEN)
    expect(postMessage.mock.calls[0]![1]).toBe('*')
  })

  it('ошибка выдачи панельного токена → карточка ошибки; «Повторить» показывает iframe', async () => {
    mocks.createAddonUiSession.mockRejectedValueOnce(new Error('HTTP 404: ADDON_UI_NOT_FOUND'))
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )

    const card = byTestId(container, 'addon-panel-unavailable')
    expect(card).toBeTruthy()
    expect(byTestId(container, 'addon-panel-iframe')).toBeNull()

    mocks.createAddonUiSession.mockResolvedValueOnce({
      token: PANEL_TOKEN,
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    })
    const retry = Array.from(card!.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Retry',
    ) as HTMLButtonElement | undefined
    expect(retry).toBeTruthy()
    await act(async () => {
      retry!.click()
    })
    await flush()

    expect(byTestId(container, 'addon-panel-iframe')).toBeTruthy()
  })

  it('известный ready (кэш проверки): повторное монтирование рисует iframe сразу, без «Проверка доступности…»', async () => {
    const first = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    expect(byTestId(first, 'addon-panel-iframe')).toBeTruthy()

    // Размонтируем (как при переключении секции/вкладки).
    const entry = roots.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()

    // Перепроверка доступности идёт фоном, но в `checking` UI не возвращается:
    // даже зависшая проверка не прячет iframe.
    mocks.fetch.mockImplementation(() => new Promise<Response>(() => {}))
    const second = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    expect(byTestId(second, 'addon-panel-iframe')).toBeTruthy()
    expect(byTestId(second, 'addon-panel-checking')).toBeNull()
    // Фоновая проверка всё равно запускалась.
    expect(mocks.fetch).toHaveBeenCalled()
  })

  it('кэш проверки не живёт после перечитанного каталога: новая проверка с ожиданием', async () => {
    await renderTab(tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }))
    const entry = roots.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()

    // Каталог перечитан (новый объект массива) — кэш инвалидируется.
    usePacksStore.setState({ uiCatalog: [{ ...PACK }] })
    mocks.fetch.mockImplementation(() => new Promise<Response>(() => {}))
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    expect(byTestId(container, 'addon-panel-checking')).toBeTruthy()
    expect(byTestId(container, 'addon-panel-iframe')).toBeNull()
  })

  it('hello раньше ответа проверки (кэш ready): токен доезжает повторным synth:context', async () => {
    await renderTab(tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }))
    const entry = roots.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()

    let resolveToken: ((value: { token: string; expiresAt: string }) => void) | null = null
    mocks.createAddonUiSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve
        }),
    )
    const container = await renderTab(
      tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
    )
    const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement
    expect(iframe).toBeTruthy()
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')

    // Панель поздоровалась до ответа проверки — контекст без токена.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'synth:hello', protocol: 1 },
          origin: 'null',
          source: iframe.contentWindow,
        }),
      )
    })
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage.mock.calls[0]![0]).not.toHaveProperty('token')
    postMessage.mockClear()

    await act(async () => {
      resolveToken!({
        token: PANEL_TOKEN,
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      })
    })
    await flush()

    expect(postMessage).toHaveBeenCalledTimes(1)
    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.type).toBe('synth:context')
    expect(payload.token).toBe(PANEL_TOKEN)
  })

  it('продление токена до истечения: новый synth:context уходит в уже открытый iframe', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      mocks.createAddonUiSession.mockReset()
      mocks.createAddonUiSession.mockResolvedValueOnce({
        token: panelToken('first', 'token', '0001'),
        // Истекает через 6 минут → продление через ~1 минуту (за 5 минут до).
        expiresAt: new Date(Date.now() + 6 * 60_000).toISOString(),
      })
      mocks.createAddonUiSession.mockResolvedValueOnce({
        token: panelToken('second', 'token', '0002'),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      })

      const container = await renderTab(
        tabOf({ addonPack: 'synth-media', addonPanelId: 'drafts', projectId: 'p1' }),
      )
      const iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement
      expect(iframe).toBeTruthy()
      const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'synth:hello', protocol: 1 },
            origin: 'null',
            source: iframe.contentWindow,
          }),
        )
      })
      expect(postMessage).toHaveBeenCalledTimes(1)
      postMessage.mockClear()

      await act(async () => {
        vi.advanceTimersByTime(61_000)
      })
      await flush()

      expect(mocks.createAddonUiSession).toHaveBeenCalledTimes(2)
      expect(postMessage).toHaveBeenCalledTimes(1)
      const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
      expect(payload.type).toBe('synth:context')
      expect(payload.token).toBe(panelToken('second', 'token', '0002'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('singleTab-вкладка addon-<pack>: смена addonPanelId пересчитывает URL и перезагружает iframe', async () => {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    const renderWith = async (tab: CenterTab): Promise<void> => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <AddonPanelTab tab={tab} />
          </I18nProvider>,
        )
      })
      await flush()
    }

    const singleTab = (panelId: string, title: string): CenterTab => ({
      id: 'addon-synth-media',
      type: 'addon-panel',
      title,
      data: { addonPack: 'synth-media', addonPanelId: panelId, projectId: 'p1' },
    })

    await renderWith(singleTab('drafts', 'Черновики'))
    let iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement | null
    expect(iframe).toBeTruthy()
    expect(iframe!.getAttribute('src') ?? '').toContain('/api/v2/addons/synth-media/ui/?')
    expect((iframe!.getAttribute('src') ?? '').endsWith('#/drafts')).toBe(true)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)

    await renderWith(singleTab('presenter', 'Показ'))
    iframe = byTestId(container, 'addon-panel-iframe') as HTMLIFrameElement | null
    expect(iframe).toBeTruthy()
    expect((iframe!.getAttribute('src') ?? '').startsWith('/api/v2/addons/synth-media/ui/present?')).toBe(
      true,
    )
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })
})
