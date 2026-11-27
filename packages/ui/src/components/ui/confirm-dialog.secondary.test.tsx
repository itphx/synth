/**
 * `ConfirmDialog.secondaryAction` — третья кнопка диалога.
 *
 * Зачем: диалог подтверждения отправки в переполненный контекст требует трёх
 * действий («Отмена / Компактизация / Всё равно отправить»), а прежний диалог
 * знал только «Отмена / Подтвердить». Требования:
 *   • без `secondaryAction` — ровно две кнопки и прежнее поведение;
 *   • с ним — три кнопки в порядке «Отмена / <третье действие> / подтверждение»;
 *   • третье действие **не** закрывает диалог (решение принимает вызывающий код);
 *   • подтверждение по-прежнему вызывает `onConfirm` и закрывает диалог.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ConfirmDialog } from './confirm-dialog'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

interface Handlers {
  onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>
  onConfirm: ReturnType<typeof vi.fn<() => void>>
  onSecondary: ReturnType<typeof vi.fn<() => void>>
}

async function renderDialog(withSecondary: boolean): Promise<Handlers> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })

  const handlers: Handlers = {
    onOpenChange: vi.fn<(open: boolean) => void>(),
    onConfirm: vi.fn<() => void>(),
    onSecondary: vi.fn<() => void>(),
  }

  await act(async () => {
    root.render(
      <I18nProvider>
        <ConfirmDialog
          open
          title="Context is almost full"
          message="95% full"
          confirmLabel="Send anyway"
          confirmTestId="confirm-yes"
          variant="warning"
          onOpenChange={handlers.onOpenChange}
          onConfirm={handlers.onConfirm}
          {...(withSecondary
            ? {
                secondaryAction: {
                  label: 'Compact',
                  onClick: handlers.onSecondary,
                  testId: 'confirm-secondary',
                },
              }
            : {})}
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return handlers
}

/** Все кнопки открытого диалога — в порядке разметки (подписи как текст). */
function dialogButtons(): HTMLButtonElement[] {
  const dialog = document.body.querySelector('[role="dialog"]')
  expect(dialog).toBeTruthy()
  return Array.from(dialog!.querySelectorAll('button'))
}

async function click(element: Element | null | undefined): Promise<void> {
  expect(element, 'кнопка для клика не найдена').toBeTruthy()
  await act(async () => {
    ;(element as HTMLElement).click()
  })
}

beforeEach(() => {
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
  vi.clearAllMocks()
})

describe('ConfirmDialog — третье действие (secondaryAction)', () => {
  it('без secondaryAction: две кнопки, как раньше', async () => {
    const handlers = await renderDialog(false)

    const buttons = dialogButtons()
    expect(buttons).toHaveLength(2)
    expect(buttons[0]!.textContent).toBe(enDict['common.cancel'])
    expect(buttons[1]!.textContent).toBe('Send anyway')
    expect(document.body.querySelector('[data-testid="confirm-secondary"]')).toBeNull()

    await click(buttons[1])
    expect(handlers.onConfirm).toHaveBeenCalledTimes(1)
    expect(handlers.onOpenChange).toHaveBeenCalledWith(false)
  })

  it('с secondaryAction: три кнопки в порядке «Отмена / Компактизация / Всё равно отправить»', async () => {
    await renderDialog(true)

    const buttons = dialogButtons()
    expect(buttons).toHaveLength(3)
    expect(buttons.map((button) => button.textContent)).toEqual([
      enDict['common.cancel'],
      'Compact',
      'Send anyway',
    ])
    expect(buttons[1]!.getAttribute('data-testid')).toBe('confirm-secondary')
  })

  it('третье действие вызывает свой обработчик и НЕ закрывает диалог', async () => {
    const handlers = await renderDialog(true)

    await click(dialogButtons()[1])

    expect(handlers.onSecondary).toHaveBeenCalledTimes(1)
    expect(handlers.onConfirm).not.toHaveBeenCalled()
    expect(handlers.onOpenChange).not.toHaveBeenCalled()
  })

  it('подтверждение закрывает диалог через onOpenChange, третье действие не мешает', async () => {
    const handlers = await renderDialog(true)

    await click(dialogButtons()[2])

    expect(handlers.onConfirm).toHaveBeenCalledTimes(1)
    expect(handlers.onOpenChange).toHaveBeenCalledWith(false)
    expect(handlers.onSecondary).not.toHaveBeenCalled()
  })
})
