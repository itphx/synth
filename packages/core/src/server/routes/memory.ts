/**
 * ADR-107 / PROP-047 §2.1: **портал памяти в ядре** — HTTP-контур чтения
 * поверх доменных портов памяти (`MemoryFactRepository`/`MemoryIndexRepository`,
 * ADR-096).
 *
 * Ядро владеет данными памяти, плагин — логикой (PROP-047 §3). Поэтому портал
 * (и операции провайдера) живут в ядре: `createMemoryRoutes` — единая фабрика
 * для standalone-core и managed-backend; backend добавляет только RBAC через
 * `opts.guard`.
 *
 * ## Контракт
 *
 * | Метод | Путь | Ответ |
 * |---|---|---|
 * | GET | `/status` | `{provider:{id,mode,active}, readiness, namespace, facts:{total,active}, indexes:{total,ready,stale,failed,building}}` |
 * | GET | `/facts` | `{items, total, limit, offset}` — записи `MemoryFactRecord` как есть; фильтры: `status` (по умолчанию `active`, `all` — все), `kind`, `projectId` (видимые в проекте, как в `stats`), `scope` (значение или список через запятую), `ids` (список id через запятую), `audience`, `agentRole`, `tags`, `query` |
 * | GET | `/facts/:id` | запись `MemoryFactRecord` либо 404 `MEMORY_FACT_NOT_FOUND` |
 * | GET | `/indexes` | `{items, total}` — записи `MemoryIndexRecord` (без чанков) |
 * | PATCH | `/indexes/:id` | 200 `{index}` — переключатель `enabled` (проектный индекс; инстансный — 409) |
 * | POST | `/indexes` | 202 `{index, message}` — индекс создан (запись из порта) |
 * | POST | `/indexes/:id/rebuild` | 202 `{index}` — пересборка запущена |
 * | DELETE | `/indexes/:id` | 204 — индекс удалён |
 * | POST | `/consolidate` | 200 `{report, message}` — отчёт консолидации фактов |
 * | GET | `/graph` | 200 `{nodes, edges, stats}` — граф памяти (сущности и их со-встречаемости) |
 *
 * ## Правила
 *
 * - **Namespace подставляет сервер**: `plugin:<provider>` — клиент не
 *   может его подменить (параметр `namespace` в query игнорируется). Портал
 *   показывает память плагина памяти, а не чужих поставщиков;
 * - **счётчики — через порты**: `total`/`active` — `count` порта фактов, а не
 *   длина выборки (пагинация не должна ломать счётчик);
 * - **видимость в проекте и поиск — в памяти**: `projectId` — «видимые в
 *   проекте» (`factVisibleInProject`: project-матч / `scope:'projects'` с
 *   проектом / `instance`), как в `stats`; `ids` — список id; `scope` —
 *   список значений; `query` — подстрока (регистронезависимо). При любом из
 *   этих фильтров выборка строится по всем фактам namespace (`listAllFacts`),
 *   сортировка `createdAt DESC, id ASC` — как у порта; без них — путь через
 *   порт (`list`/`count`). Полнотекстовый поиск — М2 (ADR/PROP-047);
 * - **портов нет — 503**: `MEMORY_UNAVAILABLE`, а не падение (деградация вместо
 *   500). `/status` при этом отвечает 200 с `readiness: 'unavailable'` — портал
 *   должен уметь показать «память недоступна».
 *
 * ## Проектная авторизация (инвариант 16)
 *
 * `projectId` — обычный параметр запроса, поэтому портал проверяет права на
 * проект **на границе** (до обращения к порту/тулу), а не внутри обработчика.
 * Проверка — через `opts.authorizeProject(c, projectId, mode)`:
 *
 * - `read` — чтение (владелец/участник/`LEAD`/`ADMIN` — `canReadProject`);
 * - `write` — изменение содержимого (владелец/`EDITOR`/`LEAD`/`ADMIN` —
 *   `canEditProjectContent`; `VIEWER` только читает, инвариант 21).
 *
 * Правила:
 *
 * - **не задана — разрешено** (standalone: пользователь инстанса один);
 * - **исключение из callback → 403** (fail-closed: сбой проверки не должен
 *   превращаться в разрешение);
 * - отказ → **403** `{error:{code:'FORBIDDEN', message}}`;
 * - **`GET /status` — вне проверки**: агрегат по инстансу, `projectId` у него нет;
 * - **404 раньше 403**: «нет сущности» (факта/индекса/проекта) отвечает 404,
 *   права проверяются после — по проекту найденной сущности. Единообразно для
 *   всех роутов.
 *
 * ## service-key (ADR-052): проекция `allowedProjects`
 *
 * `service-key` резолвится в синтетического пользователя `service:<keyId>` с
 * ролями ключа, а роль `ADMIN` проходит `canReadProject`/`canEditProjectContent`
 * сквозь любой проект — единственная граница ключа — проекция (шов
 * `checkServiceProjectProjection`; вызовы — `denyProjectAccess`/`projectionDenied`).
 * Она применяется **до** RBAC-колбэка и до порта на каждой точке проектного
 * адреса (query, тело, проект факта/индекса, источник корпуса инстансного
 * индекса) и отвечает `403 PROJECT_FORBIDDEN` — чтобы отказ машинному ключу не
 * путали с отказом по роли.
 *
 * | Роут | mode | id проекта |
 * |---|---|---|
 * | `GET /facts?projectId=` | `read` | query (нет — проверки нет) |
 * | `GET /facts/:id` | `read` | проект **самого факта** (нет — проверки нет) |
 * | `GET /indexes?projectId=` | `read` | query (нет — проверки нет) |
 * | `POST /indexes` | `write` | тело (обязателен) |
 * | `POST /indexes/:id/rebuild` | `write` | проект **индекса** |
 * | `DELETE /indexes/:id` | `write` | проект **индекса** |
 * | `POST /consolidate` | `write` | тело (нет — операция по инстансу) |
 * | `GET /graph?projectId=` | `read` | query (нет — проверки нет) |
 *
 * ## Область видимости индексов: `project` / `instance`
 *
 * У индекса памяти есть **область видимости** (`MemoryIndexRecord.scope`,
 * ADR-096): `project` (по умолчанию — индекс виден только своему проекту) или
 * `instance` (**инстансный** индекс — виден всем на инстансе).
 *
 * | | `project` | `instance` |
 * |---|---|---|
 * | `projectId` в теле | обязателен (владелец) | для `files` — **источник корпуса** (чей workspace сканировать); для `facts` — не используется |
 * | права на проект | `write` (проверяются) | **не применяются** (операция инстансная; в managed портал и так под ADMIN) |
 * | workspace | обязателен для `files` | обязателен для `files` (источник корпуса) |
 * | параметр `scope` тула | не передаётся (по умолчанию `project`) | `scope: 'instance'` |
 *
 * Правила:
 *
 * - **не задан → `project`** (прежнее поведение);
 * - **неизвестное значение** (`scope` в теле или query) → 400
 *   `VALIDATION_ERROR`;
 * - **инстансный индекс виден всем** — в этом и смысл `instance`: общий корпус
 *   инстанса (например, индекс по фактам памяти), а не проектный;
 * - **`projectId` фильтр списка работает как раньше**: у инстансного индекса с
 *   source-проектом он тоже совпадёт (осознанно: `projectId` инстансного
 *   индекса — это источник корпуса, а не область видимости; область видимости
 *   фильтруется отдельным `scope`);
 * - **ACL проекта не применяется к instance-операциям**: `authorizeProject`
 *   для них **не вызывается** (только `providerAvailable()` и `invokeTool`);
 * - **тул плагина** принимает `scope: 'instance'` только для служебного вызова
 *   портала (`sessionId: 'system:memory-portal:<uuid>'`) — обычный агентский
 *   вызов инстансный индекс не создаёт.
 *
 * ## Мутации индексов: портал → админ-тул плагина
 *
 * Логика индекса принадлежит **плагину** (PROP-047 §3: ядро владеет данными,
 * плагин — логикой), поэтому портал не пишет в порт индексов напрямую:
 * он проверяет границы (проект, workspace, доступность провайдера) и вызывает
 * **админ-тул плагина** через реестр тулов (`opts.invokeTool` → `executeToolDef`,
 * ADR-090). Тул — единственный владелец логики индекса; портал отвечает за
 * HTTP-контракт и права.
 *
 * - **guard — тот же**, что у чтения (managed — ADMIN);
 * - **проект обязателен** для создания индекса: индекс файлов строится в
 *   проекте (`MEMORY_PROJECT_REQUIRED`), проект не найден — `PROJECT_NOT_FOUND`,
 *   у проекта нет `workspace` (источник `files`) — `MEMORY_WORKSPACE_REQUIRED`;
 * - **провайдер недоступен** (тул не зарегистрирован или плагин не активен) —
 *   `409 MEMORY_PROVIDER_UNAVAILABLE`; чтение при этом работает как раньше;
 * - **провал тула** (`isError`) — `422 MEMORY_INDEX_FAILED` с текстом из
 *   `content` (внутренние пути замаскированы).
 *
 * ## Консолидация фактов: портал → админ-тул плагина
 *
 * Консолидация (PROP-047 §2.1, ADR-107) — тоже **логика плагина**: кластеризация
 * фактов по косинусу, выбор канона в кластере и замена дубликатов. Портал
 * отвечает только за границы и HTTP-контракт, поэтому консолидация устроена
 * так же, как мутации индексов: вызов **админ-тула плагина**
 * `plugin_synth_plugin_memory_memory_consolidate` через `opts.invokeTool`.
 *
 * - **операция синхронная** — ответ 200 с отчётом (не 202: фоновая сборка
 *   индекса — другое дело);
 * - **проект опционален**: без `projectId` консолидируются факты инстанса;
 *   с `projectId` — факты проекта (нет проекта → 404 `PROJECT_NOT_FOUND`);
 * - **workspace не нужен**: консолидация работает по фактам, а не по файлам —
 *   рабочий каталог вызова = workspace проекта, если он есть, иначе каталог
 *   данных инстанса;
 * - **порог кластеризации** (`threshold`) — 0.5..0.99, вне диапазона →
 *   400 `VALIDATION_ERROR`;
 * - **провал тула** (`isError`) — 422 `MEMORY_CONSOLIDATION_FAILED` с текстом
 *   из `content` (пути замаскированы); код тула (`metadata.code`, напр.
 *   `plugin.embedding_not_configured`) пробрасывается в `error.details.code`.
 *
 * ## Чтение графа памяти: портал → админ-тул плагина
 *
 * Граф (PROP-047 §2.1, М5) — тоже **логика плагина**: извлечение сущностей и
 * их со-встречаемостей из текста фактов (`[[сущность]]` /
 * `[[сущность|связь]]`) плагин делает сам, ядро не строит IR графа. Поэтому
 * чтение графа устроено как остальные операции плагина: портал проверяет
 * границы и вызывает админ-тул `plugin_synth_plugin_memory_memory_graph`
 * через `opts.invokeTool`.
 *
 * - **guard — тот же**, что у чтения (managed — ADMIN);
 * - **глубина обхода** (`depth`) — целое 1..3 (по умолчанию 1), **потолок
 *   узлов** (`limit`) — целое 1..200 (по умолчанию 100); мусор → 400
 *   `VALIDATION_ERROR`;
 * - **сущность** (`entity`) — не задана (или пустая) → «весь граф»;
 * - **проект опционален** (`projectId`) — скоуп графа: нет такого проекта →
 *   404 `PROJECT_NOT_FOUND`; рабочий каталог вызова = workspace проекта,
 *   иначе каталог данных инстанса (граф работает и без workspace);
 * - **провайдер недоступен** (тул не зарегистрирован или плагин не активен) —
 *   `409 MEMORY_PROVIDER_UNAVAILABLE`;
 * - **провал тула** (`isError`) — 422 `MEMORY_GRAPH_FAILED` с текстом из
 *   `content` (пути замаскированы); код тула (`metadata.code`) — в
 *   `error.details.code`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { ToolResult } from '@itphx/synth-shared';
import { generateId, nowISO, pluginToolFullName } from '@itphx/synth-shared';
import type { CatalogTrustLevel, SecurityAuditEntry } from '@itphx/synth-shared';
import type {
  MemoryFactAudience,
  MemoryFactQuery,
  MemoryFactRecord,
  MemoryFactRepository,
  MemoryFactScope,
  MemoryFactStatus,
} from '../../storage/ports/memory-fact-repository.js';
import type {
  MemoryIndexQuery,
  MemoryIndexRecord,
  MemoryIndexRepository,
  MemoryIndexScope,
  MemoryIndexState,
} from '../../storage/ports/memory-index-repository.js';
import { pluginMemoryNamespace } from '../../engine/plugins/scoped-memory.js';
import {
  factAudienceOf,
  factScopeOf,
  factVisibleInProject,
} from '../../memory/fact-visibility.js';
import {
  isRemoteRef,
  remoteErrorToHttp,
  toLocalId,
  toRemoteMemoryIndex,
} from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';
import type { MemoryChangedHook } from '../../events/memory-events.js';
import type { MemoryProviderInfo } from '../../engine/memory/providers.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
// ADR-052: проектная проекция service-key — тот же шов, что у проектов/ФС/сессий.
import { checkServiceProjectProjection } from '../service-scope.js';
// PROP-154: единый шов проверки архива (409 `PROJECT_ARCHIVED`).
import { archivedJson, projectArchivedError } from '../archive-guard.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * ADR-160: локальные имена админ-тулов провайдера памяти (манифест
 * `provides.tools`: `search|write|forget|index|consolidate|graph`).
 *
 * Полное имя в реестре составляет **хост**: `pluginToolFullName(provider, local)`
 * — тот же хелпер, что и у регистрации плагинных тулов.
 */
