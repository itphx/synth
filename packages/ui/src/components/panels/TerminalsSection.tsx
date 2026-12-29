// TerminalsSection: карточки терминалов во вкладке «Процессы»
// правой панели (PROP-132, Ф4б).
//
// Источник истины — серверный список `GET /terminals?project_id=<активный
// проект>&include_exited=true` (завершённые терминалы — в т.ч. восстановленные
// после рестарта ядра — тоже видны); live-обновление — события `terminal.*`
// (реестр терминалов) плюс перечитывание раз в 5 с, пока секция открыта
// (как список фоновых прогонов).
//
// Карточка: оболочка, каталог (сокращённый), статус, привязанная сессия,
// «Время работы», бейдж «только просмотр» (`can_write=false`) и действия
// «Открыть» / «Остановить» (DELETE — с подтверждением).
//
// **Средний клик по карточке** закрывает терминал: завершённый — сразу,
// живой — после пробы переднего плана (`GET /terminals/:id/foreground`):
// в фокусе оболочка → закрываем, в фокусе обычная команда → не закрываем
// (тост), факт неизвестен → спрашиваем человека.

import React, { useCallback, useEffect, useMemo, useState } from 'react'
// `flushSync` — чтобы цикл догрузки кита пагинации увидел новую длину списка в
// props: стор обновляется вне React, а без синхронного коммита хук читает
// старую длину и клик «ещё» не добавил бы строк (см. `loadNextPage`).
import { flushSync } from 'react-dom'

