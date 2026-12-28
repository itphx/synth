/**
 * Тесты per-user настроек UI (PROP-154, Ф2): файловый стор + сервис.
 *
 * Покрытие: `get` → `null` при отсутствии (каталог не создаётся на чтение),
 * put→get roundtrip (порядок списка сохраняется, `updatedAt` ставится при
 * записи), дубликаты обрезаются, потолок 500 обрезает, `treeSortMode`
 * дефолт `'updated'` (в т.ч. legacy-запись без поля), put — замена списков
 * (отсутствующий список в патче → `[]`, не «сохранить старый»), toggle pin/favorite
 * (конец списка / удаление по id, дубликат не добавляется), событие после put/toggle.
 *
 * Границы: здесь проверяется **сервис** (внутренний документ — camelCase);
 * wire-форма API v2 (snake_case) и строгая валидация тела — в
 * `server/routes/user-settings.test.ts` (маппинг — на HTTP-границе).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileUserSettingsStore } from './user-settings-store.js';
import { MemoryUserSettingsRepository } from './memory/user-settings.js';
import { UserSettingsService } from '../sessions/user-settings-service.js';
import type { UserSettingsDoc } from './ports/user-settings-repository.js';

const LIST_MAX = 500;

describe('FileUserSettingsStore (PROP-154 Ф2)', () => {
  let tmpDir: string;
  let store: FileUserSettingsStore;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-user-settings-'));
    store = new FileUserSettingsStore({ dataDir: tmpDir });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('get отсутствующего пользователя — null, каталог не создаётся на чтение', async () => {
    const record = await store.get('u1');
    expect(record).toBeNull();
    // Каталог user-settings не создан чтением (только записью).
    const entries = await readdir(tmpDir).catch(() => ['missing']);
    expect(entries).not.toContain('user-settings');
  });

  it('put→get roundtrip: порядок списка сохраняется, updatedAt ставится при записи', async () => {
    const doc: UserSettingsDoc = { pinnedSessions: ['s1', 's2'], favoriteProjects: ['p9'], treeSortMode: 'alpha' };
    const written = await store.put('u1', doc);
    expect(written.userId).toBe('u1');
    expect(written.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const read = await store.get('u1');
    expect(read).not.toBeNull();
    expect(read!.settings).toEqual(doc);
    expect(read!.updatedAt).toBe(written.updatedAt);
    // Повторная запись двигает updatedAt.
    const second = await store.put('u1', { ...doc, treeSortMode: 'updated' });
    expect(second.updatedAt).not.toBe(written.updatedAt);
  });

  it('delete: true при наличии, false без записи', async () => {
    await store.put('u1', { pinnedSessions: ['s1'] });
    expect(await store.delete('u1')).toBe(true);
    expect(await store.get('u1')).toBeNull();
    expect(await store.delete('u1')).toBe(false);
  });
});

describe('UserSettingsService (PROP-154 Ф2)', () => {
  let repo: MemoryUserSettingsRepository;
  let service: UserSettingsService;
  let publishSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    repo = new MemoryUserSettingsRepository();
    publishSpy = vi.fn();
    service = new UserSettingsService({ userSettings: repo, publishUserEvent: publishSpy as never });
  });

  it('get без записи — пустой документ с дефолтом treeSortMode=updated (не сохраняется)', async () => {
    const view = await service.getUserSettings('u1');
    expect(view).toEqual({ pinnedSessions: [], favoriteProjects: [], addonRailPins: [], treeSortMode: 'updated' });
    expect(await repo.get('u1')).toBeNull(); // дефолт не материализуется
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it('get legacy-записи без treeSortMode — дефолт updated, поле в сторе не трогается', async () => {
    await repo.put('u1', { pinnedSessions: ['s1'] });
    const view = await service.getUserSettings('u1');
    expect(view.treeSortMode).toBe('updated');
    expect((await repo.get('u1'))!.settings.treeSortMode).toBeUndefined();
  });

  it('put: замена списков (отсутствующий список → []), невалидное отбрасывается', async () => {
    await repo.put('u1', { pinnedSessions: ['s1'], favoriteProjects: ['p9'], treeSortMode: 'alpha' });
    // PUT только favoriteProjects → pinnedSessions заменяется на [] (не «сохранить старый»).
    const view = await service.putUserSettings('u1', { favoriteProjects: ['p1', 'p2'] });
    expect(view).toEqual({ pinnedSessions: [], favoriteProjects: ['p1', 'p2'], addonRailPins: [], treeSortMode: 'alpha' });
    const stored = (await repo.get('u1'))!.settings;
    expect(stored.pinnedSessions).toEqual([]);
    expect(stored.favoriteProjects).toEqual(['p1', 'p2']);
    // невалидное: не массив → список заменяется на []; невалидный enum → поле не пишется (остаётся прежний)
    const view2 = await service.putUserSettings('u1', { pinnedSessions: 'not-an-array' as unknown as string[], treeSortMode: 'bogus' as never });
    expect(view2.pinnedSessions).toEqual([]);
    expect(view2.favoriteProjects).toEqual([]); // отсутствующий в патче список → []
    expect(view2.treeSortMode).toBe('alpha'); // невалидный режим не пишется — остаётся прежний
    expect(publishSpy).toHaveBeenCalledTimes(2);
    const lastCall = publishSpy.mock.calls[publishSpy.mock.calls.length - 1]!;
    expect(lastCall[0]).toBe('u1');
    expect(lastCall[1]).toBe('user_settings.updated');
    expect((lastCall[2] as { user_id: string; settings: unknown }).user_id).toBe('u1');
  });

  it('put: дубликаты обрезаются, потолок 500 обрезает', async () => {
    const view = await service.putUserSettings('u1', {
      pinnedSessions: ['s1', 's2', 's1', 's3', 's2'],
    });
    expect(view.pinnedSessions).toEqual(['s1', 's2', 's3']);

    const longList = Array.from({ length: 600 }, (_, i) => `s${i}`);
    const view2 = await service.putUserSettings('u1', { pinnedSessions: longList });
    expect(view2.pinnedSessions).toHaveLength(LIST_MAX);
    expect(new Set(view2.pinnedSessions).size).toBe(LIST_MAX);
  });

  it('togglePinnedSession: добавление в конец / удаление по id / дубликат не добавляется', async () => {
    let view = await service.togglePinnedSession('u1', 's1', true);
    expect(view.pinnedSessions).toEqual(['s1']);
    view = await service.togglePinnedSession('u1', 's2', true);
    expect(view.pinnedSessions).toEqual(['s1', 's2']);
    // повторное закрепление того же id — не дублируется
    view = await service.togglePinnedSession('u1', 's1', true);
    expect(view.pinnedSessions).toEqual(['s1', 's2']);
    // снятие
    view = await service.togglePinnedSession('u1', 's1', false);
    expect(view.pinnedSessions).toEqual(['s2']);
    // снятие отсутствующего — без изменений
    view = await service.togglePinnedSession('u1', 'nope', false);
    expect(view.pinnedSessions).toEqual(['s2']);
    expect(publishSpy).toHaveBeenCalled();
  });

  it('toggleFavoriteProject: добавление в конец / удаление, порядок сохраняется', async () => {
    let view = await service.toggleFavoriteProject('u1', 'p1', true);
    view = await service.toggleFavoriteProject('u1', 'p2', true);
    expect(view.favoriteProjects).toEqual(['p1', 'p2']);
    view = await service.toggleFavoriteProject('u1', 'p1', false);
    expect(view.favoriteProjects).toEqual(['p2']);
  });

  it('toggle: потолок 500 при добавлении', async () => {
    for (let i = 0; i < 600; i++) {
      await service.togglePinnedSession('u1', `s${i}`, true);
    }
    const view = await service.getUserSettings('u1');
    expect(view.pinnedSessions).toHaveLength(LIST_MAX);
    expect(view.pinnedSessions[LIST_MAX - 1]).toBe('s599'); // конец списка = порядок добавления
  });

  it('addonRailPins (ADR-166 §3): дефолт [], нормализация/дедуп/потолок, merge без поля — не меняет', async () => {
    // Свежая запись — пустой список пинов.
    expect((await service.getUserSettings('u1')).addonRailPins).toEqual([]);

    // Запись валидных пинов с дубликатами (первая побеждает) и невалидными записями.
    const view = await service.putUserSettings('u1', {
      addonRailPins: [
        { pack: 'synth-media', panel: 'drafts', side: 'left' },
        { pack: 'synth-media', panel: 'drafts', side: 'right' },
        { pack: 'bad pack', panel: 'drafts', side: 'left' },
        { pack: 'synth-media', panel: 'BAD', side: 'left' },
        { pack: 'synth-media', panel: 'queue', side: 'nope' as never },
        { pack: 'synth-media', panel: 'queue', side: 'none' },
      ],
    });
    expect(view.addonRailPins).toEqual([
      { pack: 'synth-media', panel: 'drafts', side: 'left' },
      { pack: 'synth-media', panel: 'queue', side: 'none' },
    ]);
    expect((await repo.get('u1'))!.settings.addonRailPins).toEqual(view.addonRailPins);

    // Патч без addonRailPins список не меняет (семантику замены задаёт HTTP-граница).
    const view2 = await service.putUserSettings('u1', { favoriteProjects: ['p1'] });
    expect(view2.addonRailPins).toEqual(view.addonRailPins);

    // Потолок 500.
    const longPins = Array.from({ length: LIST_MAX + 10 }, (_, i) => ({
      pack: 'synth-media',
      panel: `p-${i}`,
      side: 'left' as const,
    }));
    const view3 = await service.putUserSettings('u1', { addonRailPins: longPins });
    expect(view3.addonRailPins).toHaveLength(LIST_MAX);
  });

  it('put: пустой патч заменяет списки на [] (replace, не merge); невалидный режим не пишется', async () => {
    // PUT {} на свежей записи: списки → [], treeSortMode — дефолт при отдаче (в сторе не пишется).
    const view = await service.putUserSettings('u1', {});
    expect(view).toEqual({ pinnedSessions: [], favoriteProjects: [], addonRailPins: [], treeSortMode: 'updated' });
    const stored = await repo.get('u1');
    expect(stored).not.toBeNull();
    expect(stored!.settings.pinnedSessions).toEqual([]);
    expect(stored!.settings.favoriteProjects).toEqual([]);
    expect(stored!.settings.treeSortMode).toBeUndefined();

    // PUT {treeSortMode:'added'} → списки [], режим пишется.
    const view2 = await service.putUserSettings('u1', { treeSortMode: 'added' });
    expect(view2).toEqual({ pinnedSessions: [], favoriteProjects: [], addonRailPins: [], treeSortMode: 'added' });
    expect((await repo.get('u1'))!.settings.treeSortMode).toBe('added');

    // PUT невалидного режима → прежний (added), в стор не пишется.
    const view3 = await service.putUserSettings('u1', { treeSortMode: 'bogus' as never });
    expect(view3.treeSortMode).toBe('added');
    expect((await repo.get('u1'))!.settings.treeSortMode).toBe('added');

    // PUT невалидного режима на свежей записи → дефолт при отдаче, в сторе поля нет.
    const view4 = await service.putUserSettings('u2', { treeSortMode: 'bogus' as never });
    expect(view4).toEqual({ pinnedSessions: [], favoriteProjects: [], addonRailPins: [], treeSortMode: 'updated' });
    expect((await repo.get('u2'))!.settings.treeSortMode).toBeUndefined();
  });
});