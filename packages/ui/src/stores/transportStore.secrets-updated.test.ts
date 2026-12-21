import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * Событие шины `secrets.updated` (слой секретов vault изменился, ADR-151/PROP-145).
 *
 * Баг: «секрет, созданный/отозванный/повёрнутый другим пользователем или агентом
 * в чате, виден на панели "Секреты" только после перезагрузки страницы». Событие
 * публикуется в **инстансный** канал шины (у vault нет сессии), поэтому диспетчер
 * обязан обработать его раньше проверки `sid` — иначе `sessionId` события
 * (`'instance'`/пусто/чужой) отбрасывал бы его до стора.
 */
vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getSecrets: vi.fn(),
    getSecretsStatus: vi.fn(),
    getSession: vi.fn().mockResolvedValue({ id: 's1', messages: [] }),
    getProjects: vi.fn().mockResolvedValue([]),
    getProjectsPage: vi.fn().mockResolvedValue({
      projects: [],
      total: 0,
      offset: 0,
      limit: 100,
      next_offset: null,
    }),
  },
}))

vi.mock('@/hooks/useNotification', () => ({
  notifyMessage: vi.fn(),
}))

import { createDispatcher } from './transportStore'
import { useSecretsStore } from './secretsStore'
import type { WSEvent } from '@/lib/api/transport'

const dispatch = createDispatcher()

function makeEvent(type: string, data: Record<string, unknown>, sessionId?: string): WSEvent {
  return { type, ...(sessionId ? { session_id: sessionId } : {}), data } as WSEvent
}

describe('transportStore dispatcher: secrets.updated', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useSecretsStore.setState({ revision: 0 })
  })

  it('без sessionId: поднимает revision в сторе секретов', () => {
    dispatch(makeEvent('secrets.updated', { action: 'create', scope: 'instance' }))

    expect(useSecretsStore.getState().revision).toBe(1)
  })

  it('инстансный канал (`session_id: "instance"`) обрабатывается так же', () => {
    dispatch(makeEvent('secrets.updated', { action: 'revoke', scope: 'project', projectId: 'p1' }, 'instance'))

    expect(useSecretsStore.getState().revision).toBe(1)
  })

  it('чужой sessionId не мешает обработке (событие — не сессионное)', () => {
    dispatch(makeEvent('secrets.updated', { action: 'delete' }, 'some-other-session'))

    expect(useSecretsStore.getState().revision).toBe(1)
  })

  it('каждое событие — новый тик (панель перечитывает списки по revision)', () => {
    dispatch(makeEvent('secrets.updated', { action: 'create' }, 'instance'))
    dispatch(makeEvent('secrets.updated', { action: 'rotate', secretId: 'sec_1' }, 'instance'))

    expect(useSecretsStore.getState().revision).toBe(2)
  })
})
