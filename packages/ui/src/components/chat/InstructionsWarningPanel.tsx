import { useI18n } from '@/lib/i18n'
import { useInstructionsTotalLimit } from '@/lib/api/instructionsLimits'
import { useInstructionsStore } from '@/stores/instructionsStore'
import { ComposerBanner } from './ComposerBanner'

interface InstructionsWarningPanelProps {
  sessionId: string
}

/**
 * Жёлтая плашка над композером, когда сработал **жёсткий лимит** суммарного
 * объёма проектных инструкций (`totalMaxChars`, дефолт 524 288).
 *
 * Лимит — не только порог: сервер обрезает инструкции по нему, поэтому
 * признак берётся из события (`total_limited`), а не из сравнения суммы с
 * порогом (после обрезки сумма уже не превышает лимит). Числа — из того же
 * события (`totalBySession`/`total_raw_chars`): фактически загруженный объём,
 * а не скан каталога. Порог — инстансная настройка (`GET /settings/instructions`).
 */
export function InstructionsWarningPanel({ sessionId }: InstructionsWarningPanelProps) {
  const { t, locale } = useI18n()
  const total = useInstructionsStore((s) => s.totalBySession[sessionId] ?? 0)
  const limited = useInstructionsStore((s) => s.totalLimitedBySession[sessionId] === true)
  const limit = useInstructionsTotalLimit()

  if (!limited) return null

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
