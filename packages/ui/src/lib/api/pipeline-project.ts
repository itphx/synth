// pipeline-project: домен API v2 для **пайплайнов проекта** (ADR-101, Э6/Э7).
//
// Это НЕ legacy-контур ADR-100 (`lib/api/pipelines.ts`, §5.34 — реестр
// определений инстанса): здесь пайплайн как **второй движок** — спецификация
// с черновиком и опубликованными версиями, прогоны с журналом и HITL-гейты.
//
// Пути (§5.35 `docs/API_V2.md`):
//   GET/POST   /api/v2/projects/:id/pipelines
//   GET/PUT/DELETE /api/v2/projects/:id/pipelines/:pid
//   POST       /api/v2/projects/:id/pipelines/:pid/publish
//   GET/POST   /api/v2/projects/:id/pipelines/:pid/runs
//   GET        /api/v2/pipeline-runs/:runId
//   POST       /api/v2/pipeline-runs/:runId/resume | /cancel
//   GET        /api/v2/pipeline-templates
//   POST       /api/v2/pipeline-templates/:tid/instantiate
//
// Права (ADR-089 §5.5/§5.8, инвариант 21): читать — право чтения проекта,
// менять — право изменения содержимого (`OWNER`/`EDITOR`/`LEAD`/`ADMIN`);
// шаблоны инстанса — `ADMIN` (в managed). Enforcement — на сервере (guard на
// границе), UI лишь прячет недоступные действия.
//
// Типы спецификации берём из `@itphx/synth-shared/types` (browser-safe subpath:
// value-импорты из корня тян��т `node:fs` — см. `packages/ui/AGENTS.md`).
// DTO ответов API объявлены локально: контракт сервера — запись хранилища
// (`PipelineRecord`/`PipelineVersionRecord`/`PipelineRunRecord`), а не
// shared-`PipelineRun` (в нём нет снимка спецификации и `createdAt`).

import type {
  PipelineExit,
  PipelineMode,
  PipelineNode,
  PipelineRunEventType,
  PipelineRunStatus,
  PipelineRunTrigger,
  PipelineSpec,
} from '@itphx/synth-shared/types'

import { BASE_URL, fetchJSON } from './base'

// ─────────────── DTO ───────────────

/** Провенанс установки (каким пакетом расширения принесён шаблон). */
export interface PipelineProvenance {
  pack: string
  version: string
  /** Шаблон инстанса, из которого создан пайплайн (ADR-101). */
  templateId?: string
}

/**
 * Пайплайн проекта — краткое представление (`GET .../pipelines` и
 * `GET .../pipelines/:pid`): метаданные + черновик спецификации.
 *
 * В **сводке списка** (`GET .../pipelines`) черновика (`draft`) нет — он тяжёлый
 * и нужен только в детали `GET .../pipelines/:pid`.
 */
export interface ProjectPipeline {
  id: string
  name: string
  description?: string
  icon?: string
  /** Область: `project` (пайплайн проекта) или `instance` (шаблон инстанса). */
  scope: 'project' | 'instance'
  projectId?: string
  /** Номер версии, которая станет следующей опубликованной. */
  draftVersion: number
  /** Номер опубликованной версии (если публикация была). */
  publishedVersion?: number
  /** Есть ли черновик (неопубликованные правки). */
  hasDraft: boolean
  installedBy?: PipelineProvenance
  createdAt: string
  updatedAt: string
  /** Черновик спецификации (только в детали `/:pid`). */
  draft?: PipelineSpec
}

/** Опубликованная версия — неизменяемый снимок спецификации. */
export interface PipelineVersion {
  pipelineId: string
  version: number
  spec: PipelineSpec
  publishedAt: string
  publishedBy?: string
}

/** Деталь пайплайна: черновик + опубликованная версия + список версий. */
export interface ProjectPipelineDetail {
  pipeline: ProjectPipeline
  published: PipelineVersion | null
  versions: PipelineVersion[]
}

/**
 * Прогон пайплайна — запись состояния (самодостаточная: несёт снимок
 * спецификации, поэтому переживает удаление пайплайна).
 */
export interface PipelineRunRecord {
  id: string
  pipelineId: string
  /** Версия спецификации, по которой идёт прогон. */
  version: number
  /** Снимок спецификации на момент запуска. */
  spec?: PipelineSpec
  projectId?: string
  status: PipelineRunStatus
  /** Текущий узел (исполняемый/ожидающий). */
  currentNode?: string
  trigger?: PipelineRunTrigger
  startedAt?: string
  finishedAt?: string
  error?: string
  createdAt?: string
  updatedAt?: string
}

