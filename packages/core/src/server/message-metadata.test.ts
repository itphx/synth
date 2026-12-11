import { describe, it, expect } from 'vitest'
import { SERVER_OWNED_MESSAGE_METADATA, stripServerOwnedMetadata } from './message-metadata.js'

describe('stripServerOwnedMetadata: клиент не управляет серверными флагами', () => {
  it('вычищает `resumed` (обход бюджета и захвата очереди)', () => {
    const out = stripServerOwnedMetadata({ resumed: true, keep_me: 'ok', n: 1 })
    expect(out).toEqual({ keep_me: 'ok', n: 1 })
    expect('resumed' in out).toBe(false)
  })

  it('оставляет обычные клиентские поля как есть', () => {
    const input = { context_override: true, snippetExpansions: [], note: 'x' }
    expect(stripServerOwnedMetadata(input)).toEqual(input)
  })

  it('не мутирует входной объект (клиентский body живёт дальше в обработчике)', () => {
    const input = { resumed: true, a: 1 }
    stripServerOwnedMetadata(input)
    expect(input.resumed).toBe(true)
  })

  it('не-объект даёт пустой объект, а не падение', () => {
    expect(stripServerOwnedMetadata(undefined)).toEqual({})
    expect(stripServerOwnedMetadata(null)).toEqual({})
    expect(stripServerOwnedMetadata('resumed')).toEqual({})
    expect(stripServerOwnedMetadata([{ resumed: true }])).toEqual({})
  })

  it('список серверных ключей — единственное место знания', () => {
    // Новый серверный флаг добавляется сюда, а не в обработчик приёма.
    expect([...SERVER_OWNED_MESSAGE_METADATA]).toEqual(['resumed'])
  })
})
