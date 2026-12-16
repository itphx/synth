import { describe, it, expect, vi, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { PANEL_BADGE, PANEL_TONE_CLASS, PanelCard } from './PanelCard'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

/** Рендер карточки в списке (`li` — корень карточки) под провайдером i18n. */
async function renderCard(props: Parameters<typeof PanelCard>[0]): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(
      <ul>
        <I18nProvider>
          <PanelCard {...props} />
        </I18nProvider>
      </ul>,
    )
  })
  return host
}

const query = (host: HTMLElement, testId: string): HTMLElement | null =>
  host.querySelector(`[data-testid="${testId}"]`)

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

describe('PanelCard — шапка', () => {
  it('корень — li с testId, иконкой, заголовком-строкой (truncate + title)', async () => {
    const host = await renderCard({ testId: 'card', icon: 'terminal-box', title: 'Run 1' })

    const root = query(host, 'card')
    expect(root).not.toBeNull()
    expect(root!.tagName).toBe('LI')
    expect(root!.className).toContain('rounded-lg')
    expect(root!.className).toContain('bg-surface-inset')

    // Иконка вида — svg слева в шапке.
    const icon = root!.querySelector('svg')
    expect(icon).not.toBeNull()

    // Заголовок-строка: усечение + подсказка `title`.
    const title = root!.querySelector('[title="Run 1"]')
    expect(title).not.toBeNull()
    expect(title!.textContent).toBe('Run 1')
    expect(title!.className).toContain('truncate')
    expect(title!.className).toContain('text-sm')
    expect(title!.className).toContain('font-medium')
  })

  it('заголовок ReactNode рендерится как есть, без подсказки-строки', async () => {
    const host = await renderCard({
      testId: 'card',
      title: <span data-testid="custom-title">Составной <em>заголовок</em></span>,
    })

    const custom = query(host, 'custom-title')
    expect(custom).not.toBeNull()
    expect(custom!.textContent).toBe('Составной заголовок')
    expect(custom!.parentElement?.getAttribute('title')).toBeNull()
  })

  it('status: бейдж с тоном по умолчанию и testId `${testId}-status`', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      status: { label: 'Running', tone: 'primary' },
    })

    const badge = query(host, 'card-status')
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toBe('Running')
    expect(badge!.className).toContain(PANEL_BADGE.split(' ')[0]!)
    expect(badge!.className).toContain(PANEL_TONE_CLASS.primary)
  })

  it('status без тона — нейтральный (muted); свой testId и иконка сохраняются', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      status: {
        label: 'Wait',
        testId: 'my-status',
        icon: <span data-testid="status-icon" />,
      },
    })

    const badge = query(host, 'my-status')
    expect(badge).not.toBeNull()
    expect(badge!.className).toContain(PANEL_TONE_CLASS.muted)
    expect(query(host, 'status-icon')).not.toBeNull()
    expect(query(host, 'card-status')).toBeNull()
  })

  it('шапка — один panel-card-head (без flex-wrap): иконка, имя, status, бейджи, aside в одной строке', async () => {
    const host = await renderCard({
      testId: 'card',
      icon: 'terminal-box',
      title: 'Run',
      status: { label: 'Running', tone: 'primary' },
      badges: [
        { label: 'script: dev', tone: 'caution', testId: 'card-script' },
        { label: 'extra' },
      ],
      aside: <span data-testid="card-aside">2m</span>,
    })

    const title = host.querySelector('[title="Run"]')!
    const head = title.parentElement!
    expect(head.className).toContain('panel-card-head')
    expect(head.className).toContain('flex')
    expect(head.className).toContain('min-w-0')
    expect(head.className).toContain('items-center')
    expect(head.className).toContain('gap-2')
    // Перенос бейджей на вторую строку — только CSS в мобильном варианте, не структура.
    expect(head.className).not.toContain('flex-wrap')

    // Всё содержимое шапки — в одном флексе: иконка, status и aside на месте.
    expect(head.contains(query(host, 'card-status'))).toBe(true)
    expect(head.contains(query(host, 'card-aside'))).toBe(true)
    expect(head.querySelector('svg')).not.toBeNull()

    // Порядок: status → контейнер бейджей → aside.
    const badgesBox = query(host, 'card-badges')!
    expect(badgesBox).not.toBeNull()
    const children = [...head.children]
    const statusIndex = children.indexOf(query(host, 'card-status')!)
    const badgesIndex = children.indexOf(badgesBox)
    const asideIndex = children.findIndex((el) => el.contains(query(host, 'card-aside')))
    expect(statusIndex).toBeGreaterThan(0)
    expect(badgesIndex).toBeGreaterThan(statusIndex)
    expect(asideIndex).toBeGreaterThan(badgesIndex)

    // Контейнер бейджей сжимается и переносит бейджи внутри себя (шапку не распирает).
    expect(badgesBox.className).toContain('panel-card-badges')
    expect(badgesBox.className).toContain('min-w-0')
    expect(badgesBox.className).toContain('flex-wrap')
    expect(badgesBox.className).not.toContain('float-right')

    // Длинный бейдж усекается.
    const script = query(host, 'card-script')!
    expect(script.textContent).toBe('script: dev')
    expect(script.className).toContain(PANEL_TONE_CLASS.caution)
    expect(script.className).toContain('truncate')
    expect(script.className).toContain('max-w-full')
    expect(badgesBox.contains(script)).toBe(true)

    expect(query(host, 'card-aside')!.textContent).toBe('2m')
    expect(query(host, 'card-status')!.textContent).toBe('Running')
  })

  it('без badges контейнера бейджей нет, шапка остаётся', async () => {
    const host = await renderCard({ testId: 'card', title: 'Run', badges: [] })

    expect(query(host, 'card-badges')).toBeNull()
    const title = host.querySelector('[title="Run"]')!
    expect(title.parentElement!.className).toContain('panel-card-head')
  })

  it('мобильный перенос бейджей — CSS-правила device-phone/device-tablet в styles/index.css', () => {
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../styles/index.css')
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toMatch(
      /html\.device-phone \.panel-card-head,\s*\n\s*html\.device-tablet \.panel-card-head \{\s*\n\s*flex-wrap: wrap;/,
    )
    expect(css).toMatch(
      /html\.device-phone \.panel-card-badges,\s*\n\s*html\.device-tablet \.panel-card-badges \{\s*\n\s*order: 10;\s*\n\s*flex-basis: 100%;/,
    )
  })
})

