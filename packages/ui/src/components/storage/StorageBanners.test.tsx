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
import { StorageBanners, selectStorageBanner } from './StorageBanners'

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

  it('общий вид: та же жёлтая карточка со скруглением и слой размытия', async () => {
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE })
    const host = await render()

    const banner = byTestId(host, 'storage-banner-disconnected')!
    expect(banner.className).toContain('border-status-warning/20')
    expect(banner.className).toContain('text-status-warning')
    expect(banner.className).toContain('rounded-2xl')
    // Жёлтый тинт — отдельным слоем поверх непрозрачной основы `bg-card`.
    expect(banner.querySelector('[class*="bg-status-warning/"]')).toBeTruthy()
    expect(host.querySelector('[class*="backdrop-blur"]')).toBeTruthy()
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
    expect(banner!.textContent).toContain('storage.connecting.message')
  })

  it('общий вид: та же жёлтая карточка со скруглением и слой размытия', async () => {
    useStorageHealthStore.setState({ state: 'connecting' })
    const host = await render()

    const banner = byTestId(host, 'storage-banner-connecting')!
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.className).toContain('border-status-warning/20')
    expect(banner.className).toContain('text-status-warning')
    expect(banner.className).toContain('rounded-2xl')
    // Жёлтый тинт — отдельным слоем поверх непрозрачной основы `bg-card`.
    expect(banner.querySelector('[class*="bg-status-warning/"]')).toBeTruthy()
    expect(host.querySelector('[class*="backdrop-blur"]')).toBeTruthy()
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

  it('общий вид: та же жёлтая карточка со скруглением и слой размытия', async () => {
    useStorageHealthStore.setState({
      state: 'recovery',
      recovery: true,
      since: SINCE,
      recoveryOverlayDismissed: true,
    })
    const host = await render()

    const banner = byTestId(host, 'storage-banner-recovery')!
    expect(banner.getAttribute('role')).toBe('status')
    expect(banner.className).toContain('border-status-warning/20')
    expect(banner.className).toContain('text-status-warning')
    expect(banner.className).toContain('rounded-2xl')
    expect(banner.querySelector('[class*="bg-status-warning/"]')).toBeTruthy()
    expect(host.querySelector('[class*="backdrop-blur"]')).toBeTruthy()
    expect(byTestId(host, 'storage-banner-since')!.textContent).toContain('01.01.2026')
  })
})

describe('StorageBanners: приоритеты', () => {
  it('баннер связи виден (не-online ≥ 15 с) — disconnected не рендерится', async () => {
    // Оба баннера — центрированные плавающие карточки, накладываться не должны:
    // приоритет у потери связи с сервером.
    useTransportStore.setState({ phase: 'reconnecting', phaseSince: Date.now() - 20_000 })
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE })
    const host = await render()
    expect(byTestId(host, 'storage-banner-disconnected')).toBeNull()
  })

  it('баннер связи виден — recovery не рендерится (state может пережить потерю связи)', async () => {
    useTransportStore.setState({ phase: 'reconnecting', phaseSince: Date.now() - 20_000 })
    useStorageHealthStore.setState({
      state: 'recovery',
      recovery: true,
      since: SINCE,
      recoveryOverlayDismissed: true,
    })
    const host = await render()
    expect(byTestId(host, 'storage-banner-recovery')).toBeNull()
  })

  it('обрыв короче 15 с — disconnected ещё рендерится (баннер связи молчит)', async () => {
    useTransportStore.setState({ phase: 'reconnecting', phaseSince: Date.now() })
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE })
    const host = await render()
    expect(byTestId(host, 'storage-banner-disconnected')).toBeTruthy()
  })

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

describe('selectStorageBanner: единое правило видимости', () => {
  const base = {
    authPhase: 'authenticated' as const,
    phase: 'online' as const,
    state: 'ok' as const,
    recoveryOverlayDismissed: false,
    connectionBannerVisible: false,
  }

  it('баннер связи подавляет disconnected и recovery, но не ломает connecting', () => {
    expect(
      selectStorageBanner({ ...base, state: 'disconnected', connectionBannerVisible: true }),
    ).toBeNull()
    expect(
      selectStorageBanner({
        ...base,
        state: 'recovery',
        recoveryOverlayDismissed: true,
        connectionBannerVisible: true,
      }),
    ).toBeNull()
    expect(selectStorageBanner({ ...base, state: 'connecting' })).toBe('connecting')
  })

  it('до входа — ничего, connecting требует живого транспорта, recovery — свёрнутого оверлея', () => {
    expect(selectStorageBanner({ ...base, authPhase: 'guest', state: 'disconnected' })).toBeNull()
    expect(selectStorageBanner({ ...base, state: 'connecting', phase: 'reconnecting' })).toBeNull()
    expect(selectStorageBanner({ ...base, state: 'recovery' })).toBeNull()
    expect(
      selectStorageBanner({ ...base, state: 'recovery', recoveryOverlayDismissed: true }),
    ).toBe('recovery')
  })
})
