/**
 * SendBlockedPanel: исчерпанный балансир (ADR-156).
 *
 * `POST /sessions/:id/prompt` отвечает `409 MODEL_GROUP_EXHAUSTED` с
 * `details {group, reasons[]}`: у выбранной модель-группы не осталось живого
 * варианта. Плашка обязана назвать группу **и** перечислить причины по каждому
 * варианту — без них отказ выглядел бы как «сервер недоступен», хотя ломать
 * нечего: надо починить вариант или выбрать другую модель.
 *
 * Тексты берутся из реального словаря (`en`), чтобы тест падал и при
 * рассинхроне ключей i18n, а не только разметки.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SendBlockedPanel, sendBlockedFromError } from './SendBlockedPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function render(state: Parameters<typeof SendBlockedPanel>[0]['state']): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SendBlockedPanel state={state} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

/** Ошибка отправки от ядра: `409 MODEL_GROUP_EXHAUSTED` + причины вариантов. */
function exhaustedError(details: unknown) {
  return Object.assign(new Error('MODEL_GROUP_EXHAUSTED'), {
    status: 409,
    code: 'MODEL_GROUP_EXHAUSTED',
    details,
  })
}

describe('SendBlockedPanel: MODEL_GROUP_EXHAUSTED', () => {
  it('заголовок с именем группы и перечень причин по вариантам', async () => {
    const parsed = sendBlockedFromError(exhaustedError({
      group: 'fast-chat',
      reasons: [
        { provider: 'on', model: 'alpha', code: 'provider_disabled' },
        { provider: 'gw', model: 'alpha-x', code: 'access_denied' },
        { code: 'group_empty' },
      ],
    }))
    expect(parsed).toMatchObject({ code: 'MODEL_GROUP_EXHAUSTED', group: 'fast-chat' })

    const container = await render(parsed!)

    const panel = container.querySelector('[data-testid="send-blocked-panel"]')
    expect(panel).not.toBeNull()
    // Заголовок: имя группы + понятный текст, а не машинный код.
    expect(panel!.textContent).toContain('fast-chat')
    expect(panel!.textContent).toContain('Balancer')
    expect(panel!.textContent).not.toContain('MODEL_GROUP_EXHAUSTED')

    const reasons = container.querySelectorAll('[data-testid^="send-blocked-reason-"]')
    expect(reasons).toHaveLength(3)
    // Пара + подпись причины по коду.
    expect(reasons[0]!.textContent).toContain('on/alpha')
    expect(reasons[0]!.textContent).toContain('the provider is disabled')
    expect(reasons[1]!.textContent).toContain('gw/alpha-x')
    expect(reasons[1]!.textContent).toContain('the model is not available by ACL')
    // Групповая причина — без пары, только подпись.
    expect(reasons[2]!.textContent).toBe('the group has no variants')
  })

  it('неизвестный код причины — общий фоллбек и сам код в скобках', async () => {
    const parsed = sendBlockedFromError(exhaustedError({
      group: 'g1',
      reasons: [{ provider: 'on', model: 'm', code: 'brand_new_code' }],
    }))

    const container = await render(parsed!)

    const reason = container.querySelector('[data-testid="send-blocked-reason-brand_new_code"]')
    expect(reason).not.toBeNull()
    expect(reason!.textContent).toContain('the variant is unavailable')
    expect(reason!.textContent).toContain('brand_new_code')
  })

  it('без причин — только заголовок (панель не падает на пустом details)', async () => {
    const parsed = sendBlockedFromError(exhaustedError({ group: 'fast-chat' }))

    const container = await render(parsed!)

    expect(container.textContent).toContain('fast-chat')
    expect(container.querySelector('[data-testid="send-blocked-reasons"]')).toBeNull()
  })
})