export const MEMORY_PORTAL_TOOL_LOCALS = {
  index: 'index',
  consolidate: 'consolidate',
  graph: 'graph',
} as const;

/** Полное имя админ-тула провайдера памяти (`plugin_<ns>_<local>`). */
export function memoryPortalToolName(
  provider: string,
  tool: keyof typeof MEMORY_PORTAL_TOOL_LOCALS,
): string {
  return pluginToolFullName(provider, MEMORY_PORTAL_TOOL_LOCALS[tool]);
}

/** Вид источника корпуса индекса, который принимает портал. */
export type MemoryIndexSourceKind = 'files' | 'facts';

/**
 * Области видимости индекса памяти, принимаемые порталом.
 *
 * - `project` — индекс виден только своему проекту (прежнее поведение);
 * - `instance` — **инстансный** индекс: виден всем на инстансе (общий корпус).
 */
export const MEMORY_INDEX_SCOPES: readonly MemoryIndexScope[] = ['project', 'instance'];

/**
 * Проект — как его видит портал памяти (минимум для мутаций индексов).
 *
 * `workspace` — **абсолютный** путь рабочего каталога (относительный путь
 * резолвит вызывающая сторона, ADR-075); не задан — у проекта нет workspace.
 */
export interface MemoryPortalProject {
  /** Id проекта. */
  id: string;
  /** Абсолютный рабочий каталог проекта (если задан). */
  workspace?: string;
  /** ADR-160: выбранный в проекте провайдер памяти (`project.memory.provider`). */
  memoryProvider?: string | null;
  /** PROP-154: метка архива проекта (`project.archivedAt`) — мутации запрещены. */
  archivedAt?: string;
}

/** ADR-160: аудитории факта памяти (значения `audience`). */
export const MEMORY_FACT_AUDIENCES: readonly MemoryFactAudience[] = ['agent', 'shared'];

/** ADR-160: области видимости факта памяти (значения `scope`). */
export const MEMORY_FACT_SCOPES: readonly MemoryFactScope[] = ['project', 'projects', 'instance'];

/**
 * Нормализация тегов факта (ADR-160 S5/S12) — те же правила, что у
 * плагина (`packages/plugin-memory/src/tags.ts`): lowercase/trim,
 * `^[a-z0-9][a-z0-9._-]*$`, ≤ 32 символов, ≤ 8 тегов, дедупликация.
 */
const MEMORY_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const MEMORY_TAG_MAX_LENGTH = 32;
const MEMORY_TAG_MAX = 8;

/** Результат нормализации тегов (как у плагина: `tags` + `invalid`). */
function normalizeMemoryTags(input: unknown): { tags: string[]; invalid: string[] } {
  const rawList: unknown[] = Array.isArray(input) ? input : [input];
  const tags: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    if (typeof raw !== 'string') {
      invalid.push(String(raw));
      continue;
    }
    const tag = raw.trim().toLowerCase();
    if (tag.length === 0 || tag.length > MEMORY_TAG_MAX_LENGTH || !MEMORY_TAG_PATTERN.test(tag)) {
      invalid.push(raw);
      continue;
    }
    if (seen.has(tag)) continue;
    seen.add(tag);
    if (tags.length >= MEMORY_TAG_MAX) {
      invalid.push(raw);
      continue;
    }
    tags.push(tag);
  }
  return { tags, invalid };
}

/** Виден ли индекс в проекте (`projectId` матч либо `scope: 'instance'`). */
function indexVisibleInProject(index: MemoryIndexRecord, projectId: string): boolean {
  if ((index.scope ?? 'project') === 'instance') return true;
  return index.projectId === projectId;
}

/** Размер страницы обхода порта при агрегациях/очистке (максимум порта). */
const MEMORY_SCAN_LIMIT = 1000;
/** Предохранитель от бесконечного обхода: максимум страниц скана. */
const MEMORY_SCAN_MAX_PAGES = 1000;

/** Прочитать все факты namespace (постранично; предохранитель от зацикливания). */
async function listAllFacts(
  facts: MemoryFactRepository,
  namespace: string,
): Promise<MemoryFactRecord[]> {
  const out: MemoryFactRecord[] = [];
  let offset = 0;
  for (let page = 0; page < MEMORY_SCAN_MAX_PAGES; page += 1) {
    const chunk = await facts.list({ namespace, limit: MEMORY_SCAN_LIMIT, offset });
    out.push(...chunk);
    if (chunk.length < MEMORY_SCAN_LIMIT) break;
    offset += chunk.length;
  }
  return out;
}

/** Прочитать все индексы namespace (постранично; предохранитель от зацикливания). */
async function listAllIndexes(
  indexes: MemoryIndexRepository,
  namespace: string,
): Promise<MemoryIndexRecord[]> {
  const out: MemoryIndexRecord[] = [];
  let offset = 0;
  for (let page = 0; page < MEMORY_SCAN_MAX_PAGES; page += 1) {
    const chunk = await indexes.listIndexes({ namespace, limit: MEMORY_SCAN_LIMIT, offset });
    out.push(...chunk);
    if (chunk.length < MEMORY_SCAN_LIMIT) break;
    offset += chunk.length;
  }
  return out;
}

/** Провайдер памяти в ответе `GET /memory/providers` (ADR-160). */
export interface MemoryProviderView {
  name: string;
  title?: string;
  description?: string;
  capabilities: string[];
  version: string;
  trustLevel?: CatalogTrustLevel;
}

/** Ответ `GET /memory/providers`: активные провайдеры + отсутствующие имена. */
export interface MemoryProvidersView {
  providers: MemoryProviderView[];
  /** Имена из `project.memory.provider`, которых нет среди активных. */
  missing: string[];
}

/** Статистика провайдера памяти (`GET /memory/providers/:name/stats`). */
export interface MemoryProviderStatsView {
  provider: string;
  namespace: string;
  /** Проект-скоуп статистики (`null` — агрегаты инстанса). */
  projectId: string | null;
  facts: {
    total: number;
    byStatus: Record<MemoryFactStatus, number>;
    byAudience: Record<MemoryFactAudience, number>;
    byScope: Record<MemoryFactScope, number>;
  };
  indexes: {
    total: number;
    byState: Record<MemoryIndexState, number>;
    /** Разбивка по областям видимости (`project`/`instance`). */
    byScope: Record<MemoryIndexScope, number>;
  };
}

/** Ответ `DELETE /memory/providers/:name/data` (сколько удалено). */
export interface MemoryProviderDataClearResult {
  provider: string;
  projectId: string | null;
  deletedFacts: number;
  deletedIndexes: number;
}

/** Минимум проекта для `missing` в `GET /memory/providers`. */
export interface MemoryPortalProjectSummary {
  memoryProvider?: string | null;
}

/** Вход вызова админ-тула плагина памяти. */
export interface MemoryToolInvokeInput {
  /** Полное имя тула в реестре (`plugin_synth_plugin_memory_memory_index`). */
  tool: string;
  /**
   * Параметры тула.
   *
   * - `memory_index`: `action`/`indexId`/`name`/`source`/`projectId`/`force`;
   * - `memory_consolidate`: `projectId?`/`threshold?`/`dryRun?`;
   * - `memory_graph`: `entity?`/`depth`/`limit` (скоуп проекта — в
   *   `projectId` контекста вызова, а не в параметрах).
   */
  params: Record<string, unknown>;
  /** Проект-владелец индекса/консолидации или скоуп графа (если есть). */
  projectId?: string;
  /** Рабочий каталог вызова (workspace проекта либо каталог данных). */
  workingDir: string;
}

/**
 * Вызов админ-тула плагина памяти (реализует вызывающая сторона — mount-routes).
 *
 * Результат — `ToolResult`: `content` — текст, `isError` — ошибка тула,
 * `metadata` — `{indexId?, state?, generation?, stats?}` (индекс),
 * `{clusters?, superseded?, kept?, items?}` (консолидация) или
 * `{nodes?, edges?, stats?}` (граф).
 */
export type MemoryToolInvoker = (input: MemoryToolInvokeInput) => Promise<ToolResult>;

/**
 * Провайдер памяти недоступен: тул плагина не зарегистрирован в реестре.
 *
 * Вызывающая сторона бросает его, когда тула нет в `ToolRegistry`; портал
 * отвечает 409 `MEMORY_PROVIDER_UNAVAILABLE`, а не 500.
 */
export class MemoryProviderUnavailableError extends Error {
  constructor(tool?: string) {
    super(tool ? `Тул памяти не зарегистрирован: ${tool}` : 'Провайдер памяти недоступен');
    this.name = 'MemoryProviderUnavailableError';
  }
}

/**
 * Маскирование внутренних путей в тексте ошибки тула.
 *
 * Наружу отдаются только плейсхолдеры: каталог данных инстанса → `<data>`,
 * рабочий каталог → `<workspace>`. Внутренние пути хоста не должны утекать
 * через портал.
 */
function redactInternalPaths(text: string, workingDir: string, dataDir?: string): string {
  if (!text) return '';
  let out = text;
  const mask = (value: string | undefined, placeholder: string): void => {
    if (!value) return;
    const trimmed = value.replace(/[/\\]+$/, '');
    if (!trimmed || trimmed === '/' || trimmed === '\\') return;
    out = out.split(trimmed).join(placeholder);
  };
  // Сначала — каталог данных (он шире рабочего каталога), затем — workspace.
  mask(dataDir, '<data>');
  if (workingDir !== dataDir) mask(workingDir, '<workspace>');
  return out;
}

/** Статусы факта, допустимые в фильтре `status` (плюс `all` — без фильтра). */
export const MEMORY_FACT_STATUSES: readonly MemoryFactStatus[] = [
  'candidate',
  'active',
  'superseded',
  'retracted',
];

/** Состояния индекса, допустимые в фильтре `state` (плюс `all` — без фильтра). */
export const MEMORY_INDEX_STATES: readonly MemoryIndexState[] = [
  'building',
  'ready',
  'stale',
  'failed',
];

/** Фильтр статуса факта: конкретный статус или `all` (без фильтра). */
export type MemoryFactStatusFilter = MemoryFactStatus | 'all';

/** Фильтр состояния индекса: конкретное состояние или `all` (без фильтра). */
export type MemoryIndexStateFilter = MemoryIndexState | 'all';

/**
 * Готовность сервиса памяти для портала.
 *
 * `ready` — сервис доступен и нет проблемных индексов; `degraded` — есть
 * индексы `failed`/`stale` (нужна пересборка); `unavailable` — порт памяти не
 * сконфигурирован.
 */
export type MemoryPortalReadiness = 'ready' | 'degraded' | 'unavailable';

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface MemoryRoutesAuth {
  requireAuth: Middleware;
  /**
   * ADR-160 Q8: роль `ADMIN` запроса. Не задана — определяется по `user.roles`
   * (standalone: локальный пользователь — `ADMIN`, инвариант 19).
   */
  isAdmin?: (c: Context) => boolean;
}

/** Локализуемые сообщения: backend передаёт `t()`, core — русские литералы. */
export interface MemoryRouteMessages {
  invalidStatus: (c: Context) => string;
  invalidState: (c: Context) => string;
  invalidLimit: (c: Context) => string;
  invalidOffset: (c: Context) => string;
  factNotFound: (c: Context) => string;
  unavailable: (c: Context) => string;
  /** Некорректное тело запроса мутации. */
  invalidBody: (c: Context) => string;
  /** Некорректный вид источника индекса. */
  invalidSource: (c: Context) => string;
  /** Некорректная область видимости индекса (`scope`). */
  invalidScope: (c: Context) => string;
  /** Не указан проект (индекс файлов строится в проекте). */
  projectRequired: (c: Context) => string;
  /** Проект не найден. */
  projectNotFound: (c: Context) => string;
  /** У проекта нет рабочего каталога. */
  workspaceRequired: (c: Context) => string;
  /** Плагин памяти не активен либо его тул не зарегистрирован. */
  providerUnavailable: (c: Context) => string;
  /** Индекс памяти не найден. */
  indexNotFound: (c: Context) => string;
  /** Инстансный индекс отключать нельзя (общий корпус инстанса). */
  indexNotToggleable: (c: Context) => string;
  /** Операция с индексом не удалась (текст — из ответа тула). */
  indexFailed: (c: Context) => string;
  /** Сообщение об успешном создании индекса. */
  indexCreated: (c: Context) => string;
  /** Некорректный порог консолидации (вне 0.5..0.99). */
  invalidThreshold: (c: Context) => string;
  /** Консолидация памяти не удалась (текст — из ответа тула). */
  consolidationFailed: (c: Context) => string;
  /** Сообщение об успешной консолидации. */
  consolidated: (c: Context) => string;
  /** Некорректная глубина обхода графа памяти (вне 1..3). */
  invalidGraphDepth: (c: Context) => string;
  /** Некорректный потолок узлов графа памяти (вне 1..200). */
  invalidGraphLimit: (c: Context) => string;
  /** Некорректная сущность графа памяти (пусто или слишком длинная). */
  invalidGraphEntity: (c: Context) => string;
  /** Чтение графа памяти не удалось (текст — из ответа тула). */
  graphFailed: (c: Context) => string;
  /** Нет прав на проект (граничная проверка доступа). */
  forbidden: (c: Context) => string;
  /** ADR-160: провайдер памяти не найден/не активен. */
  providerNotFound: (c: Context) => string;
  /** ADR-160: недопустимая аудитория факта (`audience`). */
  invalidAudience: (c: Context) => string;
  /** ADR-160: недопустимая область видимости факта (`scope`). */
  invalidFactScope: (c: Context) => string;
  /** ADR-160: недопустимые теги факта. */
  invalidTags: (c: Context) => string;
  /** ADR-160: недопустимый список проектов факта (`projectIds`). */
  invalidProjectIds: (c: Context) => string;
  /** ADR-160: очистка требует `projectId` либо `scope=instance`. */
  clearTargetRequired: (c: Context) => string;
  /** ADR-160: недопустимый `scope` очистки (только `instance`). */
  invalidClearScope: (c: Context) => string;
}

