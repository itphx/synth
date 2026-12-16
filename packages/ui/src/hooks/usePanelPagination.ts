import { useCallback, useEffect, useRef, useState } from 'react'

/** Порция строк, которую добавляет «ещё» и показывает кит списков правой панели. */
export const PANEL_LIST_CHUNK = 20

/**
 * Потолок страниц, которые список догружает за один клик. Защита от вечного
 * цикла: если страница не приносит строк, цикл выходит сам по гарду прогресса,
 * потолок — вторая страховка.
 */
const MAX_PANEL_PAGES = 20

export interface PanelPaginationOptions {
  /**
   * Всего строк на сервере (если серверной пагинации нет — равно `loaded`).
   * `null`/`undefined` — итог неизвестен (список отфильтрован на клиенте): тогда
   * кнопки «ещё» и «все» опираются на загруженное и наличие страниц.
   */
  total?: number | null
  /** Сколько строк уже загружено на клиенте (длина массива в сторе/состоянии). */
  loaded: number
  /** Есть ли ещё страницы на сервере (`next_offset !== null`). */
  hasMorePages?: boolean
  /** Догрузить следующую страницу; к моменту резолва промиса стор/массив уже обновлены. */
  loadPage?: () => Promise<void>
  /** Размер порции (по умолчанию `PANEL_LIST_CHUNK = 20`). */
  chunk?: number
  /** Смена ключа (фильтр/поиск/другой скоуп) сбрасывает видимую порцию к `chunk`. */
  resetKey?: string | number | boolean | null
}

export interface PanelPagination {
  /** Сколько строк показывать (`items.slice(0, shown)`). */
  shown: number
  /** Итог для пагинации (для подписи «все TOTAL»); `null` — неизвестен. */
  total: number | null
  canShowMore: boolean
  canShowAll: boolean
  canCollapse: boolean
  /** Сколько добавит клик «ещё» — то же число стоит в подписи. */
  moreCount: number
  loading: boolean
  showMore: () => void
  showAll: () => void
  collapse: () => void
}

interface PaginationMetrics {
  reachableTotal: number | null
  canShowMore: boolean
  canShowAll: boolean
  canCollapse: boolean
  moreCount: number
}

/**
 * Расчёт видимой порции: один и тот же для рендера и для async-циклов догрузки
 * (в циклах — на свежих рефах, а не на замыкании).
 */
function computeMetrics(args: {
  shown: number
  loaded: number
  total: number | null | undefined
  pagesLeft: boolean
  chunk: number
}): PaginationMetrics {
  const { shown, loaded, pagesLeft, chunk } = args
  const loadedHidden = Math.max(loaded - shown, 0)
  const expandedOnce = shown > chunk

  if (typeof args.total !== 'number' || !Number.isFinite(args.total)) {
    // Итог неизвестен: «ещё» есть, пока есть страницы или скрытые загруженные строки.
    const moreCount = pagesLeft ? chunk : Math.min(chunk, loadedHidden)
    const canShowMore = moreCount > 0 && (pagesLeft || loadedHidden > 0)
    return {
      reachableTotal: null,
      canShowMore,
      canShowAll: canShowMore && (pagesLeft || loadedHidden > chunk || expandedOnce),
      canCollapse: !pagesLeft && loadedHidden === 0 && shown > chunk,
      moreCount,
    }
  }

  const reachableTotal = pagesLeft ? Math.max(args.total, loaded) : loaded
  const remaining = Math.max(reachableTotal - shown, 0)
  const moreCount = pagesLeft
    ? Math.min(chunk, remaining)
    : Math.min(chunk, remaining, loadedHidden)
  return {
    reachableTotal,
    canShowMore: remaining > 0 && moreCount > 0,
    // «все TOTAL» есть всегда, когда есть что показать (как в левой панели:
    // «ещё N» и «все TOTAL» стоят рядом при наличии скрытых строк).
    canShowAll: remaining > 0,
    canCollapse: remaining === 0 && shown > chunk,
    moreCount,
  }
}

/**
 * Пагинация списка правой панели: порт футера группы проекта (`GroupNode`).
 *
 * Порция фиксированная (`chunk`, по умолчанию 20): «ещё N» добавляет ровно N
 * строк (при необходимости догружая страницы с сервера), «все TOTAL» догружает
 * все страницы и раскрывает список целиком, «Свернуть» возвращает порцию.
 */