/** Событие журнала прогона (append-only). */
export interface PipelineRunEvent {
  runId: string
  ts: string
  type: PipelineRunEventType
  payload?: Record<string, unknown>
}

/** Прогон + журнал (`GET /api/v2/pipeline-runs/:runId`). */
export interface PipelineRunDetail {
  run: PipelineRunRecord
  events: PipelineRunEvent[]
  /** Есть ли более старые события журнала (журнал постраничный). */
  events_has_more?: boolean
  /**
   * Курсор следующей (более старой) страницы журнала — метка времени
   * (`ts`) самого старого события текущей страницы. `null` — старых событий нет.
   */
  events_next_before?: string | null
}

/** Параметры страницы пайплайнов проекта (`GET /projects/:id/pipelines`). */
export interface ProjectPipelinesParams {
  /** Размер страницы (сервер: по умолчанию 100, максимум 500). */
  limit?: number
  /** Смещение страницы. */
  offset?: number
}

/**
 * Страница пайплайнов проекта (`GET /api/v2/projects/:id/pipelines`).
 *
 * Элементы — сводки: черновика (`draft`) в них нет (деталь — `/:pid`).
 */
export interface ProjectPipelinesPage {
  pipelines: ProjectPipeline[]
  /** Всего пайплайнов проекта. */
  total: number
  offset: number
  limit: number
  next_offset: number | null
}

/**
 * Страница прогонов пайплайна (`GET .../pipelines/:pid/runs`).
 *
 * `total` — сколько прогонов доступно порту (потолок выборки порта — 1000);
 * локальный сервер отдаёт поле всегда, remote-сервер старой версии может не
 * прислать — тогда итог считается по загруженному. Курсор — `next_offset`.
 */
export interface PipelineRunsPage {
  runs: PipelineRunRecord[]
  total?: number
  offset: number
  limit: number
  next_offset: number | null
}

/** Шаблон инстанса — источник для инстанцирования в проект. */
export interface PipelineTemplate {
  id: string
  name: string
  description?: string
  /** `adr-100` — legacy-определение пакета, `adr-101` — запись `scope:'instance'`. */
  format: 'adr-100' | 'adr-101'
  version?: number
  installedBy?: PipelineProvenance
  /** Спецификация (новый формат). */
  spec?: PipelineSpec
  /** Шаги (legacy-определение ADR-100). */
  steps?: Array<Record<string, unknown>>
}

// ─────────────── Тела запросов ───────────────

/**
 * Спецификация **в теле запроса**: серверные поля (`id`/`version`/`status`/
 * `projectId`) проставляет сервер — присылать их не нужно (а пустая строка
 * в них означает «не задано» и сервером игнорируется).
 */
export type PipelineSpecInput = Omit<
  PipelineSpec,
  'id' | 'version' | 'status' | 'projectId'
> &
  Partial<Pick<PipelineSpec, 'id' | 'version' | 'status' | 'projectId'>>

/**
 * Тело создания/правки пайплайна: спецификация целиком. Серверные поля
 * (`id`/`version`/`status`/`projectId`) проставляются на сервере.
 */
export interface PipelineSpecBody {
  name?: string
  description?: string
  spec: PipelineSpecInput
}

/** Тело запуска прогона (по умолчанию — последняя опубликованная версия). */
export interface PipelineRunStartBody {
  trigger?: PipelineRunTrigger
  version?: number
}

/** Тело HITL-действия (возобновление прогона). */
export interface PipelineRunResumeBody {
  approved: boolean
  output?: Record<string, unknown>
  comment?: string
}

/** Тело инстанцирования шаблона в проект. */
export interface PipelineTemplateInstantiateBody {
  projectId: string
  name?: string
  /**
   * Идемпотентность: если пайплайн из этого шаблона в проекте уже есть —
   * вернуть его (`created:false`), иначе создать (`created:true`).
   */
  ensure?: boolean
}

/** Фильтр выборки прогонов (`GET .../runs`). */
export interface PipelineRunsFilter {
  status?: PipelineRunStatus
  limit?: number
  /** Смещение страницы (курсор `next_offset` предыдущей страницы). */
  offset?: number
}

// ─────────────── Домен ───────────────

/** Кодирование id проекта/пайплайна/прогона в путь. */
const enc = (value: string): string => encodeURIComponent(value)

/** Одна страница пайплайнов проекта (`GET /projects/:id/pipelines`). */
async function fetchProjectPipelinesPage(
  projectId: string,
  params?: ProjectPipelinesParams,
): Promise<ProjectPipelinesPage> {
  const query = new URLSearchParams()
  if (params?.limit !== undefined) query.set('limit', String(params.limit))
  if (params?.offset !== undefined) query.set('offset', String(params.offset))
  const qs = query.toString()
  return fetchJSON<ProjectPipelinesPage>(
    `${BASE_URL}/projects/${enc(projectId)}/pipelines${qs ? `?${qs}` : ''}`,
  )
}