/** Порты памяти инстанса (ADR-096) — источник истины для портала. */
export interface MemoryRoutesPorts {
  /** Порт фактов памяти. */
  facts?: MemoryFactRepository;
  /** Порт индексов памяти. */
  indexes?: MemoryIndexRepository;
}

/** Опции фабрики: порты, guard'ы и сообщения. */
export interface MemoryRoutesOptions {
  /**
   * Порты памяти инстанса. Не заданы — контур отвечает 503
   * `MEMORY_UNAVAILABLE` (деградация, а не падение).
   */
  memory?: MemoryRoutesPorts;
  /**
   * Guard чтения (все эндпоинты — только чтение). По умолчанию —
   * `auth.requireAuth` (core, standalone). Managed backend передаёт
   * `requirePermission('ADMIN')` — портал админский.
   */
  guard?: Middleware;
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<MemoryRouteMessages>;
  /**
   * ADR-160: активен ли плагин-провайдер памяти с данным именем.
   *
   * Источник — реестр провайдеров памяти (`MemoryProviderRegistry.isProvider`:
   * активный плагин с `provides.memory`). Не задан — `active: false`.
   */
  isPluginActive?: (providerName: string) => boolean;
  /**
   * ADR-160: инстансный дефолт провайдера памяти (`plugins.memory.defaultProvider`).
   *
   * Применяется, когда `?provider=` не задан и в проекте провайдер не выбран.
   * Пусто — провайдера нет (портал отдаёт пустое состояние, не 409/404).
   */
  defaultProvider?: string;
  /**
   * Вызов админ-тула плагина памяти через реестр тулов (ADR-090).
   *
   * Реализует вызывающая сторона (`mount-routes`): находит определение тула в
   * `ToolRegistry` и зовёт `executeToolDef`. Не задан — мутации индексов
   * отвечают `409 MEMORY_PROVIDER_UNAVAILABLE` (чтение работает как раньше).
   */
  invokeTool?: MemoryToolInvoker;
  /**
   * Резолвер проекта (порт `ProjectRepository.load`) — для мутаций индексов.
   *
   * `workspace` — **абсолютный** путь рабочего каталога (относительный путь
   * резолвит вызывающая сторона, ADR-075); не задан — у проекта нет workspace.
   * Резолвер не задан — проект не найден (fail-closed).
   */
  resolveProject?: (projectId: string) => Promise<MemoryPortalProject | null>;
  /**
   * Каталог данных инстанса — рабочий каталог для источника `facts`
   * (у проекта нет workspace) и маскировка путей в текстах ошибок.
   */
  dataDir?: string;
  /**
   * Граничная проверка доступа к проекту (инвариант 16): read — чтение,
   * write — изменение содержимого. Не задана — разрешено (standalone).
   *
   * Вызывается **до** обращения к порту/тулу; исключение из callback → 403
   * (fail-closed), отказ → 403 `FORBIDDEN`.
   */
  authorizeProject?: (
    c: Context,
    projectId: string,
    mode: 'read' | 'write',
  ) => boolean | Promise<boolean>;
  /**
   * Гибрид (ADR-042): клиент удалённого backend.
   *
   * Портал памяти остаётся **локальным**: проксируются только мутации
   * **удалённых** индексов (`projectId` в теле — `remote:…`, либо `:id`
   * индекса — `remote:…`). Чтение портала (`GET /indexes|/facts|/graph|/status`)
   * не проксируется — это инстансный ресурс локального мира. Не задан
   * (managed) — remote-ветки выключены, `remote:`-id отвечают 502.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * Память портала изменилась — событие `memory.updated` (инвариант 27).
   *
   * Шов — `events/memory-events.ts`, точка сборки передаёт
   * `memoryChangedPublisher(eventBus)`.
   *
   * Публикует **только** `PATCH /indexes/:id` (переключатель `enabled`): он
   * пишет порт напрямую, мимо фасада плагина. Остальные мутации (индекс
   * создан/пересобран/удалён, консолидация) портал исполняет через тул плагина,
   * а запись в порт делает chokepoint `engine/plugins/scoped-memory.ts` — там
   * событие и публикуется (иначе один запрос давал бы два события).
   *
   * Не задан — поведение прежнее (тесты, сторонние потребители).
   */
  onMemoryChanged?: MemoryChangedHook;
  /**
   * ADR-160: активные провайдеры памяти (реестр провайдеров).
   *
   * Не задан — список пуст (для `GET /memory/providers`); активность
   * по-прежнему определяется `isPluginActive`.
   */
  providers?: () => MemoryProviderInfo[];
  /**
   * ADR-160: проекты инстанса (их `memory.provider`) для `missing`
   * в `GET /memory/providers`. Не задан — `missing` пуст.
   */
  listProjects?: () =>
    | Promise<readonly MemoryPortalProjectSummary[]>
    | readonly MemoryPortalProjectSummary[];
  /**
   * ADR-160 Q9: журнал безопасности (`scope: 'memory'`): очистка данных
   * провайдера пишется с `action: 'clear'` (проект) / `'purge'` (инстанс).
   * Тексты/значения фактов в запись не попадают. Не задан — не журналируется.
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * ADR-160 Q8: право очистки/правки видимости — владелец проекта или ADMIN
   * (EDITOR → 403). Не задано — разрешено (standalone: единственный пользователь).
   */
  authorizeProjectOwner?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /** Актор для журнала безопасности (по умолчанию — id пользователя либо `local`). */
  resolveActor?: (c: Context) => string | Promise<string>;
}

/** Сводка по фактам памяти (namespace портала). */
export interface MemoryFactsSummary {
  /** Всего фактов в namespace. */
  total: number;
  /** Активных фактов (статус `active`). */
  active: number;
}

/** Сводка по индексам памяти (namespace портала). */
export interface MemoryIndexesSummary {
  /** Всего индексов в namespace. */
  total: number;
  /** Индексов в состоянии `ready`. */
  ready: number;
  /** Индексов в состоянии `stale` (нужна пересборка). */
  stale: number;
  /** Индексов в состоянии `failed`. */
  failed: number;
  /** Индексов в состоянии `building`. */
  building: number;
}

/** Снимок состояния портала памяти (`GET /status`). */
export interface MemoryStatusView {
  /** Провайдер памяти (плагин) и его режим исполнения. */
  provider: { id: string; mode: 'inline' | null; active: boolean };
  /** Готовность сервиса памяти. */
  readiness: MemoryPortalReadiness;
  /** Namespace, который читает портал. */
  namespace: string;
  /** Сводка по фактам. */
  facts: MemoryFactsSummary;
  /** Сводка по индексам. */
  indexes: MemoryIndexesSummary;
}

/** Страница списка фактов (`GET /facts`). */
export interface MemoryFactsPage {
  /** Записи фактов (как в порте). */
  items: MemoryFactRecord[];
  /** Всего записей под фильтрами (не длина страницы). */
  total: number;
  /** Применённый потолок выборки. */
  limit: number;
  /** Применённое смещение. */
  offset: number;
}

/** Страница списка индексов (`GET /indexes`). */
export interface MemoryIndexesPage {
  /** Записи индексов (без чанков — чанки отдельным портом). */
  items: MemoryIndexRecord[];
  /** Всего индексов под фильтрами. */
  total: number;
}

/**
 * Один кластер консолидации: канон и вытесненные им факты.
 *
 * `keptId` — факт-канон кластера (он остаётся активным), `supersededIds` —
 * факты, которые он заменил (становятся `superseded`), `similarity` — косинус
 * сходства канона с заменёнными фактами.
 */
export interface MemoryConsolidationItem {
  /** Id факта-канона кластера. */
  keptId: string;
  /** Id фактов, вытесненных каноном. */
  supersededIds: string[];
  /** Косинус сходства канона с вытесненными фактами. */
  similarity: number;
}

/** Отчёт консолидации фактов (`POST /consolidate`). */
export interface MemoryConsolidationReport {
  /** Число кластеров, найденных по порогу сходства. */
  clusters: number;
  /** Число фактов, вытесненных канонами кластеров. */
  superseded: number;
  /** Число фактов-канонов, оставшихся активными. */
  kept: number;
  /** Состав кластеров (по кластеру — канон и заменённые им факты). */
  items: MemoryConsolidationItem[];
}

/**
 * Вид узла графа памяти.
 *
 * `entity` — сущность (упоминание `[[сущность]]`), `fact` — факт-источник
 * упоминания.
 */
export type MemoryGraphNodeKind = 'entity' | 'fact';

/**
 * Узел графа памяти (`GET /graph`).
 *
 * Необязательные поля заполняются, только если плагин их прислал: `name` —
 * имя сущности, `factId`/`text` — факт-источник, `entity` — сущность узла-факта.
 */
export interface MemoryGraphNode {
  /** Id узла в пределах графа. */
  id: string;
  /** Вид узла (сущность или факт). */
  kind: MemoryGraphNodeKind;
  /** Имя сущности (узел-сущность). */
  name?: string;
  /** Id факта-источника (узел-факт). */
  factId?: string;
  /** Текст факта-источника (узел-факт). */
  text?: string;
  /** Сущность, к которой относится узел-факт. */
  entity?: string;
}

/** Ребро графа памяти — со-встречаемость двух узлов. */
export interface MemoryGraphEdge {
  /** Id узла-источника. */
  from: string;
  /** Id узла-цели. */
  to: string;
  /** Тип связи (напр. `связь` из `[[сущность|связь]]`). */
  relation?: string;
}

/** Граф памяти — ответ `GET /graph`. */
export interface MemoryGraph {
  /** Узлы графа (сущности и факты-источники). */
  nodes: MemoryGraphNode[];
  /** Рёбра графа (со-встречаемости). */
  edges: MemoryGraphEdge[];
  /** Счётчики графа (из нормализованных узлов и рёбер). */
  stats: {
    /** Число узлов-сущностей. */
    entities: number;
    /** Число узлов-фактов. */
    facts: number;
    /** Число рёбер. */
    edges: number;
  };
}

const DEFAULT_MESSAGES: MemoryRouteMessages = {
  invalidStatus: () => 'Недопустимый статус факта памяти',
  invalidState: () => 'Недопустимое состояние индекса памяти',
  invalidLimit: () => 'limit памяти: ожидается целое число от 1 до 200',
  invalidOffset: () => 'offset памяти: ожидается целое число не меньше 0',
  factNotFound: () => 'Факт памяти не найден',
  unavailable: () => 'Хранилище памяти недоступно',
  invalidBody: () => 'Некорректное тело запроса памяти',
  invalidSource: () => 'Недопустимый источник индекса памяти',
  invalidScope: () => 'Недопустимая область видимости индекса памяти',
  projectRequired: () => 'Индекс памяти строится в проекте: укажите projectId',
  projectNotFound: () => 'Проект не найден',
  workspaceRequired: () => 'У проекта нет рабочего каталога: индекс файлов строить негде',
  providerUnavailable: () => 'Провайдер памяти недоступен: плагин памяти не активен',
  indexNotFound: () => 'Индекс памяти не найден',
  indexNotToggleable: () => 'Инстансный индекс памяти отключить нельзя',
  indexFailed: () => 'Не удалось выполнить операцию с индексом памяти',
  indexCreated: () => 'Индекс памяти создан',
  invalidThreshold: () => 'Порог консолидации памяти: ожидается число от 0.5 до 0.99',
  consolidationFailed: () => 'Не удалось выполнить консолидацию памяти',
  consolidated: () => 'Консолидация памяти выполнена',
  invalidGraphDepth: () => 'Глубина графа памяти: ожидается целое число от 1 до 3',
  invalidGraphLimit: () => 'limit графа памяти: ожидается целое число от 1 до 200',
  invalidGraphEntity: () => 'Сущность графа памяти: ожидается непустая строка длиной до 200 символов',
  graphFailed: () => 'Не удалось прочитать граф памяти',
  forbidden: () => 'Доступ к проекту запрещён',
  providerNotFound: () => 'Провайдер памяти не найден',
  invalidAudience: () => 'Недопустимая аудитория факта памяти: ожидается agent | shared',
  invalidFactScope: () => 'Недопустимая область видимости факта памяти: ожидается project | projects | instance',
  invalidTags: () => 'Недопустимые теги факта памяти',
  invalidProjectIds: () => 'Недопустимый список проектов факта памяти',
  clearTargetRequired: () => 'Очистка памяти: укажите projectId или scope=instance',
  invalidClearScope: () => 'Очистка памяти: scope может быть только instance',
};

