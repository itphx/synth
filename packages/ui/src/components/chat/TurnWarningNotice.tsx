import { Notice } from './Notice'
import { useI18n } from '@/lib/i18n'

/**
 * Мягкая пометка хода (событие `turn.warning`): ход закрылся текстом без
 * вызовов инструментов, хотя в этом ходе был результат инструмента с ошибкой.
 *
 * Тон **нейтральный** (вариант `info`, без красного): это не ошибка исполнения,
 * а подсказка пользователю — проверить, действительно ли действие выполнено.
 * Пометка живёт в блоке хода, а не в отдельном сообщении (`Notice` без
 * собственной реплики в истории).
 */
export interface TurnWarningNoticeProps {
  /** Типы пометок хода (`turn.warning.kind`). */
  kinds: string[]
}

/** Пометки, которые умеет рисовать лента. */
const SUPPORTED = new Set(['no-action-after-error'])

export function TurnWarningNotice({ kinds }: TurnWarningNoticeProps) {
  const { t } = useI18n()
  const shown = kinds.filter((kind) => SUPPORTED.has(kind))
  if (shown.length === 0) return null

  return (
    <div data-testid="turn-warning" data-kinds={shown.join(',')}>
      <Notice
        variant="info"
        label={t('chat.turnWarning.noActionAfterError.label')}
        testId="turn-warning-notice"
      >
        <p className="text-xs whitespace-pre-wrap text-muted-foreground">
          {t('chat.turnWarning.noActionAfterError.text')}
        </p>
      </Notice>
    </div>
  )
}
