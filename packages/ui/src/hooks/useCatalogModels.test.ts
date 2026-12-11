import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { useCatalogModels } from './useCatalogModels'
import { useProvidersStore, CATALOG_RETRY_DELAY_MS } from '@/stores/providersStore'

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
  getModelGroups: vi.fn(),
  getProviders: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
let container: HTMLElement | null = null

function CatalogProbe(): React.ReactElement {
  const models = useCatalogModels()
  return React.createElement('div', { 'data-count': models.length })
}

beforeEach(() => {
  vi.clearAllMocks()
  useProvidersStore.setState({
    catalogModels: [],
    models: [{ id: 'p/m', name: 'm', provider: 'p', enabled: true } as never],
    catalogLoaded: false,
    catalogLoading: false,
    catalogRetryAt: 0,
    catalogRetryAtByProject: {},
    modelsError: null,
  })
})

afterEach(async () => {
  if (root && container) {
    const r = root
    const c = container
    await act(async () => {
      r.unmount()
    })
    c.remove()
  }
  root = null
  container = null
})

describe('useCatalogModels: авто-загрузка без бесконечного цикла', () => {
  it('одна попытка загрузки на монтирование, затем возврат к странице каталога', async () => {
    mocks.getModelGroups.mockRejectedValue(new Error('нет сети'))
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(React.createElement(CatalogProbe))
    })
    // Дать отработать промису ошибки и возможным перезапускам эффекта.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Ровно один запрос: пауза `catalogRetryAt` не даёт крутить цикл.
    expect(mocks.getModelGroups).toHaveBeenCalledTimes(1)
    expect(useProvidersStore.getState().catalogRetryAt).toBeGreaterThan(Date.now() - 1)
    // Пока каталога нет — потребитель получает текущую страницу (1 модель).
    expect(container.querySelector('[data-count]')?.getAttribute('data-count')).toBe('1')
  })

  it('пауза истекла — повторная загрузка разрешена', async () => {
    mocks.getModelGroups.mockRejectedValue(new Error('нет сети'))
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(CatalogProbe))
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.getModelGroups).toHaveBeenCalledTimes(1)

    // Сдвигаем паузу в прошлое и перерисовываем — эффект снова грузит.
    mocks.getModelGroups.mockResolvedValue({
      groups: [],
      page: { models: [], total: 0, offset: 0, limit: 500, next_offset: null },
    })
    await act(async () => {
      useProvidersStore.setState({ catalogRetryAt: Date.now() - CATALOG_RETRY_DELAY_MS })
      useProvidersStore.setState({ catalogLoaded: false })
      await Promise.resolve()
    })

    expect(mocks.getModelGroups.mock.calls.length).toBeGreaterThan(1)
  })

  it('инвалидация сбрасывает паузу (событие каталога важнее прошлой ошибки)', () => {
    useProvidersStore.setState({ catalogRetryAt: Date.now() + 60_000 })
    useProvidersStore.getState().invalidateProjectCatalog()
    expect(useProvidersStore.getState().catalogRetryAt).toBe(0)

    useProvidersStore.setState({ catalogRetryAtByProject: { p1: Date.now() + 60_000 } })
    useProvidersStore.getState().invalidateProjectCatalog('p1')
    expect(useProvidersStore.getState().catalogRetryAtByProject.p1).toBe(0)
  })
})
