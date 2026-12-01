/**
 * «Приклеен к низу» ленты чата — **единый шов** автоскролла (ADR-118 §5).
 *
 * Зачем отдельный хук. Раньше низ держали три независимых механизма: эффект
 * автоскролла по изменению `messages`/живого текста (`livePartsSize`), запись
 * `data-scroll-shadow` только из `handleScroll` и восстановление позиции после
 * смены сессии. Следствия (репорт владельца):
 *
 *  - **каждый** завершённый вызов инструмента сдвигал ленту на 1–2px вверх:
 *    `tool_call.result` меняет `status/completedAt/result` частей, но не
 *    `text`/`raw`, поэтому селектор `livePartsSize` не менялся — автоскролл не
 *    срабатывал, а высота карточки уже выросла;
 *  - на этапе размышлений лента не доходила до низа на 1–2px, и включалось
 *    затенение снизу: маска считалась с порогом `> 1` и только по `scroll`,
 *    а `scrollToBottom` ставил `top: scrollHeight` (клип по
 *    `scrollHeight - clientHeight` не сверялся), плюс дробные размеры масштаба
 *    UI (`--chat-scale`/`--ui-scale`, 0.75…1.5).
 *
 * Здесь высота контента отслеживается `ResizeObserver` (он видит **факт** роста
 * — включая `measureElement` виртуализатора), а после коррекции состояние
 * пересчитывается сразу, не дожидаясь события `scroll`. Пороги и «довести до
 * низа» — чистые функции `lib/chatStickToBottom.ts`.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  SCROLL_EDGE_EPSILON,
  applyScrollShadow,
  scrollGap,
  scrollMax,
  snapToBottom,
} from '@/lib/chatStickToBottom'
import { readChatScroll, rememberChatScroll, type ChatScrollState } from '@/lib/chatScrollMemory'

/**
 * Порог «приклеен к низу» для автоскролла (px) — **порог ручного отрыва**.
 *
 * Намеренно больше допуска маски ({@link SCROLL_EDGE_EPSILON}): маска обязана
 * гаснуть ровно внизу, а флаг автоскролла — про намерение человека. Случайный
 * сдвиг на пару пикселей (тачпад, инерция колеса) не должен отрывать ленту от
 * низа: пока зазор меньше этого порога, новые сообщения и рост контента
 * продолжают держать низ.
 */
const STICK_THRESHOLD = 60

export interface UseStickToBottomOptions {
  /** Контейнер прокрутки ленты (`.chat-scroll-container`). */
  scrollRef: RefObject<HTMLElement | null>
  /** Сессия, чью позицию прокрутки помним (`null` — не помним). */
  sessionId?: string | null
  /**
   * Идёт восстановление позиции после отрисовки ленты.
   *
   * Пока флаг поднят, коррекция не вмешивается: восстановление само доводит
   * `scrollTop` (в том числе до запомненной середины ленты).
   */
  restoringRef: RefObject<boolean>
}

export interface StickToBottomApi {
  /** «Приклеен к низу»: новые сообщения и рост контента держат низ. */
  autoScroll: boolean
  /** Снять/поставить «приклеен» вручную (догрузка истории, восстановление). */
  setAutoScroll: (value: boolean) => void
  /** Показывать кнопку «вниз». */
  showScrollBtn: boolean
  /** Обработчик `scroll` контейнера. */
  handleScroll: () => void
  /** Довести до фактического низа (`smooth: false` — мгновенно). */
  scrollToBottom: (smooth?: boolean) => void
  /** Пересчитать состояние прокрутки (маска, кнопка, «приклеен», память). */
  syncScrollState: (remember?: boolean) => void
  /** Колбэк-ref контента ленты: включает наблюдение за высотой. */
  observeContent: (node: HTMLElement | null) => void
}

