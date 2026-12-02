/**
 * Разбор `Retry-After` (провайдер-слой): секунды, HTTP-date, fallback-заголовки
 * `x-ratelimit-reset-*`, мусор и отсутствие заголовка.
 *
 * Зачем это важно: значение уезжает в `RateLimitError.retryAfter` (секунды), а
 * оттуда — в `retryDelayMs` (`engine/llm-error.ts`). Ошибка разбора здесь стоит
 * дорого: 429 либо получил бы фиксированную паузу и попал в тот же лимит, либо
 * (при исключении) уронил бы обработку ответа провайдера.
 */
import { describe, it, expect } from 'vitest';
import { parseRetryAfterMs } from './retry-after.js';

function headers(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe('parseRetryAfterMs — retry-after', () => {
  it('целые секунды → мс', () => {
    expect(parseRetryAfterMs(headers({ 'retry-after': '30' }))).toBe(30_000);
    expect(parseRetryAfterMs(headers({ 'retry-after': '1' }))).toBe(1_000);
    expect(parseRetryAfterMs(headers({ 'retry-after': ' 45 ' }))).toBe(45_000);
    // Регистр имени заголовка нормализует `Headers`.
    expect(parseRetryAfterMs(headers({ 'Retry-After': '7' }))).toBe(7_000);
  });

  it('HTTP-date в будущем → дельта до now', () => {
    const future = new Date(Date.now() + 60_000).toUTCString();
    const ms = parseRetryAfterMs(headers({ 'retry-after': future }));
    expect(ms).toBeDefined();
    // Допуск на время выполнения теста, но не больше минуты.
    expect(ms!).toBeGreaterThan(50_000);
    expect(ms!).toBeLessThanOrEqual(61_000);
  });

  it('HTTP-date в прошлом → undefined (лимит уже снят)', () => {
    const past = new Date(Date.now() - 60_000).toUTCString();
    expect(parseRetryAfterMs(headers({ 'retry-after': past }))).toBeUndefined();
  });

  it('значение вне (0, 3600] секунд → undefined', () => {
    expect(parseRetryAfterMs(headers({ 'retry-after': '0' }))).toBeUndefined();
    expect(parseRetryAfterMs(headers({ 'retry-after': '7200' }))).toBeUndefined();
    // Переполнение диапазона: сутки уже не rate limit, а поломка тарифа.
    expect(parseRetryAfterMs(headers({ 'retry-after': '86400' }))).toBeUndefined();
  });

  it('мусор → undefined (исключений не бросает)', () => {
    expect(parseRetryAfterMs(headers({ 'retry-after': 'soon' }))).toBeUndefined();
    expect(parseRetryAfterMs(headers({ 'retry-after': '' }))).toBeUndefined();
    expect(parseRetryAfterMs(headers({ 'retry-after': '   ' }))).toBeUndefined();
    expect(parseRetryAfterMs(headers({ 'retry-after': '10s' }))).toBeUndefined();
  });

  it('нет заголовка → undefined', () => {
    expect(parseRetryAfterMs(headers({}))).toBeUndefined();
    expect(parseRetryAfterMs(new Headers())).toBeUndefined();
  });
});

describe('parseRetryAfterMs — fallback x-ratelimit-reset-*', () => {
  it('x-ratelimit-reset-after в секундах', () => {
    expect(parseRetryAfterMs(headers({ 'x-ratelimit-reset-after': '12' }))).toBe(12_000);
  });

  it('x-ratelimit-reset-requests в секундах', () => {
    expect(parseRetryAfterMs(headers({ 'x-ratelimit-reset-requests': '5' }))).toBe(5_000);
  });

  it('retry-after приоритетнее fallback-заголовков', () => {
    expect(parseRetryAfterMs(headers({
      'retry-after': '30',
      'x-ratelimit-reset-after': '12',
    }))).toBe(30_000);
  });

  it('неразобранный retry-after не отменяет fallback', () => {
    expect(parseRetryAfterMs(headers({
      'retry-after': 'soon',
      'x-ratelimit-reset-after': '12',
    }))).toBe(12_000);
  });

  it('duration-строка шлюза (6m0s) и мусор не разбираются', () => {
    expect(parseRetryAfterMs(headers({ 'x-ratelimit-reset-requests': '6m0s' }))).toBeUndefined();
    expect(parseRetryAfterMs(headers({ 'x-ratelimit-reset-after': 'much' }))).toBeUndefined();
    expect(parseRetryAfterMs(headers({ 'x-ratelimit-reset-after': '0' }))).toBeUndefined();
  });
});
