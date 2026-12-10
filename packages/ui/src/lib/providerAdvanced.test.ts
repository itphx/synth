import { describe, it, expect } from 'vitest'

import type { ProviderInfo } from './api/providers'
import {
  advancedDraftFromProvider,
  advancedIssueMessage,
  buildAdvancedPayload,
  emptyAdvancedDraft,
  formatBytes,
  isAdvancedDraftChanged,
  looksLikeJson,
  parseExtraBodyValue,
  utf8ByteLength,
  validateAdvancedDraft,
  type AdvancedDraft,
} from './providerAdvanced'

/**
 * Расширенные параметры провайдера (`keep_alive`/`concurrency`/`extra_body`).
 *
 * Ценно: правила клиентской валидации должны совпадать с серверными
 * (`packages/core/src/server/routes/providers.ts`) — иначе форма пропускает то,
 * что сервер отвергает (`400 VALIDATION_ERROR` без указания строки), либо
 * блокирует валидное. Плюс семантика payload: «не трогал → не отправляю»,
 * «очистил → явный `null`».
 */

const draft = (patch: Partial<AdvancedDraft> = {}): AdvancedDraft => ({
  ...emptyAdvancedDraft(),
  ...patch,
})

describe('parseExtraBodyValue — JSON только когда значение на него похоже', () => {
  it.each([
    ['40', 40],
    ['-1.5', -1.5],
    ['true', true],
    ['null', null],
    ['{"a":1}', { a: 1 }],
    ['[1,2]', [1, 2]],
  ])('%s → JSON-значение', (text, expected) => {
    expect(parseExtraBodyValue(text)).toEqual({ ok: true, value: expected })
  })

  it('обычный текст остаётся строкой', () => {
    expect(parseExtraBodyValue('END')).toEqual({ ok: true, value: 'END' })
    expect(parseExtraBodyValue('')).toEqual({ ok: true, value: '' })
    // «NaN» не начинается как JSON — это строка, а не ошибка.
    expect(parseExtraBodyValue('NaN')).toEqual({ ok: true, value: 'NaN' })
  })

  it('похоже на JSON, но не разбирается — ошибка', () => {
    expect(parseExtraBodyValue('{oops}')).toEqual({ ok: false })
    expect(parseExtraBodyValue('[1,')).toEqual({ ok: false })
  })

  it('looksLikeJson: границы детекта', () => {
    expect(looksLikeJson(' { } ')).toBe(true)
    expect(looksLikeJson('true')).toBe(true)
    expect(looksLikeJson('truex')).toBe(false)
    expect(looksLikeJson('seed')).toBe(false)
  })
})

describe('validateAdvancedDraft — паритет с серверными правилами', () => {
  it('пустой черновик валиден', () => {
    expect(validateAdvancedDraft(emptyAdvancedDraft())).toEqual([])
  })

  it('keep_alive: строка ≤ 32 символов или целое −1..86400', () => {
    expect(validateAdvancedDraft(draft({ keepAlive: '30m' }))).toEqual([])
    expect(validateAdvancedDraft(draft({ keepAlive: '-1' }))).toEqual([])
    expect(validateAdvancedDraft(draft({ keepAlive: '86400' }))).toEqual([])
    expect(validateAdvancedDraft(draft({ keepAlive: '86401' }))).toEqual([
      { field: 'keepAlive', code: 'keepAliveInvalid' },
    ])
    expect(validateAdvancedDraft(draft({ keepAlive: 'x'.repeat(33) }))).toEqual([
      { field: 'keepAlive', code: 'keepAliveInvalid' },
    ])
  })

  it('concurrency: целое 1..64, 0 и пусто — без ограничения', () => {
    expect(validateAdvancedDraft(draft({ concurrency: '1' }))).toEqual([])
    expect(validateAdvancedDraft(draft({ concurrency: '64' }))).toEqual([])
    expect(validateAdvancedDraft(draft({ concurrency: '0' }))).toEqual([])
    expect(validateAdvancedDraft(draft({ concurrency: '65' }))).toEqual([
      { field: 'concurrency', code: 'concurrencyInvalid' },
    ])
    expect(validateAdvancedDraft(draft({ concurrency: '2.5' }))).toEqual([
      { field: 'concurrency', code: 'concurrencyInvalid' },
    ])
  })

  it('extra_body: зарезервированные ключи, пустой ключ, дубликат, глубина, размер', () => {
    expect(
      validateAdvancedDraft(draft({ extraBody: [{ key: 'messages', value: 'x' }] })),
    ).toEqual([{ field: 'extraBody', code: 'forbiddenKey', key: 'messages' }])

    expect(
      validateAdvancedDraft(draft({ extraBody: [{ key: '', value: 'x' }] })),
    ).toEqual([{ field: 'extraBody', code: 'emptyKey', key: '1' }])

    expect(
      validateAdvancedDraft(draft({
        extraBody: [{ key: 'seed', value: '1' }, { key: 'seed', value: '2' }],
      })),
    ).toEqual([{ field: 'extraBody', code: 'duplicateKey', key: 'seed' }])

    // Глубина: объект внутри объекта — уже 3 уровня, сервер такое не примет.
    expect(
      validateAdvancedDraft(draft({ extraBody: [{ key: 'a', value: '{"b":{"c":1}}' }] })),
    ).toEqual([{ field: 'extraBody', code: 'badValue', key: 'a' }])
    // Объект с примитивами (2 уровня) — допустим.
    expect(
      validateAdvancedDraft(draft({ extraBody: [{ key: 'a', value: '{"b":1,"c":[1,2]}' }] })),
    ).toEqual([])

    const big = validateAdvancedDraft(
      draft({ extraBody: [{ key: 'seed', value: `"${'x'.repeat(5000)}"` }] }),
    )
    expect(big).toHaveLength(1)
    expect(big[0]).toMatchObject({ field: 'extraBody', code: 'tooLarge' })
  })

  it('незаполненная строка редактора — не поле и не ошибка', () => {
    expect(validateAdvancedDraft(draft({ extraBody: [{ key: '  ', value: '' }] }))).toEqual([])
  })
})

