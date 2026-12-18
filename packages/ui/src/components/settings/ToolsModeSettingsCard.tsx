import { useI18n } from '@/lib/i18n'
import type { ToolsMode } from '@/lib/api/synthApi'
import type { ToolsModeSettings } from '@/lib/api/synthApi'
import {
  DefaultsBadge,
  NumberField,
  SelectField,
  SettingsActions,
  SettingsSection,
} from '../ui/settings'
import { SelectContent, SelectItem } from '../ui/select'

/**
 * Режим предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`):
 * как определения инструментов попадают в запрос к модели — напрямую, через
 * поиск (`tool_search`) или автоматически по числу доступных инструментов.
 */
export function ToolsModeSettingsCard({
  value,
  savedValue,
  loading,
  saving,
  error,
  onChange,
  onSave,
  onReset,
  isDefault,
  className,
  tooltip,
  id,
  advanced = false,
}: {
  value: ToolsModeSettings
  savedValue: ToolsModeSettings
  loading: boolean
  saving: boolean
  error?: string | null
  onChange: (value: ToolsModeSettings) => void
  onSave: () => void
  onReset?: () => void
  isDefault?: boolean
  className?: string
  /** Подсказка-иконка (ⓘ) в заголовке секции. */
  tooltip?: string
  /** Якорь секции для поиска и фокуса (`data-settings-section`). */
  id?: string
  /** Секция относится к продвинутым настройкам. */
  advanced?: boolean
}) {
  const { t } = useI18n()
  const dirty = value.toolsMode !== savedValue.toolsMode
    || value.modeThreshold !== savedValue.modeThreshold
    || value.maxLoaded !== savedValue.maxLoaded

  const parsePositiveInt = (raw: string): number => {
    const parsed = parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1
  }

  return (
    <SettingsSection
      id={id}
      className={className}
      title={t('toolsMode.title')}
      description={t('toolsMode.description')}
      tooltip={tooltip}
      actions={isDefault ? <DefaultsBadge /> : undefined}
      advanced={advanced}
    >
      {error && (
        <div role="alert" className="p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
          {error}
        </div>
      )}

      {loading ? (
        <div role="status" aria-live="polite" className="text-center text-muted-foreground py-4 text-sm">
          {t('common.loading')}
        </div>
      ) : (
        <>
          <SelectField
            label={t('toolsMode.label')}
            description={t('toolsMode.help')}
            value={value.toolsMode}
            onValueChange={(next) => onChange({ ...value, toolsMode: next as ToolsMode })}
            ariaLabel={t('toolsMode.label')}
            triggerTestId="tools-mode-select"
          >
            <SelectContent>
              <SelectItem value="direct">{t('toolsMode.direct')}</SelectItem>
              <SelectItem value="search">{t('toolsMode.search')}</SelectItem>
              <SelectItem value="auto">{t('toolsMode.auto')}</SelectItem>
            </SelectContent>
          </SelectField>

          <NumberField
            data-testid="tools-mode-threshold"
            label={t('toolsMode.modeThreshold')}
            description={t('toolsMode.modeThresholdHelp')}
            value={value.modeThreshold}
            min={1}
            step={1}
            onChange={(event) => onChange({ ...value, modeThreshold: parsePositiveInt(event.target.value) })}
          />

          <NumberField
            data-testid="tools-mode-max-loaded"
            label={t('toolsMode.maxLoaded')}
            description={t('toolsMode.maxLoadedHelp')}
            value={value.maxLoaded}
            min={1}
            step={1}
            onChange={(event) => onChange({ ...value, maxLoaded: parsePositiveInt(event.target.value) })}
          />
        </>
      )}

      <SettingsActions
        onSave={onSave}
        onCancel={() => onChange(savedValue)}
        onReset={onReset}
        saveDisabled={loading || !dirty}
        saving={saving}
        cancelDisabled={loading || !dirty}
        resetDisabled={loading}
        isDefault={isDefault}
        saveTestId="tools-mode-save"
        cancelTestId="tools-mode-cancel"
        resetTestId="tools-mode-reset"
      />
    </SettingsSection>
  )
}
