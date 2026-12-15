/**
 * Доменный сервис инвариантов проекта (PROP-054).
 *
 * Единая точка правки `project.invariants`: её зовут **и** инструмент
 * `project_invariants_write`, **и** HTTP-роут
 * (`GET/PUT /api/v2/projects/:id/invariants`).
 *
 * Правила:
 * - запись — **только** через `ProjectRepository.mutate` (атомарно);
 * - текст — Markdown, лимит `MARKDOWN_LIMITS.invariants` (64 КиБ): инварианты
 *   попадают в системный промпт на каждом ходе;
 * - конфликт правок — **last-write-wins** (отдельный version-контракт не
 *   вводим); ответ отдаёт `updatedAt`, чтобы UI показал актуальное время.
 */
import { nowISO, MARKDOWN_LIMITS } from '@itphx/synth-shared';
import type { Project, ProjectInvariantsMeta } from '@itphx/synth-shared';
import type { ProjectWorkStore } from './log-service.js';

/** Проект не найден (HTTP 404). */
export class ProjectInvariantsNotFoundError extends Error {
  constructor(readonly projectId: string) {
    super(`Project "${projectId}" not found`);
    this.name = 'ProjectInvariantsNotFoundError';
  }
}

/** Превышен лимит Markdown-текста инвариантов (HTTP 400 `VALIDATION_ERROR`). */
export class ProjectInvariantsLimitExceededError extends Error {
  constructor(
    readonly limit: number,
    readonly actual: number,
  ) {
    super(`Invariants exceed the limit of ${limit} bytes (${actual})`);
    this.name = 'ProjectInvariantsLimitExceededError';
  }
}

/** Текущие инварианты проекта, время последней записи и метаданные авторства. */
export interface ProjectInvariantsState {
  invariants: string;
  /**
   * Время последней записи (`project.updatedAt`) — сохранено для обратной
   * совместимости (раньше ответ состоял только из `invariants` и `updatedAt`).
   */
  updatedAt: string;
  /** Метаданные авторства/времени записи инвариантов (пустой объект — нет меты). */
  meta: ProjectInvariantsMeta;
}

/**
 * Штамповка метаданных авторства инвариантов (`project.invariantsMeta`).
 *
 * Единый шов для доменного сервиса (`PUT /:id/invariants`, `project_invariants_write`)
 * и `PATCH /projects/:id` (там `invariants` — часть общего тела правки):
 * - первая запись (`createdAt` ещё не было) фиксирует `createdBy`/`createdAt`;
 * - каждая запись обновляет `updatedBy`/`updatedAt`;
 * - `createdAt`/`createdBy` последующими записями не затираются.
 *
 * Мутирует `project.invariantsMeta` и возвращает новое значение.
 */
export function stampInvariantsMeta(
  project: Project,
  actor: string | undefined,
  now: string = nowISO(),
): ProjectInvariantsMeta {
  const prev: ProjectInvariantsMeta = project.invariantsMeta ?? {};
  const next: ProjectInvariantsMeta = { ...prev };
  if (!next.createdAt) {
    next.createdAt = now;
    if (next.createdBy === undefined && actor !== undefined) next.createdBy = actor;
  }
  if (actor !== undefined) next.updatedBy = actor;
  next.updatedAt = now;
  project.invariantsMeta = next;
  return next;
}

/** Проверка лимита Markdown-текста инвариантов. */
export function assertInvariantsLimit(text: string): void {
  const bytes = Buffer.byteLength(text, 'utf-8');
  if (bytes > MARKDOWN_LIMITS.invariants) {
    throw new ProjectInvariantsLimitExceededError(MARKDOWN_LIMITS.invariants, bytes);
  }
}

/**
 * Доменный сервис инвариантов проекта.
 */
export class ProjectInvariantsService {
  constructor(private readonly store: ProjectWorkStore) {}

  /** Текст инвариантов, время последней записи и метаданные авторства. */
  async get(projectId: string): Promise<ProjectInvariantsState> {
    const project = await this.store.load(projectId);
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return {
      invariants: project.invariants ?? '',
      updatedAt: project.updatedAt,
      meta: project.invariantsMeta ?? {},
    };
  }

  /** Заменить текст инвариантов целиком (last-write-wins). */
  async set(
    projectId: string,
    text: string,
    opts?: { actor?: string },
  ): Promise<ProjectInvariantsState> {
    assertInvariantsLimit(text);
    const now = nowISO();
    const project = await this.store.mutate(projectId, (target) => {
      target.invariants = text;
      stampInvariantsMeta(target, opts?.actor, now);
      target.updatedAt = now;
    });
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return {
      invariants: project.invariants ?? '',
      updatedAt: project.updatedAt,
      meta: project.invariantsMeta ?? {},
    };
  }
}
