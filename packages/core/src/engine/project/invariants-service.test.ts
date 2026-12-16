import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MARKDOWN_LIMITS, PROJECT_INVARIANTS_MAX, LEGACY_PROJECT_INVARIANT_ID } from '@itphx/synth-shared';
import { ProjectStore } from '../../storage/project-store.js';
import {
  ProjectInvariantsService,
  stampInvariantsMeta,
  applyProjectInvariantsText,
  ProjectInvariantNotFoundError,
  ProjectInvariantsValidationError,
  ProjectInvariantsLimitExceededError,
} from './invariants-service.js';

/**
 * Доменный сервис инвариантов проекта (PROP-054): запись/чтение текста и
 * метаданные авторства (`invariantsMeta`): кто/когда создал и изменил.
 */
describe('ProjectInvariantsService', () => {
  let tmpDir: string;
  let store: ProjectStore;
  let service: ProjectInvariantsService;
  let projectId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-invariants-service-'));
    store = new ProjectStore({ dataDir: tmpDir });
    service = new ProjectInvariantsService(store);
    const project = store.create('Правила', 'owner');
    projectId = project.id;
    await store.save(project);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('первая запись фиксирует createdBy/createdAt и updatedBy/updatedAt', async () => {
    const state = await service.set(projectId, '# Правила', { actor: 'alice' });
    expect(state.invariants).toBe('# Правила');
    expect(state.meta.createdBy).toBe('alice');
    expect(state.meta.createdAt).toBeTruthy();
    expect(state.meta.updatedBy).toBe('alice');
    expect(state.meta.updatedAt).toBeTruthy();
    expect(state.updatedAt).toBeTruthy();

    const stored = (await store.load(projectId))!;
    expect(stored.invariants).toBe('# Правила');
    expect(stored.invariantsMeta).toEqual(state.meta);
  });

  it('последующие записи обновляют updatedBy/updatedAt, сохраняя createdBy/createdAt', async () => {
    const first = await service.set(projectId, '# v1', { actor: 'alice' });
    const createdBy = first.meta.createdBy;
    const createdAt = first.meta.createdAt;

    const second = await service.set(projectId, '# v2', { actor: 'bob' });
    expect(second.meta.createdBy).toBe(createdBy);
    expect(second.meta.createdAt).toBe(createdAt);
    expect(second.meta.updatedBy).toBe('bob');
    expect(second.meta.updatedAt).toBeTruthy();

    const third = await service.set(projectId, '# v2', { actor: 'carol' });
    expect(third.meta.createdBy).toBe('alice');
    expect(third.meta.createdAt).toBe(createdAt);
    expect(third.meta.updatedBy).toBe('carol');
    expect(third.invariants).toBe('# v2');
  });

  it('get возвращает meta; у legacy-проекта без меты — пустой объект', async () => {
    const legacy = await service.get(projectId);
    expect(legacy.invariants).toBe('');
    expect(legacy.meta).toEqual({});

    await service.set(projectId, 'правила', { actor: 'alice' });
    const read = await service.get(projectId);
    expect(read.invariants).toBe('правила');
    expect(read.meta.createdBy).toBe('alice');
  });

  it('set без actor штампует время, но не создаёт пустых createdBy/updatedBy', async () => {
    const state = await service.set(projectId, 'правила');
    expect(state.meta.createdAt).toBeTruthy();
    expect(state.meta.updatedAt).toBeTruthy();
    expect(state.meta.createdBy).toBeUndefined();
    expect(state.meta.updatedBy).toBeUndefined();
  });

  it('legacy: get отдаёт один элемент id legacy с мета из invariantsMeta', async () => {
    await store.mutate(projectId, (p) => {
      p.invariants = 'Правило legacy';
      p.invariantsMeta = {
        createdBy: 'old-user',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'new-user',
        updatedAt: '2026-01-02T00:00:00.000Z',
      };
    });
    const state = await service.get(projectId);
    expect(state.items).toEqual([{
      id: LEGACY_PROJECT_INVARIANT_ID,
      text: 'Правило legacy',
      createdBy: 'old-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedBy: 'new-user',
      updatedAt: '2026-01-02T00:00:00.000Z',
    }]);
    expect(state.invariants).toBe('Правило legacy');
  });

  it('legacy без меты: у элемента нет полей авторства', async () => {
    await store.mutate(projectId, (p) => {
      p.invariants = 'Без меты';
    });
    const state = await service.get(projectId);
    expect(state.items).toEqual([{ id: 'legacy', text: 'Без меты' }]);
    expect('createdBy' in state.items[0]!).toBe(false);
  });

  it('set: текст → один элемент с id/автором/временем, пустой текст → пустой список', async () => {
    const state = await service.set(projectId, 'Правило 1', { actor: 'alice' });
    expect(state.items).toHaveLength(1);
    expect(state.items[0]!.id).not.toBe(LEGACY_PROJECT_INVARIANT_ID);
    expect(state.items[0]!.text).toBe('Правило 1');
    expect(state.items[0]!.createdBy).toBe('alice');
    expect(state.items[0]!.createdAt).toBeTruthy();
    expect(state.invariants).toBe('Правило 1');

    const cleared = await service.set(projectId, '   ', { actor: 'bob' });
    expect(cleared.items).toEqual([]);
    expect(cleared.invariants).toBe('');
  });

  it('set: совместимость — текст больше 8 KiB (но ≤ 64 КиБ) допустим одним элементом', async () => {
    const text = 'x'.repeat(MARKDOWN_LIMITS.invariantItem + 100);
    const state = await service.set(projectId, text);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]!.text).toBe(text);
    expect(state.invariants).toBe(text);
  });

  it('add/update/remove: список, авторство и производный текст', async () => {
    const added = await service.add(projectId, ' Первое ', { actor: 'alice' });
    expect(added.items).toHaveLength(1);
    const first = added.items[0]!;
    expect(first.text).toBe('Первое');
    expect(first.createdBy).toBe('alice');
    expect(first.createdAt).toBeTruthy();
    expect(added.invariants).toBe('Первое');

    const second = await service.add(projectId, 'Второе', { actor: 'bob' });
    expect(second.items).toHaveLength(2);
    expect(second.invariants).toBe('Первое\n\nВторое');

    const updated = await service.update(projectId, first.id, 'Первое (правка)', { actor: 'carol' });
    const afterUpdate = updated.items.find((i) => i.id === first.id)!;
    expect(afterUpdate.text).toBe('Первое (правка)');
    expect(afterUpdate.createdBy).toBe('alice');
    expect(afterUpdate.createdAt).toBe(first.createdAt);
    expect(afterUpdate.updatedBy).toBe('carol');
    expect(afterUpdate.updatedAt).toBeTruthy();
    expect(updated.invariants).toBe('Первое (правка)\n\nВторое');

    const removed = await service.remove(projectId, first.id, { actor: 'carol' });
    expect(removed.items.map((i) => i.id)).toEqual([second.items[1]!.id]);
    expect(removed.invariants).toBe('Второе');
    expect((await store.load(projectId))!.invariants).toBe('Второе');
  });

  it('legacy материализуется при первой мутации с сохранением id legacy', async () => {
    await store.mutate(projectId, (p) => {
      p.invariants = 'Старое правило';
      p.invariantsMeta = { createdBy: 'old', createdAt: '2026-01-01T00:00:00.000Z' };
    });
    const state = await service.add(projectId, 'Новое правило', { actor: 'alice' });
    expect(state.items).toHaveLength(2);
    expect(state.items[0]).toEqual({
      id: LEGACY_PROJECT_INVARIANT_ID,
      text: 'Старое правило',
      createdBy: 'old',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(state.items[1]!.text).toBe('Новое правило');
    expect(state.invariants).toBe('Старое правило\n\nНовое правило');
    const stored = (await store.load(projectId))!;
    expect(Array.isArray(stored.invariantsList)).toBe(true);
    expect(stored.invariantsList![0]!.id).toBe(LEGACY_PROJECT_INVARIANT_ID);
  });

  it('лимиты: пустой текст, элемент 8 КиБ, 200 элементов, суммарный 64 КиБ', async () => {
    await expect(service.add(projectId, '   ')).rejects.toThrow(ProjectInvariantsValidationError);
    await expect(
      service.add(projectId, 'x'.repeat(MARKDOWN_LIMITS.invariantItem + 1)),
    ).rejects.toThrow(ProjectInvariantsLimitExceededError);

    await service.add(projectId, 'item', { actor: 'alice' });
    const id = (await service.get(projectId)).items[0]!.id;
    await expect(service.update(projectId, id, '')).rejects.toThrow(ProjectInvariantsValidationError);
    await expect(
      service.update(projectId, id, 'x'.repeat(MARKDOWN_LIMITS.invariantItem + 1)),
    ).rejects.toThrow(ProjectInvariantsLimitExceededError);
    await expect(service.update(projectId, 'missing', 'x')).rejects.toThrow(ProjectInvariantNotFoundError);
    await expect(service.remove(projectId, 'missing')).rejects.toThrow(ProjectInvariantNotFoundError);

    // 200 элементов: 201-й — отказ; сам список из 200 не падает.
    const many = Array.from({ length: PROJECT_INVARIANTS_MAX }, (_, i) => ({
      id: `i-${i}`, text: `p${i}`,
    }));
    await store.mutate(projectId, (p) => {
      p.invariantsList = many;
      p.invariants = many.map((x) => x.text).join('\n\n');
    });
    await expect(service.add(projectId, 'overflow')).rejects.toThrow(ProjectInvariantsValidationError);

    // Суммарный лимит 64 КиБ: 8 элементов по 8 КиБ = 64 КиБ, ещё один — перебор.
    const big = 'x'.repeat(MARKDOWN_LIMITS.invariantItem);
    const totalItems = Array.from({ length: 8 }, (_, i) => ({ id: `b-${i}`, text: big }));
    await store.mutate(projectId, (p) => {
      p.invariantsList = totalItems;
      p.invariants = totalItems.map((x) => x.text).join('\n\n');
    });
    await expect(service.add(projectId, 'y')).rejects.toThrow(ProjectInvariantsLimitExceededError);
  });

  it('applyProjectInvariantsText: текст → один элемент и синхронизация производной строки', () => {
    const project = {
      id: projectId,
      invariants: 'старое',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as Parameters<typeof applyProjectInvariantsText>[0];
    applyProjectInvariantsText(project as never, ' новое ', 'alice', '2026-01-02T00:00:00.000Z');
    const p = project as unknown as { invariants: string; invariantsList: Array<{ id: string; text: string; createdBy?: string }>; updatedAt: string };
    expect(p.invariants).toBe('новое');
    expect(p.invariantsList).toHaveLength(1);
    expect(p.invariantsList[0]!.text).toBe('новое');
    expect(p.invariantsList[0]!.createdBy).toBe('alice');
    expect(p.updatedAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('stampInvariantsMeta: единый шов штамповки меты (используется PATCH /projects/:id)', async () => {
    const project = (await store.load(projectId))!;
    const now = '2026-01-01T00:00:00.000Z';
    stampInvariantsMeta(project, 'alice', now);
    expect(project.invariantsMeta).toEqual({
      createdBy: 'alice',
      createdAt: now,
      updatedBy: 'alice',
      updatedAt: now,
    });

    stampInvariantsMeta(project, 'bob', '2026-01-02T00:00:00.000Z');
    expect(project.invariantsMeta).toEqual({
      createdBy: 'alice',
      createdAt: now,
      updatedBy: 'bob',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });
});
