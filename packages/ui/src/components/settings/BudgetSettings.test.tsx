/**
 * Форма «Лимиты и бюджеты» (раздел настроек, ADMIN).
 *
 * Что важно проверить:
 *  1. загрузка: дефолты и переопределения разворачиваются в форму (период,
 *     сумма, токены, режим, роли), а «лимита нет» не превращается в `0`;
 *  2. `PUT` уходит ровно `{value}`: дефолт с пределом и добавленное
 *     переопределение; пустые блоки в payload не появляются;
 *  3. `DELETE` (сброс) доступен только когда источник — runtime;
 *  4. env-фиксация (`envLocked`/`source:'env'`) блокирует поля и сохранение;
 *  5. валидация: отрицательная сумма/токены не отправляются, сохранение
 *     заблокировано, ошибка видна текстом; переопределение без пределов
 *     не добавляется;
 *  6. переопределения: добавление и удаление записи;
 *  7. панель расхода: расход и остаток в валюте лимита, расход в другой
 *     валюте — отдельной строкой (не суммируется), статус `exceeded` виден.
 *
 * Тексты берутся из реального словаря (`en`): тест падает и при рассинхроне
 * ключей i18n, а не только разметки.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

const mocks = vi.hoisted(() => ({ notify: vi.fn() }))

vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: mocks.notify }) }))
const confirmMock = vi.hoisted(() => vi.fn(async () => true))
vi.mock('@/lib/confirm', () => ({ confirm: confirmMock }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BudgetSettings } from './BudgetSettings'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface FetchCall { url: string; method: string; body?: string }
interface FetchResult { status?: number; body: unknown }

/** Ответы по URL: бюджеты, расход, список проектов (каталог для селекта id). */
function stubFetch(
  handler: (call: FetchCall) => FetchResult,
  projects: unknown = { projects: [], total: 0, offset: 0, limit: 50, next_offset: null },
): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      method: (init?.method ?? 'GET').toUpperCase(),
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    const result: FetchResult = call.url.startsWith('/api/v2/projects')
      ? { body: projects }
      : handler(call)
    const status = result.status ?? 200
    return { ok: status < 400, status, json: async () => result.body } as unknown as Response
  }))
  return calls
}

