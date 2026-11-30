/**
 * Неблокирующие индикаторы хранилища (A3): живой обрыв БД, «сервер
 * перезапускается» и постоянная плашка read-only после сворачивания оверлея
 * recovery.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'ru' }),
}))

import { useAuthStore } from '@/stores/authStore'
import { useTransportStore } from '@/stores/transportStore'
import { useStorageHealthStore } from '@/stores/storageHealthStore'
import { StorageBanners } from './StorageBanners'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SINCE = '2026-01-01T10:00:00.000Z'
const mounted: Array<{ host: HTMLElement; root: Root }> = []

async function render(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(<StorageBanners />)
  })
  await act(async () => {})
  return host
}

function byTestId(host: HTMLElement, id: string): HTMLElement | null {
  return host.querySelector(`[data-testid="${id}"]`)
}

beforeEach(() => {
  vi.clearAllMocks()
  useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
  useTransportStore.setState({ phase: 'online' })
  useStorageHealthStore.getState().reset()
})

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  useStorageHealthStore.getState().reset()
})

describe('StorageBanners: обрыв связи с БД (disconnected)', () => {
  it('неблокирующий баннер с причиной и временем обрыва', async () => {
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE, reason: 'connection terminated' })
    const host = await render()

    const banner = byTestId(host, 'storage-banner-disconnected')
    expect(banner).toBeTruthy()
    expect(banner!.getAttribute('role')).toBe('status')
    expect(banner!.textContent).toContain('storage.disconnected.title')
    expect(banner!.textContent).toContain('storage.disconnected.message')
    expect(byTestId(host, 'storage-banner-since')!.textContent).toContain('01.01.2026')
  })

  it('время обрыва неизвестно — показывается последняя успешная связь', async () => {
    useStorageHealthStore.setState({
      state: 'disconnected',
      lastOkAt: '2026-01-01T09:59:00.000Z',
      reason: 'connection terminated',
    })
    const host = await render()
    expect(byTestId(host, 'storage-banner-last-ok')!.textContent).toContain('01.01.2026')
  })

  it('восстановление связи убирает баннер', async () => {
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE })
    const host = await render()
    expect(byTestId(host, 'storage-banner-disconnected')).toBeTruthy()

    await act(async () => {
      useStorageHealthStore.setState({ state: 'ok', since: undefined })
    })
    expect(byTestId(host, 'storage-banner-disconnected')).toBeNull()
  })
})

describe('StorageBanners: сервер перезапускается (connecting)', () => {
  it('мягкий баннер при живом транспорте', async () => {
    useStorageHealthStore.setState({ state: 'connecting' })
    const host = await render()
    const banner = byTestId(host, 'storage-banner-connecting')
    expect(banner).toBeTruthy()
    expect(banner!.textContent).toContain('storage.connecting.title')
  })

  it('при мёртвом транспорте молчит — индикацию держит ConnectionStatus', async () => {
    useTransportStore.setState({ phase: 'reconnecting' })
    useStorageHealthStore.setState({ state: 'connecting' })
    const host = await render()
    expect(byTestId(host, 'storage-banner-connecting')).toBeNull()
  })
})

describe('StorageBanners: режим восстановления (recovery)', () => {
  it('пока оверлей открыт, баннера нет (человек видит сам оверлей)', async () => {
    useStorageHealthStore.setState({ state: 'recovery', recovery: true, since: SINCE })
    const host = await render()
    expect(byTestId(host, 'storage-banner-recovery')).toBeNull()
  })

  it('после сворачивания оверлея — постоянная плашка read-only с возвратом к причине', async () => {
    useStorageHealthStore.setState({
      state: 'recovery',
      recovery: true,
      since: SINCE,
      recoveryOverlayDismissed: true,
    })
    const host = await render()

    const banner = byTestId(host, 'storage-banner-recovery')
    expect(banner).toBeTruthy()
    expect(banner!.textContent).toContain('storage.recovery.banner')

    const showReason = byTestId(host, 'storage-banner-show-reason') as HTMLButtonElement
    await act(async () => {
      showReason.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    // Признак снят — оверлей с причиной и действиями вернётся.
    expect(useStorageHealthStore.getState().recoveryOverlayDismissed).toBe(false)
  })
})

describe('StorageBanners: приоритеты', () => {
  it('до входа баннеров нет', async () => {
    useAuthStore.setState({ authPhase: 'guest', isAuthenticated: false })
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE })
    const host = await render()
    expect(host.textContent).toBe('')
  })

  it('unavailable рисует блокирующий оверлей (`AuthGate`), а не баннер', async () => {
    useStorageHealthStore.setState({ state: 'unavailable', reason: 'degraded' })
    const host = await render()
    expect(host.querySelector('[data-testid^="storage-banner"]')).toBeNull()
  })
})
