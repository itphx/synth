import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

import { useHybridStore } from '@/stores/hybridStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useTransportStore } from '@/stores/transportStore'
import { useAuthStore } from '@/stores/authStore'
import { useStorageHealthStore } from '@/stores/storageHealthStore'
import { HybridOfflineBanner } from './HybridOfflineBanner'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { host: HTMLElement; root: Root }[] = []

async function renderBanner(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(<HybridOfflineBanner />)
  })
  return host
}

beforeEach(() => {
  useHybridStore.setState({ enabled: false, connected: false, remoteDegraded: false })
  useSessionsStore.setState({ stale: false })
  useProjectsStore.setState({ stale: false })
  useTransportStore.setState({ phase: 'online' })
  useAuthStore.setState({ authPhase: 'authenticated', isAuthenticated: true })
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
})

describe('HybridOfflineBanner: один баннер с ConnectionStatus', () => {
  it('гибрид offline + связь online → баннер есть', async () => {
    useHybridStore.setState({ enabled: true, connected: false })
    useTransportStore.setState({ phase: 'online' })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeTruthy()
    expect(host.textContent).toContain('hybrid.offlineBanner')
  })

  it('гибрид offline + phase reconnecting → баннера нет (рисует ConnectionStatus)', async () => {
    useHybridStore.setState({ enabled: true, connected: false })
    useTransportStore.setState({ phase: 'reconnecting' })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(host.textContent).not.toContain('hybrid.offlineBanner')
  })

  it('гибрид выключен → баннера нет', async () => {
    useHybridStore.setState({ enabled: false, connected: false })
    useTransportStore.setState({ phase: 'online' })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('remoteDegraded (списки ответили remote_offline) → баннер есть и при connected', async () => {
    useHybridStore.setState({ enabled: true, connected: true, remoteDegraded: true })
    useTransportStore.setState({ phase: 'online' })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeTruthy()
    expect(host.textContent).toContain('hybrid.offlineBanner')
  })

  it('stale в сторах → дополнительная строка hybrid.staleList', async () => {
    useHybridStore.setState({ enabled: true, connected: true, remoteDegraded: true })
    useSessionsStore.setState({ stale: true })
    useTransportStore.setState({ phase: 'online' })

    const host = await renderBanner()

    expect(host.querySelector('[data-testid="hybrid-stale-list"]')).toBeTruthy()
    expect(host.textContent).toContain('hybrid.staleList')
  })

  it('без stale — строки hybrid.staleList нет', async () => {
    useHybridStore.setState({ enabled: true, connected: true, remoteDegraded: true })
    useTransportStore.setState({ phase: 'online' })

    const host = await renderBanner()

    expect(host.querySelector('[data-testid="hybrid-stale-list"]')).toBeNull()
    expect(host.textContent).not.toContain('hybrid.staleList')
  })

  it('remoteDegraded + phase reconnecting → баннера нет (рисует ConnectionStatus)', async () => {
    useHybridStore.setState({ enabled: true, connected: true, remoteDegraded: true })
    useTransportStore.setState({ phase: 'reconnecting' })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('общий вид: та же жёлтая карточка со скруглением и слой размытия', async () => {
    useHybridStore.setState({ enabled: true, connected: true, remoteDegraded: true })
    useSessionsStore.setState({ stale: true })
    useTransportStore.setState({ phase: 'online' })

    const host = await renderBanner()

    const card = host.querySelector('[data-testid="hybrid-offline-banner"]') as HTMLElement
    expect(card).toBeTruthy()
    expect(card.getAttribute('role')).toBe('status')
    expect(card.className).toContain('border-status-warning/20')
    expect(card.className).toContain('text-status-warning')
    expect(card.className).toContain('rounded-2xl')
    // Жёлтый тинт — отдельным слоем поверх непрозрачной основы `bg-card`.
    expect(card.querySelector('[class*="bg-status-warning/"]')).toBeTruthy()
    // Подложка размытия фонового содержимого — вне карточки, но в том же дереве.
    expect(host.querySelector('[class*="backdrop-blur"]')).toBeTruthy()
    // Строка stale лежит в `meta` карточки, а не отдельной полосой.
    expect(card.querySelector('[data-testid="hybrid-stale-list"]')!.textContent).toContain('hybrid.staleList')
  })

  it('виден storage-баннер (connecting) → hybrid-баннер не рендерится', async () => {
    // Взаимоисключение центрированных карточек: приоритет у storage-баннера.
    useHybridStore.setState({ enabled: true, connected: false })
    useTransportStore.setState({ phase: 'online' })
    useStorageHealthStore.setState({ state: 'connecting' })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(host.querySelector('[data-testid="hybrid-offline-banner"]')).toBeNull()
  })

  it('виден storage-баннер (recovery) → hybrid-баннер не рендерится', async () => {
    useHybridStore.setState({ enabled: true, connected: true, remoteDegraded: true })
    useTransportStore.setState({ phase: 'online' })
    useStorageHealthStore.setState({ state: 'recovery', recovery: true, recoveryOverlayDismissed: true })

    const host = await renderBanner()

    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(host.querySelector('[data-testid="hybrid-offline-banner"]')).toBeNull()
  })
})
