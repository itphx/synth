// Иконка/цвет таба центра — общий хук для таб-стрипа (`CenterTabs`) и полосы
// полноэкранного режима (`PaneFullscreenBar`).

import { useSessionsStore } from '@/stores/sessionsStore'
import { usePacksStore } from '@/stores/packsStore'
import { resolveIconName, resolveSessionIconColor } from '@/lib/entityIcon'
import { isIconName } from '../icon/Icon'
import { CENTER_TAB_TYPES } from './centerTabTypes'
import type { CenterTab } from '@/stores/useUIStore'

/**
 * Иконка/цвет таба. Для чата берём сессию из стора (иконка/цвет сессии,
 * ADR-075); иначе — статическая иконка типа таба из реестра (fallback).
 */
export function useTabIcon(tab: CenterTab | undefined): { icon: string; color?: string } {
  const session = useSessionsStore((s) =>
    tab?.type === 'chat' && tab.data?.sessionId
      ? s.sessions.find((ses) => ses.id === tab.data.sessionId)
      : undefined,
  )
  // PROP-165 §3 / ADR-166 §3: иконка панели аддона — из каталога UI-панелей
  // (`GET /addons/ui-catalog`, доступен любому аутентифицированному), если имя
  // есть в реестре иконок Synth; иначе — иконка типа (`rocket`).
  const addonIcon = usePacksStore((s) =>
    tab?.type === 'addon-panel' && tab.data?.addonPack
      ? s.uiCatalog
          ?.find((p) => p.name === tab.data.addonPack)
          ?.panels.find((p) => p.id === tab.data.addonPanelId)?.icon
      : undefined,
  )
  if (!tab) return { icon: 'layout-masonry' }
  const resolved = resolveIconName(session?.icon)
  const fallback =
    session?.session_origin === 'subagent' ? 'cpu' : CENTER_TAB_TYPES[tab.type].icon
  const icon =
    tab.type === 'addon-panel'
      ? isIconName(addonIcon)
        ? addonIcon
        : fallback
      : (resolved ?? fallback)
  return {
    icon,
    // Сессионный таб по умолчанию — акцент открытой сессии; остальные табы без цвета.
    color: tab.type === 'chat' ? resolveSessionIconColor(session?.color) : undefined,
  }
}
