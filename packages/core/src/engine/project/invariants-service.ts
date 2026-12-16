/**
 * Доменный сервис инвариантов проекта (PROP-054).
 *
 * Инварианты — список элементов (`Project.invariantsList`) с авторством/временем;
 * `Project.invariants` — **производная** строка (склеенный текст) для промпта,
 * SDK, экспорта и старых клиентов. Источник истины — список.
 *
 * Единая точка правки: её зовут инструменты
 * (`project_invariants_write`/`_add`/`_update`/`_remove`), HTTP-роуты
 * (`/api/v2/projects/:id/invariants*`) и `PUT /api/v2/projects/:id`
 * (`applyProjectInvariantsText`).
 *
 * Правила:
 * - запись — **только** через `ProjectRepository.mutate` (атомарно);
 * - legacy-проект (списка нет, текст непустой) при первой мутации
 *   материализуется в один элемент с id `legacy` (мета — из `invariantsMeta`),
 *   id `legacy` сохраняется;
 * - элемент — непустой текст, лимит `MARKDOWN_LIMITS.invariantItem` (8 КиБ);
 *   суммарный производный текст — `MARKDOWN_LIMITS.invariants` (64 КиБ);
 *   число элементов — `PROJECT_INVARIANTS_MAX` (200);
 * - конфликт правок — **last-write-wins** (отдельный version-контракт не
 *   вводим); ответ отдаёт `updatedAt`, чтобы UI показал актуальное время.
 */
import { randomUUID } from 'node:crypto';
import {
  nowISO,
  MARKDOWN_LIMITS,
  PROJECT_INVARIANTS_MAX,
  normalizeProjectInvariants,
  renderProjectInvariants,
} from '@itphx/synth-shared';
import type { Project, ProjectInvariant, ProjectInvariantsMeta } from '@itphx/synth-shared';
import type { ProjectWorkStore } from './log-service.js';

/** Проект не найден (HTTP 404). */
export class ProjectInvariantsNotFoundError extends Error {
  constructor(readonly projectId: string) {
    super(`Project "${projectId}" not found`);
    this.name = 'ProjectInvariantsNotFoundError';
  }
}

/** Элемент списка инвариантов не найден (HTTP 404). */
export class ProjectInvariantNotFoundError extends Error {
  constructor(readonly itemId: string) {
    super(`Project invariant "${itemId}" not found`);
    this.name = 'ProjectInvariantNotFoundError';
  }
}

/** Некорректные данные инварианта (HTTP 400 `VALIDATION_ERROR`). */
export class ProjectInvariantsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectInvariantsValidationError';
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

/** Текущие инварианты проекта: производный текст, время и метаданные. */
export interface ProjectInvariantsState {
  /** Производный текст (склеенные элементы). */
  invariants: string;
  /**
   * Время последней записи (`project.updatedAt`) — сохранено для обратной
   * совместимости (раньше ответ состоял только из `invariants` и `updatedAt`).
   */
  updatedAt: string;
  /** Метаданные авторства/времени записи инвариантов (пустой объект — нет меты). */
  meta: ProjectInvariantsMeta;
  /** Список элементов (у legacy-проекта — один элемент с id `legacy`). */
  items: ProjectInvariant[];
}

/**
 * Штамповка метаданных авторства инвариантов (`project.invariantsMeta`).
 *
 * Единый шов для доменного сервиса (`PUT /:id/invariants`, тулы) и
 * `PUT /projects/:id` (`applyProjectInvariantsText`): legacy-мета обновляется
 * как раньше — для совместимости старых клиентов.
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

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf-8');
}

/** Проверка суммарного лимита Markdown-текста инвариантов. */
export function assertInvariantsLimit(text: string): void {
  const bytes = byteLength(text);
  if (bytes > MARKDOWN_LIMITS.invariants) {
    throw new ProjectInvariantsLimitExceededError(MARKDOWN_LIMITS.invariants, bytes);
  }
}

/** Проверка лимита текста одного элемента списка инвариантов. */
export function assertInvariantItemLimit(text: string): void {
  const bytes = byteLength(text);
  if (bytes > MARKDOWN_LIMITS.invariantItem) {
    throw new ProjectInvariantsLimitExceededError(MARKDOWN_LIMITS.invariantItem, bytes);
  }
}

/** Непустой обрезанный текст элемента; пустой → `ProjectInvariantsValidationError`. */
function normalizeItemText(text: string): string {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) throw new ProjectInvariantsValidationError('Invariant text is required');
  assertInvariantItemLimit(trimmed);
  return trimmed;
}

function assertInvariantsCount(count: number): void {
  if (count > PROJECT_INVARIANTS_MAX) {
    throw new ProjectInvariantsValidationError(
      `Too many invariants: ${count} (max ${PROJECT_INVARIANTS_MAX})`,
    );
  }
}

function assertInvariantsTotal(items: readonly ProjectInvariant[]): void {
  assertInvariantsLimit(renderProjectInvariants(items));
}

/**
 * Материализация legacy-инвариантов в список: при первой мутации списка
 * непустой `invariants` превращается в элемент с id `legacy` (мета — из
 * `invariantsMeta`); пустой текст — пустой список.
 */
