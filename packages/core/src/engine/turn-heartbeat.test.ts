/**
 * Heartbeat хода (ADR-118 §5, addendum «живость хода»).
 *
 * Контракт: `startTurnHeartbeat` публикует сигнал **только при тишине** в
 * канале, не дольше `maxMs`, `stop()` идемпотентен и гасит таймер. Проверяется
 * именно поведение таймера (fake timers), а не факт существования функции:
 * ошибка в этих трёх правилах даёт либо проглоченный зависший ход, либо
 * вечный «живой» индикатор — оба регресса уже были в истории.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  startTurnHeartbeat,
  TOOL_PROGRESS_INTERVAL_MS,
  TURN_HEARTBEAT_INTERVAL_MS,
  TURN_HEARTBEAT_MAX_MS,
} from './turn-heartbeat.js';

const T0 = new Date('2026-11-20T10:00:00.000Z').getTime();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('turn-heartbeat — константы', () => {
  it('такт heartbeat\'а хода — 20 с, предел жизни — 1 час, такт вызова — тот же', () => {
    expect(TURN_HEARTBEAT_INTERVAL_MS).toBe(20_000);
    expect(TURN_HEARTBEAT_MAX_MS).toBe(3_600_000);
    expect(TOOL_PROGRESS_INTERVAL_MS).toBe(TURN_HEARTBEAT_INTERVAL_MS);
  });
});

describe('turn-heartbeat — публикация при тишине', () => {
  it('тишина: публикует раз в интервал', () => {
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({ publish, isQuiet: () => true });

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS - 1);
    expect(publish).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(publish).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS);
    expect(publish).toHaveBeenCalledTimes(2);

    heartbeat.stop();
  });

  it('события идут: не публикует ничего', () => {
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({ publish, isQuiet: () => false });

    // Десять тактов — канал шумит, сигнал не нужен.
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 10);
    expect(publish).not.toHaveBeenCalled();

    heartbeat.stop();
  });

  it('тишина возвращается: публикация возобновляется', () => {
    let quiet = false;
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({ publish, isQuiet: () => quiet });

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 2);
    expect(publish).not.toHaveBeenCalled();

    quiet = true;
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS);
    expect(publish).toHaveBeenCalledTimes(1);

    heartbeat.stop();
  });

  it('ошибка публикации глушится (heartbeat — наблюдение, а не работа хода)', () => {
    const publish = vi.fn(() => {
      throw new Error('канал упал');
    });
    const heartbeat = startTurnHeartbeat({ publish, isQuiet: () => true });

    // Не бросает наружу и продолжает работать.
    expect(() => vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS)).not.toThrow();
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS);
    expect(publish).toHaveBeenCalledTimes(2);

    heartbeat.stop();
  });
});

describe('turn-heartbeat — остановка', () => {
  it('stop() идемпотентен и гасит таймер (утечки интервалов нет)', () => {
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({ publish, isQuiet: () => true });

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS);
    expect(publish).toHaveBeenCalledTimes(1);

    heartbeat.stop();
    // Повторный вызов не падает и не «оживляет» таймер.
    expect(() => heartbeat.stop()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 10);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('stop() до первого такта: публикаций нет вовсе', () => {
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({ publish, isQuiet: () => true });
    heartbeat.stop();

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 5);
    expect(publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('turn-heartbeat — жёсткий предел maxMs', () => {
  it('после maxMs замолкает и снимает таймер сам', () => {
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({
      publish,
      isQuiet: () => true,
      maxMs: TURN_HEARTBEAT_INTERVAL_MS * 3,
    });

    // Два такта — предел не достигнут (20 с, 40 с).
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 2);
    expect(publish).toHaveBeenCalledTimes(2);

    // Третий такт приходится ровно на maxMs (`now - startedAt >= maxMs`) —
    // это уже предел: замолкаем и гасим таймер.
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);

    // Дальше тишина: патологически зависший ход больше не «живёт».
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 10);
    expect(publish).toHaveBeenCalledTimes(2);
    // stop() после самогашения безопасен.
    expect(() => heartbeat.stop()).not.toThrow();
  });

  it('по умолчанию предел — TURN_HEARTBEAT_MAX_MS, а не бесконечность', () => {
    const publish = vi.fn();
    startTurnHeartbeat({ publish, isQuiet: () => true });

    // За час (maxMs) — 179 тактов по 20 с: такт, попадающий ровно на предел,
    // уже не публикует; таймер снят.
    vi.advanceTimersByTime(TURN_HEARTBEAT_MAX_MS);
    const before = publish.mock.calls.length;
    expect(before).toBe(TURN_HEARTBEAT_MAX_MS / TURN_HEARTBEAT_INTERVAL_MS - 1);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS * 5);
    expect(publish).toHaveBeenCalledTimes(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('turn-heartbeat — инъекция часов', () => {
  it('предел считается по переданным часам, а не по Date.now', () => {
    let clock = T0;
    const publish = vi.fn();
    const heartbeat = startTurnHeartbeat({
      publish,
      isQuiet: () => true,
      now: () => clock,
      maxMs: 60_000,
    });

    // Часы «убежали» вперёд сильнее предела — первый же такт гасит себя.
    clock = T0 + 60_000;
    vi.advanceTimersByTime(TURN_HEARTBEAT_INTERVAL_MS);
    expect(publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    heartbeat.stop();
  });
});
