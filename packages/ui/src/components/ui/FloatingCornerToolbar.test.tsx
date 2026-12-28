/**
 * FloatingCornerToolbar: механика показа угловой панели — наведение на сенсор,
 * фокус внутри, `pinned` и триггер (вызов `onClick` / тап-режим).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import type { ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { FloatingCornerToolbar } from './FloatingCornerToolbar'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function render(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(element)
  })
  return host
}

const byTestId = (host: HTMLElement, testId: string): HTMLElement | null =>
  host.querySelector(`[data-testid="${testId}"]`)

/** Корень панели — предок панели с `data-open`. */
function rootOf(host: HTMLElement, testId: string): HTMLElement {
  const panel = byTestId(host, testId)
  const root = panel?.parentElement ?? null
  if (!root) throw new Error('корень тулбара не найден')
  return root
}

/** Вход указателя на узел (React синтезирует enter/leave из mouseover/mouseout). */
async function hoverEnter(node: Element): Promise<void> {
  await act(async () => {
    node.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }),
    )
  })
}

/** Уход указателя с узла за пределы корня. */
async function hoverLeave(node: Element): Promise<void> {
  await act(async () => {
    node.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
    )
  })
}

afterEach(async () => {
  vi.useRealTimers()
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  document.body.innerHTML = ''
})

describe('FloatingCornerToolbar', () => {
  it('наведение на сенсор открывает панель, уход — закрывает с задержкой', async () => {
    vi.useFakeTimers()
    const host = await render(
      <FloatingCornerToolbar label="Действия" testId="tb">
        <button type="button">A</button>
      </FloatingCornerToolbar>,
    )
    const root = rootOf(host, 'tb')
    const sensor = byTestId(host, 'tb-sensor')!
    expect(root.dataset.open).toBe('false')
    expect(byTestId(host, 'tb')!.className).toContain('opacity-0')

    await hoverEnter(sensor)
    expect(root.dataset.open).toBe('true')
    expect(byTestId(host, 'tb')!.className).toContain('opacity-100')
    expect(byTestId(host, 'tb')!.className).not.toContain('opacity-0')

    await hoverLeave(sensor)
    // До истечения задержки панель ещё открыта (переход «сенсор → панель»).
    expect(root.dataset.open).toBe('true')
    await act(async () => {
      vi.advanceTimersByTime(250)
    })
    expect(root.dataset.open).toBe('false')
  })

  it('фокус внутри панели открывает её, уход фокуса наружу — закрывает', async () => {
    const host = await render(
      <FloatingCornerToolbar label="Действия" testId="tb">
        <button type="button" data-testid="tb-btn">
          A
        </button>
      </FloatingCornerToolbar>,
    )
    const root = rootOf(host, 'tb')
    const button = byTestId(host, 'tb-btn') as HTMLButtonElement
    expect(root.dataset.open).toBe('false')

    await act(async () => {
      button.focus()
    })
    expect(root.dataset.open).toBe('true')
    expect(document.activeElement).toBe(button)

    await act(async () => {
      button.blur()
    })
    expect(root.dataset.open).toBe('false')
  })

  it('pinned: панель открыта всегда и триггер не рендерится', async () => {
    const host = await render(
      <FloatingCornerToolbar
        label="Действия"
        testId="tb"
        pinned
        trigger={{ icon: 'checkbox-multiple', label: 'Триггер' }}
      >
        <button type="button">A</button>
      </FloatingCornerToolbar>,
    )
    const root = rootOf(host, 'tb')
    expect(root.dataset.open).toBe('true')
    expect(byTestId(host, 'tb-trigger')).toBeNull()
    expect(byTestId(host, 'tb')!.className).toContain('opacity-100')

    // hover-состояние игнорируется: ушли мышью — панель всё равно открыта.
    const sensor = byTestId(host, 'tb-sensor')!
    await hoverLeave(sensor)
    expect(root.dataset.open).toBe('true')
  })

  it('триггер: клик вызывает trigger.onClick', async () => {
    const onClick = vi.fn()
    const host = await render(
      <FloatingCornerToolbar
        label="Действия"
        testId="tb"
        trigger={{ icon: 'checkbox-multiple', label: 'Переключить', onClick }}
      >
        <button type="button">A</button>
      </FloatingCornerToolbar>,
    )
    const trigger = byTestId(host, 'tb-trigger') as HTMLButtonElement
    expect(trigger).not.toBeNull()
    // Видимость триггера — только на грубом указателе.
    expect(trigger.className).toContain('hidden')
    expect(trigger.className).toContain('pointer-coarse:flex')
    expect(trigger.getAttribute('aria-label')).toBe('Переключить')
    expect(trigger.getAttribute('title')).toBe('Переключить')

    await act(async () => {
      trigger.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('триггер без onClick переключает тап-режим, нажатие вне корня закрывает', async () => {
    const host = await render(
      <FloatingCornerToolbar
        label="Действия"
        testId="tb"
        trigger={{ icon: 'checkbox-multiple', label: 'Панель' }}
      >
        <button type="button">A</button>
      </FloatingCornerToolbar>,
    )
    const root = rootOf(host, 'tb')
    const trigger = byTestId(host, 'tb-trigger') as HTMLButtonElement
    expect(root.dataset.open).toBe('false')

    await act(async () => {
      trigger.click()
    })
    expect(root.dataset.open).toBe('true')

    // Повторный клик по триггеру снимает залипание.
    await act(async () => {
      trigger.click()
    })
    expect(root.dataset.open).toBe('false')

    await act(async () => {
      trigger.click()
    })
    expect(root.dataset.open).toBe('true')

    // Нажатие вне корня закрывает тап-режим.
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(root.dataset.open).toBe('false')

    // Нажатие внутри корня панель не закрывает.
    await act(async () => {
      trigger.click()
    })
    await act(async () => {
      trigger.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(root.dataset.open).toBe('true')
  })

  it('панель — role="toolbar" с aria-label, z-30 и pointer-events-none у корня', async () => {
    const host = await render(
      <FloatingCornerToolbar label="Действия" testId="tb">
        <button type="button">A</button>
      </FloatingCornerToolbar>,
    )
    const panel = byTestId(host, 'tb')!
    expect(panel.getAttribute('role')).toBe('toolbar')
    expect(panel.getAttribute('aria-label')).toBe('Действия')
    const root = rootOf(host, 'tb')
    expect(root.className).toContain('pointer-events-none')
    expect(root.className).toContain('absolute')
    expect(root.className).toContain('z-30')
  })
})
