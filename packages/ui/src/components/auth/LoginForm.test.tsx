import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('@/lib/i18n', () => {
  /**
   * Мок отдаёт **сам ключ** (на этом держатся проверки вроде «в тексте есть
   * `login.serverUnreachable`»), но для ключей с параметрами подставляет
   * значения — иначе обратный отсчёт («Попробуйте через 30 с») не проверить.
   */
  const templates: Record<string, string> = {
    'login.rateLimited': 'Слишком много попыток входа',
    'login.rateLimitedRetry': 'Попробуйте через {seconds} с.',
    'login.noInstanceAccess': 'Нет доступа к этому инстансу. Обратитесь к администратору.',
  }
  const t = (key: string, params?: Record<string, string | number>) => {
    const template = templates[key] ?? key
    if (!params) return template
    return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''))
  }
  return { useI18n: () => ({ t }) }
})

/** Мутабельное состояние authStore: компонент читает возможности сервера (oidc/debug/deployment) из стора. */
const authState = vi.hoisted(() => ({
  login: vi.fn(),
  loginWithPassword: vi.fn(),
  initialize: vi.fn(),
  retry: vi.fn(),
  isLoading: false,
  error: null as string | null,
  errorCode: null as string | null,
  retryAfterSeconds: null as number | null,
  clearError: vi.fn(),
  oidcEnabled: false,
  debugMode: false,
  deployment: null as 'standalone' | 'managed' | null,
  authPhase: 'guest' as 'checking' | 'authenticated' | 'guest' | 'unreachable',
}))

vi.mock('@/stores/authStore', () => ({
  useAuthStore: (selector?: (s: typeof authState) => unknown) =>
    selector ? selector(authState) : authState,
}))

vi.mock('@/lib/api/client', () => ({
  api: {
    getUsers: vi.fn(),
  },
}))

vi.mock('@/lib/api/synthApi', () => ({
  synthApi: {
    getHybridStatus: vi.fn(),
  },
}))

import { api } from '@/lib/api/client'
import { synthApi } from '@/lib/api/synthApi'
import { LoginForm } from './LoginForm'
import { AuthGate } from './AuthGate'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: { host: HTMLElement; root: Root }[] = []

async function renderLoginForm(): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ host, root })
  await act(async () => {
    root.render(<LoginForm />)
  })
  // эффекты (debug-users / hybrid) асинхронные — даём микротаскам завершиться
  await act(async () => {})
  await act(async () => {})
  return host
}

function getInput(host: HTMLElement, selector: string): HTMLInputElement {
  const el = host.querySelector(selector)
  expect(el).toBeTruthy()
  return el as HTMLInputElement
}

function getLabel(host: HTMLElement, id: string): HTMLLabelElement {
  const label = host.querySelector(`label[for="${id}"]`)
  expect(label).toBeTruthy()
  return label as HTMLLabelElement
}

function getSubmitButton(host: HTMLElement): HTMLButtonElement {
  const button = host.querySelector('form button[type="submit"]')
  expect(button).toBeTruthy()
  return button as HTMLButtonElement
}

/** Ввод в контролируемое поле React: нативное значение + событие `input`. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/**
 * Клавиатурное событие с заданным состоянием Caps Lock: jsdom сам `CapsLock` не
 * отдаёт, поэтому `getModifierState` подменяется на нативном событии — React
 * делегирует в него из синтетического.
 */
async function pressKeyWithCapsLock(
  input: HTMLInputElement,
  capsLock: boolean,
  type: 'keydown' | 'keyup' = 'keydown',
  key = 'a',
): Promise<void> {
  await act(async () => {
    const event = new KeyboardEvent(type, { key, bubbles: true })
    Object.defineProperty(event, 'getModifierState', {
      configurable: true,
      value: (key: string) => (key === 'CapsLock' ? capsLock : false),
    })
    input.dispatchEvent(event)
  })
}

/**
 * Нажатие самой клавиши Caps Lock. `reported` — что движок вернёт в
 * `getModifierState('CapsLock')`: часть движков (Chromium) на этой клавише
 * отдаёт состояние **до** переключения, то есть устаревшее значение.
 */
async function pressCapsLockKey(
  input: HTMLInputElement,
  reported: boolean,
  type: 'keydown' | 'keyup',
): Promise<void> {
  await pressKeyWithCapsLock(input, reported, type, 'CapsLock')
}

/**
 * Ввод одного символа «как от руки»: нативное значение + `InputEvent` с `data`
 * и `inputType` (по `data` форма судит о регистре и лечит подсказку Caps Lock).
 * Автозаполнение отличается тем, что `data` в событии нет.
 */
async function typeChar(input: HTMLInputElement, char: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, input.value + char)
    input.dispatchEvent(
      new InputEvent('input', { data: char, inputType: 'insertText', bubbles: true }),
    )
  })
}

/** Подсказка Caps Lock (её нет — `null`). */
function capsHint(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>('#synth-login-capslock')
}

/**
 * Зажатие Shift: при нём регистр набранной буквы обратен состоянию Caps Lock,
 * поэтому самолечение подсказки по вводу букву не трогает. `capsLock` — отчёт
 * движка о Caps Lock (свежий: Shift его не меняет).
 */
async function pressShift(input: HTMLInputElement, capsLock: boolean): Promise<void> {
  await act(async () => {
    const event = new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, bubbles: true })
    Object.defineProperty(event, 'getModifierState', {
      configurable: true,
      value: (key: string) => (key === 'CapsLock' ? capsLock : false),
    })
    input.dispatchEvent(event)
  })
}

