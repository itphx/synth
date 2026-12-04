/**
 * ADR-150 × ADR-149: чтение durable-записи остановки хода — `lib/stopRecord.ts`.
 *
 * Правило «помеченная остановка не является ошибкой» живёт здесь, поэтому
 * проверяется на уровне хелпера (компонентные следствия — в
 * `components/chat/ChatTab.superseded-stop.test.tsx` и
 * `components/chat/ChatMessage.execution-stopped.test.tsx`).
 */
import { describe, it, expect } from 'vitest'
import { STOP_RECORD_TYPE, isStopRecord, isSupersededStopRecord } from './stopRecord'

const stop = (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  role: 'user',
  content: '<execution_stopped reason="provider_error">\nbody\n</execution_stopped>',
  metadata,
  ...extra,
})

describe('isStopRecord', () => {
  it('маркер ядра `metadata.type` — запись остановки', () => {
    expect(isStopRecord(stop({ type: STOP_RECORD_TYPE, reason: 'provider_error' }))).toBe(true)
  })

  it('обычная реплика и пустое значение — не запись остановки', () => {
    expect(isStopRecord(stop({}, { role: 'user' }))).toBe(false)
    expect(isStopRecord(null)).toBe(false)
    expect(isStopRecord(undefined)).toBe(false)
    expect(isStopRecord({ role: 'user', content: 'привет', metadata: null })).toBe(false)
  })
})

describe('isSupersededStopRecord', () => {
  it('метка `superseded_by_resume` на записи остановки — не ошибка', () => {
    expect(
      isSupersededStopRecord(
        stop({ type: STOP_RECORD_TYPE, reason: 'provider_error', superseded_by_resume: true }),
      ),
    ).toBe(true)
  })

  it('без метки та же запись остаётся ошибкой', () => {
    expect(
      isSupersededStopRecord(stop({ type: STOP_RECORD_TYPE, reason: 'provider_error' })),
    ).toBe(false)
  })

  it('метка на чужом сообщении не делает его остановкой', () => {
    // Метку ставит только ядро и только записи остановки; чужое сообщение с
    // тем же полем (правка JSON на диске, сторонний писатель) — не остановка.
    expect(isSupersededStopRecord({ role: 'assistant', content: 'текст', metadata: { superseded_by_resume: true } })).toBe(false)
  })
})
