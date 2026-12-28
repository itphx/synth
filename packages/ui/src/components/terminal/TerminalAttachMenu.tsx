// TerminalAttachMenu: «Привязать существующий терминал» (PROP-165, этап 2).
//
// Вкладка-сессия терминалов умеет не только создать новый терминал, но и
// привязать к сессии уже существующий терминал проекта (кнопка рядом с «+»).
// Список — из реестра терминалов (`terminalsStore`, выборка проекта вместе с
// завершёнными): терминалы, уже привязанные к этой сессии, не предлагаются.
// В подписи — имя терминала и, если он привязан к другой сессии, её имя.
// Выбор отдаётся наверх (`onPick`): там PATCH привязки и переключение активного.

import { useEffect, useMemo } from 'react'

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Icon } from '@/components/icon/Icon'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useTerminalsStore } from '@/stores/terminalsStore'
import { useSessionsStore } from '@/stores/sessionsStore'

export interface TerminalAttachMenuProps {
  /** Проект-владелец терминалов (без проекта меню не показывается — см. вызов). */
  projectId: string
  /** Сессия вкладки: терминалы этой сессии в список не попадают. */
  sessionId?: string
  /** Идёт ли привязка (кнопка и пункты заблокированы). */
  busy?: boolean
  /** Меню открыто/закрыто (контролируется вызывающим — загрузка по открытию). */
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (terminalId: string) => void
}

/** Имя терминала: заголовок → оболочка → id. */
function terminalName(terminal: { title?: string | null; shell?: string | null; id: string }): string {
  return terminal.title || terminal.shell || terminal.id
}

export function TerminalAttachMenu({
  projectId,
  sessionId,
  busy,
  open,
  onOpenChange,
  onPick,
}: TerminalAttachMenuProps) {
  const { t } = useI18n()
  const terminalsById = useTerminalsStore((s) => s.terminalsById)
  const order = useTerminalsStore((s) => s.order)
  const loadTerminals = useTerminalsStore((s) => s.load)
  const sessions = useSessionsStore((s) => s.sessions)

  // Список терминалов проекта — вместе с завершёнными (как в переключателе
  // сессии): восстановленный после рестарта ядра терминал тоже привязываем.
  useEffect(() => {
    if (!open) return
    void loadTerminals({ projectId, includeExited: true })
  }, [open, loadTerminals, projectId])

  const sessionNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const session of sessions) map.set(session.id, session.name || session.id)
    return map
  }, [sessions])

  // Кандидаты: терминалы этого проекта, ещё не привязанные к этой сессии.
  const candidates = useMemo(() => {
    return order
      .map((id) => terminalsById[id])
      .filter((terminal): terminal is NonNullable<typeof terminal> => !!terminal)
      .filter((terminal) => terminal.projectId === projectId)
      .filter((terminal) => terminal.sessionId !== sessionId)
  }, [order, projectId, sessionId, terminalsById])

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={t('terminal.session.attachExisting')}
          aria-label={t('terminal.session.attachExisting')}
          disabled={busy}
          data-testid="terminal-session-attach"
          className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-interactive-hover hover:text-foreground disabled:opacity-40"
        >
          <Icon name="link" className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        className="max-h-72 w-64 overflow-y-auto p-1"
        data-testid="terminal-attach-menu"
      >
        {candidates.length === 0 ? (
          <div
            className="px-2 py-1.5 text-xs text-muted-foreground"
            data-testid="terminal-attach-empty"
          >
            {t('terminal.session.attachEmpty')}
          </div>
        ) : (
          <div role="menu" className="flex flex-col">
            {candidates.map((terminal) => (
              <button
                key={terminal.id}
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={() => onPick(terminal.id)}
                data-testid={`terminal-attach-item-${terminal.id}`}
                className={cn(
                  'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
                  'text-popover-foreground hover:bg-interactive-hover focus:bg-interactive-hover',
                  'disabled:opacity-40 disabled:pointer-events-none',
                )}
              >
                <Icon name="terminal-box" className="size-3.5 shrink-0" />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{terminalName(terminal)}</span>
                  {terminal.sessionId && (
                    <span
                      className="truncate text-[0.625rem] text-muted-foreground"
                      data-testid={`terminal-attach-session-${terminal.id}`}
                    >
                      {t('terminal.session.attachToOther', {
                        name: sessionNames.get(terminal.sessionId) ?? terminal.sessionId,
                      })}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
