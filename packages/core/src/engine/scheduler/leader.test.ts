import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AlwaysLeader, FileLeader, LeaderCoordinator, SharedLeader } from './leader.js';
import type { SchedulerLeader } from './leader.js';

/**
 * Управляемый лидер: отдаёт лок только при `granted`, умеет сообщать потерю
 * (`held`) — как `PgLeader`/`FileLeader` при разрыве соединения/перехвате.
 */
class ControlledLeader implements SchedulerLeader {
  granted = false;
  held = false;
  attempts = 0;
  touches = 0;
  releases = 0;

  async acquire(): Promise<boolean> {
    this.attempts += 1;
    if (!this.granted) return false;
    this.held = true;
    return true;
  }

  async touch(): Promise<void> {
    this.touches += 1;
  }

  async release(): Promise<void> {
    this.releases += 1;
    this.held = false;
  }

  isLeader(): boolean {
    return this.held;
  }
}

describe('AlwaysLeader (ADR-051)', () => {
  it('всегда лидер, touch/release — no-op', async () => {
    const leader = new AlwaysLeader();
    expect(await leader.acquire()).toBe(true);
    expect(leader.isLeader()).toBe(true);
    await expect(leader.touch()).resolves.toBeUndefined();
    await expect(leader.release()).resolves.toBeUndefined();
  });
});

describe('FileLeader (ADR-051/ADR-089)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-leader-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('конкуренция: лидер только один, после release — следующий', async () => {
    const a = new FileLeader({ dataDir: tmpDir, tickMs: 60_000 });
    const b = new FileLeader({ dataDir: tmpDir, tickMs: 60_000 });

    expect(await a.acquire()).toBe(true);
    expect(await b.acquire()).toBe(false);

    await a.release();
    expect(await b.acquire()).toBe(true);
  });

  it('stale takeover: лок старше 3×tick перехватывается', async () => {
    const lockDir = join(tmpDir, 'scheduler', 'leader.lock');
    await mkdir(lockDir, { recursive: true });
    const old = new Date(Date.now() - 10_000);
    await utimes(lockDir, old, old);

    // tickMs=1000 → staleMs=3000 < 10000.
    const leader = new FileLeader({ dataDir: tmpDir, tickMs: 1_000 });
    expect(await leader.acquire()).toBe(true);
  });

  it('touch не падает без лока', async () => {
    const leader = new FileLeader({ dataDir: tmpDir, tickMs: 60_000 });
    await expect(leader.touch()).resolves.toBeUndefined();
  });

  it('isLeader отражает владение локом и теряется при перехвате', async () => {
    const leader = new FileLeader({ dataDir: tmpDir, tickMs: 1_000 });
    expect(leader.isLeader()).toBe(false);
    expect(await leader.acquire()).toBe(true);
    expect(leader.isLeader()).toBe(true);

    // Лок протух и перехвачен другим процессом.
    const lockDir = join(tmpDir, 'scheduler', 'leader.lock');
    const old = new Date(Date.now() - 10_000);
    await utimes(lockDir, old, old);
    const usurper = new FileLeader({ dataDir: tmpDir, tickMs: 1_000 });
    expect(await usurper.acquire()).toBe(true);

    // «Зомби» продлевает чужой лок → видит потерю владения.
    await leader.touch();
    expect(leader.isLeader()).toBe(false);

    await usurper.release();
  });
});

describe('SharedLeader: один лок на нескольких потребителей (PROP-141)', () => {
  it('повторные acquire() не растят рефкаунт — одного release() достаточно', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const shared = new SharedLeader(inner);

    expect(await shared.acquire()).toBe(true);
    // Периодические опросы координатора не должны «прикалывать» счётчик.
    expect(await shared.acquire()).toBe(true);
    expect(await shared.acquire()).toBe(true);
    expect(inner.attempts).toBe(1);
    expect(shared.isLeader()).toBe(true);

    await shared.release();
    expect(inner.releases).toBe(1);
    expect(shared.isLeader()).toBe(false);
  });

  it('isLeader учитывает потерю внутренним лидером (разрыв соединения)', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const shared = new SharedLeader(inner);
    expect(await shared.acquire()).toBe(true);

    inner.held = false; // лок потерян (PG-соединение умерло)
    expect(shared.isLeader()).toBe(false);
  });
});

describe('LeaderCoordinator: периодический выбор лидера (ADR-051, дополнение)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('лидер появился позже — isLeader() становится true без перезапуска', async () => {
    const inner = new ControlledLeader();
    const leader = new LeaderCoordinator({ inner, retryMs: 1_000 });

    await leader.start();
    expect(leader.isLeader()).toBe(false);

    // Гонка за лок проиграна: ретраи идут, пока владелец не освободит лок.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(leader.isLeader()).toBe(false);
    expect(inner.attempts).toBeGreaterThanOrEqual(3);

    inner.granted = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(leader.isLeader()).toBe(true);

    await leader.stop();
  });

  it('потеря лидерства снимает isLeader() и запускает повторный выбор', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const leader = new LeaderCoordinator({ inner, retryMs: 1_000 });

    await leader.start();
    expect(leader.isLeader()).toBe(true);

    // Разрыв PG-соединения: внутренний лидер больше не владелец.
    inner.held = false;
    inner.granted = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(leader.isLeader()).toBe(false);

    // Повторный выбор состоялся — лок снова наш.
    inner.granted = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(leader.isLeader()).toBe(true);

    await leader.stop();
  });

  it('потеря через SharedLeader: лок перевыбирается, а не отдаётся из кеша', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const leader = new LeaderCoordinator({ inner: new SharedLeader(inner), retryMs: 1_000 });

    await leader.start();
    expect(leader.isLeader()).toBe(true);
    expect(inner.attempts).toBe(1);

    // Разрыв соединения под локом: лок снят, лидерство потеряно.
    inner.held = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(leader.isLeader()).toBe(false);

    // Повторный выбор идёт через SharedLeader — тот обязан спросить лок заново.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(leader.isLeader()).toBe(true);
    expect(inner.attempts).toBe(2);

    await leader.stop();
  });

  it('у лидера периодически вызывается touch() (heartbeat)', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const leader = new LeaderCoordinator({ inner, retryMs: 1_000 });

    await leader.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(inner.touches).toBeGreaterThanOrEqual(3);

    await leader.stop();
  });

  it('stop() освобождает лок и останавливает цикл', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const leader = new LeaderCoordinator({ inner, retryMs: 1_000 });

    await leader.start();
    await leader.stop();

    expect(inner.releases).toBe(1);
    expect(leader.isLeader()).toBe(false);

    // Цикл снят — новых попыток больше нет.
    const attempts = inner.attempts;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(inner.attempts).toBe(attempts);
  });

  it('acquire()/touch()/release() сервисов совместимы: идемпотентны и не снимают лок', async () => {
    const inner = new ControlledLeader();
    inner.granted = true;
    const leader = new LeaderCoordinator({ inner, retryMs: 1_000 });

    await leader.start();
    // Сервисы опрашивают лидерство при старте — это не второй захват.
    expect(await leader.acquire()).toBe(true);
    expect(inner.attempts).toBe(1);
    await expect(leader.touch()).resolves.toBeUndefined();
    await expect(leader.release()).resolves.toBeUndefined();
    expect(inner.releases).toBe(0);
    expect(leader.isLeader()).toBe(true);

    await leader.stop();
    expect(inner.releases).toBe(1);
  });
});
