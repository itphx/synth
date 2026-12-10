/**
 * Boot-throttle автозапуска очередей (п.9, шаг 3).
 *
 * На старте инстанса `deps` обходит все сессии с непустой очередью и запускает
 * процессор для каждой (`llm.bootMaxConcurrentStarts`). Тест повторяет форму
 * этого цикла: N сессий-кандидатов, старт под гейтом — одновременно стартует не
 * больше лимита, стартуют все (семантика восстановления не меняется).
 */

import { describe, it, expect } from 'vitest';

import { createBootStartGate } from '../engine/llm/concurrency.js';

describe('boot-throttle автозапуска очередей', () => {
  it('N сессий с очередью при старте: в одном тике стартует не больше лимита, стартуют все', async () => {
    const sessions = Array.from({ length: 10 }, (_, index) => `s-${index + 1}`);
    // Управляемый тик — детерминированная граница «порции» стартов.
    const ticks: Array<() => void> = [];
    const gate = createBootStartGate({
      maxConcurrent: 4,
      tick: () => new Promise<void>((resolve) => ticks.push(resolve)),
    });
    const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

    const started: string[] = [];
    const loop = (async () => {
      // Форма boot-цикла: последовательный обход кандидатов, старт — под гейтом.
      for (const sessionId of sessions) {
        await gate.throttle();
        started.push(sessionId);
      }
    })();

    await flush();
    // Первый тик — ровно лимит стартов; цикл ждёт следующего тика на пятом.
    expect(started).toHaveLength(4);
    expect(gate.waiting).toBe(1);

    // Каждый следующий тик добавляет не больше лимита стартов.
    let previous = started.length;
    while (started.length < sessions.length) {
      ticks.shift()!();
      await flush();
      expect(started.length - previous).toBeLessThanOrEqual(4);
      previous = started.length;
    }

    await loop;
    // Стартуют все (семантика восстановления не меняется) и в исходном порядке.
    expect(started).toEqual(sessions);
    expect(gate.inFlight).toBe(0);
  });
});
