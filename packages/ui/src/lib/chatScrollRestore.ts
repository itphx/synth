/**
 * Восстановление позиции прокрутки ленты при монтировании/смене сессии.
 *
 * Почему отдельный модуль. `MessageList` уже в потолке размера, а логика
 * восстановления — самостоятельный автомат: кадры `requestAnimationFrame`,
 * `ResizeObserver` на контенте, якорь позиции и отмена по вводу человека.
 * Здесь же живёт чтение якоря (`readChatScrollAnchor`) — единственное место,
 * которое читает rect'ы групп.
 *
 * Ключевые правила (регресс на репорт владельца):
 *  - пока идёт восстановление, состояние принадлежит **ему** (`restoringRef`):
 *    программные присваивания `scrollTop` (виртуализатор/клип браузера) рождают
 *    события `scroll`, но не должны менять «приклеен к низу» и писать транзитный
 *    снимок в память;
 *  - восстановление обрывается только **реальным вводом** человека (`wheel`,
 *    `touchstart`, `pointerdown`, клавиши прокрутки), а не правкой `scrollTop`;
 *  - завершение — по стабилизации высоты (2 кадра подряд ±1px), бюджет — по
 *    времени и увеличенный кап кадров; по таймауту при `atBottom` доводим до
 *    низа, а не фиксируем середину;
 *  - при сохранённой середине и якоре позиция восстанавливается по **группе**
 *    (`[data-group-key]` + offset), а не по абсолютному `scrollTop`.
 */
import type { ChatScrollAnchor, ChatScrollState } from './chatScrollMemory'
import { isEditableEventTarget } from './shortcuts'

/** Допуск сравнения высоты между кадрами (px). */
const HEIGHT_STABLE_EPSILON = 1
/** Сколько кадров подряд высота должна совпасть, чтобы считать её стабильной. */
const HEIGHT_STABLE_FRAMES = 2

/**
 * Бюджет восстановления по времени (мс): высота может расти долго (догрузка
 * истории, markdown, шрифты), но бессрочно держать `restoringRef` нельзя.
 */
export const SCROLL_RESTORE_MAX_MS = 2200

/**
 * Страховочный кап кадров (нужен, когда часы стоят — ручной прогон кадров в
 * тестах; в браузере раньше срабатывает таймаут по времени).
 */
const SCROLL_RESTORE_MAX_FRAMES = 120

/** Клавиши, которыми человек прокручивает ленту с клавиатуры. */
const SCROLL_KEYS = new Set([
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Space',
  'Spacebar',
  'ArrowUp',
  'ArrowDown',
])

/** DOM-обёртка группы по ключу (для императивной прокрутки без CSS.escape). */
export function findGroupElement(root: HTMLElement, key: string): HTMLElement | null {
  const nodes = root.querySelectorAll<HTMLElement>('[data-group-key]')
  for (const node of nodes) {
    if (node.dataset.groupKey === key) return node
  }
  return null
}

/**
 * Якорь позиции по фактическому DOM: первая видимая сверху группа
 * (`rect.bottom > containerRect.top`) и её отступ от верха области прокрутки.
 *
 * Читает rect'ы — вызывается только на записи позиции (не на каждом
 * `syncScrollState`), ≤ 1 раза на кадр.
 */
export function readChatScrollAnchor(scrollEl: HTMLElement): ChatScrollAnchor | null {
  const box = scrollEl.getBoundingClientRect()
  const nodes = scrollEl.querySelectorAll<HTMLElement>('[data-group-key]')
  for (const node of nodes) {
    const key = node.dataset.groupKey
    if (!key) continue
    const rect = node.getBoundingClientRect()
    if (rect.bottom > box.top) return { groupKey: key, offset: rect.top - box.top }
  }
  return null
}

/** Есть ли у ленты реальная высота (пустая/схлопнутая — контент ещё не отрисован). */
function hasContent(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight + 1
}

/** Есть ли у элемента хоть какая-то раскладка (jsdom без мока отдаёт нули). */
function hasLayout(rect: DOMRect): boolean {
  return rect.height !== 0 || rect.top !== 0
}

