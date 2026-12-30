import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { ResizeHandle } from './ResizeHandle'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderHandle(props: React.ComponentProps<typeof ResizeHandle>): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ResizeHandle {...props} />)
  })
  return container
}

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

describe('ResizeHandle — грип (три точки по центру)', () => {
  it('без grip декоративных точек нет', async () => {
    const container = await renderHandle({ position: 'right', onResize: () => {} })
    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep).not.toBeNull()
    expect(sep.children).toHaveLength(0)
    expect(sep.querySelector('[aria-hidden="true"]')).toBeNull()
  })

  it('grip: 3 точки, контейнер aria-hidden и pointer-events-none; direction=x → flex-col', async () => {
    const container = await renderHandle({ position: 'right', onResize: () => {}, grip: true })
    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep.getAttribute('aria-orientation')).toBe('vertical')

    const grip = sep.firstElementChild as HTMLElement
    expect(grip).not.toBeNull()
    expect(grip.getAttribute('aria-hidden')).toBe('true')
    expect(grip.className).toContain('pointer-events-none')
    expect(grip.className).toContain('flex')
    expect(grip.className).toContain('flex-col')
    expect(grip.className).not.toContain('flex-row')

    const dots = [...grip.children] as HTMLElement[]
    expect(dots).toHaveLength(3)
    for (const dot of dots) {
      expect(dot.tagName).toBe('SPAN')
      expect(dot.className).toContain('rounded-full')
    }
  })

  it('grip при direction=y: контейнер flex-row', async () => {
    const container = await renderHandle({
      position: 'right',
      direction: 'y',
      onResize: () => {},
      grip: true,
    })
    const sep = container.querySelector('[role="separator"]') as HTMLElement
    expect(sep.getAttribute('aria-orientation')).toBe('horizontal')

    const grip = sep.firstElementChild as HTMLElement
    expect(grip.getAttribute('aria-hidden')).toBe('true')
    expect(grip.className).toContain('flex-row')
    expect(grip.className).not.toContain('flex-col')
    expect(grip.children).toHaveLength(3)
  })
})
