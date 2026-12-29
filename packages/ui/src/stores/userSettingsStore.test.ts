/**
 * PROP-154 (Ф2): per-user настройки UI (`stores/userSettingsStore.ts`).
 *
 * Контракт сервера (зафиксирован в core, `docToWire`/`wireToDoc`):
 * - `GET/PUT /user-settings`, `POST /sessions/:id/pin`, `POST /projects/:id/favorite`
 *   отвечают `{ settings: { pinned_sessions, favorite_projects, tree_sort_mode } }`
 *   (snake_case);
 * - событие `user_settings.updated` несёт ту же форму **вложенной**
 *   (`{ user_id, settings: {...} }`).
 *
 * Дефекты ревью, которые здесь закреплены тестами: верхний уровень payload
 * события читался как документ (списки не обновлялись), а toggle шёл полным
 * `PUT` (две вкладки затирали списки друг друга).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getUserSettings: vi.fn(),
  putUserSettings: vi.fn(),
  pinSession: vi.fn(),
  favoriteProject: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import {
  useUserSettingsStore,
  DEFAULT_TREE_SORT_MODE,
  resolveAddonRailSide,
} from './userSettingsStore'

/** Ответ сервера в wire-форме (snake_case) — как у `docToWire`. */
function wire(settings: {
  pinned?: string[]
  favorite?: string[]
  mode?: 'added' | 'alpha' | 'updated'
}) {
  return {
    settings: {
      pinned_sessions: settings.pinned ?? [],
      favorite_projects: settings.favorite ?? [],
      tree_sort_mode: settings.mode ?? DEFAULT_TREE_SORT_MODE,
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useUserSettingsStore.setState({
    pinnedSessions: [],
    favoriteProjects: [],
    treeSortMode: DEFAULT_TREE_SORT_MODE,
    addonRailPins: [],
    loading: false,
    error: null,
  })
})

describe('userSettingsStore.load', () => {
  it('читает snake_case из ответа `GET /user-settings`', async () => {
    mocks.getUserSettings.mockResolvedValue(wire({
      pinned: ['s2', 's1'],
      favorite: ['p1'],
      mode: 'alpha',
    }))

    await useUserSettingsStore.getState().load()

    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual(['s2', 's1'])
    expect(state.favoriteProjects).toEqual(['p1'])
    expect(state.treeSortMode).toBe('alpha')
    expect(state.loading).toBe(false)
    expect(state.error).toBeNull()
  })

  it('нет записи (дефолты) — пустые списки и режим updated', async () => {
    mocks.getUserSettings.mockResolvedValue(wire({}))

    await useUserSettingsStore.getState().load()

    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual([])
    expect(state.favoriteProjects).toEqual([])
    expect(state.treeSortMode).toBe('updated')
  })

  it('ошибка (старый сервер без рута) — дефолты не падают, error заполнен', async () => {
    mocks.getUserSettings.mockRejectedValue(new Error('404'))

    await useUserSettingsStore.getState().load()

    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual([])
    expect(state.treeSortMode).toBe(DEFAULT_TREE_SORT_MODE)
    expect(state.error).toBe('404')
    expect(state.loading).toBe(false)
  })
})

describe('userSettingsStore.applyEvent (событие `user_settings.updated`)', () => {
  it('читает ВЛОЖЕННЫЙ payload.settings', () => {
    useUserSettingsStore.getState().applyEvent({
      user_id: 'u1',
      settings: {
        pinned_sessions: ['s1'],
        favorite_projects: ['p1', 'p2'],
        tree_sort_mode: 'added',
      },
    })

    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual(['s1'])
    expect(state.favoriteProjects).toEqual(['p1', 'p2'])
    expect(state.treeSortMode).toBe('added')
  })

  it('плоский payload (верхний уровень) документом не считается', () => {
    useUserSettingsStore.setState({ pinnedSessions: ['keep'], treeSortMode: 'alpha' })

    useUserSettingsStore.getState().applyEvent({
      user_id: 'u1',
      pinned_sessions: ['s9'],
      tree_sort_mode: 'added',
    })

    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual(['keep'])
    expect(state.treeSortMode).toBe('alpha')
  })

  it('отсутствующее поле не затирает прежнее значение, пустой список — авторитетен', () => {
    useUserSettingsStore.setState({ pinnedSessions: ['s1'], favoriteProjects: ['p1'] })

    useUserSettingsStore.getState().applyEvent({
      user_id: 'u1',
      settings: { pinned_sessions: [] },
    })

    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual([])
    expect(state.favoriteProjects).toEqual(['p1'])
  })
})

describe('userSettingsStore.togglePinnedSession — свой рут вместо полного PUT', () => {
  it('шлёт pin для закрепа и применяет ответ целиком', async () => {
    mocks.pinSession.mockResolvedValue(wire({ pinned: ['s1'], favorite: ['p1'] }))
    useUserSettingsStore.setState({ favoriteProjects: [] })

    await useUserSettingsStore.getState().togglePinnedSession('s1')

    expect(mocks.pinSession).toHaveBeenCalledWith('s1', true)
    // Полный PUT не используется: он затирал бы списки другого клиента.
    expect(mocks.putUserSettings).not.toHaveBeenCalled()
    const state = useUserSettingsStore.getState()
    expect(state.pinnedSessions).toEqual(['s1'])
    expect(state.favoriteProjects).toEqual(['p1'])
  })

  it('повторный toggle снимает закреп (pinned: false)', async () => {
    useUserSettingsStore.setState({ pinnedSessions: ['s1'] })
    mocks.pinSession.mockResolvedValue(wire({}))

    await useUserSettingsStore.getState().togglePinnedSession('s1')

    expect(mocks.pinSession).toHaveBeenCalledWith('s1', false)
    expect(useUserSettingsStore.getState().pinnedSessions).toEqual([])
  })

  it('ошибка — откат оптимистичного состояния и перечитывание источника истины', async () => {
    useUserSettingsStore.setState({ pinnedSessions: ['s1'] })
    mocks.pinSession.mockRejectedValue(new Error('403'))
    mocks.getUserSettings.mockResolvedValue(wire({ pinned: ['s1'] }))

    await useUserSettingsStore.getState().togglePinnedSession('s2')

    // Откат + refetch (сам refetch асинхронный: `load()` стартует и сбрасывает error).
    expect(mocks.getUserSettings).toHaveBeenCalledTimes(1)
    expect(useUserSettingsStore.getState().pinnedSessions).toEqual(['s1'])
  })
})

describe('userSettingsStore.toggleFavoriteProject — свой рут', () => {
  it('шлёт favorite для избранного и применяет ответ целиком', async () => {
    mocks.favoriteProject.mockResolvedValue(wire({ pinned: ['s1'], favorite: ['p1'] }))

    await useUserSettingsStore.getState().toggleFavoriteProject('p1')

    expect(mocks.favoriteProject).toHaveBeenCalledWith('p1', true)
    expect(mocks.putUserSettings).not.toHaveBeenCalled()
    const state = useUserSettingsStore.getState()
    expect(state.favoriteProjects).toEqual(['p1'])
    expect(state.pinnedSessions).toEqual(['s1'])
  })

  it('снятие избранного — favorite: false; ответ без списка оставляет текущий', async () => {
    useUserSettingsStore.setState({ favoriteProjects: ['p1'], pinnedSessions: ['s1'] })
    // Частичный ответ: поля `pinned_sessions` нет — прежнее значение не затирается.
    mocks.favoriteProject.mockResolvedValue({ settings: { favorite_projects: [] } })

    await useUserSettingsStore.getState().toggleFavoriteProject('p1')

    expect(mocks.favoriteProject).toHaveBeenCalledWith('p1', false)
    const state = useUserSettingsStore.getState()
    expect(state.favoriteProjects).toEqual([])
    expect(state.pinnedSessions).toEqual(['s1'])
  })
})

describe('userSettingsStore.setTreeSortMode — остаётся на PUT', () => {
  it('кладёт режим в документ вместе с текущими списками', async () => {
    useUserSettingsStore.setState({ pinnedSessions: ['s1'], favoriteProjects: ['p1'] })
    mocks.putUserSettings.mockResolvedValue(wire({ pinned: ['s1'], favorite: ['p1'], mode: 'alpha' }))

    await useUserSettingsStore.getState().setTreeSortMode('alpha')

    expect(mocks.putUserSettings).toHaveBeenCalledWith({
      pinned_sessions: ['s1'],
      favorite_projects: ['p1'],
      tree_sort_mode: 'alpha',
      addon_rail_pins: [],
    })
    expect(useUserSettingsStore.getState().treeSortMode).toBe('alpha')
  })

  it('ошибка — откат режима и перечитывание документа', async () => {
    useUserSettingsStore.setState({ treeSortMode: 'updated' })
    mocks.putUserSettings.mockRejectedValue(new Error('400'))
    mocks.getUserSettings.mockResolvedValue(wire({ mode: 'updated' }))

    await useUserSettingsStore.getState().setTreeSortMode('alpha')

    expect(mocks.getUserSettings).toHaveBeenCalledTimes(1)
    expect(useUserSettingsStore.getState().treeSortMode).toBe('updated')
  })
})

describe('userSettingsStore — закрепления панелей аддонов (ADR-166 §5)', () => {
  const PINS = [
    { pack: 'synth-media', panel: 'drafts', side: 'right' as const },
    { pack: 'synth-media', panel: 'ideas', side: 'none' as const },
  ]

  it('load(): читает addon_rail_pins из ответа', async () => {
    mocks.getUserSettings.mockResolvedValue({
      settings: {
        pinned_sessions: [],
        favorite_projects: [],
        tree_sort_mode: 'updated',
        addon_rail_pins: PINS,
      },
    })

    await useUserSettingsStore.getState().load()

    expect(useUserSettingsStore.getState().addonRailPins).toEqual(PINS)
  })

  it('load(): поле отсутствует — прежние пины не затираются', async () => {
    useUserSettingsStore.setState({ addonRailPins: PINS })
    mocks.getUserSettings.mockResolvedValue(wire({}))

    await useUserSettingsStore.getState().load()

    expect(useUserSettingsStore.getState().addonRailPins).toEqual(PINS)
  })

  it('applyEvent(): читает вложенный addon_rail_pins; отсутствие поля не затирает, пустой список авторитетен', () => {
    useUserSettingsStore.setState({ addonRailPins: PINS })

    useUserSettingsStore.getState().applyEvent({
      user_id: 'u1',
      settings: { addon_rail_pins: [{ pack: 'p', panel: 'x', side: 'left' }] },
    })
    expect(useUserSettingsStore.getState().addonRailPins).toEqual([
      { pack: 'p', panel: 'x', side: 'left' },
    ])

    useUserSettingsStore.getState().applyEvent({ user_id: 'u1', settings: {} })
    expect(useUserSettingsStore.getState().addonRailPins).toHaveLength(1)

    useUserSettingsStore.getState().applyEvent({ user_id: 'u1', settings: { addon_rail_pins: [] } })
    expect(useUserSettingsStore.getState().addonRailPins).toEqual([])
  })

  it('resolveAddonRailSide: без записи в пинах — дефолт left', () => {
    expect(resolveAddonRailSide([], 'synth-media', 'drafts')).toBe('left')
    expect(resolveAddonRailSide(PINS, 'synth-media', 'drafts')).toBe('right')
    expect(resolveAddonRailSide(PINS, 'synth-media', 'ideas')).toBe('none')
  })

  it('setAddonRailPin(): оптимистично, затем PUT полным документом', async () => {
    useUserSettingsStore.setState({
      pinnedSessions: ['s1'],
      favoriteProjects: ['p1'],
      treeSortMode: 'alpha',
      addonRailPins: [],
    })
    mocks.putUserSettings.mockResolvedValue({
      settings: {
        pinned_sessions: ['s1'],
        favorite_projects: ['p1'],
        tree_sort_mode: 'alpha',
        addon_rail_pins: [{ pack: 'synth-media', panel: 'drafts', side: 'right' }],
      },
    })

    await useUserSettingsStore.getState().setAddonRailPin('synth-media', 'drafts', 'right')

    expect(mocks.putUserSettings).toHaveBeenCalledWith({
      pinned_sessions: ['s1'],
      favorite_projects: ['p1'],
      tree_sort_mode: 'alpha',
      addon_rail_pins: [{ pack: 'synth-media', panel: 'drafts', side: 'right' }],
    })
    expect(useUserSettingsStore.getState().addonRailPins).toEqual([
      { pack: 'synth-media', panel: 'drafts', side: 'right' },
    ])
  })

  it('setAddonRailPin(): обновляет существующую запись, не дублирует ключ', async () => {
    useUserSettingsStore.setState({ addonRailPins: PINS })
    mocks.putUserSettings.mockResolvedValue({
      settings: { addon_rail_pins: PINS },
    })

    await useUserSettingsStore.getState().setAddonRailPin('synth-media', 'drafts', 'left')

    expect(mocks.putUserSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        addon_rail_pins: [
          { pack: 'synth-media', panel: 'drafts', side: 'left' },
          { pack: 'synth-media', panel: 'ideas', side: 'none' },
        ],
      }),
    )
  })

  it('setAddonRailPin(): ошибка — откат пинов и refetch', async () => {
    useUserSettingsStore.setState({ addonRailPins: PINS })
    mocks.putUserSettings.mockRejectedValue(new Error('400'))
    mocks.getUserSettings.mockResolvedValue({ settings: { addon_rail_pins: PINS } })

    await useUserSettingsStore.getState().setAddonRailPin('synth-media', 'drafts', 'none')

    expect(mocks.getUserSettings).toHaveBeenCalledTimes(1)
    expect(useUserSettingsStore.getState().addonRailPins).toEqual(PINS)
  })
})
