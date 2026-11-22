/**
 * Санитайз тела ошибки провайдера (`providers/error-body.ts`).
 *
 * Тело ответа уходит в три места (история/`last_error`, конверт
 * `execution_stopped`, плашка UI) — разметка HTML в нём недопустима: `<` из
 * тела мог разорвать XML-конверт, а теги бессмысленны в контексте модели.
 */
import { describe, it, expect } from 'vitest';
import { sanitizeProviderErrorBody } from './error-body.js';

/** Реальный ответ MiniMax через CDN Akamai (HTTP 504), как он пришёл в историю. */
const AKAMAI_504 = "<HTML><HEAD><TITLE>Error</TITLE></HEAD><BODY>An error occurred while "
  + 'processing your request.<p> Reference #&#32;&#35;98&#46;45911102&#46;1795375072&#46;10e65a86'
  + '</BODY></HTML>';

/** Тот же текст внутри сообщения провайдера — как он лежал в истории. */
const ANTHROPIC_504 = `Anthropic API error 504: ${AKAMAI_504}`;

describe('sanitizeProviderErrorBody — HTML-тело шлюза', () => {
  it('снимает теги и раскрывает числовые entity (реальная страница Akamai)', () => {
    const clean = sanitizeProviderErrorBody(ANTHROPIC_504);

    expect(clean).not.toContain('<');
    expect(clean).not.toContain('>');
    expect(clean).not.toContain('&#');
    expect(clean).not.toContain('HTML');
    // Reference-id провайдера сохранён (по нему ищут запрос в поддержке):
    // `&#35;`/`&#46;` раскрыты, сам id на месте.
    expect(clean).toContain('Reference # #98.45911102.1795375072.10e65a86');
    // Осмысленный текст ошибки тоже на месте.
    expect(clean).toContain('An error occurred while processing your request');
  });

  it('схлопывает пробельные серии в один пробел', () => {
    expect(sanitizeProviderErrorBody('a\n\n\t b   c')).toBe('a b c');
    expect(sanitizeProviderErrorBody('  leading and trailing  ')).toBe('leading and trailing');
  });

  it('раскрывает базовые именованные entity', () => {
    expect(sanitizeProviderErrorBody('&amp; &lt; &gt; &quot; &apos;')).toBe('& " \'');
    expect(sanitizeProviderErrorBody('a&nbsp;b')).toBe('a b');
  });

  it('hex-entity и entity, собирающие тег, не оставляют разметку', () => {
    // `&#x41;` → `A`; `&lt;/execution_stopped&gt;` не должен дожить до конверта.
    expect(sanitizeProviderErrorBody('&#x41;BC')).toBe('ABC');
    const withEnvelope = sanitizeProviderErrorBody('oops &lt;/execution_stopped&gt; tail');
    expect(withEnvelope).toBe('oops tail');
  });

  it('неизвестная entity остаётся как была (не теряем данные)', () => {
    expect(sanitizeProviderErrorBody('unknown &foo; entity')).toBe('unknown &foo; entity');
  });

  it('чистый текст не меняется', () => {
    expect(sanitizeProviderErrorBody('502 Bad Gateway')).toBe('502 Bad Gateway');
  });
});

describe('sanitizeProviderErrorBody — границы и пустые входы', () => {
  it('пустая строка на входе — пустая на выходе', () => {
    expect(sanitizeProviderErrorBody('')).toBe('');
  });

  it('не строка/undefined — пустая строка, без исключения', () => {
    expect(sanitizeProviderErrorBody(undefined as unknown as string)).toBe('');
    expect(sanitizeProviderErrorBody(null as unknown as string)).toBe('');
    expect(sanitizeProviderErrorBody({} as unknown as string)).toBe('');
  });

  it('тело из одной разметки после очистки пустое', () => {
    expect(sanitizeProviderErrorBody('<HTML><BODY></BODY></HTML>')).toBe('');
  });

  it('длинное тело режется по лимиту и получает многоточие', () => {
    const long = `HTTP 504 ${'x'.repeat(4000)}`;
    const clean = sanitizeProviderErrorBody(long);

    expect(clean.length).toBeLessThanOrEqual(501);
    expect(clean.endsWith('…')).toBe(true);
    expect(clean.startsWith('HTTP 504')).toBe(true);
  });

  it('режет по границе слова, а не посередине токена', () => {
    const text = `${'a'.repeat(80)} ${'b'.repeat(80)} ${'c'.repeat(80)}`;
    const clean = sanitizeProviderErrorBody(text, 200);

    // Последнее слово не разорвано: режем по пробелу перед ним.
    expect(clean).toBe(`${'a'.repeat(80)} ${'b'.repeat(80)}…`);
  });

  it('лимит соблюдается и для тела без пробелов', () => {
    const clean = sanitizeProviderErrorBody('z'.repeat(1000), 50);

    expect(clean).toBe(`${'z'.repeat(50)}…`);
  });

  it('свой лимит (2000 для конверта остановки) уважается', () => {
    const clean = sanitizeProviderErrorBody('w'.repeat(5000), 2000);

    expect(clean.length).toBe(2001);
  });
});
