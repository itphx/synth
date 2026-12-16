import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getProviderStats: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MemoryProviderStatsSection } from './MemoryProviderStats'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

/** Ответ `GET /memory/providers/:name/stats`. */
function providerStats(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'synth-memory',
    namespace: 'plugin:synth-memory',
    projectId: 'p1',
    facts: {
      total: 3,
      byStatus: { candidate: 0, active: 3, superseded: 0, retracted: 0 },
      byAudience: { agent: 1, shared: 2 },
      byScope: { project: 2, projects: 0, instance: 1 },
    },
    indexes: {
      total: 1,
      byState: { building: 0, ready: 1, stale: 0, failed: 0 },
      byScope: { project: 1, instance: 0 },
    },
    ...overrides,
  }
}

/** Ошибка API с машинным кодом (как приходит из `fetchJSON`). */
function apiError(code: string, status: number): Error & { code: string; status: number } {
  const err = new Error(code) as Error & { code: string; status: number }
  err.code = code
  err.status = status
  return err
}

async function renderSection(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <MemoryProviderStatsSection providerName="synth-memory" projectId="p1" />
      </I18nProvider>,
    )
  })
  // Дождаться резолва промиса из эффекта.
  await act(async () => {})
  await act(async () => {})
  return container
}

beforeEach(() => {
  mocks.getProviderStats.mockResolvedValue(providerStats())
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  vi.clearAllMocks()
})

describe('MemoryProviderStatsSection — провайдер исчез между запросами', () => {
  it('MEMORY_PROVIDER_NOT_FOUND → блок не рендерится и плашки ошибки нет', async () => {
    mocks.getProviderStats.mockRejectedValue(apiError('MEMORY_PROVIDER_NOT_FOUND', 404))
    const container = await renderSection()

    expect(container.querySelector('[data-testid="memory-stats"]')).toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-error"]')).toBeNull()
  })

  it('прочая ошибка → плашка memory-stats-error показывается', async () => {
    mocks.getProviderStats.mockRejectedValue(apiError('INTERNAL_ERROR', 500))
    const container = await renderSection()

    expect(container.querySelector('[data-testid="memory-stats-error"]')).not.toBeNull()
  })

  it('успешная загрузка → сводка отрисована', async () => {
    const container = await renderSection()

    expect(container.querySelector('[data-testid="memory-stats"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="memory-stats-error"]')).toBeNull()
  })
})
