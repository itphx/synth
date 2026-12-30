// Кнопки правого края шапки секции центра (`CenterTabs`): разделение,
// переключатель оси, временное расширение, полноэкранный режим, закрытие.
//
// Вынесено отдельным компонентом, чтобы не раздувать `CenterTabs` (бюджет
// размера, ADR-095) и держать состав кнопок по режимам в одном месте.

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/stores/useUIStore'
import { Icon, type IconName } from '../icon/Icon'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

const BUTTON_BASE =
  'flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors'
const BUTTON_IDLE =
  'text-muted-foreground hover:bg-interactive-hover hover:text-foreground'
const BUTTON_ACTIVE = 'bg-primary/15 text-foreground'
const BUTTON_DISABLED = 'text-muted-foreground opacity-40'

interface HeaderButtonProps {
  action: string
  icon: IconName
  label: string
  tooltip?: string
  onClick: () => void
  pressed?: boolean
  disabled?: boolean
  className?: string
}

function HeaderButton({
  action,
  icon,
  label,
  tooltip,
  onClick,
  pressed,
  disabled,
  className,
}: HeaderButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0">
          <button
            type="button"
            data-action={action}
            aria-label={label}
            aria-pressed={pressed}
            disabled={disabled}
            onClick={onClick}
            className={cn(BUTTON_BASE, className)}
          >
            <Icon name={icon} className="size-4" />
          </button>
        </span>
      </TooltipTrigger>
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  )
}

interface PaneHeaderActionsProps {
  paneId: string
  /** Индекс секции в раскладке (0 — первая/левая, >0 — вторая). */
  paneIndex: number
  /** В раскладке две секции (включая режим «временно расширена»). */
  twoPanes: boolean
  /** Можно ли разделить секцию (одна секция, ≥2 вкладок, хватает места). */
  canSplit: boolean
}

export function PaneHeaderActions({
  paneId,
  paneIndex,
  twoPanes,
  canSplit,
}: PaneHeaderActionsProps) {
  const { t } = useI18n()
  const centerPaneAxis = useUIStore((s) => s.centerPaneAxis)
  const expandedPaneId = useUIStore((s) => s.centerExpandedPaneId)
  const closePane = useUIStore((s) => s.closePane)
  const splitPane = useUIStore((s) => s.splitPane)
  const setCenterPaneAxis = useUIStore((s) => s.setCenterPaneAxis)
  const togglePaneExpanded = useUIStore((s) => s.togglePaneExpanded)
  const togglePaneFullscreen = useUIStore((s) => s.togglePaneFullscreen)

  const expanded = twoPanes && expandedPaneId === paneId
  const axisHorizontal = centerPaneAxis === 'row'
  const expandIcon: IconName = expanded
    ? axisHorizontal
      ? 'contract-left-right-line'
      : 'contract-up-down-line'
    : axisHorizontal
      ? 'expand-left-right-line'
      : 'expand-up-down-line'

  return (
    <div className="ml-1 flex shrink-0 items-center gap-0.5">
      {twoPanes ? (
        <>
          {paneIndex > 0 && (
            <>
              <HeaderButton
                action="toggle-pane-axis"
                icon={axisHorizontal ? 'layout-row-fill' : 'layout-column-fill'}
                label={t(
                  axisHorizontal ? 'center.paneAxisToColumn' : 'center.paneAxisToRow',
                )}
                onClick={() =>
                  setCenterPaneAxis(centerPaneAxis === 'column' ? 'row' : 'column')
                }
                className={BUTTON_IDLE}
              />
              <HeaderButton
                action="pane-expand"
                icon={expandIcon}
                label={t(expanded ? 'center.paneCollapse' : 'center.paneExpand')}
                pressed={expanded}
                onClick={() => togglePaneExpanded(paneId)}
                className={expanded ? BUTTON_ACTIVE : BUTTON_IDLE}
              />
            </>
          )}
          {paneIndex === 0 && (
            <HeaderButton
              action="pane-expand"
              icon={expandIcon}
              label={t(expanded ? 'center.paneCollapse' : 'center.paneExpand')}
              pressed={expanded}
              onClick={() => togglePaneExpanded(paneId)}
              className={expanded ? BUTTON_ACTIVE : BUTTON_IDLE}
            />
          )}
          <HeaderButton
            action="pane-fullscreen"
            icon="fullscreen"
            label={t('center.paneFullscreen')}
            onClick={() => togglePaneFullscreen(paneId)}
            className={BUTTON_IDLE}
          />
          {paneIndex > 0 && (
            <HeaderButton
              action="close-pane"
              icon="close"
              label={t('center.closePane')}
              onClick={() => closePane(paneId)}
              className={BUTTON_IDLE}
            />
          )}
        </>
      ) : (
        <>
          <HeaderButton
            action="split-pane"
            icon="layout-column-fill"
            label={t('center.splitPane')}
            tooltip={canSplit ? t('center.splitPane') : t('center.splitPaneHint')}
            disabled={!canSplit}
            onClick={() => splitPane()}
            className={canSplit ? BUTTON_IDLE : BUTTON_DISABLED}
          />
          <HeaderButton
            action="split-pane-column"
            icon="layout-row-fill"
            label={t('center.splitPaneHorizontal')}
            tooltip={canSplit ? t('center.splitPaneHorizontal') : t('center.splitPaneHint')}
            disabled={!canSplit}
            onClick={() => splitPane(undefined, 'column')}
            className={canSplit ? BUTTON_IDLE : BUTTON_DISABLED}
          />
          <HeaderButton
            action="pane-fullscreen"
            icon="fullscreen"
            label={t('center.paneFullscreen')}
            onClick={() => togglePaneFullscreen(paneId)}
            className={BUTTON_IDLE}
          />
        </>
      )}
    </div>
  )
}
