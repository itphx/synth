import { useCallback, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { PANEL_BADGE } from '@/components/ui/PanelCard'
import { PanelListFooter } from '../PanelListFooter'

/**
 * Раскрываемый блок истории автоматизации (PROP-141, этап 7b).
 *
 * Общий для двух видов истории: Job-история расписания (`GET
 * /schedules/:id/jobs`) и срабатывания таймера (`GET /timers/:id/firings`).
 * История грузится лениво — при первом раскрытии; повторное раскрытие отдаёт
 * кэш, кнопка «Обновить» перечитывает с сервера.
 */

/** Запись истории срабатываний. */
export interface AutomationHistoryEntry {
  id: string
  /** Ключ статуса — задаёт цвет бейджа. */
  statusKey: string
  /** Подпись статуса. */
  statusLabel: string
  /** Время (уже отформатированное). */
  time: string
  /** Дополнительная подпись (триггер, результат). */
  detail?: string
  /** Текст ошибки. */
  error?: string
}

/** Запрос страницы истории (`offset`/`limit` уходят в серверный список). */
export interface AutomationHistoryPageRequest {
  offset: number
  limit: number
}

/** Страница истории: записи + метаданные пагинации. */
export interface AutomationHistoryPage {
  entries: AutomationHistoryEntry[]
  /** Всего записей на сервере; `null` — итог неизвестен. */
  total: number | null
  /** Смещение следующей страницы (`null` — страниц больше нет). */
  nextOffset: number | null
}

export interface AutomationHistoryProps {
  /** Идентификатор блока — основа `data-testid`. */
  testId: string
  /** Основа `data-testid` футера пагинации (по умолчанию — `${testId}-pagination`). */
  paginationTestId?: string
  /** Раскрыт ли блок (управляемый режим — переключатель в действиях карточки). */
  open: boolean
  /** Переключить раскрытие. */
  onToggle: () => void
  /** Загрузчик страницы истории (лениво, при первом раскрытии). */
  load: (page: AutomationHistoryPageRequest) => Promise<AutomationHistoryPage>
}

/** Цвет бейджа статуса записи истории. */
const HISTORY_STATUS_CLASS: Record<string, string> = {
  ok: 'bg-primary/15 text-primary',
  error: 'bg-destructive/10 text-destructive',
  skipped: 'bg-muted text-muted-foreground',
}

/** Размер страницы истории с сервера (совпадает с порцией кита). */
const HISTORY_PAGE_SIZE = 20

/**
 * Блок «История» — раскрывается по кнопке, грузится лениво.
 */
export function AutomationHistory({
  testId,
  paginationTestId,
  open,
  onToggle,
  load,
}: AutomationHistoryProps) {
  const { t } = useI18n()
  const [entries, setEntries] = useState<AutomationHistoryEntry[] | null>(null)
  const [meta, setMeta] = useState<{ total: number | null; nextOffset: number | null }>({
    total: null,
    nextOffset: null,
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Номер успешной перезагрузки: сбрасывает видимую порцию кита. */
  const [reloadCount, setReloadCount] = useState(0)
  const entriesRef = useRef<AutomationHistoryEntry[] | null>(null)
  entriesRef.current = entries

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const page = await load({ offset: 0, limit: HISTORY_PAGE_SIZE })
      setEntries(page.entries)
      setMeta({ total: page.total, nextOffset: page.nextOffset })
      setReloadCount((n) => n + 1)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'))
    } finally {
      setLoading(false)
    }
  }, [load, t])

  /** Догрузка следующей страницы (её зовёт кит пагинации). */
  const loadNextPage = useCallback(async () => {
    const offset = entriesRef.current?.length ?? 0
    const page = await load({ offset, limit: HISTORY_PAGE_SIZE })
    // `flushSync` — чтобы `loaded` в props обновился до резолва промиса:
    // цикл догрузки хука читает props, а не состояние изнутри.
    flushSync(() => {
      setEntries((prev) => [...(prev ?? []), ...page.entries])
      setMeta({ total: page.total, nextOffset: page.nextOffset })
    })
  }, [load])

  const pagination = usePanelPagination({
    total: meta.total,
    loaded: entries?.length ?? 0,
    hasMorePages: meta.nextOffset !== null,
    loadPage: loadNextPage,
    resetKey: `${testId}|${reloadCount}`,
  })

  const toggle = () => {
    const next = !open
    onToggle()
    if (next && entries === null && !loading) void reload()
  }

  return (
    <div className="min-w-0 space-y-2" data-testid={testId}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        data-testid={`${testId}-toggle`}
        className="flex w-full min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <Icon name={open ? 'arrow-down-s' : 'arrow-right-s'} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">
          {t('automation.history.title')}
        </span>
        {entries && entries.length > 0 && (
          <span className="shrink-0 text-muted-foreground">
            {pagination.total ?? entries.length}
          </span>
        )}
      </button>

      {open && (
        <div className="space-y-2 min-w-0">
          <div className="flex items-center justify-end">
            <Button
              variant="ghost"
              size="sm"
              className="min-h-8 px-2"
              onClick={() => void reload()}
              disabled={loading}
              data-testid={`${testId}-refresh`}
            >
              <Icon name="refresh" className={cn('size-3.5', loading && 'animate-spin')} />
              {t('common.refresh')}
            </Button>
          </div>

          {error && (
            <div role="alert" className="break-words text-xs text-destructive">
              {t('automation.history.loadError', { error })}
            </div>
          )}

          {!error && entries && entries.length === 0 && (
            <p className="text-xs text-muted-foreground" data-testid={`${testId}-empty`}>
              {t('automation.history.empty')}
            </p>
          )}

          {!error && entries && entries.length > 0 && (
            <>
              <ul className="space-y-2 min-w-0" data-testid={`${testId}-list`}>
                {entries.slice(0, pagination.shown).map((entry) => (
                  <li
                    key={entry.id}
                    className="min-w-0 space-y-1 rounded-md border border-border/60 bg-background p-2"
                    data-testid={`${testId}-entry-${entry.id}`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={cn(
                          PANEL_BADGE,
                          HISTORY_STATUS_CLASS[entry.statusKey] ?? 'bg-muted text-muted-foreground',
                        )}
                      >
                        {entry.statusLabel}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[0.6875rem] text-muted-foreground">
                        {entry.time}
                      </span>
                    </div>
                    {entry.detail && (
                      <div className="break-words text-[0.6875rem] text-muted-foreground">
                        {entry.detail}
                      </div>
                    )}
                    {entry.error && (
                      <div className="break-words text-[0.6875rem] text-destructive">
                        {entry.error}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <PanelListFooter
                pagination={pagination}
                testId={paginationTestId ?? `${testId}-pagination`}
              />
            </>
          )}

          {!error && entries === null && loading && (
            <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
          )}
        </div>
      )}
    </div>
  )
}