/**
 * Заглушка `matchMedia` для автофокуса: jsdom `matchMedia` не даёт (а без него
 * `shouldAutoFocus` молчит — фокуса нет, и тест прошёл бы вхолостую).
 * `fine: true` — мышь/трекпад, `false` — палец (coarse), как на телефоне.
 */
function stubPointer(fine: boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(pointer: fine)' ? fine : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  // Дефолт: возможности сервера пусты, LoginForm рендерится в API-key ветке.
  authState.oidcEnabled = false
  authState.debugMode = false
  authState.deployment = null
  authState.error = null
  authState.errorCode = null
  authState.retryAfterSeconds = null
  authState.isLoading = false
  authState.authPhase = 'guest'
  vi.mocked(api.getUsers).mockResolvedValue({ users: [] })
})

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  vi.restoreAllMocks()
  // Заглушки `matchMedia` (автофокус) живут до конца теста — снимаем их здесь,
  // чтобы «нет matchMedia» в соседних сценариях оставалось правдой jsdom.
  vi.unstubAllGlobals()
})

describe('LoginForm: атрибуты полей для автозаполнения', () => {
  it('OIDC-режим: username/password размечены id/name/autocomplete и связаны с label', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    // Форма целиком размечена для менеджеров паролей
    const form = host.querySelector('form')
    expect(form).toBeTruthy()
    expect(form!.getAttribute('name')).toBe('synth-login')
    expect(form!.getAttribute('autocomplete')).toBe('on')

    // Логин
    const username = getInput(host, '#synth-login-username')
    expect(username.tagName).toBe('INPUT')
    expect(username.getAttribute('type')).toBe('text')
    expect(username.getAttribute('name')).toBe('username')
    expect(username.getAttribute('autocomplete')).toBe('username')
    expect(username.getAttribute('id')).toBe('synth-login-username')
    expect(getLabel(host, 'synth-login-username').htmlFor).toBe(username.id)

    // Пароль
    const password = getInput(host, '#synth-login-password')
    expect(password.getAttribute('type')).toBe('password')
    expect(password.getAttribute('name')).toBe('password')
    expect(password.getAttribute('autocomplete')).toBe('current-password')
    expect(password.getAttribute('id')).toBe('synth-login-password')
    expect(getLabel(host, 'synth-login-password').htmlFor).toBe(password.id)

    // Managed-сервер: /hybrid/status не запрашиваем (эндпоинта нет → без 404-шума).
    expect(synthApi.getHybridStatus).not.toHaveBeenCalled()
  })

  it('managed + oidcEnabled: с первого кадра есть И логин, И пароль (нет password-only формы)', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    // Оба поля присутствуют сразу — менеджер паролей не увидит промежуточную форму
    // с одиноким полем пароля и не перепутает слоты логина/пароля.
    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')
    expect(username.getAttribute('type')).toBe('text')
    expect(username.getAttribute('autocomplete')).toBe('username')
    expect(password.getAttribute('type')).toBe('password')
    expect(host.querySelector('#synth-login-apikey')).toBeNull()
  })

  it('режим API-ключа: поле не выглядит как пароль учётной записи', async () => {
    authState.oidcEnabled = false
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    const apiKey = getInput(host, '#synth-login-apikey')
    expect(apiKey.getAttribute('type')).toBe('password')
    expect(apiKey.getAttribute('name')).toBe('apiKey')
    expect(apiKey.getAttribute('autocomplete')).toBe('off')
    expect(getLabel(host, 'synth-login-apikey').htmlFor).toBe(apiKey.id)

    // name не подсказывает браузеру, что это логин/пароль учётной записи
    const name = apiKey.getAttribute('name') ?? ''
    expect(name).not.toMatch(/username|password/i)

    // В API-key ветке поля логина учётной записи нет
    expect(host.querySelector('#synth-login-username')).toBeNull()
  })

  it('AuthGate в фазе unreachable не показывает форму входа', async () => {
    authState.authPhase = 'unreachable'
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    mounted.push({ host, root })
    await act(async () => {
      root.render(
        <AuthGate>
          <div data-testid="app-content" />
        </AuthGate>,
      )
    })
    await act(async () => {})

    expect(host.querySelector('[data-testid="auth-unreachable"]')).toBeTruthy()
    expect(host.querySelector('form')).toBeNull()
    expect(host.querySelector('#synth-login-apikey')).toBeNull()
    expect(host.querySelector('[data-testid="app-content"]')).toBeNull()
  })

  it('debug-режим: триггер выбора пользователя размечен id и связан с label', async () => {
    authState.oidcEnabled = false
    authState.debugMode = true
    authState.deployment = 'managed'
    vi.mocked(api.getUsers).mockResolvedValue({
      users: [{ id: 'u1', username: 'admin' }],
    })

    const host = await renderLoginForm()

    // Нативный <select> заменён китовым Base UI Select: триггер — кнопка с ролью combobox.
    const trigger = host.querySelector('#synth-login-username')
    expect(trigger).toBeTruthy()
    expect(trigger!.getAttribute('role')).toBe('combobox')
    expect(getLabel(host, 'synth-login-username').htmlFor).toBe(trigger!.id)
  })
})

