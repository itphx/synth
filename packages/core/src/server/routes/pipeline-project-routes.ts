import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { Hono } from 'hono';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import {
  nowISO,
  pipelineSpecSchema,
  pipelineRunStatusSchema,
  pipelineRunTriggerSchema,
  eventAttachmentRefSchema,
} from '@itphx/synth-shared';
import type {
  EventAttachmentRef,
  PipelineArtifact,
  PipelineChangeAction,
  PipelineRunStatus,
  PipelineRunTrigger,
  Project,
} from '@itphx/synth-shared';
import type {
  PipelineRecord,
  PipelineRunEventRecord,
  PipelineRunRecord,
  PipelineRunRepository,
  ProjectPipelineRepository,
} from '../../storage/ports/index.js';
import type { PipelineRepository } from '../../storage/ports/pipeline-repository.js';
import type { PipelineArtifactStore } from '../../engine/pipelines/artifacts.js';
import type { AttachmentService } from '../../engine/attachments/service.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import {
  PipelineAttachmentError,
  validatePipelineAttachments,
} from '../../engine/pipelines/attachments.js';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';
import { PipelineEngineError } from '../../engine/pipelines/index.js';
import type { PipelineEngine } from '../../engine/pipelines/index.js';
import {
  PipelineAuthoringError,
  createPipelineDraft,
  deletePipeline as deletePipelineRecord,
  instantiatePipelineFromTemplate,
  listPipelineTemplates,
  publishPipeline,
  updatePipelineDraft,
} from '../../engine/pipelines/authoring.js';
import { PipelineRunControl } from '../../engine/pipelines/run-control.js';
import {
  publishPipelineUpdated,
  type PipelineEventDeps,
} from '../../engine/pipelines/events.js';
import {
  checkServiceProjectProjection,
  requireScopeOrAdminRole,
} from '../service-scope.js';
import type { ScopeGuardFactory } from '../service-scope.js';
// PROP-154: единый шов проверки архива (409 `PROJECT_ARCHIVED`).
import { archivedJson, projectArchivedError } from '../archive-guard.js';
import { paginate, parseBoundedInt } from '../pagination.js';
import {
  isRemoteRef,
  remoteErrorToHttp,
  toLocalId,
  toRemotePipeline,
  toRemotePipelineDetail,
  toRemotePipelinePage,
  toRemotePipelineRun,
  toRemotePipelineRunDetail,
  toRemotePipelineRunPage,
} from '../../remote/aggregate.js';
import type { RemoteBackendClient } from '../../remote/client.js';

/**
 * ADR-101 (Э6): HTTP-контур пайплайнов — проектные пайплайны, прогоны,
 * HITL-действия и шаблоны инстанса.
 *
 * Единая фабрика для core (standalone) и backend (managed): RBAC, scope-гейты
 * и локализация задаются через `opts` (как в `createSchedulerRoutes`).
 *
 * ## Модель
 *
 * - **пайплайн проекта** (`scope:'project'`) — спецификация с версиями:
 *   черновик (`draft`) + неизменяемые опубликованные версии (`publishedVersion`).
 *   Читается и меняется **по правилам проекта** (ADR-089 §5.5/§5.8): читать —
 *   владелец/участник/`LEAD`/`ADMIN`, изменять — `OWNER`/`EDITOR`/`LEAD`/`ADMIN`
 *   (инвариант 21: `VIEWER` читает, но не мутирует);
 * - **прогон** — самодостаточная запись (снимок спецификации) + журнал
 *   (append-only). Прогон переживает удаление пайплайна;
 * - **шаблон инстанса** (`scope:'instance'` или legacy-определение ADR-100) —
 *   источник для инстанцирования: копия спецификации в **черновик** пайплайна
 *   проекта с провенансом `installedBy`.
 *
 * ## Пути
 *
 * Пути новой модели **не пересекаются** с legacy-контуром ADR-100
 * (`/api/v2/pipelines*`, `createPipelinesRoutes`): здесь `/api/v2/projects/:id/pipelines*`,
 * `/api/v2/pipeline-runs*` и `/api/v2/pipeline-templates*`. Старые эндпоинты
 * продолжают работать (ADR-100, устаревают — см. `docs/API_V2.md` §5.34).
 *
 * ## Граница доступа (инвариант 16)
 *
 * Проверка доступа — **на границе** (guard), а не в обработчике: guard резолвит
 * проект/прогон ОДИН раз, кладёт разрезолвленную сущность в контекст, и
 * обработчик работает только с ней. Внутри обработчиков проверок доступа нет.
 */

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface PipelineProjectRoutesAuth {
  requireAuth: Middleware;
}

/** Локализуемые сообщения: backend передаёт `t()`, core — русские литералы. */
export interface PipelineProjectRouteMessages {
  /** Пайплайн проекта не найден (404). */
  pipelineNotFound: (c: Context) => string;
  /** Прогон не найден (404). */
  runNotFound: (c: Context) => string;
  /** Артефакт прогона не найден (404). */
  artifactNotFound: (c: Context) => string;
  /** Проект не найден (404). */
  projectNotFound: (c: Context) => string;
  /** Шаблон инстанса не найден (404). */
  templateNotFound: (c: Context) => string;
  /** Нет доступа к проекту/прогону (403). */
  forbidden: (c: Context) => string;
  /** Некорректное тело запроса (400). */
  invalidBody: (c: Context) => string;
  /** Спецификация невалидна (400) — в ответе список проблем. */
  invalidSpec: (c: Context) => string;
  /** Нет опубликованной версии (409). */
  notPublished: (c: Context) => string;
  /** Прогон не в состоянии `awaiting_human` (409). */
  invalidState: (c: Context) => string;
  /** Публиковать нечего (409). */
  nothingToPublish: (c: Context) => string;
  /** Прогон уже завершён — отменять нечего (409). */
  runFinished: (c: Context) => string;
  /** По пайплайну уже идёт прогон — второй не запускается (409). */
  alreadyRunning: (c: Context) => string;
  /** Шаблон нельзя инстанцировать в пайплайн движка (409). */
  templateNotInstantiable: (c: Context) => string;
  /** Не указан проект (400). */
  projectIdRequired: (c: Context) => string;
}

const DEFAULT_MESSAGES: PipelineProjectRouteMessages = {
  pipelineNotFound: () => 'Пайплайн не найден',
  runNotFound: () => 'Прогон не найден',
  artifactNotFound: () => 'Артефакт прогона не найден',
  projectNotFound: () => 'Проект не найден',
  templateNotFound: () => 'Шаблон пайплайна не найден',
  forbidden: () => 'Доступ запрещён',
  invalidBody: () => 'Некорректное тело запроса',
  invalidSpec: () => 'Спецификация пайплайна некорректна',
  notPublished: () => 'У пайплайна нет опубликованной версии',
  invalidState: () => 'Прогон не ожидает решения человека',
  nothingToPublish: () => 'Нет черновика для публикации',
  runFinished: () => 'Прогон уже завершён',
  alreadyRunning: () => 'По этому пайплайну уже идёт прогон',
  templateNotInstantiable: () => 'Шаблон нельзя инстанцировать в пайплайн',
  projectIdRequired: () => 'Не указан проект',
};