describe('PanelCard — body и error', () => {
  it('body и error выводятся со своими testId и стилями', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      body: 'Текст факта',
      error: 'boom',
    })

    const body = query(host, 'card-body')
    expect(body).not.toBeNull()
    expect(body!.textContent).toBe('Текст факта')
    expect(body!.className).toContain('text-muted-foreground')

    const error = query(host, 'card-error')
    expect(error).not.toBeNull()
    expect(error!.textContent).toBe('boom')
    expect(error!.className).toContain('text-destructive')
  })

  it('без body/error узлы не рендерятся', async () => {
    const host = await renderCard({ testId: 'card', title: 'Run' })

    expect(query(host, 'card-body')).toBeNull()
    expect(query(host, 'card-error')).toBeNull()
  })
})

describe('PanelCard — сворачиваемый блок «Подробности»', () => {
  it('свёрнут по умолчанию: details без open, подпись из словаря, поля внутри', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      details: {
        testId: 'card-details',
        fields: [
          { label: 'Session', value: 's1', mono: true, testId: 'card-field-session' },
          { label: 'Uptime', value: '2m' },
        ],
      },
    })

    const details = query(host, 'card-details') as HTMLDetailsElement | null
    expect(details).not.toBeNull()
    expect(details!.tagName).toBe('DETAILS')
    expect(details!.open).toBe(false)
    expect(details!.hasAttribute('open')).toBe(false)

    const summary = details!.querySelector('summary')!
    expect(summary.textContent).toBe('Details')
    // Стрелка: свёрнуто — вправо, раскрыто — поворот на 90°.
    const arrow = summary.querySelector('svg')!
    expect(arrow.getAttribute('class')).toContain('group-open:rotate-90')

    // Содержимое остаётся в DOM (jsdom не скрывает закрытый details) — поля на месте.
    const field = query(host, 'card-field-session')
    expect(field).not.toBeNull()
    expect(field!.textContent).toContain('Session')
    expect(field!.textContent).toContain('s1')
    expect(details!.textContent).toContain('Uptime')
  })

  it('раскрывается по клику на summary', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      details: { testId: 'card-details', fields: [{ label: 'Session', value: 's1' }] },
    })

    const details = query(host, 'card-details') as HTMLDetailsElement
    expect(details.open).toBe(false)

    await act(async () => {
      details.querySelector('summary')!.click()
    })

    expect(details.open).toBe(true)
    expect(details.hasAttribute('open')).toBe(true)
  })

  it('defaultOpen: блок раскрыт сразу', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      details: { defaultOpen: true, fields: [{ label: 'Session', value: 's1' }] },
    })

    const details = host.querySelector('details') as HTMLDetailsElement
    expect(details.open).toBe(true)
    expect(details.hasAttribute('open')).toBe(true)
  })

  it('произвольная подпись, содержимое и несколько блоков', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      details: [
        {
          label: 'Result',
          testId: 'card-summary',
          content: <div data-testid="card-summary-body">ответ модели</div>,
        },
        { fields: [{ label: 'Session', value: 's1' }], testId: 'card-details' },
      ],
    })

    const blocks = host.querySelectorAll('details')
    expect(blocks.length).toBe(2)

    const summaryBlock = query(host, 'card-summary') as HTMLDetailsElement
    expect(summaryBlock.querySelector('summary')!.textContent).toBe('Result')
    // Содержимое рендерится как есть (без обёртки) — первый div внутри details это оно.
    expect(summaryBlock.querySelector('div')).toBe(query(host, 'card-summary-body'))
    expect(summaryBlock.open).toBe(false)

    const detailsBlock = query(host, 'card-details') as HTMLDetailsElement
    expect(detailsBlock.querySelector('summary')!.textContent).toBe('Details')
    expect(detailsBlock.textContent).toContain('s1')
  })
})

