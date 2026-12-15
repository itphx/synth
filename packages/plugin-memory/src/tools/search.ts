/**
 * М1 + М2: тул `search` — поиск по памяти плагина (точка `tools`).
 *
 * Источники выдачи:
 * - **факты** памяти — keyword-скоринг (порог `minScore` — настройка recall:
 *   явный поиск агента отдаём шире, иначе модель получала бы «ничего не
 *   найдено» там, где совпадение есть);
 * - **индексы** (если они готовы или устарели) — гибридный поиск по корпусу:
 *   keyword + вектор + RRF (`engine/search.ts`). Учитываются **и** проектные,
 *   **и** инстансные индексы (`scope: 'instance'` — общий корпус на инстанс).
 *
 * Списки сливаются **RRF** (docs/MEMORY.md §2.3): один порядок выдачи для
 * фактов и фрагментов корпуса. Каждый результат несёт **evidence** (источник,
 * строки/поколение, score) — модель видит, откуда взялось утверждение.
 *
 * Индексов нет → поведение М1 (поиск только по фактам).
 *
 * Каждый выполненный поиск сообщается хосту телеметрией (`kind: 'search'`):
 * исход (`hit`/`empty`/`error`), число строк выдачи и длительность (ADR-107).
 * Некорректные аргументы отсекаются до поиска — такой вызов телеметрии не
 * даёт (запрос не выполнялся).
 */
import type { PluginToolDefinition } from '@itphx/synth-core';
import type { z } from 'zod';

import { mergeChunkItems, reciprocalRankFusion, type SearchItem } from '../engine/search.js';
import {
  formatFactLineWithMeta,
  MemoryUnavailableError,
  type FactScope,
  type MemoryProviderLite,
} from '../provider.js';
import { array, enumOf, number, object, optional, string } from '../schema.js';
import { keywordScore } from '../scoring.js';
import { normalizeTags, DEFAULT_TAG_MAX, MAX_TAG_LENGTH, TAG_PATTERN } from '../tags.js';
import { elapsedMs, startTimer } from '../telemetry.js';

/** Локальное имя тула (в реестре — с namespace'ом, его составляет хост). */
export const MEMORY_SEARCH_TOOL_NAME = 'search';

/**
 * Схема параметров — по ней хост валидирует аргументы.
 *
 * Валидатор — собственный (`schema.ts`): бандл плагина не должен тянуть
 * сторонние зависимости (иначе скан помечает его как `caution`).
 */
export const memorySearchParameters = object({
  query: string({ min: 1, max: 500 }),
  limit: optional(number({ int: true, min: 1, max: 20 })),
  kind: optional(string({ min: 1 })),
  status: optional(enumOf(['active', 'candidate', 'all'])),
  audience: optional(enumOf(['agent', 'shared'])),
  scope: optional(enumOf(['project', 'projects', 'instance'])),
  tags: optional(array(string({ min: 1, max: MAX_TAG_LENGTH }), { max: DEFAULT_TAG_MAX })),
  agentRole: optional(string({ min: 1, max: 200 })),
});

/**
 * Явная JSON-схема параметров — то, что видит модель.
 *
 * Задаётся руками: копия zod в бандле плагина может отличаться от хоста, а
 * модель должна видеть стабильный контракт (ADR-090, §4.3).
 */
export const memorySearchJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1, maxLength: 500, description: 'Что ищем в памяти' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: 'Сколько результатов вернуть (по умолчанию 5)',
    },
    kind: {
      type: 'string',
      description: 'Вид факта: decision | constraint | reference | preference | observation',
    },
    status: {
      type: 'string',
      enum: ['active', 'candidate', 'all'],
      description: 'Статус фактов: active (по умолчанию), candidate или all',
    },
    audience: {
      type: 'string',
      enum: ['agent', 'shared'],
      description: 'Фильтр по аудитории факта: agent (личные) или shared (общие)',
    },
    scope: {
      type: 'string',
      enum: ['project', 'projects', 'instance'],
      description: 'Фильтр по скоупу факта: project, projects или instance',
    },
    tags: {
      type: 'array',
      maxItems: DEFAULT_TAG_MAX,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_TAG_LENGTH,
        pattern: TAG_PATTERN.source,
      },
      description:
        'Фильтр по тегам (латиница в нижнем регистре, ASCII, не кириллица; формат [a-z0-9][a-z0-9._-]*, до 32 символов, не больше 8; примеры: deploy, fleet): факт должен содержать все перечисленные теги',
    },
    agentRole: {
      type: 'string',
      description: 'Фильтр по роли агента-владельца факта',
    },
  },
  required: ['query'],
  additionalProperties: false,
};