/** Зависимости фабрики: порты слоя хранения (ADR-096) и движок (ADR-101). */
export interface PipelineProjectRoutesDeps {
  /** Порт спецификаций пайплайнов (черновик + опубликованные версии). */
  pipelines: ProjectPipelineRepository;
  /** Порт прогонов и журнала выполнения. */
  runs: PipelineRunRepository;
  /** Движок пайплайнов (второй движок, ADR-101). */
  engine: PipelineEngine;
  /** Порт проектов — по нему резолвятся права на проект. */
  projects: ProjectRepository;
  /**
   * Legacy-реестр пайплайнов инстанса (ADR-100) — **источник шаблонов**:
   * его наполняет установщик пакета расширения (`provides.pipelines[]`).
   * Не задан — шаблонами считаются только записи `scope:'instance'`.
   */
  templates?: PipelineRepository;
  /**
   * Реестр активных прогонов (ADR-101, `run-control.ts`).
   *
   * Не задан — создаётся локальный экземпляр (тогда soft-lock не делится с
   * встроенными тулами агента; в инстансе всегда передаётся общий).
   */
  runControl?: PipelineRunControl;
  /**
   * Хранилище артефактов прогонов (ADR-101 §9, ADR-116) — раздача байтов
   * (`GET /pipeline-runs/:runId/artifacts/:name`). Не задано — артефактов нет
   * (404), остальной контур пайплайнов работает как прежде.
   */
  artifacts?: PipelineArtifactStore;
  /**
   * ADR-115 × ADR-101: сервис вложений — проверка ссылок `attachments[]` в
   * теле запуска прогона (объект существует, метаданные совпадают со sidecar)
   * и источник лимитов (`attachments.maxFilesPerMessage`/`maxBytesPerFile`/
   * `maxBytesPerSession`).
   *
   * Не задан — прогоны с вложениями отклоняются (400 `VALIDATION_ERROR`):
   * без сверки со sidecar в прогон можно подставить чужой/изменённый объект.
   */
  attachments?: AttachmentService;
  /**
   * ADR-115 × ADR-116: порт учёта blob-ссылок — вложения прогона
   * регистрируются владельцем `pipeline-run` (иначе GC удалил бы объект,
   * хотя прогон на него ссылается). Не задан — прогоны с вложениями
   * отклоняются (fail-closed).
   */
  blobRefs?: BlobRefRepository;
  /**
   * Гибрид (ADR-042): клиент удалённого backend. Пайплайны, прогоны и шаблоны
   * удалённого проекта проксируются на сервер; не задан (managed) —
   * remote-ветки выключены, `remote:`-id отвечают 502 `REMOTE_UNAVAILABLE`.
   *
   * Инстансные шаблоны (`GET /pipeline-templates`) проксируются только при
   * явном `?project_id=remote:…` — сам префиксный проксинг инстансных ресурсов
   * (`REMOTE_PROXY_PREFIXES`) для них не применяется.
   */
  getRemoteClient?: () => RemoteBackendClient | null;
  /**
   * ADR-101 (авторство) × ADR-118 (инвариант 27): публикация события
   * `pipeline.updated` — сущность пайплайна проекта изменилась
   * (создан/сохранён черновик, опубликована версия, удалён, инстанцирован).
   *
   * Событие идёт в канал проекта (ADR-162) (пайплайн — ресурс проекта,
   * ADR-014), тем же путём, что `worktree.updated`/`project.updated`. Без шины
   * или источника сессий (тесты, сторонние потребители) контур работает как
   * прежде — событие просто не публикуется.
   */
  events?: PipelineEventDeps;
}

export interface PipelineProjectRoutesOptions {
  /** Guard на мутации (core — `requireAuth`, managed — `requireAuth`). */
  writeGuard?: Middleware;
  /**
   * Guard на инстанс-уровень (шаблоны, инстанцирование): core — `requireAuth`,
   * managed — `requirePermission('ADMIN')`.
   */
  adminGuard?: Middleware;
  /**
   * ADR-089: право **чтения** проекта (owner/участник/`LEAD`/`ADMIN`).
   * Не задано — разрешено (standalone: один пользователь).
   */
  canReadProject?: (c: Context, project: Project, userId: string) => boolean | Promise<boolean>;
  /**
   * ADR-089/инвариант 21: право **изменения содержимого** проекта
   * (`OWNER`/`EDITOR`/`LEAD`/`ADMIN`). Не задано — разрешено.
   */
  canEditProject?: (c: Context, project: Project, userId: string) => boolean | Promise<boolean>;
  /** userId текущего запроса (core — `local`, backend — id из AuthKit). */
  getCurrentUserId?: (c: Context) => string | Promise<string>;
  /**
   * ADR-052: scope-гейт service-key. По умолчанию — `requireScopeOrAdminRole`:
   * установщик пакета (`automation:install`) или роль ADMIN ключа.
   */
  scopeGuard?: ScopeGuardFactory;
  /** Переопределение сообщений (backend — i18n). */
  messages?: Partial<PipelineProjectRouteMessages>;
}

/** Ключ контекста: проект, разрезолвленный граничным guard'ом. */
const PIPELINE_PROJECT_KEY = 'pipelineProject';
/** Ключ контекста: прогон, разрезолвленный граничным guard'ом. */
const PIPELINE_RUN_KEY = 'pipelineRun';

/**
 * Проект, разрезолвленный граничным guard'ом (ADR-089, инвариант 16).
 *
 * `remote: true` — проект удалённого мира (гибрид): локальный стор не
 * загружался, права проверяет сервер, обработчик проксирует запрос.
 */
interface GuardedProject {
  projectId: string;
  /** Локальный проект; у `remote: true` отсутствует. */
  project?: Project;
  remote?: boolean;
}

/**
 * Прогон, разрезолвленный граничным guard'ом.
 *
 * `remote: true` — прогон удалённого мира: в контексте только `runId`.
 */
interface GuardedRun {
  runId: string;
  run?: PipelineRunRecord;
  remote?: boolean;
}

/**
 * Конвертация legacy-определения ADR-100 в спецификацию движка ADR-101.
 *
 * Реализация живёт в движке (`engine/pipelines/authoring.ts`) — её
 * используют и HTTP-роут, и встроенные тулы агента; здесь оставлен
 * ре-экспорт ради публичного API пакета (`@itphx/synth-core`).
 */
export { legacyDefinitionToPipelineSpec } from '../../engine/pipelines/authoring.js';

// ────────────────────────────── Схемы тел ──────────────────────────────
/**
 * Серверные поля спецификации: их проставляет сервер (ADR-101, Э6).
 *
 * Пустая строка в них означает «не задано»: клиент (например, диалог
 * создания) может прислать `id: ''` — сервер всё равно подставит своё
 * значение, поэтому такое тело не должно падать в 400.
 */
const SERVER_MANAGED_SPEC_FIELDS = ['id', 'projectId'] as const;

/**
 * Спецификация тела без пустых серверных полей: `id`/`projectId` с пустой
 * строкой — «не задано» (остальные поля валидируются строго).
 */
function withoutEmptyServerFields(spec: unknown): unknown {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return spec;
  const source = spec as Record<string, unknown>;
  const cleaned: Record<string, unknown> = { ...source };
  for (const field of SERVER_MANAGED_SPEC_FIELDS) {
    if (cleaned[field] === '') delete cleaned[field];
  }
  return cleaned;
}

/**
 * Схема спецификации в теле: серверные поля (`id`/`version`/`status`/
 * `projectId`) необязательны — их проставляет сервер.
 */
const pipelineSpecBodySchema = pipelineSpecSchema.partial({
  id: true,
  version: true,
  status: true,
  projectId: true,
});

/**
 * Тело создания/правки пайплайна: спецификация целиком.
 *
 * Сервер управляет полями `id`/`version`/`status`/`projectId` — они
 * необязательны в теле и перезаписываются на стороне сервера (иначе клиент
 * мог бы сослаться на чужой проект или выдать «свою» версию).
 */
const pipelineBodySchema = z.object({
  /** Имя пайплайна (по умолчанию — `spec.name`). */
  name: z.string().min(1).optional(),
  /** Описание пайплайна. */
  description: z.string().optional(),
  /** Спецификация пайплайна (ADR-101, `PipelineSpec`). */
  spec: z.preprocess(withoutEmptyServerFields, pipelineSpecBodySchema),
});

