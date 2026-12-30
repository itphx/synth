import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) захватывает localStorage при импорте сторов — заглушка до импорта.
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

/** Перехват пропсов ToastContainer: проверяем, что `position` приходит из хука. */
const toastProps = vi.hoisted(() => ({ latest: null as null | { position?: string } }))

vi.mock('react-toastify', () => ({
  ToastContainer: (props: { position?: string }) => {
    toastProps.latest = props
    return null
  },
}))

// App — каркас из десятков тяжёлых зон (транспорт, панели, ленивые модалки),
// поэтому в этом тесте они подменены заглушками: проверяется только проброс
// позиции тостов, а не рендер приложения целиком.
vi.mock('./components/layout/Sidebar', () => ({
  Sidebar: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="app-sidebar">{children}</div>
  ),
}))
vi.mock('./components/layout/Header', () => ({ Header: () => <div data-testid="app-header" /> }))
vi.mock('./components/layout/CenterWorkspace', () => ({ CenterWorkspace: () => null }))
vi.mock('./components/layout/MobileDrawer', () => ({
  MobileDrawer: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="app-mobile-drawer">{children}</div>
  ),
}))
vi.mock('./components/layout/BackendConnection', () => ({ BackendConnection: () => null }))
vi.mock('./components/layout/ConnectionStatus', () => ({ ConnectionStatus: () => null }))
vi.mock('./components/layout/PwaUpdatePrompt', () => ({ PwaUpdatePrompt: () => null }))
vi.mock('./components/layout/HybridOfflineBanner', () => ({ HybridOfflineBanner: () => null }))
// A3: баннеры состояния хранилища читают i18n-контекст (как и `HybridOfflineBanner`
// выше) — в этом тесте провайдера нет, поэтому зона подменяется заглушкой.
vi.mock('./components/storage/StorageBanners', () => ({ StorageBanners: () => null }))
vi.mock('./components/panels/LeftPanel', () => ({ LeftPanel: () => null }))
vi.mock('./components/panels/RightPanel', () => ({ RightPanel: () => null }))
// ADR-166 §3: рейки — тяжёлая зона с i18n-контекстом; в этом тесте — заглушка.
vi.mock('./components/layout/PanelRail', () => ({
  PanelRail: () => <div data-testid="app-panel-rail" />,
}))
vi.mock('./components/panels/ProjectsTabToolbar', () => ({ ProjectsTabToolbar: () => null }))
vi.mock('./components/panels/FilesTabToolbar', () => ({ FilesTabToolbar: () => null }))
vi.mock('./components/panels/GitTabToolbar', () => ({ GitTabToolbar: () => null }))
vi.mock('./components/ui/EntityEditDialog', () => ({ EntityEditDialog: () => null }))
vi.mock('./components/ui/confirm-dialog', () => ({ ConfirmDialog: () => null }))
vi.mock('./components/ui/TitleTooltipBridge', () => ({ TitleTooltipBridge: () => null }))
vi.mock('./components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('./components/auth/AuthGate', () => ({
  AuthGate: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/lib/api/profileService', () => ({
  profileService: {
    getEffectivePreferences: async () => null,
    getDefaults: async () => ({}),
  },
}))
vi.mock('@/hooks/useViewportHeight', () => ({ useViewportHeight: () => {} }))
vi.mock('@/hooks/useStaleTurnGuard', () => ({ useStaleTurnGuard: () => {} }))

import App from './App'
import { useUIStore } from './stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Listener = () => void
const state = { phone: false }
const listeners = new Set<Listener>()

function matchesQuery(query: string): boolean {
  if (query.includes('min-width: 769px')) return false
  if (query.includes('max-width: 768px')) return state.phone
  return false
}

function installMatchMedia(): void {
  const matchMedia = (query: string) => ({
    media: query,
    matches: matchesQuery(query),
    onchange: null,
    addEventListener: (_type: 'change', listener: Listener) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: Listener) => listeners.delete(listener),
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
    dispatchEvent: () => false,
  })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: matchMedia })
}

/** jsdom не даёт ResizeObserver, а `App` вешает его на центральную колонку. */
class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const mounted: Array<{ host: HTMLElement; root: Root }> = []

async function mountApp(): Promise<void> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(<App />)
  })
}

beforeEach(() => {
  state.phone = false
  listeners.clear()
  toastProps.latest = null
  installMatchMedia()
  vi.stubGlobal('ResizeObserver', StubResizeObserver)
})

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  listeners.clear()
  delete (window as unknown as { matchMedia?: unknown }).matchMedia
  vi.unstubAllGlobals()
})

