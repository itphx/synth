// PanelListFooter: футер пагинации списков правой панели.
//
// Вид один в один с футером группы проекта в левой панели (`GroupNode`):
// серая подпись «Показать» и компактные кнопки «ещё N» / «все TOTAL» /
// «Свернуть» — как одна фраза, без рамок и разнесения по краям. Логика
// пагинации живёт в `usePanelPagination`; здесь только разметка ряда.

import type { PanelPagination } from '@/hooks/usePanelPagination'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

export interface PanelListFooterProps {
  pagination: PanelPagination
  /** Основа `data-testid`: `${testId}-footer`, `-more`, `-all`, `-collapse`. */
  testId: string
}

const FOOTER_BUTTON_CLASS =
  'text-left rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-60'

export function PanelListFooter({ pagination, testId }: PanelListFooterProps) {
  const { t } = useI18n()
  const {
    canShowMore,
    canShowAll,
    canCollapse,
    moreCount,
    total,
    loading,
    showMore,
    showAll,
    collapse,
  } = pagination

  if (!canShowMore && !canCollapse) return null

  return (
    <div className="flex items-center gap-2" data-testid={`${testId}-footer`}>
      {canShowMore ? (
        <>
          <span className="text-xs text-muted-foreground">{t('rightPanel.list.showLabel')}</span>
          <button
            type="button"
            data-testid={`${testId}-more`}
            onClick={() => showMore()}
            disabled={loading}
            className={FOOTER_BUTTON_CLASS}
          >
            {loading
              ? t('rightPanel.list.loading')
              : t('rightPanel.list.showMore', { count: String(moreCount) })}
          </button>
        </>
      ) : (
        <button
          type="button"
          data-testid={`${testId}-collapse`}
          onClick={() => collapse()}
          className={FOOTER_BUTTON_CLASS}
        >
          {t('rightPanel.list.collapse')}
        </button>
      )}
      {canShowMore && canShowAll && (
        <button
          type="button"
          data-testid={`${testId}-all`}
          onClick={() => showAll()}
          disabled={loading}
          className={cn(FOOTER_BUTTON_CLASS, 'shrink-0 opacity-80')}
        >
          {loading
            ? t('rightPanel.list.loading')
            : total === null
              ? t('rightPanel.list.showAllNoCount')
              : t('rightPanel.list.showAll', { count: String(total) })}
        </button>
      )}
    </div>
  )
}