/** Дефолтный потолок выборки фактов. */
const DEFAULT_FACTS_LIMIT = 50;

/** Максимальный потолок выборки фактов (больше — обрезается). */
const MAX_FACTS_LIMIT = 200;

/** Нижняя граница порога кластеризации (косинус сходства). */
const MIN_CONSOLIDATION_THRESHOLD = 0.5;

/** Верхняя граница порога кластеризации (косинус сходства). */
const MAX_CONSOLIDATION_THRESHOLD = 0.99;

/** Глубина обхода графа по умолчанию (только указанная сущность). */
const DEFAULT_GRAPH_DEPTH = 1;

/** Максимальная глубина обхода графа (1 — сущность, 2 — её связи, 3 — связи связей). */
const MAX_GRAPH_DEPTH = 3;

/** Потолок узлов графа по умолчанию. */
const DEFAULT_GRAPH_LIMIT = 100;

/** Максимальный потолок узлов графа (больше — обрезается). */
const MAX_GRAPH_LIMIT = 200;

/**
 * Максимальная длина сущности графа (символы).
 *
 * Граница — из контракта тула графа (`entity` — строка 1..200): портал
 * отсекает мусор сам (400 `VALIDATION_ERROR`), иначе длинная сущность
 * дошла бы до тула и вернулась ошибкой плагина (422).
 */
const MAX_GRAPH_ENTITY_LENGTH = 200;

/** Разбор неотрицательного целого query-параметра (`null` — не задан). */
function parseIntegerParam(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  if (!/^-?\d+$/.test(raw.trim())) return Number.NaN;
  return Number.parseInt(raw.trim(), 10);
}

/**
 * Область видимости индекса из **query-параметра** (фильтр списка).
 *
 * `undefined` — без фильтра (пусто или `all`), `null` — мусор (400
 * `VALIDATION_ERROR`).
 */
function parseScopeFilter(raw: string | undefined): MemoryIndexScope | undefined | null {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value || value === 'all') return undefined;
  return MEMORY_INDEX_SCOPES.includes(value as MemoryIndexScope)
    ? (value as MemoryIndexScope)
    : null;
}

/**
 * Область видимости индекса из **тела запроса** (создание).
 *
 * Не задана (пусто/`undefined`) — `project` (прежнее поведение); неизвестное
 * значение — `null` (мусор → 400 `VALIDATION_ERROR`).
 */
function parseScopeBody(raw: unknown): MemoryIndexScope | null {
  if (raw === undefined || raw === null) return 'project';
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return 'project';
  return MEMORY_INDEX_SCOPES.includes(value as MemoryIndexScope)
    ? (value as MemoryIndexScope)
    : null;
}

/**
 * Нормализация счётчика из метаданных тула (не число/отрицательное — 0).
 *
 * Метаданные тула — недоверенный ввод: портал приводит их к форме отчёта,
 * чтобы ответ API не зависел от того, что вернул плагин.
 */
function normalizeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

/**
 * Нормализация состава кластеров из метаданных тула.
 *
 * Кластер без канона (`keptId`) в отчёт не попадает — иначе клиент получил бы
 * «замену неизвестно на что».
 */
function normalizeConsolidationItems(value: unknown): MemoryConsolidationItem[] {
  if (!Array.isArray(value)) return [];
  const items: MemoryConsolidationItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const keptId = typeof item.keptId === 'string' ? item.keptId.trim() : '';
    if (!keptId) continue;
    const supersededIds = Array.isArray(item.supersededIds)
      ? item.supersededIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => id.length > 0)
      : [];
    const similarity =
      typeof item.similarity === 'number' && Number.isFinite(item.similarity) ? item.similarity : 0;
    items.push({ keptId, supersededIds, similarity });
  }
  return items;
}

/** Отчёт консолидации — из метаданных тула (пустое → нули). */
function normalizeConsolidationReport(metadata?: Record<string, unknown>): MemoryConsolidationReport {
  return {
    clusters: normalizeCount(metadata?.clusters),
    superseded: normalizeCount(metadata?.superseded),
    kept: normalizeCount(metadata?.kept),
    items: normalizeConsolidationItems(metadata?.items),
  };
}

/**
 * Код ошибки тула (`metadata.code`) — для `error.details.code`.
 *
 * Плагин отдаёт машинный код (напр. `plugin.embedding_not_configured`),
 * клиенту он полезнее текста; нестрока/пустой код — код не пробрасывается.
 */
function toolErrorDetails(metadata?: Record<string, unknown>): { code: string } | undefined {
  const code = metadata?.code;
  if (typeof code !== 'string' || !code.trim()) return undefined;
  return { code: code.trim() };
}

/**
 * Необязательная строка из метаданных тула (обрезанная; пустая — нет поля).
 *
 * Идентификаторы (`name`/`factId`/`entity`) обрезаются — это имена, а не текст.
 */
function optionalIdent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Необязательный текст из метаданных тула (как есть; пустая — нет поля).
 *
 * Текст факта не обрезается: это содержимое факта, а не идентификатор.
 */
function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim() ? value : undefined;
}

/**
 * Узлы графа — из метаданных тула (недоверенный ввод приводится к форме).
 *
 * Узел без `id` или с неизвестным `kind` в ответ не попадает: иначе клиент
 * получил бы «вершину, о которой ничего не известно».
 */
function normalizeGraphNodes(value: unknown): MemoryGraphNode[] {
  if (!Array.isArray(value)) return [];
  const nodes: MemoryGraphNode[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const node = raw as Record<string, unknown>;
    const id = optionalIdent(node.id);
    if (!id) continue;
    const kind = node.kind;
    if (kind !== 'entity' && kind !== 'fact') continue;
    const name = optionalIdent(node.name);
    const factId = optionalIdent(node.factId);
    const text = optionalText(node.text);
    const entity = optionalIdent(node.entity);
    nodes.push({
      id,
      kind,
      ...(name ? { name } : {}),
      ...(factId ? { factId } : {}),
      ...(text ? { text } : {}),
      ...(entity ? { entity } : {}),
    });
  }
  return nodes;
}

/**
 * Рёбра графа — из метаданных тула (недоверенный ввод приводится к форме).
 *
 * Ребро без `from`/`to` в ответ не попадает — оно не привязано к узлам.
 */
function normalizeGraphEdges(value: unknown): MemoryGraphEdge[] {
  if (!Array.isArray(value)) return [];
  const edges: MemoryGraphEdge[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const edge = raw as Record<string, unknown>;
    const from = optionalIdent(edge.from);
    const to = optionalIdent(edge.to);
    if (!from || !to) continue;
    const relation = optionalIdent(edge.relation);
    edges.push({ from, to, ...(relation ? { relation } : {}) });
  }
  return edges;
}

/**
 * Граф памяти — из метаданных тула.
 *
 * Счётчики — **из нормализованных узлов и рёбер**: ответ плагина не должен
 * расходиться с формой графа (иначе портал показал бы «3 сущности» при двух
 * узлах в ответе).
 */
function normalizeMemoryGraph(metadata?: Record<string, unknown>): MemoryGraph {
  const nodes = normalizeGraphNodes(metadata?.nodes);
  const edges = normalizeGraphEdges(metadata?.edges);
  return {
    nodes,
    edges,
    stats: {
      entities: nodes.filter((node) => node.kind === 'entity').length,
      facts: nodes.filter((node) => node.kind === 'fact').length,
      edges: edges.length,
    },
  };
}

/**
 * Фабрика роутов портала памяти (ADR-107, PROP-047 §2.1).
 *
 * `auth.requireAuth` — обязательный guard чтения по умолчанию; managed
 * backend передаёт `opts.guard` (ADMIN).
 */
