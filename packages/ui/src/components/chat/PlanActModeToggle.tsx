import { useEffect, useState } from 'react'
import type { SessionMode } from '@itphx/synth-shared'
import { useComposerSelection } from '@/lib/composerSelection'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { useNotification } from '@/hooks/useNotification'
import { useUIStore } from '@/stores/useUIStore'
import { usePaneNarrow } from '@/components/layout/PaneNarrowContext'
import { Icon } from '../icon/Icon'

interface ModeOption {
  mode: SessionMode
  labelKey: 'chat.mode.plan' | 'chat.mode.act' | 'chat.mode.yolo'
  icon: string
  activeClass: string
  hintKey?: 'chat.mode.yoloHint'
}

const MODE_OPTIONS: ModeOption[] = [
  {
    mode: 'plan',
    labelKey: 'chat.mode.plan',
    icon: 'todo',
    activeClass: 'bg-status-warning/15 text-status-warning',
  },
  {
    mode: 'act',
    labelKey: 'chat.mode.act',
    icon: 'rocket',
    activeClass: 'bg-status-success/15 text-status-success',
  },
  {
    mode: 'yolo',
    labelKey: 'chat.mode.yolo',
    icon: 'alert-triangle',
    activeClass: 'bg-status-error/15 text-status-error',
    hintKey: 'chat.mode.yoloHint',
  },
]

export interface PlanActModeToggleProps {
  /** Сессия композера (обычный режим). В управляемом режиме не используется. */
  sessionId?: string
  /** Управляемый режим: активный режим (`null` — ни одна кнопка не активна). */
  value?: SessionMode | null
  /**
   * Управляемый режим: клик → только колбэк `onChange` — без `setSessionMode`
   * и без тостов.
   */
  onChange?: (mode: SessionMode | null) => void
  /** Кнопка сброса рядом с режимами (когда значение задано) → `onChange(null)`. */
  allowClear?: boolean
  /** Отключить переключатель (в управляемом режиме `modeApplicable` не используется). */
  disabled?: boolean
}

export function PlanActModeToggle({
  sessionId,
  value,
  onChange,
  allowClear = false,
  disabled = false,
}: PlanActModeToggleProps) {
  /** Управляемый режим: `onChange` задан — сессия не трогается. */
  const controlled = typeof onChange === 'function'
  const { t } = useI18n()
  const { deviceType } = useDevice()
  const centralNarrow = useUIStore((s) => s.centralNarrow)
  // PROP-165: узкая колонка центра (две колонки) — тот же мобильный режим.
  const paneNarrow = usePaneNarrow()
  const isMobile = deviceType !== 'desktop' || centralNarrow || paneNarrow
  const { notify } = useNotification()
  // Режим — из единого правила композера (`lib/composerSelection`).
  const { mode: sessionMode, modeApplicable } = useComposerSelection(controlled ? undefined : sessionId)
  const [mode, setMode] = useState<SessionMode>('act')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!controlled) setMode(sessionMode ?? 'act')
  }, [sessionMode, sessionId, controlled])

  /** Активный режим для показа: в управляемом — только из `value`. */
  const shownMode: SessionMode | null = controlled ? (value ?? null) : mode
  const isDisabled = controlled ? disabled : (busy || !modeApplicable)

  const handleChange = async (next: SessionMode | null) => {
    if (isDisabled) return
    if (controlled) {
      if (next !== null && next === shownMode) return
      onChange?.(next)
      return
    }
    if (!next || !sessionId || busy || next === mode) return
    setBusy(true)
    try {
      await useSessionsStore.getState().setSessionMode(sessionId, next)
      setMode(next)
      const msgKey = next === 'plan' ? 'chat.mode.planEnabled' : next === 'act' ? 'chat.mode.actEnabled' : 'chat.mode.yoloEnabled'
      notify({
        text: t(msgKey),
        type: 'success',
        category: 'message',
        sessionId,
      })
    } catch (e) {
      notify({
        text: `${t('chat.mode.error')} ${(e as Error).message}`,
        type: 'error',
        category: 'error',
        sessionId,
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={`flex shrink-0 items-center gap-0.5 rounded-lg border border-border/80 bg-surface-subtle p-0.5 transition-opacity ${
        isDisabled ? 'opacity-60' : ''
      }`}
      role="group"
      aria-label={isDisabled ? t('chat.mode.unavailable') : t('chat.mode.title')}
      aria-disabled={isDisabled}
      title={isDisabled ? t('chat.mode.unavailable') : t('chat.mode.title')}
    >
      {MODE_OPTIONS.map((opt) => {
        const active = shownMode === opt.mode
        return (
          <button
            key={opt.mode}
            type="button"
            onClick={() => void handleChange(opt.mode)}
            disabled={isDisabled}
            aria-pressed={active}
            aria-label={!controlled && !modeApplicable ? t('chat.mode.unavailable') : t(opt.labelKey)}
            className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              active
                ? opt.activeClass
                : 'text-muted-foreground hover:text-foreground hover:bg-interactive-hover'
            }`}
          >
            <Icon name={opt.icon} className="size-3 shrink-0" />
            {!isMobile && <span className="@max-[212px]:hidden">{t(opt.labelKey)}</span>}
          </button>
        )
      })}
      {controlled && allowClear && shownMode !== null && (
        <button
          type="button"
          onClick={() => void handleChange(null)}
          disabled={isDisabled}
          aria-label={t('chat.mode.clear')}
          title={t('chat.mode.clear')}
          data-testid="mode-clear"
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Icon name="close" className="size-3 shrink-0" />
        </button>
      )}
    </div>
  )
}