function materializeInvariants(project: Project): ProjectInvariant[] {
  if (!Array.isArray(project.invariantsList)) {
    project.invariantsList = normalizeProjectInvariants(project);
  }
  return project.invariantsList;
}

/** Синхронизация производной строки `Project.invariants` из списка. */
function syncDerived(project: Project): void {
  project.invariants = renderProjectInvariants(project.invariantsList ?? []);
}

function stateOf(project: Project): ProjectInvariantsState {
  const items = normalizeProjectInvariants(project);
  return {
    invariants: renderProjectInvariants(items),
    updatedAt: project.updatedAt,
    meta: project.invariantsMeta ?? {},
    items,
  };
}

/**
 * Применить текстовую запись инвариантов к уже загруженному проекту
 * (`PUT /api/v2/projects/:id` — там `invariants` часть общего тела, мутация
 * сохраняется общим `save`). Текст заменяет список **одним** элементом
 * (пустой текст → пустой список). При превышении лимита бросает
 * `ProjectInvariantsLimitExceededError`.
 */
export function applyProjectInvariantsText(
  project: Project,
  text: string,
  actor: string | undefined,
  now: string,
): void {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed) assertInvariantsLimit(trimmed);
  project.invariantsList = trimmed
    ? [{
        id: randomUUID(),
        text: trimmed,
        ...(actor ? { createdBy: actor } : {}),
        createdAt: now,
      }]
    : [];
  syncDerived(project);
  stampInvariantsMeta(project, actor, now);
  project.updatedAt = now;
}

/** Доменный сервис инвариантов проекта. */
export class ProjectInvariantsService {
  constructor(private readonly store: ProjectWorkStore) {}

  /** Текст инвариантов, время последней записи, метаданные и список элементов. */
  async get(projectId: string): Promise<ProjectInvariantsState> {
    const project = await this.store.load(projectId);
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return stateOf(project);
  }

  /**
   * Заменить инварианты текстом: список становится **одним** элементом с этим
   * текстом (пустой текст → пустой список). Last-write-wins.
   */
  async set(
    projectId: string,
    text: string,
    opts?: { actor?: string },
  ): Promise<ProjectInvariantsState> {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    // Совместимость: старый текстовый API допускает текст до общего лимита
    // 64 КиБ как один элемент (проверяется только суммарный лимит).
    if (trimmed) assertInvariantsLimit(trimmed);
    const now = nowISO();
    const actor = opts?.actor;
    const project = await this.store.mutate(projectId, (target) => {
      applyProjectInvariantsText(target, trimmed, actor, now);
    });
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return stateOf(project);
  }

  /** Добавить элемент в список (legacy-текст материализуется первым элементом). */
  async add(
    projectId: string,
    text: string,
    opts?: { actor?: string },
  ): Promise<ProjectInvariantsState> {
    const trimmed = normalizeItemText(text);
    const now = nowISO();
    const actor = opts?.actor;
    const project = await this.store.mutate(projectId, (target) => {
      const items = materializeInvariants(target);
      assertInvariantsCount(items.length + 1);
      const next: ProjectInvariant[] = [
        ...items,
        {
          id: randomUUID(),
          text: trimmed,
          ...(actor ? { createdBy: actor } : {}),
          createdAt: now,
        },
      ];
      assertInvariantsTotal(next);
      target.invariantsList = next;
      syncDerived(target);
      stampInvariantsMeta(target, actor, now);
      target.updatedAt = now;
    });
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return stateOf(project);
  }

  /** Изменить текст элемента; `createdBy`/`createdAt` сохраняются. */
  async update(
    projectId: string,
    itemId: string,
    text: string,
    opts?: { actor?: string },
  ): Promise<ProjectInvariantsState> {
    const trimmed = normalizeItemText(text);
    const now = nowISO();
    const actor = opts?.actor;
    const project = await this.store.mutate(projectId, (target) => {
      const items = materializeInvariants(target);
      const index = items.findIndex((item) => item.id === itemId);
      if (index < 0) throw new ProjectInvariantNotFoundError(itemId);
      const next = [...items];
      next[index] = {
        ...items[index]!,
        text: trimmed,
        ...(actor ? { updatedBy: actor } : {}),
        updatedAt: now,
      };
      assertInvariantsTotal(next);
      target.invariantsList = next;
      syncDerived(target);
      stampInvariantsMeta(target, actor, now);
      target.updatedAt = now;
    });
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return stateOf(project);
  }

  /** Удалить элемент списка. */
  async remove(
    projectId: string,
    itemId: string,
    opts?: { actor?: string },
  ): Promise<ProjectInvariantsState> {
    const now = nowISO();
    const actor = opts?.actor;
    const project = await this.store.mutate(projectId, (target) => {
      const items = materializeInvariants(target);
      if (!items.some((item) => item.id === itemId)) {
        throw new ProjectInvariantNotFoundError(itemId);
      }
      target.invariantsList = items.filter((item) => item.id !== itemId);
      syncDerived(target);
      stampInvariantsMeta(target, actor, now);
      target.updatedAt = now;
    });
    if (!project) throw new ProjectInvariantsNotFoundError(projectId);
    return stateOf(project);
  }
}
