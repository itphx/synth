import { describe, it, expect } from 'vitest';
import type { Project } from '@itphx/synth-shared';
import { nowISO } from '@itphx/synth-shared';
import {
  serializeProjectSummary,
  serializeProjectArchive,
  deserializeProjectInvariantsList,
} from './serialize.js';

function makeProject(over: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'P',
    ownerId: 'u1',
    members: { u1: 'owner' as Project['members'][string] },
    description: '',
    currentTask: '',
    invariants: '',
    statusMessages: [],
    createdAt: nowISO(),
    updatedAt: nowISO(),
    ...over,
  };
}

describe('serializeProjectSummary — invariants_list', () => {
  it('legacy-проект: invariants_list — один элемент id legacy (мета из invariants_meta)', () => {
    const dto = serializeProjectSummary(makeProject({
      invariants: 'старое правило',
      invariantsMeta: { createdBy: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
    })) as unknown as {
      invariants: string;
      invariants_list: Array<Record<string, unknown>>;
    };
    expect(dto.invariants).toBe('старое правило');
    expect(dto.invariants_list).toEqual([{
      id: 'legacy',
      text: 'старое правило',
      createdBy: 'old',
      createdAt: '2026-01-01T00:00:00.000Z',
    }]);
  });

  it('список есть — отдаётся как есть; производная строка не подменяется', () => {
    const list = [
      { id: 'i1', text: 'Первое', createdBy: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'i2', text: 'Второе', updatedBy: 'bob', updatedAt: '2026-01-02T00:00:00.000Z' },
    ];
    const dto = serializeProjectSummary(makeProject({
      invariants: 'Первое\n\nВторое',
      invariantsList: list,
    })) as unknown as {
      invariants: string;
      invariants_list: unknown[];
    };
    expect(dto.invariants).toBe('Первое\n\nВторое');
    expect(dto.invariants_list).toEqual(list);
  });

  it('serializeProjectArchive наследует invariants_list', () => {
    const dto = serializeProjectArchive(makeProject({
      invariants: 'Правило',
      invariantsList: [{ id: 'i1', text: 'Правило' }],
    })) as unknown as { invariants_list: unknown[] };
    expect(dto.invariants_list).toEqual([{ id: 'i1', text: 'Правило' }]);
  });
});

describe('deserializeProjectInvariantsList', () => {
  it('не массив → undefined (legacy-формат)', () => {
    expect(deserializeProjectInvariantsList(undefined)).toBeUndefined();
    expect(deserializeProjectInvariantsList(null)).toBeUndefined();
    expect(deserializeProjectInvariantsList('x')).toBeUndefined();
  });

  it('минимальная валидация: объекты с text, camelCase-мета, id назначается при отсутствии', () => {
    const list = deserializeProjectInvariantsList([
      { id: 'i1', text: ' Первое ', createdBy: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
      { text: 'Второе', updatedBy: 'bob', updatedAt: '2026-01-02T00:00:00.000Z', junk: 1 },
      { text: '   ' },
      'строка',
      { id: 'bad' },
    ]);
    expect(list).toHaveLength(2);
    expect(list![0]).toEqual({
      id: 'i1',
      text: 'Первое',
      createdBy: 'alice',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(list![1]!.id).toBeTruthy();
    expect(list![1]!.text).toBe('Второе');
    expect(list![1]!.updatedBy).toBe('bob');
    expect(list![1]!.updatedAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('пустой массив → пустой список (не undefined)', () => {
    expect(deserializeProjectInvariantsList([])).toEqual([]);
  });
});
