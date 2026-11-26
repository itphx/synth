import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { synthApi } from './synthApi'

/**
 * Домен `settings-recovery` (`lib/api/settings-recovery.ts`, ADR-149):
 * runtime-настройки секции `recovery` (бюджет автовосстановления прерванных
 * ходов). Ценно — пути/методы/тело запроса: настройки правятся черновиком и
 * должны уходить **частичным** патчем (вложенный `crashLoop` — по полям),
 * плюс разбор `409 ENV_LOCKED` с `fields` (по ним UI блокирует контролы).
 */

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const VIEW = {
  autoResume: true,
  maxAttempts: 3,
  crashLoop: { windowMinutes: 10, maxRestarts: 3 },
  saved: null,
  defaults: {
    autoResume: true,
    maxAttempts: 3,
    crashLoop: { windowMinutes: 10, maxRestarts: 3 },
  },
  source: 'default' as const,
  sources: {
    autoResume: 'default' as const,
    maxAttempts: 'default' as const,
    'crashLoop.windowMinutes': 'default' as const,
    'crashLoop.maxRestarts': 'default' as const,
  },
  envLocked: false,
  envLockedFields: [] as string[],
  restartRequired: true,
}

describe('recoverySettingsApi — автовосстановление после рестарта (ADR-149)', () => {
  it('getRecoverySettings: GET /settings/recovery', async () => {
    fetchMock.mockResolvedValue(jsonResponse(VIEW))

    await expect(synthApi.getRecoverySettings()).resolves.toEqual(VIEW)

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/settings/recovery',
      expect.objectContaining({}),
    )
  })

  it('updateRecoverySettings: PUT с частичным патчем и вложенным crashLoop', async () => {
    const body = {
      ...VIEW,
      maxAttempts: 5,
      crashLoop: { windowMinutes: 20, maxRestarts: 3 },
      saved: { maxAttempts: 5, crashLoop: { windowMinutes: 20 } },
      source: 'runtime' as const,
    }
    fetchMock.mockResolvedValue(jsonResponse(body))

    const patch = { maxAttempts: 5, crashLoop: { windowMinutes: 20 } }
    await expect(synthApi.updateRecoverySettings(patch)).resolves.toEqual(body)

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/settings/recovery',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ maxAttempts: 5, crashLoop: { windowMinutes: 20 } }),
      }),
    )
  })

  it('resetRecoverySettings: DELETE /settings/recovery', async () => {
    fetchMock.mockResolvedValue(jsonResponse(VIEW))

    await expect(synthApi.resetRecoverySettings()).resolves.toEqual(VIEW)

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v2/settings/recovery',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('409 ENV_LOCKED: прокидывает code/status/fields для подсветки контролов', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: 'ENV_LOCKED',
            message: 'recovery: задано через переменную окружения',
            fields: ['maxAttempts', 'crashLoop.maxRestarts'],
          },
        },
        409,
      ),
    )

    await expect(synthApi.updateRecoverySettings({ maxAttempts: 9 })).rejects.toMatchObject({
      message: 'recovery: задано через переменную окружения',
      status: 409,
      code: 'ENV_LOCKED',
      fields: ['maxAttempts', 'crashLoop.maxRestarts'],
    })
  })

  it('разбор снимка: сохранённый патч, источники полей и restartRequired', async () => {
    const withSaved = {
      ...VIEW,
      autoResume: false,
      saved: { autoResume: false, crashLoop: { maxRestarts: 7 } },
      sources: { ...VIEW.sources, autoResume: 'runtime' as const },
      source: 'runtime' as const,
    }
    fetchMock.mockResolvedValue(jsonResponse(withSaved))

    const res = await synthApi.getRecoverySettings()
    expect(res.autoResume).toBe(false)
    expect(res.saved).toEqual({ autoResume: false, crashLoop: { maxRestarts: 7 } })
    expect(res.sources.autoResume).toBe('runtime')
    expect(res.source).toBe('runtime')
    expect(res.restartRequired).toBe(true)
  })

  it('старый сервер без полей: значения падают к дефолтам схемы, мусор отбрасывается', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ autoResume: 'yes', maxAttempts: 0, crashLoop: { windowMinutes: 1.5 } }))

    const res = await synthApi.getRecoverySettings()
    expect(res.autoResume).toBe(true)
    expect(res.maxAttempts).toBe(3)
    expect(res.crashLoop).toEqual({ windowMinutes: 10, maxRestarts: 3 })
    expect(res.saved).toBeNull()
    expect(res.envLockedFields).toEqual([])
  })
})
