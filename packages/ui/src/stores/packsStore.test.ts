import { describe, it, expect, beforeEach, vi } from 'vitest'

const apiMocks = vi.hoisted(() => ({
  getPacks: vi.fn(),
  getAddonUiCatalog: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: apiMocks }))

import { usePacksStore } from './packsStore'

const PACK = {
  name: 'synth-media',
  version: '1.0.0',
  kind: 'addon',
  status: 'active' as const,
  requiresApproval: false,
  provides: { agents: [], skills: [], mcp: [], pipelines: [] },
  ui: { basePath: '/ui', panels: [{ id: 'drafts', title: 'Черновики', scope: 'project' as const }] },
  uiBaseUrl: 'https://media.local:8080',
  installedAt: '2026-10-19T10:00:00.000Z',
  updatedAt: '2026-10-19T10:00:00.000Z',
}

/** Дождаться завершения промиса стора (все микрозадачи). */
async function settle(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.clearAllMocks()
  usePacksStore.setState({
    packs: null,
    status: 'idle',
    error: null,
    revision: 0,
    uiCatalog: null,
    uiCatalogStatus: 'idle',
    uiCatalogError: null,
  })
})

describe('packsStore — реестр паков (PROP-165)', () => {
  it('load(): загружает паки и переводит статус в ready', async () => {
    apiMocks.getPacks.mockResolvedValue([PACK])

    await usePacksStore.getState().load()

    const state = usePacksStore.getState()
    expect(apiMocks.getPacks).toHaveBeenCalledTimes(1)
    expect(state.packs).toEqual([PACK])
    expect(state.status).toBe('ready')
    expect(state.error).toBeNull()
  })

  it('load(): single-flight — параллельные вызовы не дублируют запрос', async () => {
    let resolvePacks!: (value: unknown[]) => void
    apiMocks.getPacks.mockImplementation(
      () => new Promise((resolve) => { resolvePacks = resolve }),
    )

    const first = usePacksStore.getState().load()
    const second = usePacksStore.getState().load()
    expect(apiMocks.getPacks).toHaveBeenCalledTimes(1)

    resolvePacks([PACK])
    await Promise.all([first, second])
    await settle()

    expect(apiMocks.getPacks).toHaveBeenCalledTimes(1)
    expect(usePacksStore.getState().packs).toEqual([PACK])
    expect(usePacksStore.getState().status).toBe('ready')
  })

  it('load(): при ready без force повторного запроса нет', async () => {
    apiMocks.getPacks.mockResolvedValue([PACK])

    await usePacksStore.getState().load()
    await usePacksStore.getState().load()

    expect(apiMocks.getPacks).toHaveBeenCalledTimes(1)
  })

  it('load(force): перечитывает реестр даже в статусе ready', async () => {
    apiMocks.getPacks.mockResolvedValue([PACK])
    await usePacksStore.getState().load()

    const next = { ...PACK, uiBaseUrl: 'https://media2.local:8080' }
    apiMocks.getPacks.mockResolvedValue([next])
    await usePacksStore.getState().load(true)

    expect(apiMocks.getPacks).toHaveBeenCalledTimes(2)
    expect(usePacksStore.getState().packs).toEqual([next])
    expect(usePacksStore.getState().status).toBe('ready')
  })

  it('load(): ошибка — статус error и текст ошибки', async () => {
    apiMocks.getPacks.mockRejectedValue(new Error('packs boom'))

    await usePacksStore.getState().load()

    const state = usePacksStore.getState()
    expect(state.status).toBe('error')
    expect(state.error).toBe('packs boom')
    expect(state.packs).toBeNull()
  })

  it('applyEvent(): поднимает revision, сбрасывает статус в idle; следующий load перечитывает', async () => {
    apiMocks.getPacks.mockResolvedValue([PACK])
    await usePacksStore.getState().load()
    expect(usePacksStore.getState().status).toBe('ready')

    usePacksStore.getState().applyEvent()
    expect(usePacksStore.getState().revision).toBe(1)
    expect(usePacksStore.getState().status).toBe('idle')

    const updated = { ...PACK, uiBaseUrl: 'https://media2.local:8080' }
    apiMocks.getPacks.mockResolvedValue([updated])
    await usePacksStore.getState().load()

    expect(apiMocks.getPacks).toHaveBeenCalledTimes(2)
    expect(usePacksStore.getState().packs).toEqual([updated])
    expect(usePacksStore.getState().status).toBe('ready')
  })

  it('applyEvent(): событие во время загрузки — после ответа реестр перечитывается', async () => {
    let resolveFirst!: (value: unknown[]) => void
    apiMocks.getPacks.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve }),
    )
    const first = usePacksStore.getState().load()

    usePacksStore.getState().applyEvent()
    apiMocks.getPacks.mockResolvedValueOnce([{ ...PACK, uiBaseUrl: 'https://fresh.local' }])
    resolveFirst([PACK])
    await first

    expect(apiMocks.getPacks).toHaveBeenCalledTimes(2)
    expect(usePacksStore.getState().packs).toEqual([
      { ...PACK, uiBaseUrl: 'https://fresh.local' },
    ])
    expect(usePacksStore.getState().status).toBe('ready')
  })
})

