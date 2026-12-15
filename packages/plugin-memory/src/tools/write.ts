/**
 * М1: тул `write` — явное запоминание факта (точка `tools`).
 *
 * Факт пишется через `facade.memory.facts`: ядро владеет данными памяти
 * (ADR-096), плагин — логикой (PROP-047). Namespace навязывает хост
 * (ADR-107) — плагин его не выбирает.
 *
 * **Скоуп записи — проект сессии.** Если ход идёт в проекте, факт
 * принадлежит ему: аргумент модели `projectId` игнорируется. Иначе факт
 * без проекта утекает во все проекты (виден каждому) — обратная утечка
 * к утечке в чужой проект. Сессия без проекта ведёт себя как раньше:
 * аргумент модели разрешён, без него факт общий.
 */
import type { MemoryFactAudience, MemoryFactScope } from '@itphx/synth-core';
import type { PluginToolDefinition } from '@itphx/synth-core';
import type { z } from 'zod';

import {
  factKindSchema,
  MemoryUnavailableError,
  type MemoryProviderLite,
} from '../provider.js';
import { array, enumOf, number, object, optional, string } from '../schema.js';
import { DEFAULT_TAG_MAX, MAX_TAG_LENGTH, normalizeTags, TAG_PATTERN } from '../tags.js';

/** Локальное имя тула (в реестре — с namespace'ом, его составляет хост). */
export const MEMORY_WRITE_TOOL_NAME = 'write';

/**
 * Схема параметров — по ней хост валидирует аргументы.
 *
 * Валидатор — собственный (`schema.ts`): бандл плагина не должен тянуть
 * сторонние зависимости (иначе скан помечает его как `caution`).
 */
export const memoryWriteParameters = object({
  text: string({ min: 1, max: 2000 }),
  kind: optional(factKindSchema),
  projectId: optional(string({ min: 1 })),
  confidence: optional(number({ min: 0, max: 1 })),
  ttlDays: optional(number({ int: true, min: 1, max: 3650 })),
  audience: optional(enumOf(['agent', 'shared'])),
  scope: optional(enumOf(['project', 'projects', 'instance'])),
  projectIds: optional(array(string({ min: 1, max: 200 }))),
  tags: optional(array(string({ min: 1, max: MAX_TAG_LENGTH }), { max: DEFAULT_TAG_MAX })),
});

/**
 * Явная JSON-схема параметров — то, что видит модель (ADR-090, §4.3).
 */
export const memoryWriteJsonSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: 'Текст утверждения, которое нужно запомнить',
    },
    kind: {
      type: 'string',
      enum: ['decision', 'constraint', 'reference', 'preference', 'observation'],
      description: 'Вид факта (по умолчанию observation)',
    },
    projectId: {
      type: 'string',
      description:
        'Проект-владелец утверждения. Если сессия работает в проекте — параметр игнорируется: факт привязывается к проекту сессии автоматически.',
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'Уверенность в утверждении (0..1)',
    },
    ttlDays: {
      type: 'integer',
      minimum: 1,
      maximum: 3650,
      description: 'Срок действия факта в днях (по умолчанию — бессрочно)',
    },
    audience: {
      type: 'string',
      enum: ['agent', 'shared'],
      description:
        'Кому виден факт: agent — только тебе (личная память агента, во всех проектах; по умолчанию), shared — всем. Для shared используй только устойчивое общее знание.',
    },
    scope: {
      type: 'string',
      enum: ['project', 'projects', 'instance'],
      description:
        'Где виден факт: project — проект сессии (по умолчанию в проекте), projects — перечисленные projectIds, instance — весь инстанс. agent-факты всегда instance.',
    },
    projectIds: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description: 'Список id проектов для scope: projects (непустой).',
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
        'Теги факта: латиница в нижнем регистре (ASCII, не кириллица), формат [a-z0-9][a-z0-9._-]*, до 32 символов, не больше 8 (лимит настроек); примеры: deploy, fleet. Используются для фильтра в поиске и boost в recall.',
    },
  },
  required: ['text'],
  additionalProperties: false,
};

/**
 * Тул записи факта.
 *
 * Хранилище недоступно (`facade.memory === undefined`) → понятная ошибка
 * (`isError`), а не падение хода.
 */
