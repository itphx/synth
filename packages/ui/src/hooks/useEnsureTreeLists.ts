import { useEffect, useRef } from 'react'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'

/**
 * Левая панель: списки дерева грузятся **один раз**, а не на каждое
 * переключение вкладки.
 *
 * `ProjectsTab`/`FilesTab`/`GitTab`/`PipelinesTab` рендерятся по условию
 * (`leftPanelTab === …`), то есть монтируются заново при каждом переключении.
 * Пока каждая вкладка несла свой `useEffect(() => { loadProjects();
 * loadSessions() })`, переключение давало новую пару `GET /projects?limit=100` +
 * `GET /sessions?limit=100` — в логе сервиса это выглядело как «дерево не
 * грузится» (серверные списки были O(всей истории)).
 *
 * Guard — **состояние стора**, а не копия данных в компоненте:
 *
 * - стор наполнен → вкладка молча берёт данные из него (это и есть случай
 *   «переключил вкладку»); дерево при этом не пустеет, потому что списки
 *   очищаются только сервером/событиями;
 * - стор пуст (первый рендер, в т.ч. первая вкладка — любая) → загрузка
 *   происходит, «открыл вкладку — вижу данные» сохраняется;
 * - запрос уже в пути (`loading`) → второй не уходит;
 * - одна попытка на монтирование вкладки: без этого пустой список (инстанс без
 *   проектов, упавшая загрузка) зациклил бы эффект — `loadSessions` ставит
 *   `loading: true`, состояние меняется, эффект перезапускается.
 */
export function useEnsureProjectsLoaded(): void {
  const projects = useProjectsStore((s) => s.projects)
  const loading = useProjectsStore((s) => s.loading)
  const loadProjects = useProjectsStore((s) => s.loadProjects)
  // Примитив в зависимостях: массив проектов меняется на каждый merge, а эффект
  // должен перезапускаться только на переходе «пусто ↔ непусто».
  const empty = projects.length === 0
  // Попытка уже была на этом монтировании (см. комментарий к хуку).
  const attemptedRef = useRef(false)

  useEffect(() => {
    if (attemptedRef.current || !empty || loading) return
    attemptedRef.current = true
    void loadProjects()
  }, [empty, loading, loadProjects])
}

/**
 * То же для списка сессий (см. `useEnsureProjectsLoaded`).
 *
 * Отдельный хук, потому что `PipelinesTab` нужен только список проектов:
 * подтягивать ему сессии — лишний запрос.
 */
export function useEnsureSessionsLoaded(): void {
  const sessions = useSessionsStore((s) => s.sessions)
  const loading = useSessionsStore((s) => s.loading)
  const loadSessions = useSessionsStore((s) => s.loadSessions)
  const empty = sessions.length === 0
  const attemptedRef = useRef(false)

  useEffect(() => {
    if (attemptedRef.current || !empty || loading) return
    attemptedRef.current = true
    void loadSessions()
  }, [empty, loading, loadSessions])
}

/** Оба списка дерева сразу — то, что нужно вкладкам с деревом проектов. */
export function useEnsureTreeLists(): void {
  useEnsureProjectsLoaded()
  useEnsureSessionsLoaded()
}