export function createMemoryRoutes(
  auth: MemoryRoutesAuth,
  opts: MemoryRoutesOptions = {},
): Hono {
  const app = new Hono();
  const guard = opts.guard ?? auth.requireAuth;
  const messages: MemoryRouteMessages = { ...DEFAULT_MESSAGES, ...(opts.messages ?? {}) };

  /** Состояние провайдера памяти: активен ли (реестр) и его namespace. */
  interface ProviderState {
    name: string;
    active: boolean;
    namespace: string;
  }
  const providerState = (name: string): ProviderState => ({
    name,
    active: opts.isPluginActive?.(name) ?? false,
    namespace: pluginMemoryNamespace(name),
  });

  /** Гибрид (ADR-042): клиент удалённого backend (managed не передаёт). */
  const resolveRemoteClient = (): RemoteBackendClient | null => opts.getRemoteClient?.() ?? null;
  /** 502: гибридный режим не настроен, а ресурс — `remote:`. */
  const remoteUnavailable = (c: Context) =>
    c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
  /** RemoteError → HTTP-ответ (тот же формат, что у project-роутов). */
  const mapRemoteError = (c: Context, err: unknown): Response | undefined => {
    const http = remoteErrorToHttp(err);
    if (!http) return undefined;
    return c.json(
      { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
      http.status as 400 | 401 | 404 | 409 | 500 | 502,
    );
  };

  /** Порты памяти (могут быть не сконфигурированы — тогда 503). */
  const factsPort = (): MemoryFactRepository | undefined => opts.memory?.facts;
  const indexesPort = (): MemoryIndexRepository | undefined => opts.memory?.indexes;

  /** Ответ 503: порты памяти не сконфигурированы. */
  const unavailable = (c: Context) =>
    c.json({ error: { code: 'MEMORY_UNAVAILABLE', message: messages.unavailable(c) } }, 503);

  /**
   * Ошибка API в общем формате `{ error: { code, message } }`.
   *
   * `details` — аддитивное поле (напр. машинный код тула в `error.details.code`).
   */
  const apiError = (
    c: Context,
    code: string,
    message: string,
    status: 400 | 404 | 409 | 422,
    details?: Record<string, unknown>,
  ) => c.json({ error: { code, message, ...(details ? { details } : {}) } }, status);

  /** 409: плагин памяти не активен либо его тул не зарегистрирован. */
  const providerUnavailable = (c: Context) =>
    apiError(c, 'MEMORY_PROVIDER_UNAVAILABLE', messages.providerUnavailable(c), 409);

  /** 404: индекса нет (или он чужого namespace — как «не найдено»). */
  const indexNotFound = (c: Context) =>
    apiError(c, 'MEMORY_INDEX_NOT_FOUND', messages.indexNotFound(c), 404);

  /** 403: нет прав на проект (граничная проверка доступа). */
  const forbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);

  /** ADR-160 Q8: роль `ADMIN` запроса (опция фабрики либо роль из контекста). */
  const userRoles = (c: Context): string[] => {
    const user = c.get('user' as never) as { roles?: string[] } | undefined;
    return Array.isArray(user?.roles) ? user.roles : [];
  };
  const isAdmin = (c: Context): boolean =>
    auth.isAdmin ? auth.isAdmin(c) : userRoles(c).includes('ADMIN');

  /** Активен ли провайдер памяти (реестр провайдеров). */
  const providerActive = (name: string): boolean => {
    if (opts.isPluginActive) return opts.isPluginActive(name) === true;
    if (opts.providers) return opts.providers().some((provider) => provider.name === name);
    return false;
  };

  /** 404: провайдер памяти неизвестен/не активен. */
  const providerNotFound = (c: Context) =>
    apiError(c, 'MEMORY_PROVIDER_NOT_FOUND', messages.providerNotFound(c), 404);

  /**
   * ADR-160 Q8: владелец проекта или ADMIN (EDITOR → 403). Не задан —
   * разрешено (standalone: единственный пользователь); исключение — отказ.
   */
  const authorizeProjectOwnerAccess = async (
    c: Context,
    projectId: string,
  ): Promise<boolean> => {
    if (isAdmin(c)) return true;
    const authorize = opts.authorizeProjectOwner;
    if (!authorize) return true;
    try {
      return (await authorize(c, projectId)) === true;
    } catch {
      return false;
    }
  };

  /** Актор журнала безопасности (id пользователя либо `local`). */
  const resolveActor = async (c: Context): Promise<string> => {
    if (opts.resolveActor) {
      const actor = (await opts.resolveActor(c))?.trim();
      if (actor) return actor;
    }
    const user = c.get('user' as never) as { id?: string } | undefined;
    return user?.id?.trim() || 'local';
  };

  /**
   * Аудит очистки памяти (ADR-160 Q9, best-effort).
   *
   * В записи только провайдер, проект/инстанс и счётчики: ни текстов фактов,
   * ни значений, ни путей (инвариант 13).
   */
  const recordMemoryAudit = async (
    c: Context,
    action: 'clear' | 'purge',
    result: MemoryProviderDataClearResult,
  ): Promise<void> => {
    const sink = opts.securityAudit;
    if (!sink) return;
    try {
      const entry: SecurityAuditEntry = {
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor: await resolveActor(c),
        scope: 'memory',
        action,
        source: 'runtime',
        before: null,
        after: {
          provider: result.provider,
          projectId: result.projectId,
          deletedFacts: result.deletedFacts,
          deletedIndexes: result.deletedIndexes,
        },
        version: 1,
      };
      await sink.append(entry);
    } catch (err) {
      console.warn(
        `[memory] аудит очистки (${action}) не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /**
   * ГРАНИЧНАЯ проверка доступа к проекту (инвариант 16): `read` — чтение,
   * `write` — изменение содержимого.
   *
   * Правило — в одной точке (внутри обработчиков проверок нет):
   * - проверка **не задана** → разрешено (standalone: пользователь один);
   * - **исключение из callback → отказ** (fail-closed: сбой проверки не должен
   *   превращаться в разрешение);
   * - не-`true` → отказ.
   */
  const authorizeProjectAccess = async (
    c: Context,
    projectId: string,
    mode: 'read' | 'write',
  ): Promise<boolean> => {
    const authorize = opts.authorizeProject;
    if (!authorize) return true;
    try {
      return (await authorize(c, projectId, mode)) === true;
    } catch {
      return false;
    }
  };

  /**
   * Полная граничная проверка проектного адреса: сначала проекция service-key
   * (`allowedProjects`, ADR-052 — `403 PROJECT_FORBIDDEN`), затем RBAC-колбэк
   * фабрики (`403 FORBIDDEN`). Одна точка — иначе порядок двух проверок
   * разошёлся бы по десятку обработчиков.
   */
  const denyProjectAccess = async (
    c: Context,
    projectId: string,
    mode: 'read' | 'write',
  ): Promise<Response | undefined> => {
    const denied = checkServiceProjectProjection(c, projectId);
    if (denied) return denied;
    return (await authorizeProjectAccess(c, projectId, mode)) ? undefined : forbidden(c);
  };

  /**
   * ADR-160: провайдер запроса — `?provider=` (явно), иначе провайдер проекта
   * (`project.memory.provider` через `opts.resolveProject` по `projectId`),
   * иначе `plugins.memory.defaultProvider`. Ничего — `null` (пустое состояние).
   */
  const resolveProvider = async (
    c: Context,
    projectId?: string,
  ): Promise<ProviderState | null> => {
    const explicit = c.req.query('provider')?.trim() ?? '';
    if (explicit) return providerState(explicit);
    const pid = projectId?.trim() || c.req.query('projectId')?.trim() || '';
    if (pid) {
      const project = await resolvePortalProject(pid);
      const fromProject = project?.memoryProvider?.trim() ?? '';
      if (fromProject) return providerState(fromProject);
    }
    const fallback = (opts.defaultProvider ?? '').trim();
    if (fallback) return providerState(fallback);
    return null;
  };

  /**
   * Провайдер памяти доступен: инвокер задан **и** выбранный плагин активен.
   *
   * Без инвокера или без активного провайдера мутации невозможны — портал
   * отвечает 409, а не падает.
   */
  const providerAvailable = (provider: ProviderState | null): boolean =>
    typeof opts.invokeTool === 'function' && !!provider && provider.active;

  /** Тело запроса как объект (`null` — нечитаемый JSON или не объект). */
  const readBody = async (c: Context): Promise<Record<string, unknown> | null> => {
    try {
      const raw = await c.req.text();
      if (!raw.trim()) return {};
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  /**
   * Резолв проекта для мутации индекса (fail-closed: нет проекта — `null`).
   */
  const resolvePortalProject = async (
    projectId: string,
  ): Promise<MemoryPortalProject | null> => {
    if (!opts.resolveProject) return null;
    try {
      return await opts.resolveProject(projectId);
    } catch {
      return null;
    }
  };

  /** Рабочий каталог вызова: workspace проекта, иначе каталог данных инстанса. */
  const workingDirOf = (project: MemoryPortalProject | null): string =>
    project?.workspace ?? opts.dataDir ?? process.cwd();

  /**
   * Проект для операции над **существующим** индексом — по области видимости
   * записи (`MemoryIndexRecord.scope`).
   *
   * - **project** — проектный индекс: права (`write`) проверяются **на
   *   границе** (инвариант 16), проект обязан существовать, у индекса по
   *   файлам нужен workspace;
   * - **instance** — **инстансный** индекс: права проекта **не применяются**
   *   (операция инстансная; в managed портал и так под ADMIN), а проект нужен
   *   только как **источник корпуса** (`source.kind === 'files'`) — из него
   *   берётся workspace; без него рабочий каталог вызова = каталог данных
   *   инстанса.
   *
   * Порядок — как у проектного индекса: **404 раньше 403** (сначала «есть ли
   * проект», потом права).
   */
  const resolveIndexProject = async (
    c: Context,
    index: MemoryIndexRecord,
    opts: { requireWorkspace: boolean },
  ): Promise<
    { ok: true; project: MemoryPortalProject | null } | { ok: false; response: Response }
  > => {
    const instanceScope = index.scope === 'instance';
    const projectId = index.projectId;
    // Проект нужен: проектному индексу — всегда (владелец), инстансному —
    // только как источник корпуса (файлы).
    if (!projectId || (instanceScope && index.source.kind !== 'files')) {
      return { ok: true, project: null };
    }
    // ADR-052: проекция `allowedProjects` — до чтения порта проекта и до RBAC.
    // Инстансный индекс проектных прав не требует, но корпус `files` читается из
    // workspace проекта — проекция применяется и к источнику корпуса.
    const denied = checkServiceProjectProjection(c, projectId);
    if (denied) return { ok: false, response: denied };
    const project = await resolvePortalProject(projectId);
    if (!project) {
      return {
        ok: false,
        response: apiError(c, 'PROJECT_NOT_FOUND', messages.projectNotFound(c), 404),
      };
    }
    if (!instanceScope) {
      // Права на изменение содержимого проекта — до вызова тула (инвариант 16).
      if (!(await authorizeProjectAccess(c, projectId, 'write'))) {
        return { ok: false, response: forbidden(c) };
      }
      // PROP-154: архив проекта — read-only (мутации индекса → 409).
      const archived = projectArchivedError(project);
      if (archived) return { ok: false, response: archivedJson(c, archived) };
    }
    if (opts.requireWorkspace && index.source.kind === 'files' && !project.workspace) {
      return {
        ok: false,
        response: apiError(c, 'MEMORY_WORKSPACE_REQUIRED', messages.workspaceRequired(c), 400),
      };
    }
    return { ok: true, project };
  };

  /**
   * Вызов админ-тула плагина памяти.
   *
   * Провал тула (`isError`) — 422 с кодом операции и текстом из `content`
   * (внутренние пути замаскированы). Отсутствие тула в реестре
   * (`MemoryProviderUnavailableError`) — 409. Прочие броски — 422.
   *
   * `withDetails` — пробросить машинный код тула (`metadata.code`) в
   * `error.details.code` (для консолидации: `plugin.embedding_not_configured`).
   */
  const invokeMemoryTool = async (
    c: Context,
    input: MemoryToolInvokeInput,
    failure: { code: string; message: string; withDetails?: boolean },
  ): Promise<{ ok: true; result: ToolResult } | { ok: false; response: Response }> => {
    const invoke = opts.invokeTool;
    if (!invoke) return { ok: false, response: providerUnavailable(c) };
    let result: ToolResult;
    try {
      result = await invoke(input);
    } catch (error) {
      if (error instanceof MemoryProviderUnavailableError) {
        return { ok: false, response: providerUnavailable(c) };
      }
      return {
        ok: false,
        response: apiError(c, failure.code, failure.message, 422),
      };
    }
    if (result?.isError) {
      const text = redactInternalPaths(result.content ?? '', input.workingDir, opts.dataDir);
      const details = failure.withDetails ? toolErrorDetails(result.metadata) : undefined;
      return {
        ok: false,
        response: apiError(
          c,
          failure.code,
          text.trim() ? text : failure.message,
          422,
          details,
        ),
      };
    }
    return { ok: true, result };
  };

  /** Вызов админ-тула индекса памяти (`MEMORY_INDEX_FAILED`). */
  const invokeIndexTool = (c: Context, input: MemoryToolInvokeInput) =>
    invokeMemoryTool(c, input, {
      code: 'MEMORY_INDEX_FAILED',
      message: messages.indexFailed(c),
    });

  /**
   * Статус портала памяти: провайдер, готовность и сводные счётчики.
   *
   * Счётчики — через порты (`count` фактов, выборка индексов), а не по
   * выборке: пагинация не должна ломать счётчик.
   */
  app.get('/status', guard, async (c) => {
    const resolved = await resolveProvider(c);
    const active = resolved?.active ?? false;
    const namespace = resolved?.namespace ?? '';
    const provider: MemoryStatusView['provider'] = {
      id: namespace,
      // Плагин памяти по дизайну `inline` (ADR-107 §2.2); не активен — режим
      // неизвестен (`null`).
      mode: active ? 'inline' : null,
      active,
    };

    const facts = factsPort();
    const indexes = indexesPort();
    if (!resolved || !active || !facts || !indexes) {
      const empty: MemoryStatusView = {
        provider,
        readiness: 'unavailable',
        namespace,
        facts: { total: 0, active: 0 },
        indexes: { total: 0, ready: 0, stale: 0, failed: 0, building: 0 },
      };
      return c.json(empty);
    }

    const [factsTotal, factsActive, indexList] = await Promise.all([
      facts.count({ namespace }),
      facts.count({ namespace, status: 'active' }),
      indexes.listIndexes({ namespace }),
    ]);

    const indexesSummary: MemoryIndexesSummary = {
      total: indexList.length,
      ready: 0,
      stale: 0,
      failed: 0,
      building: 0,
    };
    for (const index of indexList) {
      if (index.state === 'ready') indexesSummary.ready += 1;
      else if (index.state === 'stale') indexesSummary.stale += 1;
      else if (index.state === 'failed') indexesSummary.failed += 1;
      else if (index.state === 'building') indexesSummary.building += 1;
    }

    // `degraded` — есть индексы, требующие вмешательства (`failed`/`stale`).
    const readiness: MemoryPortalReadiness =
      indexesSummary.failed > 0 || indexesSummary.stale > 0 ? 'degraded' : 'ready';

    const view: MemoryStatusView = {
      provider,
      readiness,
      namespace,
      facts: { total: factsTotal, active: factsActive },
      indexes: indexesSummary,
    };
    return c.json(view);
  });

  /**
   * ADR-160: список активных провайдеров памяти (`GET /memory/providers`).
   *
   * Отдаёт метаданные реестра (`name`/`title?`/`description?`/`capabilities`/
   * `version`/`trustLevel?`) и `missing` — имена из `project.memory.provider`,
   * которых нет среди активных (висячая ссылка не чистится автоматически).
   */
  app.get('/providers', guard, async (c) => {
    const raw = opts.providers?.() ?? [];
    const providers: MemoryProviderView[] = raw.map((provider) => ({
      name: provider.name,
      ...(provider.title !== undefined ? { title: provider.title } : {}),
      ...(provider.description !== undefined ? { description: provider.description } : {}),
      capabilities: [...provider.capabilities],
      version: provider.version,
      ...(provider.trustLevel !== undefined ? { trustLevel: provider.trustLevel } : {}),
    }));
    const active = new Set(providers.map((provider) => provider.name));
    const missing = new Set<string>();
    if (opts.listProjects) {
      try {
        const projects = await opts.listProjects();
        for (const project of projects) {
          const name = (project.memoryProvider ?? '').trim();
          if (name && !active.has(name)) missing.add(name);
        }
      } catch {
        // Ошибка источника проектов не ломает список провайдеров: `missing` пуст.
      }
    }
    const view: MemoryProvidersView = {
      providers,
      missing: [...missing].sort((a, b) => a.localeCompare(b)),
    };
    return c.json(view);
  });

  /**
   * ADR-160: статистика провайдера памяти по namespace (`GET /providers/:name/stats`).
   *
   * Без `projectId` — инстансные агрегаты по namespace; с `projectId` — только
   * видимое в проекте: факты (`projectId` матч / `scope:'projects'` содержит
   * `projectId` / `instance`) и индексы (`projectId` матч либо `scope:'instance'`).
   * Индексы отдают и разбивку по областям (`byScope`: `project`/`instance`).
   * Фильтр — в памяти поверх `list` (составного фильтра видимости у порта нет).
   */
  app.get('/providers/:name/stats', guard, async (c) => {
    const name = c.req.param('name');
    const projectId = c.req.query('projectId')?.trim() || undefined;
    if (projectId) {
      const denied = await denyProjectAccess(c, projectId, 'read');
      if (denied) return denied;
    }
    if (!providerActive(name)) return providerNotFound(c);
    const facts = factsPort();
    const indexes = indexesPort();
    if (!facts || !indexes) return unavailable(c);

    const namespace = pluginMemoryNamespace(name);
    const [allFacts, allIndexes] = await Promise.all([
      listAllFacts(facts, namespace),
      listAllIndexes(indexes, namespace),
    ]);
    const factsInScope = projectId
      ? allFacts.filter((fact) => factVisibleInProject(fact, projectId))
      : allFacts;
    const indexesInScope = projectId
      ? allIndexes.filter((index) => indexVisibleInProject(index, projectId))
      : allIndexes;

    const byStatus: Record<MemoryFactStatus, number> = {
      candidate: 0,
      active: 0,
      superseded: 0,
      retracted: 0,
    };
    const byAudience: Record<MemoryFactAudience, number> = { agent: 0, shared: 0 };
    const byScope: Record<MemoryFactScope, number> = { project: 0, projects: 0, instance: 0 };
    for (const fact of factsInScope) {
      if (fact.status in byStatus) byStatus[fact.status] += 1;
      byAudience[factAudienceOf(fact)] += 1;
      byScope[factScopeOf(fact)] += 1;
    }
    const byState: Record<MemoryIndexState, number> = {
      building: 0,
      ready: 0,
      stale: 0,
      failed: 0,
    };
    const indexesByScope: Record<MemoryIndexScope, number> = { project: 0, instance: 0 };
    for (const index of indexesInScope) {
      if (index.state in byState) byState[index.state] += 1;
      const indexScope: MemoryIndexScope = index.scope === 'instance' ? 'instance' : 'project';
      indexesByScope[indexScope] += 1;
    }
    const view: MemoryProviderStatsView = {
      provider: name,
      namespace,
      projectId: projectId ?? null,
      facts: {
        total: factsInScope.length,
        byStatus,
        byAudience,
        byScope,
      },
      indexes: {
        total: indexesInScope.length,
        byState,
        byScope: indexesByScope,
      },
    };
    return c.json(view);
  });

  /**
   * ADR-160: очистка данных провайдера памяти
   * (`DELETE /memory/providers/:name/data?projectId=` или `?scope=instance`).
   *
   * Права (Q8): с `projectId` — владелец проекта или `ADMIN` (`EDITOR` → 403);
   * `scope=instance` — только `ADMIN`. Что удаляется: project-режим — факты и
   * индексы namespace с `projectId ===`; instance — все факты и индексы
   * namespace (включая instance-скоуп); индексы — вместе с чанками.
   *
   * Аудит (Q9): `scope:'memory'`, `action:'clear'` (проект) / `'purge'`
   * (инстанс), в записи — только счётчики и адрес (без текстов/значений).
   */
  app.delete('/providers/:name/data', guard, async (c) => {
    const name = c.req.param('name');
    const rawScope = c.req.query('scope');
    const scope = rawScope === undefined ? undefined : rawScope.trim();
    const projectId = c.req.query('projectId')?.trim() || undefined;
    if (scope !== undefined && scope !== '' && scope !== 'instance') {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidClearScope(c), 400);
    }
    const instanceScope = scope === 'instance';
    if (instanceScope && projectId) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidClearScope(c), 400);
    }
    if (!instanceScope && !projectId) {
      return apiError(c, 'VALIDATION_ERROR', messages.clearTargetRequired(c), 400);
    }

    if (!providerActive(name)) return providerNotFound(c);
    const facts = factsPort();
    const indexes = indexesPort();
    if (!facts || !indexes) return unavailable(c);

    if (instanceScope) {
      // Инстансная операция проекта не адресует: для service-key с
      // проектной проекцией — fail-closed (как у instance-секретов).
      const denied = checkServiceProjectProjection(c, undefined);
      if (denied) return denied;
      if (!isAdmin(c)) return forbidden(c);
    } else {
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;
      const project = await resolvePortalProject(projectId as string);
      if (!project) {
        return apiError(c, 'PROJECT_NOT_FOUND', messages.projectNotFound(c), 404);
      }
      if (!(await authorizeProjectOwnerAccess(c, projectId as string))) {
        return forbidden(c);
      }
      // PROP-154: очистка памяти архивного проекта — 409 (до удаления).
      const archivedClear = projectArchivedError(project);
      if (archivedClear) return archivedJson(c, archivedClear);
    }

    const namespace = pluginMemoryNamespace(name);
    const [allFacts, allIndexes] = await Promise.all([
      listAllFacts(facts, namespace),
      listAllIndexes(indexes, namespace),
    ]);
    const targetFacts = instanceScope
      ? allFacts
      : allFacts.filter((fact) => fact.projectId === projectId);
    const targetIndexes = instanceScope
      ? allIndexes
      : allIndexes.filter((index) => index.projectId === projectId);

    let deletedFacts = 0;
    for (const fact of targetFacts) {
      if (await facts.delete(fact.id)) deletedFacts += 1;
    }
    let deletedIndexes = 0;
    for (const index of targetIndexes) {
      // Чанки удаляются явно (до записи индекса): каскад порта — страховка.
      await indexes.deleteChunks(index.id);
      if (await indexes.deleteIndex(index.id)) deletedIndexes += 1;
    }

    const result: MemoryProviderDataClearResult = {
      provider: name,
      projectId: instanceScope ? null : (projectId ?? null),
      deletedFacts,
      deletedIndexes,
    };
    await recordMemoryAudit(c, instanceScope ? 'purge' : 'clear', result);
    if (deletedFacts + deletedIndexes > 0) {
      opts.onMemoryChanged?.({ scope: 'facts', action: 'delete', provider: name });
    }
    return c.json(result);
  });

  /**
   * Список фактов памяти. Фильтры — по «И», `namespace` подставляет сервер.
   */
  app.get('/facts', guard, async (c) => {
    const facts = factsPort();
    if (!facts) return unavailable(c);

    const rawStatus = c.req.query('status');
    let statusFilter: MemoryFactStatusFilter = 'active';
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus === 'all') {
        statusFilter = 'all';
      } else if (!MEMORY_FACT_STATUSES.includes(rawStatus as MemoryFactStatus)) {
        return c.json(
          { error: { code: 'VALIDATION_ERROR', message: messages.invalidStatus(c) } },
          400,
        );
      } else {
        statusFilter = rawStatus as MemoryFactStatus;
      }
    }

    const rawLimit = c.req.query('limit');
    const parsedLimit = parseIntegerParam(rawLimit);
    if (parsedLimit !== null && (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_FACTS_LIMIT)) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.invalidLimit(c) } },
        400,
      );
    }
    const limit = parsedLimit ?? DEFAULT_FACTS_LIMIT;

    const rawOffset = c.req.query('offset');
    const parsedOffset = parseIntegerParam(rawOffset);
    if (parsedOffset !== null && (!Number.isFinite(parsedOffset) || parsedOffset < 0)) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.invalidOffset(c) } },
        400,
      );
    }
    const offset = parsedOffset ?? 0;

    const kind = c.req.query('kind')?.trim() || undefined;
    const projectId = c.req.query('projectId')?.trim() || undefined;
    const query = c.req.query('query')?.trim() || undefined;

    // ADR-160: фильтры скоупа/аудитории/агента/тегов (невалидные значения → 400).
    const rawAudience = c.req.query('audience');
    let audienceFilter: MemoryFactAudience | undefined;
    if (rawAudience !== undefined && rawAudience.trim() !== '') {
      const value = rawAudience.trim();
      if (!MEMORY_FACT_AUDIENCES.includes(value as MemoryFactAudience)) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidAudience(c), 400);
      }
      audienceFilter = value as MemoryFactAudience;
    }
    // `scope` — значение или список через запятую (значения из MEMORY_FACT_SCOPES).
    const rawFactScope = c.req.query('scope');
    let factScopeFilter: MemoryFactScope[] | undefined;
    if (rawFactScope !== undefined && rawFactScope.trim() !== '') {
      const values = rawFactScope.split(',').map((part) => part.trim());
      if (values.some((value) => !MEMORY_FACT_SCOPES.includes(value as MemoryFactScope))) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidFactScope(c), 400);
      }
      factScopeFilter = [...new Set(values)] as MemoryFactScope[];
    }
    // `ids` — список id через запятую (trim, непустые, дедуп).
    const rawIds = c.req.query('ids');
    let idsFilter: string[] | undefined;
    if (rawIds !== undefined) {
      const ids = new Set(rawIds.split(',').map((part) => part.trim()).filter(Boolean));
      if (ids.size > 0) idsFilter = [...ids];
    }
    const agentRoleFilter = c.req.query('agentRole')?.trim() || undefined;
    const rawTags = c.req.query('tags');
    let tagsFilter: string[] | undefined;
    if (rawTags !== undefined && rawTags.trim() !== '') {
      const normalized = normalizeMemoryTags(rawTags.split(',').map((tag) => tag.trim()));
      if (normalized.invalid.length > 0) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidTags(c), 400);
      }
      if (normalized.tags.length > 0) tagsFilter = normalized.tags;
    }

    // Права на проект — до чтения из порта (инвариант 16): проекция
    // `allowedProjects` (ADR-052), затем RBAC-колбэк. Без `projectId` скоуп —
    // инстанс: проектных данных в нём нет (guard остаётся).
    if (projectId) {
      const denied = await denyProjectAccess(c, projectId, 'read');
      if (denied) return denied;
    }

    // ADR-160: провайдер запроса; нет/не активен — пустые данные (не 409/404).
    const provider = await resolveProvider(c, projectId);
    if (!provider || !provider.active) {
      return c.json({ items: [], total: 0, limit, offset });
    }
    // Namespace подставляет сервер: клиент его не задаёт.
    const base: MemoryFactQuery = {
      namespace: provider.namespace,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(kind ? { kind } : {}),
      ...(projectId ? { projectId } : {}),
      ...(audienceFilter ? { audience: audienceFilter } : {}),
      ...(factScopeFilter && factScopeFilter.length === 1 ? { scope: factScopeFilter[0] } : {}),
      ...(agentRoleFilter ? { agentRole: agentRoleFilter } : {}),
      ...(tagsFilter ? { tags: tagsFilter } : {}),
    };

    // Видимость в проекте, ids, список scope и поиск порт не умеет — в памяти.
    const inMemory = Boolean(projectId) || idsFilter !== undefined
      || (factScopeFilter?.length ?? 0) > 1 || Boolean(query);
    let page: MemoryFactsPage;
    if (inMemory) {
      const needle = query?.toLowerCase() ?? '';
      const matched = (await listAllFacts(facts, provider.namespace)).filter((fact) => {
        if (statusFilter !== 'all' && fact.status !== statusFilter) return false;
        if (kind && fact.kind !== kind) return false;
        if (audienceFilter && factAudienceOf(fact) !== audienceFilter) return false;
        if (factScopeFilter && !factScopeFilter.includes(factScopeOf(fact))) return false;
        if (agentRoleFilter && fact.agentRole !== agentRoleFilter) return false;
        if (tagsFilter && !tagsFilter.every((tag) => (fact.tags ?? []).includes(tag))) return false;
        if (idsFilter && !idsFilter.includes(fact.id)) return false;
        if (projectId && !factVisibleInProject(fact, projectId)) return false;
        if (needle && !fact.text.toLowerCase().includes(needle)) return false;
        return true;
      }).sort((a, b) => {
        const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
        if (diff !== 0 && !Number.isNaN(diff)) return diff;
        return a.id.localeCompare(b.id);
      });
      const items = matched.slice(offset, offset + limit);
      page = { items, total: matched.length, limit, offset };
    } else {
      const [items, total] = await Promise.all([facts.list({ ...base, limit, offset }), facts.count(base)]);
      page = { items, total, limit, offset };
    }
    return c.json(page);
  });

  /** Факт памяти по id (только в namespace портала). */
  app.get('/facts/:id', guard, async (c) => {
    const facts = factsPort();
    if (!facts) return unavailable(c);

    const provider = await resolveProvider(c);
    if (!provider || !provider.active) {
      return c.json(
        { error: { code: 'MEMORY_FACT_NOT_FOUND', message: messages.factNotFound(c) } },
        404,
      );
    }
    const id = c.req.param('id');
    const fact = await facts.get(id);
    // Чужой namespace выглядит как «не найдено» — иначе по коду ответа можно
    // было бы отличить существующий чужой id от несуществующего.
    if (!fact || fact.namespace !== provider.namespace) {
      return c.json(
        { error: { code: 'MEMORY_FACT_NOT_FOUND', message: messages.factNotFound(c) } },
        404,
      );
    }
    // Права — по проекту **самого факта** (клиент его не подменяет). Факт без
    // проекта — запись инстанса: проверять нечего (guard остаётся).
    if (fact.projectId) {
      const denied = await denyProjectAccess(c, fact.projectId, 'read');
      if (denied) return denied;
    }
    return c.json(fact);
  });

  /**
   * ADR-160: правка видимости факта (`PATCH /memory/facts/:id`).
   *
   * Тело строго: `{ audience?, scope?, projectIds?, tags? }` (лишние поля →
   * 400). Валидация: `audience` — `agent|shared`, `scope` —
   * `project|projects|instance`; `scope:'projects'` требует непустого
   * `projectIds`; `audience:'agent'` допустим только у факта с `agentRole`.
   * Теги нормализуются как в плагине (lowercase/trim, формат, ≤ 32, ≤ 8).
   *
   * Права (Q8): владелец проекта факта (`fact.projectId`) или `ADMIN`;
   * instance-факты и межпроектные (`scope:'projects'`) — только `ADMIN`.
   */
  app.patch('/facts/:id', guard, async (c) => {
    const facts = factsPort();
    if (!facts) return unavailable(c);

    const provider = await resolveProvider(c);
    if (!provider || !provider.active) {
      return c.json(
        { error: { code: 'MEMORY_FACT_NOT_FOUND', message: messages.factNotFound(c) } },
        404,
      );
    }
    const id = c.req.param('id');
    const fact = await facts.get(id);
    if (!fact || fact.namespace !== provider.namespace) {
      return c.json(
        { error: { code: 'MEMORY_FACT_NOT_FOUND', message: messages.factNotFound(c) } },
        404,
      );
    }

    const body = await readBody(c);
    if (!body) return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);
    const allowedKeys = new Set(['audience', 'scope', 'projectIds', 'tags']);
    if (
      Object.keys(body).length === 0
      || Object.keys(body).some((key) => !allowedKeys.has(key))
    ) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);
    }

    let audience: MemoryFactAudience | undefined;
    if ('audience' in body) {
      const value = body.audience;
      if (value !== 'agent' && value !== 'shared') {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidAudience(c), 400);
      }
      audience = value;
    }
    let scope: MemoryFactScope | undefined;
    if ('scope' in body) {
      const value = body.scope;
      if (!MEMORY_FACT_SCOPES.includes(value as MemoryFactScope)) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidFactScope(c), 400);
      }
      scope = value as MemoryFactScope;
    }
    let projectIds: string[] | undefined;
    if ('projectIds' in body) {
      if (!Array.isArray(body.projectIds)) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidProjectIds(c), 400);
      }
      const cleaned: string[] = [];
      for (const raw of body.projectIds) {
        if (typeof raw !== 'string') {
          return apiError(c, 'VALIDATION_ERROR', messages.invalidProjectIds(c), 400);
        }
        const trimmed = raw.trim();
        if (!trimmed) {
          return apiError(c, 'VALIDATION_ERROR', messages.invalidProjectIds(c), 400);
        }
        if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
      }
      projectIds = cleaned;
    }
    let tags: string[] | undefined;
    if ('tags' in body) {
      if (!Array.isArray(body.tags)) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidTags(c), 400);
      }
      const normalized = normalizeMemoryTags(body.tags);
      if (normalized.invalid.length > 0) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidTags(c), 400);
      }
      tags = normalized.tags;
    }

    // Итоговое состояние после правки — проверки инвариантов факта.
    const currentScope = factScopeOf(fact);
    const effectiveScope = scope ?? currentScope;
    if (scope === undefined && projectIds !== undefined && currentScope !== 'projects') {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidProjectIds(c), 400);
    }
    if (projectIds !== undefined && effectiveScope !== 'projects') {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidProjectIds(c), 400);
    }
    if (effectiveScope === 'projects') {
      const effectiveProjectIds = projectIds ?? fact.projectIds ?? [];
      if (effectiveProjectIds.length === 0) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidProjectIds(c), 400);
      }
    }
    const effectiveAudience = audience ?? factAudienceOf(fact);
    if (effectiveAudience === 'agent' && !(fact.agentRole && fact.agentRole.trim())) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidAudience(c), 400);
    }

    // Права (Q8): владелец проекта факта или ADMIN; instance/межпроектные —
    // только ADMIN. Проекция service-key — до RBAC (ADR-052).
    if (fact.projectId) {
      const denied = checkServiceProjectProjection(c, fact.projectId);
      if (denied) return denied;
      // PROP-154: факт проектной памяти в архивном проекте не правится (409).
      const archivedFact = projectArchivedError(await resolvePortalProject(fact.projectId));
      if (archivedFact) return archivedJson(c, archivedFact);
    } else {
      const denied = checkServiceProjectProjection(c, undefined);
      if (denied) return denied;
    }
    if (!isAdmin(c)) {
      const projectScoped = currentScope === 'project' && !!fact.projectId;
      if (!projectScoped) return forbidden(c);
      if (!(await authorizeProjectOwnerAccess(c, fact.projectId as string))) {
        return forbidden(c);
      }
    }

    const next: MemoryFactRecord = { ...fact };
    if (audience !== undefined) next.audience = audience;
    if (scope !== undefined) next.scope = scope;
    if (scope !== undefined && scope !== 'projects') {
      delete next.projectIds;
    } else if (projectIds !== undefined) {
      next.projectIds = projectIds;
    }
    if (tags !== undefined) next.tags = tags;
    next.updatedAt = new Date().toISOString();
    await facts.save(next);
    const saved = (await facts.get(id)) ?? next;
    opts.onMemoryChanged?.({ scope: 'facts', action: 'update', id, provider: provider.name });
    return c.json(saved);
  });

  /** Список индексов памяти (без чанков — чанки отдельным портом). */
  app.get('/indexes', guard, async (c) => {
    const indexes = indexesPort();
    if (!indexes) return unavailable(c);

    const rawState = c.req.query('state');
    let stateFilter: MemoryIndexState | undefined;
    if (rawState !== undefined && rawState !== '' && rawState !== 'all') {
      if (!MEMORY_INDEX_STATES.includes(rawState as MemoryIndexState)) {
        return c.json(
          { error: { code: 'VALIDATION_ERROR', message: messages.invalidState(c) } },
          400,
        );
      }
      stateFilter = rawState as MemoryIndexState;
    }

    const projectId = c.req.query('projectId')?.trim() || undefined;
    // Права на проект — до чтения из порта (инвариант 16).
    if (projectId) {
      const denied = await denyProjectAccess(c, projectId, 'read');
      if (denied) return denied;
    }
    // Область видимости (`project`/`instance`; `all`/пусто — без фильтра).
    const scopeFilter = parseScopeFilter(c.req.query('scope'));
    if (scopeFilter === null) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.invalidScope(c) } },
        400,
      );
    }
    const provider = await resolveProvider(c, projectId);
    if (!provider || !provider.active) {
      return c.json({ items: [], total: 0 });
    }
    const query: MemoryIndexQuery = {
      namespace: provider.namespace,
      ...(stateFilter ? { state: stateFilter } : {}),
      ...(projectId ? { projectId } : {}),
      ...(scopeFilter ? { scope: scopeFilter } : {}),
    };
    const items = await indexes.listIndexes(query);
    const page: MemoryIndexesPage = { items, total: items.length };
    return c.json(page);
  });

  /**
   * Переключатель индекса памяти (`PATCH /indexes/:id`, ADR-107).
   *
   * Тело — `{enabled: boolean}` (обязательное, иначе 400 `VALIDATION_ERROR`).
   * Выключенный индекс остаётся в портале и сохраняет данные, но не
   * используется в recall/search (провайдер плагина фильтрует его).
   *
   * Инстансный индекс (`scope: 'instance'`) — общий корпус инстанса, отключать
   * его нельзя: 409 `MEMORY_INDEX_NOT_TOGGLEABLE`. Порядок — как у остальных
   * мутаций: сначала «есть ли индекс» (404), потом политика (409).
   */
  app.patch('/indexes/:id', guard, async (c) => {
    const id = c.req.param('id');
    // Гибрид (ADR-042): индекс удалённого мира живёт на сервере. id пришёл
    // `remote:<id>` (из среза памяти удалённой сессии) — снимаем префикс.
    if (isRemoteRef(id)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      const body = await readBody(c);
      if (!body || typeof body.enabled !== 'boolean') {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);
      }
      try {
        const res = (await remoteClient.updateMemoryIndex(toLocalId(id), body)) as Record<string, unknown>;
        return c.json({
          ...res,
          ...(res.index && typeof res.index === 'object'
            ? { index: toRemoteMemoryIndex(res.index as Record<string, unknown>) }
            : {}),
        });
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const indexes = indexesPort();
    if (!indexes) return unavailable(c);

    const provider = await resolveProvider(c);
    const index = await indexes.getIndex(id);
    if (!provider || !provider.active || !index || index.namespace !== provider.namespace) {
      return indexNotFound(c);
    }

    const body = await readBody(c);
    if (!body || typeof body.enabled !== 'boolean') {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);
    }
    if (index.scope === 'instance') {
      return apiError(
        c,
        'MEMORY_INDEX_NOT_TOGGLEABLE',
        messages.indexNotToggleable(c),
        409,
      );
    }
    // ADR-052: переключатель пишет запись **проектного** индекса — проекция на
    // проект индекса до записи в порт.
    const deniedToggle = checkServiceProjectProjection(c, index.projectId);
    if (deniedToggle) return deniedToggle;
    // PROP-154: индекс архивного проекта не переключается (409 до записи).
    if (index.projectId) {
      const archivedIndex = projectArchivedError(await resolvePortalProject(index.projectId));
      if (archivedIndex) return archivedJson(c, archivedIndex);
    }

    await indexes.saveIndex({
      ...index,
      enabled: body.enabled,
      updatedAt: new Date().toISOString(),
    });
    // Единственная мутация портала, которая пишет порт напрямую, мимо фасада
    // плагина: событие публикует сам обработчик (остальные пути публикует
    // chokepoint `engine/plugins/scoped-memory.ts` — иначе было бы два события
    // на один запрос). Публикация — после успешной записи, payload без
    // содержимого памяти.
    opts.onMemoryChanged?.({ scope: 'indexes', action: 'update', id, provider: provider.name });
    const saved = await indexes.getIndex(id);
    return c.json({ index: saved ?? { ...index, enabled: body.enabled } });
  });

  /**
   * Создание индекса памяти — через админ-тул плагина (ADR-090).
   *
   * Границы проверяет портал, логику индекса — плагин: индекс файлов строится
   * в проекте (ADR-075), поэтому проект обязателен, а у проекта с источником
   * `files` должен быть рабочий каталог.
   *
   * Область видимости (`scope`): `project` (по умолчанию) — проектный индекс
   * с правами на проект; `instance` — **инстансный** индекс (виден всем на
   * инстансе): права проекта **не применяются**, а `projectId` для источника
   * `files` — это **источник корпуса** (чей workspace сканировать), для
   * `facts` — не используется вовсе.
   */
  app.post('/indexes', guard, async (c) => {
    const body = await readBody(c);
    if (!body) return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);

    // Гибрид (ADR-042): индекс в удалённом проекте создаёт сервер (у него есть
    // проект, workspace и плагин памяти). `projectId` уходит без префикса,
    // id созданного индекса возвращается `remote:`.
    const remoteProjectRef =
      typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : '';
    if (isRemoteRef(remoteProjectRef)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const res = (await remoteClient.createMemoryIndex({
          ...body,
          projectId: toLocalId(remoteProjectRef),
        })) as Record<string, unknown>;
        return c.json(
          {
            ...res,
            ...(res.index && typeof res.index === 'object'
              ? { index: toRemoteMemoryIndex(res.index as Record<string, unknown>) }
              : {}),
          },
          202,
        );
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // Источник корпуса: `files` (по умолчанию) или `facts`.
    let sourceKind: MemoryIndexSourceKind = 'files';
    let sourceFilter: string | undefined;
    const rawSource = body.source;
    if (rawSource !== undefined && rawSource !== null) {
      if (typeof rawSource !== 'object' || Array.isArray(rawSource)) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidSource(c), 400);
      }
      const source = rawSource as Record<string, unknown>;
      const kind = source.kind;
      if (kind !== undefined && kind !== null && kind !== 'files' && kind !== 'facts') {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidSource(c), 400);
      }
      sourceKind = kind === 'facts' ? 'facts' : 'files';
      if (typeof source.filter === 'string' && source.filter.trim()) {
        sourceFilter = source.filter.trim();
      }
    }

    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const projectId =
      typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : undefined;
    const force = body.force === true ? true : undefined;

    // Область видимости: `project` (по умолчанию) или `instance`.
    const scope = parseScopeBody(body.scope);
    if (scope === null) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidScope(c), 400);
    }

    // Проект и рабочий каталог вызова — по области видимости.
    let project: MemoryPortalProject | null = null;
    // Проект, который уходит в тул: у `instance` — источник корпуса (`files`),
    // у `project` — владелец.
    let toolProjectId: string | undefined;
    if (scope === 'instance') {
      // Инстансный индекс: права проекта **не применяются** (операция
      // инстансная; в managed портал и так под ADMIN).
      if (sourceKind === 'files') {
        // `projectId` — источник корпуса (чей workspace сканировать):
        // обязателен, проект должен существовать, workspace нужен.
        if (!projectId) {
          return apiError(c, 'MEMORY_PROJECT_REQUIRED', messages.projectRequired(c), 400);
        }
        // ADR-052: корпус проекта читается из его workspace — проекция на
        // источник корпуса до чтения порта проекта.
        const deniedCorpus = checkServiceProjectProjection(c, projectId);
        if (deniedCorpus) return deniedCorpus;
        project = await resolvePortalProject(projectId);
        if (!project) {
          return apiError(c, 'PROJECT_NOT_FOUND', messages.projectNotFound(c), 404);
        }
        if (!project.workspace) {
          return apiError(c, 'MEMORY_WORKSPACE_REQUIRED', messages.workspaceRequired(c), 400);
        }
        toolProjectId = projectId;
      }
      // Источник `facts`: проект не используется — ни в параметрах тула, ни в
      // записи индекса; рабочий каталог вызова = каталог данных инстанса.
    } else {
      // Проектный индекс — прежнее поведение: проект обязателен (владелец),
      // права на изменение содержимого — до вызова тула (инвариант 16).
      if (!projectId) {
        return apiError(c, 'MEMORY_PROJECT_REQUIRED', messages.projectRequired(c), 400);
      }
      // ADR-052: проекция `allowedProjects` — до чтения порта проекта и до вызова
      // тула плагина (создание индекса пишет память проекта).
      const deniedCreate = checkServiceProjectProjection(c, projectId);
      if (deniedCreate) return deniedCreate;
      project = await resolvePortalProject(projectId);
      if (!project) {
        return apiError(c, 'PROJECT_NOT_FOUND', messages.projectNotFound(c), 404);
      }
      if (!(await authorizeProjectAccess(c, projectId, 'write'))) {
        return forbidden(c);
      }
      // PROP-154: индекс архивного проекта не создаётся (409 до вызова тула).
      const archivedIndexProject = projectArchivedError(project);
      if (archivedIndexProject) return archivedJson(c, archivedIndexProject);
      if (sourceKind === 'files' && !project.workspace) {
        return apiError(c, 'MEMORY_WORKSPACE_REQUIRED', messages.workspaceRequired(c), 400);
      }
      toolProjectId = projectId;
    }
    const provider = await resolveProvider(c, toolProjectId ?? projectId);
    if (!provider || !providerAvailable(provider)) return providerUnavailable(c);

    const workingDir = workingDirOf(project);
    const params: Record<string, unknown> = {
      action: 'create',
      ...(name ? { name } : {}),
      source: { kind: sourceKind, ...(sourceFilter ? { filter: sourceFilter } : {}) },
      ...(toolProjectId ? { projectId: toolProjectId } : {}),
      // Область видимости уходит в тул только для инстансного индекса:
      // проектный — поведение плагина по умолчанию.
      ...(scope === 'instance' ? { scope } : {}),
      ...(force ? { force } : {}),
    };
    const call = await invokeIndexTool(c, {
      tool: memoryPortalToolName(provider.name, 'index'),
      params,
      ...(toolProjectId ? { projectId: toolProjectId } : {}),
      workingDir,
    });
    if (!call.ok) return call.response;

    // Тело индекса — из порта (источник истины); если записи ещё нет — метаданные тула.
    const indexId = typeof call.result.metadata?.indexId === 'string'
      ? call.result.metadata.indexId
      : undefined;
    const indexes = indexesPort();
    const record = indexId && indexes ? await indexes.getIndex(indexId) : null;
    const index = record ?? call.result.metadata ?? {};
    return c.json({ index, message: messages.indexCreated(c) }, 202);
  });

  /**
   * Пересборка индекса памяти — через админ-тул плагина (ADR-090).
   *
   * Индекс и его проект — из порта; клиент подменять их не может.
   *
   * Область видимости индекса решает, применяются ли права проекта: у
   * **проектного** индекса — да (`write`), у **инстансного** — нет (проект
   * нужен только как источник корпуса, чтобы взять workspace).
   */
  app.post('/indexes/:id/rebuild', guard, async (c) => {
    const id = c.req.param('id');
    // Гибрид (ADR-042): пересборку индекса удалённого мира исполняет сервер.
    if (isRemoteRef(id)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      const body = await readBody(c);
      if (!body) return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);
      try {
        const res = (await remoteClient.rebuildMemoryIndex(toLocalId(id), body)) as Record<string, unknown>;
        return c.json(
          {
            ...res,
            ...(res.index && typeof res.index === 'object'
              ? { index: toRemoteMemoryIndex(res.index as Record<string, unknown>) }
              : {}),
          },
          202,
        );
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const indexes = indexesPort();
    if (!indexes) return unavailable(c);

    const provider = await resolveProvider(c);
    const index = await indexes.getIndex(id);
    // Чужой namespace выглядит как «не найдено» — как и у фактов.
    if (!provider || !provider.active || !index || index.namespace !== provider.namespace) {
      return indexNotFound(c);
    }

    const body = await readBody(c);
    if (!body) return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);
    const force = body.force === true;

    const resolved = await resolveIndexProject(c, index, { requireWorkspace: true });
    if (!resolved.ok) return resolved.response;
    const project = resolved.project;
    if (!providerAvailable(provider)) return providerUnavailable(c);

    const workingDir = workingDirOf(project);
    const call = await invokeIndexTool(c, {
      tool: memoryPortalToolName(provider.name, 'index'),
      params: { action: 'rebuild', indexId: id, force },
      ...(index.projectId ? { projectId: index.projectId } : {}),
      workingDir,
    });
    if (!call.ok) return call.response;

    const record = await indexes.getIndex(id);
    return c.json({ index: record ?? call.result.metadata ?? {} }, 202);
  });

  /**
   * Удаление индекса памяти — через админ-тул плагина (ADR-090).
   *
   * Запись индекса удаляет **тул** (владелец логики), портал лишь проверяет
   * границы и отвечает 204.
   *
   * Область видимости индекса решает, применяются ли права проекта: у
   * **проектного** индекса — да (`write`), у **инстансного** — нет.
   */
  app.delete('/indexes/:id', guard, async (c) => {
    const id = c.req.param('id');
    // Гибрид (ADR-042): удаление индекса удалённого мира — на сервере.
    if (isRemoteRef(id)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      try {
        await remoteClient.deleteMemoryIndex(toLocalId(id));
        return c.body(null, 204);
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    const indexes = indexesPort();
    if (!indexes) return unavailable(c);

    const provider = await resolveProvider(c);
    const index = await indexes.getIndex(id);
    if (!provider || !provider.active || !index || index.namespace !== provider.namespace) {
      return indexNotFound(c);
    }

    const resolved = await resolveIndexProject(c, index, { requireWorkspace: false });
    if (!resolved.ok) return resolved.response;
    const project = resolved.project;
    if (!providerAvailable(provider)) return providerUnavailable(c);

    const workingDir = workingDirOf(project);
    const call = await invokeIndexTool(c, {
      tool: memoryPortalToolName(provider.name, 'index'),
      params: { action: 'delete', indexId: id },
      ...(index.projectId ? { projectId: index.projectId } : {}),
      workingDir,
    });
    if (!call.ok) return call.response;

    return c.body(null, 204);
  });

  /**
   * Консолидация фактов памяти — через админ-тул плагина (ADR-090).
   *
   * Логика консолидации принадлежит **плагину** (PROP-047 §2.1): кластеры по
   * косинусу сходства, канон в кластере, замена дубликатов. Портал проверяет
   * границы (проект, порог, доступность провайдера) и отвечает за контракт.
   *
   * Отличие от мутаций индексов: операция **синхронная** (200, не 202) и
   * **workspace не нужен** — консолидация работает по фактам, а не по файлам.
   */
  app.post('/consolidate', guard, async (c) => {
    const body = await readBody(c);
    if (!body) return apiError(c, 'VALIDATION_ERROR', messages.invalidBody(c), 400);

    // Порог кластеризации: число 0.5..0.99 (вне диапазона — 400).
    let threshold: number | undefined;
    if (body.threshold !== undefined && body.threshold !== null) {
      const raw = body.threshold;
      if (
        typeof raw !== 'number' ||
        !Number.isFinite(raw) ||
        raw < MIN_CONSOLIDATION_THRESHOLD ||
        raw > MAX_CONSOLIDATION_THRESHOLD
      ) {
        return apiError(c, 'VALIDATION_ERROR', messages.invalidThreshold(c), 400);
      }
      threshold = raw;
    }

    const projectId =
      typeof body.projectId === 'string' && body.projectId.trim()
        ? body.projectId.trim()
        : undefined;
    const dryRun = body.dryRun === true ? true : undefined;

    // Проект (если задан) должен существовать: консолидация по фактам
    // конкретного проекта. Нет проекта — 404 (fail-closed).
    let project: MemoryPortalProject | null = null;
    if (projectId) {
      // ADR-052: проекция `allowedProjects` — до чтения порта проекта и до
      // вызова тула консолидации.
      const deniedConsolidate = checkServiceProjectProjection(c, projectId);
      if (deniedConsolidate) return deniedConsolidate;
      project = await resolvePortalProject(projectId);
      if (!project) {
        return apiError(c, 'PROJECT_NOT_FOUND', messages.projectNotFound(c), 404);
      }
      // Права на изменение содержимого проекта — до вызова тула (инвариант 16).
      // Без проекта операция инстансная: проверять нечего (guard остаётся).
      if (!(await authorizeProjectAccess(c, projectId, 'write'))) {
        return forbidden(c);
      }
      // PROP-154: консолидация фактов архивного проекта — 409.
      const archivedConsolidate = projectArchivedError(project);
      if (archivedConsolidate) return archivedJson(c, archivedConsolidate);
    }
    const provider = await resolveProvider(c, projectId);
    if (!provider || !providerAvailable(provider)) return providerUnavailable(c);

    // Workspace у проекта может не быть — это не ошибка консолидации:
    // рабочий каталог вызова = workspace, иначе каталог данных инстанса.
    const workingDir = workingDirOf(project);
    const params: Record<string, unknown> = {
      ...(projectId ? { projectId } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      ...(dryRun !== undefined ? { dryRun } : {}),
    };
    const call = await invokeMemoryTool(
      c,
      {
        tool: memoryPortalToolName(provider.name, 'consolidate'),
        params,
        ...(projectId ? { projectId } : {}),
        workingDir,
      },
      {
        code: 'MEMORY_CONSOLIDATION_FAILED',
        message: messages.consolidationFailed(c),
        withDetails: true,
      },
    );
    if (!call.ok) return call.response;

    const report = normalizeConsolidationReport(call.result.metadata);
    return c.json({ report, message: messages.consolidated(c) }, 200);
  });

  /**
   * Граф памяти — через админ-тул плагина (ADR-090).
   *
   * Граф строит **плагин** (PROP-047 §2.1, М5): он извлекает сущности и их
   * со-встречаемости из текста фактов (`[[сущность]]` /
   * `[[сущность|связь]]`) и отдаёт узлы/рёбра в метаданных тула. Портал
   * проверяет границы (глубина, потолок, проект, доступность провайдера) и
   * отвечает за HTTP-контракт.
   *
   * Отличие от консолидации: чтение — без побочных эффектов, поэтому портал
   * не требует портов памяти (граф живёт в плагине) и отвечает 200 сразу.
   */
  app.get('/graph', guard, async (c) => {
    // Глубина обхода: целое 1..3 (по умолчанию 1).
    const parsedDepth = parseIntegerParam(c.req.query('depth'));
    if (
      parsedDepth !== null &&
      (!Number.isFinite(parsedDepth) || parsedDepth < 1 || parsedDepth > MAX_GRAPH_DEPTH)
    ) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidGraphDepth(c), 400);
    }
    const depth = parsedDepth ?? DEFAULT_GRAPH_DEPTH;

    // Потолок узлов графа: целое 1..200 (по умолчанию 100).
    const parsedLimit = parseIntegerParam(c.req.query('limit'));
    if (
      parsedLimit !== null &&
      (!Number.isFinite(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_GRAPH_LIMIT)
    ) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidGraphLimit(c), 400);
    }
    const limit = parsedLimit ?? DEFAULT_GRAPH_LIMIT;

    // Сущность не задана (или пустая) — «весь граф»: параметр тулу не уходит.
    const entity = c.req.query('entity')?.trim() || undefined;
    if (entity && entity.length > MAX_GRAPH_ENTITY_LENGTH) {
      return apiError(c, 'VALIDATION_ERROR', messages.invalidGraphEntity(c), 400);
    }

    // Скоуп графа: проект (если задан) должен существовать — иначе 404
    // (fail-closed, как у консолидации).
    const projectId = c.req.query('projectId')?.trim() || undefined;
    let project: MemoryPortalProject | null = null;
    if (projectId) {
      // ADR-052: проекция `allowedProjects` — до чтения порта проекта и до
      // вызова тула графа.
      const deniedGraph = checkServiceProjectProjection(c, projectId);
      if (deniedGraph) return deniedGraph;
      project = await resolvePortalProject(projectId);
      if (!project) {
        return apiError(c, 'PROJECT_NOT_FOUND', messages.projectNotFound(c), 404);
      }
      // Права на проект — до вызова тула (инвариант 16). Без `projectId` скоуп
      // — инстанс: проверять нечего (guard остаётся).
      if (!(await authorizeProjectAccess(c, projectId, 'read'))) {
        return forbidden(c);
      }
    }
    const provider = await resolveProvider(c, projectId);
    if (!provider || !provider.active) {
      // ADR-160: нет провайдера/не активен — пустое состояние, не 409/404.
      return c.json({ nodes: [], edges: [], stats: { entities: 0, facts: 0, edges: 0 } }, 200);
    }
    if (!providerAvailable(provider)) return providerUnavailable(c);

    // Workspace у проекта может не быть — это не ошибка чтения графа:
    // рабочий каталог вызова = workspace, иначе каталог данных инстанса.
    const workingDir = workingDirOf(project);
    const params: Record<string, unknown> = {
      depth,
      limit,
      ...(entity ? { entity } : {}),
    };
    const call = await invokeMemoryTool(
      c,
      {
        tool: memoryPortalToolName(provider.name, 'graph'),
        params,
        // Скоуп проекта — в контексте вызова (не в параметрах тула).
        ...(projectId ? { projectId } : {}),
        workingDir,
      },
      {
        code: 'MEMORY_GRAPH_FAILED',
        message: messages.graphFailed(c),
        withDetails: true,
      },
    );
    if (!call.ok) return call.response;

    return c.json(normalizeMemoryGraph(call.result.metadata), 200);
  });

  return app;
}
