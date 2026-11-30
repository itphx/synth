/**
 * PROP-154 (Ф4): каскад архивации — «архив проекта» гасит и его сессии.
 *
 * Зачем каскад: до него архив проекта был **полузамороженным** состоянием —
 * проект read-only, а его сессии жили активной жизнью (продолжали ходы, писали
 * в замороженное дерево). Правило A решения владельца: архив проекта
 * архивирует все его сессии.
 *
 * Зачем маркер (`Session.archivedByProject`): разархивация проекта обязана
 * поднять **только** те сессии, которые погасил сам каскад. Сессии, которые
 * человек заархивировал вручную раньше, остаются в архиве — иначе выход из
 * архива проекта «выбрасывал» бы наверх записи, которые владелец архивировал
 * осознанно.
 *
 * Чистая логика (по образцу `archive-preflight.ts`): никаких импортов сервисов,
 * только структурные зависимости, поэтому модуль тестируется без БД и не тянет
 * циклов импортов.
 *
 * Ошибка на одной сессии не прерывает каскад: возвращается в `failed`, остальные
 * сессии обрабатываются (иначе одна битая запись оставляла бы проект
 * полузамороженным).
 */

import type { Session } from '@itphx/synth-shared';

/**
 * Структурные зависимости каскада — ровно то, что даёт `SessionManager`
 * (менеджер передаётся целиком, тип описывает только используемое).
 */
export interface ProjectSessionsArchiveDeps {
  /** Список сессий проекта (`includeArchived: true` — нужны и уже архивные). */
  listSessions(
    filter?: { projectId?: string },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]>;
  /** Архивация одной сессии; `archivedByProject` — маркер каскада. */
  archiveSession(
    sessionId: string,
    options?: { archivedByProject?: boolean },
  ): Promise<Session | null>;
  /** Снятие архива одной сессии (снимает и маркер). */
  unarchiveSession(sessionId: string): Promise<Session | null>;
}

/** Сбой по отдельной сессии: каскад продолжается, факт собирается сюда. */
export interface ProjectSessionsFailure {
  id: string;
  error: string;
}

/** Итог каскада архивации проекта: id погашенных сессий + сбои по одной. */
export interface ProjectArchiveCascadeResult {
  /** id сессий, которые **этот** проход заархивировал. */
  archived: string[];
  /** Сессии, на которых проход упал (остальные обработаны). */
  failed: ProjectSessionsFailure[];
}

/** Итог каскада разархивации проекта: id поднятых сессий + сбои по одной. */
export interface ProjectUnarchiveCascadeResult {
  /** id сессий, которые **этот** проход вернул из архива. */
  restored: string[];
  /** Сессии, на которых проход упал (остальные обработаны). */
  failed: ProjectSessionsFailure[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Архив проекта → архив **всех не архивных** его сессий.
 *
 * Уже архивные сессии не трогаются осознанно: проставленный им ранее маркер
 * (`archivedByProject`) описывает, **кто** их погасил. Перезапись маркера на
 * `true` «присвоила» бы ручной архив каскаду — и выход из архива проекта поднял
 * бы сессию, которую владелец архивировал вручную.
 *
 * `expiresAt`/саб-агентские сессии не различаются: архив проекта замораживает
 * всё его дерево (дочерние сессии — часть дерева, ADR-029).
 */
export async function archiveProjectSessions(
  deps: ProjectSessionsArchiveDeps,
  projectId: string,
): Promise<ProjectArchiveCascadeResult> {
  // `includeArchived: true` — иначе менеджер отфильтровал бы архивные, и мы не
  // смогли бы отличить «уже каскадная» от «уже архивная вручную» (а также
  // посчитать каскад по сохранившимся маркерам).
  const sessions = await deps.listSessions({ projectId }, { includeArchived: true });
  const archived: string[] = [];
  const failed: ProjectSessionsFailure[] = [];
  for (const session of sessions) {
    if (session.archivedAt) continue;
    try {
      const result = await deps.archiveSession(session.id, { archivedByProject: true });
      if (result) archived.push(session.id);
    } catch (err) {
      failed.push({ id: session.id, error: errorText(err) });
    }
  }
  return { archived, failed };
}

/**
 * Разархивация проекта → снятие архива **только** у каскадно погашенных сессий
 * (`archivedByProject === true`).
 *
 * Условие включает обе половины: маркер **и** `archivedAt`. Сессия с маркером,
 * но без архива — уже поднятая (например, человек снял архив вручную при живом
 * архивном проекте через админский путь) — повторно не трогается. Сессия без
 * маркера остаётся архивной всегда: это ручной архив.
 */
export async function unarchiveProjectSessions(
  deps: ProjectSessionsArchiveDeps,
  projectId: string,
): Promise<ProjectUnarchiveCascadeResult> {
  const sessions = await deps.listSessions({ projectId }, { includeArchived: true });
  const restored: string[] = [];
  const failed: ProjectSessionsFailure[] = [];
  for (const session of sessions) {
    if (!session.archivedAt || session.archivedByProject !== true) continue;
    try {
      const result = await deps.unarchiveSession(session.id);
      if (result) restored.push(session.id);
    } catch (err) {
      failed.push({ id: session.id, error: errorText(err) });
    }
  }
  return { restored, failed };
}