describe('PanelCard — действия', () => {
  it('иконочная кнопка: onClick, подпись, testId по умолчанию `${testId}-${key}`', async () => {
    const onClick = vi.fn()
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      actions: [{ key: 'stop', icon: 'stop', label: 'Stop', onClick }],
    })

    const button = query(host, 'card-stop') as HTMLButtonElement | null
    expect(button).not.toBeNull()
    expect(button!.tagName).toBe('BUTTON')
    expect(button!.getAttribute('title')).toBe('Stop')
    expect(button!.getAttribute('aria-label')).toBe('Stop')
    expect(button!.disabled).toBe(false)

    await act(async () => {
      button!.click()
    })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('disabled блокирует клик, destructive красит наведение, свой testId важнее выведенного', async () => {
    const onClick = vi.fn()
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      actions: [
        {
          key: 'delete',
          icon: 'delete-bin',
          label: 'Remove',
          onClick,
          disabled: true,
          destructive: true,
          testId: 'custom-delete',
        },
      ],
    })

    const button = query(host, 'custom-delete') as HTMLButtonElement | null
    expect(button).not.toBeNull()
    expect(query(host, 'card-delete')).toBeNull()
    expect(button!.disabled).toBe(true)
    expect(button!.className).toContain('hover:text-destructive')

    await act(async () => {
      button!.click()
    })
    expect(onClick).not.toHaveBeenCalled()
  })

  it('без действий рядов кнопок нет', async () => {
    const host = await renderCard({ testId: 'card', title: 'Run', actions: [] })

    expect(host.querySelector('button')).toBeNull()
  })
})

describe('PanelCard — корень и слоты', () => {
  it('dataAttributes попадают на корневой li (с префиксом и без)', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      dataAttributes: { 'data-kind': 'process', status: 'running' },
    })

    const root = query(host, 'card')!
    expect(root.getAttribute('data-kind')).toBe('process')
    expect(root.getAttribute('data-status')).toBe('running')
  })

  it('children рендерятся всегда видимыми (вне details)', async () => {
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      details: { fields: [{ label: 'Session', value: 's1' }], testId: 'card-details' },
      children: <div data-testid="card-extra">история</div>,
    })

    const extra = query(host, 'card-extra')!
    expect(extra.closest('details')).toBeNull()
    expect(extra.textContent).toBe('история')
  })

  it('onMouseDown и onAuxClick привязаны к корню', async () => {
    const onMouseDown = vi.fn()
    const onAuxClick = vi.fn()
    const host = await renderCard({
      testId: 'card',
      title: 'Run',
      onMouseDown,
      onAuxClick,
    })

    const root = query(host, 'card')!
    await act(async () => {
      root.dispatchEvent(new MouseEvent('mousedown', { button: 1, bubbles: true }))
      root.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }))
    })

    expect(onMouseDown).toHaveBeenCalledTimes(1)
    expect(onAuxClick).toHaveBeenCalledTimes(1)
  })
})

describe('PanelCard — стандартный текстовый блок (text)', () => {
  it('3 строки с переносами, бейджи плавают в верхней строке, клик разворачивает', async () => {
    const host = await renderCard({
      testId: 'card',
      text: 'Строка 1\nСтрока 2\nСтрока 3\nСтрока 4',
      textTestId: 'card-text',
      status: { label: 'Active', tone: 'success' },
    })

    const button = query(host, 'card-text') as HTMLButtonElement
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('aria-expanded')).toBe('false')

    const content = query(host, 'card-text-content')!
    expect(content.className).toContain('line-clamp-3')
    expect(content.className).toContain('whitespace-pre-line')
    expect(content.textContent).toContain('Строка 1\nСтрока 2\nСтрока 3\nСтрока 4')

    // Бейдж — внутри плавающего блока в верхней строке текста.
    const badge = query(host, 'card-status')!
    expect(badge.parentElement!.className).toContain('float-right')

    await act(async () => {
      button.click()
    })
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(query(host, 'card-text-content')!.className).not.toContain('line-clamp-3')

    await act(async () => {
      button.click()
    })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(query(host, 'card-text-content')!.className).toContain('line-clamp-3')
  })

  it('title в режиме text не рисуется; testId по умолчанию `${testId}-text`', async () => {
    const host = await renderCard({ testId: 'card', text: 'Один', title: 'Заголовок' })

    const button = query(host, 'card-text') as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(host.textContent).not.toContain('Заголовок')
  })
})
