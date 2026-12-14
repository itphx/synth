/**
 * ADR-160 (Ф5): манифест плагина памяти объявляет `provides.settings` —
 * схема валидна, дефолты схемы совпадают с дефолтами плагина, а значения
 * настроек проверяются `validateSettingsValue`.
 */
import { readFile } from 'node:fs/promises';

import {
  packManifestSchema,
  packSettingsProvideSchema,
  validatePackManifest,
  validateSettingsValue,
} from '@itphx/synth-shared';
import { describe, expect, it } from 'vitest';

import { resolveMemorySettings } from './settings.js';

async function loadManifestJson(): Promise<unknown> {
  const raw = await readFile(new URL('../synth.pack', import.meta.url), 'utf-8');
  return JSON.parse(raw);
}

/** Object-поле схемы (по имени). */
function objectDefaults(
  properties: Record<string, { type: string; default?: unknown; properties?: Record<string, { default?: unknown }> }>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(properties)) {
    if (field.type === 'object' && field.properties) {
      const nested: Record<string, unknown> = {};
      for (const [nestedKey, nestedField] of Object.entries(field.properties)) {
        if (nestedField.default !== undefined) nested[nestedKey] = nestedField.default;
      }
      result[key] = nested;
    } else if (field.default !== undefined) {
      result[key] = field.default;
    }
  }
  return result;
}

describe('synth.pack плагина памяти — provides.settings (ADR-160 Ф5)', () => {
  it('манифест валиден по packManifestSchema и validatePackManifest', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    expect(parseSettings(parsed.provides)).toBeDefined();
    expect(validatePackManifest(json)).toEqual([]);
  });

  it('схема настроек объявлена и содержимое полей на месте', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    const schema = packSettingsProvideSchema.parse(
      (parsed.provides as Record<string, unknown>).settings,
    );
    const props = schema.properties ?? {};
    expect(props.factsLimit).toMatchObject({ type: 'integer', minimum: 1, maximum: 20, default: 6 });
    expect(props.recallLimit).toMatchObject({ type: 'integer', minimum: 1, maximum: 20, default: 5 });
    expect(props.minScore).toMatchObject({ type: 'number', minimum: 0, maximum: 1, default: 0.34 });
    expect(props.topK).toMatchObject({ type: 'integer', minimum: 1, maximum: 50, default: 5 });
    expect(props.consolidateThreshold).toMatchObject({
      type: 'number',
      minimum: 0.5,
      maximum: 0.99,
      default: 0.9,
    });
    expect(props.embeddingModel).toMatchObject({ type: 'string', default: '' });
    expect(props.dimensionProbeTtlMs).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 600000,
      default: 30000,
    });
    expect(props.agentMemory?.properties?.enabled).toMatchObject({ type: 'boolean', default: true });
    expect(props.agentMemory?.properties?.defaultAudience).toMatchObject({
      type: 'string',
      enum: ['agent', 'shared'],
      default: 'agent',
    });
    expect(props.agentMemory?.properties?.agentFactsLimit).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 20,
      default: 3,
    });
    expect(props.agentMemory?.properties?.allowInstanceWrite).toMatchObject({
      type: 'boolean',
      default: true,
    });
    expect(props.tags?.properties?.enabled).toMatchObject({ type: 'boolean', default: true });
    expect(props.tags?.properties?.max).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 8,
      default: 8,
    });
  });

  it('дефолты схемы совпадают с дефолтами плагина (resolveMemorySettings)', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    const schema = packSettingsProvideSchema.parse(
      (parsed.provides as Record<string, unknown>).settings,
    );
    const defaults = objectDefaults(schema.properties ?? {});
    const resolved = resolveMemorySettings({});
    expect(defaults).toMatchObject({
      factsLimit: resolved.factsLimit,
      recallLimit: resolved.recallLimit,
      minScore: resolved.minScore,
      topK: resolved.topK,
      consolidateThreshold: resolved.consolidateThreshold,
      embeddingModel: resolved.embeddingModel,
      dimensionProbeTtlMs: resolved.dimensionProbeTtlMs,
    });
    // Дефолты схемы целиком — валидное значение настроек.
    expect(validateSettingsValue(schema, defaults)).toEqual([]);
  });

  it('validateSettingsValue: значения проверяются по схеме (включая вложенные объекты)', async () => {
    const json = await loadManifestJson();
    const parsed = packManifestSchema.parse(json);
    const schema = packSettingsProvideSchema.parse(
      (parsed.provides as Record<string, unknown>).settings,
    );

    expect(
      validateSettingsValue(schema, {
        factsLimit: 10,
        agentMemory: { defaultAudience: 'shared', agentFactsLimit: 5 },
        tags: { max: 4 },
      }),
    ).toEqual([]);

    expect(validateSettingsValue(schema, { factsLimit: 0 })[0]).toContain('минимума');
    expect(validateSettingsValue(schema, { agentMemory: { defaultAudience: 'all' } })[0]).toContain(
      'одним из',
    );
    expect(validateSettingsValue(schema, { tags: { max: 99 } })[0]).toContain('максимума');
    expect(validateSettingsValue(schema, { unknown: 1 })[0]).toContain('неизвестное поле');
  });
});

/** `provides.settings` из разобранного манифеста (тип-safe помощник). */
function parseSettings(provides: unknown): unknown {
  return typeof provides === 'object' && provides !== null
    ? (provides as Record<string, unknown>).settings
    : undefined;
}
