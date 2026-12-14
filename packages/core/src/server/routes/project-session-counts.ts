/**
 * Счётчики сессий проекта для DTO: `main_session_count`/`archived_session_count`
 * (ADR-154).
 *
 * **Один шов на все ответы с проектом.** Числа считаются на сервере одним
 * лёгким листингом метаданных сессий (`listSessions` без историй — инвариант
 * «списки лёгкие», ADR-148/ADR-089), поэтому не зависят от пагинации
 * `GET /sessions`. Раньше счёт жил только в сводке списка (`GET /projects`), а
 * UI перечитывает **деталь** на каждое `project.updated` и кладёт её в стор —
 * без полей в детали бейдж группы в дереве «схлопывался» до числа уже
 * загруженных строк (84 → 10), и итог «все N» не рисовался. Два места счёта
 * разъезжались бы, поэтому он вынесен в модуль и используется везде.
 *
 * Здесь же — приклеивание полей к DTO (деталь `serializeProject` и сводка
 * `serializeProjectSummary`): «форма ответа» тоже должна быть одна.
 */
import type { Project, Session } from '@itphx/synth-shared';
import { serializeProject, serializeProjectSummary } from '../serialize.js';

/**
 * Структурный минимум источника сессий (совместим с `SessionManager` и с
 * `ProjectStatsSource` фабрики роутов): нужен только листинг метаданных.
 */
export interface ProjectSessionCountSource {
  listSessions(
    filter?: { projectId?: string; userId?: string },
    options?: { includeArchived?: boolean },
  ): Promise<Session[]>;
}

/** Счётчики сессий одного проекта: основные активные и основные архивные. */
export interface ProjectSessionCounts {
  main: number;
  archived: number;
}

/** Те же счётчики в DTO проекта (wire-форма — snake_case, как остальные поля). */
export interface ProjectSessionCountsFields {
  main_session_count: number;
  archived_session_count: number;
}

/**
 * Карта счётчиков по `projectId` — из **одного** прохода по метаданным.
 *
 * Семантика:
 * - `main` — основные (`sessionOrigin !== 'subagent'`) **активные** сессии;
 * - `archived` — основные **архивные** (есть `archivedAt`): ADR-154 — архивные
 *   сессии видны внутри группы проекта, бейдж группы = сумма обоих чисел;
 * - саб-агентские и сессии без `projectId` не считаются ни там, ни там;
 * - `null` — счётчики не считались (нет источника или ошибка листинга): поля в
 *   ответ **не добавляются**, клиент берёт фолбэк из загруженного списка
 *   (ложный `0` вводил бы в заблуждение).
 */
export async function computeProjectSessionCounts(
  source: ProjectSessionCountSource | undefined,
): Promise<Map<string, ProjectSessionCounts> | null> {
  if (!source) return null;
  try {
    const sessions = await source.listSessions({}, { includeArchived: true });
    const counts = new Map<string, ProjectSessionCounts>();
    for (const s of sessions) {
      if (s.sessionOrigin === 'subagent') continue;
      const pid = s.projectId;
      if (!pid) continue;
      // Один проход на оба счётчика: `archivedAt` делит записи на активные
      // и архивные (менеджер их больше не отфильтровывает — просили архив).
      const entry = counts.get(pid) ?? { main: 0, archived: 0 };
      if (s.archivedAt) entry.archived += 1;
      else entry.main += 1;
      counts.set(pid, entry);
    }
    return counts;
  } catch (err) {
    // Счётчики — украшение DTO: их ошибка не должна валить запрос.
    console.warn(
      `[projects] счётчики сессий проекта не посчитаны: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Готовые приклеиватели счётчиков к обоим видам DTO проекта. */
export interface ProjectSessionCountsAttacher {
  /** Деталь проекта (`serializeProject`) + счётчики: `GET /:id`, ответы мутаций. */
  detail(project: Project): Promise<ReturnType<typeof serializeProject> & Partial<ProjectSessionCountsFields>>;
  /** Сводка проекта (`serializeProjectSummary`) + счётчики: `archive`/`unarchive`. */
  summary(project: Project): Promise<ReturnType<typeof serializeProjectSummary> & Partial<ProjectSessionCountsFields>>;
}

/**
 * Приклеиватели счётчиков для фабрики роутов (источник фиксируется один раз).
 *
 * Вызывать **после** мутации: для `archive`/`unarchive` каскад архивации сессий
 * проекта уже отработал, и числа должны описывать записанное состояние.
 */
export function createProjectSessionCountsAttacher(
  source: ProjectSessionCountSource | undefined,
): ProjectSessionCountsAttacher {
  const withCounts = async <T extends { id: string }>(
    project: Project,
    dto: T,
  ): Promise<T & Partial<ProjectSessionCountsFields>> => {
    const counts = await computeProjectSessionCounts(source);
    if (!counts) return dto;
    // Карта посчитана — оба поля присутствуют (проект без сессий: 0/0).
    const entry = counts.get(project.id);
    return { ...dto, main_session_count: entry?.main ?? 0, archived_session_count: entry?.archived ?? 0 };
  };
  return {
    detail: (project) => withCounts(project, serializeProject(project)),
    summary: (project) => withCounts(project, serializeProjectSummary(project)),
  };
}
