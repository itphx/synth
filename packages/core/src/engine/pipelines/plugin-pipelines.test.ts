/**
 * ADR-160 (Ф10): шаблоны пайплайнов плагинов инстанса — синхронизация из
 * активаций плагинов (`provides.pipelines[].definition`).
 *
 * Проверяется: создание записей шаблонов из манифеста, идемпотентность
 * (существующий не перезаписывается), удаление записей неактивного плагина /
 * плагина без пайплайна, неприкосновенность legacy `builtin` (миграция Ф11).
 */
import type { PackPipelineProvide, PackProvides } from '@itphx/synth-shared';
import { describe, expect, it } from 'vitest';

import { MemoryProjectPipelineRepository } from '../../storage/memory/pipelines.js';
import type { ProjectPipelineRepository } from '../../storage/ports/project-pipeline-repository.js';
import type { PluginActivationHandle } from '../plugins/activation.js';
import { syncPluginPipelines } from './plugin-pipelines.js';

/** Активация плагина для теста (минимальный `provides`). */
function activation(
  plugin: string,
  version: string,
  pipelines: PackPipelineProvide[],
): PluginActivationHandle {
  return {
    plugin,
    version,
    activatedAt: '2026-01-01T00:00:00.000Z',
    provides: { pipelines } as unknown as PackProvides,
    disposers: [],
  };
}

/** Пайплайн-вклад с inline-спецификацией (форма `PipelineSpec` без серверных полей). */
function provide(id: string, overrides: Record<string, unknown> = {}): PackPipelineProvide {
  return {
    id,
    definition: {
      id,
      name: 'Тестовый пайплайн',
      description: 'Описание тестового пайплайна',
      mode: 'act',
      io: { input: { type: 'object', properties: {} } },
      nodes: [
        {
          id: 'step',
          kind: 'tool',
          title: 'Шаг',
          tool: 'plugin_demo_tool',
          toolArgs: { a: 1 },
          timeoutSec: 30,
        },
      ],
      exits: [{ kind: 'none' }],
      ...overrides,
    },
  } as unknown as PackPipelineProvide;
}