describe('LoginForm: клавиатура на мобильном', () => {
  const originalScrollTo = HTMLElement.prototype.scrollTo
  let scrollToMock: ReturnType<typeof vi.fn>

  /**
   * Видимая область экрана. `setHeight` имитирует открытие/закрытие клавиатуры:
   * Android (interactive-widget=resizes-content) и iOS уменьшают visualViewport.
   */
  function installViewport(height: number): { setHeight: (next: number) => void } {
    vi.stubGlobal('innerHeight', height)
    const viewport = {
      width: 400,
      height,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as unknown as VisualViewport
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
    return {
      setHeight: (next: number) => {
        ;(viewport as unknown as { height: number }).height = next
      },
    }
  }

  function screenEl(host: HTMLElement): HTMLElement {
    const el = host.querySelector('.login-screen')
    expect(el).toBeTruthy()
    return el as HTMLElement
  }

  beforeEach(() => {
    // Фейковые таймеры — только таймеры: React-шедулер на MessageChannel не трогаем.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    scrollToMock = vi.fn()
    // В jsdom нет Element.prototype.scrollTo — стаб нужен, чтобы проверить прокрутку.
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      writable: true,
      value: scrollToMock,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete (window as unknown as Record<string, unknown>).visualViewport
    if (originalScrollTo) {
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value: originalScrollTo,
      })
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollTo
    }
  })

  it('видимая область уменьшилась: резерв не включается и прокрутки нет', async () => {
    const viewport = installViewport(800)
    const host = await renderLoginForm()
    const input = getInput(host, '#synth-login-apikey')

    act(() => {
      input.focus()
    })
    // Браузер «сообщает» клавиатуру: видимая область уменьшилась.
    viewport.setHeight(500)

    await act(async () => {
      vi.advanceTimersByTime(600)
      vi.advanceTimersByTime(400)
    })

    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(false)
    expect(scrollToMock).not.toHaveBeenCalled()
  })

  it('видимая область не изменилась: включается фоллбек (резерв + прокрутка)', async () => {
    installViewport(800)
    const host = await renderLoginForm()
    const input = getInput(host, '#synth-login-apikey')

    act(() => {
      input.focus()
    })

    await act(async () => {
      vi.advanceTimersByTime(600)
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(true)
    // Прокрутка отложена: сначала клавиатуре/лейауту дают раскрыться.
    expect(scrollToMock).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(scrollToMock).toHaveBeenCalledTimes(1)
    expect(scrollToMock).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })
  })

  it('blur снимает резерв и сбрасывает состояние', async () => {
    installViewport(800)
    const host = await renderLoginForm()
    const input = getInput(host, '#synth-login-apikey')

    act(() => {
      input.focus()
    })
    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(true)

    act(() => {
      input.blur()
    })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(false)
    // Возврат формы наверх после снятия резерва.
    expect(scrollToMock).toHaveBeenCalledTimes(2)
    expect(scrollToMock).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' })
  })

  it('переход фокуса между полями не сбрасывает и не пересчитывает резерв', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    installViewport(800)
    const host = await renderLoginForm()
    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')

    act(() => {
      username.focus()
    })
    await act(async () => {
      vi.advanceTimersByTime(900)
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(true)
    expect(scrollToMock).toHaveBeenCalledTimes(1)

    // Уход фокуса с первого поля и приход на второе внутри blur-задержки (200 мс).
    act(() => {
      username.blur()
    })
    act(() => {
      vi.advanceTimersByTime(100)
      password.focus()
    })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })

    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(true)
    // Повторного фокуса/прокрутки нет — резерв уже включён.
    expect(scrollToMock).toHaveBeenCalledTimes(1)
  })

  it('первый фокус сообщил клавиатуру: второе поле после blur не включает резерв повторно', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    const viewport = installViewport(800)
    const host = await renderLoginForm()
    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')

    act(() => {
      username.focus()
    })
    viewport.setHeight(500)
    await act(async () => {
      vi.advanceTimersByTime(600)
    })
    // Браузер сообщил клавиатуру — резерв не нужен.
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(false)

    // Полный уход фокуса позже blur-задержки: визуальный резерв снят,
    // но вердикт «клавиатура сообщается» должен сохраниться.
    act(() => {
      username.blur()
    })
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(false)

    // Второе поле при уже уменьшенной области: базовая высота маленькая,
    // уменьшения нет — но детект запускаться не должен.
    act(() => {
      password.focus()
    })
    await act(async () => {
      vi.advanceTimersByTime(600)
    })

    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(false)
    // Единственный scrollTo — возврат наверх после blur (top: 0), прокрутки вниз нет.
    expect(scrollToMock).toHaveBeenCalledTimes(1)
    expect(scrollToMock).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' })
  })

  it('после фоллбека повторный фокус включает резерв сразу, без нового окна детекта', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    installViewport(800)
    const host = await renderLoginForm()
    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')

    act(() => {
      username.focus()
    })
    await act(async () => {
      vi.advanceTimersByTime(600)
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(true)
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(scrollToMock).toHaveBeenCalledTimes(1)

    act(() => {
      username.blur()
    })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(false)
    expect(scrollToMock).toHaveBeenCalledTimes(2)

    // Режим fallback запомнен: класс возвращается сразу, не через 600 мс детекта.
    act(() => {
      password.focus()
    })
    expect(screenEl(host).classList.contains('login-screen--keyboard')).toBe(true)
    expect(scrollToMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(scrollToMock).toHaveBeenCalledTimes(3)
  })
})

