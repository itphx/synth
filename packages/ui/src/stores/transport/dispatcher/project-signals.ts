// Единый шов проектных сигналов (ADR-162).
//
// Проектно-скоуповые события (`project.updated`, `plan.updated`, `worktree.updated`,
// `pipeline.updated`, `fs.changed`, `project.deleted`) приходят одним кадром в
// **проектный канал** (`project:<id>`, в гибриде `remote:project:<id>`), а не
// копией в канал каждой сессии проекта. Раньше каждое событие на проекте с
// сотнями сессий давало сотни одинаковых кадров, и UI на каждый из них
// перечитывал проект заново — подвисание при вызове инструмента (например
// `project_log_write`).
//
// Здесь — коалесинг проектных сигналов по проекту: окно «первого события»
// (`PROJECT_REFRESH_DEBOUNCE_MS`, как у `scheduleTreeRefresh` — последующие
// события в окне не сдвигают таймер), набор `kind`'-ов накапливается, и на
// срабатывании выполняется **минимальная** работа по виду сигнала:
//   * только `log` → одна страница журнала (без детали проекта, файлов и пр.);
//   * только `invariants` → деталь проекта (инварианты в сводке проекта);
//   * `access` / `archive` / `unarchive` → деталь проекта + перечитывание дерева;
//   * `updated`/неизвестный kind → полный набор (деталь + git, файлы, каталоги
//     провайдеров, реестр агентов) — один раз;
//   * смешанный набор → объединение действий без дублей.
//
// Разные проекты коалесятся независимо (окно на проект).

import { useAgentsStore } from '../../agentsStore'
import { useFilesStore } from '../../filesStore'
import { useGitStore } from '../../gitStore'
import { useProjectLogStore } from '../../projectLogStore'
import { useProjectsStore } from '../../projectsStore'
import { useProvidersStore } from '../../providersStore'
import { scheduleTreeRefresh } from './support'

/** Окно коалесинга проектных сигналов (по проекту). */
export const PROJECT_REFRESH_DEBOUNCE_MS = 200

/** Внутренний маркер сигнала `plan.updated` (план живёт в детали проекта). */
const PLAN_SIGNAL_KIND = '__plan'

/** Виды сигналов, для которых достаточно минимальной работы. */
const MINIMAL_KINDS = new Set([
  'log',
  'invariants',
  'access',
  'archive',
  'unarchive',
  PLAN_SIGNAL_KIND,
])

interface ProjectSignalWindow {
  timer: ReturnType<typeof setTimeout>
  kinds: Set<string>
}

const windows = new Map<string, ProjectSignalWindow>()

/**
 * Запланировать проектный сигнал (`project.updated`, `plan.updated`).
 *
 * Первое событие по проекту открывает окно `PROJECT_REFRESH_DEBOUNCE_MS`;
 * последующие события в окне только добавляют свой `kind` и **не** сдвигают
 * таймер (поток событий чаще окна не откладывал бы работу бесконечно).
 */
export function scheduleProjectSignal(projectId: string, kind?: string): void {
  if (!projectId) return
  const normalized = typeof kind === 'string' && kind.length > 0 ? kind : 'updated'
  const existing = windows.get(projectId)
  if (existing) {
    existing.kinds.add(normalized)
    return
  }
  const kinds = new Set<string>([normalized])
  const timer = setTimeout(() => {
    windows.delete(projectId)
    applyProjectSignals(projectId, kinds)
  }, PROJECT_REFRESH_DEBOUNCE_MS)
  windows.set(projectId, { timer, kinds })
}

/** `plan.updated`: коалесит перечитывание детали проекта (план — в детали). */
export function scheduleProjectPlanRefresh(projectId: string): void {
  scheduleProjectSignal(projectId, PLAN_SIGNAL_KIND)
}

/** Применение накопленных сигналов проекта (один раз на окно). */
function applyProjectSignals(projectId: string, kinds: Set<string>): void {
  const hasLog = kinds.has('log')
  const hasInvariants = kinds.has('invariants')
  const hasAccess = kinds.has('access')
  const hasArchive = kinds.has('archive') || kinds.has('unarchive')
  const hasPlan = kinds.has(PLAN_SIGNAL_KIND)
  // `updated` и любой неизвестный kind — полный набор (будущие виды события
  // списки не ломают, но деталь/каталоги обновляются как раньше).
  const hasFull = [...kinds].some((kind) => !MINIMAL_KINDS.has(kind))

  // Журнал — отдельная страница (`GET /projects/:id/log`): только при `log`.
  if (hasLog) void useProjectLogStore.getState().refresh(projectId)

  // Полный набор — ровно один раз на окно.
  if (hasFull) {
    void useFilesStore.getState().refreshProject(projectId)
    useProvidersStore.getState().invalidateProjectCatalog(projectId)
    useAgentsStore.getState().invalidateProject(projectId)
  }

  const needProjectDetail = hasFull || hasInvariants || hasAccess || hasArchive || hasPlan
  if (needProjectDetail) {
    void useProjectsStore
      .getState()
      .getProject(projectId)
      .then((project) => {
        // Реестр git-репозиториев меняется только полным обновлением проекта
        // (инварианты/план/доступ git-конфиг не трогают).
        if (!project || !hasFull) return
        void useGitStore.getState().loadRepos(projectId, project.repos ?? null)
      })
      .catch(() => {})
  }

  if (hasAccess || hasArchive) scheduleTreeRefresh()
}

/** Сброс незавершённых окон (тесты: fake timers и утечка между ними). */
export function __resetProjectSignalsForTests(): void {
  for (const { timer } of windows.values()) clearTimeout(timer)
  windows.clear()
}
