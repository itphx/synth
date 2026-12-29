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
  setPackUiBaseUrl: vi.fn(),
  putUserSettings: vi.fn(),
  getUserSettings: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    setPackUiBaseUrl: mocks.setPackUiBaseUrl,
    putUserSettings: mocks.putUserSettings,
    getUserSettings: mocks.getUserSettings,
  },
}))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useUIStore } from '@/stores/useUIStore'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import type { PackInstallation } from '@/lib/api/synthApi'
import { AddonPackUiSection } from './AddonPackUiSection'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PACK: PackInstallation = {
  name: 'synth-media',
  version: '1.0.0',
  kind: 'addon',
  status: 'active',
  requiresApproval: false,
  provides: { agents: [], skills: [], mcp: [], pipelines: [] },
  ui: {
    basePath: '/',
    panels: [
      { id: 'drafts', title: 'Черновики', icon: 'newspaper', path: '/#/drafts', scope: 'project' },
      { id: 'ideas', title: 'Идеи', path: '/ideas', scope: 'global' },
    ],
  },
  uiBaseUrl: 'https://media.local:8080',
  installedAt: '2026-10-19T10:00:00.000Z',
  updatedAt: '2026-10-19T10:00:00.000Z',
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
  await act(async () => {})
}

async function renderSection(
  props: { pack?: PackInstallation; canManage?: boolean } = {},
): Promise<{ container: HTMLElement; onChanged: ReturnType<typeof vi.fn> }> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const onChanged = vi.fn().mockResolvedValue(undefined)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <AddonPackUiSection
          pack={props.pack ?? PACK}
          canManage={props.canManage ?? true}
          onChanged={onChanged as unknown as () => Promise<void>}
        />
      </I18nProvider>,
    )
  })
  await flush()
  return { container, onChanged }
}

/** Ввод значения в контролируемое поле (React onChange слушает `input`). */
async function typeValue(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.setPackUiBaseUrl.mockResolvedValue(PACK)
  useUIStore.setState({
    selectedProjectId: null,
    centerTabs: [],
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
    activeCenterTabId: null,
  })
  useUserSettingsStore.setState({
    pinnedSessions: [],
    favoriteProjects: [],
    treeSortMode: 'updated',
    addonRailPins: [],
    loading: false,
    error: null,
  })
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
})

