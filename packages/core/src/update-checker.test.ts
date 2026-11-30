// ADR-133: тесты проверки обновлений — каналы, реестры, кэш по каналам, ошибки.
//
// Сеть не используется: `egressFetch` подменён моком, `fetchDistTags` принимает
// `fetchImpl` явно. Каталог данных — временный (`mkdtemp`).
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SYNTH_VERSION } from '@itphx/synth-shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('./security/tls.js', () => ({
  egressFetch: fetchMock,
}));

import {
  checkForUpdates,
  compareVersions,
  fetchDistTags,
  isNewer,
  markUpdateApplied,
  packageMetadataUrl,
  parseVersion,
  readLastUpdateCheck,
  recomputeHasUpdate,
  resolveUpdateChannel,
  resolveUpdatesRegistry,
} from './update-checker.js';

/** JSON-ответ реестра. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Метаданные пакета с dist-tags. */
function metadata(tags: Record<string, string>): unknown {
  return { 'dist-tags': tags, versions: {} };
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'synth-updates-'));
  fetchMock.mockReset();
});

afterEach(() => {
  fetchMock.mockReset();
});

describe('канал и реестр (ADR-133)', () => {
  it('auto: релизная версия → stable, пре-релиз → beta', () => {
    expect(resolveUpdateChannel('0.13.7')).toBe('stable');
    expect(resolveUpdateChannel('0.13.7-beta.1')).toBe('beta');
    expect(resolveUpdateChannel('1.0.0-rc.1')).toBe('stable');
  });

  it('явный override важнее версии', () => {
    expect(resolveUpdateChannel('0.13.7', 'beta')).toBe('beta');
    expect(resolveUpdateChannel('0.13.7-beta.1', 'stable')).toBe('stable');
  });

  it('реестр канала: stable — npmjs, beta — Gitea; хвостовой `/` снимается', () => {
    expect(resolveUpdatesRegistry('stable', {})).toBe('https://registry.npmjs.org');
    expect(resolveUpdatesRegistry('beta', {})).toBe('https://git.itphx.ru/api/packages/itphx/npm');
    expect(
      resolveUpdatesRegistry('beta', { betaRegistry: 'https://example.test/npm///' }),
    ).toBe('https://example.test/npm');
    expect(packageMetadataUrl('https://example.test/npm/')).toBe(
      'https://example.test/npm/@itphx%2Fsynth',
    );
  });

  it('сравнение версий пре-релиз-aware: beta ниже релиза', () => {
    expect(compareVersions('0.13.7', '0.13.7-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('0.13.7-beta.1', '0.13.7')).toBeLessThan(0);
  });

  it('пре-релиз следующей базовой версии выше текущего релиза', () => {
    // Регрессия: `parseVersion` не отрезал суффикс, `9-beta` → NaN → patch 0.
    expect(parseVersion('0.13.9-beta.1')).toEqual([0, 13, 9]);
    expect(compareVersions('0.13.9-beta.1', '0.13.7')).toBeGreaterThan(0);
    expect(isNewer('0.13.9-beta.1', '0.13.7')).toBe(true);
  });
});

describe('fetchDistTags', () => {
  it('запрашивает @itphx%2Fsynth и возвращает dist-tags', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse(metadata({ latest: '1.2.3', beta: '1.3.0-beta.1' })),
    );
    const tags = await fetchDistTags('https://registry.test', fetchImpl);

    expect(tags).toEqual({ latest: '1.2.3', beta: '1.3.0-beta.1' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://registry.test/@itphx%2Fsynth');
    expect((init as RequestInit).headers).toMatchObject({ Accept: 'application/json' });
  });

  it('при 404 пробует «сырой» путь @itphx/synth', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('not found', { status: 404 }))
      .mockResolvedValueOnce(jsonResponse(metadata({ latest: '2.0.0' })));

    const tags = await fetchDistTags('https://registry.test', fetchImpl);
    expect(tags).toEqual({ latest: '2.0.0' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1]![0]).toBe('https://registry.test/@itphx/synth');
  });

  it('ошибка HTTP — понятный текст без URL с токенами', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 500 }));
    const err = await fetchDistTags('https://user:token@registry.test', fetchImpl).catch(
      (e: unknown) => e as Error,
    );
    expect(err.message).toContain('HTTP 500');
    expect(err.message).not.toContain('token');
  });
});

