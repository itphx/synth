/**
 * `resolveNumCtx` — единое правило размера контекста (`provider.numCtx` важнее
 * окна модели из каталога).
 *
 * Зачем отдельный тест: расхождение `num_ctx` между вызовами — это не косметика,
 * а перезагрузка модели локальным раннером (Ollama) посреди хода: десятки секунд
 * на 79-ГБ весах и давление на память хоста. Инцидент: сжатие контекста уходило
 * без `num_ctx` (дефолт раннера 4096) рядом с основным ходом с окном 65536.
 */
import { describe, it, expect } from 'vitest';
import type { ProviderConfig as SharedProviderConfig } from '@itphx/synth-shared';
import { resolveNumCtx, toCoreProviderConfig } from './utils.js';

function shared(overrides: Partial<SharedProviderConfig> = {}): SharedProviderConfig {
  return {
    name: 'ollama',
    type: 'ollama',
    baseUrl: 'http://localhost:11434/api/chat',
    ...overrides,
  } as SharedProviderConfig;
}

describe('resolveNumCtx', () => {
  it('без provider.numCtx и без окна — undefined (дефолт раннера)', () => {
    expect(resolveNumCtx(shared())).toBeUndefined();
  });

  it('без provider.numCtx берёт окно модели из каталога', () => {
    expect(resolveNumCtx(shared(), 65536)).toBe(65536);
  });

  it('явный provider.numCtx приоритетнее окна модели', () => {
    expect(resolveNumCtx(shared({ numCtx: 131072 }), 65536)).toBe(131072);
  });

  it('неположительные значения игнорируются (0 — «не задано», а не окно)', () => {
    expect(resolveNumCtx(shared({ numCtx: 0 }), 0)).toBeUndefined();
    expect(resolveNumCtx(shared({ numCtx: 0 }), 65536)).toBe(65536);
  });
});

describe('toCoreProviderConfig — numCtx', () => {
  it('пробрасывает окно модели в конфиг провайдера', () => {
    const config = toCoreProviderConfig(shared(), 'nemotron-3.5-bolt:e4b', undefined, undefined, 65536);
    expect(config.numCtx).toBe(65536);
  });

  it('provider.numCtx перекрывает окно модели', () => {
    const config = toCoreProviderConfig(
      shared({ numCtx: 32768 }),
      'nemotron-3.5-bolt:e4b',
      undefined,
      undefined,
      65536,
    );
    expect(config.numCtx).toBe(32768);
  });

  it('без окна и без provider.numCtx поле не задано', () => {
    const config = toCoreProviderConfig(shared(), 'm');
    expect(config.numCtx).toBeUndefined();
  });
});