describe('syncPluginPipelines (ADR-160 Ф10)', () => {
  it('создаёт шаблоны инстанса из активных плагинов с провенансом и версией 1', async () => {
    const pipelines = new MemoryProjectPipelineRepository();
    const id = 'plugin:demo:flow';
    const result = await syncPluginPipelines(
      {
        pipelines,
        activations: [activation('demo', '1.2.3', [provide(id)])],
      },
      () => '2026-01-01T00:00:00.000Z',
    );

    expect(result.created).toEqual([id]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.removed).toEqual([]);

    const record = await pipelines.getPipeline(id);
    expect(record).not.toBeNull();
    expect(record!.scope).toBe('instance');
    expect(record!.projectId).toBeUndefined();
    expect(record!.name).toBe('Тестовый пайплайн');
    expect(record!.description).toBe('Описание тестового пайплайна');
    expect(record!.draftVersion).toBe(1);
    expect(record!.publishedVersion).toBe(1);
    expect(record!.installedBy).toEqual({ pack: 'demo', version: '1.2.3' });
    expect(record!.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(record!.draft?.id).toBe(id);
    expect(record!.draft?.version).toBe(1);
    expect(record!.draft?.status).toBe('draft');
    expect(record!.draft?.nodes[0]).toMatchObject({
      id: 'step',
      kind: 'tool',
      tool: 'plugin_demo_tool',
    });

    const version = await pipelines.getVersion(id, 1);
    expect(version).not.toBeNull();
    expect(version!.spec.id).toBe(id);
    expect(version!.spec.version).toBe(1);
    expect(version!.spec.status).toBe('published');
    expect(version!.publishedBy).toBe('system');
    expect(version!.publishedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('идемпотентен: повторный вызов не перезаписывает существующий шаблон и версии', async () => {
    const pipelines = new MemoryProjectPipelineRepository();
    const id = 'plugin:demo:flow';
    await syncPluginPipelines(
      { pipelines, activations: [activation('demo', '1.0.0', [provide(id)])] },
      () => '2026-01-01T00:00:00.000Z',
    );
    const first = await pipelines.getPipeline(id);

    const second = await syncPluginPipelines(
      {
        pipelines,
        activations: [
          activation('demo', '2.0.0', [provide(id, { name: 'Изменённое имя' })]),
        ],
      },
      () => '2026-02-02T00:00:00.000Z',
    );

    expect(second.created).toEqual([]);
    expect(second.skipped).toEqual([id]);
    expect(second.removed).toEqual([]);

    const record = await pipelines.getPipeline(id);
    expect(record!.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(record!.updatedAt).toBe(first!.updatedAt);
    expect(record!.name).toBe('Тестовый пайплайн');
    expect(record!.installedBy).toEqual({ pack: 'demo', version: '1.0.0' });
    expect(await pipelines.listVersions(id)).toHaveLength(1);
  });

  it('удаляет шаблоны плагина, который больше не активен', async () => {
    const pipelines = new MemoryProjectPipelineRepository();
    const id = 'plugin:demo:flow';
    await syncPluginPipelines(
      { pipelines, activations: [activation('demo', '1.0.0', [provide(id)])] },
      () => '2026-01-01T00:00:00.000Z',
    );
    expect(await pipelines.getPipeline(id)).not.toBeNull();

    const result = await syncPluginPipelines(
      { pipelines, activations: [] },
      () => '2026-01-01T00:00:00.000Z',
    );

    expect(result.removed).toEqual([id]);
    expect(result.failed).toEqual([]);
    expect(await pipelines.getPipeline(id)).toBeNull();
    expect(await pipelines.getVersion(id, 1)).toBeNull();
  });

  it('плагин без provides.pipelines: шаблоны не создаются, прежние записи удаляются', async () => {
    const pipelines = new MemoryProjectPipelineRepository();
    const id = 'plugin:demo:flow';
    await syncPluginPipelines(
      { pipelines, activations: [activation('demo', '1.0.0', [provide(id)])] },
      () => '2026-01-01T00:00:00.000Z',
    );

    const result = await syncPluginPipelines(
      {
        pipelines,
        activations: [activation('demo', '1.1.0', [])],
      },
      () => '2026-01-01T00:00:00.000Z',
    );

    expect(result.created).toEqual([]);
    expect(result.removed).toEqual([id]);
    expect(await pipelines.getPipeline(id)).toBeNull();
  });

  it('не трогает legacy-шаблоны builtin (их удаляет миграция Ф11)', async () => {
    const pipelines = new MemoryProjectPipelineRepository();
    const id = 'builtin:memory-reindex';
    await pipelines.savePipeline({
      id,
      scope: 'instance',
      name: 'Память: переиндексация проекта',
      draftVersion: 1,
      publishedVersion: 1,
      installedBy: { pack: 'builtin', version: '1' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const result = await syncPluginPipelines({ pipelines, activations: [] });

    expect(result.removed).toEqual([]);
    expect(await pipelines.getPipeline(id)).not.toBeNull();
  });

  it('плагин объявляет пайплайн без definition/legacy-определением — пропуск, не ошибка', async () => {
    const pipelines = new MemoryProjectPipelineRepository();
    const warnings: string[] = [];
    const result = await syncPluginPipelines({
      pipelines,
      activations: [
        activation('demo', '1.0.0', [
          { id: 'plugin:demo:path-only', path: 'pipelines/flow.yaml' },
          {
            id: 'plugin:demo:legacy',
            definition: { id: 'plugin:demo:legacy', name: 'Legacy', steps: [{ id: 's1' }] },
          } as unknown as PackPipelineProvide,
        ]),
      ],
      logger: { warn: (message) => warnings.push(message) },
    });

    expect(result.created).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.skipped).toEqual(['plugin:demo:path-only', 'plugin:demo:legacy']);
    expect(warnings.join(' ')).toContain('без inline definition');
    expect(warnings.join(' ')).toContain('не является спецификацией движка');
  });

  it('ошибка записи не пробрасывается — шаблон попадает в failed', async () => {
    const broken: ProjectPipelineRepository = {
      getPipeline: async () => null,
      listPipelines: async () => [],
      deletePipeline: async () => false,
      saveVersion: async () => undefined,
      getVersion: async () => null,
      listVersions: async () => [],
      savePipeline: async () => {
        throw new Error('storage unavailable');
      },
    };
    const warnings: string[] = [];
    const result = await syncPluginPipelines({
      pipelines: broken,
      activations: [
        activation('demo', '1.0.0', [provide('plugin:demo:flow')]),
      ],
      logger: { warn: (message) => warnings.push(message) },
    });

    expect(result.created).toEqual([]);
    expect(result.failed).toEqual(['plugin:demo:flow']);
    expect(warnings.join(' ')).toContain('storage unavailable');
  });
});