describe('checkForUpdates: кэш по каналам (ADR-133)', () => {
  it('второй вызов того же канала — без сети; другой канал — свой запрос', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('git.itphx.ru')
        ? jsonResponse(metadata({ beta: '99.0.0-beta.1' }))
        : jsonResponse(metadata({ latest: '99.0.0' })),
    );

    const stable1 = await checkForUpdates(dataDir, { channel: 'stable' });
    expect(stable1.channel).toBe('stable');
    expect(stable1.hasUpdate).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const stable2 = await checkForUpdates(dataDir, { channel: 'stable' });
    expect(stable2.latestVersion).toBe(stable1.latestVersion);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const beta = await checkForUpdates(dataDir, { channel: 'beta' });
    expect(beta.channel).toBe('beta');
    expect(beta.latestVersion).toBe('99.0.0-beta.1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('force игнорирует кэш', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(metadata({ latest: '99.0.0' })));

    await checkForUpdates(dataDir, { channel: 'stable' });
    await checkForUpdates(dataDir, { channel: 'stable' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await checkForUpdates(dataDir, { channel: 'stable', force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ошибка кэшируется на 1 ч и не ломает фоновый режим', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const first = await checkForUpdates(dataDir, {
      channel: 'stable',
      background: true,
      updates: { stableRegistry: 'https://registry.test' },
    });
    expect(first.error).toContain('ECONNREFUSED');
    expect(first.hasUpdate).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Ошибка ещё свежая — повторный фоновый тик сеть не трогает.
    const second = await checkForUpdates(dataDir, {
      channel: 'stable',
      background: true,
      updates: { stableRegistry: 'https://registry.test' },
    });
    expect(second.error).toContain('ECONNREFUSED');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('явная проверка (force) пробрасывает сетевую ошибку', async () => {
    fetchMock.mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(checkForUpdates(dataDir, { channel: 'stable', force: true })).rejects.toThrow(
      'ETIMEDOUT',
    );
  });

  it('legacy плоский кэш читается как stable', async () => {
    await writeFile(
      join(dataDir, 'update-check.json'),
      JSON.stringify({
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        hasUpdate: true,
        checkedAt: '2026-01-01T00:00:00.000Z',
        _ts: Date.now(),
      }),
      'utf-8',
    );

    const info = await checkForUpdates(dataDir, { channel: 'stable' });
    expect(info.latestVersion).toBe('0.2.0');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('checkForUpdates: пересчёт закэшированного ответа (ADR-133)', () => {
  /** Записать кэш по каналам (`_ts` в свежей зоне TTL). */
  async function seedCache(channels: Record<string, unknown>): Promise<void> {
    await writeFile(
      join(dataDir, 'update-check.json'),
      JSON.stringify({ version: 2, channels }),
      'utf-8',
    );
  }

  /** Запись канала с зафиксированным на момент проверки `hasUpdate`. */
  const entry = (latestVersion: string, extra: Record<string, unknown> = {}): unknown => ({
    currentVersion: '0.0.1',
    latestVersion,
    channel: 'stable',
    prerelease: false,
    registry: 'https://registry.npmjs.org',
    hasUpdate: true,
    checkedAt: '2026-11-11T10:00:00.000Z',
    _ts: Date.now(),
    ...extra,
  });

  /**
   * Баг владельца: `GET /updates/check` без `?force=1` отдавал закэшированную
   * запись как есть — `hasUpdate:true` при `latestVersion == SYNTH_VERSION`
   * (версия уже установлена). Пересчёт должен идти тем же швом, что и в
   * `readLastUpdateCheck`.
   */
  it('без force: запись «обновление = установленная версия» отдаётся с hasUpdate:false', async () => {
    await seedCache({ stable: entry(SYNTH_VERSION) });

    const info = await checkForUpdates(dataDir, { channel: 'stable' });

    expect(info).toMatchObject({
      currentVersion: SYNTH_VERSION,
      latestVersion: SYNTH_VERSION,
      hasUpdate: false,
      // Факты прошлой проверки не подменяются.
      checkedAt: '2026-11-11T10:00:00.000Z',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
    });
    // Кэш свежий — реестр не опрашивается.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('без force: реально более новая версия остаётся обновлением', async () => {
    await seedCache({ stable: entry('99.0.0', { hasUpdate: false }) });

    const info = await checkForUpdates(dataDir, { channel: 'stable' });

    expect(info.hasUpdate).toBe(true);
    expect(info.latestVersion).toBe('99.0.0');
    expect(info.currentVersion).toBe(SYNTH_VERSION);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('без force: запись с ошибкой — hasUpdate:false, error сохранён', async () => {
    await seedCache({ stable: entry('99.0.0', { error: 'ECONNREFUSED' }) });

    const info = await checkForUpdates(dataDir, { channel: 'stable' });

    expect(info.hasUpdate).toBe(false);
    expect(info.error).toBe('ECONNREFUSED');
    expect(info.latestVersion).toBe('99.0.0');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('force: кэш игнорируется, ответ берётся из реестра', async () => {
    // В кэше «обновления нет», в реестре — новая версия: force обязан её увидеть.
    await seedCache({ stable: entry(SYNTH_VERSION, { hasUpdate: false }) });
    fetchMock.mockImplementation(async () => jsonResponse(metadata({ latest: '99.0.0' })));

    const info = await checkForUpdates(dataDir, { channel: 'stable', force: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(info).toMatchObject({ latestVersion: '99.0.0', hasUpdate: true });
    expect(info.currentVersion).toBe(SYNTH_VERSION);
    expect(info.error).toBeUndefined();
  });
});

describe('readLastUpdateCheck — последняя проверка без TTL (ADR-133)', () => {
  /** Записать кэш по каналам. */
  async function seedCache(channels: Record<string, unknown>): Promise<void> {
    await writeFile(
      join(dataDir, 'update-check.json'),
      JSON.stringify({ version: 2, channels }),
      'utf-8',
    );
  }

  const entry = (version: string, ts: number): unknown => ({
    currentVersion: '0.19.0',
    latestVersion: version,
    channel: 'stable',
    prerelease: false,
    registry: 'https://registry.npmjs.org',
    hasUpdate: true,
    checkedAt: '2026-11-11T10:00:00.000Z',
    _ts: ts,
  });

  it('нет файла — null', async () => {
    expect(await readLastUpdateCheck(dataDir)).toBeNull();
  });

  it('свежая запись: данные и stale=false', async () => {
    await seedCache({ stable: entry('0.20.0', Date.now()) });
    const info = await readLastUpdateCheck(dataDir);
    expect(info).toMatchObject({ latestVersion: '0.20.0', hasUpdate: true, stale: false });
  });

  it('истёк TTL — запись отдаётся с stale=true', async () => {
    await seedCache({ stable: entry('0.20.0', Date.now() - 25 * 60 * 60 * 1000) });
    expect((await readLastUpdateCheck(dataDir))?.stale).toBe(true);
  });

  it('нет записи эффективного канала — берётся самая свежая', async () => {
    await seedCache({
      beta: { ...(entry('0.20.0-beta.1', Date.now()) as Record<string, unknown>), channel: 'beta' },
    });
    const info = await readLastUpdateCheck(dataDir, undefined, { configured: 'stable' });
    expect(info?.latestVersion).toBe('0.20.0-beta.1');
  });

  it('явный channel важнее эффективного', async () => {
    await seedCache({
      stable: entry('0.19.5', Date.now()),
      beta: { ...(entry('0.20.0-beta.1', Date.now()) as Record<string, unknown>), channel: 'beta' },
    });
    expect((await readLastUpdateCheck(dataDir, 'stable'))?.latestVersion).toBe('0.19.5');
  });

  it('legacy-плоский объект читается как stable', async () => {
    await writeFile(
      join(dataDir, 'update-check.json'),
      JSON.stringify(entry('0.2.0', Date.now())),
      'utf-8',
    );
    expect((await readLastUpdateCheck(dataDir))?.latestVersion).toBe('0.2.0');
  });

  /**
   * Баг владельца: после установки карточка показывала «Доступна версия
   * <текущая>» — `hasUpdate` был зафиксирован на момент проверки. Теперь флаг
   * пересчитывается **при чтении** относительно установленной версии.
   */
  it('пересчёт при чтении: устаревший hasUpdate снимается', async () => {
    await seedCache({
      stable: {
        ...(entry(SYNTH_VERSION, Date.now()) as Record<string, unknown>),
        currentVersion: '0.0.1',
        hasUpdate: true,
      },
    });

    const info = await readLastUpdateCheck(dataDir);
    expect(info).toMatchObject({
      currentVersion: SYNTH_VERSION,
      latestVersion: SYNTH_VERSION,
      hasUpdate: false,
      // Факты прошлой проверки не подменяются.
      checkedAt: '2026-11-11T10:00:00.000Z',
      channel: 'stable',
      prerelease: false,
      stale: false,
    });
  });

  it('пересчёт при чтении: более новая версия остаётся обновлением', async () => {
    await seedCache({
      stable: { ...(entry('99.0.0', Date.now()) as Record<string, unknown>), hasUpdate: false },
    });

    expect((await readLastUpdateCheck(dataDir))?.hasUpdate).toBe(true);
  });

  it('пересчёт при чтении: запись с ошибкой — hasUpdate:false, error сохранён', async () => {
    await seedCache({
      stable: {
        ...(entry('99.0.0', Date.now()) as Record<string, unknown>),
        hasUpdate: true,
        error: 'ECONNREFUSED',
      },
    });

    const info = await readLastUpdateCheck(dataDir);
    expect(info?.hasUpdate).toBe(false);
    expect(info?.error).toBe('ECONNREFUSED');
    expect(info?.latestVersion).toBe('99.0.0');
  });
});

describe('recomputeHasUpdate — флаг относительно установленной версии', () => {
  it('равная версия — обновления нет; более новая — есть', () => {
    expect(recomputeHasUpdate({ latestVersion: SYNTH_VERSION })).toBe(false);
    expect(recomputeHasUpdate({ latestVersion: '99.0.0' })).toBe(true);
    expect(recomputeHasUpdate({ latestVersion: '0.0.1' })).toBe(false);
  });

  it('ошибка проверки и пустая версия — обновления не предлагаем', () => {
    expect(recomputeHasUpdate({ latestVersion: '99.0.0', error: 'ETIMEDOUT' })).toBe(false);
    expect(recomputeHasUpdate({ latestVersion: '' })).toBe(false);
  });

  it('префикс `v` не мешает сравнению', () => {
    expect(recomputeHasUpdate({ latestVersion: `v${SYNTH_VERSION}` })).toBe(false);
    expect(recomputeHasUpdate({ latestVersion: 'v99.0.0' })).toBe(true);
  });
});

describe('markUpdateApplied — кэш после успешной установки', () => {
  /** Записать кэш по каналам. */
  async function seed(channels: Record<string, unknown>): Promise<void> {
    await writeFile(
      join(dataDir, 'update-check.json'),
      JSON.stringify({ version: 2, channels }),
      'utf-8',
    );
  }

  /** Прочитать файл кэша как есть. */
  async function readCache(): Promise<{ channels: Record<string, Record<string, unknown>> }> {
    return JSON.parse(await readFile(join(dataDir, 'update-check.json'), 'utf-8')) as {
      channels: Record<string, Record<string, unknown>>;
    };
  }

  const channelEntry = (version: string, ts: number, channel = 'stable'): unknown => ({
    currentVersion: '0.0.1',
    latestVersion: version,
    channel,
    prerelease: false,
    registry: 'https://registry.npmjs.org',
    hasUpdate: true,
    checkedAt: '2026-11-11T10:00:00.000Z',
    _ts: ts,
  });

  it('выставляет currentVersion/latestVersion = установленной и hasUpdate:false', async () => {
    const ts = Date.now() - 60_000;
    await seed({ stable: channelEntry('0.99.0', ts) });

    expect(await markUpdateApplied(dataDir, { channel: 'stable', version: SYNTH_VERSION })).toBe(true);

    const file = await readCache();
    expect(file.channels.stable).toMatchObject({
      currentVersion: SYNTH_VERSION,
      latestVersion: SYNTH_VERSION,
      hasUpdate: false,
      prerelease: false,
      // `_ts`/`checkedAt` — факты прошлой проверки: TTL не сдвигается.
      checkedAt: '2026-11-11T10:00:00.000Z',
      _ts: ts,
    });
    // И чтение сразу после установки обновления не предлагает.
    expect((await readLastUpdateCheck(dataDir))?.hasUpdate).toBe(false);
  });

  it('не трогает другие каналы', async () => {
    await seed({
      stable: channelEntry('0.99.0', Date.now()),
      beta: channelEntry('0.99.0-beta.1', Date.now(), 'beta'),
    });

    await markUpdateApplied(dataDir, { channel: 'beta', version: '0.99.0-beta.1' });

    const file = await readCache();
    expect(file.channels.beta).toMatchObject({ hasUpdate: false, prerelease: true });
    expect(file.channels.stable).toMatchObject({
      currentVersion: '0.0.1',
      latestVersion: '0.99.0',
      hasUpdate: true,
    });
  });

  it('нет записи канала — no-op, файл не создаётся', async () => {
    expect(await markUpdateApplied(dataDir, { channel: 'beta', version: '1.0.0' })).toBe(false);
    await expect(readFile(join(dataDir, 'update-check.json'), 'utf-8')).rejects.toThrow();
  });

  it('нет записи нужного канала при наличии другой — тоже no-op', async () => {
    await seed({ stable: channelEntry('0.99.0', Date.now()) });
    expect(await markUpdateApplied(dataDir, { channel: 'beta', version: '1.0.0-beta.1' })).toBe(false);
    // Стабильный канал не тронут.
    expect((await readCache()).channels.stable?.hasUpdate).toBe(true);
  });

  it('пре-релизная версия выставляет prerelease', async () => {
    await seed({ beta: channelEntry('0.99.0-beta.1', Date.now(), 'beta') });
    await markUpdateApplied(dataDir, { channel: 'beta', version: '0.99.0-beta.2' });
    expect((await readCache()).channels.beta).toMatchObject({
      latestVersion: '0.99.0-beta.2',
      prerelease: true,
    });
  });
});

/**
 * Семантика сравнения пре-релизов (semver.org §11).
 *
 * Регрессия: сравнение шло по всей пре-релизной строке целиком, поэтому
 * `beta.9 > beta.10` — а значит бета-канал мог «не видеть» свежую сборку.
 */
describe('compareVersions: semver-порядок пре-релизов', () => {
  it('пре-релиз ниже релиза той же базы', () => {
    expect(compareVersions('1.2.3-rc.1', '1.2.3')).toBeLessThan(0);
    expect(compareVersions('1.2.3', '1.2.3-rc.1')).toBeGreaterThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });

  it('числовые идентификаторы сравниваются как числа', () => {
    expect(compareVersions('1.2.3-beta.9', '1.2.3-beta.10')).toBeLessThan(0);
    expect(compareVersions('1.2.3-beta.1', '1.2.3-beta.2')).toBeLessThan(0);
    expect(compareVersions('1.2.3-beta.2', '1.2.3-beta.10')).toBeLessThan(0);
  });

  it('эталонная таблица semver.org §11', () => {
    const order = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 0; i < order.length - 1; i += 1) {
      expect(compareVersions(order[i]!, order[i + 1]!), `${order[i]} < ${order[i + 1]}`)
        .toBeLessThan(0);
      expect(compareVersions(order[i + 1]!, order[i]!), `${order[i + 1]} > ${order[i]}`)
        .toBeGreaterThan(0);
    }
  });

  it('реальный формат бета-версии Synth: beta.<timestamp>.<sha>', () => {
    const older = '0.13.11-beta.20261129171851.43fe0eae';
    const newer = '0.13.11-beta.20261130091606.76b92c22';
    expect(compareVersions(older, newer)).toBeLessThan(0);
    expect(compareVersions(newer, older)).toBeGreaterThan(0);
  });

  it('build-метаданные на приоритет не влияют', () => {
    expect(compareVersions('1.0.0+build.1', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-rc.1+build.5', '1.0.0-rc.1')).toBe(0);
  });
});
