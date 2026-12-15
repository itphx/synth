// PanelSection: общие примитивы секций правой панели.
//
// Вкладка «Процессы» — три среза (терминалы, фоновые процессы, саб-агенты),
// и у каждого своя шапка (заголовок + счётчик) и пустой блок. Шапка терминалов
// рисуется в `TerminalsSection`, остальные — в `ProcessesTab`, поэтому формат
// задан здесь: иначе секции разъедутся по вёрстке.
//
// Два варианта раскладки:
//   • `PanelSection` — плоская секция (заголовок + содержимое без рамки) со
//     списком `PanelCard`: для динамических списков объектов. Счётчик в
//     заголовке — только число («ЗАГОЛОВОК · 3»), без слова-единицы.
//   • `PanelBlock` — блок-карточка в рамке (`rounded-lg border bg-card p-3`)
//     для фиксированных наборов: метрики, поля, настройки.

import type { ReactNode } from 'react'

import { Icon, type IconName } from '@/components/icon/Icon'

export interface PanelSectionProps {
  title: ReactNode
  children: ReactNode
  /** Числовой счётчик справа от заголовка («ЗАГОЛОВОК · 3»); без него «·» нет. */
  count?: string
  /** Действия справа от заголовка (кнопка «+» и т.п.). */
  actions?: ReactNode
  /** Основа `data-testid` секции и её заголовка/счётчика. */
  testId?: string
}

/** Плоская секция: заголовок и содержимое без рамки-карточки. */
export function PanelSection({ title, children, count, actions, testId }: PanelSectionProps) {
  return (
    <section className="space-y-2 min-w-0" data-testid={testId}>
      <PanelSectionHeader title={title} count={count} testId={testId} actions={actions} />
      {children}
    </section>
  )
}

export interface PanelBlockProps {
  /** Заголовок блока; без него шапка не рисуется. */
  title?: ReactNode
  /** Действия справа от заголовка (кнопка «+» и т.п.). */
  actions?: ReactNode
  /** Основа `data-testid` блока и его шапки. */
  testId?: string
  children: ReactNode
}

/**
 * Блок-карточка правой панели для фиксированных наборов (метрики, поля,
 * настройки): рамка и отступы, шапка — тот же `PanelSectionHeader` без счётчика.
 */
export function PanelBlock({ title, actions, testId, children }: PanelBlockProps) {
  return (
    <section
      className="min-w-0 rounded-lg border border-border bg-card p-3 space-y-2"
      data-testid={testId}
    >
      {title !== undefined && (
        <PanelSectionHeader title={title} testId={testId} actions={actions} />
      )}
      {children}
    </section>
  )
}

export interface PanelSectionHeaderProps {
  /** Заголовок секции («Терминалы», «Фоновые процессы», «Саб-агенты»). */
  title: ReactNode
  /** Числовой счётчик (без слова-единицы); без него «·» не рисуется. */
  count?: string
  /** Идентификатор секции — основа `data-testid`; без него атрибуты не ставятся. */
  testId?: string
  /** Действия справа от заголовка (кнопка «+» и т.п.). */
  actions?: ReactNode
}

/** Шапка секции: заголовок, счётчик и действия справа. */
export function PanelSectionHeader({ title, count, testId, actions }: PanelSectionHeaderProps) {
  return (
    <div className="flex min-h-4 items-center justify-between gap-2">
      <span className="flex min-w-0 items-baseline gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <span className="truncate" data-testid={testId ? `${testId}-title` : undefined}>
          {title}
        </span>
        {count !== undefined && (
          <>
            <span aria-hidden="true">·</span>
            <span
              className="shrink-0 normal-case"
              data-testid={testId ? `${testId}-count` : undefined}
            >
              {count}
            </span>
          </>
        )}
      </span>
      {actions !== undefined && (
        <div className="flex shrink-0 items-center gap-1 -my-1">{actions}</div>
      )}
    </div>
  )
}

export interface PanelSectionEmptyProps {
  /** Иконка вида сущности (пустой блок — крупный, с подсказкой). */
  icon: IconName
  /** Заголовок пустого состояния. */
  title: string
  /** Подсказка под заголовком (необязательна). */
  hint?: string
  /** Идентификатор блока — основа `data-testid`. */
  testId: string
  /** Действие под подсказкой (напр. кнопка «Создать план»). */
  action?: ReactNode
}

/** Пустое состояние секции: иконка, заголовок, подсказка. */
export function PanelSectionEmpty({ icon, title, hint, testId, action }: PanelSectionEmptyProps) {
  return (
    <div
      className="rounded-lg border border-border bg-surface-inset px-3 py-8 text-center text-muted-foreground"
      data-testid={testId}
    >
      <Icon name={icon} className="mx-auto mb-2 size-8 opacity-40" />
      <p className="text-sm">{title}</p>
      {hint && <p className="mt-1 text-xs opacity-80">{hint}</p>}
      {action && <div className="pt-3">{action}</div>}
    </div>
  )
}