describe('LoginForm: «сервер недоступен» отдельно от «неверный пароль»', () => {
  it('OFFLINE → блок с заголовком, подсказкой и кнопкой повтора', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    authState.error = 'Сервер недоступен: не удалось получить OIDC-параметры'
    authState.errorCode = 'OFFLINE'

    const host = await renderLoginForm()

    const block = host.querySelector('[data-testid="login-server-unreachable"]')
    expect(block).toBeTruthy()
    expect(host.textContent).toContain('login.serverUnreachable')
    expect(host.textContent).toContain('login.serverUnreachableHint')
    // Текст сервера сохранён — причина видна пользователю.
    expect(host.textContent).toContain('OIDC-параметры')

    const retry = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === 'login.retry',
    ) as HTMLButtonElement | undefined
    expect(retry).toBeTruthy()
    expect(retry!.disabled).toBe(false)

    await act(async () => {
      retry!.click()
    })
    // Повтор — повторная отправка формы (тот же вход по паролю).
    expect(authState.loginWithPassword).toHaveBeenCalledTimes(1)
  })

  it('401 (неверный пароль) → прежний красный блок без offline-кнопки', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    authState.error = 'Не удалось войти: Неверный логин или пароль'
    authState.errorCode = 'UNAUTHORIZED'

    const host = await renderLoginForm()

    expect(host.querySelector('[data-testid="login-server-unreachable"]')).toBeNull()
    expect(host.textContent).toContain('Неверный логин или пароль')
    expect(host.textContent).not.toContain('login.retry')
    expect(host.textContent).not.toContain('login.serverUnreachableHint')
  })
})

/**
 * `429 RATE_LIMITED` — это не «неверный пароль»: сервер говорит «подожди N с»
 * заголовком `Retry-After`, и форма обязана и объяснить паузу, и не долбить
 * сервер повторными отправками до конца окна.
 */
describe('LoginForm: 429 RATE_LIMITED и Retry-After', () => {
  const originalScrollTo = HTMLElement.prototype.scrollTo

  beforeEach(() => {
    vi.useFakeTimers()
    // Если тест сфокусирует поле, фоллбек клавиатуры зовёт scrollTo; в jsdom
    // метода нет — без стаба таймер упал бы.
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    })
    authState.oidcEnabled = true
    authState.deployment = 'managed'
  })

  afterEach(() => {
    vi.useRealTimers()
    if (originalScrollTo) {
      Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
        configurable: true,
        writable: true,
        value: originalScrollTo,
      })
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollTo
    }
  })

  it('429 с Retry-After: 30 → текст с «30 с», кнопка disabled, после истечения снова активна', async () => {
    authState.error = 'Превышен лимит попыток входа'
    authState.errorCode = 'RATE_LIMITED'
    authState.retryAfterSeconds = 30

    const host = await renderLoginForm()

    const block = host.querySelector('[data-testid="login-rate-limited"]')
    expect(block).toBeTruthy()
    // Доступность: это ошибка, скринридер обязан её объявить.
    expect(block!.getAttribute('role')).toBe('alert')
    expect(block!.getAttribute('aria-live')).toBe('assertive')
    // Отдельная ветка: общего красного блока «неверный пароль» здесь нет.
    expect(host.querySelector('[data-testid="login-error"]')).toBeNull()

    expect(host.textContent).toContain('Слишком много попыток входа')
    expect(host.textContent).toContain('30 с')

    await typeInto(getInput(host, '#synth-login-username'), 'admin')
    await typeInto(getInput(host, '#synth-login-password'), 'secret')

    const submit = getSubmitButton(host)
    expect(submit.disabled).toBe(true)

    // Отсчёт идёт раз в секунду — не «застывшее» число из заголовка.
    await act(async () => {
      vi.advanceTimersByTime(1_000)
    })
    expect(host.textContent).toContain('29 с')

    // Enter в поле пароля не обходит disabled-кнопку (requestSubmit мимо неё).
    const password = getInput(host, '#synth-login-password')
    await act(async () => {
      password.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(authState.loginWithPassword).not.toHaveBeenCalled()

    // Окно истекло — ждать больше нечего.
    await act(async () => {
      vi.advanceTimersByTime(29_000)
    })
    expect(getSubmitButton(host).disabled).toBe(false)
    expect(host.textContent).not.toContain('29 с')
    expect(host.textContent).not.toContain('0 с')
    // Блок снят вместе с отсчётом (clearError), а не остался висеть.
    expect(authState.clearError).toHaveBeenCalled()

    await act(async () => {
      getSubmitButton(host).click()
    })
    expect(authState.loginWithPassword).toHaveBeenCalledTimes(1)
  })

  it('429 без Retry-After: текст есть, но выдуманной блокировки нет', async () => {
    authState.error = 'Превышен лимит попыток входа'
    authState.errorCode = 'RATE_LIMITED'
    authState.retryAfterSeconds = null

    const host = await renderLoginForm()

    expect(host.textContent).toContain('Слишком много попыток входа')
    expect(host.textContent).not.toContain('с.')
    await typeInto(getInput(host, '#synth-login-username'), 'admin')
    await typeInto(getInput(host, '#synth-login-password'), 'secret')
    expect(getSubmitButton(host).disabled).toBe(false)
  })
})

