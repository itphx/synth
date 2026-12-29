// ADR-166 §3: рейки панелей (десктоп ≥1200 px) и общие кнопки быстрых
// действий/панелей аддонов (переиспользуются мобильными рядами в панелях).
//
// Рейка живёт у внешнего края окна и видна всегда (в т.ч. при свёрнутой
// панели): слева `LEFT_TABS` + панели аддонов, закреплённые за левую сторону;
// справа `RIGHT_TABS` + «Канбан» + панели аддонов за правую.
// Панель без записи в пинах считается `left` (решение владельца: при установке
// аддона его панели появляются на левой рейке, ADR-166 §3).
// Кнопки «Терминал» на рейке нет (решение владельца 2026-12-28): терминалы —
// вкладка «Процессы», секция «Терминалы» вверху.

import { useMemo, useState, type ReactNode } from 'react'

import { Icon, isIconName } from '@/components/icon/Icon'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { addonPanelTab, addonTabId, openAddonPanel } from '@/lib/addonTabs'
import type { AddonUiCatalogEntry, PackUiPanel } from '@/lib/api/packs'
import { useAddonUiCatalog } from '@/hooks/useAddonUiCatalog'
import { useSessionsStore } from '@/stores/sessionsStore'
import {
  resolveAddonRailSide,
  useUserSettingsStore,
} from '@/stores/userSettingsStore'
import { useUIStore } from '@/stores/useUIStore'
import { useWorkModalStore } from '@/stores/workModalStore'
import { CursorMenu, type ContextMenuEntry } from '@/components/ui/contextMenu'
import { RIGHT_TABS, LEFT_TABS, SESSION_SCOPED_TABS, type PanelTabItem } from './panelTabsConfig'

/** Разметка кнопки рейки/ряда: ~36 px, подсветка активной. */
const RAIL_BUTTON_BASE =
  'flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors'
const RAIL_BUTTON_INACTIVE =
  'text-muted-foreground hover:bg-interactive-hover hover:text-foreground'
const RAIL_BUTTON_ACTIVE = 'bg-primary/15 text-foreground'
const RAIL_BUTTON_DISABLED = 'cursor-default opacity-50 hover:bg-transparent hover:text-muted-foreground'

export type PanelRailLayout = 'rail' | 'row'

export interface PinnedAddonPanel {
  pack: AddonUiCatalogEntry
  panel: PackUiPanel
  /** `provides.ui.singleTab`: одна кнопка на пак (entry — первая панель). */
  singleTab: boolean
}

/**
 * Панели аддонов, закреплённые за стороной рейки: резолв по каталогу
 * активных паков и личным пинам (`userSettingsStore`), дефолт — `left`.
 * У пака с `singleTab` — одна кнопка (entry-панель = первая), пин — по её id.
 */
export function usePinnedAddonPanels(side: 'left' | 'right'): PinnedAddonPanel[] {
  const { catalog } = useAddonUiCatalog()
  const pins = useUserSettingsStore((s) => s.addonRailPins)
  return useMemo(() => {
    const items: PinnedAddonPanel[] = []
    for (const pack of catalog ?? []) {
      const panels = pack.panels ?? []
      if (pack.singleTab === true) {
        const entry = panels[0]
        if (!entry) continue
        if (resolveAddonRailSide(pins, pack.name, entry.id) === side) {
          items.push({ pack, panel: entry, singleTab: true })
        }
        continue
      }
      for (const panel of panels) {
        if (resolveAddonRailSide(pins, pack.name, panel.id) === side) {
          items.push({ pack, panel, singleTab: false })
        }
      }
    }
    return items
  }, [catalog, pins, side])
}

/** Обёртка группы кнопок: вертикальный столбик рейки или горизонтальный ряд. */
function RailGroup({ layout, children }: { layout: PanelRailLayout; children: ReactNode }) {
  return (
    <div
      className={cn(
        'flex min-w-0',
        layout === 'rail' ? 'flex-col items-center gap-1' : 'flex-wrap items-center gap-1',
      )}
    >
      {children}
    </div>
  )
}

function RailSeparator({ layout }: { layout: PanelRailLayout }) {
  return (
    <div
      aria-hidden="true"
      className={cn('shrink-0 bg-sidebar-border', layout === 'rail' ? 'my-1 h-px w-6' : 'mx-1 h-6 w-px')}
    />
  )
}

// ---- Панели аддонов (общие для рейки и мобильных рядов) ----

interface AddonButtonsProps {
  items: PinnedAddonPanel[]
  layout: PanelRailLayout
  side: 'left' | 'right'
}

