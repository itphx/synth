/**
 * ADR-160 (Ф10): манифест плагина памяти объявляет `provides.pipelines` —
 * шаблоны пайплайнов памяти (`plugin:synth-memory:*`) с inline-определениями
 * формата спецификации движка (`PipelineSpec` без серверных полей).
 */
import { readFile } from 'node:fs/promises';

import {
  packManifestSchema,
  pipelineSpecSchema,
  validatePackManifest,
  validatePipelineSpec,
} from '@itphx/synth-shared';
import type { PackPipelineSpecDefinition } from '@itphx/synth-shared';
import { describe, expect, it } from 'vitest';

const EXPECTED_IDS = [
  'plugin:synth-memory:consolidation',
  'plugin:synth-memory:consolidate-facts',
  'plugin:synth-memory:reindex',
];

async function loadManifestJson(): Promise<Record<string, unknown>> {
  const raw = await readFile(new URL('../synth.pack', import.meta.url), 'utf-8');
  return JSON.parse(raw) as Record<string, unknown>;
}

/** Пайплайны из разобранного манифеста (`provides.pipelines`). */
function pipelinesOf(manifest: unknown): Array<{
  id: string;
  definition?: PackPipelineSpecDefinition;
}> {
  const provides = (manifest as { provides?: { pipelines?: unknown } }).provides;
  const list = provides?.pipelines;
  return Array.isArray(list) ? (list as Array<{ id: string; definition?: PackPipelineSpecDefinition }>) : [];
}

describe('synth.pack плагина памяти — provides.pipelines (ADR-160 Ф10)', () => {
  it('манифест валиден по packManifestSchema и validatePackManifest', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    expect(validatePackManifest(json)).toEqual([]);
    expect(pipelinesOf(parsed).map((item) => item.id)).toEqual(EXPECTED_IDS);
  });

  it('каждое определение — валидная спецификация движка (nodes/exits/mode)', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    for (const pipeline of pipelinesOf(parsed)) {
      expect(pipeline.definition, pipeline.id).toBeDefined();
      const definition = pipeline.definition!;
      // Серверные поля (`version`/`status`) проставляет синхронизация шаблонов.
      expect(definition.version, pipeline.id).toBeUndefined();
      expect(definition.status, pipeline.id).toBeUndefined();
      const spec = pipelineSpecSchema.parse({
        ...definition,
        id: pipeline.id,
        version: 1,
        status: 'draft',
      });
      expect(validatePipelineSpec(spec), pipeline.id).toEqual({ ok: true });
    }
  });

  it('тулы в шагах — полные имена плагина (consolidate, index)', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    const byId = new Map(pipelinesOf(parsed).map((item) => [item.id, item.definition!]));

    const consolidate = byId.get('plugin:synth-memory:consolidate-facts')!;
    expect(consolidate.nodes[0]).toMatchObject({
      kind: 'tool',
      tool: 'plugin_synth_memory_consolidate',
      toolArgs: { dryRun: false },
    });

    const reindex = byId.get('plugin:synth-memory:reindex')!;
    expect(reindex.nodes[0]).toMatchObject({
      kind: 'tool',
      tool: 'plugin_synth_memory_index',
      toolArgs: { action: 'rebuild_all', wait: true },
    });
  });

  it('промпт консолидации ссылается на полное имя тула записи факта', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    const consolidation = pipelinesOf(parsed).find(
      (item) => item.id === 'plugin:synth-memory:consolidation',
    )!;
    expect(consolidation.definition!.nodes).toHaveLength(1);
    const node = consolidation.definition!.nodes[0]!;
    expect(node.kind).toBe('agent');
    expect(node.agent).toBe('assistant');
    expect(node.prompt).toContain('read_session_reference');
    expect(node.prompt).toContain('plugin_synth_memory_write');
    expect(node.prompt).not.toContain('`memory_write`');
    expect(consolidation.definition!.vars?.sessionId).toBe('trigger.payload.sessionId');
  });
});