describe('App: позиция ToastContainer', () => {
  it('десктоп → bottom-right', async () => {
    await mountApp()

    expect(toastProps.latest?.position).toBe('bottom-right')
  })

  it('телефон → top-center', async () => {
    state.phone = true

    await mountApp()

    expect(toastProps.latest?.position).toBe('top-center')
  })

  it('смена зоны устройства в рантайме переключает позицию без перезагрузки', async () => {
    await mountApp()
    expect(toastProps.latest?.position).toBe('bottom-right')

    await act(async () => {
      state.phone = true
      for (const listener of [...listeners]) listener()
    })

    expect(toastProps.latest?.position).toBe('top-center')
  })
})

describe('App: полноэкранный режим секции центра скрывает хром', () => {
  const setFullscreen = (paneId: string | null): void => {
    useUIStore.setState({
      centerTabs: [],
      centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
      activePaneId: 'pane-1',
      activeCenterTabId: null,
      centerExpandedPaneId: null,
      centerFullscreenPaneId: paneId,
    })
  }

  /**
   * Скрыта ли зона: обёртка зоны (прямой родитель) получает класс `hidden`.
   * Примечание: `cn('contents', 'hidden')` схлопывает display-утилиты
   * (tailwind-merge) в один `hidden` — вне fullscreen обёртка `contents`.
   */
  const wrapperOf = (el: Element | null): HTMLElement => {
    expect(el, 'элемент зоны').not.toBeNull()
    const wrapper = el!.parentElement
    expect(wrapper, 'обёртка зоны').not.toBeNull()
    return wrapper as HTMLElement
  }

  const isHidden = (el: Element | null): boolean => wrapperOf(el).classList.contains('hidden')

  beforeEach(() => setFullscreen(null))

  it('десктоп: в fullscreen Header/Sidebar/PanelRail скрыты, центральная колонка видима', async () => {
    await mountApp()

    expect(isHidden(document.querySelector('[data-testid="app-header"]'))).toBe(false)
    const sidebars = [...document.querySelectorAll('[data-testid="app-sidebar"]')]
    const rails = [...document.querySelectorAll('[data-testid="app-panel-rail"]')]
    expect(sidebars).toHaveLength(2)
    expect(rails).toHaveLength(2)
    for (const el of [...sidebars, ...rails]) expect(isHidden(el)).toBe(false)

    await act(async () => {
      setFullscreen('pane-1')
    })

    expect(isHidden(document.querySelector('[data-testid="app-header"]'))).toBe(true)
    for (const el of [
      ...document.querySelectorAll('[data-testid="app-sidebar"]'),
      ...document.querySelectorAll('[data-testid="app-panel-rail"]'),
    ]) {
      expect(isHidden(el)).toBe(true)
    }
    // Центральная колонка (родитель обёртки Header) остаётся видимой.
    const centerColumn = wrapperOf(document.querySelector('[data-testid="app-header"]'))
      .parentElement as HTMLElement
    expect(centerColumn.classList.contains('hidden')).toBe(false)

    await act(async () => {
      setFullscreen(null)
    })
    expect(isHidden(document.querySelector('[data-testid="app-header"]'))).toBe(false)
    for (const el of document.querySelectorAll('[data-testid="app-sidebar"]')) {
      expect(isHidden(el)).toBe(false)
    }
  })

  it('мобильный: в fullscreen MobileDrawer и Header скрыты', async () => {
    state.phone = true
    await mountApp()

    const drawers = [...document.querySelectorAll('[data-testid="app-mobile-drawer"]')]
    expect(drawers).toHaveLength(2)
    for (const el of drawers) expect(isHidden(el)).toBe(false)

    await act(async () => {
      setFullscreen('pane-1')
    })

    for (const el of document.querySelectorAll('[data-testid="app-mobile-drawer"]')) {
      expect(isHidden(el)).toBe(true)
    }
    expect(isHidden(document.querySelector('[data-testid="app-header"]'))).toBe(true)
  })

  it('несуществующая секция в centerFullscreenPaneId хром не скрывает', async () => {
    await mountApp()

    await act(async () => {
      setFullscreen('ghost')
    })

    expect(isHidden(document.querySelector('[data-testid="app-header"]'))).toBe(false)
    for (const el of document.querySelectorAll('[data-testid="app-sidebar"]')) {
      expect(isHidden(el)).toBe(false)
    }
  })
})
