/**
 * ADR-160 (Ф11): тесты файловых миграций данных памяти (эквивалент PG 059–062):
 * fixtures старого namespace/проекта/пайплайна/настроек → после применения
 * данные преобразованы; повторный прогон — 0 изменений.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PermissionConfig, PipelineSpec, Project } from '@itphx/synth-shared';
import { SessionManager } from '../sessions/manager.js';
import { FileStore } from './file-store.js';
import { FileMemoryFactStore } from './file-memory-fact-store.js';
import { FileMemoryIndexStore } from './file-memory-index-store.js';
import { FilePipelineStore } from './file-pipeline-store.js';
import { FileProjectPipelineStore } from './file-project-pipeline-store.js';
import { ProjectStore } from './project-store.js';
import { RuntimeSettingsStore } from './runtime-settings.js';
import {
  DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION,
  MEMORY_NAMESPACE_RENAME_MIGRATION,
  MEMORY_SCOPES_MIGRATION,
  NEW_MEMORY_NAMESPACE,
  OLD_MEMORY_NAMESPACE,
  PROJECT_MEMORY_PROVIDER_MIGRATION,
  renameMemoryToolNames,
} from './memory-migrations.js';
import type { MemoryFactRecord } from './ports/memory-fact-repository.js';
import type { MemoryIndexRecord } from './ports/memory-index-repository.js';
import { runMigrations, SCHEMA_VERSION } from './instance-meta.js';

const OLD_SEARCH = 'plugin_synth_plugin_memory_memory_search';
const NEW_SEARCH = 'plugin_synth_memory_search';
const OLD_WRITE = 'plugin_synth_plugin_memory_memory_write';
const NEW_WRITE = 'plugin_synth_memory_write';
const OLD_CONSOLIDATE = 'plugin_synth_plugin_memory_memory_consolidate';
const NEW_CONSOLIDATE = 'plugin_synth_memory_consolidate';

const AT = '2026-01-01T00:00:00.000Z';

function fact(id: string, overrides: Partial<MemoryFactRecord> = {}): MemoryFactRecord {
  return {
    id,
    namespace: OLD_MEMORY_NAMESPACE,
    version: 1,
    text: `факт ${id}`,
    kind: 'decision',
    projectId: 'p-1',
    provenance: { sourceKind: 'session', sourceId: 's-1', capturedAt: AT },
    confidence: 0.8,
    status: 'active',
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function index(id: string, overrides: Partial<MemoryIndexRecord> = {}): MemoryIndexRecord {
  return {
    id,
    namespace: OLD_MEMORY_NAMESPACE,
    name: id,
    providerId: OLD_MEMORY_NAMESPACE,
    projectId: 'p-1',
    scope: 'project',
    source: { kind: 'project' },
    state: 'ready',
    generation: 1,
    fingerprint: { model: 'embed', dimension: 8, chunkerVersion: 'v1' },
    stats: { documents: 0, chunks: 0, updatedAt: AT },
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function specWithOldTools(): PipelineSpec {
  return {
    id: 'p',
    name: 'P',
    mode: 'act',
    nodes: [
      {
        id: 'n1',
        kind: 'tool',
        tool: OLD_SEARCH,
        prompt: `запиши через ${OLD_WRITE} и ${OLD_CONSOLIDATE}`,
      },
    ],
    exits: [{ kind: 'none' }],
  } as unknown as PipelineSpec;
}

describe('renameMemoryToolNames (чистая функция)', () => {
  it('заменяет имена в строках, массивах и ключах объектов', () => {
    const input = {
      [OLD_SEARCH]: 'allow',
      tools: [OLD_WRITE, 'other'],
      nested: { text: `вызови ${OLD_CONSOLIDATE}` },
    };
    const result = renameMemoryToolNames(input);
    expect(result.changed).toBe(true);
    expect(result.value).toEqual({
      [NEW_SEARCH]: 'allow',
      tools: [NEW_WRITE, 'other'],
      nested: { text: `вызови ${NEW_CONSOLIDATE}` },
    });
  });

  it('не трогает данные без старых имён (changed=false)', () => {
    const input = { rules: { other_tool: 'deny' }, text: 'память' };
    const result = renameMemoryToolNames(input);
    expect(result.changed).toBe(false);
    expect(result.value).toEqual(input);
  });
});

describe('файловые миграции памяти ADR-160 (Ф11)', () => {
  let tmpDir: string;
  let settingsStore: RuntimeSettingsStore;
  let memoryFacts: FileMemoryFactStore;
  let memoryIndexes: FileMemoryIndexStore;
  let projectStore: ProjectStore;
  let projectPipelines: FileProjectPipelineStore;
  let legacyPipelines: FilePipelineStore;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-memory-migrations-'));
    settingsStore = new RuntimeSettingsStore({ dataDir: tmpDir });
    memoryFacts = new FileMemoryFactStore({ dataDir: tmpDir });
    memoryIndexes = new FileMemoryIndexStore({ dataDir: tmpDir });
    projectStore = new ProjectStore({ dataDir: tmpDir });
    projectPipelines = new FileProjectPipelineStore({ dataDir: tmpDir });
    legacyPipelines = new FilePipelineStore({ dataDir: tmpDir });
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('dry-run показывает новые шаги; применение преобразует fixtures; повтор — 0 изменений', async () => {
    // ── Fixtures ──────────────────────────────────────────────────────────
    await memoryFacts.save(fact('f-project'));
    await memoryFacts.save(fact('f-instance', { projectId: undefined }));
    await memoryFacts.save(
      fact('f-already-new', {
        namespace: NEW_MEMORY_NAMESPACE,
        audience: 'agent',
        scope: 'instance',
        agentRole: 'fixer',
        tags: ['tag'],
      }),
    );
    await memoryIndexes.saveIndex(index('idx-1'));

    const enabled = projectStore.create('Enabled', 'local');
    enabled.memory = { enabled: true } as unknown as Project['memory'];
    await projectStore.save(enabled);
    const disabled = projectStore.create('Disabled', 'local');
    disabled.memory = { enabled: false } as unknown as Project['memory'];
    await projectStore.save(disabled);
    const absent = projectStore.create('Absent', 'local');
    await projectStore.save(absent);
    const provider = projectStore.create('Provider', 'local');
    provider.memory = { provider: 'other-provider' };
    await projectStore.save(provider);

    await projectPipelines.savePipeline({
      id: 'builtin:memory-reindex',
      scope: 'instance',
      name: 'Память: переиндексация',
      draft: specWithOldTools(),
      draftVersion: 1,
      publishedVersion: 1,
      createdAt: AT,
      updatedAt: AT,
    });
    await projectPipelines.saveVersion({
      pipelineId: 'builtin:memory-reindex',
      version: 1,
      spec: specWithOldTools(),
      publishedAt: AT,
    });
    await projectPipelines.savePipeline({
      id: 'plugin:synth-memory:reindex',
      scope: 'instance',
      name: 'Память: переиндексация (плагин)',
      draft: specWithOldTools(),
      draftVersion: 1,
      createdAt: AT,
      updatedAt: AT,
    });
    await projectPipelines.saveVersion({
      pipelineId: 'plugin:synth-memory:reindex',
      version: 1,
      spec: specWithOldTools(),
      publishedAt: AT,
    });

    await legacyPipelines.saveDefinition({
      id: 'builtin:memory-consolidation',
      name: 'Память: консолидация',
      steps: [{ id: 's1', kind: 'agent', prompt: `вызови ${OLD_WRITE}` }],
      createdAt: AT,
      updatedAt: AT,
    });
    await legacyPipelines.saveDefinition({
      id: 'custom:memory-workflow',
      name: 'Произвольный',
      steps: [{ id: 's1', kind: 'agent', prompt: `вызови ${OLD_WRITE}` }],
      createdAt: AT,
      updatedAt: AT,
    });

    await settingsStore.setPermissionRules({ [OLD_SEARCH]: 'allow', other_tool: 'deny' });
    await settingsStore.setToolsDisabled({ capabilities: [], tools: [OLD_WRITE, 'other'] });

    const session = await sessionManager.createSession({});
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.settings.permission = {
        rules: { [OLD_CONSOLIDATE]: 'allow' },
        askTimeoutMs: 30_000,
      } as PermissionConfig;
    });

    const deps = {
      settingsStore,
      sessionManager,
      memoryFacts,
      memoryIndexes,
      projects: projectStore,
      projectPipelines,
      pipelines: legacyPipelines,
    };

    // ── dry-run: план содержит новые шаги, данные не изменены ────────────
    const dry = await runMigrations({ dataDir: tmpDir, deps, dryRun: true });
    expect(dry.planned).toEqual(
      expect.arrayContaining([
        MEMORY_NAMESPACE_RENAME_MIGRATION,
        PROJECT_MEMORY_PROVIDER_MIGRATION,
        DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION,
        MEMORY_SCOPES_MIGRATION,
      ]),
    );
    expect(dry.applied).toEqual([]);
    expect(dry.updated).toBe(0);
    expect((await memoryFacts.get('f-project'))?.namespace).toBe(OLD_MEMORY_NAMESPACE);
    expect(await projectPipelines.getPipeline('builtin:memory-reindex')).not.toBeNull();

    // ── применение ───────────────────────────────────────────────────────
    const first = await runMigrations({ dataDir: tmpDir, deps });
    expect(first.applied).toEqual(
      expect.arrayContaining([
        MEMORY_NAMESPACE_RENAME_MIGRATION,
        PROJECT_MEMORY_PROVIDER_MIGRATION,
        DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION,
        MEMORY_SCOPES_MIGRATION,
      ]),
    );
    expect(first.updated).toBeGreaterThan(0);

    // Факты: namespace переименован, audience/scope бэкфиллены.
    const migratedProject = await memoryFacts.get('f-project');
    expect(migratedProject?.namespace).toBe(NEW_MEMORY_NAMESPACE);
    expect(migratedProject?.audience).toBe('shared');
    expect(migratedProject?.scope).toBe('project');
    expect(migratedProject?.createdAt).toBe(AT);
    const migratedInstance = await memoryFacts.get('f-instance');
    expect(migratedInstance?.namespace).toBe(NEW_MEMORY_NAMESPACE);
    expect(migratedInstance?.audience).toBe('shared');
    expect(migratedInstance?.scope).toBe('instance');
    // Уже новый факт не перетёрт бэкфиллом.
    const alreadyNew = await memoryFacts.get('f-already-new');
    expect(alreadyNew?.audience).toBe('agent');
    expect(alreadyNew?.scope).toBe('instance');
    expect(alreadyNew?.agentRole).toBe('fixer');
    expect(alreadyNew?.tags).toEqual(['tag']);

    // Индексы: namespace и providerId.
    const migratedIndex = await memoryIndexes.getIndex('idx-1');
    expect(migratedIndex?.namespace).toBe(NEW_MEMORY_NAMESPACE);
    expect(migratedIndex?.providerId).toBe(NEW_MEMORY_NAMESPACE);

    // Проекты: enabled → provider, false → {}, отсутствие/новый вид не тронуты.
    expect((await projectStore.load(enabled.id))?.memory).toEqual({ provider: 'synth-memory' });
    expect((await projectStore.load(disabled.id))?.memory).toEqual({});
    expect((await projectStore.load(absent.id))?.memory).toBeUndefined();
    expect((await projectStore.load(provider.id))?.memory).toEqual({ provider: 'other-provider' });

    // Пайплайны: builtin:memory-* удалены (вместе с версиями), плагинный —
    // с именами тулов нового вида.
    expect(await projectPipelines.getPipeline('builtin:memory-reindex')).toBeNull();
    expect(await projectPipelines.listVersions('builtin:memory-reindex')).toEqual([]);
    const pluginPipeline = await projectPipelines.getPipeline('plugin:synth-memory:reindex');
    expect(pluginPipeline?.draft?.nodes[0]?.tool).toBe(NEW_SEARCH);
    expect(pluginPipeline?.draft?.nodes[0]?.prompt).toContain(NEW_WRITE);
    expect(pluginPipeline?.draft?.nodes[0]?.prompt).toContain(NEW_CONSOLIDATE);
    const pluginVersion = await projectPipelines.getVersion('plugin:synth-memory:reindex', 1);
    expect(pluginVersion?.spec.nodes[0]?.tool).toBe(NEW_SEARCH);

    // Legacy-определения: builtin удалён, остальные имена переименованы.
    expect(await legacyPipelines.getDefinition('builtin:memory-consolidation')).toBeNull();
    const custom = await legacyPipelines.getDefinition('custom:memory-workflow');
    expect(custom?.steps[0]?.prompt).toContain(NEW_WRITE);

    // Настройки инстанса: permission.rules и toolsDisabled.
    expect(await settingsStore.getPermissionRules()).toEqual({
      [NEW_SEARCH]: 'allow',
      other_tool: 'deny',
    });
    expect(await settingsStore.getToolsDisabled()).toEqual({
      capabilities: [],
      tools: [NEW_WRITE, 'other'],
    });

    // Сессионные правила permission.rules.
    const loadedSession = await sessionManager.getSession(session.id);
    expect(loadedSession?.settings.permission?.rules).toEqual({ [NEW_CONSOLIDATE]: 'allow' });

    // ── повторный прогон: 0 изменений ────────────────────────────────────
    const second = await runMigrations({ dataDir: tmpDir, deps });
    expect(second.applied).toEqual([]);
    expect(second.updated).toBe(0);
    expect(second.planned).toEqual([]);
  });

  it('SCHEMA_VERSION включает шаги 5–8 (версия 8)', () => {
    expect(SCHEMA_VERSION).toBe(8);
  });

  it('маркеры миграций не дают повторно менять данные (прямой вызов)', async () => {
    const { migrateMemoryNamespaceRename } = await import('./memory-migrations.js');
    await memoryFacts.save(fact('f-1'));
    const first = await migrateMemoryNamespaceRename({ settingsStore, memoryFacts });
    expect(first).toBe(1);
    const second = await migrateMemoryNamespaceRename({ settingsStore, memoryFacts });
    expect(second).toBe(0);
    expect((await memoryFacts.get('f-1'))?.namespace).toBe(NEW_MEMORY_NAMESPACE);
  });
});
