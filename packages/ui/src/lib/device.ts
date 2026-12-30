export type DeviceType = 'phone' | 'tablet' | 'desktop'

export const BREAKPOINTS = {
  phoneMax: 768,
  tabletMax: 1199,
  desktopMin: 1200,
} as const

const QUERIES = {
  phone: '(max-width: 768px)',
  tablet: '(min-width: 769px) and (max-width: 1199px)',
  desktop: '(min-width: 1200px)',
} as const

const POINTER_QUERIES = ['(pointer: coarse)'] as const

/** Порог «закреплённая панель на всю ширину»: уже этого — чат скрыт, панель занимает экран. */
export const DOCK_FULL_WIDTH_MAX = 600

/** Запрос «точного» указателя: мышь/трекпад, а не палец. */
const FINE_POINTER_QUERY = '(pointer: fine)'

const HUAWEI_BROWSER_RE = /HuaweiBrowser/i

/**
 * Huawei Browser имеет собственный «ночной режим» (настройка браузера), который
 * затемняет светлую тему приложения и игнорирует color-scheme. Для него страница
 * объявляется тёмной (см. pre-paint в index.html и updateBrowserChrome).
 */
export function isHuaweiBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  return HUAWEI_BROWSER_RE.test(navigator.userAgent)
}

function hasMatchMedia(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
}

/**
 * Применяет device-классы на <html>: device-phone / device-tablet / device-desktop
 * (по ширине вьюпорта) и pointer-coarse (есть грубый указатель).
 * Возвращает функцию отписки. Вызывать один раз при старте (main.tsx).
 */
export function initDeviceClasses(): () => void {
  if (!hasMatchMedia() || typeof document === 'undefined') {
    return () => {}
  }

  const root = document.documentElement
  const mqls = [
    window.matchMedia(QUERIES.phone),
    window.matchMedia(QUERIES.tablet),
    window.matchMedia(QUERIES.desktop),
    window.matchMedia(POINTER_QUERIES[0]),
  ]

  const apply = () => {
    root.classList.toggle('device-phone', mqls[0]!.matches)
    root.classList.toggle('device-tablet', mqls[1]!.matches)
    root.classList.toggle('device-desktop', mqls[2]!.matches)
    const coarse = mqls[3]!.matches
    root.classList.toggle('pointer-coarse', coarse)
  }

  apply()
  for (const mql of mqls) {
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', apply)
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(apply)
    }
  }

  return () => {
    for (const mql of mqls) {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', apply)
      } else if (typeof mql.removeListener === 'function') {
        mql.removeListener(apply)
      }
    }
  }
}

export function getDeviceType(): DeviceType {
  if (!hasMatchMedia()) return 'desktop'
  if (window.matchMedia(QUERIES.phone).matches) return 'phone'
  if (window.matchMedia(QUERIES.tablet).matches) return 'tablet'
  return 'desktop'
}

/**
 * Грубый указатель (палец, тач-устройство). Смотрим `matchMedia('(pointer: coarse)')`,
 * а также класс `pointer-coarse` на `<html>` (его ставит `initDeviceClasses`).
 * Без `matchMedia`/`document` (node/vitest) — тихий `false`.
 */
export function isCoarsePointer(): boolean {
  if (hasMatchMedia() && window.matchMedia(POINTER_QUERIES[0]).matches) return true
  if (typeof document !== 'undefined') {
    return document.documentElement?.classList?.contains('pointer-coarse') === true
  }
  return false
}

/**
 * Ставить ли автофокус в первое поле формы при монтировании — только при
 * **точном** указателе (`pointer: fine`: мышь/трекпад).
 *
 * Зачем: на телефоне автофокус поднимает экранную клавиатуру ещё до первого
 * действия человека, а форма входа вместе с фоллбеком «резерв 50vh + прокрутка»
 * (`components/auth/LoginForm.tsx`) уезжает вверх под фокусом. Фокус — это
 * следствие намерения, а не загрузки страницы.
 *
 * Отличие от `isCoarsePointer()`: там «неизвестно → ведём себя как на десктопе»
 * (подсказки не ломаются), здесь наоборот — «неизвестно → не фокусируем»:
 * неверный автофокус мешает сильнее, чем его отсутствие. `matchMedia` нет
 * (jsdom/SSR) — тихий `false`, а не догадка. Подписка на `change` не нужна:
 * возможность указателя за время жизни формы не меняется.
 */
export function shouldAutoFocus(): boolean {
  if (!hasMatchMedia()) return false
  return window.matchMedia(FINE_POINTER_QUERY).matches
}