function AddonPanelButtons({ items, layout, side }: AddonButtonsProps) {
  const { t } = useI18n()
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const [menu, setMenu] = useState<{
    x: number
    y: number
    packName: string
    panel: PackUiPanel
    singleTab: boolean
  } | null>(null)

  if (items.length === 0) return null

  const menuItems: ContextMenuEntry[] = menu
    ? [
        // У singleTab вкладка одна: дублировать её во второй секции нельзя.
        ...(menu.singleTab
          ? []
          : [
              {
                label: t('panelRail.openInOtherPane'),
                icon: 'layout-column-fill',
                onClick: () => {
                  const ui = useUIStore.getState()
                  ui.openInOtherPane(
                    addonPanelTab(menu.packName, menu.panel, ui.selectedProjectId ?? undefined),
                  )
                },
              },
              {
                label: t('center.openBelow'),
                icon: 'layout-column-fill',
                onClick: () => {
                  const ui = useUIStore.getState()
                  ui.openInOtherPane(
                    addonPanelTab(menu.packName, menu.panel, ui.selectedProjectId ?? undefined),
                    { axis: 'column' },
                  )
                },
              },
              'separator' as const,
            ]),
        {
          label: t('panelRail.moveLeft'),
          icon: 'contract-left-line',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(menu.packName, menu.panel.id, 'left')
          },
        },
        {
          label: t('panelRail.moveRight'),
          icon: 'contract-right-line',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(menu.packName, menu.panel.id, 'right')
          },
        },
        {
          label: t('panelRail.unpin'),
          icon: 'pushpin',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(menu.packName, menu.panel.id, 'none')
          },
        },
      ]
    : []

  return (
    <RailGroup layout={layout}>
      {items.map(({ pack, panel, singleTab }) => {
        const tabId = addonTabId(pack.name, panel.id, singleTab)
        const active = activeCenterTabId === tabId
        return (
          <button
            key={tabId}
            type="button"
            data-testid={`panel-rail-addon-${pack.name}-${panel.id}`}
            data-addon-rail-pack={pack.name}
            data-addon-rail-panel={panel.id}
            data-addon-rail-side={side}
            title={panel.title}
            aria-label={panel.title}
            aria-pressed={active || undefined}
            onClick={() =>
              openAddonPanel(pack.name, panel, singleTab ? { singleTab: true } : undefined)
            }
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setMenu({ x: e.clientX, y: e.clientY, packName: pack.name, panel, singleTab })
            }}
            className={cn(RAIL_BUTTON_BASE, active ? RAIL_BUTTON_ACTIVE : RAIL_BUTTON_INACTIVE)}
          >
            <Icon
              name={isIconName(panel.icon) ? panel.icon : 'rocket'}
              className="size-5 shrink-0"
            />
          </button>
        )
      })}
      {menu && (
        <CursorMenu
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onClose={() => setMenu(null)}
          testId="panel-rail-addon-menu"
        />
      )}
    </RailGroup>
  )
}

/** Кнопки панелей аддонов стороны (мобильный ряд / рейка). */
export function PanelRailAddonButtons({
  side,
  layout = 'rail',
}: {
  side: 'left' | 'right'
  layout?: PanelRailLayout
}) {
  const items = usePinnedAddonPanels(side)
  return <AddonPanelButtons items={items} layout={layout} side={side} />
}

// ---- Быстрые кнопки «Терминал» и «Канбан» (правая рейка и правый ряд) ----

/** Активная сессия центрального таба и её проект. */
function useActiveChatContext(): { sessionId: string | undefined; projectId: string | undefined } {
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const sessions = useSessionsStore((s) => s.sessions)
  const activeTab = centerTabs.find((tab) => tab.id === activeCenterTabId)
  const sessionId = activeTab?.data?.sessionId
  const session = sessionId ? sessions.find((s) => s.id === sessionId) : undefined
  return { sessionId, projectId: session?.project_id ?? undefined }
}

