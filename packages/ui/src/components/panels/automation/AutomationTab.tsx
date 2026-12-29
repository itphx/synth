import { useCallback, useEffect, useMemo, useState } from 'react'
// `flushSync` — чтобы цикл догрузки кита пагинации увидел новую длину списка в
// props (стор обновляется вне React; см. `loadNextTimerPage`).
import { flushSync } from 'react-dom'

import type { Schedule, Timer } from '@itphx/synth-shared/types'
import { synthApi } from '@/lib/api/synthApi'
import { useI18n, type I18nKey } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { confirm } from '@/lib/confirm'
import { formatDateTime } from '@/lib/formatDate'
import { formatDuration } from '@/lib/formatStats'
import { formatRemaining } from '@/lib/formatDuration'
import {
  PanelAddButton,
  PanelChip,
  PanelChipGroup,
  PanelFilterRow,
  PanelFilters,
  PanelToggleRow,
} from '@/components/ui/PanelControls'
import { ArchiveReadOnlyBanner } from '@/components/ui/ArchiveReadOnlyBanner'
import { isArchived } from '@/lib/archive'
import { useActiveProject } from '@/hooks/useActiveProject'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import {
  timersQueryKey,
  useTimersStore,
  type TimersLoadOptions,
  type TimersPageMeta,
} from '@/stores/timersStore'
import { useUIStore } from '@/stores/useUIStore'
import { PanelTab } from '../PanelTab'
import { usePanelTabActive } from '../panelTabActive'
import { PanelListFooter } from '../PanelListFooter'
import { PanelSection, PanelSectionEmpty } from '../PanelSection'
import { AutomationCard, type AutomationCardAction, type AutomationCardField } from './AutomationCard'
import {
  AutomationHistory,
  type AutomationHistoryEntry,
  type AutomationHistoryPage,
  type AutomationHistoryPageRequest,
} from './AutomationHistory'
import { ScheduleEditorDialog, type ScheduleEditorDraft } from './ScheduleEditorDialog'
import { TimerEditorDialog } from './TimerEditorDialog'
import { scheduleToInput } from './scheduleForm'

/**
 * Вкладка «Автоматизация» правой панели (PROP-141, этап 7b).
 *
 * Единый реестр автоматизации проекта: **расписания** (ADR-051 — агент
 * запускается по cron/интервалу), **таймеры** и **будильники** (PROP-141 —
 * отложенный возврат к работе). Эталон формы — вкладка «Процессы».
 *
 * **Скоуп показа** — текущий контекст, как в «Процессах»:
 * - есть сессия → по умолчанию только её автоматизации; тумблер «Весь
 *   проект» расширяет выборку до всех сессий проекта;
 * - сессии нет (выделенный проект) → всегда проект, тумблер скрыт;
 * - нет ни проекта, ни сессии → пустое состояние.
 *
 * Источники данных: расписания — `GET /schedules` (фильтр скоупа уходит на
 * сервер), таймеры/будильники — `GET /timers` + live-события `timer.*`
 * (стор `timersStore`). Списки перечитываются каждые 5 с, пока вкладка
 * активна; обратный отсчёт тикает раз в секунду.
 */

/** Период перечитывания списков, мс (вкладка активна). */
const LIST_REFRESH_MS = 5000
/** Тикер обратного отсчёта — раз в секунду. */
const COUNTDOWN_TICK_MS = 1000
/** Потолок комментария в карточке (символов). */
const COMMENT_MAX = 160

/** Фильтр вида автоматизации. */
type KindFilter = 'all' | 'schedule' | 'timer' | 'alarm'
/** Фильтр состояния (по умолчанию — «все», чип не нажат). */
type StatusFilter = 'all' | 'active' | 'paused' | 'error'
/** Скоуп показа. */
type AutomationScope = 'session' | 'project' | 'none'

const KIND_FILTERS: KindFilter[] = ['all', 'schedule', 'timer', 'alarm']
const STATUS_FILTERS: StatusFilter[] = ['active', 'paused', 'error']

/**
 * Ключи подписей фильтра вида.
 *
 * Значения `KindFilter` — единственное число (`schedule`), а ключи i18n —
 * множественное (`automation.filter.schedules`): раньше подставлялся
 * `automation.filter.${filter}`, и чипы показывали сырые ключи.
 */
const KIND_FILTER_LABELS: Record<KindFilter, I18nKey> = {
  all: 'automation.filter.all',
  schedule: 'automation.filter.schedules',
  timer: 'automation.filter.timers',
  alarm: 'automation.filter.alarms',
}