const byTestId = (container: HTMLElement, id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`)

/** Секция настроек ищется по якорю `data-settings-section`, не по testid. */
const sectionByAnchor = (container: HTMLElement, id: string): HTMLElement | null =>
  container.querySelector(`[data-settings-section="${id}"]`)

const buttonByTestId = (container: HTMLElement, id: string): HTMLButtonElement | null =>
  byTestId(container, id) as HTMLButtonElement | null

/** Изменить controlled-инпут так, чтобы React увидел `onChange`. */
async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function render(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <BudgetSettings />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  mocks.notify.mockClear()
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => root.unmount())
    container.remove()
  }
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const USER_RULE = {
  period: 'month',
  cost: { amount: 20, currency: 'USD' },
  tokens: 100000,
  mode: 'soft',
  bypassRoles: ['ADMIN', 'LEAD'],
}

const VIEW = {
  value: { defaults: { user: USER_RULE } },
  saved: null,
  defaults: {},
  source: 'config',
  envLocked: false,
  restartRequired: false,
}

const saveButton = (container: HTMLElement) => buttonByTestId(container, 'budgets-save')

describe('BudgetSettings — дефолты и сохранение', () => {
  it('разворачивает дефолты в форму и сохраняет изменённую сумму (PUT {value})', async () => {
    const calls = stubFetch((call) =>
      call.method === 'PUT'
        ? { body: { ...VIEW, value: { defaults: { user: { ...USER_RULE, cost: { amount: 35, currency: 'USD' } } } }, saved: {}, source: 'runtime' } }
        : { body: VIEW },
    )
    const container = await render()

    // Загрузились: бейдж источника и поля дефолта «для пользователя».
    expect(byTestId(container, 'budgets-source-badge')?.textContent).toContain('config')
    const amount = byTestId(container, 'budgets-default-user-amount') as HTMLInputElement
    expect(amount.value).toBe('20')
    expect((byTestId(container, 'budgets-default-user-tokens') as HTMLInputElement).value).toBe('100000')
    // Период и режим — из правила (месяц, мягкий), роли по умолчанию — ADMIN и LEAD.
    const userSection = sectionByAnchor(container, 'budgets-default-user')
    expect(userSection?.textContent).toContain('month')
    expect(userSection?.textContent).toContain('soft')
    expect(
      byTestId(container, 'budgets-default-user-bypass-ADMIN')?.getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      byTestId(container, 'budgets-default-user-bypass-LEAD')?.getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      byTestId(container, 'budgets-default-user-bypass-USER')?.getAttribute('aria-pressed'),
    ).toBe('false')
    // Без изменений сохранение недоступно.
    expect(saveButton(container)?.disabled).toBe(true)

    await typeInto(amount, '35')
    expect(byTestId(container, 'budgets-unsaved-badge')).not.toBeNull()
    expect(saveButton(container)?.disabled).toBe(false)

    await act(async () => {
      saveButton(container)?.click()
    })

    const put = calls.find((c) => c.method === 'PUT')
    expect(put?.url).toContain('/settings/budgets')
    // Тело — сама секция (её читает сервер) плюс зеркало `value` (форма,
    // в которой секцию описывает контракт раздела); служебных `saved`/
    // `defaults`/`source` в теле нет.
    const expected = {
      defaults: {
        user: { ...USER_RULE, cost: { amount: 35, currency: 'USD' } },
      },
    }
    expect(JSON.parse(put?.body ?? '{}')).toEqual({ ...expected, value: expected })
    // После сохранения источник — runtime: сброс доступен.
    expect(byTestId(container, 'budgets-source-badge')?.textContent).toContain('runtime')
    expect(buttonByTestId(container, 'budgets-reset')).not.toBeNull()
  })

  it('пустые дефолты не попадают в payload (нет пределов — нет правила)', async () => {
    const calls = stubFetch((call) => (call.method === 'PUT' ? { body: VIEW } : { body: VIEW }))
    const container = await render()

    // Правило есть только у пользователя: правим сумму — проект остаётся пустым.
    await typeInto(byTestId(container, 'budgets-default-user-amount') as HTMLInputElement, '10')
    await act(async () => {
      saveButton(container)?.click()
    })

    const put = calls.find((c) => c.method === 'PUT')
    const body = JSON.parse(put?.body ?? '{}') as { value: Record<string, unknown> }
    expect(Object.keys(body.value)).toEqual(['defaults'])
    expect(Object.keys((body.value.defaults as Record<string, unknown>))).toEqual(['user'])
  })

  it('сброс (DELETE) — только когда источник runtime', async () => {
    stubFetch(() => ({ body: { ...VIEW, source: 'config', saved: null } }))
    const container = await render()

    // config → кнопки сброса нет: сбрасывать runtime-набор нечего.
    expect(byTestId(container, 'budgets-source-badge')?.textContent).toContain('config')
    expect(buttonByTestId(container, 'budgets-reset')).toBeNull()
  })

  it('при source=runtime сброс вызывает DELETE и очищает форму', async () => {
    const calls = stubFetch((call) =>
      call.method === 'DELETE'
        ? { body: { ...VIEW, value: {}, saved: null, source: 'default' } }
        : { body: { ...VIEW, saved: { defaults: { user: USER_RULE } }, source: 'runtime' } },
    )
    const container = await render()

    const reset = buttonByTestId(container, 'budgets-reset')
    expect(reset).not.toBeNull()
    confirmMock.mockResolvedValueOnce(false)
    await act(async () => {
      reset?.click()
    })
    await act(async () => {})
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    await act(async () => {
      reset?.click()
    })
    await act(async () => {})

    expect(calls.some((c) => c.method === 'DELETE')).toBe(true)
    expect((byTestId(container, 'budgets-default-user-amount') as HTMLInputElement).value).toBe('')
    expect(byTestId(container, 'budgets-unsaved-badge')).toBeNull()
  })

  it('env-фиксация: баннер, поля заблокированы, сохранения нет', async () => {
    const calls = stubFetch(() => ({
      body: { ...VIEW, value: { defaults: { user: USER_RULE } }, source: 'env', envLocked: true },
    }))
    const container = await render()

    expect(byTestId(container, 'budgets-env-banner')).not.toBeNull()
    expect(byTestId(container, 'budgets-source-badge')?.textContent).toContain('env')
    expect((byTestId(container, 'budgets-default-user-amount') as HTMLInputElement).disabled).toBe(true)
    expect((byTestId(container, 'budgets-default-user-tokens') as HTMLInputElement).disabled).toBe(true)
    expect(saveButton(container)?.disabled).toBe(true)
    expect(buttonByTestId(container, 'budgets-users-add')?.disabled).toBe(true)
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0)
  })

  it('отрицательная сумма и дробные токены блокируют сохранение и показывают ошибку', async () => {
    const calls = stubFetch(() => ({ body: VIEW }))
    const container = await render()

    const amount = byTestId(container, 'budgets-default-user-amount') as HTMLInputElement
    await typeInto(amount, '-5')
    expect(container.textContent).toContain('must be a non-negative number')
    expect(saveButton(container)?.disabled).toBe(true)

    await typeInto(amount, '20')
    const tokens = byTestId(container, 'budgets-default-user-tokens') as HTMLInputElement
    await typeInto(tokens, '12.5')
    expect(container.textContent).toContain('Tokens must be an integer')
    expect(saveButton(container)?.disabled).toBe(true)

    await act(async () => {
      saveButton(container)?.click()
    })
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0)
  })

  it('ошибка загрузки показывается с кнопкой повтора', async () => {
    let attempt = 0
    stubFetch(() => {
      attempt += 1
      return attempt === 1
        ? { status: 500, body: { error: { message: 'boom' } } }
        : { body: VIEW }
    })
    const container = await render()

    const alert = byTestId(container, 'budgets-load-error')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('boom')
    expect(byTestId(container, 'budgets-default-user-amount')).toBeNull()

    await act(async () => {
      const retry = Array.from(container.querySelectorAll('button'))
        .find((btn) => (btn.textContent ?? '').includes('Retry')) as HTMLButtonElement
      retry.click()
    })
    expect(byTestId(container, 'budgets-load-error')).toBeNull()
    expect(byTestId(container, 'budgets-default-user-amount')).not.toBeNull()
  })
})

describe('BudgetSettings — переопределения', () => {
  it('добавляет и удаляет переопределение по пользователю', async () => {
    const calls = stubFetch((call) => (call.method === 'PUT' ? { body: VIEW } : { body: VIEW }))
    const container = await render()

    expect(byTestId(container, 'budgets-users-empty')).not.toBeNull()

    await act(async () => {
      buttonByTestId(container, 'budgets-users-add')?.click()
    })
    expect(byTestId(container, 'budgets-users-add-form')).not.toBeNull()

    // Без id — ошибка, запись не добавляется.
    await act(async () => {
      buttonByTestId(container, 'budgets-users-add-save')?.click()
    })
    expect(byTestId(container, 'budgets-users-add-error')?.textContent).toContain('Enter an ID')

    // С id, но без пределов — «задайте хотя бы один предел».
    await typeInto(byTestId(container, 'budgets-users-add-id') as HTMLInputElement, 'u1')
    await act(async () => {
      buttonByTestId(container, 'budgets-users-add-save')?.click()
    })
    expect(container.textContent).toContain('Set at least one limit')

    // С пределом — запись появляется и уходит в payload.
    await typeInto(byTestId(container, 'budgets-users-add-rule-amount') as HTMLInputElement, '5')
    await act(async () => {
      buttonByTestId(container, 'budgets-users-add-save')?.click()
    })
    expect(byTestId(container, 'budgets-users-row-u1')).not.toBeNull()
    expect(byTestId(container, 'budgets-users-empty')).toBeNull()

    await act(async () => {
      saveButton(container)?.click()
    })
    const put = calls.find((c) => c.method === 'PUT')
    const parsed = JSON.parse(put?.body ?? '{}') as { value: { users?: Record<string, unknown> } }
    expect(Object.keys(parsed.value.users ?? {})).toEqual(['u1'])
    expect((parsed.value.users?.u1 as { cost?: unknown }).cost).toEqual({ amount: 5, currency: 'USD' })

    // Удаление убирает запись из формы.
    await act(async () => {
      buttonByTestId(container, 'budgets-users-remove-u1')?.click()
    })
    expect(byTestId(container, 'budgets-users-row-u1')).toBeNull()
    expect(byTestId(container, 'budgets-users-empty')).not.toBeNull()
  })

  it('переопределение из ответа сервера показывается со сводкой правила', async () => {
    stubFetch(() => ({
      body: {
        ...VIEW,
        value: {
          defaults: { user: USER_RULE },
          users: { u1: { period: 'day', tokens: 5000 } },
          projects: { p1: { period: 'month', cost: { amount: 100, currency: 'RUB' } } },
        },
      },
    }))
    const container = await render()

    const userRow = byTestId(container, 'budgets-users-row-u1')
    expect(userRow).not.toBeNull()
    expect(userRow?.textContent).toContain('day')
    expect(userRow?.textContent).toContain('5k')

    const projectRow = byTestId(container, 'budgets-projects-row-p1')
    expect(projectRow).not.toBeNull()
    expect(projectRow?.textContent).toContain('RUB')
  })
})

describe('BudgetSettings — панель расхода', () => {
  it('показывает расход по валютам, остаток в валюте лимита и статус soft', async () => {
    const calls = stubFetch((call) => {
      if (call.url.startsWith('/api/v2/settings/budgets/usage')) {
        return {
          body: {
            user: {
              period: 'day',
              costByCurrency: { USD: 3, RUB: 250 },
              tokens: 1200,
              limitCost: { amount: 5, currency: 'USD' },
              limitTokens: 4000,
              exceeded: 'soft',
            },
            project: null,
          },
        }
      }
      return { body: VIEW }
    })
    const container = await render()

    // Пока ничего не выбрано — «Обновить» неактивна.
    expect(buttonByTestId(container, 'budgets-usage-refresh')?.disabled).toBe(true)

    await typeInto(byTestId(container, 'budgets-usage-user-id') as HTMLInputElement, 'u1')
    await act(async () => {
      buttonByTestId(container, 'budgets-usage-refresh')?.click()
    })

    const usageCall = calls.find((c) => c.url.startsWith('/api/v2/settings/budgets/usage'))
    expect(usageCall?.url).toContain('userId=u1')

    const card = byTestId(container, 'budgets-usage-user-card')
    expect(card).not.toBeNull()
    // Валюты не суммируются: обе строки видны.
    expect(byTestId(container, 'budgets-usage-user-card-cost')?.textContent).toContain('$3.00')
    expect(byTestId(container, 'budgets-usage-user-card-cost')?.textContent).toContain('RUB')
    // Остаток считается только в валюте лимита: 5 − 3 = 2 USD.
    expect(byTestId(container, 'budgets-usage-user-card-remaining')?.textContent).toContain('$2.00')
    // Расход в другой валюте — отдельной строкой.
    expect(byTestId(container, 'budgets-usage-user-card-other')?.textContent).toContain('RUB')
    // Токены с пределом.
    expect(byTestId(container, 'budgets-usage-user-card-tokens')?.textContent).toContain('1.2k')
    expect(byTestId(container, 'budgets-usage-user-card-tokens')?.textContent).toContain('4k')
    // Статус — мягкий лимит исчерпан.
    expect(byTestId(container, 'budgets-usage-user-card-exceeded')?.textContent).toContain(
      'soft limit reached',
    )
    expect(card?.getAttribute('data-exceeded')).toBe('soft')
  })

  it('жёсткий лимит: статус hard и отрицательный остаток', async () => {
    stubFetch((call) => {
      if (call.url.startsWith('/api/v2/settings/budgets/usage')) {
        return {
          body: {
            user: null,
            project: {
              period: 'month',
              costByCurrency: { USD: 12.5 },
              tokens: 0,
              limitCost: { amount: 10, currency: 'USD' },
              exceeded: 'hard',
            },
          },
        }
      }
      return { body: VIEW }
    })
    const container = await render()

    await typeInto(byTestId(container, 'budgets-usage-project-id') as HTMLInputElement, 'p1')
    await act(async () => {
      buttonByTestId(container, 'budgets-usage-refresh')?.click()
    })

    expect(byTestId(container, 'budgets-usage-user-card')).toBeNull()
    const card = byTestId(container, 'budgets-usage-project-card')
    expect(card?.getAttribute('data-exceeded')).toBe('hard')
    expect(byTestId(container, 'budgets-usage-project-card-exceeded')?.textContent).toContain(
      'hard limit reached',
    )
    // 10 − 12.5 = −2.5: остаток отрицательный (превышение), не «0».
    expect(byTestId(container, 'budgets-usage-project-card-remaining')?.textContent).toContain('-')
    // Предела по токенам нет — показываем «без лимита».
    expect(byTestId(container, 'budgets-usage-project-card-limit')?.textContent).toContain('$10.00')
  })

  it('ошибка чтения расхода — role=alert, без падения', async () => {
    stubFetch((call) => {
      if (call.url.startsWith('/api/v2/settings/budgets/usage')) {
        return { status: 500, body: { error: { message: 'boom' } } }
      }
      return { body: VIEW }
    })
    const container = await render()

    await typeInto(byTestId(container, 'budgets-usage-user-id') as HTMLInputElement, 'u1')
    await act(async () => {
      buttonByTestId(container, 'budgets-usage-refresh')?.click()
    })

    const alert = byTestId(container, 'budgets-usage-error')
    expect(alert).not.toBeNull()
    expect(alert?.getAttribute('role')).toBe('alert')
  })
})
