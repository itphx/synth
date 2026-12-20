import { useRef, type MouseEvent } from 'react'
import { cn, resolveColor } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { useAuthStore } from '@/stores/authStore'
import { useAgentsStore } from '@/stores/agentsStore'
import type { AgentInfo } from '@/lib/api/synthApi'
import type { ChatAnchor } from './useChatAnchors'

export interface ChatNavigatorRailProps {
  /** `end` — правая шкала (промпты), `start` — левая (ответы). */
  side: 'start' | 'end'
  anchors: ChatAnchor[]
  activeId: string | null
  onSelect: (anchor: ChatAnchor) => void
  /** Курсор движется по шкале — какой якорь под ним (центр окна). */
  onHoverAnchor?: (anchor: ChatAnchor, index: number) => void
  /** Клик по колонке — открыть/закрыть окно. */
  onOpenPanel: () => void
  onMouseEnter?: () => void
  onMouseLeave?: () => void
}

/** Свой автор? В standalone свои реплики приходят как `local`/`user`. */
function isOwnAuthor(author?: string): boolean {
  if (!author) return true
  const normalized = author.trim().toLowerCase()
  if (normalized === 'local' || normalized === 'user') return true
  const username = useAuthStore.getState().user?.username
  return (
    typeof username === 'string' &&
    username.length > 0 &&
    normalized === username.toLowerCase()
  )
}

function promptBarClass(anchor: ChatAnchor, active: boolean): string {
  const own = isOwnAuthor(anchor.author)
  return cn(own ? 'opacity-100' : 'opacity-45', active && 'opacity-100')
}

/** Цвет агента-автора ответа (тот же, что у бейджа агента в шапке сообщения). */
function agentColorOf(agentRole: string | undefined, agents: readonly AgentInfo[]): string | undefined {
  if (!agentRole) return undefined
  const agent = agents.find((candidate) => candidate.id === agentRole)
  return resolveColor(agent?.color ?? null)
}

/** Статус ответа, который красится своим цветом (важнее цвета агента). */
function hasOwnStatusColor(anchor: ChatAnchor): boolean {
  return anchor.status === 'error' || anchor.status === 'limit' || anchor.status === 'stopped'
}

function answerBarClass(anchor: ChatAnchor, active: boolean, colored: boolean): string {
  if (colored) return active ? 'opacity-100' : 'opacity-60'
  if (anchor.status === 'error') return 'bg-destructive'
  if (anchor.status === 'limit') return 'bg-status-warning'
  if (anchor.status === 'stopped') return 'bg-muted-foreground/30'
  return active ? 'bg-muted-foreground' : 'bg-muted-foreground/40'
}

/**
 * Шкала ленты — вертикальная колонка полосок, пропорциональных длине блоков
 * (один минимап на сторону: промпты / ответы). Полоски — кнопки: клик
 * прокручивает ленту к якорю; движение курсора по шкале задаёт центр окна
 * (которое показывает соседние сообщения). Тултипа у полосок нет — текст
 * показывается при наведении на сообщение в окне.
 */
export function ChatNavigatorRail({
  side,
  anchors,
  activeId,
  onSelect,
  onHoverAnchor,
  onOpenPanel,
  onMouseEnter,
  onMouseLeave,
}: ChatNavigatorRailProps) {
  const { t } = useI18n()
  const isPrompts = side === 'end'
  const label = isPrompts ? t('chat.navigator.promptsRail') : t('chat.navigator.answersRail')
  const railRef = useRef<HTMLDivElement>(null)
  const agents = useAgentsStore((state) => state.agents)

  // Ближайшая к курсору полоска (между полосками 2px зазора): ищем по центру.
  // Работает и на входе курсора (шкала появилась под ним у края чата — без
  // движения центр окна должен сразу встать на ближайшую полоску).
  const handlePointer = (event: MouseEvent<HTMLDivElement>) => {
    if (!onHoverAnchor) return
    const root = railRef.current
    if (!root) return
    const buttons = root.querySelectorAll<HTMLElement>('[data-anchor-id]')
    let bestIndex = -1
    let bestDistance = Infinity
    buttons.forEach((button, index) => {
      const rect = button.getBoundingClientRect()
      const distance = Math.abs((rect.top + rect.bottom) / 2 - event.clientY)
      if (distance < bestDistance) {
        bestDistance = distance
        bestIndex = index
      }
    })
    const anchor = bestIndex >= 0 ? anchors[bestIndex] : undefined
    if (anchor) onHoverAnchor(anchor, bestIndex)
  }

  return (
    <div
      ref={railRef}
      role="navigation"
      aria-label={label}
      data-testid={isPrompts ? 'chat-navigator-rail-prompt' : 'chat-navigator-rail-answer'}
      className={cn(
        'pointer-events-auto flex h-full w-4 flex-col gap-[2px] overflow-hidden',
        isPrompts ? 'items-end' : 'items-start',
      )}
      onMouseEnter={(event) => {
        onMouseEnter?.()
        handlePointer(event)
      }}
      onMouseLeave={onMouseLeave}
      onMouseMove={handlePointer}
      onClick={onOpenPanel}
    >
      {anchors.map((anchor) => {
        const active = anchor.id === activeId
        // Промпты — цвет автора (`userColor`), ответы — цвет отвечавшего агента
        // (как у бейджа агента в шапке); статус ошибки/лимита/остановки — своим цветом.
        const answerColor =
          isPrompts || hasOwnStatusColor(anchor) ? undefined : agentColorOf(anchor.agentRole, agents)
        const color = isPrompts ? anchor.color : answerColor
        return (
          <button
            key={anchor.id}
            type="button"
            data-anchor-id={anchor.id}
            data-active={active ? 'true' : undefined}
            aria-label={anchor.preview || label}
            onClick={(event) => {
              event.stopPropagation()
              onSelect(anchor)
            }}
            className={cn(
              'block shrink-0 rounded-full transition-[width,background-color,opacity]',
              active ? 'w-4' : 'w-3',
              isPrompts ? promptBarClass(anchor, active) : answerBarClass(anchor, active, answerColor != null),
            )}
            style={{
              flexGrow: anchor.weight,
              flexBasis: 0,
              minHeight: 2,
              ...(color ? { backgroundColor: color } : {}),
            }}
          />
        )
      })}
    </div>
  )
}
