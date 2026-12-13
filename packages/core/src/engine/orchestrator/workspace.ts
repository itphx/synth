/**
 * ADR-095 (шаг O9f): резолверы рабочего каталога — проект, worktree и каталог
 * сессии.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Методы фасада удалены: вызовы идут напрямую в модуль (`bindSource` в
 * `_depsSource()` для швов фаз).
 *
 * Здесь:
 *  - `resolveProjectWorkspace` — каталог проекта (ADR-075): абсолютный
 *    `project.workspace` как есть, относительный — от `workspacesRoot`, с
 *    гарантированным созданием каталога;
 *  - `resolveSessionWorktree` — привязка сессии к worktree (ADR-114 §3.3,
 *    одноуровневое наследование от родителя);
 *  - `resolveWorkingDir` / `resolveSessionWorkingDir` — рабочий каталог сессии
 *    (приоритет worktree → проект → `defaultWorkingDir`) и её привязка одним
 *    чтением.
 *
 * Инварианты: ADR-114 §3.2 (каталог привязки отсутствует — fail-closed
 * `WorktreeDirectoryMissingError`, тихого фоллбека в `project.workspace` нет),
 * ADR-075 (каталог проекта создаётся к моменту работы инструмента), ADR-148
 * (привязка родителя читается метаданными, без истории).
 */
import type { Project, Session, SessionWorktree } from '@itphx/synth-shared';
import { isAbsolute, normalize, resolve } from 'node:path';
import { mkdir, stat } from 'node:fs/promises';
import { WorktreeDirectoryMissingError } from '../worktree/errors.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';

/**
 * Рабочий каталог проекта (ADR-075): абсолютный путь `project.workspace`
 * (абсолютный — как есть; относительный — от `workspacesRoot`) с гарантированным
 * созданием каталога, либо `null`, если проекта/workspace нет. Отдельно от
 * `resolveWorkingDir`, чтобы permission-слой мог отличить «workspace задан»
 * от fallback-каталога.
 */
export async function resolveProjectWorkspace(
  source: OrchestratorDepsSource,
  session: Session,
  project?: Project | null,
): Promise<string | null> {
  let resolved: Project | null;
  if (project !== undefined) {
    resolved = project;
  } else {
    resolved = null;
    if (session.projectId && source.projectStore) {
      try {
        resolved = await source.projectStore.load(session.projectId);
      } catch {
        // проект не загрузился — workspace отсутствует
      }
    }
  }
  if (!resolved?.workspace) return null;
  // Абсолютный workspace — как есть (normalize); относительный —
  // резолвим относительно workspacesRoot (ADR-014).
  const dir = isAbsolute(resolved.workspace)
    ? normalize(resolved.workspace)
    : resolve(source.workspacesRoot, resolved.workspace);
  // ADR-075: каталог проектного workspace гарантированно создаётся к моменту
  // работы инструмента.
  await mkdir(dir, { recursive: true }).catch(() => {});
  return dir;
}

/**
 * ADR-114 §3.3: привязка сессии к worktree.
 *
 * Приоритет: собственная привязка сессии → привязка **родителя** (саб-агент
 * наследует рабочий каталог родителя). Наследование — **одноуровневое**:
 * читается ровно одна сессия родителя (`sessionStore`), без рекурсии глубже.
 *
 * Привязка **наследуется, а не копируется**: в дочерней сессии своё поле
 * `worktree` не появляется — ребёнок может получить собственную привязку
 * позже (тогда она и станет приоритетной).
 */
export async function resolveSessionWorktree(
  source: OrchestratorDepsSource,
  session: Session,
): Promise<SessionWorktree | undefined> {
  if (session.worktree) return session.worktree;
  const parentId = session.parentId;
  if (!parentId) return undefined;
  try {
    // ADR-148: нужна только `worktree` родителя — метаданные.
    const parent = await source.sessionManager.getSessionMeta(parentId);
    return parent?.worktree;
  } catch {
    // Родитель не прочитан — привязки нет (обычный путь резолва).
    return undefined;
  }
}

/**
 * ADR-114 §3.1–§3.2: рабочий каталог сессии.
 *
 * Приоритет: `session.worktree.directory` (привязка к worktree) →
 * `project.workspace` (ADR-075) → `defaultWorkingDir`.
 *
 * Каталог привязки отсутствует или не является каталогом — **fail-closed**:
 * бросается {@link WorktreeDirectoryMissingError} (i18n-ключ
 * `worktree.directory_missing`). Тихий фоллбек в `project.workspace`
 * запрещён (ADR-114 §3.2): он перенёс бы правки сессии в чужое дерево.
 *
 * `project` можно передать уже загруженным (ADR-071 §2.4) — тогда повторного
 * чтения `projectStore` не происходит; `undefined` — загрузить, `null` — проекта нет.
 */
export async function resolveWorkingDir(
  source: OrchestratorDepsSource,
  session: Session,
  project?: Project | null,
): Promise<string> {
  const resolved = await resolveSessionWorkingDir(source, session, project);
  return resolved.workingDir;
}

/**
 * ADR-114 §3: рабочий каталог сессии **и** её привязка (одним чтением).
 *
 * Вызывающий, которому нужны оба значения (сборка `ToolContext`), берёт их
 * отсюда — иначе привязка родителя читалась бы дважды за ход.
 */
export async function resolveSessionWorkingDir(
  source: OrchestratorDepsSource,
  session: Session,
  project?: Project | null,
): Promise<{ workingDir: string; worktree?: SessionWorktree }> {
  const binding = await resolveSessionWorktree(source, session);
  if (binding) {
    const directory = normalize(binding.directory);
    // Каталог привязки создаёт сервис worktrees — резолв только проверяет.
    const stats = await stat(directory).catch(() => null);
    if (!stats?.isDirectory()) {
      throw new WorktreeDirectoryMissingError(directory, binding.worktreeId);
    }
    return { workingDir: directory, worktree: binding };
  }
  const projectWorkspace = await resolveProjectWorkspace(source, session, project);
  if (projectWorkspace) return { workingDir: projectWorkspace };
  const dir = source.defaultWorkingDir;
  await mkdir(dir, { recursive: true }).catch(() => {});
  return { workingDir: dir };
}
