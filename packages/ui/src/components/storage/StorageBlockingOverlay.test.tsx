/**
 * Блокирующий экран недоступного хранилища (A3).
 *
 * Проверяется то, что видит человек в каждом режиме: причина, с какого времени,
 * backend, действия (проверка связи, рестарт, диагностика) и запрет мутаций.
 * Плюс приоритеты: до входа (`guest`/`checking`/`unreachable`) оверлея быть не
 * должно — там свои экраны.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  notifyMessage: vi.fn(),
  getHealth: vi.fn(),
  getStorageStatus: vi.fn(),
  restartInstance: vi.fn(),
}))

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => (
    params ? `${key}(${Object.values(params).join(',')})` : key
  ), locale: 'ru' }),
}))

vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: mocks.notifyMessage,
  useNotification: () => ({ notify: vi.fn() }),
}))
vi.mock('@/lib/api/health', () => ({ healthApi: { getHealth: mocks.getHealth } }))
vi.mock('@/lib/api/maintenance', () => ({
  maintenanceApi: { getStorageStatus: mocks.getStorageStatus, restartInstance: mocks.restartInstance },
}))

import { fetchJSON } from '@/lib/api/base'
import { useAuthStore } from '@/stores/authStore'
import { useStorageHealthStore, isStorageMutationsBlocked } from '@/stores/storageHealthStore'
import { AuthGate } from '@/components/auth/AuthGate'
import { SettingsActions } from '@/components/ui/settings/SettingsActions'
import { StorageBlockingOverlay } from './StorageBlockingOverlay'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const SINCE = '2026-01-01T10:00:00.000Z'
const mounted: Array<{ host: HTMLElement; root: Root }> = []

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(node)
  })
  await act(async () => {})
  return host
}

function byTestId(host: HTMLElement, id: string): HTMLElement | null {
  return host.querySelector(`[data-testid="${id}"]`)
}

async function click(host: HTMLElement, id: string): Promise<void> {
  const element = byTestId(host, id) as HTMLElement | null
  expect(element, `элемент ${id} не отрисован`).toBeTruthy()
  await act(async () => {
    element!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

const ADMIN_USER = { id: 'u1', username: 'admin', email: null, roles: ['ADMIN'] }

function setAdmin(isAdmin = true): void {
  useAuthStore.setState({
    authPhase: 'authenticated',
    isAuthenticated: true,
    isLoading: false,
    user: { ...ADMIN_USER, roles: isAdmin ? ['ADMIN'] : ['USER'] },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getHealth.mockResolvedValue({ status: 'healthy', version: '1', time: SINCE })
  useStorageHealthStore.getState().reset()
  setAdmin(true)
})

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  vi.unstubAllGlobals()
  useStorageHealthStore.getState().reset()
})

describe('StorageBlockingOverlay: режим unavailable', () => {
  beforeEach(() => {
    useStorageHealthStore.setState({
      state: 'unavailable',
      reason: 'connect ECONNREFUSED 127.0.0.1:5432',
      since: SINCE,
      backend: 'file-fallback',
      fallbackDir: '/var/synth/data-fallback',
      lastOkAt: '2026-01-01T09:59:00.000Z',
      recovery: false,
    })
  })

  it('показывает заголовок, причину, время и backend', async () => {
    const host = await render(<StorageBlockingOverlay />)
    const overlay = byTestId(host, 'storage-blocking-overlay')
    expect(overlay).toBeTruthy()
    expect(overlay!.getAttribute('data-storage-state')).toBe('unavailable')
    expect(host.textContent).toContain('storage.unavailable.title')
    expect(host.textContent).toContain('storage.unavailable.message')
    // Причина и метки — из снимка `/health`, не выдуманные клиентом.
    expect(byTestId(host, 'storage-field-reason')!.textContent).toContain('connect ECONNREFUSED')
    expect(byTestId(host, 'storage-field-since')!.textContent).toContain('01.01.2026')
    expect(byTestId(host, 'storage-field-backend')!.textContent).toContain('file-fallback')
    expect(byTestId(host, 'storage-field-fallback-dir')!.textContent).toContain('/var/synth/data-fallback')
    expect(byTestId(host, 'storage-field-last-ok')!.textContent).toContain('01.01.2026')
  })

  it('даёт три действия: проверка связи, рестарт (ADMIN), диагностика', async () => {
    const host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-probe')).toBeTruthy()
    expect(byTestId(host, 'storage-restart')).toBeTruthy()
    expect(byTestId(host, 'storage-diagnostics-toggle')).toBeTruthy()
    // Свернуть оверлей можно только в режиме recovery (там чтение разрешено).
    expect(byTestId(host, 'storage-recovery-continue')).toBeNull()
  })

  it('«Диагностика» показывает команды: synth doctor, журнал, docker compose ps', async () => {
    const host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-diagnostics')).toBeNull()
    await click(host, 'storage-diagnostics-toggle')
    const diagnostics = byTestId(host, 'storage-diagnostics')!
    expect(diagnostics.textContent).toContain('storage.diagnostics.doctor')
    expect(diagnostics.textContent).toContain('storage.diagnostics.logs')
    expect(diagnostics.textContent).toContain('storage.diagnostics.containers')
    // Подсказка про выход из recovery — только в самом режиме recovery.
    expect(diagnostics.textContent).not.toContain('storage.diagnostics.recovery')
  })

  it('«Проверить соединение» показывает latency и hint сервера', async () => {
    mocks.getStorageStatus.mockResolvedValue({
      status: 'degraded',
      degraded: true,
      recovery: {
        autoRecovery: false,
        restartRequired: true,
        hint: 'поднимите БД и перезапустите сервис',
        connection: { ok: false, error: 'ECONNREFUSED' },
      },
    })
    const host = await render(<StorageBlockingOverlay />)
    await click(host, 'storage-probe')

    expect(mocks.getStorageStatus).toHaveBeenCalledTimes(1)
    const result = byTestId(host, 'storage-probe-result')!
    expect(result.getAttribute('data-ok')).toBe('false')
    expect(result.textContent).toContain('ECONNREFUSED')
    expect(result.textContent).toContain('поднимите БД и перезапустите сервис')
  })

  it('«Перезапустить инстанс» требует подтверждения и сообщает о запросе', async () => {
    mocks.confirm.mockResolvedValue(true)
    mocks.restartInstance.mockResolvedValue({
      status: 'restarting',
      restartId: 'rst_1',
      mode: 'supervisor',
      startedAt: SINCE,
    })
    const host = await render(<StorageBlockingOverlay />)
    await click(host, 'storage-restart')

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.restartInstance).toHaveBeenCalledTimes(1)
    expect(mocks.notifyMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'storage.restart.requested', type: 'info' }),
    )
  })

  it('отказ от подтверждения не перезапускает инстанс', async () => {
    mocks.confirm.mockResolvedValue(false)
    const host = await render(<StorageBlockingOverlay />)
    await click(host, 'storage-restart')
    expect(mocks.restartInstance).not.toHaveBeenCalled()
  })

  it('не-ADMIN не видит кнопку рестарта (сервер ответил бы 403)', async () => {
    setAdmin(false)
    const host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-blocking-overlay')).toBeTruthy()
    expect(byTestId(host, 'storage-restart')).toBeNull()
  })

  it('мутации запрещены на уровне стора и в ките настроек', async () => {
    expect(isStorageMutationsBlocked()).toBe(true)

    const host = await render(<SettingsActions onSave={() => {}} />)
    const save = host.querySelector('button') as HTMLButtonElement
    expect(save.disabled).toBe(true)
    expect(save.getAttribute('title')).toBe('storage.blocked.tooltip')
  })
})

describe('StorageBlockingOverlay: режим recovery', () => {
  beforeEach(() => {
    useStorageHealthStore.setState({
      state: 'recovery',
      reason: 'БД недоступна',
      since: SINCE,
      backend: 'file-fallback',
      recovery: true,
    })
  })

  it('заголовок и текст — про режим восстановления, с подсказкой выхода', async () => {
    const host = await render(<StorageBlockingOverlay />)
    const overlay = byTestId(host, 'storage-blocking-overlay')!
    expect(overlay.getAttribute('data-storage-state')).toBe('recovery')
    expect(host.textContent).toContain('storage.recovery.title')
    expect(host.textContent).toContain('storage.recovery.message')

    await click(host, 'storage-diagnostics-toggle')
    expect(byTestId(host, 'storage-diagnostics')!.textContent).toContain('storage.diagnostics.recovery')
  })

  it('«Продолжить просмотр (только чтение)» сворачивает оверлей, мутации остаются запрещены', async () => {
    const host = await render(<StorageBlockingOverlay />)
    await click(host, 'storage-recovery-continue')

    expect(byTestId(host, 'storage-blocking-overlay')).toBeNull()
    expect(isStorageMutationsBlocked()).toBe(true)
    // Признак живёт в сторе: плашку read-only рисует `StorageBanners`.
    expect(useStorageHealthStore.getState().recoveryOverlayDismissed).toBe(true)
  })
})

describe('StorageBlockingOverlay: приоритеты и другие режимы', () => {
  it('disconnected — не блокирует: показан баннер, а не оверлей', async () => {
    useStorageHealthStore.setState({ state: 'disconnected', since: SINCE, reason: 'connection terminated' })
    const host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-blocking-overlay')).toBeNull()
  })

  it('ok/connecting — оверлея нет (работу не блокируем)', async () => {
    await act(async () => {
      useStorageHealthStore.setState({ state: 'ok' })
    })
    let host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-blocking-overlay')).toBeNull()

    await act(async () => {
      useStorageHealthStore.setState({ state: 'connecting' })
    })
    host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-blocking-overlay')).toBeNull()
  })

  it('guest/checking/unreachable — сначала вход, оверлей не рендерится', async () => {
    await act(async () => {
      useStorageHealthStore.setState({ state: 'unavailable', reason: 'degraded' })
    })

    for (const authPhase of ['guest', 'checking', 'unreachable'] as const) {
      await act(async () => {
        useAuthStore.setState({ authPhase, isAuthenticated: false })
      })
      const host = await render(<StorageBlockingOverlay />)
      expect(byTestId(host, 'storage-blocking-overlay'), `authPhase=${authPhase}`).toBeNull()
    }
  })

  it('внутри AuthGate оверлей рендерится вместе с приложением', async () => {
    useAuthStore.setState({ initialize: async () => {} })
    setAdmin(true)
    useStorageHealthStore.setState({ state: 'unavailable', reason: 'degraded' })

    const host = await render(
      <AuthGate>
        <div data-testid="app-content" />
      </AuthGate>,
    )
    expect(byTestId(host, 'app-content')).toBeTruthy()
    expect(byTestId(host, 'storage-blocking-overlay')).toBeTruthy()
  })
})

describe('StorageBlockingOverlay: 503 при отправке сообщения', () => {
  it('ответ 503 STORAGE_* перечитывает состояние и поднимает блокирующий экран', async () => {
    // Исходно всё в норме: экрана нет.
    useStorageHealthStore.setState({ state: 'ok' })
    const host = await render(<StorageBlockingOverlay />)
    expect(byTestId(host, 'storage-blocking-overlay')).toBeNull()

    // Сервер деградировал: отправка сообщения падает с 503, `/health` это подтверждает.
    mocks.getHealth.mockResolvedValue({
      status: 'degraded',
      version: '1',
      time: SINCE,
      storage: { degraded: true, backend: 'file-fallback', reason: 'ECONNREFUSED', since: SINCE },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ error: { code: 'STORAGE_DEGRADED_READONLY', message: 'read-only' } }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )

    await act(async () => {
      await expect(
        fetchJSON('/api/v2/sessions/s1/prompt', { method: 'POST', body: '{}' }),
      ).rejects.toThrow()
    })
    // Ждём подтверждающий refresh (он стартует из обработчика 503).
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.getHealth).toHaveBeenCalled()
    expect(useStorageHealthStore.getState().state).toBe('unavailable')
    expect(byTestId(host, 'storage-blocking-overlay')).toBeTruthy()
    expect(byTestId(host, 'storage-field-reason')!.textContent).toContain('ECONNREFUSED')
  })
})
