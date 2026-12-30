/**
 * Пункты контекстного меню центральной вкладки (`CenterTabs`).
 *
 * Вынесено из `CenterTabs.tsx` отдельным модулем (бюджет размера файла,
 * ADR-095): построение чистых пунктов по состоянию вкладки/секции, без хуков
 * и разметки. Действия (закрытие, перенос, закрепление) приходят колбэками
 * из `CenterTabs`, чтобы сохранить его `confirm`-логику без изменений.
 */
import type { IconName } from '@/components/icon/icons'
import type { ContextMenuEntry } from '@/components/ui/contextMenu'
import type { AddonUiCatalogEntry } from '@/lib/api/packs'
import type { I18nKey } from '@/lib/i18n'
import { isPinnedTab } from '@/stores/centerTabs'
import { useUserSettingsStore } from '@/stores/userSettingsStore'
import type { CenterTab } from '@/stores/useUIStore'

/** Функция перевода (совместима с `useI18n().t`). */
export type TabMenuTranslate = (key: I18nKey) => string

export interface CenterTabMenuParams {
  t: TabMenuTranslate
  tab: CenterTab
  /** Вкладки своей секции (в порядке отображения). */
  tabs: CenterTab[]
  /** Индекс секции: у правой (второй) секции есть пункт «Закрыть секцию». */
  paneIndex: number
  /** Направленный перенос в соседнюю секцию (подпись/иконка зависят от оси). */
  moveItem: { labelKey: string; icon: IconName }
  uiCatalog: AddonUiCatalogEntry[] | null | undefined
  setTabPinned: (tabId: string, pinned: boolean) => void
  openTabInOtherPane: (tabId: string) => void
  /** Закрытие одной вкладки (с `confirm` для dirty). */
  closeTab: (tabId: string) => void
  /** Закрытие набора вкладок (один `confirm` на все dirty). */
  closeTabMany: (tabIds: string[], title: string, activateId?: string) => void
  /** Закрытие секции целиком. */
  closePane: () => void
}

export function buildCenterTabMenu({
  t,
  tab,
  tabs,
  paneIndex,
  moveItem,
  uiCatalog,
  setTabPinned,
  openTabInOtherPane,
  closeTab,
  closeTabMany,
  closePane,
}: CenterTabMenuParams): ContextMenuEntry[] {
  const tabPinned = isPinnedTab(tab)

  // ADR-166 §3: для вкладки панели аддона — закрепление на рейке
  // («Закрепить слева/справа», «Открепить»). У пака с `singleTab` целевая
  // панель пина — entry (`panels[0]`): закрепление с рейки и из меню вкладки
  // согласовано (на рейке — одна кнопка entry-панели).
  const addonPack = tab.type === 'addon-panel' ? tab.data.addonPack : undefined
  const addonCatalog = addonPack ? uiCatalog?.find((p) => p.name === addonPack) : undefined
  const addonPanelId =
    addonCatalog?.singleTab === true ? addonCatalog.panels?.[0]?.id : tab.data.addonPanelId
  const addonPinTarget = addonPack && addonPanelId ? { pack: addonPack, panel: addonPanelId } : null
  const addonPinItems: ContextMenuEntry[] = addonPinTarget
    ? [
        'separator',
        {
          label: t('panelRail.pin.left'),
          icon: 'contract-left-line',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(addonPinTarget.pack, addonPinTarget.panel, 'left')
          },
        },
        {
          label: t('panelRail.pin.right'),
          icon: 'contract-right-line',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(addonPinTarget.pack, addonPinTarget.panel, 'right')
          },
        },
        {
          label: t('panelRail.pin.none'),
          icon: 'pushpin',
          onClick: () => {
            void useUserSettingsStore
              .getState()
              .setAddonRailPin(addonPinTarget.pack, addonPinTarget.panel, 'none')
          },
        },
      ]
    : []

  const tabIndex = tabs.findIndex((item) => item.id === tab.id)
  // «Закрыть другие»: все незакреплённые вкладки секции, кроме выбранной.
  const closeOthersIds = tabs
    .filter((item) => item.id !== tab.id && !isPinnedTab(item))
    .map((item) => item.id)
  // «Закрыть вкладки справа»: правее выбранной, закреплённые не трогаем.
  const tabsToRightIds =
    tabIndex >= 0
      ? tabs
          .slice(tabIndex + 1)
          .filter((item) => !isPinnedTab(item))
          .map((item) => item.id)
      : []
  // «Закрыть все вкладки»: только незакреплённые вкладки этой секции.
  const closableIds = tabs.filter((item) => !isPinnedTab(item)).map((item) => item.id)

  return [
    {
      label: tabPinned ? t('center.unpinTab') : t('center.pinTab'),
      icon: 'pushpin',
      onClick: () => setTabPinned(tab.id, !tabPinned),
    },
    {
      label: t(moveItem.labelKey),
      icon: moveItem.icon,
      onClick: () => openTabInOtherPane(tab.id),
    },
    ...addonPinItems,
    'separator',
    ...(tabPinned
      ? []
      : [
          {
            label: t('center.closeTab'),
            icon: 'close' as const,
            onClick: () => closeTab(tab.id),
          },
        ]),
    {
      label: t('center.closeOtherTabs'),
      icon: 'close',
      disabled: closeOthersIds.length === 0,
      onClick: () => closeTabMany(closeOthersIds, t('center.closeOtherTabs'), tab.id),
    },
    {
      label: t('center.closeTabsRight'),
      icon: 'close',
      disabled: tabsToRightIds.length === 0,
      onClick: () => closeTabMany(tabsToRightIds, t('center.closeTabsRight')),
    },
    'separator',
    {
      label: t('center.closeAllTabs'),
      icon: 'close',
      destructive: true,
      disabled: closableIds.length === 0,
      onClick: () => closeTabMany(closableIds, t('center.closeAllTabs')),
    },
    ...(paneIndex > 0
      ? [
          'separator' as const,
          {
            label: t('center.closePane'),
            icon: 'close' as const,
            destructive: true,
            onClick: closePane,
          },
        ]
      : []),
  ]
}
