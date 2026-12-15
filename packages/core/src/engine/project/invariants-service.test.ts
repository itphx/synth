import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../../storage/project-store.js';
import {
  ProjectInvariantsService,
  stampInvariantsMeta,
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