describe('buildAdvancedPayload — только изменённые поля', () => {
  it('ничего не меняли — тело пустое', () => {
    const initial = draft({ keepAlive: '30m', concurrency: '4', extraBody: [{ key: 'top_k', value: '40' }] })
    expect(buildAdvancedPayload(initial, initial).payload).toEqual({})
  })

  it('изменённые значения уходят snake_case, снятие — null', () => {
    const initial = draft({ keepAlive: '30m', concurrency: '4' })
    expect(buildAdvancedPayload(draft({ keepAlive: '1h', concurrency: '8' }), initial).payload).toEqual({
      keep_alive: '1h',
      concurrency: 8,
    })
    expect(buildAdvancedPayload(draft(), initial).payload).toEqual({
      keep_alive: null,
      concurrency: null,
    })
  })

  it('числовое keep_alive отправляется числом, а не строкой', () => {
    expect(buildAdvancedPayload(draft({ keepAlive: '-1' }), emptyAdvancedDraft()).payload).toEqual({
      keep_alive: -1,
    })
  })

  it('extra_body: набор → объект, очистка → null', () => {
    const initial = draft({ extraBody: [{ key: 'top_k', value: '40' }] })
    expect(buildAdvancedPayload(draft(), initial).payload).toEqual({ extra_body: null })
    expect(
      buildAdvancedPayload(
        draft({ extraBody: [{ key: 'top_k', value: '40' }, { key: 'seed', value: '7' }] }),
        initial,
      ).payload,
    ).toEqual({ extra_body: { top_k: 40, seed: 7 } })
  })

  it('невалидный черновик: поля не уходят, проблема возвращается', () => {
    const result = buildAdvancedPayload(
      draft({ keepAlive: 'x'.repeat(40), extraBody: [{ key: 'model', value: 'x' }] }),
      emptyAdvancedDraft(),
    )
    expect(result.payload).toEqual({})
    expect(result.issues).toContainEqual({ field: 'keepAlive', code: 'keepAliveInvalid' })
    expect(result.issues).toContainEqual({ field: 'extraBody', code: 'forbiddenKey', key: 'model' })
  })

  it('isAdvancedDraftChanged: нормализация, а не сырой текст', () => {
    const initial = draft({ keepAlive: '30m' })
    expect(isAdvancedDraftChanged(draft({ keepAlive: ' 30m ' }), initial)).toBe(false)
    expect(isAdvancedDraftChanged(draft({ keepAlive: '1h' }), initial)).toBe(true)
    expect(isAdvancedDraftChanged(draft(), initial)).toBe(true)
  })
})

describe('advancedDraftFromProvider — форма показывает фактические значения', () => {
  const base: ProviderInfo = {
    name: 'local',
    type: 'ollama',
    icon: '',
    url: 'http://127.0.0.1:11434',
    model: 'qwen2.5:7b',
    enabled: true,
  }

  it('сохранённые значения раскрываются строками', () => {
    expect(
      advancedDraftFromProvider({ ...base, keepAlive: -1, concurrency: 4, extraBody: { top_k: 40, stop: ['END'] } }),
    ).toEqual({
      keepAlive: '-1',
      concurrency: '4',
      extraBody: [
        { key: 'top_k', value: '40' },
        { key: 'stop', value: '["END"]' },
      ],
    })
  })

  it('новая сущность — пустой черновик', () => {
    expect(advancedDraftFromProvider()).toEqual(emptyAdvancedDraft())
  })
})

describe('advancedIssueMessage — перевод кодов в ключи словаря', () => {
  it('параметры берутся из границ контракта', () => {
    expect(advancedIssueMessage({ field: 'keepAlive', code: 'keepAliveInvalid' })).toEqual({
      key: 'admin.providers.advanced.keepAliveInvalid',
      params: { maxLength: 32, minSeconds: -1, maxSeconds: 86_400 },
    })
    expect(advancedIssueMessage({ field: 'concurrency', code: 'concurrencyInvalid' })).toEqual({
      key: 'admin.providers.advanced.concurrencyInvalid',
      params: { min: 1, max: 64 },
    })
    expect(advancedIssueMessage({ field: 'extraBody', code: 'tooLarge', bytes: 5000 })).toEqual({
      key: 'admin.providers.advanced.extraBodyTooLarge',
      params: { bytes: 5000, limit: 4096 },
    })
  })
})

describe('formatBytes / utf8ByteLength — вспомогательные', () => {
  it('formatBytes: единицы и пустое значение', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(4 * 1024 ** 3)).toBe('4 GB')
    expect(formatBytes(Number.NaN)).toBe('—')
    expect(formatBytes(-1)).toBe('—')
  })

  it('utf8ByteLength считает байты, а не символы', () => {
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('ёж')).toBe(4)
    expect(utf8ByteLength('🙂')).toBe(4)
    // Совпадает с пределом сервера (`Buffer.byteLength(..., 'utf8')`).
    expect(utf8ByteLength('{"a":"ё"}')).toBe(Buffer.byteLength('{"a":"ё"}', 'utf8'))
  })
})
