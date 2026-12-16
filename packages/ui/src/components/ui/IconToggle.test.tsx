import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { IconToggle } from './Toggle'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function renderIconToggle(
  props: Parameters<typeof IconToggle>[0],
): Promise<HTMLButtonElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(<IconToggle {...props} />)
  })
  return host.querySelector('button[role="switch"]') as HTMLButtonElement
}

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
})

describe('IconToggle', () => {
  it('role=switch, aria-checked/aria-label/title, клик вызывает onToggle', async () => {
    const onToggle = vi.fn()
    const el = await renderIconToggle({
      enabled: true,
      onToggle,
      onIcon: 'eye',
      offIcon: 'eye-off',
      ariaLabel: 'Доступен',
      title: 'Доступен',
      testId: 't',
    })

    expect(el.type).toBe('button')
    expect(el.getAttribute('aria-checked')).toBe('true')
    expect(el.getAttribute('aria-label')).toBe('Доступен')
    expect(el.getAttribute('title')).toBe('Доступен')
    expect(el.getAttribute('data-testid')).toBe('t')
    expect(el.disabled).toBe(false)
    expect(el.getAttribute('aria-busy')).toBeNull()

    await act(async () => {
      el.click()
    })
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('цвет и иконка: on — text-primary + onIcon, off — text-muted-foreground + offIcon', async () => {
    const on = await renderIconToggle({
      enabled: true,
      onToggle: vi.fn(),
      onIcon: 'star',
      offIcon: 'star-off',
      ariaLabel: 'on',
    })
    expect(on.classList.contains('text-primary')).toBe(true)
    expect(on.classList.contains('text-muted-foreground')).toBe(false)
    expect(on.classList.contains('hover:bg-interactive-hover')).toBe(true)
    const onIconSvg = on.querySelector('svg')!
    const onPath = onIconSvg.innerHTML

    const off = await renderIconToggle({
      enabled: false,
      onToggle: vi.fn(),
      onIcon: 'star',
      offIcon: 'star-off',
      ariaLabel: 'off',
    })
    expect(off.getAttribute('aria-checked')).toBe('false')
    expect(off.classList.contains('text-muted-foreground')).toBe(true)
    expect(off.classList.contains('text-primary')).toBe(false)
    const offPath = off.querySelector('svg')!.innerHTML

    // Иконка действительно меняется между состояниями.
    expect(onPath).not.toBe(offPath)
    expect(on.querySelector('svg')!.getAttribute('class')).toContain('size-4')
  })

  it('pending: aria-busy=true, cursor-progress + opacity-60, клик не блокируется', async () => {
    const onToggle = vi.fn()
    const el = await renderIconToggle({
      enabled: true,
      onToggle,
      onIcon: 'eye',
      offIcon: 'eye-off',
      ariaLabel: 'x',
      pending: true,
    })

    expect(el.disabled).toBe(false)
    expect(el.getAttribute('aria-busy')).toBe('true')
    expect(el.classList.contains('cursor-progress')).toBe(true)
    expect(el.classList.contains('opacity-60')).toBe(true)
    expect(el.classList.contains('cursor-pointer')).toBe(false)

    await act(async () => {
      el.click()
    })
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('disabled: атрибут disabled, opacity-40 + cursor-default, клик не проходит', async () => {
    const onToggle = vi.fn()
    const el = await renderIconToggle({
      enabled: false,
      onToggle,
      onIcon: 'eye',
      offIcon: 'eye-off',
      ariaLabel: 'x',
      disabled: true,
    })

    expect(el.disabled).toBe(true)
    expect(el.getAttribute('aria-busy')).toBeNull()
    expect(el.classList.contains('opacity-40')).toBe(true)
    expect(el.classList.contains('cursor-default')).toBe(true)
    expect(el.classList.contains('cursor-pointer')).toBe(false)
    expect(el.classList.contains('hover:bg-interactive-hover')).toBe(false)

    await act(async () => {
      el.click()
    })
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('disabled важнее pending: cursor-default, без cursor-progress', async () => {
    const el = await renderIconToggle({
      enabled: false,
      onToggle: vi.fn(),
      onIcon: 'eye',
      offIcon: 'eye-off',
      ariaLabel: 'x',
      disabled: true,
      pending: true,
    })

    expect(el.disabled).toBe(true)
    expect(el.getAttribute('aria-busy')).toBe('true')
    expect(el.classList.contains('cursor-default')).toBe(true)
    expect(el.classList.contains('cursor-progress')).toBe(false)
  })
})