/** Тело запуска прогона. */
const runBodySchema = z.object({
  /** Триггер прогона (по умолчанию — `manual`). */
  trigger: pipelineRunTriggerSchema.optional(),
  /** Версия спецификации (по умолчанию — последняя опубликованная). */
  version: z.number().int().min(1).optional(),
  /**
   * ADR-115 × ADR-101: вложения прогона — ссылки на объекты staging-загрузки
   * (`POST /api/v2/attachments`, форма — как у вложения события, ADR-089).
   *
   * Проверяются **до** старта прогона: контур `attachments/`, наличие объекта,
   * совпадение `sha256`/`mime`/`size` со sidecar, лимиты прогона. Жёсткий
   * потолок схемы (50) — только структурный; фактический предел —
   * `attachments.maxFilesPerMessage` (проверяет сервис вложений).
   */
  attachments: z.array(eventAttachmentRefSchema).max(50).optional(),
});

/** Тело HITL-действия (возобновление прогона). */
const resumeBodySchema = z.object({
  /** Одобрение (`true`) или отклонение (`false`). */
  approved: z.boolean(),
  /** Данные, передаваемые шагу дальше. */
  output: z.record(z.string(), z.unknown()).optional(),
  /** Комментарий человека (пишется в журнал прогона). */
  comment: z.string().optional(),
});

/** Тело инстанцирования шаблона в проект. */
const instantiateBodySchema = z.object({
  /** Проект-владелец нового пайплайна. */
  projectId: z.string().min(1),
  /** Имя нового пайплайна (по умолчанию — имя шаблона). */
  name: z.string().min(1).optional(),
  /**
   * Идемпотентное инстанцирование: если в проекте уже есть пайплайн,
   * инстанцированный из этого шаблона (`installedBy.templateId`), новый не
   * создаётся — возвращается существующий (`200`, `created: false`).
   * Без флага поведение прежнее — всегда создаётся новый пайплайн.
   */
  ensure: z.boolean().optional(),
});

// ────────────────────────────── Утилиты ──────────────────────────────

/**
 * Пагинация списка пайплайнов проекта (решение владельца): страница по
 * умолчанию 100, максимум 500 — как у списка проектов и сессий.
 */
const DEFAULT_PIPELINES_LIMIT = 100;
const MAX_PIPELINES_LIMIT = 500;

/**
 * Пагинация журнала прогона: страница по умолчанию 200, максимум 500.
 */
const DEFAULT_RUN_EVENTS_LIMIT = 200;
const MAX_RUN_EVENTS_LIMIT = 500;

/**
 * Курсор журнала прогона.
 *
 * Каноническая форма — **порядковый номер события** в журнале прогона (целое,
 * нумерация с нуля, по порядку добавления): это единственный стабильный
 * порядок записи журнала (журнал **append-only**, а метки `ts` не уникальны —
 * несколько событий прогона делят одну миллисекунду, `nowISO()`).
 *
 * Для совместимости принимается и **метка времени** (`ts`, ISO-8601): тогда
 * отбираются события строго старше по времени, а граница страницы
 * выравнивается по группе событий с общей меткой (события не теряются, но
 * страница может быть длиннее `events_limit`).
 */
type RunEventCursor =
  | { kind: 'ordinal'; ordinal: number }
  | { kind: 'timestamp'; ts: string };

/**
 * Страница журнала прогона (ADR-101).
 *
 * Поля `seq`/`ord` у `PipelineRunEventRecord` нет, поэтому номер события
 * вычисляется **при чтении**: порт отдаёт журнал хронологически (`ts`, при
 * равных `ts` — порядок добавления; в PostgreSQL это колонка `seq bigserial`,
 * в файловом и в-памяти реализациях — порядок добавления в журнал), и номер
 * события — его позиция в этой выборке. Новые события дописываются в конец,
 * поэтому номера уже выданных событий не меняются.
 *
 * Курсор **исключающий**: `events_before` — вернутся события строго с меньшим
 * номером. Без курсора — последняя (самая новая) страница журнала.
 */
function selectRunEventPage(
  events: PipelineRunEventRecord[],
  limit: number,
  cursor: RunEventCursor | undefined,
): { page: PipelineRunEventRecord[]; hasMore: boolean; nextBefore: number | null } {
  // Правая граница страницы (exclusive) — индекс в журнале.
  let end = events.length;
  if (cursor?.kind === 'ordinal') {
    end = Math.min(events.length, Math.max(0, cursor.ordinal));
  } else if (cursor?.kind === 'timestamp') {
    const cursorMs = Date.parse(cursor.ts);
    const found = events.findIndex((e) => {
      const ts = Date.parse(e.ts);
      return Number.isNaN(ts) ? false : ts >= cursorMs;
    });
    end = found === -1 ? events.length : found;
  }
  let start = Math.max(0, end - limit);
  if (cursor?.kind === 'timestamp') {
    // Выравниваем начало страницы по группе одинаковых `ts` (события не теряются).
    const headTs = events[start]?.ts;
    while (start > 0 && events[start - 1]?.ts === headTs) start -= 1;
  }
  const page = events.slice(start, end);
  // Есть ли события старше первого события страницы.
  const hasMore = start > 0;
  // Курсор следующей (более старой) страницы — номер самого старого события.
  return { page, hasMore, nextBefore: hasMore ? start : null };
}

/**
 * Разбор курсора журнала (`events_before`).
 *
 * Число — порядковый номер события (каноническая форма); иначе — метка
 * времени (`ts`, ISO-8601). `null` — значение невалидно (400 у вызывающего).
 */
function parseRunEventCursor(raw: string | undefined): RunEventCursor | null | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = raw.trim();
  // Числовое значение — порядковый номер события (дробное/отрицательное — отказ).
  if (/^[+-]?\d+(\.\d+)?$/.test(value)) {
    const ordinal = Number(value);
    if (!Number.isInteger(ordinal) || ordinal < 0) return null;
    return { kind: 'ordinal', ordinal };
  }
  // Иначе — метка времени.
  if (!Number.isFinite(Date.parse(value))) return null;
  return { kind: 'timestamp', ts: value };
}

/**
 * Метаданные артефакта из журнала прогона: `run.finished` → `artifacts[]`
 * (ADR-116). `null` — записи нет (MIME неизвестен).
 */
async function findArtifactMeta(
  runs: PipelineRunRepository,
  runId: string,
  path: string,
): Promise<PipelineArtifact | null> {
  let events: PipelineRunEventRecord[] = [];
  try {
    events = await runs.listEvents(runId, { limit: 1000 });
  } catch {
    return null;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type !== 'run.finished') continue;
    const artifacts = event.payload?.artifacts;
    if (!Array.isArray(artifacts)) continue;
    const hit = artifacts.find(
      (item): item is PipelineArtifact =>
        !!item && typeof item === 'object' && (item as PipelineArtifact).path === path,
    );
    if (hit) return hit;
  }
  return null;
}

/** ETag артефакта — хеш пути: путь уникален в пределах прогона и неизменяем. */
function artifactEtag(path: string): string {
  return `"${createHash('sha256').update(path).digest('hex')}"`;
}

/** Совпадает ли `If-None-Match` с ETag (в т.ч. `*` и список через запятую). */
function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === '*' || value === etag);
}

