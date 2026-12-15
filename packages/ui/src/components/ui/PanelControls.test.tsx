import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import type { ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import {
  PanelAddButton,
  PanelChip,
  PanelChipGroup,
  PanelField,
  PanelFilterRow,
  PanelFilters,
  PanelIconButton,
  PanelInput,
  PanelSelect,
  PanelToggleRow,
} from './PanelControls'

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

const query = (host: HTMLElement, testId: string): HTMLElement | null =>
  host.querySelector(`[data-testid="${testId}"]`)

/** Установить значение нативного контрола и уведомить React об изменении. */
async function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  await act(async () => {
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  document.body.innerHTML = ''
})

describe('PanelChip', () => {
  it('активный: aria-pressed=true, primary-классы, клик вызывает onClick, testId', async () => {
    const onClick = vi.fn()
    const host = await render(
      <PanelChip active onClick={onClick} testId="chip-all" title="Все">
        Все
      </PanelChip>,
    )
    const chip = query(host, 'chip-all') as HTMLButtonElement
    expect(chip).not.toBeNull()
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.getAttribute('type')).toBe('button')
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    expect(chip.getAttribute('title')).toBe('Все')
    expect(chip.className).toContain('bg-primary')
    expect(chip.className).toContain('text-primary-foreground')
    expect(chip.className).toContain('border-transparent')
    expect(chip.className).toContain('h-[var(--panel-control-height)]')

    await act(async () => {
      chip.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('неактивный: aria-pressed=false, outline-muted-классы', async () => {
    const host = await render(
      <PanelChip active={false} onClick={vi.fn()} testId="chip-idle">
        Idle
      </PanelChip>,
    )
    const chip = query(host, 'chip-idle') as HTMLButtonElement
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    expect(chip.className).toContain('border-muted-foreground')
    expect(chip.className).toContain('text-muted-foreground')
    expect(chip.className).not.toContain('bg-primary')
  })

  it('disabled блокирует клик и имеет opacity-50', async () => {
    const onClick = vi.fn()
    const host = await render(
      <PanelChip active={false} onClick={onClick} disabled>
        Off
      </PanelChip>,
    )
    const chip = host.querySelector('button') as HTMLButtonElement
    expect(chip.disabled).toBe(true)
    expect(chip.className).toContain('disabled:opacity-50')
    await act(async () => {
      chip.click()
    })
    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('PanelChipGroup', () => {
  it('role=group, aria-label, data-testid и flex-классы', async () => {
    const host = await render(
      <PanelChipGroup ariaLabel="Фильтр по виду" testId="chips">
        <span>a</span>
      </PanelChipGroup>,
    )
    const group = query(host, 'chips')!
    expect(group.getAttribute('role')).toBe('group')
    expect(group.getAttribute('aria-label')).toBe('Фильтр по виду')
    expect(group.className).toContain('flex')
    expect(group.className).toContain('flex-wrap')
    expect(group.className).toContain('items-center')
    expect(group.className).toContain('gap-1')
    expect(group.textContent).toBe('a')
  })
})

describe('PanelInput', () => {
  it('значение, onChange и классы высоты панели', async () => {
    const onChange = vi.fn()
    const host = await render(
      <PanelInput aria-label="Поиск" value="abc" onChange={onChange} data-testid="inp" />,
    )
    const input = query(host, 'inp') as HTMLInputElement
    expect(input.tagName).toBe('INPUT')
    expect(input.value).toBe('abc')
    expect(input.className).toContain('h-[var(--panel-control-height)]')
    expect(input.className).toContain('w-full')
    expect(input.className).toContain('min-w-0')
    expect(input.className).toContain('rounded-lg')
    expect(input.className).toContain('border')
    expect(input.className).toContain('border-border')
    expect(input.className).toContain('bg-background')
    expect(input.className).toContain('text-sm')

    await setNativeValue(input, 'xyz')
    expect(onChange).toHaveBeenCalled()
  })

  it('className снаружи дополняет классы (flex-1)', async () => {
    const host = await render(<PanelInput className="flex-1" />)
    const input = host.querySelector('input')!
    expect(input.className).toContain('flex-1')
  })
})

describe('PanelSelect', () => {
  it('нативный select внутри обёртки: onChange, шеврон svg, testId на select, className на обёртке', async () => {
    const onChange = vi.fn()
    const host = await render(
      <PanelSelect
        aria-label="Сортировка"
        data-testid="sel"
        className="flex-1"
        value="a"
        onChange={onChange}
      >
        <option value="a">A</option>
        <option value="b">B</option>
      </PanelSelect>,
    )
    const select = query(host, 'sel') as HTMLSelectElement
    expect(select.tagName).toBe('SELECT')
    expect(select.getAttribute('aria-label')).toBe('Сортировка')
    expect(select.className).toContain('w-full')
    expect(select.className).toContain('appearance-none')
    expect(select.className).toContain('h-[var(--panel-control-height)]')
    expect(select.className).not.toContain('flex-1')

    const wrapper = select.parentElement!
    expect(wrapper.tagName).toBe('DIV')
    expect(wrapper.className).toContain('relative')
    expect(wrapper.className).toContain('min-w-0')
    expect(wrapper.className).toContain('flex-1')

    const chevron = wrapper.querySelector('svg')
    expect(chevron).not.toBeNull()
    expect(chevron!.getAttribute('class')).toContain('pointer-events-none')
    expect(chevron!.getAttribute('class')).toContain('absolute')

    await setNativeValue(select, 'b')
    expect(onChange).toHaveBeenCalled()
  })
})

describe('PanelField', () => {
  it('подпись text-xs text-muted-foreground и контрол внутри label', async () => {
    const host = await render(
      <PanelField label="Проект">
        <PanelInput data-testid="field-input" />
      </PanelField>,
    )
    const label = host.querySelector('label')!
    expect(label).not.toBeNull()
    expect(label.className).toContain('block')
    expect(label.className).toContain('space-y-1')
    const caption = label.querySelector('span')!
    expect(caption.textContent).toBe('Проект')
    expect(caption.className).toContain('text-xs')
    expect(caption.className).toContain('text-muted-foreground')
    const input = query(host, 'field-input')!
    expect(label.contains(input)).toBe(true)
  })
})

describe('PanelIconButton / PanelAddButton', () => {
  it('title+aria-label, иконка, клик, testId', async () => {
    const onClick = vi.fn()
    const host = await render(
      <PanelIconButton icon="refresh" label="Обновить" onClick={onClick} testId="btn" />,
    )
    const button = query(host, 'btn') as HTMLButtonElement
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('title')).toBe('Обновить')
    expect(button.getAttribute('aria-label')).toBe('Обновить')
    expect(button.querySelector('svg')).not.toBeNull()
    expect(button.className).toContain('size-[var(--panel-control-height)]')
    expect(button.className).not.toContain('panel-compact-hit')
    expect(button.className).not.toContain('pointer-coarse:size-10')

    await act(async () => {
      button.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('disabled и destructive', async () => {
    const onClick = vi.fn()
    const host = await render(
      <PanelIconButton
        icon="delete-bin"
        label="Удалить"
        onClick={onClick}
        disabled
        destructive
        testId="del"
      />,
    )
    const button = query(host, 'del') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.className).toContain('hover:text-destructive')
    expect(button.className).toContain('disabled:opacity-50')
    await act(async () => {
      button.click()
    })
    expect(onClick).not.toHaveBeenCalled()
  })

  it('loading: спиннер loader-2 с animate-spin', async () => {
    const host = await render(
      <PanelIconButton icon="refresh" label="Обновить" onClick={vi.fn()} loading testId="busy" />,
    )
    const svg = query(host, 'busy')!.querySelector('svg')!
    expect(svg.getAttribute('class')).toContain('animate-spin')
  })

  it('PanelIconButton compact: 24px + panel-compact-hit и иконка 14px', async () => {
    const host = await render(
      <PanelIconButton icon="refresh" label="Обновить" onClick={vi.fn()} compact testId="cbtn" />,
    )
    const button = query(host, 'cbtn') as HTMLButtonElement
    expect(button.className).toContain('size-6')
    expect(button.className).toContain('panel-compact-hit')
    expect(button.className).not.toContain('size-[var(--panel-control-height)]')
    const svg = button.querySelector('svg')!
    expect(svg.getAttribute('class')).toContain('size-3.5')
  })

  it('PanelAddButton: компактный квадрат 24px, panel-compact-hit, иконка add 14px', async () => {
    const onClick = vi.fn()
    const host = await render(<PanelAddButton label="Добавить" onClick={onClick} testId="add" />)
    const button = query(host, 'add') as HTMLButtonElement
    expect(button.getAttribute('aria-label')).toBe('Добавить')
    expect(button.getAttribute('title')).toBe('Добавить')
    expect(button.className).toContain('size-6')
    expect(button.className).toContain('panel-compact-hit')
    expect(button.className).not.toContain('size-[var(--panel-control-height)]')
    const svg = button.querySelector('svg')!
    expect(svg).not.toBeNull()
    expect(svg.getAttribute('class')).toContain('size-3.5')
    await act(async () => {
      button.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('PanelToggleRow', () => {
  it('подпись + Toggle (role=switch), клик, testId на обёртке, ml-auto', async () => {
    const onToggle = vi.fn()
    const host = await render(
      <PanelToggleRow
        label="Весь проект"
        enabled={false}
        onToggle={onToggle}
        ariaLabel="Весь проект"
        testId="whole-project"
      />,
    )
    const wrapper = query(host, 'whole-project')!
    expect(wrapper.tagName).toBe('SPAN')
    expect(wrapper.className).toContain('ml-auto')
    expect(wrapper.textContent).toBe('Весь проект')
    const toggle = wrapper.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('Весь проект')
    expect(wrapper.querySelector('[data-testid="whole-project"]')).toBeNull()

    await act(async () => {
      toggle.click()
    })
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('toggleTestId уходит на Toggle, testId остаётся на обёртке', async () => {
    const host = await render(
      <PanelToggleRow
        label="Показать инстансные"
        enabled
        onToggle={vi.fn()}
        ariaLabel="Показать инстансные"
        testId="scope-filter"
        toggleTestId="show-instance"
      />,
    )
    const wrapper = query(host, 'scope-filter')!
    expect(wrapper.querySelector('[data-testid="show-instance"]')).not.toBeNull()
    const toggle = query(host, 'show-instance') as HTMLButtonElement
    expect(toggle.tagName).toBe('BUTTON')
    expect(toggle.getAttribute('role')).toBe('switch')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.getAttribute('aria-label')).toBe('Показать инстансные')
  })
})

describe('PanelFilters / PanelFilterRow', () => {
  it('структура и классы контейнера и ряда', async () => {
    const host = await render(
      <PanelFilters testId="filters">
        <PanelFilterRow className="extra">
          <span data-testid="cell">x</span>
        </PanelFilterRow>
      </PanelFilters>,
    )
    const filters = query(host, 'filters')!
    expect(filters.className).toContain('space-y-2')
    expect(filters.className).toContain('min-w-0')
    const row = filters.firstElementChild as HTMLElement
    expect(row.className).toContain('flex')
    expect(row.className).toContain('min-w-0')
    expect(row.className).toContain('items-center')
    expect(row.className).toContain('gap-2')
    expect(row.className).toContain('extra')
    expect(query(host, 'cell')).not.toBeNull()
  })
})
