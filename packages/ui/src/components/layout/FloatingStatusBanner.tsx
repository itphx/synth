// Общий вид неблокирующих предупреждающих баннеров: жёлтый плавающий
// скруглённый прямоугольник по центру поверх размытого содержимого UI.
//
// Используется баннером «нет связи» (`ConnectionStatus`) и баннером обрыва БД
// (`StorageBanners`, ветка `disconnected`). Оба не блокируют работу: оверлей и
// подложка размытия — `pointer-events-none`, кликабельна только карточка.
// `z-40` — ниже модалок (`z-50`), они остаются поверх.
import type { ReactNode } from 'react'
import { Icon, type IconName } from '@/components/icon/Icon'

interface FloatingStatusBannerProps {
  /** `data-testid` карточки (она же корень баннера и `role="status"`). */
  testId: string
  icon: IconName
  /** Заголовок рядом с иконкой. */
  title: ReactNode
  /** Основной текст под заголовком. */
  message?: ReactNode
  /** Дополнительные факты под текстом (например, время обрыва). */
  meta?: ReactNode
  /** Кнопки действий в нижнем ряду карточки. */
  actions?: ReactNode
  /** Значение `data-phase` (фаза транспорта) — вешается на карточку. */
  dataPhase?: string
}

export function FloatingStatusBanner({
  testId,
  icon,
  title,
  message,
  meta,
  actions,
  dataPhase,
}: FloatingStatusBannerProps) {
  return (
    <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center p-4">
      {/* Подложка размытия: гасит резкость фона, чтобы карточка читалась в обеих
          темах. Клики не перехватывает — UI под баннером остаётся живым. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-background/40 backdrop-blur-md"
      />
      {/* Карточка: заливка жёлтая и непрозрачная — основа `bg-card` плюс
          абсолютный слой-тинт палитры предупреждения. Только `bg-status-warning/5`
          без основы на размытом контенте не читается. */}
      <div
        role="status"
        data-testid={testId}
        data-phase={dataPhase}
        className="pointer-events-auto relative w-full max-w-md overflow-hidden rounded-2xl border border-status-warning/20 bg-card text-status-warning shadow-xl"
      >
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-status-warning/10" />
        <div className="relative flex flex-col gap-2 p-4">
          <div className="flex items-center gap-2">
            <Icon name={icon} className="size-4 shrink-0 text-status-warning" aria-hidden="true" />
            <div className="min-w-0 text-sm font-semibold">{title}</div>
          </div>
          {message != null && <div className="text-xs opacity-90">{message}</div>}
          {meta != null && <div className="flex flex-col gap-0.5 text-xs opacity-80">{meta}</div>}
          {actions != null && (
            <div className="mt-1 flex flex-wrap items-center justify-end gap-2">{actions}</div>
          )}
        </div>
      </div>
    </div>
  )
}