import { synthApi } from '@/lib/api/synthApi'
import type { TerminalForeground, TerminalListOptions } from '@/lib/api/synthApi'
import { confirm } from '@/lib/confirm'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { formatDuration } from '@/lib/formatStats'
import { openTerminalTab } from '@/lib/terminalTabs'
import { shortenPath } from '@/lib/terminalContext'
import {
  PanelCard,
  type PanelCardAction,
  type PanelCardBadge,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'
import { PanelAddButton } from '@/components/ui/PanelControls'
import { useNotification } from '@/hooks/useNotification'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { useSessionsStore } from '@/stores/sessionsStore'
import { terminalsQueryKey, useTerminalsStore } from '@/stores/terminalsStore'
import { useUIStore } from '@/stores/useUIStore'
import { PanelListFooter } from './PanelListFooter'
import { PanelSection, PanelSectionEmpty } from './PanelSection'

/** Период перечитывания списка терминалов, мс (секция открыта). */
const LIST_REFRESH_MS = 5000
/** Тикер «время работы» — раз в секунду. */
const ELAPSED_TICK_MS = 1000

/** Тон бейджа статуса терминала. */
const TERMINAL_STATUS_TONE: Record<string, PanelCardTone> = {
  starting: 'primary',
  running: 'success',
  exited: 'muted',
}

/**
 * Время работы терминала: живой — от создания до «сейчас», завершённый —
 * от создания до последней активности.
 */
function terminalUptimeMs(
  terminal: { createdAt: number; lastActivityAt: number; status: string },
  now: number,
): number | undefined {
  const created = terminal.createdAt
  if (!created) return undefined
  if (terminal.status === 'exited') {
    return Math.max(0, (terminal.lastActivityAt || created) - created)
  }
  return Math.max(0, now - created)
}

export interface TerminalsSectionProps {
  /** Активный проект (список терминалов проекта). */
  projectId: string | null
  /** Сессия активного контекста — терминалы привязываются к ней. */
  sessionId: string | null
  /** Показывать только терминалы этой сессии (иначе — весь проект). */
  sessionOnly: boolean
  /** PROP-154: архивный контекст — создание/остановка терминалов недоступны. */
  readOnly?: boolean
}

export const TerminalsSection: React.FC<TerminalsSectionProps> = ({
  projectId,
  sessionId,
  sessionOnly,
  readOnly = false,
}) => {
  const { t, locale } = useI18n()
  const { notify } = useNotification()

  const terminalsById = useTerminalsStore((s) => s.terminalsById)
  const order = useTerminalsStore((s) => s.order)
  const loadTerminals = useTerminalsStore((s) => s.load)
  const loadMoreTerminals = useTerminalsStore((s) => s.loadMore)
  const closeTerminal = useTerminalsStore((s) => s.close)
  const createTerminal = useTerminalsStore((s) => s.create)
  const loadError = useTerminalsStore((s) => s.error)

  const sessions = useSessionsStore((s) => s.sessions)
  const sessionNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const session of sessions) map.set(session.id, session.name || session.id)
    return map
  }, [sessions])

  const [busy, setBusy] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // Параметры выборки терминалов: проект (весь) или одна сессия.
  // `includeExited` — вместе с завершёнными: терминал, восстановленный после
  // рестарта ядра, иначе в списке не виден.
  const queryOptions = useMemo<TerminalListOptions | null>(() => {
    if (projectId) return { projectId, includeExited: true }
    if (sessionId) return { sessionId, includeExited: true }
    return null
  }, [projectId, sessionId])

  // Список терминалов проекта: первичная загрузка + перечитывание раз в 5 с,
  // пока секция открыта.
  useEffect(() => {
    if (!queryOptions) return
    void loadTerminals(queryOptions)
    const timer = setInterval(() => {
      void loadTerminals(queryOptions)
    }, LIST_REFRESH_MS)
    return () => clearInterval(timer)
  }, [queryOptions, loadTerminals])

  // Тикер «время работы» живых терминалов.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  const terminals = useMemo(() => {
    const list = order
      .map((id) => terminalsById[id])
      .filter((terminal): terminal is NonNullable<typeof terminal> => !!terminal)
    return list
      .filter((terminal) => (projectId ? terminal.projectId === projectId : true))
      .filter((terminal) =>
        sessionOnly && sessionId ? terminal.sessionId === sessionId : true,
      )
  }, [sessionId, sessionOnly, order, projectId, terminalsById])

  /** Ключ выборки в сторе — по нему лежат страничные метаданные. */
  const pageKey = queryOptions ? terminalsQueryKey(queryOptions) : null
  const pageMeta = useTerminalsStore((s) => (pageKey ? (s.pageMeta ?? {})[pageKey] : undefined))

  /**
   * Догрузка следующей страницы для кита пагинации.
   *
   * `flushSync` — чтобы `loaded` в props обновился до резолва промиса: цикл
   * догрузки хука читает именно props (а не стор).
   */
  const loadNextPage = useCallback(async () => {
    if (!queryOptions) return
    await loadMoreTerminals(queryOptions)
    flushSync(() => undefined)
  }, [loadMoreTerminals, queryOptions])

  const pagination = usePanelPagination({
    // Серверный итог относится к своей выборке: при фильтре «только эта
    // сессия» видимый список — подмножество проекта, поэтому итог неизвестен
    // (`null` — кит рисует «все» без числа).
    total: sessionOnly ? null : (pageMeta?.total ?? null),
    loaded: terminals.length,
    hasMorePages: pageMeta !== undefined && pageMeta.nextOffset !== null,
    loadPage: loadNextPage,
    resetKey: `${projectId ?? ''}|${sessionId ?? ''}|${sessionOnly}`,
  })

  /**
   * Счётчик секции: серверный `total` выборки. При фильтре «только эта
   * сессия» он к показанному списку не относится — показываем загруженное.
   */
  const sectionCount = !sessionOnly && pageMeta ? pageMeta.total : terminals.length

  /** Открытие терминала в центральной вкладке. */
  const handleOpen = useCallback((terminalId: string) => {
    const terminal = useTerminalsStore.getState().terminalsById[terminalId]
    if (!terminal) return
    openTerminalTab(terminal)
  }, [])

  /** Закрытие терминала: DELETE + закрытие открытой вкладки. */
  const closeTerminalById = useCallback(
    async (terminalId: string) => {
      if (readOnly) return
      const closed = await closeTerminal(terminalId)
      if (!closed) return
      // Вкладка закрытого терминала больше не нужна.
      useUIStore.getState().closeTab(`terminal-${terminalId}`)
      notify({ text: t('terminals.stopped'), type: 'success', category: 'system' })
    },
    [closeTerminal, notify, readOnly, t],
  )

  /** Остановка терминала (сервер убивает PTY) — с подтверждением. */
  const handleStop = useCallback(
    async (terminalId: string) => {
      if (readOnly) return
      const terminal = useTerminalsStore.getState().terminalsById[terminalId]
      const name = terminal?.title || terminal?.shell || terminalId
      const ok = await confirm({
        title: t('terminals.confirm.stopTitle'),
        message: t('terminals.confirm.stopMessage', { name }),
        confirmLabel: t('terminals.action.stop'),
        variant: 'danger',
        icon: 'stop',
      })
      if (!ok) return
      setBusy(terminalId)
      try {
        await closeTerminalById(terminalId)
      } catch (err) {
        notify({
          text: t('terminals.failed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [closeTerminalById, notify, readOnly, t],
  )

  /**
   * Средний клик по карточке терминала — закрыть его.
   *
   * Завершённый терминал закрываем сразу. Живой — сначала проба переднего
   * плана: в фокусе оболочка → закрываем; в фокусе обычная команда → не
   * закрываем (тост-предупреждение); факт неизвестен (проба не удалась или
   * сервер не ответил) → подтверждение человека.
   */
  const handleMiddleClick = useCallback(
    async (terminalId: string) => {
      if (busy || readOnly) return
      setBusy(terminalId)
      try {
        const terminal = useTerminalsStore.getState().terminalsById[terminalId]
        if (!terminal) return
        const name = terminal.title || terminal.shell || terminal.id

        if (terminal.status === 'exited') {
          await closeTerminalById(terminalId)
          return
        }

        let foreground: TerminalForeground | null = null
        try {
          foreground = await synthApi.getTerminalForeground(terminalId)
        } catch {
          foreground = null
        }

        // В терминале идёт обычная команда — закрывать его нельзя.
        if (foreground && !foreground.isShell) {
          notify({
            text: t('terminals.busy', { command: foreground.command ?? '' }),
            type: 'warning',
            category: 'system',
          })
          return
        }
        if (foreground?.isShell) {
          await closeTerminalById(terminalId)
          return
        }

        // Факт неизвестен — спрашиваем человека.
        const ok = await confirm({
          title: t('terminals.confirm.stopTitle'),
          message: t('terminals.confirm.stopMessage', { name }),
          confirmLabel: t('terminals.action.stop'),
          variant: 'danger',
          icon: 'stop',
        })
        if (!ok) return
        await closeTerminalById(terminalId)
      } catch (err) {
        notify({
          text: t('terminals.failed', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(null)
      }
    },
    [busy, closeTerminalById, notify, readOnly, t],
  )

  /** Создание терминала проекта (шапка секции). */
  const handleCreate = useCallback(async () => {
    if (!projectId || readOnly) return
    setCreating(true)
    try {
      const created = await createTerminal({
        projectId,
        ...(sessionId ? { sessionId } : {}),
      })
      if (!created) {
        notify({
          text: t('terminal.create.failed'),
          type: 'error',
          category: 'error',
        })
        return
      }
      openTerminalTab(created)
    } finally {
      setCreating(false)
    }
  }, [createTerminal, notify, projectId, readOnly, sessionId, t])

  if (!projectId && !sessionId) {
    return (
      <PanelSectionEmpty
        icon="terminal-box"
        title={t('terminals.noProject')}
        hint={t('terminals.emptyHint')}
        testId="terminals-no-project"
      />
    )
  }

  return (
    <PanelSection
      title={t('terminals.title')}
      count={String(sectionCount)}
      testId="terminals-section"
      actions={
        // Создание доступно всегда (не только в пустом состоянии): у проекта
        // уже могут быть терминалы, а нужен ещё один.
        projectId ? (
          <PanelAddButton
            label={t('terminals.create')}
            onClick={() => void handleCreate()}
            disabled={creating || !projectId || readOnly}
            loading={creating}
            testId="terminals-create-header"
          />
        ) : undefined
      }
    >

      {loadError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
          data-testid="terminals-error"
        >
          {t('terminals.requestError', { error: loadError })}
        </div>
      )}

      {terminals.length === 0 ? (
        <PanelSectionEmpty
          icon="terminal-box"
          title={t('terminals.empty')}
          hint={t('terminals.emptyHint')}
          testId="terminals-empty"
        />
      ) : (
        <ul className="space-y-2 min-w-0" data-testid="terminals-list">
          {terminals.slice(0, pagination.shown).map((terminal) => {
            const uptimeMs = terminalUptimeMs(terminal, now)
            const title = terminal.title || terminal.shell || terminal.id
            const fields: PanelCardField[] = [
              { label: t('terminals.row.cwd'), value: shortenPath(terminal.cwd), mono: true },
              { label: t('terminals.row.shell'), value: terminal.shell, mono: true },
              {
                label: t('terminals.row.session'),
                value: terminal.sessionId
                  ? (sessionNames.get(terminal.sessionId) ?? terminal.sessionId)
                  : t('terminals.row.noSession'),
                mono: true,
              },
            ]
            if (uptimeMs !== undefined) {
              fields.push({ label: t('terminals.row.uptime'), value: formatDuration(uptimeMs) })
            }
            if (terminal.lastActivityAt > 0) {
              fields.push({
                label: t('terminals.row.activity'),
                value: formatDateTime(new Date(terminal.lastActivityAt).toISOString(), locale),
              })
            }

            const badges: PanelCardBadge[] = []
            if (terminal.can_write === false) {
              badges.push({
                label: t('terminal.readOnly'),
                tone: 'muted',
                testId: `terminals-readonly-${terminal.id}`,
              })
            }

            const actions: PanelCardAction[] = [
              {
                key: 'open',
                icon: 'external-link',
                label: t('terminals.action.open'),
                onClick: () => handleOpen(terminal.id),
                testId: `terminals-open-${terminal.id}`,
              },
              {
                key: 'stop',
                icon: 'stop',
                label: t('terminals.action.stop'),
                onClick: () => void handleStop(terminal.id),
                disabled: busy === terminal.id || readOnly,
                destructive: true,
                testId: `terminals-stop-${terminal.id}`,
              },
            ]

            return (
              <PanelCard
                key={terminal.id}
                testId={`terminals-item-${terminal.id}`}
                dataAttributes={{ 'data-status': terminal.status }}
                icon="terminal-box"
                title={title}
                status={{
                  label: t(`terminal.status.${terminal.status}`),
                  tone: TERMINAL_STATUS_TONE[terminal.status] ?? 'muted',
                  testId: `terminals-status-${terminal.id}`,
                }}
                badges={badges}
                details={{ fields, testId: `terminals-details-${terminal.id}` }}
                actions={actions}
                onMouseDown={(event) => {
                  // Средняя кнопка не должна запускать автоскролл браузера.
                  if (event.button === 1) event.preventDefault()
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  void handleMiddleClick(terminal.id)
                }}
              />
            )
          })}
        </ul>
      )}

      {/* Футер пагинации: список длиннее порции — «ещё N» / «все TOTAL» / «Свернуть». */}
      <PanelListFooter pagination={pagination} testId="terminals" />
    </PanelSection>
  )
}