export function PanelRailQuickButtons({ layout = 'rail' }: { layout?: PanelRailLayout }) {
  const { t } = useI18n()
  const { sessionId, projectId } = useActiveChatContext()

  // Подсказка, если не хватает контекста: доска привязана к сессии и проекту.
  const missingHint = !sessionId
    ? t('panelRail.needsSession')
    : !projectId
      ? t('panelRail.needsProject')
      : null

  const kanbanDisabled = Boolean(missingHint)

  return (
    <RailGroup layout={layout}>
      <button
        type="button"
        data-testid="panel-rail-kanban"
        title={missingHint ?? t('panelRail.kanban')}
        aria-label={t('panelRail.kanban')}
        disabled={kanbanDisabled}
        onClick={() => {
          if (kanbanDisabled) return
          useWorkModalStore.getState().requestWorkModal('board')
        }}
        className={cn(
          RAIL_BUTTON_BASE,
          kanbanDisabled ? RAIL_BUTTON_DISABLED : RAIL_BUTTON_INACTIVE,
        )}
      >
        <Icon name="kanban" className="size-5 shrink-0" />
      </button>
    </RailGroup>
  )
}

// ---- Рейка панели (десктоп) ----

function systemTabsFor(side: 'left' | 'right'): readonly PanelTabItem[] {
  return side === 'left' ? LEFT_TABS : RIGHT_TABS
}

export interface PanelRailProps {
  side: 'left' | 'right'
}

/**
 * Вертикальная рейка иконок у внешнего края окна (ADR-166 §3): заменяет
 * горизонтальные `PanelTabs` на десктопе и остаётся видимой при свёрнутой панели.
 */
export function PanelRail({ side }: PanelRailProps) {
  const { t } = useI18n()
  const leftPanelOpen = useUIStore((s) => s.leftPanel.isOpen)
  const rightPanelOpen = useUIStore((s) => s.rightPanel.isOpen)
  const leftPanelTab = useUIStore((s) => s.leftPanelTab)
  const rightPanelTab = useUIStore((s) => s.rightPanelTab)
  const selectedProjectId = useUIStore((s) => s.selectedProjectId)
  const addonPanels = usePinnedAddonPanels(side)
  const systemTabs = systemTabsFor(side)

  const panelOpen = side === 'left' ? leftPanelOpen : rightPanelOpen
  const activeTabId = side === 'left' ? leftPanelTab : rightPanelTab

  const handleSystemTabClick = (tab: PanelTabItem) => {
    const ui = useUIStore.getState()
    if (side === 'left') {
      if (!ui.leftPanel.isOpen) {
        ui.setLeftPanelOpen(true)
        ui.setLeftPanelTab(tab.id)
      } else if (ui.leftPanelTab === tab.id) {
        ui.setLeftPanelOpen(false)
      } else {
        ui.setLeftPanelTab(tab.id)
      }
      return
    }
    if (!ui.rightPanel.isOpen) {
      ui.setRightPanelOpen(true)
      ui.setRightPanelTab(tab.id)
    } else if (ui.rightPanelTab === tab.id) {
      ui.setRightPanelOpen(false)
    } else {
      ui.setRightPanelTab(tab.id)
    }
  }

  return (
    <div
      data-testid={`panel-rail-${side}`}
      className={cn(
        'flex h-full w-11 shrink-0 flex-col items-center gap-1 overflow-y-auto overflow-x-hidden bg-sidebar py-2 scrollbar-none',
        side === 'left' ? 'border-r border-sidebar-border' : 'border-l border-sidebar-border',
      )}
    >
      <RailGroup layout="rail">
        {systemTabs.map((tab) => {
          const label = t(tab.labelKey)
          // В режиме выделенного проекта сессионные вкладки правой панели недоступны.
          const disabled =
            side === 'right' && Boolean(selectedProjectId) && SESSION_SCOPED_TABS.has(tab.id)
          const active = !disabled && panelOpen && activeTabId === tab.id
          const title = disabled ? t('rightPanel.tab.requiresSession') : label
          return (
            <button
              key={tab.id}
              type="button"
              data-panel-rail-tab={tab.id}
              title={title}
              aria-label={label}
              disabled={disabled}
              aria-disabled={disabled || undefined}
              aria-pressed={active || undefined}
              onClick={() => {
                if (disabled) return
                handleSystemTabClick(tab)
              }}
              className={cn(
                RAIL_BUTTON_BASE,
                disabled ? RAIL_BUTTON_DISABLED : active ? RAIL_BUTTON_ACTIVE : RAIL_BUTTON_INACTIVE,
              )}
            >
              <Icon name={tab.icon} className="size-5 shrink-0" />
            </button>
          )
        })}
      </RailGroup>

      <RailSeparator layout="rail" />

      {side === 'right' && (
        <>
          <PanelRailQuickButtons layout="rail" />
          <RailSeparator layout="rail" />
        </>
      )}

      {addonPanels.length > 0 && <AddonPanelButtons items={addonPanels} layout="rail" side={side} />}
    </div>
  )
}