export function createMemoryWriteTool(provider: MemoryProviderLite): PluginToolDefinition {
  return {
    name: MEMORY_WRITE_TOOL_NAME,
    description:
      'Запоминает утверждение в память: решение, ограничение, договорённость или наблюдение. Факт автоматически привязывается к проекту сессии, если сессия в проекте — projectId указывать не нужно. Возвращает id и версию факта.',
    // `PluginToolDefinition.parameters` типизирован хостом как `z.ZodTypeAny`
    // (ADR-090), а валидатор плагина — свой (без zod в бандле). Контракт
    // совпадает: хост зовёт `safeParse` и читает `error.issues`, поэтому
    // кастуем через `unknown` — типовой разрыв между двумя реализациями
    // одного контракта.
    parameters: memoryWriteParameters as unknown as z.ZodTypeAny,
    jsonSchema: memoryWriteJsonSchema,
    capabilities: ['memory'],
    async execute(params, ctx) {
      const parsed = memoryWriteParameters.safeParse(params);
      if (!parsed.success) {
        return {
          content: `Некорректные аргументы записи в память: ${parsed.error.issues
            .map((issue) => `${issue.path.join('.') || 'text'} — ${issue.message}`)
            .join('; ')}`,
          isError: true,
        };
      }
      const { text, kind, confidence, ttlDays, audience: audienceArg, scope: scopeArg, projectIds, tags: tagsArg } =
        parsed.data;
      const settings = provider.settings();
      const sessionProjectId = ctx.projectId?.trim() ? ctx.projectId : undefined;

      // Аудитория: явный agent при выключенной индивидуальной памяти — ошибка;
      // иначе дефолт настройки (`agent` по умолчанию, S2).
      if (audienceArg === 'agent' && !settings.agentMemory.enabled) {
        return {
          content:
            'Индивидуальная память агентов отключена в настройках плагина — запись с audience: agent невозможна',
          isError: true,
        };
      }
      const audience: MemoryFactAudience =
        audienceArg ??
        (settings.agentMemory.enabled ? settings.agentMemory.defaultAudience : 'shared');

      // Скоуп: agent-факт всегда instance (S10); иначе явный аргумент, а без
      // него — проект сессии для проектной сессии и instance для сессии без
      // проекта.
      let scope: MemoryFactScope;
      if (audience === 'agent') {
        scope = 'instance';
      } else if (scopeArg) {
        scope = scopeArg;
      } else {
        scope = sessionProjectId ? 'project' : 'instance';
      }

      let factProjectId: string | undefined;
      let factProjectIds: string[] | undefined;
      let agentRole: string | undefined;

      if (audience === 'agent') {
        // S3: агент пишет только для себя — роль из контекста, никогда не
        // параметр модели.
        const role = ctx.agentRole?.trim();
        agentRole = role ? role : undefined;
      }

      if (scope === 'project') {
        if (!sessionProjectId) {
          return {
            content:
              'scope: project требует проект сессии — сессия без проекта может писать только instance-факты',
            isError: true,
          };
        }
        // Аргумент модели `projectId` в проекте игнорируется.
        factProjectId = sessionProjectId;
      } else if (scope === 'projects') {
        const cleaned = (projectIds ?? [])
          .map((id) => id.trim())
          .filter((id) => id.length > 0);
        if (cleaned.length === 0) {
          return {
            content: 'scope: projects требует непустой список projectIds',
            isError: true,
          };
        }
        factProjectIds = [...new Set(cleaned)];
      } else if (audience === 'shared' && !settings.agentMemory.allowInstanceWrite) {
        // S8: запись общих инстанс-фактов отключаема настройкой плагина.
        return {
          content:
            'Запись общих (shared) фактов уровня инстанса отключена настройкой allowInstanceWrite',
          isError: true,
        };
      }

      // Теги: при выключенной фиче теги не принимаются (игнорируются);
      // при включённой — нормализуются и проверяются (формат/лимит).
      let tags: string[] | undefined;
      if (tagsArg !== undefined && tagsArg.length > 0 && settings.tags.enabled) {
        const normalized = normalizeTags(tagsArg, settings.tags.max);
        if (normalized.invalid.length > 0) {
          return {
            content:
              `Некорректные теги: ${normalized.invalid.join(', ')} — допустимы ` +
              `[a-z0-9][a-z0-9._-]*, не длиннее ${MAX_TAG_LENGTH} символов, не больше ${settings.tags.max} тегов; ` +
              `пример: deploy, fleet`,
            isError: true,
          };
        }
        tags = normalized.tags;
      }

      // ADR-160 Ф7 (S13 п2–3): секреты в память не пишем — паттерн секрета
      // → отказ `MEMORY_SECRET_REJECTED`, известное значение сессии →
      // плейсхолдер (обфускация).
      let safeText = text;
      try {
        const guard = await provider.guardFactText(ctx.sessionId, text);
        if (!guard.ok) {
          return { content: guard.message, isError: true };
        }
        safeText = guard.text;
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }

      try {
        const result = await provider.write({
          text: safeText,
          ...(kind ? { kind } : {}),
          ...(factProjectId ? { projectId: factProjectId } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
          ...(ttlDays !== undefined ? { ttlDays } : {}),
          audience,
          scope,
          ...(factProjectIds ? { projectIds: factProjectIds } : {}),
          ...(agentRole ? { agentRole } : {}),
          ...(tags && tags.length > 0 ? { tags } : {}),
          sessionId: ctx.sessionId,
        });
        return {
          content: `Факт сохранён в память (id: ${result.factId}, версия ${result.version}).`,
          metadata: { factId: result.factId, version: result.version },
        };
      } catch (err) {
        if (err instanceof MemoryUnavailableError) {
          return { content: err.message, isError: true };
        }
        throw err;
      }
    },
  };
}
