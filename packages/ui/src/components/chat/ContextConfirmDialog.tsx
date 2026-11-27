// Диалог подтверждения отправки в почти переполненный контекст.
//
// Решения владельца:
//   • ≥ 90 % — постоянная плашка над композером (`ContextWarningPanel`), не диалог;
//   • ≥ 95 % **и** окно модели известно из каталога — при клике «Отправить»
//     спрашиваем: «Отмена / Компактизация / Всё равно отправить»;
//   • окно — фоллбэк-оценка (`isEstimated`) — диалога нет (проценты недостоверны).
//
// Диалог — презентационный: чем закончится «Компактизация» (успех/ошибка) решает
// композер, поэтому кнопка третьего действия **не** закрывает окно сама
// (`ConfirmDialog.secondaryAction`), а `open` управляется вызывающим кодом.

import { useI18n } from '@/lib/i18n'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

export interface ContextConfirmDialogProps {
  open: boolean
  /** Занятость окна, токенов (те же числа, что в плашке ≥ 90 %). */
  usedTokens: number
  /** Окно модели, токенов. */
  windowTokens: number
  /** Заполнение, % (0..100). */
  percent: number
  /** Компактизация уже идёт: повторный клик по кнопке не отправляется. */
  compacting: boolean
  /** «Отмена»/Escape: ничего не отправляем, текст остаётся в композере. */
  onCancel: () => void
  /** «Компактизация»: `POST /context/compact`, сообщение остаётся в композере. */
  onCompact: () => void
  /** «Всё равно отправить»: отправка с `allowOverContext: true`. */
  onSendAnyway: () => void
}

/** Подтверждение отправки при заполненном контексте (≥ 95 %, окно из каталога). */
export function ContextConfirmDialog({
  open,
  usedTokens,
  windowTokens,
  percent,
  compacting,
  onCancel,
  onCompact,
  onSendAnyway,
}: ContextConfirmDialogProps) {
  const { t, locale } = useI18n()
  const fmt = (value: number): string => value.toLocaleString(locale)

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel()
      }}
      variant="warning"
      title={t('chat.context.confirmTitle')}
      message={t('chat.context.confirmMessage', {
        used: fmt(usedTokens),
        max: fmt(windowTokens),
        percent,
      })}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('chat.context.confirmSendAnyway')}
      confirmTestId="context-confirm-send-anyway"
      secondaryAction={{
        label: compacting ? t('chat.context.confirmCompacting') : t('chat.context.confirmCompact'),
        onClick: onCompact,
        testId: 'context-confirm-compact',
      }}
      onConfirm={onSendAnyway}
    />
  )
}