describe('LoginForm: 403 — нет доступа к инстансу', () => {
  it('403 → отдельный понятный текст вместо «неверный пароль»', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    // managed отдаёт `{error:{code:'FORBIDDEN'}}` без текста → клиент кладёт «HTTP 403».
    authState.error = 'HTTP 403'
    authState.errorCode = 'FORBIDDEN'

    const host = await renderLoginForm()

    const block = host.querySelector('[data-testid="login-error"]')
    expect(block).toBeTruthy()
    expect(block!.getAttribute('role')).toBe('alert')
    expect(host.textContent).toContain('Нет доступа к этому инстансу')
    expect(host.textContent).toContain('администратору')
    // Сырой HTTP-статус человеку ничего не объясняет.
    expect(host.textContent).not.toContain('HTTP 403')
    expect(host.textContent).not.toContain('Неверный логин или пароль')
  })
})

describe('LoginForm: показ пароля', () => {
  async function renderOidcLogin(): Promise<HTMLElement> {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    const host = await renderLoginForm()
    await typeInto(getInput(host, '#synth-login-password'), 'secret')
    return host
  }

  function toggleButton(host: HTMLElement): HTMLButtonElement {
    const button = host.querySelector('button[aria-controls="synth-login-password"]')
    expect(button).toBeTruthy()
    return button as HTMLButtonElement
  }

  it('type переключается password↔text, значение сохраняется, aria-pressed корректен', async () => {
    const host = await renderOidcLogin()

    expect(getInput(host, '#synth-login-password').type).toBe('password')

    const toggle = toggleButton(host)
    // Не submit-кнопка: иначе клик по глазу отправлял бы форму.
    expect(toggle.getAttribute('type')).toBe('button')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('login.showPassword')

    await act(async () => {
      toggle.click()
    })

    const revealed = getInput(host, '#synth-login-password')
    expect(revealed.type).toBe('text')
    expect(revealed.value).toBe('secret')
    expect(toggleButton(host).getAttribute('aria-pressed')).toBe('true')
    expect(toggleButton(host).getAttribute('aria-label')).toBe('login.hidePassword')
    // Клик по кнопке показа не отправляет форму.
    expect(authState.loginWithPassword).not.toHaveBeenCalled()

    await act(async () => {
      toggleButton(host).click()
    })
    expect(getInput(host, '#synth-login-password').type).toBe('password')
    expect(getInput(host, '#synth-login-password').value).toBe('secret')
  })
})

describe('LoginForm: Caps Lock в поле пароля', () => {
  it('подсказка появляется при CapsLock=true и скрывается при false', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    expect(host.querySelector('#synth-login-capslock')).toBeNull()

    await pressKeyWithCapsLock(getInput(host, '#synth-login-password'), true, 'keydown')
    const hint = host.querySelector('#synth-login-capslock')
    expect(hint).toBeTruthy()
    expect(hint!.textContent).toBe('login.capsLockOn')
    // Подсказка доступна и как описание поля (тихий текст, не ошибка).
    expect(getInput(host, '#synth-login-password').getAttribute('aria-describedby')).toContain(
      'synth-login-capslock',
    )

    await pressKeyWithCapsLock(getInput(host, '#synth-login-password'), false, 'keyup')
    expect(host.querySelector('#synth-login-capslock')).toBeNull()
    expect(getInput(host, '#synth-login-password').getAttribute('aria-describedby')).toBeNull()
  })

  it('подсказка в одной строке с подписью «Пароль» и красная — форма не «прыгает» по высоте', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    await pressKeyWithCapsLock(getInput(host, '#synth-login-password'), true, 'keydown')

    const label = getLabel(host, 'synth-login-password')
    expect(label.textContent).toBe('auth.password')
    const hint = host.querySelector<HTMLElement>('#synth-login-capslock')
    expect(hint).toBeTruthy()

    // Общий родитель с подписью — одна flex-строка (подпись слева, подсказка
    // справа): высоту задаёт `text-sm` подписи, поэтому появление подсказки
    // не меняет высоту формы.
    expect(hint!.parentElement).toBe(label.parentElement)
    expect(hint!.parentElement!.className).toContain('flex')
    expect(hint!.parentElement!.className).toContain('items-center')

    // Красный (ошибочный) цвет, а не muted: подсказка не теряется на фоне.
    expect(hint!.className).toContain('text-destructive')
    expect(hint!.className).not.toContain('text-muted-foreground')

    // Подсказка одна и не продублирована отдельным блоком под полем.
    expect(host.querySelectorAll('#synth-login-capslock')).toHaveLength(1)
    // Под полем (после обёртки с input) подсказки нет.
    const passwordWrap = getInput(host, '#synth-login-password').parentElement!
    expect(passwordWrap.querySelector('#synth-login-capslock')).toBeNull()
  })

  it('подсказка скрывается при уходе с поля (blur), даже если Caps Lock всё ещё включён', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    password.focus()
    await pressKeyWithCapsLock(password, true, 'keydown')
    expect(host.querySelector('#synth-login-capslock')).toBeTruthy()

    await act(async () => {
      password.blur()
    })
    expect(host.querySelector('#synth-login-capslock')).toBeNull()
  })

  /**
   * Самая клавиша Caps Lock — тот случай, где `getModifierState` врёт: часть
   * движков (Chromium) на её `keydown`/`keyup` отдаёт состояние **до**
   * переключения. Поэтому решает `keyup`, а «устаревший» отчёт (совпал с уже
   * показанным состоянием) инвертируется — иначе подсказка висела бы после
   * выключения Caps Lock.
   */
  it('устаревший отчёт движка (Chromium): keyup CapsLock с прежним значением снимает подсказку', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    await pressCapsLockKey(password, true, 'keydown')
    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Caps Lock выключили, но движок на keyup повторил старое `true`.
    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeNull()
  })

  it('свежий отчёт движка: keyup CapsLock с getModifierState=false снимает подсказку', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    await pressCapsLockKey(password, true, 'keydown')
    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    await pressCapsLockKey(password, false, 'keyup')
    expect(capsHint(host)).toBeNull()
  })

  it('включение: keyup CapsLock показывает подсказку и при свежем (true), и при устаревшем (false) отчёте', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')
    expect(capsHint(host)).toBeNull()

    // Свежий отчёт: движок уже видит включённый Caps Lock.
    await pressCapsLockKey(password, true, 'keydown')
    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Выключили (свежий отчёт) — подсказка ушла.
    await pressCapsLockKey(password, false, 'keyup')
    expect(capsHint(host)).toBeNull()

    // Устаревший отчёт на включении: движок повторил `false` — инверсия даёт «включён».
    await pressCapsLockKey(password, false, 'keydown')
    await pressCapsLockKey(password, false, 'keyup')
    expect(capsHint(host)).toBeTruthy()
  })

  it('автоповтор: несколько keydown CapsLock и один keyup переключают подсказку ровно один раз', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    await pressCapsLockKey(password, true, 'keydown')
    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Клавишу держат: автоповтор даёт несколько `keydown` и один `keyup`.
    // На `keydown` состояние не меняется — подсказка не дёргается.
    await pressCapsLockKey(password, true, 'keydown')
    await pressCapsLockKey(password, true, 'keydown')
    await pressCapsLockKey(password, true, 'keydown')
    expect(capsHint(host)).toBeTruthy()

    // Caps Lock выключили (свежий отчёт): ровно одно переключение, а не серия.
    await pressCapsLockKey(password, false, 'keyup')
    expect(capsHint(host)).toBeNull()
  })

  it('самолечение по вводу: строчная буква снимает подсказку, заглавная — показывает', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    // Подсказка «включён», а в поле пришла строчная буква: видно, что Caps Lock выключен.
    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()
    await typeChar(password, 'я')
    expect(capsHint(host)).toBeNull()

    // Обратно: подсказки нет, а ввели заглавную — Caps Lock включён.
    await typeChar(password, 'Z')
    expect(capsHint(host)).toBeTruthy()
  })

  it('самолечение не срабатывает на не-буквы, на вставку нескольких символов и на ввод без `data` (автозаполнение)', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Цифра/знак о регистре ничего не говорят — подсказка остаётся как была.
    await typeChar(password, '7')
    expect(capsHint(host)).toBeTruthy()

    // Вставка: символов несколько, судить о Caps Lock по ним нельзя.
    await typeChar(password, 'слово')
    expect(capsHint(host)).toBeTruthy()

    // Автозаполнение: `InputEvent` без `data` — судить не о чем.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setter?.call(password, 'secret-from-manager')
      password.dispatchEvent(
        new InputEvent('input', { inputType: 'insertReplacementText', bubbles: true }),
      )
    })
    expect(capsHint(host)).toBeTruthy()
  })

  it('Shift: строчная буква при зажатом Shift не снимает подсказку (регистр обратный)', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()
    const password = getInput(host, '#synth-login-password')

    await pressCapsLockKey(password, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Caps Lock включён, Shift дал строчную букву — это не повод снимать подсказку.
    await pressShift(password, true)
    await typeChar(password, 'я')
    expect(capsHint(host)).toBeTruthy()
  })
})

