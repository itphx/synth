import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TreeNode } from './TreeNode'
import type { TreeAction, TreeStatus } from './types'
import type { ContextMenuEntry } from './types'
import type { SessionLabelTone } from '@/lib/sessionBadgeState'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderNode(actions: TreeAction[]): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TreeNode id="proj-1" label="Project" actions={actions} />
      </I18nProvider>,
    )
  })
  return container
}

/** Узел с произвольным статусом и счётчиком непрочитанных. */
async function renderStatusNode(props: {
  status?: TreeStatus
  unreadCount?: number
  labelTone?: SessionLabelTone
  labelAriaKey?: string
  labelMuted?: boolean
  title?: string
  subtitle?: string
  contextItems?: ContextMenuEntry[]
}): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TreeNode id="session:s1" label="Session" {...props} />
      </I18nProvider>,
    )
  })
  return container
}

/** Точка-индикатор статуса в строке дерева. */
function statusDot(container: ParentNode): HTMLElement | null {
  return container.querySelector<HTMLElement>('span[role="img"]')
}

/** Span с названием узла (внутри строки). */
function labelSpan(container: ParentNode): HTMLElement | null {
  const node = container.querySelector('[data-tree-node]')
  if (!node) return null
  return [...node.querySelectorAll('span')].find(
    (el) => el.textContent === 'Session' && !el.querySelector('svg'),
  ) ?? null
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

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

describe('TreeNode — ActionButton с menuItems: попап не «убегает»', () => {
  const menuAction = (): TreeAction => ({
    id: 'new-session',
    icon: 'add',
    title: 'New session',
    menuItems: [
      { label: 'Create locally', icon: 'server', onClick: () => {} },
      { label: 'Create on server', icon: 'server', onClick: () => {} },
    ],
  })

  it('до клика триггер hover-only (класс hidden)', async () => {
    const container = await renderNode([menuAction()])
    const trigger = container.querySelector('button[title="New session"]')
    expect(trigger).not.toBeNull()
    expect(trigger!.classList.contains('hidden')).toBe(true)
  })

  it('пока меню открыто — триггер остаётся видимым (без класса hidden)', async () => {
    const container = await renderNode([menuAction()])
    const trigger = container.querySelector('button[title="New session"]') as HTMLButtonElement
    expect(trigger.classList.contains('hidden')).toBe(true)

    await click(trigger)

    // Пункты меню появились (рендерятся в портале, вне строки).
    expect(document.body.textContent).toContain('Create locally')
    expect(document.body.textContent).toContain('Create on server')

    // Ключевая регрессия: триггер не должен стать display:none, иначе
    // Radix Popper теряет якорь (rect = 0,0) и попап уезжает вверх/в угол.
    expect(trigger.classList.contains('hidden')).toBe(false)
  })

  it('закрытие по Escape возвращает hover-only состояние', async () => {
    const container = await renderNode([menuAction()])
    const trigger = container.querySelector('button[title="New session"]') as HTMLButtonElement

    await click(trigger)
    expect(trigger.classList.contains('hidden')).toBe(false)

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })

    expect(trigger.classList.contains('hidden')).toBe(true)
  })

  it('обычное действие без menuItems: hover-only и onClick срабатывает', async () => {
    const onClick = vi.fn()
    const container = await renderNode([
      { id: 'plain', icon: 'add', title: 'Plain action', onClick },
    ])
    const trigger = container.querySelector('button[title="Plain action"]') as HTMLButtonElement
    expect(trigger.classList.contains('hidden')).toBe(true)

    await click(trigger)
    expect(onClick).toHaveBeenCalledTimes(1)
    // Поведение обычного действия не меняется — остаётся hover-only.
    expect(trigger.classList.contains('hidden')).toBe(true)
  })
})

/**
 * Регресс владельца (мобильное выравнивание): у всегда-видимой кнопки класса
 * видимости нет, и без базового `inline-flex` `<button>` оставался
 * `inline-block` — `items-center`/`justify-center` не работали, иконка не
 * центрировалась (было видно в секции «Избранное» на телефоне).
 */