describe('packsStore — каталог UI-панелей (ADR-166 §5)', () => {
  const CATALOG = [
    {
      name: 'synth-media',
      version: '1.0.0',
      configured: true,
      singleTab: false,
      panels: [{ id: 'drafts', title: 'Черновики' }],
    },
  ]

  it('loadUiCatalog(): загружает каталог и переводит статус в ready', async () => {
    apiMocks.getAddonUiCatalog.mockResolvedValue(CATALOG)

    await usePacksStore.getState().loadUiCatalog()

    const state = usePacksStore.getState()
    expect(apiMocks.getAddonUiCatalog).toHaveBeenCalledTimes(1)
    expect(state.uiCatalog).toEqual(CATALOG)
    expect(state.uiCatalogStatus).toBe('ready')
    expect(state.uiCatalogError).toBeNull()
  })

  it('loadUiCatalog(): single-flight и отсутствие повторного чтения при ready', async () => {
    let resolveCatalog!: (value: unknown[]) => void
    apiMocks.getAddonUiCatalog.mockImplementation(
      () => new Promise((resolve) => { resolveCatalog = resolve }),
    )

    const first = usePacksStore.getState().loadUiCatalog()
    const second = usePacksStore.getState().loadUiCatalog()
    expect(apiMocks.getAddonUiCatalog).toHaveBeenCalledTimes(1)

    resolveCatalog(CATALOG)
    await Promise.all([first, second])

    await usePacksStore.getState().loadUiCatalog()
    expect(apiMocks.getAddonUiCatalog).toHaveBeenCalledTimes(1)
    expect(usePacksStore.getState().uiCatalog).toEqual(CATALOG)
  })

  it('applyEvent(): сбрасывает готовность каталога, следующий loadUiCatalog перечитывает', async () => {
    apiMocks.getAddonUiCatalog.mockResolvedValue(CATALOG)
    await usePacksStore.getState().loadUiCatalog()
    expect(usePacksStore.getState().uiCatalogStatus).toBe('ready')

    usePacksStore.getState().applyEvent()
    expect(usePacksStore.getState().uiCatalogStatus).toBe('idle')

    apiMocks.getAddonUiCatalog.mockResolvedValue([{ ...CATALOG[0], configured: false }])
    await usePacksStore.getState().loadUiCatalog()

    expect(apiMocks.getAddonUiCatalog).toHaveBeenCalledTimes(2)
    expect(usePacksStore.getState().uiCatalog?.[0]?.configured).toBe(false)
  })

  it('loadUiCatalog(): ошибка — статус error и текст ошибки', async () => {
    apiMocks.getAddonUiCatalog.mockRejectedValue(new Error('catalog boom'))

    await usePacksStore.getState().loadUiCatalog()

    const state = usePacksStore.getState()
    expect(state.uiCatalogStatus).toBe('error')
    expect(state.uiCatalogError).toBe('catalog boom')
    expect(state.uiCatalog).toBeNull()
  })
})
