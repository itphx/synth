// PanelCard: единая стандартная карточка правой панели (кит).
//
// Одна оболочка на все панели («Процессы», «Автоматизация», «Память» и будущие):
// компактная шапка (иконка, заголовок, бейджи), основное содержимое, сворачиваемый
// блок «Подробности» (строки «лейбл — значение» и/или произвольное содержимое) и
// ряд иконочных кнопок действий. До этого оболочка была скопирована трижды
// (`AutomationCard`, `RunCard`/`BlockingRunCard`, карточка терминала).

import { useState, type MouseEventHandler, type ReactNode } from 'react'

import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { Icon, type IconName } from '@/components/icon/Icon'
import { PanelIconButton } from '@/components/ui/PanelControls'
import { InfoField } from '@/components/ui/settings'

/** Тон бейджа карточки. */
export type PanelCardTone = 'primary' | 'success' | 'warning' | 'error' | 'muted' | 'caution'

/** Общий стиль бейджа карточки панели (длинная подпись усекается, строку не ломает). */
export const PANEL_BADGE = 'shrink-0 max-w-full truncate rounded px-1.5 py-0.5 text-[0.625rem] font-medium'

/** Цвет бейджа по тону (как у статусов прогонов/автоматизации/терминалов). */
export const PANEL_TONE_CLASS: Record<PanelCardTone, string> = {
  primary: 'bg-primary/15 text-primary',
  success: 'bg-status-success/15 text-status-success',
  warning: 'bg-status-warning/15 text-status-warning',
  error: 'bg-destructive/15 text-destructive',
  muted: 'bg-muted text-muted-foreground',
  caution: 'bg-status-caution/15 text-status-caution',
}

/** Строка «лейбл — значение» в блоке подробностей. */
export interface PanelCardField {
  label: string
  value: string
  /** Моноширинный шрифт (id, путь, cron-выражение). */
  mono?: boolean
  /** `data-testid` строки (если нужен адресный поиск в тестах). */
  testId?: string
}

/** Бейдж шапки карточки. */
export interface PanelCardBadge {
  label: string
  tone?: PanelCardTone
  testId?: string
  /** Подсказка при наведении (title). */
  title?: string
  /** Иконка перед подписью (напр. спиннер выполняющегося прогона). */
  icon?: ReactNode
}

/** Иконочное действие карточки. */
export interface PanelCardAction {
  /** Идентификатор действия — основа `data-testid` (`${testId}-${key}`). */
  key: string
  icon: IconName
  /** Подпись (тултип + `aria-label`). */
  label: string
  onClick: () => void
  /** Действие заблокировано (идёт операция). */
  disabled?: boolean
  /** Действие удаления — красная подсветка при наведении. */
  destructive?: boolean
  /** Свой `data-testid` (когда он не выводится из testId карточки). */
  testId?: string
}

/** Сворачиваемый блок карточки. */
export interface PanelCardDetails {
  /** Строки «лейбл — значение» (через `InfoField`). */
  fields?: PanelCardField[]
  /** Произвольное содержимое блока (рендерится как есть). */
  content?: ReactNode
  /** Подпись `summary`; по умолчанию — i18n-ключ `panelCard.details`. */
  label?: string
  /** Блок раскрыт по умолчанию. */
  defaultOpen?: boolean
  /** `data-testid` элемента `<details>`. */
  testId?: string
}

export interface PanelCardProps {
  /** Корневой data-testid (и основа для data-testid действий: `${testId}-${key}`). */
  testId?: string
  /** Доп. data-атрибуты корневого li (data-kind/data-status у прогонов и т.п.). */
  dataAttributes?: Record<string, string>
  icon?: IconName
  /** Заголовок: строка → truncate + title; ReactNode — как есть. */
  title?: ReactNode
  /**
   * Стандартный текстовый блок карточки (взаимоисключим с `title`):
   * до 3 строк (`line-clamp-3`) с многоточием в конце третьей, переносы строк
   * сохраняются (`whitespace-pre-line`), клик по тексту раскрывает полный
   * текст, повторный клик — сворачивает обратно.
   *
   * Бейджи/статус/aside всегда в верхней строке и плавают справа: текст
   * верхней строки упирается в них, а остальные строки идут на всю ширину.
   */
  text?: string
  /** `data-testid` кнопки-текста (по умолчанию `${testId}-text`). */
  textTestId?: string
  status?: PanelCardBadge
  /**
   * Дополнительные бейджи (напр. бейдж скрипта): в строке шапки (после status,
   * перед aside), внутри контейнера `flex-wrap` — на десктопе шапку не
   * распирают, а в мобильном варианте (html.device-phone/device-tablet)
   * CSS-правила `panel-card-head`/`panel-card-badges` уводят их на вторую
   * строку под имя.
   */
  badges?: PanelCardBadge[]
  /** Правый слот шапки (напр. Toggle, длительность) — всегда в верхней строке. */
  aside?: ReactNode
  /** Основной текст/содержимое под шапкой (напр. текст факта). */
  body?: ReactNode
  /** Строка ошибки (красная). */
  error?: string
  /** Сворачиваемый блок (или несколько) со строками полей и/или доп. содержимым. */
  details?: PanelCardDetails | PanelCardDetails[]
  /** Всегда видимое доп. содержимое (напр. вложенная форма/история). */
  children?: ReactNode
  actions?: PanelCardAction[]
  /** Обработчик mousedown корня (напр. средний клик по карточке терминала). */
  onMouseDown?: MouseEventHandler<HTMLLIElement>
  /** Обработчик auxclick корня (напр. закрытие терминала средней кнопкой). */
  onAuxClick?: MouseEventHandler<HTMLLIElement>
}