describe('TreeNode — раскладка кнопок действий', () => {
  it('alwaysVisible: кнопка получает базовый inline-flex и центрирует иконку', async () => {
    const container = await renderNode([
      { id: 'pinned', icon: 'pushpin', title: 'Pinned', alwaysVisible: true, onClick: () => {} },
    ])

    const button = container.querySelector('button[title="Pinned"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    // Всегда видима: ни `hidden`, ни меню-режима.
    expect(button.classList.contains('hidden')).toBe(false)
    expect(button.classList.contains('inline-flex')).toBe(true)
    expect(button.classList.contains('items-center')).toBe(true)
    expect(button.classList.contains('justify-center')).toBe(true)
  })

  it('hover-действие остаётся скрытым до наведения (hidden перекрывает базовый inline-flex)', async () => {
    const container = await renderNode([
      { id: 'hover', icon: 'star', title: 'Hover action', onClick: () => {} },
    ])

    const button = container.querySelector('button[title="Hover action"]') as HTMLButtonElement
    expect(button.classList.contains('hidden')).toBe(true)
    expect(button.classList.contains('group-hover:inline-flex')).toBe(true)
  })

  it('className действия (цвет звезды/галочки) навешивается на иконку, не на кнопку', async () => {
    const container = await renderNode([
      {
        id: 'favorite',
        icon: 'star-fill',
        title: 'Favorites',
        className: 'text-status-attention',
        alwaysVisible: true,
        onClick: () => {},
      },
    ])

    const button = container.querySelector('button[title="Favorites"]') as HTMLButtonElement
    const icon = button.querySelector('svg')!
    expect(icon.classList.contains('text-status-attention')).toBe(true)
    // Кнопка остаётся со своими токенами варианта (цвет действия — не её дело).
    expect(button.classList.contains('text-status-attention')).toBe(false)
  })
})

describe('TreeNode — индикатор статуса', () => {
  it('точки статуса нет, когда статус не задан', async () => {
    const container = await renderStatusNode({})
    expect(statusDot(container)).toBeNull()
  })

  it('«ждёт подтверждения прав»: точка оранжевая из темы, название тоже оранжевое', async () => {
    const container = await renderStatusNode({ status: 'approval' })

    const dot = statusDot(container)
    expect(dot).not.toBeNull()
    expect(dot!.classList.contains('bg-status-caution')).toBe(true)

    const label = labelSpan(container)
    expect(label).not.toBeNull()
    expect(label!.classList.contains('text-status-caution')).toBe(true)
    // Палитра Tailwind в статусех не используется.
    expect(container.innerHTML).not.toContain('orange-400')
  })

  it('у точки статуса есть текстовая подпись (доступность: цвет не единственный сигнал)', async () => {
    const container = await renderStatusNode({ status: 'approval' })
    const dot = statusDot(container)!
    // Ключ `leftPanel.approvalNeeded` — текстовый дубль оранжевого цвета.
    // Отдельный от `attentionNeeded` («очередь зависла»).
    expect(dot.getAttribute('aria-label')).toBe('Approval needed')
    expect(dot.getAttribute('title')).toBe('Approval needed')
  })

  it('«ждёт подтверждения прав» перекрывает непрочитанное', async () => {
    const container = await renderStatusNode({ status: 'approval', unreadCount: 3 })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-status-caution')).toBe(true)
    expect(label.classList.contains('text-orange-400')).toBe(false)
  })

  it('непрочитанное больше не красит название: тон берётся только из модели', async () => {
    // Смена поведения по ADR-118 §1: непрочитанное копится лишь у событий
    // «требуется действие», а цвет названия — тон из `sessionBadgeState`.
    // Хардкод `text-orange-400` из дерева убран.
    const container = await renderStatusNode({ unreadCount: 2 })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-orange-400')).toBe(false)
    expect(label.classList.contains('text-foreground')).toBe(true)
    expect(statusDot(container)).toBeNull()
  })

  it('у существующих статусов точка окрашена токеном темы и подписана', async () => {
    const streaming = await renderStatusNode({ status: 'streaming' })
    const streamingDot = statusDot(streaming)!
    expect(streamingDot.classList.contains('bg-status-info')).toBe(true)
    expect(streamingDot.getAttribute('aria-label')).toBe('Streaming')

    const blocked = await renderStatusNode({ status: 'blocked' })
    const blockedDot = statusDot(blocked)!
    expect(blockedDot.classList.contains('bg-destructive')).toBe(true)
    expect(blockedDot.getAttribute('aria-label')).toBe('Blocked')
  })

  it('busy-live (живая работа) мигает, busy (только сервер) — статично', async () => {
    const live = await renderStatusNode({ status: 'busy-live' })
    const liveDot = statusDot(live)!
    expect(liveDot.classList.contains('bg-status-info')).toBe(true)
    expect(liveDot.classList.contains('animate-notification-blink')).toBe(true)
    expect(liveDot.getAttribute('aria-label')).toBe('Streaming')

    const server = await renderStatusNode({ status: 'busy' })
    const serverDot = statusDot(server)!
    expect(serverDot.classList.contains('bg-status-info')).toBe(true)
    // Мигание — только по живому подтверждению: иначе залипший серверный
    // `activity: busy` мигает вечно (репорт владельца).
    expect(serverDot.classList.contains('animate-notification-blink')).toBe(false)
    expect(serverDot.getAttribute('aria-label')).toBe('Streaming')
  })

  it('attention («работа стоит») — статичная точка, мигает только approval', async () => {
    const container = await renderStatusNode({ status: 'attention' })
    const dot = statusDot(container)!
    expect(dot.classList.contains('bg-status-caution')).toBe(true)
    expect(dot.classList.contains('animate-notification-blink')).toBe(false)
    expect(dot.getAttribute('aria-label')).toBe('Attention needed')
  })

  /**
   * Регресс владельца: при наличии подписи (второй строки) строка рендерится с
   * `items-start`, и точка, живущая отдельным элементом с `ml-auto`, уезжала к
   * верху — по вертикали не совпадала с кнопкой «⋮».
   */
  it('точка статуса в одном правом кластере с триггером «⋮» (общий items-center)', async () => {
    const container = await renderStatusNode({
      status: 'busy-live',
      subtitle: '12 мин',
      contextItems: [{ label: 'Переименовать', onClick: () => {} }],
    })

    const dot = statusDot(container)!
    const cluster = dot.parentElement!
    // Кластер центрирует содержимое по вертикали — точка и кнопки на одной линии.
    expect(cluster.className).toContain('items-center')
    expect(cluster.className).toContain('ml-auto')
    // Высота полосы фиксированная (16px, как у кнопки «⋮») — иначе без наведения
    // скрытые кнопки выпадают из потока, кластер сжимается до 8px и точка
    // «прыгает» вверх (регресс: выравнивание только под курсором).
    expect(cluster.className).toContain('min-h-4')

    // В том же кластере — триггер контекстного меню (кнопка с иконкой more-2).
    const menuTrigger = cluster.querySelector('button')
    expect(menuTrigger).not.toBeNull()
    expect(menuTrigger!.querySelector('svg')).not.toBeNull()
    // Точка — правый крайний элемент кластера (порядок сохранён).
    expect(cluster.lastElementChild).toBe(dot)
  })

  it('без hover-кнопок кластер сохраняет ту же высоту полосы (точка не смещается)', async () => {
    // Действий и меню нет — в кластере только точка. Высота всё равно 16px,
    // потому что её задаёт кластер, а не содержимое.
    const withoutActions = await renderStatusNode({ status: 'busy-live', subtitle: '12 мин' })
    const dot = statusDot(withoutActions)!
    expect(dot.parentElement!.className).toContain('min-h-4')
    expect(dot.parentElement!.className).toContain('items-center')
  })

  it('кластера нет, если нет ни точки, ни действий, ни меню', async () => {
    const container = await renderStatusNode({ subtitle: '12 мин' })
    expect(container.querySelector('.ml-auto')).toBeNull()
  })

  it('approval — единственная мигающая точка «требуется действие»', async () => {
    const container = await renderStatusNode({ status: 'approval' })
    const dot = statusDot(container)!
    expect(dot.classList.contains('animate-notification-blink')).toBe(true)
  })
})

describe('TreeNode — тон названия из sessionBadgeState', () => {
  it('error: красное название без точки + подпись на тексте названия', async () => {
    const container = await renderStatusNode({
      labelTone: 'error',
      labelAriaKey: 'leftPanel.executionFailed',
    })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-status-error')).toBe(true)
    // Тон без точки не должен быть «только цветом»: смысл — в подписи.
    expect(label.getAttribute('title')).toBe('Session — execution failed')
    expect(statusDot(container)).toBeNull()
  })

  it('success: зелёное название без точки + подпись на тексте названия', async () => {
    const container = await renderStatusNode({
      labelTone: 'success',
      labelAriaKey: 'leftPanel.workCompleted',
    })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-status-success')).toBe(true)
    expect(label.getAttribute('title')).toBe('Session — work completed')
    expect(statusDot(container)).toBeNull()
  })

  it('caution с точкой: оранжевое название, подпись несёт точка (без дубля в title)', async () => {
    const container = await renderStatusNode({
      status: 'approval',
      labelTone: 'caution',
      labelAriaKey: 'leftPanel.approvalNeeded',
    })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-status-caution')).toBe(true)
    expect(label.getAttribute('title')).toBe('Session')

    const dot = statusDot(container)!
    expect(dot.classList.contains('bg-status-caution')).toBe(true)
    expect(dot.getAttribute('aria-label')).toBe('Approval needed')
  })

  it('stall → caution + своя точка «требуется внимание» (регресс)', async () => {
    const container = await renderStatusNode({
      status: 'stalled',
      labelTone: 'caution',
      labelAriaKey: 'leftPanel.attentionNeeded',
    })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-status-caution')).toBe(true)

    const dot = statusDot(container)!
    expect(dot.classList.contains('bg-status-warning')).toBe(true)
    expect(dot.getAttribute('aria-label')).toBe('Attention needed')
  })

  it('warning: жёлтое название без точки (активность прекратилась)', async () => {
    const container = await renderStatusNode({
      labelTone: 'warning',
      labelAriaKey: 'leftPanel.activityStopped',
    })

    const label = labelSpan(container)!
    // Токен `--status-attention` (жёлтый текст), не `--status-caution` (оранжевый).
    expect(label.classList.contains('text-status-attention')).toBe(true)
    expect(label.classList.contains('text-status-caution')).toBe(false)
    expect(label.getAttribute('title')).toBe('Session — activity stopped')
    expect(statusDot(container)).toBeNull()
    // Палитра Tailwind в статусах не используется.
    expect(container.innerHTML).not.toContain('yellow-')
  })

  it('neutral не перебивает VCS-цвет и мутность (прежнее поведение)', async () => {
    const container = await renderStatusNode({ labelTone: 'neutral', labelMuted: true })

    const label = labelSpan(container)!
    expect(label.classList.contains('text-muted-foreground')).toBe(true)
    expect(label.classList.contains('text-status-error')).toBe(false)
    expect(label.getAttribute('title')).toBe('Session')
  })
})
