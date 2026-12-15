import type { ReactNode } from 'react'

import type { IconName } from '@/components/icon/Icon'
import {
  PANEL_BADGE,
  PANEL_TONE_CLASS,
  PanelCard,
  type PanelCardAction,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'

/**
 * Единая карточка автоматизации (PROP-141, этап 7b).
 *
 * Оболочка — китовый `PanelCard`: шапка (иконка вида, имя, бейдж состояния),
 * сворачиваемый блок подробностей (строки через `InfoField`) и действия
 * иконочными кнопками справа внизу.
 *
 * Карточка общая для трёх видов: расписание (`calendar-schedule`), таймер
 * (`time`), будильник (`alarm`) — различаются иконкой, бейджем и составом
 * действий.
 */

/** Общий стиль бейджа (алиас китового `PANEL_BADGE`). */
export const AUTOMATION_BADGE = PANEL_BADGE

/**
 * Тон бейджа состояния по ключу.
 *
 * Ключи — общие для трёх видов: `active`/`enabled`, `paused`, `disabled`,
 * `error`, `fired`, `cancelled`.
 */
export const AUTOMATION_STATUS_TONE: Record<string, PanelCardTone> = {
  active: 'primary',
  enabled: 'primary',
  paused: 'warning',
  disabled: 'muted',
  error: 'error',
  fired: 'caution',
  cancelled: 'muted',
}

/** Цвет бейджа состояния по ключу (из тона кита). */
export const AUTOMATION_STATUS_CLASS: Record<string, string> = Object.fromEntries(
  Object.entries(AUTOMATION_STATUS_TONE).map(([key, tone]) => [key, PANEL_TONE_CLASS[tone]]),
)

/** Строка «лейбл — значение» карточки. */
export type AutomationCardField = PanelCardField

/** Иконочное действие карточки. */
export type AutomationCardAction = PanelCardAction

export interface AutomationCardProps {
  /** Идентификатор карточки — основа `data-testid`. */
  testId: string
  /** Иконка вида автоматизации. */
  icon: IconName
  /** Отображаемое имя (у таймера — имя или комментарий). */
  name: string
  /** Ключ состояния — задаёт цвет бейджа. */
  statusKey: string
  /** Подпись бейджа состояния. */
  statusLabel: string
  /** Строки-подробности (в сворачиваемом блоке). */
  fields: AutomationCardField[]
  /** Комментарий (усечённый) — под шапкой. */
  comment?: string
  /** Текст последней ошибки. */
  error?: string
  /** Действия (иконочные кнопки). */
  actions: AutomationCardAction[]
  /** Дополнительное содержимое (раскрываемая история). */
  children?: ReactNode
}

/**
 * Карточка автоматизации — расписание, таймер или будильник.
 */
export function AutomationCard({
  testId,
  icon,
  name,
  statusKey,
  statusLabel,
  fields,
  comment,
  error,
  actions,
  children,
}: AutomationCardProps) {
  return (
    <PanelCard
      testId={testId}
      icon={icon}
      title={name}
      status={{
        label: statusLabel,
        tone: AUTOMATION_STATUS_TONE[statusKey] ?? 'muted',
        testId: `${testId}-status`,
      }}
      body={comment ? <span data-testid={`${testId}-comment`}>{comment}</span> : undefined}
      error={error}
      details={{ fields, testId: `${testId}-details` }}
      actions={actions.map((action) => ({
        ...action,
        testId: action.testId ?? `${testId}-${action.key}`,
      }))}
    >
      {children}
    </PanelCard>
  )
}
