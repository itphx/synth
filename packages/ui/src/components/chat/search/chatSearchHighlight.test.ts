/**
 * Подсветка результатов поиска: нормализация терминов (≥3 символов, lowercase,
 * без дублей), поиск вхождений по текстовым узлам DOM (case-insensitive) и
 * безопасный no-op отрисовки без CSS Custom Highlight API (jsdom).
 */
import { describe, it, expect, afterEach } from 'vitest'
import {
  clearSearchHighlights,
  findTermRanges,
  paintSearchHighlights,
  toHighlightTerms,
} from './chatSearchHighlight'

describe('toHighlightTerms', () => {
  it('оставляет термины ≥3 символов, приводит к нижнему регистру и убирает дубли', () => {
    expect(toHighlightTerms('  Hello  ab  WORLD hello ')).toEqual(['hello', 'world'])
  })

  it('пустой запрос и короткие слова → пустой список', () => {
    expect(toHighlightTerms('')).toEqual([])
    expect(toHighlightTerms('   ')).toEqual([])
    expect(toHighlightTerms('ab cd e')).toEqual([])
  })

  it('термин ровно из 3 символов проходит', () => {
    expect(toHighlightTerms('abc')).toEqual(['abc'])
  })
})

describe('findTermRanges', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('находит все вхождения без учёта регистра, в том числе в разных узлах', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>Hello <b>world</b>, hello again</p>'
    document.body.appendChild(root)

    const ranges = findTermRanges(root, ['hello'])
    expect(ranges).toHaveLength(2)
    expect(ranges.map((range) => range.toString())).toEqual(['Hello', 'hello'])
  })

  it('ищет несколько терминов и возвращает диапазоны в порядке документа', () => {
    const root = document.createElement('div')
    root.textContent = 'alpha beta alpha'
    document.body.appendChild(root)

    const ranges = findTermRanges(root, ['alpha', 'beta'])
    expect(ranges.map((range) => range.toString())).toEqual(['alpha', 'beta', 'alpha'])
  })

  it('пустой список терминов → пустой результат', () => {
    const root = document.createElement('div')
    root.textContent = 'hello'
    document.body.appendChild(root)
    expect(findTermRanges(root, [])).toEqual([])
  })

  it('не подсвечивает содержимое script/style', () => {
    const root = document.createElement('div')
    root.innerHTML = '<script>hello</script><p>hello</p>'
    document.body.appendChild(root)

    const ranges = findTermRanges(root, ['hello'])
    expect(ranges).toHaveLength(1)
    expect(ranges[0]!.startContainer.parentElement?.tagName).toBe('P')
  })
})

describe('paintSearchHighlights', () => {
  it('без CSS Custom Highlight API — no-op (не бросает)', () => {
    expect(() => paintSearchHighlights([], [])).not.toThrow()
    expect(() => clearSearchHighlights()).not.toThrow()
  })
})