describe('LoginForm: показ пароля и Caps Lock в ветке API-ключа (local/debug)', () => {
  async function renderApiKeyLogin(debugMode = false): Promise<HTMLElement> {
    authState.oidcEnabled = false
    authState.debugMode = debugMode
    authState.deployment = 'managed'
    const host = await renderLoginForm()
    await typeInto(getInput(host, '#synth-login-apikey'), 'key-secret')
    return host
  }

  function keyToggle(host: HTMLElement): HTMLButtonElement {
    const button = host.querySelector('button[aria-controls="synth-login-apikey"]')
    expect(button).toBeTruthy()
    return button as HTMLButtonElement
  }

  it('«глаз» переключает type поля ключа, значение и aria-атрибуты сохраняются', async () => {
    const host = await renderApiKeyLogin()

    expect(getInput(host, '#synth-login-apikey').type).toBe('password')

    const toggle = keyToggle(host)
    // Не submit-кнопка: клик по глазу не отправляет форму.
    expect(toggle.getAttribute('type')).toBe('button')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('login.showPassword')
    // Кнопка привязана к своему полю (иначе скринридер не поймёт, что она раскрывает).
    expect(toggle.getAttribute('aria-controls')).toBe('synth-login-apikey')

    await act(async () => {
      toggle.click()
    })

    const revealed = getInput(host, '#synth-login-apikey')
    expect(revealed.type).toBe('text')
    expect(revealed.value).toBe('key-secret')
    expect(keyToggle(host).getAttribute('aria-pressed')).toBe('true')
    expect(keyToggle(host).getAttribute('aria-label')).toBe('login.hidePassword')
    expect(authState.login).not.toHaveBeenCalled()

    await act(async () => {
      keyToggle(host).click()
    })
    expect(getInput(host, '#synth-login-apikey').type).toBe('password')
    expect(getInput(host, '#synth-login-apikey').value).toBe('key-secret')
  })

  it('подсказка Caps Lock: строка с подписью поля, красный класс, aria-describedby', async () => {
    const host = await renderApiKeyLogin()

    expect(host.querySelector('#synth-login-capslock')).toBeNull()

    // Фокус нужен, чтобы последующий blur дал событие (у неfocused элемента его нет).
    const apiKeyInput = getInput(host, '#synth-login-apikey')
    apiKeyInput.focus()
    await pressKeyWithCapsLock(apiKeyInput, true, 'keydown')
    const hint = host.querySelector<HTMLElement>('#synth-login-capslock')
    expect(hint).toBeTruthy()
    expect(hint!.textContent).toBe('login.capsLockOn')
    expect(hint!.className).toContain('text-destructive')

    const label = getLabel(host, 'synth-login-apikey')
    expect(hint!.parentElement).toBe(label.parentElement)
    expect(apiKeyInput.getAttribute('aria-describedby')).toContain('synth-login-capslock')

    // Уход с поля снимает подсказку.
    await act(async () => {
      apiKeyInput.blur()
    })
    expect(host.querySelector('#synth-login-capslock')).toBeNull()
  })

  it('debug-ветка (выбор пользователя + ключ): «глаз» и подсказка Caps Lock на месте', async () => {
    vi.mocked(api.getUsers).mockResolvedValue({ users: [{ id: 'u1', username: 'admin' }] })
    const host = await renderApiKeyLogin(true)

    // Поле ключа в debug-ветке то же — с глазом и подсказкой.
    const toggle = keyToggle(host)
    expect(toggle.getAttribute('aria-label')).toBe('login.showPassword')
    await act(async () => {
      toggle.click()
    })
    expect(getInput(host, '#synth-login-apikey').type).toBe('text')

    await pressKeyWithCapsLock(getInput(host, '#synth-login-apikey'), true, 'keydown')
    const hint = host.querySelector<HTMLElement>('#synth-login-capslock')
    expect(hint).toBeTruthy()
    expect(hint!.parentElement).toBe(getLabel(host, 'synth-login-apikey').parentElement)
  })

  // Хелпер Caps Lock общий для обеих ветвей формы, но поведение подсказки в
  // ветке API-ключа проверяем отдельно: поле/обработчики здесь свои.
  it('устаревший отчёт движка: keyup CapsLock с прежним значением снимает подсказку', async () => {
    const host = await renderApiKeyLogin()
    const apiKeyInput = getInput(host, '#synth-login-apikey')

    await pressCapsLockKey(apiKeyInput, true, 'keydown')
    await pressCapsLockKey(apiKeyInput, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Caps Lock выключили, движок на keyup повторил старое `true`.
    await pressCapsLockKey(apiKeyInput, true, 'keyup')
    expect(capsHint(host)).toBeNull()
  })

  it('свежий отчёт движка: keyup CapsLock с false снимает подсказку, автоповтор не дёргает её', async () => {
    const host = await renderApiKeyLogin()
    const apiKeyInput = getInput(host, '#synth-login-apikey')

    await pressCapsLockKey(apiKeyInput, false, 'keydown')
    // Устаревший отчёт на включении: инверсия даёт «включён».
    await pressCapsLockKey(apiKeyInput, false, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    // Автоповтор: несколько `keydown` + один `keyup` — переключение одно.
    await pressCapsLockKey(apiKeyInput, true, 'keydown')
    await pressCapsLockKey(apiKeyInput, true, 'keydown')
    expect(capsHint(host)).toBeTruthy()

    // Свежий отчёт: Caps Lock выключен.
    await pressCapsLockKey(apiKeyInput, false, 'keyup')
    expect(capsHint(host)).toBeNull()
  })

  it('самолечение по вводу: строчная буква снимает подсказку, заглавная — показывает', async () => {
    const host = await renderApiKeyLogin()
    const apiKeyInput = getInput(host, '#synth-login-apikey')

    await pressCapsLockKey(apiKeyInput, true, 'keyup')
    expect(capsHint(host)).toBeTruthy()

    await typeChar(apiKeyInput, 'k')
    expect(capsHint(host)).toBeNull()

    await typeChar(apiKeyInput, 'K')
    expect(capsHint(host)).toBeTruthy()
  })
})

describe('LoginForm: доступность ошибок и полей', () => {
  it('ошибка входа: role=alert + aria-invalid/aria-describedby у полей', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    authState.error = 'Не удалось войти: Неверный логин или пароль'
    authState.errorCode = 'UNAUTHORIZED'

    const host = await renderLoginForm()

    const block = host.querySelector('[data-testid="login-error"]')
    expect(block).toBeTruthy()
    expect(block!.getAttribute('role')).toBe('alert')
    expect(block!.getAttribute('aria-live')).toBe('assertive')
    expect(block!.id).toBe('synth-login-error')

    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')
    expect(username.getAttribute('aria-invalid')).toBe('true')
    expect(username.getAttribute('aria-describedby')).toBe('synth-login-error')
    expect(password.getAttribute('aria-invalid')).toBe('true')
    expect(password.getAttribute('aria-describedby')).toBe('synth-login-error')
  })

  it('403 FORBIDDEN: текст ошибки есть, поля невалидными не помечены', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    // managed отдаёт `{error:{code:'FORBIDDEN'}}` без текста → клиент кладёт «HTTP 403».
    authState.error = 'HTTP 403'
    authState.errorCode = 'FORBIDDEN'

    const host = await renderLoginForm()

    // Сообщение показано: причина названа человеку.
    const block = host.querySelector('[data-testid="login-error"]')
    expect(block).toBeTruthy()
    expect(host.textContent).toContain('Нет доступа к этому инстансу')

    // Пометки полей нет: причина — права, а не ввод, и правка поля её не исправит.
    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')
    expect(username.getAttribute('aria-invalid')).toBeNull()
    expect(username.getAttribute('aria-describedby')).toBeNull()
    expect(password.getAttribute('aria-invalid')).toBeNull()
    expect(password.getAttribute('aria-describedby')).toBeNull()
  })

  it('500 INTERNAL_ERROR: текст ошибки есть, поля не помечены (сбой сервера, не ввод)', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    // Core маппит «не удалось выполнить вход» в 500 `INTERNAL_ERROR` (mapLoginError).
    authState.error = 'Не удалось выполнить вход'
    authState.errorCode = 'INTERNAL_ERROR'

    const host = await renderLoginForm()

    expect(host.querySelector('[data-testid="login-error"]')).toBeTruthy()
    expect(host.textContent).toContain('Не удалось выполнить вход')

    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')
    expect(username.getAttribute('aria-invalid')).toBeNull()
    expect(username.getAttribute('aria-describedby')).toBeNull()
    expect(password.getAttribute('aria-invalid')).toBeNull()
    expect(password.getAttribute('aria-describedby')).toBeNull()
  })

  it('429 RATE_LIMITED: свои блок и текст, поля не помечены', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    authState.error = 'Превышен лимит попыток входа'
    authState.errorCode = 'RATE_LIMITED'
    // Без `Retry-After` — только текст: блокировки и таймеров в этом сценарии нет.
    authState.retryAfterSeconds = null

    const host = await renderLoginForm()

    expect(host.querySelector('[data-testid="login-rate-limited"]')).toBeTruthy()

    const username = getInput(host, '#synth-login-username')
    const password = getInput(host, '#synth-login-password')
    expect(username.getAttribute('aria-invalid')).toBeNull()
    expect(username.getAttribute('aria-describedby')).toBeNull()
    expect(password.getAttribute('aria-invalid')).toBeNull()
    expect(password.getAttribute('aria-describedby')).toBeNull()
  })

  it('офлайн-блок: role=status и aria-live=polite (состояние, не ошибка ввода)', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'
    authState.error = 'Сервер недоступен: не удалось получить OIDC-параметры'
    authState.errorCode = 'OFFLINE'

    const host = await renderLoginForm()

    const block = host.querySelector('[data-testid="login-server-unreachable"]')
    expect(block).toBeTruthy()
    expect(block!.getAttribute('role')).toBe('status')
    expect(block!.getAttribute('aria-live')).toBe('polite')
    expect(block!.id).toBe('synth-login-offline')
    // Поля при недоступном сервере валидны — ввод ни при чём.
    expect(getInput(host, '#synth-login-username').getAttribute('aria-invalid')).toBeNull()
  })

  it('без ошибки: ни aria-invalid, ни aria-describedby', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    const password = getInput(host, '#synth-login-password')
    expect(password.getAttribute('aria-invalid')).toBeNull()
    expect(password.getAttribute('aria-describedby')).toBeNull()
    expect(host.querySelector('[data-testid="login-error"]')).toBeNull()
  })

  it('ошибка в api-key ветке: поле ключа помечено невалидным и связано с текстом ошибки', async () => {
    authState.oidcEnabled = false
    authState.deployment = 'managed'
    authState.error = 'Неверный API ключ'
    authState.errorCode = 'UNAUTHORIZED'

    const host = await renderLoginForm()

    const apiKey = getInput(host, '#synth-login-apikey')
    expect(apiKey.getAttribute('aria-invalid')).toBe('true')
    expect(apiKey.getAttribute('aria-describedby')).toBe('synth-login-error')
    expect(host.querySelector('#synth-login-error')?.getAttribute('role')).toBe('alert')
  })

  it('autofocus при точном указателе: в гибриде — логин (адрес сервера предзаполнен)', async () => {
    stubPointer(true)
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    await renderLoginForm()

    expect((document.activeElement as HTMLElement | null)?.id).toBe('synth-login-username')
  })

  it('autofocus при точном указателе: в api-key ветке — поле ключа', async () => {
    stubPointer(true)
    authState.oidcEnabled = false
    authState.deployment = 'managed'

    await renderLoginForm()

    expect((document.activeElement as HTMLElement | null)?.id).toBe('synth-login-apikey')
  })

  it('палец (pointer: coarse): фокуса нет — клавиатура на загрузке не поднимается', async () => {
    stubPointer(false)
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    // Поля на месте, но ни одно не в фокусе: иначе клавиатура открылась бы на
    // загрузке, а резерв 50vh + прокрутка увели карточку вверх.
    expect(getInput(host, '#synth-login-username')).toBeTruthy()
    expect((document.activeElement as HTMLElement | null)?.tagName).not.toBe('INPUT')
  })

  it('палец (pointer: coarse) в api-key ветке: поле ключа без фокуса', async () => {
    stubPointer(false)
    authState.oidcEnabled = false
    authState.deployment = 'managed'

    const host = await renderLoginForm()

    expect(getInput(host, '#synth-login-apikey')).toBeTruthy()
    expect((document.activeElement as HTMLElement | null)?.tagName).not.toBe('INPUT')
  })

  it('нет matchMedia (jsdom/SSR): тихий false — фокуса нет, операция не падает', async () => {
    authState.oidcEnabled = true
    authState.deployment = 'managed'

    await renderLoginForm()

    expect((document.activeElement as HTMLElement | null)?.tagName).not.toBe('INPUT')
  })
})