export function useStickToBottom({
  scrollRef,
  sessionId = null,
  restoringRef,
}: UseStickToBottomOptions): StickToBottomApi {
  /**
   * «Приклеен к низу» — флаг **сессии**: вкладки чата не размонтируются при
   * переключении, поэтому стартовое значение берётся из памяти сессии, а дальше
   * его ведут прокрутка и восстановление позиции.
   */
  const [autoScroll, setAutoScrollState] = useState<boolean>(
    () => (sessionId ? readChatScroll(sessionId)?.atBottom : null) ?? true,
  )
  const [showScrollBtn, setShowScrollBtn] = useState(false)

  /**
   * Актуальное значение «приклеен» для `ResizeObserver`.
   *
   * Наблюдатель создаётся один раз (пересоздание на каждом рендере — утечка и
   * лишние вызовы), поэтому состояние читается из ref: замыкание с `autoScroll`
   * было бы устаревшим и утаскивало ленту вниз после ручного отрыва.
   */
  const autoScrollRef = useRef(autoScroll)

  /** Последний снимок прокрутки — для памяти сессии (синхронный, см. ниже). */
  const scrollStateRef = useRef<(ChatScrollState & { sessionId: string }) | null>(null)
  /** Запланированная запись памяти (троттлинг по кадру). */
  const memoryFrameRef = useRef<number | null>(null)

  /** Узел контента под наблюдением (меняется, когда лента пересоздаётся). */
  const contentRef = useRef<HTMLElement | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)

  /** Единственная точка записи флага: ref и состояние не расходятся. */
  const setAutoScroll = useCallback((value: boolean) => {
    autoScrollRef.current = value
    setAutoScrollState(value)
  }, [])

  /**
   * Пересчитать состояние прокрутки по фактическим размерам контейнера:
   * «приклеен к низу», кнопка «вниз», затенение краёв и — опционально — запись
   * позиции в память сессии.
   *
   * Вызывается из обработчика `scroll`, из `ResizeObserver` контента и из
   * `scrollToBottom`: иначе маска и кнопка ждали бы события `scroll`, которого
   * при программном сдвиге/росте высоты может не быть вовсе.
   */
  const syncScrollState = useCallback(
    (remember = true) => {
      const el = scrollRef.current
      if (!el) return
      const gap = scrollGap(el)
      // Автоскролл — по порогу ручного отрыва, маска — по фактическому зазору
      // (допуск на дробные пиксели масштаба UI).
      const stick = gap < STICK_THRESHOLD
      setAutoScroll(stick)
      setShowScrollBtn(!stick && el.scrollHeight > el.clientHeight + 100)
      applyScrollShadow(el)

      if (!remember || !sessionId) return
      // Снимок — сразу (его прочтёт размонтирование/скрытие ленты), запись — не
      // чаще кадра: `scroll` приходит десятками событий в секунду.
      scrollStateRef.current = { sessionId, atBottom: stick, scrollTop: el.scrollTop }
      if (memoryFrameRef.current != null) return
      memoryFrameRef.current = requestAnimationFrame(() => {
        memoryFrameRef.current = null
        const state = scrollStateRef.current
        if (!state) return
        rememberChatScroll(state.sessionId, {
          atBottom: state.atBottom,
          scrollTop: state.scrollTop,
        })
      })
    },
    [scrollRef, sessionId, setAutoScroll],
  )

  /**
   * Довести ленту до фактического низа.
   *
   * `top` — именно `scrollHeight - clientHeight` (а не `scrollHeight`): при
   * дробных размерах браузер клипует значение сам, и между клипом и «идеалом»
   * оставался зазор 1–2px. После установки — сверка (`snapToBottom`).
   */
  const scrollToBottom = useCallback(
    (smooth = true) => {
      const el = scrollRef.current
      if (!el) return
      if (smooth && typeof el.scrollTo === 'function') {
        el.scrollTo({ top: scrollMax(el), behavior: 'smooth' })
      } else {
        snapToBottom(el)
        // Состояние — сразу: программный сдвиг `scroll` не гарантирует.
        syncScrollState(false)
      }
      setAutoScroll(true)
      setShowScrollBtn(false)
    },
    [scrollRef, setAutoScroll, syncScrollState],
  )

  /**
   * Коррекция по факту изменения высоты контента (и размера контейнера).
   *
   * `ResizeObserver` доставляет колбэк после раскладки и **до отрисовки**, т.е.
   * это layout-фаза: сдвиг не виден как «прыжок». Сверка после установки
   * обязательна — высота могла измениться ещё раз, пока мы ставили `scrollTop`.
   */
  const correct = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    // Позицию держит восстановление после смены сессии — не мешаем.
    if (restoringRef.current) return
    // Сравнение с допуском — защита от цикла «RO → скролл → RO»: уже внизу
    // писать `scrollTop` нельзя, иначе каждый вызов RO дёргал бы раскладку.
    if (autoScrollRef.current && scrollMax(el) - el.scrollTop > SCROLL_EDGE_EPSILON) {
      snapToBottom(el)
    }
    // Состояние пересчитываем **всегда** (не только после коррекции): маска и
    // кнопка должны отражать факт сразу, иначе затенение «залипает» на 1–2px.
    syncScrollState(false)
  }, [restoringRef, scrollRef, syncScrollState])

  const observeContent = useCallback(
    (node: HTMLElement | null) => {
      contentRef.current = node
      const observer = observerRef.current
      if (!observer) return
      observer.disconnect()
      if (node) observer.observe(node)
      const el = scrollRef.current
      if (el) observer.observe(el)
    },
    [scrollRef],
  )

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      correct()
    })
    observerRef.current = observer
    const content = contentRef.current
    if (content) observer.observe(content)
    const el = scrollRef.current
    if (el) observer.observe(el)
    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [correct, scrollRef])

  const handleScroll = useCallback(() => {
    syncScrollState(true)
  }, [syncScrollState])

  /**
   * Память позиции прокрутки: последний снимок фиксируем синхронно при
   * размонтировании/смене сессии — запись в память троттлится кадром, и без
   * снимка последний сдвиг терялся.
   */
  useEffect(() => {
    const sid = sessionId
    return () => {
      if (memoryFrameRef.current != null) {
        cancelAnimationFrame(memoryFrameRef.current)
        memoryFrameRef.current = null
      }
      const state = scrollStateRef.current
      // Снимок мог остаться от прошлой сессии — чужой позиции не приписываем.
      if (sid && state && state.sessionId === sid) {
        rememberChatScroll(sid, { atBottom: state.atBottom, scrollTop: state.scrollTop })
      }
      scrollStateRef.current = null
    }
  }, [sessionId])

  return {
    autoScroll,
    setAutoScroll,
    showScrollBtn,
    handleScroll,
    scrollToBottom,
    syncScrollState,
    observeContent,
  }
}