/** `Content-Disposition: attachment` с UTF-8-именем (RFC 6266/5987). */
function artifactDisposition(name: string): string {
  const safe = (name || 'artifact').replace(/["\\\r\n]/g, '_');
  const encoded = encodeURIComponent(name || 'artifact');
  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

/**
 * ADR-115 × ADR-101: учесть ссылки на вложения прогона (`blob_refs`).
 *
 * Без ссылки GC (`attachments.gcDays`) удалил бы объект, хотя прогон на него
 * ссылается. Best-effort: ошибка учёта не отменяет старт (ссылка —
 * производная), пишется в лог. Возвращает число учтённых ссылок.
 */
async function addRunAttachmentRefs(
  blobRefs: BlobRefRepository | undefined,
  runId: string,
  attachments: readonly EventAttachmentRef[],
  log: (message: string) => void,
): Promise<number> {
  if (!blobRefs || attachments.length === 0 || !runId) return 0;
  let added = 0;
  for (const attachment of attachments) {
    try {
      await blobRefs.add({
        blobPath: attachment.blobPath,
        ownerKind: 'pipeline-run',
        ownerId: runId,
      });
      added += 1;
    } catch (err) {
      log(
        `[pipelines] не удалось учесть ссылку на вложение ${attachment.blobPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return added;
}

// ────────────────────────────── Фабрика ──────────────────────────────

export function createPipelineProjectRoutes(
  auth: PipelineProjectRoutesAuth,
  deps: PipelineProjectRoutesDeps,
  opts: PipelineProjectRoutesOptions = {},
): Hono {
  const app = new Hono();
  const messages: PipelineProjectRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  const writeGuard: Middleware = opts.writeGuard ?? auth.requireAuth;
  const adminGuard: Middleware = opts.adminGuard ?? auth.requireAuth;
  // ADR-052: зонтичный `automation:install` — установщик пакета расширений
  // (пайплайны — его зона); роль ADMIN ключа — тоже (паритет с legacy-роутом).
  const scoped = opts.scopeGuard ?? requireScopeOrAdminRole;

  /** userId запроса (core — `local`, backend — id пользователя). */
  const currentUserId = async (c: Context): Promise<string> =>
    opts.getCurrentUserId ? await opts.getCurrentUserId(c) : 'local';

  /** Гибрид (ADR-042): клиент удалённого backend (managed не передаёт). */
  const resolveRemoteClient = (): RemoteBackendClient | null => deps.getRemoteClient?.() ?? null;

  /** RemoteError → HTTP-ответ (тот же формат, что у project-роутов). */
  const mapRemoteError = (c: Context, err: unknown): Response | undefined => {
    const http = remoteErrorToHttp(err);
    if (!http) return undefined;
    return c.json(
      { error: { code: http.code, message: err instanceof Error ? err.message : String(err) } },
      http.status as 400 | 401 | 404 | 409 | 500 | 502,
    );
  };

  /** 502: гибридный режим не настроен, а id — `remote:`. */
  const remoteUnavailable = (c: Context) =>
    c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);

  /**
   * Реестр активных прогонов **этого процесса** (ADR-101, `run-control.ts`).
   *
   * Общий экземпляр на процесс: его же получают встроенные тулы агента
   * (`engine/tools/pipeline-run.ts`) — поэтому soft-lock «не запустить второй
   * прогон того же пайплайна» работает одинаково для HTTP и для агента.
   * Не передан — создаётся локальный (поведение прежнее).
   */
  const runControl = deps.runControl ?? new PipelineRunControl();

  const canRead = async (c: Context, project: Project, userId: string): Promise<boolean> =>
    opts.canReadProject ? await opts.canReadProject(c, project, userId) : true;

  const canEdit = async (c: Context, project: Project, userId: string): Promise<boolean> =>
    opts.canEditProject ? await opts.canEditProject(c, project, userId) : true;

  /** Единый ответ об отказе в доступе (fail-closed). */
  const forbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);

  /** 400 со списком проблем (структурная ошибка Zod или семантика графа). */
  const invalid = (c: Context, problems: string[], message?: string) =>
    c.json(
      {
        error: {
          code: 'VALIDATION_ERROR',
          message: message ?? messages.invalidSpec(c),
          problems,
        },
      },
      400,
    );

  const notFoundPipeline = (c: Context) =>
    c.json({ error: { code: 'NOT_FOUND', message: messages.pipelineNotFound(c) } }, 404);

  const notFoundRun = (c: Context) =>
    c.json({ error: { code: 'NOT_FOUND', message: messages.runNotFound(c) } }, 404);

  /**
   * ГРАНИЧНАЯ проверка доступа к проекту (инвариант 16): guard резолвит проект
   * ОДИН раз и кладёт его в контекст; обработчики берут id ТОЛЬКО отсюда.
   *
   * `read` — чтение пайплайнов/прогонов (право чтения проекта);
   * `write` — создание/правка/публикация/удаление/запуск/HITL (право изменения
   * содержимого проекта, ADR-089 §5.8, инвариант 21: `VIEWER` не мутирует).
   */
  const projectGuard = (kind: 'read' | 'write'): Middleware =>
    createMiddleware(async (c, next) => {
      const projectId = c.req.param('id');
      // Гибрид (ADR-042): проект удалённого мира локальным стором не
      // загружается — доступ (и вид доступа) проверяет сервер своим токеном.
      if (projectId && isRemoteRef(projectId)) {
        if (!resolveRemoteClient()) return remoteUnavailable(c);
        c.set(PIPELINE_PROJECT_KEY as never, { projectId, remote: true } as never);
        await next();
        return;
      }
      const project = projectId ? await deps.projects.load(projectId) : null;
      if (!project) {
        return c.json({ error: { code: 'NOT_FOUND', message: messages.projectNotFound(c) } }, 404);
      }
      const userId = await currentUserId(c);
      const allowed =
        kind === 'read'
          ? await canRead(c, project, userId)
          : await canEdit(c, project, userId);
      if (!allowed) return forbidden(c);
      // PROP-154: архив проекта — read-only: save/publish/delete/run/HITL и
      // прочие мутации → 409 до обработчика и до записи.
      if (kind === 'write') {
        const archived = projectArchivedError(project);
        if (archived) return archivedJson(c, archived);
      }
      c.set(PIPELINE_PROJECT_KEY as never, { projectId: project.id, project } as never);
      await next();
    });


  /**
   * ГРАНИЧНАЯ проверка доступа к прогону: прогон принадлежит проекту, поэтому
   * права — по правилам проекта (ADR-089). Прогон без проекта — инстансный
   * ресурс: доступ закрыт (fail-closed).
   */
  const runGuard = (kind: 'read' | 'write'): Middleware =>
    createMiddleware(async (c, next) => {
      const runId = c.req.param('runId');
      // Гибрид (ADR-042): прогон удалённого мира — в локальном порте его нет.
      if (runId && isRemoteRef(runId)) {
        if (!resolveRemoteClient()) return remoteUnavailable(c);
        c.set(PIPELINE_RUN_KEY as never, { runId, remote: true } as never);
        await next();
        return;
      }
      const run = runId ? await deps.runs.getRun(runId) : null;
      if (!run) return notFoundRun(c);
      if (!run.projectId) return forbidden(c);
      const project = await deps.projects.load(run.projectId);
      if (!project) {
        return c.json({ error: { code: 'NOT_FOUND', message: messages.projectNotFound(c) } }, 404);
      }
      const userId = await currentUserId(c);
      const allowed =
        kind === 'read'
          ? await canRead(c, project, userId)
          : await canEdit(c, project, userId);
      if (!allowed) return forbidden(c);
      // PROP-154: HITL-решения/отмена прогона в архивном проекте → 409.
      if (kind === 'write') {
        const archived = projectArchivedError(project);
        if (archived) return archivedJson(c, archived);
      }
      c.set(PIPELINE_RUN_KEY as never, { runId: run.id, run } as never);
      await next();
    });

  /** Проект из контекста guard'а (единственный источник id — инвариант 16). */
  const guardedProject = (c: Context): GuardedProject =>
    c.get(PIPELINE_PROJECT_KEY as never) as GuardedProject;

  /** Прогон из контекста guard'а (id есть всегда, запись — у локального). */
  const guardedRun = (c: Context): GuardedRun =>
    c.get(PIPELINE_RUN_KEY as never) as GuardedRun;

  /** Ответ движка → HTTP (коды ошибок ADR-101, `PIPELINE_ERROR_CODES`). */
  const engineError = (c: Context, err: unknown): Response | undefined => {
    if (!(err instanceof PipelineEngineError)) return undefined;
    switch (err.code) {
      case 'pipeline.not_found':
        return notFoundPipeline(c);
      case 'pipeline.run_not_found':
        return notFoundRun(c);
      case 'pipeline.not_published':
        return c.json({ error: { code: err.code, message: messages.notPublished(c) } }, 409);
      case 'pipeline.invalid_state':
        return c.json({ error: { code: err.code, message: messages.invalidState(c) } }, 409);
      case 'pipeline.invalid_spec':
        return invalid(c, [err.message], messages.invalidSpec(c));
      case 'pipeline.already_running':
        return c.json(
          { error: { code: err.code, message: messages.alreadyRunning(c) } },
          409,
        );
      default:
        return undefined;
    }
  };

  /** Пайплайн проекта по id (404, если чужой или удалён). */
  const loadProjectPipeline = async (
    c: Context,
    projectId: string,
    pipelineId: string,
  ): Promise<PipelineRecord | null> => {
    const record = await deps.pipelines.getPipeline(pipelineId);
    if (!record || record.scope !== 'project' || record.projectId !== projectId) return null;
    return record;
  };

  /**
   * Уведомить клиентов, что **сущность** пайплайна проекта изменилась
   * (`pipelineupdated`, инвариант 27).
   *
   * Вызывается только после успешной записи: 400 (валидация), 403, 404 и 409
   * событие не порождают — один запрос даёт максимум одно событие. Пайплайн —
   * ресурс проекта (ADR-014), поэтому событие идёт в канал проекта (ADR-162)
   * тем же путём, что `worktreeupdated`/`projectupdated`; инстансный канал
   * здесь не подходит (он не про проект и в managed не доходит до `USER`).
   *
   * Гибрид (ADR-042): у `remote:`-проекта мутацию выполняет сервер — он и
   * публикует событие в свои каналы, локальный контур его не дублирует.
   */
  const notifyPipelineChanged = async (
    projectId: string,
    pipelineId: string,
    action: PipelineChangeAction,
  ): Promise<void> => {
    await publishPipelineUpdated(deps.events ?? {}, { projectId, pipelineId, action });
  };

  /**
   * Краткое представление пайплайна (список **и** деталь).
   *
   * Черновик (`draft`) в сводку **не входит** — он тяжёлый (спецификация
   * целиком) и нужен только в детали `GET /projects/:id/pipelines/:pid`
   * (и в ответе публикации). Признаки наличия черновика (`hasDraft`,
   * `draftVersion`) остаются.
   */
  const pipelineSummary = (record: PipelineRecord) => ({
    id: record.id,
    name: record.name,
    description: record.description,
    icon: record.icon,
    scope: record.scope,
    projectId: record.projectId,
    draftVersion: record.draftVersion,
    publishedVersion: record.publishedVersion,
    hasDraft: record.draft !== undefined,
    installedBy: record.installedBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  // ─────────────── Шаблоны инстанса (ADR-100 → шаблоны ADR-101) ───────────────

  // Шаблоны инстанца (ADR-100 → шаблоны ADR-101): логика живёт в движке
  // (`engine/pipelines/authoring.ts`: `listPipelineTemplates`/
  // `instantiatePipelineFromTemplate`) — оттуда же её берут встроенные тулы
  // агента. Здесь — только HTTP-обвязка: права, коды ответов, локализация.

  // ─────────────── Пайплайны проекта ───────────────

  // GET /api/v2/projects/:id/pipelines — **страница** пайплайнов проекта.
  //
  // Ответ — объект `{pipelines, total, offset, limit, next_offset}`. DTO —
  // сводка: черновик (`draft`) не отдаётся (он в детали `/:pid`).
  app.get(
    '/projects/:id/pipelines',
    auth.requireAuth,
    projectGuard('read'),
    async (c) => {
      const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_PIPELINES_LIMIT, MAX_PIPELINES_LIMIT);
      if (limit === null) {
        return invalid(c, ['limit: должен быть целым числом'], messages.invalidBody(c));
      }
      const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
      if (offset === null) {
        return invalid(c, ['offset: должен быть целым числом'], messages.invalidBody(c));
      }
      const guarded = guardedProject(c);
      if (guarded.remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const page = (await remoteClient.listProjectPipelines(
            toLocalId(guarded.projectId),
            { limit, offset },
          )) as Record<string, unknown>;
          return c.json(toRemotePipelinePage(page));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const { projectId } = guarded;
      const records = await deps.pipelines.listPipelines({ scope: 'project', projectId });
      const { page, total, next_offset } = paginate(records, offset, limit);
      return c.json({
        pipelines: page.map((record) => pipelineSummary(record)),
        total,
        offset,
        limit,
        next_offset,
      });
    },
  );

  // POST /api/v2/projects/:id/pipelines — создать пайплайн проекта (черновик).
  app.post(
    '/projects/:id/pipelines',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    projectGuard('write'),
    async (c) => {
      const { projectId } = guardedProject(c);
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;

      const body = await c.req.json().catch(() => ({}));
      const parsed = pipelineBodySchema.safeParse(body);
      if (!parsed.success) {
        return invalid(
          c,
          parsed.error.issues.map((issue) => `${issue.path.join('.') || 'spec'}: ${issue.message}`),
          messages.invalidBody(c),
        );
      }

      if (guardedProject(c).remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const created = (await remoteClient.createProjectPipeline(
            toLocalId(guardedProject(c).projectId),
            parsed.data as Record<string, unknown>,
          )) as Record<string, unknown>;
          return c.json(
            { ...created, ...(created.pipeline ? { pipeline: toRemotePipeline(created.pipeline as Record<string, unknown>) } : {}) },
            201,
          );
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }

      // Создание черновика — общими авторскими операциями движка
      // (`engine/pipelines/authoring.ts`): серверные поля спецификации
      // проставляются там, валидация графа — тоже.
      try {
        const record = await createPipelineDraft({
          pipelines: deps.pipelines,
          projectId,
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.description !== undefined
            ? { description: parsed.data.description }
            : {}),
          spec: parsed.data.spec,
        });
        // Черновик создан — событие в канал проекта (ADR-162).
        await notifyPipelineChanged(projectId, record.id, 'save');
        return c.json({ pipeline: record }, 201);
      } catch (err) {
        if (err instanceof PipelineAuthoringError) return invalid(c, err.problems);
        throw err;
      }
    },
  );

  // GET /api/v2/projects/:id/pipelines/:pid — деталь пайплайна.
  app.get(
    '/projects/:id/pipelines/:pid',
    auth.requireAuth,
    projectGuard('read'),
    async (c) => {
      const guarded = guardedProject(c);
      if (guarded.remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const detail = (await remoteClient.getProjectPipeline(
            toLocalId(guarded.projectId),
            toLocalId(c.req.param('pid') ?? ''),
          )) as Record<string, unknown>;
          return c.json(toRemotePipelineDetail(detail));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const { projectId } = guarded;
      const record = await loadProjectPipeline(c, projectId, c.req.param('pid'));
      if (!record) return notFoundPipeline(c);
      const published = record.publishedVersion
        ? await deps.pipelines.getVersion(record.id, record.publishedVersion)
        : null;
      const versions = await deps.pipelines.listVersions(record.id);
      return c.json({
        pipeline: { ...pipelineSummary(record), draft: record.draft },
        published,
        versions,
      });
    },
  );

  // PUT /api/v2/projects/:id/pipelines/:pid — сохранить черновик (версия не bump'ается).
  app.put(
    '/projects/:id/pipelines/:pid',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    projectGuard('write'),
    async (c) => {
      const { projectId } = guardedProject(c);
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;

      const remoteClient = guardedProject(c).remote ? resolveRemoteClient() : null;
      if (guardedProject(c).remote && !remoteClient) return remoteUnavailable(c);

      const record = remoteClient
        ? null
        : await loadProjectPipeline(c, projectId, c.req.param('pid'));
      if (!remoteClient && !record) return notFoundPipeline(c);

      const body = await c.req.json().catch(() => ({}));
      const parsed = pipelineBodySchema.safeParse(body);
      if (!parsed.success) {
        return invalid(
          c,
          parsed.error.issues.map((issue) => `${issue.path.join('.') || 'spec'}: ${issue.message}`),
          messages.invalidBody(c),
        );
      }

      if (remoteClient) {
        try {
          const updated = (await remoteClient.updateProjectPipeline(
            toLocalId(projectId),
            toLocalId(c.req.param('pid') ?? ''),
            parsed.data as Record<string, unknown>,
          )) as Record<string, unknown>;
          return c.json({
            ...updated,
            ...(updated.pipeline
              ? { pipeline: toRemotePipeline(updated.pipeline as Record<string, unknown>) }
              : {}),
          });
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }

      // Локальный пайплайн обязан существовать (для remote-ветки выше уже вышли).
      if (!record) return notFoundPipeline(c);

      // Правка черновика — версия **не** bump'ается (ADR-101 §2.8).
      try {
        const updated = await updatePipelineDraft({
          pipelines: deps.pipelines,
          record,
          spec: parsed.data.spec,
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.description !== undefined
            ? { description: parsed.data.description }
            : {}),
        });
        // Черновик сохранён — событие в канал проекта (ADR-162).
        await notifyPipelineChanged(projectId, updated.id, 'save');
        return c.json({ pipeline: updated });
      } catch (err) {
        if (err instanceof PipelineAuthoringError) return invalid(c, err.problems);
        throw err;
      }
    },
  );

  // DELETE /api/v2/projects/:id/pipelines/:pid — удалить пайплайн (прогоны остаются).
  app.delete(
    '/projects/:id/pipelines/:pid',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    projectGuard('write'),
    async (c) => {
      const { projectId } = guardedProject(c);
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;

      if (guardedProject(c).remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          await remoteClient.deleteProjectPipeline(
            toLocalId(projectId),
            toLocalId(c.req.param('pid') ?? ''),
          );
          return c.body(null, 204);
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const record = await loadProjectPipeline(c, projectId, c.req.param('pid'));
      if (!record) return notFoundPipeline(c);
      await deletePipelineRecord({ pipelines: deps.pipelines, pipelineId: record.id });
      // Удаление состоялось — событие в канал проекта (ADR-162).
      await notifyPipelineChanged(projectId, record.id, 'delete');
      return c.body(null, 204);
    },
  );

  // POST /api/v2/projects/:id/pipelines/:pid/publish — опубликовать версию.
  app.post(
    '/projects/:id/pipelines/:pid/publish',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    projectGuard('write'),
    async (c) => {
      const { projectId } = guardedProject(c);
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;

      if (guardedProject(c).remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const published = (await remoteClient.publishProjectPipeline(
            toLocalId(projectId),
            toLocalId(c.req.param('pid') ?? ''),
          )) as Record<string, unknown>;
          return c.json(toRemotePipelineDetail(published));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }

      const record = await loadProjectPipeline(c, projectId, c.req.param('pid'));
      if (!record) return notFoundPipeline(c);

      // Публикация — общими авторскими операциями движка: идемпотентность
      // (повторная публикация без изменений версии не плодит) и bump черновика
      // живут в одном месте с тулами агента.
      const publishedBy = await currentUserId(c);
      try {
        const result = await publishPipeline({
          pipelines: deps.pipelines,
          record,
          publishedBy,
        });
        // Версия опубликована — событие в канал проекта (ADR-162).
        await notifyPipelineChanged(projectId, result.published.pipelineId, 'publish');
        return c.json({
          pipeline: { ...pipelineSummary(result.pipeline), draft: result.pipeline.draft },
          published: result.published,
        });
      } catch (err) {
        if (err instanceof PipelineAuthoringError) {
          if (err.code === 'nothing_to_publish') {
            return c.json(
              { error: { code: 'CONFLICT', message: messages.nothingToPublish(c) } },
              409,
            );
          }
          return invalid(c, err.problems);
        }
        throw err;
      }
    },
  );

  // ─────────────── Прогоны ───────────────

  // GET /api/v2/projects/:id/pipelines/:pid/runs — страница прогонов пайплайна.
  //
  // Ответ — `{runs, total, offset, limit, next_offset}`. `total` — число
  // прогонов, доступных порту (порт отдаёт не более 1000 записей — это
  // потолок выборки, а не точный счёт из БД); курсор следующей страницы —
  // `next_offset`.
  app.get(
    '/projects/:id/pipelines/:pid/runs',
    auth.requireAuth,
    projectGuard('read'),
    async (c) => {
      const { projectId } = guardedProject(c);
      if (guardedProject(c).remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const page = (await remoteClient.listPipelineRuns(
            toLocalId(projectId),
            toLocalId(c.req.param('pid') ?? ''),
            {
              ...(c.req.query('status') ? { status: c.req.query('status') as string } : {}),
              ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
              ...(c.req.query('offset') ? { offset: Number(c.req.query('offset')) } : {}),
            },
          )) as Record<string, unknown>;
          return c.json(toRemotePipelineRunPage(page));
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const record = await loadProjectPipeline(c, projectId, c.req.param('pid'));
      if (!record) return notFoundPipeline(c);

      const rawStatus = c.req.query('status');
      let status: PipelineRunStatus | undefined;
      if (rawStatus !== undefined && rawStatus.trim() !== '') {
        const parsed = pipelineRunStatusSchema.safeParse(rawStatus.trim());
        if (!parsed.success) {
          return invalid(c, [`status: неизвестный статус прогона «${rawStatus}»`], messages.invalidBody(c));
        }
        status = parsed.data;
      }
      const rawLimit = c.req.query('limit');
      const parsedLimit = rawLimit === undefined ? Number.NaN : Number.parseInt(rawLimit, 10);
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : 100;
      const rawOffset = c.req.query('offset');
      const parsedOffset = rawOffset === undefined ? Number.NaN : Number.parseInt(rawOffset, 10);
      const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;

      // Порт отдаёт «последние N» без смещения — добираем страницу сами:
      // при потолке порта 1000 записей читаем всё доступное и режем по offset.
      // `total` — сколько прогонов доступно порту (не более 1000).
      const runs = await deps.runs.listRuns({
        pipelineId: record.id,
        ...(status ? { status } : {}),
        limit: 1000,
      });
      const page = runs.slice(offset, offset + limit);
      const nextOffset = runs.length > offset + limit ? offset + limit : null;
      return c.json({ runs: page, total: runs.length, offset, limit, next_offset: nextOffset });
    },
  );

  /**
   * POST /api/v2/projects/:id/pipelines/:pid/runs — запуск прогона.
   *
   * Прогон идёт **в фоне**: ответ — заголовок прогона (201). Клиент следит за
   * прогрессом по событиям `pipeline.run.*` (ADR-101 §2.12) и может отменить
   * прогон через `POST /api/v2/pipeline-runs/:runId/cancel`.
   */
  app.post(
    '/projects/:id/pipelines/:pid/runs',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    projectGuard('write'),
    async (c) => {
      const { projectId } = guardedProject(c);
      const denied = checkServiceProjectProjection(c, projectId);
      if (denied) return denied;

      const body = await c.req.json().catch(() => ({}));
      const parsed = runBodySchema.safeParse(body);
      if (!parsed.success) {
        return invalid(
          c,
          parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`),
          messages.invalidBody(c),
        );
      }

      // Гибрид (ADR-042): прогон запускает сервер — у него есть и спецификация,
      // и движок, и реестр активных прогонов удалённого мира.
      if (guardedProject(c).remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const started = (await remoteClient.startPipelineRun(
            toLocalId(projectId),
            toLocalId(c.req.param('pid') ?? ''),
            parsed.data as Record<string, unknown>,
          )) as Record<string, unknown>;
          return c.json(
            {
              ...started,
              ...(started.run
                ? { run: toRemotePipelineRun(started.run as Record<string, unknown>) }
                : {}),
            },
            201,
          );
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }

      const record = await loadProjectPipeline(c, projectId, c.req.param('pid'));
      if (!record) return notFoundPipeline(c);

      // Опубликованной версии нет — запускать нечего (409).
      const version = parsed.data.version ?? record.publishedVersion;
      if (version === undefined) {
        return c.json(
          { error: { code: 'pipeline.not_published', message: messages.notPublished(c) } },
          409,
        );
      }
      if (!(await deps.pipelines.getVersion(record.id, version))) {
        return c.json(
          { error: { code: 'pipeline.not_published', message: messages.notPublished(c) } },
          409,
        );
      }

      const trigger: PipelineRunTrigger = parsed.data.trigger ?? { kind: 'manual' };

      // ADR-115 × ADR-101: вложения прогона проверяются **до** старта прогона
      // (та же политика, что у приёма события): неверная ссылка не должна
      // дойти ни до движка, ни до журнала.
      let attachments: EventAttachmentRef[] = [];
      try {
        attachments = await validatePipelineAttachments(
          deps.attachments,
          deps.blobRefs,
          parsed.data.attachments,
        );
      } catch (err) {
        if (err instanceof PipelineAttachmentError) {
          return invalid(c, [err.message], messages.invalidBody(c));
        }
        throw err;
      }

      // Запуск — через общий реестр активных прогонов (`run-control.ts`):
      // soft-lock «не запустить второй прогон того же пайплайна» и отмена
      // идущего прогона работают одинаково для HTTP и для встроенных тулов.
      // Вложения — вход прогона (`input`), он ложится **под** `trigger.payload`:
      // путь маппинга `trigger.payload.attachments`, а значения явного payload
      // триггера имеют приоритет.
      try {
        const started = await runControl.startRun({
          engine: deps.engine,
          runs: deps.runs,
          pipelineId: record.id,
          version,
          projectId,
          trigger,
          ...(attachments.length > 0 ? { input: { attachments } } : {}),
        });
        if (attachments.length > 0) {
          // Учёт ссылок владельцем `pipeline-run`: без него GC счёл бы объекты
          // осиротевшими, хотя прогон на них ссылается. Best-effort: прогон уже
          // идёт, ошибка учёта не отменяет его (ссылка — производная).
          await addRunAttachmentRefs(
            deps.blobRefs,
            started.run.id,
            attachments,
            (message) => console.warn(message),
          );
        }
        return c.json({ run: started.run }, 201);
      } catch (err) {
        const mapped = engineError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    },
  );

  // GET /api/v2/pipeline-runs/:runId — прогон + страница журнала.
  //
  // Ответ — `{run, events, events_has_more, events_next_before}`. Журнал
  // постраничный: `events_limit` (дефолт 200, максимум 500) и `events_before` —
  // исключающий курсор по **порядковому номеру события** в журнале прогона
  // (для совместимости принимается и метка времени `ts`; см.
  // `selectRunEventPage`/`parseRunEventCursor`). Без параметров — последняя
  // (самая новая) страница журнала.
  app.get('/pipeline-runs/:runId', auth.requireAuth, runGuard('read'), async (c) => {
    const guarded = guardedRun(c);
    if (guarded.remote) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const detail = (await remoteClient.getPipelineRun(toLocalId(guarded.runId), {
          ...(c.req.query('events_limit')
            ? { eventsLimit: Number(c.req.query('events_limit')) }
            : {}),
          ...(c.req.query('events_before')
            ? { eventsBefore: c.req.query('events_before') as string }
            : {}),
        })) as Record<string, unknown>;
        return c.json(toRemotePipelineRunDetail(detail));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const run = guarded.run as PipelineRunRecord;
    const limit = parseBoundedInt(
      c.req.query('events_limit'),
      DEFAULT_RUN_EVENTS_LIMIT,
      MAX_RUN_EVENTS_LIMIT,
    );
    if (limit === null) {
      return invalid(c, ['events_limit: должен быть целым числом'], messages.invalidBody(c));
    }
    const rawBefore = c.req.query('events_before');
    const cursor = parseRunEventCursor(rawBefore);
    if (cursor === null) {
      return invalid(
        c,
        ['events_before: должен быть неотрицательным целым числом (номер события) или меткой времени'],
        messages.invalidBody(c),
      );
    }
    // Журнал прогона — append-only и небольшой: порт отдаёт «последние N», а
    // для курсора нужны более старые события — читаем журнал целиком и режем
    // страницу сами (см. `selectRunEventPage`).
    const events = await deps.runs.listEvents(run.id);
    const { page, hasMore, nextBefore } = selectRunEventPage(events, limit, cursor);
    return c.json({
      run,
      events: page,
      events_has_more: hasMore,
      events_next_before: nextBefore,
    });
  });

  // GET /api/v2/pipeline-runs/:runId/artifacts/:name — байты артефакта прогона.
  //
  // ADR-101 §9 + ADR-116: байты лежат в blob-порте (`artifacts/<runId>/<name>`),
  // отдельного хранилища артефактов нет. Доступ — те же права, что у чтения
  // прогона (`runGuard('read')`: право чтения проекта, ADR-089 §5.5/§5.8);
  // проверок в обработчике нет (инвариант 16).
  app.get('/pipeline-runs/:runId/artifacts/:name', auth.requireAuth, runGuard('read'), async (c) => {
    const notFound = () =>
      c.json({ error: { code: 'NOT_FOUND', message: messages.artifactNotFound(c) } }, 404);
    const guarded = guardedRun(c);
    // Гибрид (ADR-042): байты артефактов удалённого прогона не проксируются
    // (правой панели они не нужны — там только статус и журнал прогона).
    // Отвечаем тем же 404, что и для отсутствующего артефакта.
    if (guarded.remote) return notFound();
    const run = guarded.run as PipelineRunRecord;
    const store = deps.artifacts;
    if (!store) return notFound();

    const entry = await store.find(run.id, c.req.param('name'));
    if (!entry) return notFound();

    // MIME и исходное имя — из журнала прогона (`run.finished` → `artifacts[]`):
    // отдельного индекса метаданных артефактов нет — журнал и есть источник.
    const meta = await findArtifactMeta(deps.runs, run.id, entry.path);
    const etag = artifactEtag(entry.path);
    const headers: Record<string, string> = {
      'Content-Type': meta?.mime ?? 'application/octet-stream',
      'Content-Disposition': artifactDisposition(meta?.name ?? entry.name),
      'Content-Length': String(entry.size),
      ETag: etag,
      // Объект неизменяем (уникальный путь прогона), как у вложений (ADR-115).
      'Cache-Control': 'private, max-age=86400',
    };

    if (matchesEtag(c.req.header('if-none-match'), etag)) {
      return c.body(null, 304, headers);
    }

    const stream = await store.readStream({ path: entry.path });
    if (!stream) return notFound();
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 200,
      headers,
    });
  });

  // POST /api/v2/pipeline-runs/:runId/resume — HITL-действие человека.
  app.post(
    '/pipeline-runs/:runId/resume',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    runGuard('write'),
    async (c) => {
      const guarded = guardedRun(c);
      const body = await c.req.json().catch(() => ({}));
      const parsed = resumeBodySchema.safeParse(body);
      if (!parsed.success) {
        return invalid(
          c,
          parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`),
          messages.invalidBody(c),
        );
      }
      if (guarded.remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const updated = (await remoteClient.resumePipelineRun(
            toLocalId(guarded.runId),
            parsed.data as Record<string, unknown>,
          )) as Record<string, unknown>;
          return c.json({
            ...updated,
            ...(updated.run
              ? { run: toRemotePipelineRun(updated.run as Record<string, unknown>) }
              : {}),
          });
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const run = guarded.run as PipelineRunRecord;
      try {
        const updated = await deps.engine.resume(run.id, {
          approved: parsed.data.approved,
          ...(parsed.data.output ? { output: parsed.data.output } : {}),
          ...(parsed.data.comment ? { comment: parsed.data.comment } : {}),
        });
        return c.json({ run: updated });
      } catch (err) {
        const mapped = engineError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    },
  );

  // POST /api/v2/pipeline-runs/:runId/cancel — отмена прогона.
  app.post(
    '/pipeline-runs/:runId/cancel',
    auth.requireAuth,
    writeGuard,
    scoped('automation:install'),
    runGuard('write'),
    async (c) => {
      const guarded = guardedRun(c);
      if (guarded.remote) {
        const remoteClient = resolveRemoteClient();
        if (!remoteClient) return remoteUnavailable(c);
        try {
          const cancelledRemote = (await remoteClient.cancelPipelineRun(
            toLocalId(guarded.runId),
          )) as Record<string, unknown>;
          return c.json({
            ...cancelledRemote,
            ...(cancelledRemote.run
              ? { run: toRemotePipelineRun(cancelledRemote.run as Record<string, unknown>) }
              : {}),
          });
        } catch (err) {
          const mapped = mapRemoteError(c, err);
          if (mapped) return mapped;
          throw err;
        }
      }
      const run = guarded.run as PipelineRunRecord;
      // Идущий в этом процессе прогон — отменяем через AbortController
      // (общий реестр активных прогонов, ADR-101 `run-control.ts`).
      const final = await runControl.cancelAndWait(run.id);
      if (final) {
        return c.json({ run: final });
      }
      if (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') {
        return c.json(
          { error: { code: 'CONFLICT', message: messages.runFinished(c) } },
          409,
        );
      }
      // Прогон на паузе (HITL) или запущенный в другом процессе — помечаем
      // отменённым в порту и фиксируем событие в журнале прогона.
      const now = nowISO();
      const cancelled: PipelineRunRecord = {
        ...run,
        status: 'cancelled',
        finishedAt: now,
        updatedAt: now,
        error: 'pipeline.cancelled',
      };
      await deps.runs.saveRun(cancelled);
      await deps.runs.appendEvent({
        runId: run.id,
        ts: now,
        type: 'run.failed',
        payload: { code: 'pipeline.cancelled' },
      });
      return c.json({ run: cancelled });
    },
  );

  // ─────────────── Шаблоны инстанса ───────────────

  // GET /api/v2/pipeline-templates — шаблоны инстанса.
  //
  // `?project_id=` — подсказка «в каком мире работать»: если проект удалённый,
  // шаблоны берутся с сервера (шаблоны инстансные — параметр на сервер не
  // передаётся). Без параметра поведение прежнее — локальные шаблоны.
  app.get('/pipeline-templates', auth.requireAuth, adminGuard, async (c) => {
    const hintProjectId = c.req.query('project_id')?.trim();
    if (hintProjectId && isRemoteRef(hintProjectId)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      try {
        return c.json(await remoteClient.listPipelineTemplates());
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    const templates = await listPipelineTemplates({
      pipelines: deps.pipelines,
      ...(deps.templates ? { templates: deps.templates } : {}),
    });
    return c.json({ templates });
  });

  // POST /api/v2/pipeline-templates/:tid/instantiate — создать пайплайн проекта.
  //
  // Провенанс записи несёт `installedBy.templateId` (id шаблона-источника),
  // поэтому повторный вызов с `ensure: true` находит уже созданный пайплайн и
  // возвращает его (`200 {pipeline, created:false}`) вместо копии. Без `ensure`
  // поведение прежнее: каждый вызов создаёт новый пайплайн (`201`).
  app.post('/pipeline-templates/:tid/instantiate', auth.requireAuth, adminGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = instantiateBodySchema.safeParse(body);
    if (!parsed.success) {
      return invalid(
        c,
        parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`),
        messages.invalidBody(c),
      );
    }
    const projectId = parsed.data.projectId;

    // Гибрид (ADR-042): инстанцирование в удалённый проект — на сервере.
    // Префикс снимается с `projectId`; `installedBy`/id созданного пайплайна
    // возвращаются с `remote:`.
    if (isRemoteRef(projectId)) {
      const remoteClient = resolveRemoteClient();
      if (!remoteClient) return remoteUnavailable(c);
      try {
        const result = (await remoteClient.instantiatePipelineTemplate(
          c.req.param('tid'),
          { ...parsed.data, projectId: toLocalId(projectId) },
        )) as Record<string, unknown>;
        const created = result.created === true;
        return c.json(
          {
            ...result,
            ...(result.pipeline
              ? { pipeline: toRemotePipeline(result.pipeline as Record<string, unknown>) }
              : {}),
          },
          created ? 201 : 200,
        );
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }

    // Право на изменение содержимого проекта (инвариант 21): инстанцирование
    // создаёт пайплайн проекта — это мутация содержимого.
    const project = await deps.projects.load(projectId);
    if (!project) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.projectNotFound(c) } }, 404);
    }
    const denied = checkServiceProjectProjection(c, projectId);
    if (denied) return denied;
    const userId = await currentUserId(c);
    if (!(await canEdit(c, project, userId))) return forbidden(c);
    // PROP-154: инстанцирование шаблона в архивный проект → 409 (до записи).
    const archivedProject = projectArchivedError(project);
    if (archivedProject) return archivedJson(c, archivedProject);

    // Инстанцирование — общими операциями движка
    // (`instantiatePipelineFromTemplate`): поиск шаблона в двух источниках,
    // идемпотентность (`ensure`), конвертация legacy-определения и провенанс
    // `installedBy.templateId` — те же правила, что у встроенных тулов агента.
    const result = await instantiatePipelineFromTemplate({
      pipelines: deps.pipelines,
      ...(deps.templates ? { templates: deps.templates } : {}),
      templateId: c.req.param('tid'),
      projectId,
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.ensure !== undefined ? { ensure: parsed.data.ensure } : {}),
    });
    if (!result.ok) {
      if (result.reason === 'template_not_found') {
        return c.json(
          { error: { code: 'NOT_FOUND', message: messages.templateNotFound(c) } },
          404,
        );
      }
      return c.json(
        {
          error: {
            code: 'PIPELINE_TEMPLATE_UNSUPPORTED',
            message: messages.templateNotInstantiable(c),
            problems: result.problems ?? [],
          },
        },
        409,
      );
    }
    // Инстанцирование состоялось (новая запись) — событие в канал проекта (ADR-162)
    // проекта. Идемпотентный ответ (`ensure`, `created: false`) — не мутация.
    if (result.created) {
      await notifyPipelineChanged(projectId, result.pipeline.id, 'instantiate');
    }
    return c.json({ pipeline: result.pipeline, created: result.created }, result.created ? 201 : 200);
  });

  return app;
}