export function usePanelPagination({
  total,
  loaded,
  hasMorePages,
  loadPage,
  chunk = PANEL_LIST_CHUNK,
  resetKey,
}: PanelPaginationOptions): PanelPagination {
  const [shown, setShown] = useState(chunk)
  const [loading, setLoading] = useState(false)

  // Новая выборка (фильтр/поиск/другой скоуп) — порция с начала.
  useEffect(() => {
    setShown(chunk)
  }, [resetKey, chunk])

  /**
   * Свежие значения пропов для async-циклов догрузки: замыкание держало бы
   * значения на момент клика, а после `await` стор уже обновлён. Ссылки
   * обновляются на каждом рендере.
   */
  const loadedRef = useRef(loaded)
  loadedRef.current = loaded
  const totalRef = useRef(total)
  totalRef.current = total
  const hasMorePagesRef = useRef(hasMorePages)
  hasMorePagesRef.current = hasMorePages
  const loadPageRef = useRef(loadPage)
  loadPageRef.current = loadPage
  const shownRef = useRef(shown)
  shownRef.current = shown
  const chunkRef = useRef(chunk)
  chunkRef.current = chunk
  const loadingRef = useRef(false)

  /** Есть ли ещё страницы на сервере и чем их догрузить. */
  const pagesLeftNow = useCallback(
    (): boolean => hasMorePagesRef.current === true && !!loadPageRef.current,
    [],
  )
  const pagesLeft = hasMorePages === true && !!loadPage

  /** Метрики порции для рендера (по текущим props). */
  const metrics = computeMetrics({ shown, loaded, total, pagesLeft, chunk })

  /** Итог для пагинации по свежим рефам (после `await`); `null` — неизвестен. */
  const reachableTotalNow = useCallback((): number | null => {
    return computeMetrics({
      shown: shownRef.current,
      loaded: loadedRef.current,
      total: totalRef.current,
      pagesLeft: pagesLeftNow(),
      chunk: chunkRef.current,
    }).reachableTotal
  }, [pagesLeftNow])

  /**
   * Догрузить страницы, пока загружено меньше `target` (или пока страницы не
   * кончились). Выход при отсутствии прогресса (`loaded` не вырос) и по
   * потолку `MAX_PANEL_PAGES`.
   */
  const loadUntil = useCallback(async (target: number): Promise<void> => {
    for (let page = 0; page < MAX_PANEL_PAGES; page += 1) {
      const loader = loadPageRef.current
      if (loadedRef.current >= target) break
      if (!hasMorePagesRef.current || !loader) break
      const before = loadedRef.current
      await loader()
      if (loadedRef.current === before) break
    }
  }, [])

  /** «Показать ещё N»: добавляет ровно N строк (столько же в подписи). */
  const showMore = useCallback(() => {
    if (loadingRef.current) return
    const m = computeMetrics({
      shown: shownRef.current,
      loaded: loadedRef.current,
      total: totalRef.current,
      pagesLeft: pagesLeftNow(),
      chunk: chunkRef.current,
    })
    if (!m.canShowMore || m.moreCount <= 0) return
    const target = shownRef.current + m.moreCount
    loadingRef.current = true
    setLoading(true)
    void (async () => {
      try {
        if (pagesLeftNow()) {
          await loadUntil(target)
        }
        const shownNow = shownRef.current
        setShown(Math.min(target, Math.max(loadedRef.current, shownNow)))
      } finally {
        loadingRef.current = false
        setLoading(false)
      }
    })()
  }, [loadUntil, pagesLeftNow])

  /** «Показать все (TOTAL)»: догружаем все страницы и раскрываем список целиком. */
  const showAll = useCallback(() => {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    void (async () => {
      try {
        if (pagesLeftNow()) {
          // Итог неизвестен — догружаем до конца страниц (потолок `MAX_PANEL_PAGES`).
          await loadUntil(reachableTotalNow() ?? Number.POSITIVE_INFINITY)
        }
        const reach = reachableTotalNow()
        setShown(reach ?? loadedRef.current)
      } finally {
        loadingRef.current = false
        setLoading(false)
      }
    })()
  }, [loadUntil, pagesLeftNow, reachableTotalNow])

  /** «Свернуть»: обратно к первой порции. */
  const collapse = useCallback(() => {
    setShown(chunkRef.current)
  }, [])

  return {
    shown,
    total: metrics.reachableTotal,
    canShowMore: metrics.canShowMore,
    canShowAll: metrics.canShowAll,
    canCollapse: metrics.canCollapse,
    moreCount: metrics.moreCount,
    loading,
    showMore,
    showAll,
    collapse,
  }
}