/** Одна страница прогонов пайплайна (`GET .../pipelines/:pid/runs`). */
async function fetchPipelineRunsPage(
  projectId: string,
  pipelineId: string,
  filter?: PipelineRunsFilter,
): Promise<PipelineRunsPage> {
  const params = new URLSearchParams()
  if (filter?.status) params.set('status', filter.status)
  if (filter?.limit !== undefined) params.set('limit', String(filter.limit))
  if (filter?.offset !== undefined) params.set('offset', String(filter.offset))
  const query = params.toString()
  return fetchJSON<PipelineRunsPage>(
    `${BASE_URL}/projects/${enc(projectId)}/pipelines/${enc(pipelineId)}/runs${query ? `?${query}` : ''}`,
  )
}

export const pipelineProjectApi = {
  // ─────────────── Пайплайны проекта ───────────────

  /**
   * GET /projects/:id/pipelines — **страница** пайплайнов проекта.
   *
   * Ответ — `{pipelines, total, offset, limit, next_offset}`; элементы — сводки
   * (черновика `draft` в них нет — он в детали `/:pid`).
   */
  async getProjectPipelinesPage(
    projectId: string,
    params?: ProjectPipelinesParams,
  ): Promise<ProjectPipelinesPage> {
    return fetchProjectPipelinesPage(projectId, params)
  },

  /**
   * GET /projects/:id/pipelines — список пайплайнов **целиком** (обёртка над
   * страницей: страницы обходятся подряд). Для потребителей, которым нужен
   * массив, а не страница (селекты, разделы памяти).
   */
  async getProjectPipelines(projectId: string, params?: ProjectPipelinesParams): Promise<ProjectPipeline[]> {
    const pipelines: ProjectPipeline[] = []
    let offset = params?.offset
    for (let page = 0; page < 50; page++) {
      const result = await fetchProjectPipelinesPage(projectId, {
        ...params,
        ...(offset !== undefined ? { offset } : {}),
      })
      pipelines.push(...(result.pipelines ?? []))
      const next = result.next_offset
      if (typeof next !== 'number') break
      offset = next
    }
    return pipelines
  },

  /** POST /projects/:id/pipelines — создать пайплайн (черновик). */
  async createProjectPipeline(projectId: string, body: PipelineSpecBody): Promise<ProjectPipeline> {
    const response = await fetchJSON<{ pipeline: ProjectPipeline }>(
      `${BASE_URL}/projects/${enc(projectId)}/pipelines`,
      { method: 'POST', body: JSON.stringify(body) },
    )
    return response.pipeline
  },

  /** GET /projects/:id/pipelines/:pid — деталь (черновик + опубликованная версия). */
  async getProjectPipeline(projectId: string, pipelineId: string): Promise<ProjectPipelineDetail> {
    return fetchJSON<ProjectPipelineDetail>(
      `${BASE_URL}/projects/${enc(projectId)}/pipelines/${enc(pipelineId)}`,
    )
  },

  /** PUT /projects/:id/pipelines/:pid — сохранить черновик (версия не меняется). */
  async updateProjectPipeline(
    projectId: string,
    pipelineId: string,
    body: PipelineSpecBody,
  ): Promise<ProjectPipeline> {
    const response = await fetchJSON<{ pipeline: ProjectPipeline }>(
      `${BASE_URL}/projects/${enc(projectId)}/pipelines/${enc(pipelineId)}`,
      { method: 'PUT', body: JSON.stringify(body) },
    )
    return response.pipeline
  },

  /** DELETE /projects/:id/pipelines/:pid — удалить пайплайн (прогоны остаются). */
  async deleteProjectPipeline(projectId: string, pipelineId: string): Promise<void> {
    await fetchJSON<void>(
      `${BASE_URL}/projects/${enc(projectId)}/pipelines/${enc(pipelineId)}`,
      { method: 'DELETE' },
    )
  },

  /** POST /projects/:id/pipelines/:pid/publish — опубликовать версию черновика. */
  async publishProjectPipeline(
    projectId: string,
    pipelineId: string,
  ): Promise<{ pipeline: ProjectPipeline; published: PipelineVersion | null }> {
    return fetchJSON<{ pipeline: ProjectPipeline; published: PipelineVersion | null }>(
      `${BASE_URL}/projects/${enc(projectId)}/pipelines/${enc(pipelineId)}/publish`,
      { method: 'POST' },
    )
  },

  // ─────────────── Прогоны ───────────────

  /**
   * GET /projects/:id/pipelines/:pid/runs — **страница** прогонов пайплайна.
   *
   * Ответ — `{runs, total, offset, limit, next_offset}`.
   */
  async listPipelineRunsPage(
    projectId: string,
    pipelineId: string,
    filter?: PipelineRunsFilter,
  ): Promise<PipelineRunsPage> {
    return fetchPipelineRunsPage(projectId, pipelineId, filter)
  },

  /** GET /projects/:id/pipelines/:pid/runs — прогоны одной страницы (массив). */
  async listPipelineRuns(
    projectId: string,
    pipelineId: string,
    filter?: PipelineRunsFilter,
  ): Promise<PipelineRunRecord[]> {
    const page = await fetchPipelineRunsPage(projectId, pipelineId, filter)
    return page.runs ?? []
  },

  /** POST /projects/:id/pipelines/:pid/runs — запустить прогон (идёт в фоне). */
  async startPipelineRun(
    projectId: string,
    pipelineId: string,
    body?: PipelineRunStartBody,
  ): Promise<PipelineRunRecord> {
    const response = await fetchJSON<{ run: PipelineRunRecord }>(
      `${BASE_URL}/projects/${enc(projectId)}/pipelines/${enc(pipelineId)}/runs`,
      { method: 'POST', body: JSON.stringify(body ?? {}) },
    )
    return response.run
  },

  /**
   * GET /pipeline-runs/:runId — прогон и **страница** журнала.
   *
   * Журнал постраничный: `eventsLimit` → `events_limit` (дефолт 200, максимум
   * 500), `eventsBefore` → `events_before` (исключающий курсор по `ts`).
   * Ответ — `{run, events, events_has_more, events_next_before}`; без курсора
   * приходит последняя (самая новая) страница журнала.
   */
  async getPipelineRun(
    runId: string,
    opts?: { eventsLimit?: number; eventsBefore?: string },
  ): Promise<PipelineRunDetail> {
    const params = new URLSearchParams()
    if (opts?.eventsLimit !== undefined) params.set('events_limit', String(opts.eventsLimit))
    if (opts?.eventsBefore) params.set('events_before', opts.eventsBefore)
    const query = params.toString()
    return fetchJSON<PipelineRunDetail>(
      `${BASE_URL}/pipeline-runs/${enc(runId)}${query ? `?${query}` : ''}`,
    )
  },

  /** POST /pipeline-runs/:runId/resume — HITL-решение человека. */
  async resumePipelineRun(runId: string, body: PipelineRunResumeBody): Promise<PipelineRunRecord> {
    const response = await fetchJSON<{ run: PipelineRunRecord }>(
      `${BASE_URL}/pipeline-runs/${enc(runId)}/resume`,
      { method: 'POST', body: JSON.stringify(body) },
    )
    return response.run
  },

  /** POST /pipeline-runs/:runId/cancel — отмена прогона. */
  async cancelPipelineRun(runId: string): Promise<PipelineRunRecord> {
    const response = await fetchJSON<{ run: PipelineRunRecord }>(
      `${BASE_URL}/pipeline-runs/${enc(runId)}/cancel`,
      { method: 'POST' },
    )
    return response.run
  },

  // ─────────────── Шаблоны инстанса ───────────────

  /**
   * GET /pipeline-templates — шаблоны инстанса (ADMIN в managed).
   *
   * `projectId` — подсказка «в каком мире работать»: для `remote:`-проекта
   * сервер отдаёт шаблоны удалённого инстанса (локальные ему не подходят).
   * Без аргумента — прежнее поведение (локальные шаблоны).
   */
  async getPipelineTemplates(projectId?: string): Promise<PipelineTemplate[]> {
    const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : ''
    const response = await fetchJSON<{ templates?: PipelineTemplate[] }>(
      `${BASE_URL}/pipeline-templates${query}`,
    )
    return response.templates ?? []
  },

  /** POST /pipeline-templates/:tid/instantiate — создать пайплайн проекта из шаблона. */
  async instantiatePipelineTemplate(
    templateId: string,
    body: PipelineTemplateInstantiateBody,
  ): Promise<ProjectPipeline> {
    const response = await fetchJSON<{ pipeline: ProjectPipeline }>(
      `${BASE_URL}/pipeline-templates/${enc(templateId)}/instantiate`,
      { method: 'POST', body: JSON.stringify(body) },
    )
    return response.pipeline
  },
}

/** Типы спецификации переиспользуются компонентами страницы пайплайна. */
export type { PipelineExit, PipelineMode, PipelineNode, PipelineRunStatus, PipelineSpec }