export interface ChatScrollRestoreDeps {
  /** Текущий скролл-контейнер ленты (может появиться позже, напр. после разворота). */
  getScrollEl: () => HTMLElement | null
  /** Сохранённое состояние сессии (`null` — сессию ещё не запоминали → низ). */
  saved: ChatScrollState | null
  /** Индекс группы в текущих `groups` по ключу (`-1` — группы нет). */
  findGroupIndex: (groupKey: string) => number
  /** Виртуализирована ли лента сейчас. */
  isVirtualized: () => boolean
  /** Прокрутить виртуализатор к группе (вызывается один раз). */
  scrollToIndex: (index: number) => void
  /** Флаг восстановления: пока поднят, `useStickToBottom` не трогает состояние. */
  restoringRef: { current: boolean }
  /** Завершение восстановления: пересчитать состояние и записать итог в память. */
  onFinish: () => void
  /** Отмена ручным вводом: пересчитать состояние по факту. */
  onCancel: () => void
}

/**
 * Запустить восстановление и вернуть функцию-очистку (снятие флага, кадров,
 * наблюдателя и слушателей ввода). Очистка **не** меняет состояние ленты.
 */
export function startChatScrollRestore(deps: ChatScrollRestoreDeps): () => void {
  const { saved, getScrollEl, restoringRef } = deps
  const atBottom = !saved || saved.atBottom
  const targetTop = saved && !saved.atBottom ? Math.max(0, saved.scrollTop) : null
  const anchor =
    saved && !saved.atBottom && saved.anchor && saved.anchor.groupKey
      ? saved.anchor
      : null

  const startedAt = Date.now()
  let frames = 0
  let lastHeight = -1
  let stable = 0
  let done = false
  let raf: number | null = null
  let observer: ResizeObserver | null = null
  let indexScrolled = false
  let listenedEl: HTMLElement | null = null
  let keyTarget: Document | null = null

  const removeInputListeners = () => {
    if (listenedEl) {
      listenedEl.removeEventListener('wheel', onUserInput)
      listenedEl.removeEventListener('touchstart', onUserInput)
      listenedEl.removeEventListener('pointerdown', onPointerDown)
      listenedEl = null
    }
    if (keyTarget) {
      keyTarget.removeEventListener('keydown', onKeyDown)
      keyTarget = null
    }
  }

  const stop = () => {
    if (done) return
    done = true
    restoringRef.current = false
    if (raf != null) {
      cancelAnimationFrame(raf)
      raf = null
    }
    observer?.disconnect()
    observer = null
    removeInputListeners()
  }

  const finish = () => {
    if (done) return
    stop()
    deps.onFinish()
  }

  const cancelByInput = () => {
    if (done) return
    stop()
    deps.onCancel()
  }

  /**
   * Ввод человека по ленте: колесо и касание обрывают восстановление.
   * Правки `scrollTop` виртуализатором/клипом вводом не являются.
   */
  function onUserInput(): void {
    cancelByInput()
  }

  /**
   * Нажатие мыши/пальца обрывает restore только на самом контейнере (плоскость
   * ленты и скроллбар — драг ползунка приходит именно таковым `target`).
   * Обычный клик по сообщению/кнопке в первые кадры после возврата в сессию
   * восстановление не отменяет: `scrollTop` при этом не меняется.
   */
  function onPointerDown(event: PointerEvent): void {
    if (event.target === listenedEl) cancelByInput()
  }

  /**
   * Клавиши прокрутки обрывают restore только когда событие принадлежит ленте:
   * нажатие Space/стрелки в композере, поиске, любом поле ввода (или набор IME)
   * ленту не скроллит и потому не должно фиксировать неустоявшуюся позицию;
   * нажатие на `body` скроллит окно, а не ленту.
   */
  function onKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return
    if (isEditableEventTarget(event.target)) return
    if (!SCROLL_KEYS.has(event.key)) return
    const el = listenedEl
    if (!el) return
    const target = event.target
    if (!(target instanceof Node) || !el.contains(target)) return
    cancelByInput()
  }

  const bindInput = (el: HTMLElement) => {
    if (listenedEl === el) return
    removeInputListeners()
    listenedEl = el
    el.addEventListener('wheel', onUserInput, { passive: true })
    el.addEventListener('touchstart', onUserInput, { passive: true })
    el.addEventListener('pointerdown', onPointerDown, { passive: true })
    keyTarget = el.ownerDocument ?? null
    keyTarget?.addEventListener('keydown', onKeyDown)
  }

  /** Довести до абсолютной позиции: низ (`atBottom`) или сохранённый `scrollTop`. */
  const applyAbsolute = (): boolean => {
    const el = getScrollEl()
    if (!el) return false
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    const wanted = atBottom ? max : Math.min(targetTop ?? max, max)
    if (Math.abs(el.scrollTop - wanted) > 1) el.scrollTop = wanted
    const actualMax = Math.max(0, el.scrollHeight - el.clientHeight)
    const actualWanted = atBottom ? actualMax : Math.min(targetTop ?? actualMax, actualMax)
    return Math.abs(el.scrollTop - actualWanted) <= 1
  }

  /**
   * Довести группу-якорь до сохранённого отступа от верха контейнера.
   * Возвращает `true`, когда совпадение подтверждено фактическим rect'ом.
   */
  const alignAnchor = (el: HTMLElement, index: number, target: ChatScrollAnchor): boolean => {
    if (deps.isVirtualized() && !indexScrolled) {
      indexScrolled = true
      deps.scrollToIndex(index)
    }
    const groupEl = findGroupElement(el, target.groupKey)
    if (!groupEl) return false
    const rect = groupEl.getBoundingClientRect()
    if (!hasLayout(rect)) return false
    const box = el.getBoundingClientRect()
    const delta = rect.top - box.top - target.offset
    if (Math.abs(delta) > 1) {
      el.scrollTop = Math.max(0, el.scrollTop + delta)
      return false
    }
    return true
  }

  /** Применить целевую позицию; результат — подтверждена ли она фактически. */
  const applyPosition = (): boolean => {
    const el = getScrollEl()
    if (!el) return false
    bindInput(el)
    if (!atBottom && anchor) {
      const index = deps.findGroupIndex(anchor.groupKey)
      if (index >= 0) return alignAnchor(el, index, anchor)
      // Группы нет в текущих `groups` (история переписана/удалена) — фоллбэк
      // на сохранённый абсолютный `scrollTop`.
    }
    return applyAbsolute()
  }

  const trackHeight = (el: HTMLElement): boolean => {
    const height = el.scrollHeight
    if (lastHeight >= 0 && Math.abs(height - lastHeight) <= HEIGHT_STABLE_EPSILON) {
      stable += 1
    } else {
      stable = 0
    }
    lastHeight = height
    return stable >= HEIGHT_STABLE_FRAMES
  }

  const schedule = () => {
    raf = requestAnimationFrame(step)
  }

  const step = () => {
    raf = null
    if (done) return
    const el = getScrollEl()
    if (!el) {
      frames += 1
      if (frames >= SCROLL_RESTORE_MAX_FRAMES) {
        finish()
        return
      }
      schedule()
      return
    }
    const positioned = applyPosition()
    const heightStable = trackHeight(el)
    frames += 1
    if (heightStable && frames >= 2 && hasContent(el) && positioned) {
      finish()
      return
    }
    const elapsed = Date.now() - startedAt
    if (elapsed >= SCROLL_RESTORE_MAX_MS || frames >= SCROLL_RESTORE_MAX_FRAMES) {
      // Таймаут. Если человек был внизу — доводим до фактического низа и
      // оставляем `autoScroll=true` (RO-коррекция потом доработает при росте
      // высоты), а не фиксируем недокрученную середину.
      if (atBottom) applyAbsolute()
      else if (!anchor || deps.findGroupIndex(anchor.groupKey) < 0) applyAbsolute()
      finish()
      return
    }
    schedule()
  }

  // Первичная установка — сразу в layout-фазе (без «прыжка» на первом кадре).
  const initialEl = getScrollEl()
  if (initialEl) {
    bindInput(initialEl)
    applyPosition()
    // Поздний рост контента (догрузка истории, markdown, шрифты) — доводим
    // позицию сразу по факту изменения высоты, не дожидаясь кадра.
    const content = initialEl.firstElementChild
    if (content && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (!done) applyPosition()
      })
      observer.observe(content)
    }
  }
  schedule()

  return () => {
    stop()
  }
}