/** Сколько результатов отдавать по умолчанию. */
const DEFAULT_LIMIT = 5;

/** Строка найденного фрагмента корпуса (evidence). */
export function formatChunkLine(item: SearchItem): string {
  const metadata = item.metadata ?? {};
  const path = typeof metadata.path === 'string' ? metadata.path : undefined;
  const factId = typeof metadata.factId === 'string' ? metadata.factId : undefined;
  const source = path ?? factId ?? item.documentId;
  const startLine = typeof metadata.startLine === 'number' ? metadata.startLine : undefined;
  const endLine = typeof metadata.endLine === 'number' ? metadata.endLine : undefined;
  const range =
    startLine !== undefined && endLine !== undefined ? `, ${startLine}-${endLine}` : '';
  return `- ${item.text} (src: ${source}${range}, score ${item.score.toFixed(2)})`;
}

/**
 * Тул поиска по памяти.
 *
 * Хранилище недоступно (`facade.memory === undefined`) → понятная ошибка
 * (`isError`), а не падение хода.
 */
export function createMemorySearchTool(provider: MemoryProviderLite): PluginToolDefinition {
  return {
    name: MEMORY_SEARCH_TOOL_NAME,
    description:
      'Ищет факты и фрагменты корпуса в памяти по тексту запроса. Возвращает совпавшие утверждения с источником, id и уверенностью.',
    // `PluginToolDefinition.parameters` типизирован хостом как `z.ZodTypeAny`
    // (ADR-090), а валидатор плагина — свой (без zod в бандле). Контракт
    // совпадает: хост зовёт `safeParse` и читает `error.issues`, поэтому
    // кастуем через `unknown` — типовой разрыв между двумя реализациями
    // одного контракта.
    parameters: memorySearchParameters as unknown as z.ZodTypeAny,
    jsonSchema: memorySearchJsonSchema,
    capabilities: ['memory'],
    async execute(params, ctx) {
      const parsed = memorySearchParameters.safeParse(params);
      if (!parsed.success) {
        return {
          content: `Некорректные аргументы поиска по памяти: ${parsed.error.issues
            .map((issue) => `${issue.path.join('.') || 'query'} — ${issue.message}`)
            .join('; ')}`,
          isError: true,
        };
      }
      const {
        query,
        limit = DEFAULT_LIMIT,
        kind,
        status = 'active',
        audience,
        scope: scopeFilter,
        tags: tagsArg,
        agentRole: agentRoleFilter,
      } = parsed.data;
      const startedAt = startTimer();

      try {
        const settings = provider.settings();
        // Фильтр по тегам: при выключенных тегах игнорируется; иначе
        // нормализуется и проверяется формат (лимит на факт — не про фильтр).
        let tagsFilter: string[] | undefined;
        if (tagsArg && tagsArg.length > 0 && settings.tags.enabled) {
          const normalized = normalizeTags(tagsArg, tagsArg.length);
          if (normalized.invalid.length > 0) {
            return {
              content: `Некорректные аргументы поиска по памяти: tags — недопустимые теги ${normalized.invalid.join(', ')}`,
              isError: true,
            };
          }
          tagsFilter = normalized.tags;
        }

        // Видимость запроса применяется всегда (проект и роль хода): чужие
        // agent-факты и факты других скоупов в выдачу не попадают.
        const requestScope: FactScope = {
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
          ...(ctx.agentRole ? { agentRole: ctx.agentRole } : {}),
        };
        const facts = await provider.listFacts({
          status,
          ...(kind ? { kind } : {}),
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
          ...(ctx.agentRole ? { agentRole: ctx.agentRole } : {}),
          ...(audience !== undefined ? { audience } : {}),
          ...(scopeFilter !== undefined ? { scope: scopeFilter } : {}),
          ...(tagsFilter ? { tags: tagsFilter } : {}),
          ...(agentRoleFilter ? { filterAgentRole: agentRoleFilter } : {}),
        });
        const factEntries = facts
          .map((fact) => ({ fact, score: keywordScore(query, fact.text) }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (b.fact.confidence !== a.fact.confidence) return b.fact.confidence - a.fact.confidence;
            const byUpdated = Date.parse(b.fact.updatedAt) - Date.parse(a.fact.updatedAt);
            if (!Number.isNaN(byUpdated) && byUpdated !== 0) return byUpdated;
            return a.fact.id.localeCompare(b.fact.id);
          });

        // Фрагменты корпуса — по всем пригодным индексам (проектным и
        // инстансным). `chunkId` уникален в пределах индекса, поэтому ключ
        // RRF несёт и id индекса — иначе фрагменты разных индексов с
        // одинаковым `documentId#ordinal` слились бы в один.
        const indexes = await provider.usableIndexes(ctx.projectId);
        const collected: SearchItem[] = [];
        for (const index of indexes) {
          const found = await provider.searchIndex(index.index.id, query, {
            topK: limit * 3,
            scope: requestScope,
          });
          collected.push(...found.items);
        }
        const chunkItems = mergeChunkItems(collected);

        if (factEntries.length === 0 && chunkItems.length === 0) {
          provider.recordRecall({
            kind: 'search',
            outcome: 'empty',
            hits: 0,
            durationMs: elapsedMs(startedAt),
          });
          return { content: 'Ничего не найдено.' };
        }

        const fused = reciprocalRankFusion([
          factEntries.map((entry) => ({ key: `fact:${entry.fact.id}`, score: entry.score })),
          chunkItems.map((item) => ({
            key: `chunk:${item.indexId}:${item.chunkId}`,
            score: item.score,
          })),
        ]);
        const factsById = new Map(factEntries.map((entry) => [entry.fact.id, entry.fact]));
        const chunksById = new Map(
          chunkItems.map((item) => [`${item.indexId}:${item.chunkId}`, item]),
        );
        const scopeByIndex = new Map(
          indexes.map((index) => [index.index.id, index.index.scope]),
        );

        const lines: string[] = [];
        const evidence: Array<Record<string, unknown>> = [];
        for (const entry of fused.slice(0, limit)) {
          if (entry.key.startsWith('fact:')) {
            const fact = factsById.get(entry.key.slice('fact:'.length));
            if (!fact) continue;
            lines.push(formatFactLineWithMeta(fact));
            evidence.push({ kind: 'fact', factId: fact.id, source: fact.provenance.sourceKind });
            continue;
          }
          const item = chunksById.get(entry.key.slice('chunk:'.length));
          if (!item) continue;
          lines.push(formatChunkLine(item));
          evidence.push({
            kind: 'chunk',
            indexId: item.indexId,
            scope: scopeByIndex.get(item.indexId),
            generation: item.generation,
            chunkId: item.chunkId,
            path: item.metadata?.path,
            startLine: item.metadata?.startLine,
            endLine: item.metadata?.endLine,
          });
        }

        // Хиты телеметрии — строки выдачи (после среза `limit`, до склейки).
        provider.recordRecall({
          kind: 'search',
          outcome: lines.length > 0 ? 'hit' : 'empty',
          hits: lines.length,
          durationMs: elapsedMs(startedAt),
        });
        return { content: lines.join('\n'), metadata: { results: evidence } };
      } catch (err) {
        provider.recordRecall({
          kind: 'search',
          outcome: 'error',
          hits: 0,
          durationMs: elapsedMs(startedAt),
        });
        if (err instanceof MemoryUnavailableError) {
          return { content: err.message, isError: true };
        }
        throw err;
      }
    },
  };
}
