import React, { useCallback, useEffect, useMemo, useState } from 'react'
// `flushSync` — чтобы цикл догрузки кита пагинации увидел новую длину списка в
// props (стор обновляется вне React, см. `loadNextProcessPage`).
import { flushSync } from 'react-dom'

import { synthApi } from '@/lib/api/synthApi'
import type { BackgroundRunKind, BackgroundRunRecord, BlockingRun } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { confirm } from '@/lib/confirm'
import { moveSessionToBackground } from '@/lib/backgroundDetach'
import { cn } from '@/lib/utils'
import { formatDateTime } from '@/lib/formatDate'
import { formatDuration } from '@/lib/formatStats'
import { openBlockingLogTab, openProcessLogTab } from '@/lib/processTabs'
import { Icon } from '@/components/icon/Icon'
import {
  PanelCard,
  type PanelCardAction,
  type PanelCardBadge,
  type PanelCardDetails,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'
import {
  PanelChip,
  PanelChipGroup,
  PanelFilterRow,
  PanelFilters,
  PanelToggleRow,
} from '@/components/ui/PanelControls'
import { ArchiveReadOnlyBanner } from '@/components/ui/ArchiveReadOnlyBanner'
import { isArchived } from '@/lib/archive'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import {
  processesQueryKey,
  useProcessesStore,
  type ProcessesLoadOptions,
  type ProcessesPageMeta,
} from '@/stores/processesStore'
import { useActiveProject } from '@/hooks/useActiveProject'
import { PanelTab } from './PanelTab'
import { usePanelTabActive } from './panelTabActive'
import { PanelListFooter } from './PanelListFooter'
import { PanelSection, PanelSectionEmpty } from './PanelSection'
import { TerminalsSection } from './TerminalsSection'
import { BlockingRunCard } from './BlockingRunCard'
import { useRecoveryRetry } from '@/components/chat/recoveryRetry'

/**
 * Вкладка «Процессы» правой панели — единый реестр фоновой работы:
 * шелл-процессы (`kind: 'process'`), фоновые дочерние сессии саб-агентов
 * (`kind: 'subagent'`) и интерактивные терминалы (`TerminalsSection`).
 *
 * **Скоуп показа** — не «весь инстанс», а текущий контекст:
 * - есть сессия → по умолчанию только её записи; тумблер «Весь проект»
 *   расширяет выборку до всех сессий проекта;
 * - сессии нет (выделенный проект, файловая вкладка) → всегда проект,
 *   тумблер скрыт;
 * - нет ни проекта, ни сессии → пустое состояние «Выберите сессию или проект».
 *
 * Источник истины — серверный реестр (`GET /api/v2/processes`), live-обновление
 * — события `process.*`/`child.*` (диспетчер `stores/transport/dispatcher/`).
 * Периодическое перечитывание списка (5 с) — только пока вкладка активна:
 * компонент смонтирован ровно тогда, когда вкладка открыта.
 */

/** Период перечитывания списка прогонов, мс (вкладка активна). */
const LIST_REFRESH_MS = 5000
/**
 * Потолок интервала перечитывания при повторяющихся «нет ответа», мс.
 *
 * `GET /processes` — тяжёлое чтение, и на длинной сессии ответ бывает медленнее
 * периода опроса. Тогда запросы наслаивались бы (каждые 5 с новый), панель
 * сама себя заваливала бы и множила обрывы. При «нет ответа» интервал растёт
 * 5 → 10 → 20 → 30 с и сбрасывается первым же успешным ответом; штатный
 * быстрый ответ по-прежнему опрашивается раз в 5 с.
 */
const LIST_REFRESH_MAX_MS = 30000
/** Тикер «время работы» — раз в секунду. */
const ELAPSED_TICK_MS = 1000

/** Фильтр вида фоновой работы. */
type KindFilter = 'all' | 'process' | 'subagent' | 'terminal'

/** Фильтры вида (для кнопок-переключателей). */
const KIND_FILTERS: KindFilter[] = ['all', 'process', 'subagent', 'terminal']

/** Скоуп показа записей реестра. */
type RunScope = 'session' | 'project' | 'none'

/** Тон бейджа статуса фонового прогона. */
const RUN_STATUS_TONE: Record<string, PanelCardTone> = {
  running: 'primary',
  completed: 'success',
  failed: 'error',
  cancelled: 'muted',
  // Лимит шагов: прогон закончился, но частично — предупреждающий тон,
  // как у потерянного (`orphaned`).
  limit: 'warning',
  orphaned: 'warning',
}

/** Иконка вида фоновой работы. */
function kindIcon(kind: BackgroundRunRecord['kind']): 'terminal-box' | 'robot-2' {
  return kind === 'subagent' ? 'robot-2' : 'terminal-box'
}

/** Человеческое имя прогона: команда, описание, заголовок или id. */
function runTitle(run: {
  id: string
  command?: string | null
  description?: string | null
  title?: string | null
}): string {
  return run.title || run.command || run.description || run.id
}

/**
 * ADR-126 §5: имя скрипта, которым запущен прогон (`metadata.script`).
 *
 * Скриптовый прогон отличается от обычной шелл-команды: у него есть
 * декларация в реестре, и его можно запустить снова одним нажатием.
 * Признак — строка в `metadata`; иначе прогон обычный.
 */
function scriptName(run: BackgroundRunRecord): string | null {
  const value = run.metadata?.script
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Время работы прогона: выполняется — от старта до «сейчас», иначе — по финишу. */
function runUptimeMs(run: BackgroundRunRecord, now: number): number | undefined {
  const started = Date.parse(run.startedAt ?? '')
  if (run.status === 'running') {
    return Math.max(0, now - (Number.isFinite(started) ? started : now))
  }
  const finished = Date.parse(run.finishedAt ?? '')
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return undefined
  return Math.max(0, finished - started)
}

/**
 * id сессий проекта — скоуп чистки реестра в проектном режиме панели.
 *
 * Читается в момент запроса (список сессий меняется без перемонтирования):
 * запись прогона, пришедшая live-событием, может не нести `projectId`, но её
 * сессия-владелец входит в проект — такую запись панель показывает, значит
 * должна и убирать, когда сервер её больше не отдаёт.
 */
function projectSessionIdsOf(projectId: string): string[] {
  return useSessionsStore
    .getState()
    .sessions.filter((session) => (session.project_id ?? null) === projectId)
    .map((session) => session.id)
}

export const ProcessesTab: React.FC = () => {
  const { t } = useI18n()
  const { notify } = useNotification()
  // Вкладка видима: скрытая (посещённая ранее) не опрашивает сервер.
  const tabActive = usePanelTabActive()

  // Фильтр вида фоновой работы и переключатель скоупа («Весь проект»).
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [wholeProject, setWholeProject] = useState(false)

  // Скоуп: сессия активного контекста и её проект.
  const { projectId, sessionId } = useActiveProject()

  const sessions = useSessionsStore((s) => s.sessions)
  const sessionNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const session of sessions) map.set(session.id, session.name || session.id)
    return map
  }, [sessions])

  /** Проект каждой сессии — по нему прогон попадает в скоуп проекта. */
  const sessionProjects = useMemo(() => {
    const map = new Map<string, string | null>()
    for (const session of sessions) map.set(session.id, session.project_id ?? null)
    return map
  }, [sessions])

  /**
   * ADR-149: у каких сессий **исчерпан бюджет** автовосстановления
   * (`status.recovery_exhausted`). Источник — уже загруженный список сессий
   * (поле аддитивное), поэтому карточка прогона решает про кнопку без
   * дополнительных запросов. Сессии нет в списке (не догружена страница,
   * удалённый мир, старый бэкенд) — кнопки нет: fail-closed, лишний трафик
   * на каждую карточку не нужен.
   */
  const recoveryExhaustedBySession = useMemo(() => {
    const map = new Map<string, boolean>()
    for (const session of sessions) {
      if (session.status?.recovery_exhausted === true) map.set(session.id, true)
    }
    return map
  }, [sessions])

  const byId = useProcessesStore((s) => s.byId)
  const order = useProcessesStore((s) => s.order)
  const blocking = useProcessesStore((s) => s.blocking)
  const loadError = useProcessesStore((s) => s.error)
  /** Сервер не ответил (дедлайн/обрыв) — данные на экране, плашку не рисуем. */
  const stalled = useProcessesStore((s) => s.stalledAt !== null)
  const load = useProcessesStore((s) => s.load)
  const loadMore = useProcessesStore((s) => s.loadMore)
  const removeRun = useProcessesStore((s) => s.remove)

  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  /**
   * Скоуп показа: сессия (по умолчанию) или весь её проект.
   *
   * Тумблер «Весь проект» есть только у сессии; без сессии (выделенный
   * проект, файловая вкладка) скоуп всегда проектный, а переключатель скрыт.
   */
  const scope: RunScope = useMemo(() => {
    if (!sessionId && !projectId) return 'none'
    if (sessionId && !wholeProject) return 'session'
    return projectId ? 'project' : 'session'
  }, [projectId, sessionId, wholeProject])

  // PROP-154: архивная сессия/проект — вкладка только для чтения (единый
  // предикат `lib/archive`). Просмотр выводов/логов остаётся доступным.
  const projects = useProjectsStore((s) => s.projects)
  const session = sessionId ? sessions.find((s) => s.id === sessionId) : undefined
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined
  const sessionArchived = isArchived(session)
  const projectArchived = isArchived(project)
  const readOnly = sessionArchived || projectArchived
  const archiveKind: 'session' | 'project' | null = !readOnly
    ? null
    : projectArchived && !(sessionArchived && scope === 'session')
      ? 'project'
      : sessionArchived
        ? 'session'
        : 'project'

  /**
   * Параметры выборки одной секции фоновых прогонов: скоуп + `kind`.
   *
   * Вид уходит на сервер: секции «Фоновые процессы» и «Фоновые саб-агенты»
   * пагинируются независимо — у каждой свой `total`/`nextOffset`.
   * `scopeSessionIds` — клиентский набор чистки, на провод не уходит.
   */
  const sectionOptions = useCallback(
    (kind: BackgroundRunKind): ProcessesLoadOptions | null => {
      if (scope === 'session' && sessionId) return { sessionId, kind }
      if (scope === 'project' && projectId) {
        return { projectId, kind, scopeSessionIds: projectSessionIdsOf(projectId) }
      }
      return null
    },
    [projectId, scope, sessionId],
  )

  /**
   * Загрузка **видимых секций** в текущем скоупе — фильтры задаются серверу.
   *
   * При «Все» грузятся обе выборки (`process` и `subagent` — два запроса),
   * при конкретном виде — одна. Поллинг обновляет те же видимые срезы.
   */
  const loadScope = useCallback(async () => {
    const kinds: BackgroundRunKind[] = []
    if (kindFilter === 'all' || kindFilter === 'process') kinds.push('process')
    if (kindFilter === 'all' || kindFilter === 'subagent') kinds.push('subagent')
    await Promise.all(
      kinds.flatMap((kind) => {
        const options = sectionOptions(kind)
        return options ? [load(options)] : []
      }),
    )
  }, [kindFilter, load, sectionOptions])

  /** Догрузка следующей страницы секции для кита пагинации. */
  const loadNextProcessPage = useCallback(async () => {
    const options = sectionOptions('process')
    if (!options) return
    await loadMore(options)
    // После `await` стор уже обновлён; синхронный коммит — чтобы `loaded` в
    // props хука увидел новую длину до резолва промиса.
    flushSync(() => undefined)
  }, [loadMore, sectionOptions])

  const loadNextSubagentPage = useCallback(async () => {
    const options = sectionOptions('subagent')
    if (!options) return
    await loadMore(options)
    flushSync(() => undefined)
  }, [loadMore, sectionOptions])

  // Список: первичная загрузка + перечитывание, пока вкладка активна.
  // Тики не накладываются друг на друга (следующий ставится после завершения
  // предыдущего — плюс single-flight в сторе), а при повторяющихся «нет
  // ответа» интервал растёт до потолка и сбрасывается успехом.
  useEffect(() => {
    if (!tabActive) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let delay = LIST_REFRESH_MS

    const tick = async () => {
      const stalledBefore = useProcessesStore.getState().stalledAt
      await loadScope()
      if (disposed) return
      setLoading(false)
      // Новая метка «нет ответа» = этот тик ответа не получил.
      const stalledAfter = useProcessesStore.getState().stalledAt
      const missed = typeof stalledAfter === 'number' && stalledAfter !== stalledBefore
      delay = missed ? Math.min(delay * 2, LIST_REFRESH_MAX_MS) : LIST_REFRESH_MS
      timer = setTimeout(() => {
        void tick()
      }, delay)
    }

    void tick()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
    }
  }, [loadScope, tabActive])

  // Тикер «время работы» для выполняющихся прогонов.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  /** Записи реестра в текущем скоупе. */
  const runs = useMemo(() => {
    const all = order
      .map((id) => byId[id])
      .filter((run): run is BackgroundRunRecord => !!run)
    if (scope === 'none') return []
    if (scope === 'session') return all.filter((run) => run.sessionId === sessionId)
    // Проектный скоуп: у прогона либо свой `projectId`, либо он принадлежит
    // сессии проекта (в live-событиях проекта нет — берём из списка сессий).
    return all.filter((run) => {
      if (run.projectId && run.projectId === projectId) return true
      const owner = run.sessionId
      return !!owner && sessionProjects.get(owner) === projectId
    })
  }, [byId, order, projectId, scope, sessionId, sessionProjects])

  const processRuns = useMemo(() => runs.filter((run) => run.kind === 'process'), [runs])
  const subagentRuns = useMemo(() => runs.filter((run) => run.kind === 'subagent'), [runs])

  /**
   * Блокирующие прогоны в текущем скоупе (ADR-111 §detach).
   *
   * У DTO нет `projectId`, поэтому проект берётся у сессии-владельца (как у
   * live-событий фонового реестра).
   */
  const blockingRuns = useMemo(() => {
    if (scope === 'none') return []
    if (scope === 'session') {
      return blocking.filter((run) => run.sessionId === sessionId)
    }
    return blocking.filter((run) => sessionProjects.get(run.sessionId) === projectId)
  }, [blocking, projectId, scope, sessionId, sessionProjects])

  const blockingSubagentRuns = useMemo(
    () => blockingRuns.filter((run) => run.kind === 'subagent'),
    [blockingRuns],
  )
  const blockingProcessRuns = useMemo(
    () => blockingRuns.filter((run) => run.kind === 'process'),
    [blockingRuns],
  )

  /** Ключи выборок секций в сторе — по ним лежат страничные метаданные. */
  const processPageKey = useMemo(
    () =>
      scope === 'session' && sessionId
        ? processesQueryKey({ sessionId, kind: 'process' })
        : scope === 'project' && projectId
          ? processesQueryKey({ projectId, kind: 'process' })
          : null,
    [projectId, scope, sessionId],
  )
  const subagentPageKey = useMemo(
    () =>
      scope === 'session' && sessionId
        ? processesQueryKey({ sessionId, kind: 'subagent' })
        : scope === 'project' && projectId
          ? processesQueryKey({ projectId, kind: 'subagent' })
          : null,
    [projectId, scope, sessionId],
  )
  const processPage = useProcessesStore((s) =>
    processPageKey ? (s.pageMeta ?? {})[processPageKey] : undefined,
  )
  const subagentPage = useProcessesStore((s) =>
    subagentPageKey ? (s.pageMeta ?? {})[subagentPageKey] : undefined,
  )

  const sectionResetKey = `${scope}|${sessionId ?? ''}|${projectId ?? ''}|${kindFilter}`

  // Секции пагинируются независимо: у каждой своя `kind`-выборка и свой
  // `total`/`nextOffset`. Фоллбек на длину загруженного — чужие/старые серверы
  // могут не прислать `total`.
  const processPagination = usePanelPagination({
    total: processPage ? Math.max(processPage.total, processRuns.length) : processRuns.length,
    loaded: processRuns.length,
    hasMorePages: processPage !== undefined && processPage.nextOffset !== null,
    loadPage: loadNextProcessPage,
    resetKey: sectionResetKey,
  })
  const subagentPagination = usePanelPagination({
    total: subagentPage ? Math.max(subagentPage.total, subagentRuns.length) : subagentRuns.length,
    loaded: subagentRuns.length,
    hasMorePages: subagentPage !== undefined && subagentPage.nextOffset !== null,
    loadPage: loadNextSubagentPage,
    resetKey: sectionResetKey,
  })

  // Блокирующие прогоны живые и небольшие: серверных страниц нет, порция
  // кита применяется к загруженному снимку (`total = length`).
  const blockingProcessPagination = usePanelPagination({
    total: blockingProcessRuns.length,
    loaded: blockingProcessRuns.length,
    resetKey: sectionResetKey,
  })
  const blockingSubagentPagination = usePanelPagination({
    total: blockingSubagentRuns.length,
    loaded: blockingSubagentRuns.length,
    resetKey: sectionResetKey,
  })

  /** Счётчик секции: серверный `total` с фоллбеком на длину загруженного. */
  const pageCount = (page: ProcessesPageMeta | undefined, loaded: number): string =>
    String(page ? Math.max(page.total, loaded) : loaded)

  /** Открытие дочерней сессии саб-агента в центральной вкладке. */
  const handleOpenSession = useCallback((run: BackgroundRunRecord) => {
    const childId = run.childSessionId
    if (!childId) return
    useUIStore.getState().openTab({
      id: `chat-${childId}`,
      type: 'chat',
      title: sessionNames.get(childId) ?? run.description ?? childId,
      data: { sessionId: childId },
      preview: true,
    })
  }, [sessionNames])

  /**
   * «Открыть» у блокирующего прогона: саб-агент — его дочерняя сессия,
   * процесс — вкладка live-лога.
   */
  const handleOpenBlocking = useCallback((run: BlockingRun) => {
    if (run.kind === 'subagent') {
      const childId = run.childSessionId
      if (!childId) return
      useUIStore.getState().openTab({
        id: `chat-${childId}`,
        type: 'chat',
        title: sessionNames.get(childId) ?? run.title ?? childId,
        data: { sessionId: childId },
        preview: true,
      })
      return
    }
    openBlockingLogTab(run)
  }, [sessionNames])

  /** Остановка блокирующего прогона (правила доступа решает сервер). */
  const handleStopBlocking = useCallback(
    async (run: BlockingRun) => {
      if (readOnly) return
      const ok = await confirm({
        title: t('processes.confirm.stopTitle'),
        message: t('processes.confirm.stopMessage', { name: runTitle(run) }),
        confirmLabel: t('processes.action.stop'),
        variant: 'danger',
        icon: 'stop',
      })
      if (!ok) return
      setBusy(run.id)
      try {
        await synthApi.stopBlockingRun(run.id)
        notify({ text: t('processes.stopped'), type: 'success', category: 'system' })
        await loadScope()
      } catch (err) {
        notify({
          text: t('processes.failed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [loadScope, notify, readOnly, t],
  )

  /** Перевод блокирующего прогона в фон (тост с количеством даёт общий шов). */
  const handleDetachBlocking = useCallback(
    async (run: BlockingRun) => {
      if (readOnly) return
      setBusy(run.id)
      try {
        await moveSessionToBackground(run.sessionId, { type: run.kind })
        await loadScope()
      } finally {
        setBusy(null)
      }
    },
    [loadScope, readOnly],
  )

  /** Остановка фонового прогона (сервер останавливает асинхронно). */
  const handleStop = useCallback(
    async (run: BackgroundRunRecord) => {
      if (readOnly) return
      const ok = await confirm({
        title: t('processes.confirm.stopTitle'),
        message: t('processes.confirm.stopMessage', { name: runTitle(run) }),
        confirmLabel: t('processes.action.stop'),
        variant: 'danger',
        icon: 'stop',
      })
      if (!ok) return
      setBusy(run.id)
      try {
        await synthApi.stopProcess(run.id)
        notify({ text: t('processes.stopped'), type: 'success', category: 'system' })
        await loadScope()
      } catch (err) {
        notify({
          text: t('processes.failed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [loadScope, notify, readOnly, t],
  )

  /**
   * ADR-126 §5: повторный запуск скриптового прогона.
   *
   * Аргументы не переиспользуются (в реестре их может не быть вовсе) —
   * повтор идёт без аргументов. Ошибка — тост, реестр не трогаем.
   */
  const handleRerunScript = useCallback(
    async (run: BackgroundRunRecord, name: string) => {
      if (readOnly) return
      setBusy(run.id)
      try {
        await synthApi.runSessionScript(run.sessionId, name)
        notify({ text: t('scripts.rerun.started'), type: 'success', category: 'system' })
        await loadScope()
      } catch (err) {
        notify({
          text: t('processes.failed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [loadScope, notify, readOnly, t],
  )

  /**
   * ADR-149: продолжить потерянный прогон саб-агента (`status='orphaned'`).
   *
   * Адресуется **дочерняя сессия** (`child_session_id`): сервер возобновляет
   * её (`POST /sessions/:id/resume-subagent`). У обычного шелл-процесса
   * дочерней сессии нет — действие только у прогонов-саб-агентов.
   */
  const handleResumeLost = useCallback(
    async (run: BackgroundRunRecord) => {
      if (readOnly) return
      const childId = run.childSessionId
      if (!childId) return
      setBusy(run.id)
      try {
        await synthApi.resumeSubagent(childId)
        notify({ text: t('processes.resumeLostDone'), type: 'success', category: 'system' })
        await loadScope()
      } catch (err) {
        notify({
          text: t('processes.resumeLostFailed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [loadScope, notify, readOnly, t],
  )

  /** Удаление терминальной записи реестра. */
  const handleRemove = useCallback(
    async (run: BackgroundRunRecord) => {
      if (readOnly) return
      const ok = await confirm({
        title: t('processes.confirm.removeTitle'),
        message: t('processes.confirm.removeMessage', { name: runTitle(run) }),
        confirmLabel: t('processes.action.remove'),
        variant: 'danger',
        icon: 'delete-bin',
      })
      if (!ok) return
      setBusy(run.id)
      try {
        await synthApi.removeProcess(run.id)
        removeRun(run.id)
        notify({ text: t('processes.removed'), type: 'success', category: 'system' })
      } catch (err) {
        notify({
          text: t('processes.failed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [notify, readOnly, removeRun, t],
  )

  // Без сессии и проекта показывать нечего.
  if (scope === 'none') {
    return (
      <PanelTab>
        <PanelSectionEmpty
          icon="terminal-box"
          title={t('processes.empty.noContext')}
          hint={t('processes.emptyHint.process')}
          testId="processes-no-context"
        />
      </PanelTab>
    )
  }

  const sessionOnly = scope === 'session'

  return (
    <PanelTab loading={loading && runs.length === 0}>
      {archiveKind && <ArchiveReadOnlyBanner kind={archiveKind} />}
      {/* Фильтры вида + переключатель скоупа. Чипы переносятся внутри своей
          области, тумблер всегда прижат к правому краю строки фильтров. */}
      <PanelFilters>
        <PanelFilterRow>
          <PanelChipGroup ariaLabel={t('processes.filter.title')} testId="processes-kind-filter">
            {KIND_FILTERS.map((filter) => (
              <PanelChip
                key={filter}
                active={kindFilter === filter}
                onClick={() => setKindFilter(filter)}
                testId={`processes-filter-${filter}`}
              >
                {t(`processes.filter.${filter}`)}
              </PanelChip>
            ))}
          </PanelChipGroup>

          {/* Тумблер есть только у сессии проекта: без сессии скоуп всегда
              проектный, а без проекта расширять выборку нечем. */}
          {sessionId && projectId && (
            <PanelToggleRow
              label={t('processes.filter.wholeProject')}
              enabled={wholeProject}
              onToggle={() => setWholeProject((value) => !value)}
              ariaLabel={t('processes.filter.wholeProject')}
              testId="processes-whole-project"
            />
          )}
        </PanelFilterRow>
      </PanelFilters>

      {loadError && (
        <div
          role={stalled ? 'status' : 'alert'}
          className={cn(
            'rounded-lg break-words',
            // «Нет ответа» — не авария реестра: нейтральная плашка с текстом
            // «список обновится автоматически» вместо красной ошибки.
            stalled
              ? 'bg-muted p-2 text-[0.6875rem] text-muted-foreground'
              : 'bg-destructive/10 p-3 text-sm text-destructive',
          )}
          data-testid="processes-error"
        >
          {stalled ? loadError : t('processes.loadError', { error: loadError })}
        </div>
      )}

      {/* Секция терминалов — первая на вкладке (решение владельца 2026-12-28). */}
      {(kindFilter === 'terminal' || kindFilter === 'all') && (
        <TerminalsSection
          projectId={projectId}
          sessionId={sessionId}
          sessionOnly={sessionOnly}
          readOnly={readOnly}
        />
      )}

      {/* Блокирующие саб-агенты (ADR-111 §detach) — идут внутри хода. */}
      {(kindFilter === 'subagent' || kindFilter === 'all') && (
        <PanelSection
          title={t('processes.section.blockingSubagent')}
          count={String(blockingSubagentRuns.length)}
          testId="processes-section-blocking-subagent"
        >
          {blockingSubagentRuns.length === 0 ? (
            <PanelSectionEmpty
              icon="robot-2"
              title={t('processes.empty.blockingSubagent')}
              hint={t('processes.emptyHint.blockingSubagent')}
              testId="processes-empty-blocking-subagent"
            />
          ) : (
            <ul className="space-y-2 min-w-0" data-testid="processes-list-blocking-subagent">
              {blockingSubagentRuns.slice(0, blockingSubagentPagination.shown).map((run) => (
                <BlockingRunCard
                  key={run.id}
                  run={run}
                  now={now}
                  busy={busy === run.id}
                  readOnly={readOnly}
                  sessionName={sessionNames.get(run.sessionId) ?? run.sessionId}
                  onOpen={() => handleOpenBlocking(run)}
                  onStop={() => void handleStopBlocking(run)}
                  onDetach={() => void handleDetachBlocking(run)}
                />
              ))}
            </ul>
          )}
          <PanelListFooter
            pagination={blockingSubagentPagination}
            testId="processes-blocking-subagent"
          />
        </PanelSection>
      )}

      {/* Фоновые саб-агенты. */}
      {(kindFilter === 'subagent' || kindFilter === 'all') && (
        <PanelSection
          title={t('processes.section.subagent')}
          count={pageCount(subagentPage, subagentRuns.length)}
          testId="processes-section-subagent"
        >
          {subagentRuns.length === 0 ? (
            <PanelSectionEmpty
              icon="robot-2"
              title={t('processes.empty.subagent')}
              hint={t('processes.emptyHint.subagent')}
              testId="processes-empty-subagent"
            />
          ) : (
            <ul className="space-y-2 min-w-0" data-testid="processes-list-subagent">
              {subagentRuns.slice(0, subagentPagination.shown).map((run) => (
                <RunCard
                  key={run.id}
                  run={run}
                  now={now}
                  busy={busy === run.id}
                  readOnly={readOnly}
                  sessionName={sessionNames.get(run.sessionId) ?? run.sessionId}
                  onOpenSession={() => handleOpenSession(run)}
                  onResume={run.status === 'orphaned' && run.childSessionId ? () => void handleResumeLost(run) : undefined}
                  recoveryExhausted={
                    run.childSessionId != null
                    && recoveryExhaustedBySession.get(run.childSessionId) === true
                  }
                  onRecoveryStarted={() => void loadScope()}
                  onStop={() => void handleStop(run)}
                  onRerun={(script) => void handleRerunScript(run, script)}
                  onRemove={() => void handleRemove(run)}
                />
              ))}
            </ul>
          )}
          <PanelListFooter pagination={subagentPagination} testId="processes-subagent" />
        </PanelSection>
      )}

      {/* Блокирующие процессы (ADR-111 §detach) — foreground `execute_shell`. */}
      {(kindFilter === 'process' || kindFilter === 'all') && (
        <PanelSection
          title={t('processes.section.blockingProcess')}
          count={String(blockingProcessRuns.length)}
          testId="processes-section-blocking-process"
        >
          {blockingProcessRuns.length === 0 ? (
            <PanelSectionEmpty
              icon="terminal-box"
              title={t('processes.empty.blockingProcess')}
              hint={t('processes.emptyHint.blockingProcess')}
              testId="processes-empty-blocking-process"
            />
          ) : (
            <ul className="space-y-2 min-w-0" data-testid="processes-list-blocking-process">
              {blockingProcessRuns.slice(0, blockingProcessPagination.shown).map((run) => (
                <BlockingRunCard
                  key={run.id}
                  run={run}
                  now={now}
                  busy={busy === run.id}
                  readOnly={readOnly}
                  sessionName={sessionNames.get(run.sessionId) ?? run.sessionId}
                  onOpen={() => handleOpenBlocking(run)}
                  onStop={() => void handleStopBlocking(run)}
                  onDetach={() => void handleDetachBlocking(run)}
                />
              ))}
            </ul>
          )}
          <PanelListFooter
            pagination={blockingProcessPagination}
            testId="processes-blocking-process"
          />
        </PanelSection>
      )}

      {/* Фоновые процессы. */}
      {(kindFilter === 'process' || kindFilter === 'all') && (
        <PanelSection
          title={t('processes.title')}
          count={pageCount(processPage, processRuns.length)}
          testId="processes-section-process"
        >
          {processRuns.length === 0 ? (
            <PanelSectionEmpty
              icon="terminal-box"
              title={t('processes.empty.process')}
              hint={t('processes.emptyHint.process')}
              testId="processes-empty-process"
            />
          ) : (
            <ul className="space-y-2 min-w-0" data-testid="processes-list-process">
              {processRuns.slice(0, processPagination.shown).map((run) => (
                <RunCard
                  key={run.id}
                  run={run}
                  now={now}
                  busy={busy === run.id}
                  readOnly={readOnly}
                  sessionName={sessionNames.get(run.sessionId) ?? run.sessionId}
                  onOutput={() => openProcessLogTab(run)}
                  onStop={() => void handleStop(run)}
                  onRerun={(script) => void handleRerunScript(run, script)}
                  onRemove={() => void handleRemove(run)}
                />
              ))}
            </ul>
          )}
          <PanelListFooter pagination={processPagination} testId="processes-process" />
        </PanelSection>
      )}
    </PanelTab>
  )
}

interface RunCardProps {
  /** Запись реестра фоновой работы. */
  run: BackgroundRunRecord
  /** Текущее время (тикер раз в секунду). */
  now: number
  /** Идёт ли операция над записью (кнопки заблокированы). */
  busy: boolean
  /** PROP-154: архивный контекст — мутирующие действия недоступны. */
  readOnly?: boolean
  /** Имя сессии-владельца (для строки «Сессия»). */
  sessionName: string
  /** Открыть экран вывода (только для процесса). */
  onOutput?: () => void
  /** Открыть дочернюю сессию (только для саб-агента). */
  onOpenSession?: () => void
  /** Продолжить потерянный прогон саб-агента (`status='orphaned'`). */
  onResume?: () => void
  /**
   * ADR-149: у дочерней сессии прогона исчерпан бюджет автовосстановления —
   * показать «Повторить восстановление» (ручной сброс бюджета).
   */
  recoveryExhausted?: boolean
  /** Перечитать реестр после запуска ручного восстановления. */
  onRecoveryStarted?: () => void
  /** Остановить прогон. */
  onStop: () => void
  /** Запустить скрипт снова. */
  onRerun: (script: string) => void
  /** Удалить запись реестра. */
  onRemove: () => void
}

/**
 * Карточка фонового прогона — `PanelCard`: шапка (вид, имя, статус, бейдж
 * скрипта), сворачиваемые подробности (строки-поля и итог прогона) и действия
 * внизу справа.
 */
function RunCard({
  run,
  now,
  busy,
  readOnly = false,
  sessionName,
  onOutput,
  onOpenSession,
  onResume,
  recoveryExhausted = false,
  onRecoveryStarted,
  onStop,
  onRerun,
  onRemove,
}: RunCardProps) {
  const { t, locale } = useI18n()
  // ADR-149: ручной повтор восстановления дочерней сессии прогона. Хук — на
  // карточку (своя сессия и своё состояние загрузки); запрос уходит только
  // по клику — карточка без `recoveryExhausted` его не делает.
  const recovery = useRecoveryRetry(run.childSessionId ?? '', onRecoveryStarted)
  const isRunning = run.status === 'running'
  const script = scriptName(run)
  const uptimeMs = runUptimeMs(run, now)
  const testId = `processes-item-${run.id}`

  const fields: PanelCardField[] = []
  if (run.kind === 'process' && run.cwd) {
    fields.push({ label: t('processes.row.cwd'), value: run.cwd, mono: true })
  }
  if (run.kind === 'subagent' && run.agentRole) {
    fields.push({ label: t('processes.row.agent'), value: run.agentRole })
  }
  fields.push({ label: t('processes.row.session'), value: sessionName, mono: true })
  if (uptimeMs !== undefined) {
    fields.push({ label: t('processes.row.uptime'), value: formatDuration(uptimeMs) })
  }
  if (!isRunning && run.finishedAt) {
    fields.push({
      label: t('processes.row.finished'),
      value: formatDateTime(run.finishedAt, locale),
    })
  }
  if (!isRunning && run.exitCode !== undefined) {
    fields.push({ label: t('processes.row.exitCode'), value: String(run.exitCode), mono: true })
  }
  if (!isRunning && run.signal) {
    fields.push({ label: t('processes.row.signal'), value: run.signal, mono: true })
  }

  // Итог прогона — сворачиваемый блок и у саб-агента, и у процесса: результат
  // саб-агента — ответ дочерней сессии, у процесса — хвост лога: оба бывают
  // длинными и растягивали карточку. Высота содержимого ограничена прокруткой.
  const details: PanelCardDetails[] = [{ fields, testId: `${testId}-details` }]
  if (run.summary) {
    details.push({
      label: t('processes.summary.title'),
      testId: `processes-summary-${run.id}`,
      content: (
        <div className="mt-1 max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">
          {run.summary}
        </div>
      ),
    })
  }

  const badges: PanelCardBadge[] = []
  if (script) {
    badges.push({
      label: t('scripts.process.badge', { name: script }),
      tone: 'caution',
      testId: `processes-script-${run.id}`,
    })
  }

  const actions: PanelCardAction[] = []
  if (isRunning) {
    actions.push({
      key: 'stop',
      icon: 'stop',
      label: t('processes.action.stop'),
      onClick: onStop,
      disabled: busy || readOnly,
      testId: `processes-stop-${run.id}`,
    })
  }
  if (run.kind === 'subagent' && run.childSessionId && onOpenSession) {
    actions.push({
      key: 'open',
      icon: 'arrow-right-s',
      label: t('processes.action.openSession'),
      onClick: onOpenSession,
      testId: `processes-open-${run.id}`,
    })
  }
  if (onResume) {
    actions.push({
      key: 'resume',
      icon: 'refresh',
      label: t('processes.resumeLost'),
      onClick: onResume,
      disabled: busy || readOnly,
      testId: `processes-resume-${run.id}`,
    })
  }
  if (recoveryExhausted && run.childSessionId) {
    actions.push({
      key: 'recovery-retry',
      icon: 'play',
      label: t('chat.recovery.retry'),
      onClick: () => {
        if (readOnly) return
        void recovery.retry()
      },
      disabled: busy || readOnly || recovery.retrying,
      testId: `processes-recovery-retry-${run.id}`,
    })
  }
  if (run.kind === 'process' && onOutput) {
    actions.push({
      key: 'output',
      icon: 'eye',
      label: t('processes.action.output'),
      onClick: onOutput,
      testId: `processes-output-${run.id}`,
    })
  }
  if (script && run.sessionId) {
    actions.push({
      key: 'rerun',
      icon: 'refresh',
      label: t('scripts.process.rerun'),
      onClick: () => onRerun(script),
      disabled: busy || readOnly,
      testId: `processes-rerun-${run.id}`,
    })
  }
  if (!isRunning) {
    actions.push({
      key: 'remove',
      icon: 'delete-bin',
      label: t('processes.action.remove'),
      onClick: onRemove,
      disabled: busy || readOnly,
      destructive: true,
      testId: `processes-remove-${run.id}`,
    })
  }

  return (
    <PanelCard
      testId={testId}
      dataAttributes={{ 'data-kind': run.kind, 'data-status': run.status }}
      icon={kindIcon(run.kind)}
      title={runTitle(run)}
      status={{
        label: t(`processes.status.${run.status}`),
        tone: RUN_STATUS_TONE[run.status] ?? 'muted',
        testId: `processes-status-${run.id}`,
        icon: isRunning ? (
          <Icon name="loader-2" className="mr-1 inline size-3 animate-spin" />
        ) : undefined,
      }}
      badges={badges}
      details={details}
      actions={actions}
    />
  )
}