/** Бейдж шапки: тон → цвет, `data-testid` — свой или унаследованный. */
function PanelBadge({ badge, defaultTestId }: { badge: PanelCardBadge; defaultTestId?: string }) {
  return (
    <span
      className={cn(PANEL_BADGE, PANEL_TONE_CLASS[badge.tone ?? 'muted'])}
      data-testid={badge.testId ?? defaultTestId}
      title={badge.title}
    >
      {badge.icon}
      {badge.label}
    </span>
  )
}

/**
 * Стандартная карточка правой панели.
 *
 * Корень — `li`: карточки всегда живут списком (`ul`), а не одиночным блоком.
 */
export function PanelCard({
  testId,
  dataAttributes,
  icon,
  title,
  text,
  textTestId,
  status,
  badges,
  aside,
  body,
  error,
  details,
  children,
  actions,
  onMouseDown,
  onAuxClick,
}: PanelCardProps) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const detailsList = details == null ? [] : Array.isArray(details) ? details : [details]
  const hasBody = body != null && body !== '' && body !== false
  const hasHeaderBadges =
    status !== undefined || (badges !== undefined && badges.length > 0) || aside !== undefined

  // `data-*` корня: ключи принимаются как с префиксом, так и без него.
  const rootDataProps: Record<string, string> = {}
  for (const [key, value] of Object.entries(dataAttributes ?? {})) {
    rootDataProps[key.startsWith('data-') ? key : `data-${key}`] = value
  }

  return (
    <li
      data-testid={testId}
      {...rootDataProps}
      className="min-w-0 space-y-2 rounded-lg border border-border bg-surface-inset p-3"
      onMouseDown={onMouseDown}
      onAuxClick={onAuxClick}
    >
      {text !== undefined ? (
        <button
          type="button"
          aria-expanded={expanded}
          data-testid={textTestId ?? (testId ? `${testId}-text` : undefined)}
          onClick={() => setExpanded((value) => !value)}
          className="block w-full min-w-0 cursor-pointer text-left"
        >
          <span
            className={cn(
              'block break-words whitespace-pre-line text-sm font-medium',
              !expanded && 'line-clamp-3',
            )}
            data-testid={textTestId ? `${textTestId}-content` : undefined}
          >
            {(hasHeaderBadges || icon) && (
              <span className="float-right mb-1 ml-2 flex max-w-[70%] min-w-0 flex-wrap items-center justify-end gap-1">
                {icon && <Icon name={icon} className="size-4 shrink-0 text-muted-foreground" />}
                {status && (
                  <PanelBadge
                    badge={status}
                    defaultTestId={testId ? `${testId}-status` : undefined}
                  />
                )}
                {badges?.map((badge, index) => (
                  <PanelBadge key={badge.testId ?? `${badge.label}-${index}`} badge={badge} />
                ))}
                {aside && <span className="flex items-center gap-2">{aside}</span>}
              </span>
            )}
            {text}
          </span>
        </button>
      ) : (
        <div className="panel-card-head flex min-w-0 items-center gap-2">
          {icon && <Icon name={icon} className="size-4 shrink-0 text-muted-foreground" />}
          {typeof title === 'string' ? (
            <span className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>
              {title}
            </span>
          ) : (
            <div className="min-w-0 flex-1 text-sm font-medium">{title}</div>
          )}
          {status && (
            <PanelBadge
              badge={status}
              defaultTestId={testId ? `${testId}-status` : undefined}
            />
          )}
          {badges !== undefined && badges.length > 0 && (
            <div
              className="panel-card-badges flex min-w-0 flex-wrap items-center gap-1"
              data-testid={testId ? `${testId}-badges` : undefined}
            >
              {badges.map((badge, index) => (
                <PanelBadge key={badge.testId ?? `${badge.label}-${index}`} badge={badge} />
              ))}
            </div>
          )}
          {aside && <span className="flex shrink-0 items-center gap-2">{aside}</span>}
        </div>
      )}

      {hasBody && (
        <div
          className="break-words text-xs text-muted-foreground"
          data-testid={testId ? `${testId}-body` : undefined}
        >
          {body}
        </div>
      )}

      {error && (
        <p
          className="break-words text-xs text-destructive"
          data-testid={testId ? `${testId}-error` : undefined}
        >
          {error}
        </p>
      )}

      {detailsList.map((block, index) => (
        <details
          key={block.testId ?? index}
          className="group min-w-0"
          data-testid={block.testId}
          {...(block.defaultOpen ? { open: true } : {})}
        >
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Icon
              name="arrow-right-s"
              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
            />
            {block.label ?? t('panelCard.details')}
          </summary>
          {block.fields && block.fields.length > 0 && (
            <div className="mt-1 grid grid-cols-1 gap-x-4 gap-y-0.5 min-w-0">
              {block.fields.map((field, fieldIndex) => (
                <div key={`${field.label}-${fieldIndex}`} data-testid={field.testId}>
                  <InfoField label={field.label} value={field.value} mono={field.mono} />
                </div>
              ))}
            </div>
          )}
          {block.content}
        </details>
      ))}

      {children}

      {actions && actions.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {actions.map((action) => (
            <PanelIconButton
              key={action.key}
              icon={action.icon}
              label={action.label}
              onClick={action.onClick}
              disabled={action.disabled}
              destructive={action.destructive}
              testId={action.testId ?? (testId ? `${testId}-${action.key}` : undefined)}
            />
          ))}
        </div>
      )}
    </li>
  )
}