/** Усечение длинного комментария (неполная запись из live-события — пустая строка). */
function truncate(text: string | undefined, max = COMMENT_MAX): string {
  const value = text ?? ''
  if (value.length <= max) return value
  return `${value.slice(0, max - 1)}…`
}

/**
 * Вкладка «Автоматизация»: расписания, таймеры и будильники проекта.
 */
export const AutomationTab: React.FC = () => {
  const { t, locale } = useI18n()
  const { notify } = useNotification()
  // Вкладка видима: скрытая (посещённая ранее) не опрашивает сервер.
  const tabActive = usePanelTabActive()

  // Скоуп: сессия активного контекста и её проект.
  const { projectId, sessionId } = useActiveProject()

  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [wholeProject, setWholeProject] = useState(false)

  const [schedules, setSchedules] = useState<Schedule[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  // Раскрытые блоки истории (по id автоматизации).
  const [openHistory, setOpenHistory] = useState<string[]>([])

  // Диалоги редактора.
  const [scheduleDialog, setScheduleDialog] = useState<{
    open: boolean
    schedule: Schedule | null
    draft: ScheduleEditorDraft | null
  }>({ open: false, schedule: null, draft: null })
  const [timerDialog, setTimerDialog] = useState<{
    open: boolean
    kind: 'timer' | 'alarm'
    timer: Timer | null
  }>({ open: false, kind: 'timer', timer: null })

  const sessions = useSessionsStore((s) => s.sessions)
  const projects = useProjectsStore((s) => s.projects)
  const sessionNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const session of sessions) map.set(session.id, session.name || session.id)
    return map
  }, [sessions])

  const timersById = useTimersStore((s) => s.byId)
  const timersOrder = useTimersStore((s) => s.order)
  const timersPageMeta = useTimersStore((s) => s.pageMeta)
  const loadTimers = useTimersStore((s) => s.load)
  const loadMoreTimers = useTimersStore((s) => s.loadMore)
  const upsertTimer = useTimersStore((s) => s.upsert)
  const removeTimer = useTimersStore((s) => s.remove)

  // Deep-link из вкладки «Память» (ADR-101): черновик расписания.
  const scheduleDraft = useUIStore((s) => s.scheduleDraft)
  const setScheduleDraft = useUIStore((s) => s.setScheduleDraft)

  /**
   * Скоуп показа: сессия (по умолчанию) или весь её проект.
   *
   * Тумблер «Весь проект» есть только у сессии; без сессии (выделенный
   * проект, файловая вкладка) скоуп всегда проектный, переключатель скрыт.
   */
  const scope: AutomationScope = useMemo(() => {
    if (!sessionId && !projectId) return 'none'
    if (sessionId && !wholeProject) return 'session'
    return projectId ? 'project' : 'session'
  }, [projectId, sessionId, wholeProject])

  // PROP-154: архивная сессия/проект — вкладка только для чтения (единый
  // предикат `lib/archive`). Баннер — про сущность контекста панели.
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

  /** Загрузка расписаний — фильтр скоупа уходит на сервер. */
  const loadSchedules = useCallback(async () => {
    if (scope === 'none') {
      setSchedules([])
      return
    }
    try {
      const { schedules: list } = await synthApi.getSchedules(
        scope === 'session' && sessionId
          ? { sessionId }
          : projectId
            ? { projectId }
            : undefined,
      )
      setSchedules(list)
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : t('common.error'))
    }
  }, [projectId, scope, sessionId, t])

  /** Параметры выборки таймеров скоупа (без вида — его добавляет каждая секция). */
  const timerScopeOptions = useMemo<TimersLoadOptions | null>(() => {
    if (scope === 'session' && sessionId) return { sessionId }
    if (scope === 'project' && projectId) return { projectId }
    return null
  }, [projectId, scope, sessionId])

  /** Загрузка таймеров/будильников — фильтр скоупа и вид уходят на сервер. */
  const refreshTimers = useCallback(async () => {
    if (!timerScopeOptions) return
    // Вид уходит на сервер: секции «Таймеры» и «Будильники» пагинируются
    // независимо — страницы каждой идут по своей выборке (иначе одна секция
    // «съедала» бы страницы другой и список обрезался бы молча).
    await Promise.all([
      loadTimers({ ...timerScopeOptions, kind: 'timer' }),
      loadTimers({ ...timerScopeOptions, kind: 'alarm' }),
    ])
  }, [loadTimers, timerScopeOptions])

  // Списки: первичная загрузка + перечитывание раз в 5 с, пока вкладка активна.
  // Скрытая вкладка не опрашивает сервер; при возврате опрос возобновляется.
  useEffect(() => {
    if (!tabActive) return
    let disposed = false
    const refresh = async () => {
      await Promise.all([loadSchedules(), refreshTimers()])
      if (!disposed) setLoading(false)
    }
    void refresh()
    const timer = setInterval(() => {
      void refresh()
    }, LIST_REFRESH_MS)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [loadSchedules, refreshTimers, tabActive])

  // Тикер обратного отсчёта.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  // Deep-link из вкладки «Память»: открыть редактор с предзаполненной формой.
  // В архиве редактор не открываем (черновик гасим, чтобы не всплыл позже).
  useEffect(() => {
    if (!scheduleDraft) return
    if (!readOnly) setScheduleDialog({ open: true, schedule: null, draft: scheduleDraft })
    setScheduleDraft(null)
  }, [readOnly, scheduleDraft, setScheduleDraft])

  /** Таймеры/будильники в текущем скоупе (реестр общий — фильтр здесь). */
  const scopedTimers = useMemo(() => {
    const all = timersOrder
      .map((id) => timersById[id])
      .filter((timer): timer is Timer => !!timer)
    if (scope === 'session') return all.filter((timer) => timer.sessionId === sessionId)
    if (scope === 'project') return all.filter((timer) => timer.projectId === projectId)
    return []
  }, [timersById, timersOrder, scope, sessionId, projectId])

  const timerRecords = useMemo(
    () => scopedTimers.filter((timer) => timer.kind === 'timer'),
    [scopedTimers],
  )
  const alarmRecords = useMemo(
    () => scopedTimers.filter((timer) => timer.kind === 'alarm'),
    [scopedTimers],
  )

  /** Проходит ли запись через фильтр состояния. */
  const matchStatus = useCallback(
    (state: { active: boolean; paused: boolean; error: boolean }) => {
      if (statusFilter === 'all') return true
      if (statusFilter === 'active') return state.active
      if (statusFilter === 'paused') return state.paused
      return state.error
    },
    [statusFilter],
  )

  const visibleSchedules = useMemo(
    () =>
      (schedules ?? []).filter((schedule) =>
        matchStatus({
          active: schedule.enabled,
          paused: !schedule.enabled,
          error: schedule.lastStatus === 'error' || !!schedule.lastError,
        }),
      ),
    [matchStatus, schedules],
  )
  const visibleTimers = useMemo(
    () =>
      timerRecords.filter((timer) =>
        matchStatus({
          active: timer.status === 'active',
          paused: timer.status === 'paused',
          error: !!timer.lastError,
        }),
      ),
    [matchStatus, timerRecords],
  )
  const visibleAlarms = useMemo(
    () =>
      alarmRecords.filter((timer) =>
        matchStatus({
          active: timer.status === 'active',
          paused: timer.status === 'paused',
          error: !!timer.lastError,
        }),
      ),
    [matchStatus, alarmRecords],
  )

  /** Цель расписания (сессия/проект/пайплайн) — человекочитаемая строка. */
  const scheduleTargetLabel = useCallback(
    (schedule: Schedule): string => {
      const target = schedule.target
      if (target.mode === 'ephemeral') {
        const parts = [t('rightPanel.scheduler.target.ephemeral')]
        if (target.agentTemplate) {
          parts.push(`${t('rightPanel.scheduler.field.agent')}: ${target.agentTemplate}`)
        }
        if (target.project) {
          parts.push(`${t('rightPanel.scheduler.field.project')}: ${target.project}`)
        }
        return parts.join(' · ')
      }
      if (target.mode === 'pipeline') {
        return `${t('rightPanel.scheduler.target.pipelineRun')}: ${target.projectId} / ${target.pipelineId}`
      }
      const label =
        target.mode === 'queue'
          ? t('rightPanel.scheduler.target.queue')
          : t('rightPanel.scheduler.target.bound')
      return `${label}: ${sessionNames.get(target.sessionId) ?? target.sessionId}`
    },
    [sessionNames, t],
  )

  /** Триггер таймера/будильника — человекочитаемая строка. */
  const timerTriggerLabel = useCallback(
    (timer: Timer): string => {
      // Запись из live-события (`timer.created`/`fired`) приходит **без**
      // `repeat` и `comment` (пользовательский текст в события не попадает),
      // поэтому повтор может быть ещё неизвестен до ближайшего опроса.
      const repeat = timer.repeat
      if (repeat?.mode === 'every') {
        return t('automation.trigger.everyMin', {
          minutes: String(Math.max(1, Math.round(repeat.everySec / 60))),
        })
      }
      if (repeat?.mode === 'daily') {
        return t('automation.trigger.dailyAt', { time: repeat.time })
      }
      if (timer.kind === 'alarm') {
        return t('automation.trigger.at', { time: formatDateTime(timer.firesAt, locale) })
      }
      // Одноразовый таймер: задержка восстанавливается из createdAt→firesAt.
      const created = Date.parse(timer.createdAt)
      const fires = Date.parse(timer.firesAt)
      const minutes = Number.isFinite(created) && Number.isFinite(fires)
        ? Math.max(1, Math.round((fires - created) / 60_000))
        : 0
      return t('automation.trigger.in', { minutes: String(minutes) })
    },
    [locale, t],
  )

  /** Остаток до ближайшего срабатывания (тикер раз в секунду). */
  const remainingLabel = useCallback(
    (timer: Timer): string | undefined => {
      if (timer.status !== 'active') return undefined
      const fires = Date.parse(timer.firesAt)
      if (!Number.isFinite(fires)) return undefined
      return formatRemaining(fires - now)
    },
    [now],
  )

  /** Переключить раскрытие истории автоматизации. */
  const toggleHistory = useCallback((id: string) => {
    setOpenHistory((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]))
  }, [])

  /** Открыть редактор расписания (в архиве — не открывать). */
  const openScheduleEditor = useCallback(
    (schedule: Schedule | null, draft: ScheduleEditorDraft | null = null) => {
      if (readOnly) return
      setScheduleDialog({ open: true, schedule, draft })
    },
    [readOnly],
  )

  /** Открыть редактор таймера/будильника (в архиве — не открывать). */
  const openTimerEditor = useCallback(
    (kind: 'timer' | 'alarm', timer: Timer | null) => {
      if (readOnly) return
      setTimerDialog({ open: true, kind, timer })
    },
    [readOnly],
  )

  /** Общий обработчик ошибки мутации. */
  const reportError = useCallback(
    (key: string, error: unknown) => {
      notify({
        text: t(key, { error: error instanceof Error ? error.message : t('common.error') }),
        type: 'error',
        category: 'error',
      })
    },
    [notify, t],
  )

  /** Включение/выключение расписания. */
  const handleToggleSchedule = useCallback(
    async (schedule: Schedule) => {
      if (readOnly) return
      setBusy(schedule.id)
      try {
        await synthApi.updateSchedule(schedule.id, {
          ...scheduleToInput(schedule),
          enabled: !schedule.enabled,
        })
        await loadSchedules()
      } catch (err) {
        reportError('automation.toggleError', err)
      } finally {
        setBusy(null)
      }
    },
    [loadSchedules, readOnly, reportError],
  )

  /** Принудительный запуск расписания. */
  const handleRunSchedule = useCallback(
    async (schedule: Schedule) => {
      if (readOnly) return
      setBusy(schedule.id)
      try {
        await synthApi.runSchedule(schedule.id)
        await loadSchedules()
        notify({ text: t('automation.runSuccess'), type: 'success', category: 'system' })
      } catch (err) {
        reportError('automation.runError', err)
      } finally {
        setBusy(null)
      }
    },
    [loadSchedules, notify, readOnly, reportError, t],
  )

  /** Удаление расписания. */
  const handleDeleteSchedule = useCallback(
    async (schedule: Schedule) => {
      if (readOnly) return
      const ok = await confirm({
        title: t('automation.deleteTitle'),
        message: t('automation.deleteConfirm', { name: schedule.name }),
        confirmLabel: t('common.delete'),
        variant: 'danger',
        icon: 'delete-bin',
      })
      if (!ok) return
      setBusy(schedule.id)
      try {
        await synthApi.deleteSchedule(schedule.id)
        await loadSchedules()
        notify({ text: t('automation.deleted'), type: 'success', category: 'system' })
      } catch (err) {
        reportError('automation.deleteError', err)
      } finally {
        setBusy(null)
      }
    },
    [loadSchedules, notify, readOnly, reportError, t],
  )

  /** Остановить таймер/будильник: запись остаётся со статусом `cancelled`. */
  const handleStopTimer = useCallback(
    async (timer: Timer) => {
      if (readOnly) return
      setBusy(timer.id)
      try {
        const updated = await synthApi.stopTimer(timer.id)
        upsertTimer(updated)
        notify({ text: t('automation.stopped'), type: 'success', category: 'system' })
        await refreshTimers()
      } catch (err) {
        reportError('automation.stopError', err)
      } finally {
        setBusy(null)
      }
    },
    [notify, readOnly, refreshTimers, reportError, t, upsertTimer],
  )

  /** Удаление таймера или будильника. */
  const handleDeleteTimer = useCallback(
    async (timer: Timer) => {
      if (readOnly) return
      const ok = await confirm({
        title: t('automation.deleteTitle'),
        message: t('automation.deleteConfirm', { name: timer.name || timer.comment || timer.id }),
        confirmLabel: t('common.delete'),
        variant: 'danger',
        icon: 'delete-bin',
      })
      if (!ok) return
      setBusy(timer.id)
      try {
        await synthApi.removeTimer(timer.id)
        removeTimer(timer.id)
        notify({ text: t('automation.deleted'), type: 'success', category: 'system' })
        await refreshTimers()
      } catch (err) {
        reportError('automation.deleteError', err)
      } finally {
        setBusy(null)
      }
    },
    [notify, readOnly, refreshTimers, removeTimer, reportError, t],
  )

  /** История запусков расписания (Job-история, ADR-051). */
  const loadScheduleHistory = useCallback(
    async (
      scheduleId: string,
      _page: AutomationHistoryPageRequest,
    ): Promise<AutomationHistoryPage> => {
      // `GET /schedules/:id/jobs` страниц не отдаёт (ни `total`, ни
      // `next_offset`) — история расписания целиком в одном ответе, поэтому
      // пагинации у неё нет (`nextOffset: null`).
      const { jobs } = await synthApi.getScheduleJobs(scheduleId)
      const entries: AutomationHistoryEntry[] = jobs.map((job) => ({
        id: job.id,
        statusKey: job.status,
        statusLabel: t(`rightPanel.scheduler.status.${job.status}`),
        time: formatDateTime(job.finishedAt, locale),
        detail: `${t(`automation.history.trigger.${job.trigger}`)} · ${formatDuration(job.durationMs)}`,
        ...(job.error ? { error: job.error } : {}),
      }))
      return { entries, total: entries.length, nextOffset: null }
    },
    [locale, t],
  )

  /** История срабатываний таймера/будильника (постранично, ADR-118 §4). */
  const loadTimerHistory = useCallback(
    async (timerId: string, page: AutomationHistoryPageRequest): Promise<AutomationHistoryPage> => {
      const response = await synthApi.getTimerFirings(timerId, {
        offset: page.offset,
        limit: page.limit,
      })
      const entries: AutomationHistoryEntry[] = (response.firings ?? []).map((firing) => ({
        id: firing.id,
        statusKey: firing.outcome,
        statusLabel: t(`automation.history.outcome.${firing.outcome}`),
        time: formatDateTime(firing.firedAt, locale),
        detail: formatDateTime(firing.scheduledFor, locale),
      }))
      return {
        entries,
        total: response.total,
        nextOffset: response.next_offset,
      }
    },
    [locale, t],
  )

  /**
   * Догрузка страницы секции для кита пагинации.
   *
   * `flushSync` — чтобы `loaded` в props обновился до резолва промиса: цикл
   * догрузки хука читает props, а не состояние изнутри.
   */
  const loadNextTimerPage = useCallback(async () => {
    if (!timerScopeOptions) return
    await loadMoreTimers({ ...timerScopeOptions, kind: 'timer' })
    flushSync(() => undefined)
  }, [loadMoreTimers, timerScopeOptions])
  const loadNextAlarmPage = useCallback(async () => {
    if (!timerScopeOptions) return
    await loadMoreTimers({ ...timerScopeOptions, kind: 'alarm' })
    flushSync(() => undefined)
  }, [loadMoreTimers, timerScopeOptions])

  /** Страничные метаданные выборок таймеров и будильников скоупа. */
  const timerPage: TimersPageMeta | undefined = timerScopeOptions
    ? timersPageMeta?.[timersQueryKey({ ...timerScopeOptions, kind: 'timer' })]
    : undefined
  const alarmPage: TimersPageMeta | undefined = timerScopeOptions
    ? timersPageMeta?.[timersQueryKey({ ...timerScopeOptions, kind: 'alarm' })]
    : undefined

  const sectionResetKey = `${scope}|${sessionId ?? ''}|${projectId ?? ''}|${statusFilter}|${kindFilter}`

  // Секции пагинируются независимо: у каждой своя выборка (вид уходит на
  // сервер) и, значит, свой `total`/`nextOffset`. Пока включён клиентский
  // фильтр состояния, итог сервера к видимому списку не относится — передаём
  // `total: null` (кит рисует «все» без числа).
  const timersPagination = usePanelPagination({
    total: statusFilter === 'all' ? (timerPage?.total ?? null) : null,
    loaded: visibleTimers.length,
    hasMorePages: timerPage !== undefined && timerPage.nextOffset !== null,
    loadPage: loadNextTimerPage,
    resetKey: sectionResetKey,
  })
  const alarmsPagination = usePanelPagination({
    total: statusFilter === 'all' ? (alarmPage?.total ?? null) : null,
    loaded: visibleAlarms.length,
    hasMorePages: alarmPage !== undefined && alarmPage.nextOffset !== null,
    loadPage: loadNextAlarmPage,
    resetKey: sectionResetKey,
  })

  /**
   * Счётчик секции: серверный итог выборки — но не меньше уже показанного
   * (живое событие могло добавить запись до ближайшего опроса). При клиентском
   * фильтре состояния итог сервера не про этот список — считаем видимые.
   */
  const sectionCount = (page: TimersPageMeta | undefined, loaded: number): string =>
    String(statusFilter === 'all' && page ? Math.max(page.total, loaded) : loaded)

  // Без сессии и проекта показывать нечего.
  if (scope === 'none') {
    return (
      <PanelTab>
        <PanelSectionEmpty
          icon="calendar-schedule"
          title={t('automation.empty.noContext')}
          hint={t('automation.empty.noContextHint')}
          testId="automation-no-context"
        />
      </PanelTab>
    )
  }

  /** Действия карточки расписания. */
  const scheduleActions = (schedule: Schedule): AutomationCardAction[] => [
    {
      key: 'toggle',
      icon: schedule.enabled ? 'stop' : 'play',
      label: t(schedule.enabled ? 'automation.action.disable' : 'automation.action.enable'),
      onClick: () => void handleToggleSchedule(schedule),
      disabled: readOnly || busy === schedule.id,
    },
    {
      key: 'run',
      icon: 'rocket',
      label: t('automation.action.runNow'),
      onClick: () => void handleRunSchedule(schedule),
      disabled: readOnly || busy === schedule.id,
    },
    {
      key: 'edit',
      icon: 'edit-2',
      label: t('automation.action.edit'),
      onClick: () => openScheduleEditor(schedule),
      disabled: readOnly,
    },
    {
      key: 'history',
      icon: 'time',
      label: t('automation.action.history'),
      onClick: () => toggleHistory(schedule.id),
    },
    {
      key: 'delete',
      icon: 'delete-bin',
      label: t('automation.action.delete'),
      onClick: () => void handleDeleteSchedule(schedule),
      disabled: readOnly || busy === schedule.id,
      destructive: true,
    },
  ]

  /** Действия карточки таймера/будильника. */
  const timerActions = (timer: Timer): AutomationCardAction[] => [
    ...(timer.status === 'active' || timer.status === 'paused'
      ? [{
          key: 'stop',
          icon: 'stop' as const,
          label: t('automation.action.stop'),
          onClick: () => void handleStopTimer(timer),
          disabled: readOnly || busy === timer.id,
        }]
      : []),
    {
      key: 'edit',
      icon: 'edit-2',
      label: t('automation.action.edit'),
      onClick: () => openTimerEditor(timer.kind, timer),
      disabled: readOnly,
    },
    {
      key: 'history',
      icon: 'time',
      label: t('automation.action.history'),
      onClick: () => toggleHistory(timer.id),
    },
    {
      key: 'delete',
      icon: 'delete-bin',
      label: t('automation.action.delete'),
      onClick: () => void handleDeleteTimer(timer),
      disabled: readOnly || busy === timer.id,
      destructive: true,
    },
  ]

  /** Секция «Расписания». */
  const schedulesSection = (kindFilter === 'all' || kindFilter === 'schedule') && (
    <PanelSection
      title={t('automation.section.schedules')}
      count={String(visibleSchedules.length)}
      testId="automation-section-schedule"
      actions={
        <PanelAddButton
          label={t('automation.action.addSchedule')}
          onClick={() => openScheduleEditor(null)}
          disabled={readOnly}
          testId="automation-add-schedule"
        />
      }
    >
      {visibleSchedules.length === 0 ? (
        <PanelSectionEmpty
          icon="calendar-schedule"
          title={t('automation.empty.schedules')}
          hint={t('automation.empty.schedulesHint')}
          testId="automation-empty-schedule"
        />
      ) : (
        <ul className="space-y-2 min-w-0" data-testid="automation-list-schedule">
          {visibleSchedules.map((schedule) => {
            const fields: AutomationCardField[] = [
              { label: t('automation.row.target'), value: scheduleTargetLabel(schedule) },
              {
                label: t('automation.row.trigger'),
                value: schedule.every
                  ? `${t('automation.trigger.every')} ${schedule.every}`
                  : `${t('automation.trigger.cron')} ${schedule.cron ?? ''}`,
                mono: !schedule.every,
              },
              {
                label: t('automation.row.nextRun'),
                value: formatDateTime(schedule.nextRunAt, locale),
              },
              {
                label: t('automation.row.lastRun'),
                value: formatDateTime(schedule.lastRunAt, locale),
              },
            ]
            return (
              <AutomationCard
                key={schedule.id}
                testId={`automation-item-${schedule.id}`}
                icon="calendar-schedule"
                name={schedule.name}
                statusKey={schedule.enabled ? 'active' : 'disabled'}
                statusLabel={t(
                  schedule.enabled ? 'automation.status.enabled' : 'automation.status.disabled',
                )}
                fields={fields}
                {...(schedule.prompt ? { comment: truncate(schedule.prompt) } : {})}
                {...(schedule.lastError ? { error: schedule.lastError } : {})}
                actions={scheduleActions(schedule)}
              >
                <AutomationHistory
                  testId={`automation-history-${schedule.id}`}
                  open={openHistory.includes(schedule.id)}
                  onToggle={() => toggleHistory(schedule.id)}
                  load={(page) => loadScheduleHistory(schedule.id, page)}
                />
              </AutomationCard>
            )
          })}
        </ul>
      )}
    </PanelSection>
  )

  /** Секция «Таймеры». */
  const timersSection = (kindFilter === 'all' || kindFilter === 'timer') && (
    <PanelSection
      title={t('automation.section.timers')}
      count={sectionCount(timerPage, visibleTimers.length)}
      testId="automation-section-timer"
      actions={
        <PanelAddButton
          label={t('automation.action.addTimer')}
          onClick={() => openTimerEditor('timer', null)}
          disabled={readOnly}
          testId="automation-add-timer"
        />
      }
    >
      {visibleTimers.length === 0 ? (
        <PanelSectionEmpty
          icon="time"
          title={t('automation.empty.timers')}
          hint={t('automation.empty.timersHint')}
          testId="automation-empty-timer"
        />
      ) : (
        <ul className="space-y-2 min-w-0" data-testid="automation-list-timer">
          {visibleTimers.slice(0, timersPagination.shown).map((timer) => {
            const fields: AutomationCardField[] = [
              {
                label: t('automation.row.target'),
                value: sessionNames.get(timer.sessionId) ?? timer.sessionId,
              },
              { label: t('automation.row.trigger'), value: timerTriggerLabel(timer) },
              {
                label: t('automation.row.nextRun'),
                value: formatDateTime(timer.firesAt, locale),
              },
            ]
            const remaining = remainingLabel(timer)
            if (remaining) {
              fields.push({ label: t('automation.row.remaining'), value: remaining, mono: true })
            }
            if (timer.firedAt) {
              fields.push({
                label: t('automation.row.lastRun'),
                value: formatDateTime(timer.firedAt, locale),
              })
            }
            return (
              <AutomationCard
                key={timer.id}
                testId={`automation-item-${timer.id}`}
                icon="time"
                name={timer.name || truncate(timer.comment ?? timer.id, 60)}
                statusKey={timer.status}
                statusLabel={t(`automation.status.${timer.status}`)}
                fields={fields}
                {...(timer.name && timer.comment ? { comment: truncate(timer.comment) } : {})}
                {...(timer.lastError ? { error: timer.lastError } : {})}
                actions={timerActions(timer)}
              >
                <AutomationHistory
                  testId={`automation-history-${timer.id}`}
                  paginationTestId="automation-firings"
                  open={openHistory.includes(timer.id)}
                  onToggle={() => toggleHistory(timer.id)}
                  load={(page) => loadTimerHistory(timer.id, page)}
                />
              </AutomationCard>
            )
          })}
        </ul>
      )}
      <PanelListFooter pagination={timersPagination} testId="automation-timers" />
    </PanelSection>
  )

  /** Секция «Будильники». */
  const alarmsSection = (kindFilter === 'all' || kindFilter === 'alarm') && (
    <PanelSection
      title={t('automation.section.alarms')}
      count={sectionCount(alarmPage, visibleAlarms.length)}
      testId="automation-section-alarm"
      actions={
        <PanelAddButton
          label={t('automation.action.addAlarm')}
          onClick={() => openTimerEditor('alarm', null)}
          disabled={readOnly}
          testId="automation-add-alarm"
        />
      }
    >
      {visibleAlarms.length === 0 ? (
        <PanelSectionEmpty
          icon="alarm"
          title={t('automation.empty.alarms')}
          hint={t('automation.empty.alarmsHint')}
          testId="automation-empty-alarm"
        />
      ) : (
        <ul className="space-y-2 min-w-0" data-testid="automation-list-alarm">
          {visibleAlarms.slice(0, alarmsPagination.shown).map((timer) => {
            const fields: AutomationCardField[] = [
              {
                label: t('automation.row.target'),
                value: sessionNames.get(timer.sessionId) ?? timer.sessionId,
              },
              { label: t('automation.row.trigger'), value: timerTriggerLabel(timer) },
              {
                label: t('automation.row.nextRun'),
                value: formatDateTime(timer.firesAt, locale),
              },
            ]
            const remaining = remainingLabel(timer)
            if (remaining) {
              fields.push({ label: t('automation.row.remaining'), value: remaining, mono: true })
            }
            if (timer.firedAt) {
              fields.push({
                label: t('automation.row.lastRun'),
                value: formatDateTime(timer.firedAt, locale),
              })
            }
            return (
              <AutomationCard
                key={timer.id}
                testId={`automation-item-${timer.id}`}
                icon="alarm"
                name={timer.name || truncate(timer.comment ?? timer.id, 60)}
                statusKey={timer.status}
                statusLabel={t(`automation.status.${timer.status}`)}
                fields={fields}
                {...(timer.name && timer.comment ? { comment: truncate(timer.comment) } : {})}
                {...(timer.lastError ? { error: timer.lastError } : {})}
                actions={timerActions(timer)}
              >
                <AutomationHistory
                  testId={`automation-history-${timer.id}`}
                  paginationTestId="automation-firings"
                  open={openHistory.includes(timer.id)}
                  onToggle={() => toggleHistory(timer.id)}
                  load={(page) => loadTimerHistory(timer.id, page)}
                />
              </AutomationCard>
            )
          })}
        </ul>
      )}
      <PanelListFooter pagination={alarmsPagination} testId="automation-alarms" />
    </PanelSection>
  )

  return (
    <PanelTab loading={loading && schedules === null}>
      {archiveKind && <ArchiveReadOnlyBanner kind={archiveKind} />}
      {/* Фильтры вида + состояния и переключатель скоупа. */}
      <PanelFilters testId="automation-filters">
        <PanelFilterRow>
          <PanelChipGroup
            ariaLabel={t('automation.filter.title')}
            testId="automation-kind-filter"
          >
            {KIND_FILTERS.map((filter) => (
              <PanelChip
                key={filter}
                active={kindFilter === filter}
                onClick={() => setKindFilter(filter)}
                testId={`automation-filter-${filter}`}
              >
                {t(KIND_FILTER_LABELS[filter])}
              </PanelChip>
            ))}
          </PanelChipGroup>

          {/* Тумблер есть только у сессии проекта: без сессии скоуп всегда
              проектный, а без проекта расширять выборку нечем. */}
          {sessionId && projectId && (
            <PanelToggleRow
              label={t('automation.filter.wholeProject')}
              enabled={wholeProject}
              onToggle={() => setWholeProject((value) => !value)}
              ariaLabel={t('automation.filter.wholeProject')}
              testId="automation-whole-project"
            />
          )}
        </PanelFilterRow>

        <PanelFilterRow>
          <PanelChipGroup
            ariaLabel={t('automation.filter.title')}
            testId="automation-status-filter"
          >
            {STATUS_FILTERS.map((filter) => (
              <PanelChip
                key={filter}
                active={statusFilter === filter}
                onClick={() =>
                  setStatusFilter((current) => (current === filter ? 'all' : filter))
                }
                testId={`automation-status-${filter}`}
              >
                {t(`automation.filter.${filter}`)}
              </PanelChip>
            ))}
          </PanelChipGroup>
        </PanelFilterRow>
      </PanelFilters>

      {loadError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
          data-testid="automation-error"
        >
          {t('automation.loadError', { error: loadError })}
        </div>
      )}

      {schedulesSection}
      {timersSection}
      {alarmsSection}

      {/* PROP-154: в архиве редакторы не открываются и не рендерятся. */}
      {!readOnly && scheduleDialog.open && (
        <ScheduleEditorDialog
          open
          schedule={scheduleDialog.schedule}
          draft={scheduleDialog.draft}
          defaultSessionId={sessionId}
          defaultProjectId={projectId}
          onClose={() => setScheduleDialog({ open: false, schedule: null, draft: null })}
          onSaved={() => void loadSchedules()}
        />
      )}
      {!readOnly && timerDialog.open && (
        <TimerEditorDialog
          open
          kind={timerDialog.kind}
          timer={timerDialog.timer}
          defaultSessionId={sessionId}
          defaultProjectId={projectId}
          onClose={() => setTimerDialog({ open: false, kind: 'timer', timer: null })}
          onSaved={(timer) => {
            upsertTimer(timer)
            void refreshTimers()
          }}
        />
      )}
    </PanelTab>
  )
}
