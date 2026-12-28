// PROP-165 §3: блок пака «Панели UI» в админ-разделе «Аддоны».
//
// Показывает панели `provides.ui.panels[]` (кнопка «Открыть в колонке» →
// center-tab `addon-panel`) и поле «Адрес UI» (`uiBaseUrl` записи пака —
// стенд аддона, к которому проксируется `/api/v2/addons/:name/ui/*`). Правка
// адреса — только ADMIN (guard сервера); UI лишь прячет кнопки мутации.

import { useCallback, useEffect, useState } from 'react'

import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { cn } from '@/lib/utils'
import { useUIStore } from '@/stores/useUIStore'
import { Button } from '../ui/button'
import { Icon, isIconName } from '../icon/Icon'
import { TextField } from '../ui/settings'
import { synthApi, type PackInstallation, type PackUiPanel } from '@/lib/api/synthApi'

const BADGE = 'shrink-0 rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

export interface AddonPackUiSectionProps {
  pack: PackInstallation
  /** ADMIN: адрес UI — мутация инстанса; не-ADMIN видит его read-only. */
  canManage: boolean
  /** Перечитать локальный список паков после сохранения адреса. */
  onChanged: () => Promise<void> | void
}

export function AddonPackUiSection({ pack, canManage, onChanged }: AddonPackUiSectionProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const selectedProjectId = useUIStore((s) => s.selectedProjectId)

  const [urlValue, setUrlValue] = useState(pack.uiBaseUrl ?? '')
  const [busy, setBusy] = useState(false)

  // Адрес мог смениться после перечитывания реестра (своя/чужая мутация).
  useEffect(() => {
    setUrlValue(pack.uiBaseUrl ?? '')
  }, [pack.uiBaseUrl, pack.name])

  const persistBaseUrl = useCallback(
    async (next: string | null) => {
      if (busy) return
      setBusy(true)
      try {
        await synthApi.setPackUiBaseUrl(pack.name, next)
        notify({
          text: next ? t('addons.packs.ui.saved') : t('addons.packs.ui.cleared'),
          type: 'success',
          category: 'system',
        })
        await onChanged()
      } catch (err) {
        notify({
          text: t('addons.packs.ui.saveError', {
            error: err instanceof Error ? err.message : t('common.error'),
          }),
          type: 'error',
          category: 'error',
        })
      } finally {
        setBusy(false)
      }
    },
    [busy, notify, onChanged, pack.name, t],
  )

  const openPanel = useCallback(
    (panel: PackUiPanel) => {
      useUIStore.getState().openTab({
        id: `addon-${pack.name}-${panel.id}`,
        type: 'addon-panel',
        title: panel.title,
        data: {
          addonPack: pack.name,
          addonPanelId: panel.id,
          projectId: selectedProjectId ?? undefined,
        },
      })
    },
    [pack.name, selectedProjectId],
  )

  const panels = pack.ui?.panels ?? []

  return (
    <div
      className="space-y-2 rounded-md border border-border/60 bg-surface-inset p-2 min-w-0"
      data-testid={`addons-pack-ui-${pack.name}`}
    >
      <p className="text-xs font-medium text-foreground">{t('addons.packs.ui.title')}</p>

      {panels.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid={`addons-pack-ui-empty-${pack.name}`}>
          {t('addons.packs.ui.noPanels')}
        </p>
      ) : (
        <ul className="space-y-1.5 min-w-0" data-testid={`addons-pack-ui-panels-${pack.name}`}>
          {panels.map((panel) => (
            <li
              key={panel.id}
              className="flex flex-wrap items-center gap-1.5 min-w-0"
              data-testid={`addons-pack-ui-panel-${pack.name}-${panel.id}`}
            >
              <Icon
                name={isIconName(panel.icon) ? panel.icon : 'rocket'}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="text-xs text-foreground break-words min-w-0">{panel.title}</span>
              <span className={cn(BADGE, 'bg-muted text-muted-foreground')}>
                {panel.scope ?? 'global'}
              </span>
              <Button
                variant="outline-primary"
                size="sm"
                onClick={() => openPanel(panel)}
                data-testid={`addons-pack-ui-open-${pack.name}-${panel.id}`}
              >
                <Icon name="layout-column-fill" className="size-3.5" />
                {t('addons.packs.ui.open')}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-end gap-2 min-w-0">
        <TextField
          label={t('addons.packs.ui.baseUrl')}
          value={urlValue}
          onChange={(e) => setUrlValue(e.target.value)}
          placeholder={t('addons.packs.ui.baseUrlPlaceholder')}
          readOnly={!canManage}
          disabled={!canManage}
          mono
          containerClassName="min-w-0 flex-1"
          data-testid={`addons-pack-ui-url-${pack.name}`}
        />
        {canManage && (
          <>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void persistBaseUrl(urlValue.trim() || null)}
              disabled={busy}
              data-testid={`addons-pack-ui-save-${pack.name}`}
            >
              {t('addons.packs.ui.save')}
            </Button>
            <Button
              variant="outline-muted"
              size="sm"
              onClick={() => {
                setUrlValue('')
                void persistBaseUrl(null)
              }}
              disabled={busy}
              data-testid={`addons-pack-ui-clear-${pack.name}`}
            >
              {t('addons.packs.ui.clear')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
