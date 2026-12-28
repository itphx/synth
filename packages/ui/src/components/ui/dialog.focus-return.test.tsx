import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// Base UI (floating-ui) создаёт ResizeObserver — в jsdom его нет.
vi.hoisted(() => {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
  })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'ResizeObserver', {
      value: ResizeObserverStub,
      configurable: true,
    })
  }
  // persist (zustand) в сторах пишет в localStorage — в Node/vitest его нет.
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { Dialog, DialogContent } from './dialog'
import { ConfirmDialog } from './confirm-dialog'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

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

/**
 * PROP-167 (шаг 0, п 6): после закрытия модалки фокус возвращается на
 * кнопку-инициатор.
 *
 * Своей реализации возврата фокуса в `Dialog`/`ConfirmDialog` нет и не нужно:
 * `@base-ui/react/dialog` (`FloatingFocusManager`) запоминает элемент с фокусом
 * на открытии и возвращает его на закрытии. Тесты фиксируют это поведение —
 * если примитив его потеряет, Tab-навигация «улетит в body».
 */
describe('Dialog / ConfirmDialog — возврат фокуса на инициатор (PROP-167, шаг 0)', () => {
  async function renderWithTrigger(
    render: (open: boolean) => React.ReactNode,
  ): Promise<{ container: HTMLElement; setOpen: (open: boolean) => Promise<void> }> {
    useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    const setOpen = async (open: boolean) => {
      await act(async () => {
        root.render(<I18nProvider>{render(open)}</I18nProvider>)
      })
      // FloatingFocusManager возвращает фокус в microtask/кадре — даём ему шанс.
      await act(async () => {})
    }
    await setOpen(false)
    return { container, setOpen }
  }

  it('Dialog: после закрытия фокус — на кнопке-инициаторе', async () => {
    const onOpenChange = vi.fn()
    const { container, setOpen } = await renderWithTrigger((open) => (
      <>
        <button id="open-dialog" type="button">Открыть</button>
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent>Тело диалога</DialogContent>
        </Dialog>
      </>
    ))
    const initiator = container.querySelector('#open-dialog') as HTMLButtonElement
    await act(async () => {
      initiator.focus()
    })
    expect(document.activeElement).toBe(initiator)

    await setOpen(true)
    // Фокус ушёл внутрь диалога (не остался на фоне).
    expect(document.activeElement).not.toBe(initiator)

    await setOpen(false)
    expect(document.activeElement).toBe(initiator)
  })

  it('ConfirmDialog: после закрытия фокус — на кнопке-инициаторе', async () => {
    const { container, setOpen } = await renderWithTrigger((open) => (
      <>
        <button id="open-confirm" type="button">Удалить</button>
        <ConfirmDialog
          open={open}
          onOpenChange={() => {}}
          title="Удалить?"
          message="Действие необратимо"
          onConfirm={() => {}}
        />
      </>
    ))
    const initiator = container.querySelector('#open-confirm') as HTMLButtonElement
    await act(async () => {
      initiator.focus()
    })

    await setOpen(true)
    expect(document.activeElement).not.toBe(initiator)

    await setOpen(false)
    expect(document.activeElement).toBe(initiator)
  })

  it('инициатор удалён из DOM, пока диалог открыт: закрытие не падает и не ставит фокус в никуда', async () => {
    const { container, setOpen } = await renderWithTrigger((open) => (
      <>
        {!open && (
          <button id="ephemeral" type="button">Открыть</button>
        )}
        <Dialog open={open} onOpenChange={() => {}}>
          <DialogContent>Тело диалога</DialogContent>
        </Dialog>
      </>
    ))
    const initiator = container.querySelector('#ephemeral') as HTMLButtonElement
    await act(async () => {
      initiator.focus()
    })

    // Открытие размонтирует кнопку-инициатор.
    await setOpen(true)
    expect(container.querySelector('#ephemeral')).toBeNull()

    await expect(setOpen(false)).resolves.toBeUndefined()
    // Фокус не на отсоединённом узле (иначе Tab «улетает в body»).
    expect(document.activeElement).not.toBe(initiator)
  })
})