describe('AddonPackUiSection — панели UI и адрес UI (PROP-165 §3)', () => {
  it('показывает панели и «Открыть в колонке» кладёт вкладку addon-panel', async () => {
    useUIStore.setState({ selectedProjectId: 'p9' })
    const { container } = await renderSection()

    const item = byTestId(container, 'addons-pack-ui-panel-synth-media-drafts')
    expect(item).toBeTruthy()
    expect(item?.textContent).toContain('Черновики')
    expect(item?.textContent).toContain('project')

    const openBtn = byTestId(container, 'addons-pack-ui-open-synth-media-drafts')
    expect(openBtn).toBeTruthy()
    await act(async () => {
      ;(openBtn as HTMLElement).click()
    })
    await flush()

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

  it('сохранение адреса вызывает setPackUiBaseUrl и перечитывает список', async () => {
    const { container, onChanged } = await renderSection()
    const input = byTestId(container, 'addons-pack-ui-url-synth-media') as HTMLInputElement
    expect(input.value).toBe('https://media.local:8080')

    await typeValue(input, '  https://other.local:9000  ')
    const save = byTestId(container, 'addons-pack-ui-save-synth-media')
    await act(async () => {
      ;(save as HTMLElement).click()
    })
    await flush()

    expect(mocks.setPackUiBaseUrl).toHaveBeenCalledWith('synth-media', 'https://other.local:9000')
    expect(onChanged).toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', text: 'UI base URL saved' }),
    )
  })

  it('пустое значение — адрес снимается (`null`)', async () => {
    const { container, onChanged } = await renderSection()
    const input = byTestId(container, 'addons-pack-ui-url-synth-media') as HTMLInputElement

    await typeValue(input, '   ')
    const save = byTestId(container, 'addons-pack-ui-save-synth-media')
    await act(async () => {
      ;(save as HTMLElement).click()
    })
    await flush()

    expect(mocks.setPackUiBaseUrl).toHaveBeenCalledWith('synth-media', null)
    expect(onChanged).toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'UI base URL cleared' }),
    )
  })

  it('кнопка «Снять» отправляет null', async () => {
    const { container, onChanged } = await renderSection()
    const clear = byTestId(container, 'addons-pack-ui-clear-synth-media')
    await act(async () => {
      ;(clear as HTMLElement).click()
    })
    await flush()

    expect(mocks.setPackUiBaseUrl).toHaveBeenCalledWith('synth-media', null)
    expect(onChanged).toHaveBeenCalled()
  })

  it('ошибка сохранения — уведомление error, список не перечитывается', async () => {
    mocks.setPackUiBaseUrl.mockRejectedValue(new Error('403 nope'))
    const { container, onChanged } = await renderSection()
    const save = byTestId(container, 'addons-pack-ui-save-synth-media')
    await act(async () => {
      ;(save as HTMLElement).click()
    })
    await flush()

    expect(onChanged).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        category: 'error',
        text: expect.stringContaining('403 nope'),
      }),
    )
  })

  it('не-ADMIN: поле адреса read-only, кнопок сохранения/снятия нет', async () => {
    const { container } = await renderSection({ canManage: false })

    const input = byTestId(container, 'addons-pack-ui-url-synth-media') as HTMLInputElement
    expect(input).toBeTruthy()
    expect(input.readOnly || input.disabled).toBe(true)
    expect(byTestId(container, 'addons-pack-ui-save-synth-media')).toBeNull()
    expect(byTestId(container, 'addons-pack-ui-clear-synth-media')).toBeNull()
    // Открытие панели — не мутация: кнопка остаётся.
    expect(byTestId(container, 'addons-pack-ui-open-synth-media-drafts')).toBeTruthy()
  })

  it('пустой список панелей — подпись «Панели не объявлены»', async () => {
    const { container } = await renderSection({
      pack: { ...PACK, ui: { basePath: '/', panels: [] } },
    })
    expect(byTestId(container, 'addons-pack-ui-empty-synth-media')).toBeTruthy()
  })

  it('переключатель закрепления «Слева/Справа/Скрыть»: текущее из стор, запись через setAddonRailPin', async () => {
    mocks.putUserSettings.mockResolvedValue({
      settings: {
        pinned_sessions: [],
        favorite_projects: [],
        tree_sort_mode: 'updated',
        addon_rail_pins: [{ pack: 'synth-media', panel: 'drafts', side: 'right' }],
      },
    })
    const { container } = await renderSection()

    const left = byTestId(container, 'addons-pack-ui-pin-synth-media-drafts-left')!
    const right = byTestId(container, 'addons-pack-ui-pin-synth-media-drafts-right')!
    const none = byTestId(container, 'addons-pack-ui-pin-synth-media-drafts-none')!
    expect(left).toBeTruthy()
    expect(right).toBeTruthy()
    expect(none).toBeTruthy()
    // Панель без записи в пинах — дефолт left (reшение владельца).
    expect(left.getAttribute('aria-pressed')).toBe('true')
    expect(right.getAttribute('aria-pressed')).toBe('false')

    await act(async () => {
      right.click()
    })
    await flush()

    expect(mocks.putUserSettings).toHaveBeenCalledWith({
      pinned_sessions: [],
      favorite_projects: [],
      tree_sort_mode: 'updated',
      addon_rail_pins: [{ pack: 'synth-media', panel: 'drafts', side: 'right' }],
    })
    expect(right.getAttribute('aria-pressed')).toBe('true')
  })

  it('singleTab: подпись-пояснение, pin только у entry-панели, «Открыть» — одна вкладка addon-<pack> (navigate)', async () => {
    const singlePack: PackInstallation = {
      ...PACK,
      ui: { ...PACK.ui!, singleTab: true },
    }
    const { container } = await renderSection({ pack: singlePack })

    const hint = byTestId(container, 'addons-pack-ui-single-tab-synth-media')
    expect(hint).toBeTruthy()
    expect(hint?.textContent).toContain(enDict['addons.packs.ui.singleTabHint'])
    // Закрепление — только у entry-панели (drafts), у остальных не дублируется.
    expect(byTestId(container, 'addons-pack-ui-pin-group-synth-media-drafts')).toBeTruthy()
    expect(byTestId(container, 'addons-pack-ui-pin-group-synth-media-ideas')).toBeNull()

    // Открытие «Идеи» → единственная вкладка addon-synth-media с panelId ideas.
    const openIdeas = byTestId(container, 'addons-pack-ui-open-synth-media-ideas')!
    await act(async () => {
      openIdeas.click()
    })
    await flush()
    let tabs = useUIStore.getState().centerTabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0]).toEqual({
      id: 'addon-synth-media',
      type: 'addon-panel',
      title: 'Идеи',
      data: { addonPack: 'synth-media', addonPanelId: 'ideas', projectId: undefined },
    })

    // Глубинная ссылка на другую панель (navigate) меняет раздел той же вкладки.
    const openDrafts = byTestId(container, 'addons-pack-ui-open-synth-media-drafts')!
    await act(async () => {
      openDrafts.click()
    })
    await flush()
    tabs = useUIStore.getState().centerTabs
    expect(tabs).toHaveLength(1)
    expect(tabs[0]!.id).toBe('addon-synth-media')
    expect(tabs[0]!.title).toBe('Черновики')
    expect(tabs[0]!.data.addonPanelId).toBe('drafts')
  })
})
