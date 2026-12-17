import { useI18n } from '@/lib/i18n'
import { useInstructionsTotalLimit } from '@/lib/api/instructionsLimits'
import { useInstructionsStore } from '@/stores/instructionsStore'
import { ComposerBanner } from './ComposerBanner'

interface InstructionsWarningPanelProps {
  sessionId: string
}

/**
 * Жёлтая плашка над композером, когда суммарный объём проектных инструкций
 * превысил **жёсткий** порог инстанса (`totalMaxChars`, дефолт 524 288).
 *
 * Числа — из события `context.instructions_loaded` (`totalBySession`): это
 * фактически загруженный объём, а не скан каталога. Порог — инстансная настройка
 * (`GET /settings/instructions`), кэшируется на модуль: пока не загрузился,
 * действует дефолт, и плашка не «прыгает».
 *
 * Порог — предупреждение, а не запрет: инструкции продолжают грузиться, но
 * человеку важно знать, что часть из них обрезана и контекст раздут.
 */
export function InstructionsWarningPanel({ sessionId }: InstructionsWarningPanelProps) {
  const { t, locale } = useI18n()
  const total = useInstructionsStore((s) => s.totalBySession[sessionId] ?? 0)
  const limit = useInstructionsTotalLimit()

  if (total <= limit) return null

  const fmt = (value: number): string => value.toLocaleString(locale)

  return (
    <ComposerBanner
      variant="warning"
      icon="error-warning"
      testId="instructions-warning-panel"
      title={t('chat.instructionsWarning.title', { total: fmt(total), max: fmt(limit) })}
    >
      <span className="block text-[0.6875rem] text-muted-foreground">
        {t('chat.instructionsWarning.hint')}
      </span>
    </ComposerBanner>
  )
}
