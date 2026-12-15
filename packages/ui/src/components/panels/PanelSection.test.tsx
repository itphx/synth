import { describe, it, expect, afterEach } from 'vitest'
import { act } from 'react'
import type { ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { PanelBlock, PanelSection, PanelSectionHeader } from './PanelSection'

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

describe('PanelSection — плоская секция', () => {
  it('рендерит section без рамки-карточки с заголовком и содержимым', async () => {
    const host = await render(
      <PanelSection title="Terminals" testId="sec" count="3">
        <div data-testid="body">содержимое</div>
      </PanelSection>,
    )
    const section = host.querySelector('[data-testid="sec"]') as HTMLElement
    expect(section).not.toBeNull()
    expect(section.tagName).toBe('SECTION')
    expect(section.className).toContain('space-y-2')
    expect(section.className).toContain('min-w-0')
    // Рамки-карточки больше нет.
    expect(section.className).not.toContain('border')
    expect(section.className).not.toContain('bg-card')
    expect(section.className).not.toContain('rounded-lg')

    const body = host.querySelector('[data-testid="body"]')!
    expect(section.contains(body)).toBe(true)
  })

  it('заголовок: текст, счётчик и разделитель «·»', async () => {
    const host = await render(
      <PanelSection title="Terminals" testId="sec" count="3">
        <span />
      </PanelSection>,
    )
    const title = host.querySelector('[data-testid="sec-title"]') as HTMLElement
    expect(title.textContent).toBe('Terminals')
    expect(title.className).toContain('truncate')
    const headerGroup = title.parentElement!
    expect(headerGroup.className).toContain('uppercase')
    expect(headerGroup.className).toContain('tracking-wide')
    expect(headerGroup.className).toContain('text-muted-foreground')

    const count = host.querySelector('[data-testid="sec-count"]') as HTMLElement
    expect(count.textContent).toBe('3')
    expect(count.className).toContain('normal-case')

    const dot = [...headerGroup.querySelectorAll('span')].find(
      (el) => el.getAttribute('aria-hidden') === 'true',
    )
    expect(dot?.textContent).toBe('·')
  })

  it('без count — без разделителя «·» и без счётчика', async () => {
    const host = await render(
      <PanelSection title="Session" testId="sec">
        <span />
      </PanelSection>,
    )
    const title = host.querySelector('[data-testid="sec-title"]') as HTMLElement
    expect(title.textContent).toBe('Session')
    expect(host.querySelector('[data-testid="sec-count"]')).toBeNull()
    expect(title.parentElement!.textContent).toBe('Session')
    expect(host.textContent).not.toContain('·')
  })

  it('actions справа от заголовка', async () => {
    const host = await render(
      <PanelSection
        title="Secrets"
        testId="sec"
        count="2"
        actions={
          <button type="button" data-testid="add-action">
            +
          </button>
        }
      >
        <span />
      </PanelSection>,
    )
    const header = host.querySelector('section')!.firstElementChild as HTMLElement
    expect(header.className).toContain('justify-between')
    expect(header.className).toContain('min-h-4')
    const actionsWrap = header.lastElementChild as HTMLElement
    expect(actionsWrap.className).toContain('shrink-0')
    expect(actionsWrap.className).toContain('items-center')
    expect(actionsWrap.className).toContain('-my-1')
    expect(actionsWrap.querySelector('[data-testid="add-action"]')).not.toBeNull()
  })

  it('без testId data-testid не выставляются', async () => {
    const host = await render(
      <PanelSection title="Plain">
        <span />
      </PanelSection>,
    )
    expect(host.querySelector('[data-testid]')).toBeNull()
  })
})

describe('PanelBlock — блок-карточка', () => {
  it('section в рамке карточки, data-testid, заголовок с той же типографикой и содержимое', async () => {
    const host = await render(
      <PanelBlock title="Метрики" testId="blk">
        <div data-testid="body">тело</div>
      </PanelBlock>,
    )
    const block = host.querySelector('[data-testid="blk"]') as HTMLElement
    expect(block).not.toBeNull()
    expect(block.tagName).toBe('SECTION')
    expect(block.className).toContain('rounded-lg')
    expect(block.className).toContain('border')
    expect(block.className).toContain('border-border')
    expect(block.className).toContain('bg-card')
    expect(block.className).toContain('p-3')
    expect(block.className).toContain('space-y-2')
    expect(block.className).toContain('min-w-0')

    const title = host.querySelector('[data-testid="blk-title"]') as HTMLElement
    expect(title).not.toBeNull()
    expect(title.textContent).toBe('Метрики')
    expect(title.className).toContain('truncate')
    const headerGroup = title.parentElement!
    expect(headerGroup.className).toContain('uppercase')
    expect(headerGroup.className).toContain('tracking-wide')
    expect(headerGroup.className).toContain('text-muted-foreground')
    // Счётчика у блока нет.
    expect(host.querySelector('[data-testid="blk-count"]')).toBeNull()

    const body = host.querySelector('[data-testid="body"]')!
    expect(block.contains(body)).toBe(true)
  })

  it('actions справа от заголовка блока', async () => {
    const host = await render(
      <PanelBlock
        title="Поля"
        testId="blk"
        actions={
          <button type="button" data-testid="blk-action">
            +
          </button>
        }
      >
        <span />
      </PanelBlock>,
    )
    const header = host.querySelector('section')!.firstElementChild as HTMLElement
    expect(header.className).toContain('justify-between')
    expect(header.className).toContain('min-h-4')
    const actionsWrap = header.lastElementChild as HTMLElement
    expect(actionsWrap.className).toContain('shrink-0')
    expect(actionsWrap.className).toContain('-my-1')
    expect(actionsWrap.querySelector('[data-testid="blk-action"]')).not.toBeNull()
  })

  it('без title — шапки нет, содержимое рендерится', async () => {
    const host = await render(
      <PanelBlock testId="blk">
        <span data-testid="body" />
      </PanelBlock>,
    )
    const block = host.querySelector('[data-testid="blk"]') as HTMLElement
    expect(block.firstElementChild?.getAttribute('data-testid')).toBe('body')
    expect(host.querySelector('[data-testid="blk-title"]')).toBeNull()
  })
})

describe('PanelSectionHeader', () => {
  it('count и testId опциональны: без них нет «·» и data-testid', async () => {
    const host = await render(<PanelSectionHeader title="Only" />)
    expect(host.textContent).toBe('Only')
    expect(host.querySelector('[data-testid]')).toBeNull()
  })

  it('с testId и count выставляет адресные data-testid', async () => {
    const host = await render(<PanelSectionHeader title="Tools" count="5" testId="hdr" />)
    expect(host.querySelector('[data-testid="hdr-title"]')!.textContent).toBe('Tools')
    expect(host.querySelector('[data-testid="hdr-count"]')!.textContent).toBe('5')
    expect(host.textContent).toBe('Tools·5')
  })
})
