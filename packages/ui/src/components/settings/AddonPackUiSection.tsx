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
import { openAddonPanel } from '@/lib/addonTabs'
import {
  resolveAddonRailSide,
  useUserSettingsStore,
  type AddonRailPinSide,
} from '@/stores/userSettingsStore'
import { Button } from '../ui/button'
import { Icon, isIconName } from '../icon/Icon'
import { TextField } from '../ui/settings'
import { synthApi, type PackInstallation } from '@/lib/api/synthApi'

const BADGE = 'shrink-0 rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

export interface AddonPackUiSectionProps {
  pack: PackInstallation
  /** ADMIN: адрес UI — мутация инстанса; не-ADMIN видит его read-only. */
  canManage: boolean
  /** Перечитать локальный список паков после сохранения адреса. */
  onChanged: () => Promise<void> | void
}

const PIN_OPTIONS: ReadonlyArray<{ side: AddonRailPinSide; labelKey: string }> = [
  { side: 'left', labelKey: 'addons.packs.ui.pin.left' },
  { side: 'right', labelKey: 'addons.packs.ui.pin.right' },
  { side: 'none', labelKey: 'addons.packs.ui.pin.none' },
]

export function AddonPackUiSection({ pack, canManage, onChanged }: AddonPackUiSectionProps) {
  const { t } = useI18n()
  const { notify } = useNotification()
  // ADR-166 §3: закрепление панелей на рейках (per-user, `userSettingsStore`).
  const addonRailPins = useUserSettingsStore((s) => s.addonRailPins)
  const setAddonRailPin = useUserSettingsStore((s) => s.setAddonRailPin)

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

  const panels = pack.ui?.panels ?? []
  const singleTab = pack.ui?.singleTab === true
  const entryPanelId = panels[0]?.id

  return (
    <div
      className="space-y-2 rounded-md border border-border/60 bg-surface-inset p-2 min-w-0"
      data-testid={`addons-pack-ui-${pack.name}`}
    >
      <p className="text-xs font-medium text-foreground">{t('addons.packs.ui.title')}</p>

      {singleTab && panels.length > 0 && (
        <p
          className="text-xs text-muted-foreground"
          data-testid={`addons-pack-ui-single-tab-${pack.name}`}
        >
          {t('addons.packs.ui.singleTabHint')}
        </p>
      )}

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
              {(!singleTab || panel.id === entryPanelId) && (
                <div
                  role="group"
                  aria-label={t('addons.packs.ui.pin.label')}
                  className="flex items-center gap-0.5"
                  data-testid={`addons-pack-ui-pin-group-${pack.name}-${panel.id}`}
                >
                  {PIN_OPTIONS.map((option) => {
                    const current =
                      resolveAddonRailSide(addonRailPins, pack.name, panel.id) === option.side
                    return (
                      <button
                        key={option.side}
                        type="button"
                        aria-pressed={current}
                        title={t(option.labelKey)}
                        data-testid={`addons-pack-ui-pin-${pack.name}-${panel.id}-${option.side}`}
                        onClick={() => void setAddonRailPin(pack.name, panel.id, option.side)}
                        className={cn(
                          'rounded px-1.5 py-0.5 text-[0.625rem] transition-colors',
                          current
                            ? 'bg-primary/15 text-foreground'
                            : 'text-muted-foreground hover:bg-interactive-hover hover:text-foreground',
                        )}
                      >
                        {t(option.labelKey)}
                      </button>
                    )
                  })}
                </div>
              )}
              <Button
                variant="outline-primary"
                size="sm"
                onClick={() =>
                  openAddonPanel(pack.name, panel, { singleTab, navigate: true })
                }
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
