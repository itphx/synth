import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { create } from 'zustand'

import { I18nProvider, useI18n, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import type { TreeNodeBase, ContextMenuEntry } from '@/components/tree'
import { GroupNode } from './GroupNode'
import { MAX_VISIBLE_SESSIONS, SESSIONS_SHOW_MORE_CHUNK } from './constants'

/**
 * `left-panel/GroupNode.tsx` (ADR-095) — узел-группа дерева проектов: фильтрует
 * саб-агентов из корня, ограничивает видимое число сессий и деградирует
 * offline-remote проект. Тесты изолированные: без сети и реальных сторов.
 *
 * Пагинация группы — своя (не `TreeChildren`): «Показать ещё N» добавляет
 * порцию `SESSIONS_SHOW_MORE_CHUNK`, «Показать все (TOTAL)» догружает страницы,
 * «Свернуть» возвращает к первой порции. Саб-агенты в счёт пагинации не входят.
 */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

type Session = { id: string; name?: string; session_origin?: string; parent_id?: string }

interface HostProps {
  id?: string
  label?: string
  sessions: Session[]
  childrenByParentId?: Record<string, Session[]>
  collapsed?: boolean
  expandedSessions?: Set<string>
  toggleSessionExpand?: (id: string) => void
  projectId?: string | null
  onCreateSession?: () => void
  onDropSession?: (sid: string) => void
  origin?: 'local' | 'remote'
  offline?: boolean
  isTouch?: boolean
  mainCount?: number
  scopeNextOffset?: number | null
  scopeLoading?: boolean
  onLoadScopePage?: () => Promise<void> | void
  droppable?: boolean
  badge?: React.ReactNode
  projectContextItems?: ContextMenuEntry[]
  renderSessionNode?: (session: Session, depth: number, hasChildren: boolean, isExpanded: boolean, onToggle: () => void) => TreeNodeBase
}

/** Мост к реальным i18n-строкам (GroupNode принимает `t` пропом). */
function Host({
  id = 'p1',
  label = 'Proj',
  sessions,
  childrenByParentId = {},
  collapsed = false,
  expandedSessions = new Set<string>(),
  toggleSessionExpand = () => {},
  projectId = 'p1',
  onCreateSession = () => {},
  onDropSession = () => {},
  origin,
  offline,
  isTouch,
  mainCount,
  scopeNextOffset,
  scopeLoading,
  onLoadScopePage,
  droppable,
  badge,
  projectContextItems,
  renderSessionNode,
}: HostProps) {
  const { t } = useI18n()
  return (
    <GroupNode
      id={id}
      label={label}
      icon="folder-3"
      isCollapsed={collapsed}
      onToggle={() => {}}
      sessions={sessions}
      childrenByParentId={childrenByParentId}
      renderSessionNode={
        renderSessionNode ?? ((s: Session, depth: number) => ({ id: `session:${s.id}`, label: s.name ?? s.id, depth, icon: 'chat-new' }))
      }
      expandedSessions={expandedSessions}
      toggleSessionExpand={toggleSessionExpand}
      projectId={projectId}
      onCreateSession={onCreateSession}
      onDropSession={onDropSession}
      origin={origin}
      offline={offline}
      isTouch={isTouch}
      mainCount={mainCount}
      scopeNextOffset={scopeNextOffset}
      scopeLoading={scopeLoading}
      onLoadScopePage={onLoadScopePage}
      droppable={droppable}
      badge={badge}
      projectContextItems={projectContextItems}
      t={t}
    />
  )
}

async function mount(props: HostProps): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <Host {...props} />
      </I18nProvider>,
    )
  })
  return container
}

function sessionIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-tree-node^="session:"]')].map(
    (el) => el.getAttribute('data-tree-node')!,
  )
}

/** Кнопка группы по подстроке подписи (en-словарь — канон тестов). */
function button(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
}

async function click(el: HTMLButtonElement | undefined): Promise<void> {
  expect(el).toBeTruthy()
  await act(async () => {
    el!.click()
  })
}

function makeSessions(count: number, prefix = 's'): Session[] {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, name: `${prefix}${i + 1}` }))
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
  vi.clearAllMocks()
})

describe('GroupNode — состав и количество сессий', () => {
  it('в корне группы фильтруются сессии-саб-агенты (session_origin=subagent)', async () => {
    const sessions: Session[] = [
      { id: 's1', name: 'One' },
      { id: 's2', name: 'Two', session_origin: 'subagent', parent_id: 's1' },
      { id: 's3', name: 'Three' },
    ]
    const container = await mount({ sessions, childrenByParentId: { s1: [sessions[1]!] } })

    expect(sessionIds(container)).toEqual(['session:s1', 'session:s3'])
    expect(sessionIds(container)).not.toContain('session:s2')
  })

  it('бейдж группы без серверного счёта — число основных (не саб-агентских) сессий', async () => {
    const sessions: Session[] = [
      { id: 's1', name: 'One' },
      { id: 's2', name: 'Two', session_origin: 'subagent', parent_id: 's1' },
    ]
    const container = await mount({ sessions })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    expect(group.textContent).toContain('Proj')
    // Саб-агент в бейдж не входит: он живёт под родителем, а не отдельной строкой.
    expect(group.textContent).toContain('1')
    expect(group.textContent).not.toContain('2')
  })

  it('бейдж группы = серверный mainCount (число основных сессий проекта)', async () => {
    const container = await mount({ sessions: makeSessions(3), mainCount: 21 })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    expect(group.textContent).toContain('21')
  })

  it('renderSessionNode получает hasChildren для сессии с саб-агентами', async () => {
    const render = vi.fn((s: Session, depth: number) => ({ id: `session:${s.id}`, label: s.name ?? s.id, depth }))
    const child: Session = { id: 's2', session_origin: 'subagent', parent_id: 's1' }
    await mount({ sessions: [{ id: 's1', name: 'One' }], childrenByParentId: { s1: [child] }, renderSessionNode: render })

    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1' }),
      1,
      true,
      false,
      expect.any(Function),
    )
  })
})

describe('GroupNode — пагинация видимых сессий', () => {
  it('первая порция — MAX_VISIBLE_SESSIONS; в футере подпись «Show» и «2 more» в одном ряду', async () => {
    const container = await mount({ sessions: makeSessions(7) })

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    const more = container.querySelector('[data-testid="group-show-more"]')
    expect(more?.textContent).toBe('2 more')
    // Подпись «Show» — просто текст (не кнопка) и живёт в том же ряду с кнопками,
    // без разнесения по краям.
    const row = more!.parentElement!
    expect(row.textContent?.startsWith(enDict['leftPanel.showLabel'] ?? '')).toBe(true)
    expect(row.textContent).toContain('2 more')
    // Вторая кнопка («all») появляется только когда остаток не влезает в порцию.
    expect(row.querySelectorAll('button')).toHaveLength(1)
  })

  it('12 сессий: «7 more» добавляет 7 строк и появляется «Show fewer»', async () => {
    const container = await mount({ sessions: makeSessions(12) })

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    await click(button(container, '7 more'))

    expect(sessionIds(container)).toHaveLength(12)
    expect(button(container, '7 more')).toBeUndefined()
    expect(button(container, 'Show fewer')).toBeTruthy()
  })

  it('40 сессий: порция +20 строк, затем «all 40», «Show fewer» возвращает к 5', async () => {
    const container = await mount({ sessions: makeSessions(40) })

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    expect(button(container, `${SESSIONS_SHOW_MORE_CHUNK} more`)).toBeTruthy()

    await click(button(container, `${SESSIONS_SHOW_MORE_CHUNK} more`))
    // 5 + 20 = 25 строк, остаток — вторая кнопка «всё сразу».
    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS + SESSIONS_SHOW_MORE_CHUNK)
    expect(container.querySelector('[data-testid="group-show-all"]')?.textContent).toBe('all 40')
    // Обе кнопки — в том же ряду, сразу за подписью «Show».
    const row = container.querySelector('[data-testid="group-show-more"]')!.parentElement!
    expect(row.querySelectorAll('button')).toHaveLength(2)
    expect(row.querySelector('[data-testid="group-show-all"]')).not.toBeNull()

    await click(button(container, 'all 40'))
    expect(sessionIds(container)).toHaveLength(40)

    await click(button(container, 'Show fewer'))
    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
  })

  it('саб-агенты в счёт пагинации не входят (98 сессий, 77 — саб-агенты)', async () => {
    const main = makeSessions(21)
    const children: Session[] = Array.from({ length: 77 }, (_, i) => ({
      id: `sub${i + 1}`,
      name: `sub${i + 1}`,
      session_origin: 'subagent',
      parent_id: main[i % main.length]!.id,
    }))
    const sessions = [...main, ...children]
    const container = await mount({ sessions })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    // Бейдж — основные сессии (21), а не все 98.
    expect(group.textContent).toContain('21')
    // Кнопка обещает остаток основных сессий (21 − 5 = 16), а не 93.
    expect(button(container, '16 more')).toBeTruthy()
    expect(button(container, '93 more')).toBeUndefined()
  })

  it('пока идёт загрузка страницы группы — «Loading…» и кнопки заблокированы', async () => {
    const container = await mount({
      sessions: makeSessions(9),
      mainCount: 16,
      scopeLoading: true,
      onLoadScopePage: () => {},
    })

    const more = button(container, enDict['leftPanel.loadingSessions'])
    expect(more).toBeTruthy()
    expect(more!.disabled).toBe(true)
    const all = container.querySelector('[data-testid="group-show-all"]') as HTMLButtonElement | null
    expect(all?.disabled).toBe(true)
  })
})

/**
 * Регресс владельца: «Показать ещё 11» добавляла 4 строки и трогала другие
 * проекты.
 *
 * Причина — остаток считался от серверного счёта, а строки брались из
 * глобальной догрузки `GET /sessions?offset=…` без `project_id` (приносила
 * сессии всех проектов). Теперь догрузка адресная: у каждой группы свой
 * `loadSessionScope`, а подпись кнопки равна числу реально добавляемых строк.
 *
 * Стенд повторяет поведение реального стора: догрузка обновляет данные
 * синхронно через zustand (как `sessionsStore`), поэтому компонент видит новые
 * строки между итерациями своего цикла.
 */
describe('GroupNode — адресная догрузка группы (честная подпись)', () => {
  interface HarnessState {
    rows: Record<string, Session[]>
    pages: Record<string, number>
    nextOffset: Record<string, number | null>
  }

  const useHarness = create<HarnessState>(() => ({ rows: {}, pages: {}, nextOffset: {} }))

  beforeEach(() => {
    useHarness.setState({ rows: {}, pages: {}, nextOffset: {} })
  })

  /** Положить группу в стенд: `pages` — сколько страниц ещё доступно серверу. */
  function seedGroup(key: string, rows: Session[], pages: number): void {
    useHarness.setState((s) => ({
      rows: { ...s.rows, [key]: rows },
      pages: { ...s.pages, [key]: pages },
      nextOffset: { ...s.nextOffset, [key]: pages > 0 ? 0 : null },
    }))
  }
  /** Группа, догружающая по `pageSize` строк за страницу (ключ — `groupKey`). */
  function GrowingGroup({
    groupKey,
    id = 'p1',
    label = 'Proj',
    mainCount,
    pageSize,
    onLoad,
  }: {
    groupKey: string
    id?: string
    label?: string
    mainCount?: number
    pageSize: number
    onLoad?: () => void
  }) {
    const { t } = useI18n()
    const sessions = useHarness((s) => s.rows[groupKey] ?? [])
    const nextOffset = useHarness((s) => s.nextOffset[groupKey] ?? null)
    const load = async () => {
      onLoad?.()
      const st = useHarness.getState()
      const left = st.pages[groupKey] ?? 0
      if (left <= 0) {
        useHarness.setState((s) => ({ nextOffset: { ...s.nextOffset, [groupKey]: null } }))
        return
      }
      const current = st.rows[groupKey] ?? []
      const added: Session[] = Array.from({ length: pageSize }, (_, i) => {
        const n = `${groupKey}${current.length + i + 1}`
        return { id: n, name: n }
      })
      const merged = [...current, ...added]
      const rest = left - 1
      useHarness.setState((s) => ({
        rows: { ...s.rows, [groupKey]: merged },
        pages: { ...s.pages, [groupKey]: rest },
        // Курсор двигается вперёд (как реальный `offset`), пока страницы есть.
        nextOffset: { ...s.nextOffset, [groupKey]: rest > 0 ? merged.length : null },
      }))
    }
    return (
      <GroupNode
        id={id}
        label={label}
        icon="folder-3"
        isCollapsed={false}
        onToggle={() => {}}
        sessions={sessions}
        childrenByParentId={{}}
        renderSessionNode={(sess: Session, depth: number) => ({
          id: `session:${sess.id}`,
          label: sess.name ?? sess.id,
          depth,
          icon: 'chat-new',
        })}
        expandedSessions={new Set<string>()}
        toggleSessionExpand={() => {}}
        projectId={id}
        onCreateSession={() => {}}
        onDropSession={() => {}}
        mainCount={mainCount}
        scopeNextOffset={nextOffset}
        onLoadScopePage={load}
        t={t}
      />
    )
  }

  async function mountHarness(node: React.ReactNode): Promise<HTMLElement> {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push({ root, container })
    await act(async () => {
      root.render(<I18nProvider>{node}</I18nProvider>)
    })
    return container
  }

  it('«Show 11 more» добавляет ровно 11 строк: 9 загружено → 16 показано, подпись исчезает', async () => {
    // Загружено 9 корневых строк, на сервере основных — 16, доступна одна страница.
    seedGroup('g', makeSessions(9, 'g'), 1)
    const onLoad = vi.fn()
    const container = await mountHarness(
      <GrowingGroup groupKey="g" mainCount={16} pageSize={7} onLoad={onLoad} />,
    )

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    // Подпись = остаток (16 − 5 = 11), а не размер порции.
    expect(button(container, '11 more')).toBeTruthy()

    await click(button(container, '11 more'))

    // Догружена одна страница (7 строк): 5 + 11 = 16 — ровно столько, сколько обещано.
    expect(onLoad).toHaveBeenCalledTimes(1)
    expect(sessionIds(container)).toHaveLength(16)
    expect(button(container, '11 more')).toBeUndefined()
    expect(button(container, 'Show fewer')).toBeTruthy()
  })

  it('догрузка не трогает другие группы: их строки и их догрузка не вызываются', async () => {
    seedGroup('a', makeSessions(9, 'a'), 1)
    seedGroup('b', makeSessions(9, 'b'), 1)
    const onLoadA = vi.fn()
    const onLoadB = vi.fn()
    const container = await mountHarness(
      <>
        <GrowingGroup groupKey="a" id="pa" label="A" mainCount={16} pageSize={7} onLoad={onLoadA} />
        <GrowingGroup groupKey="b" id="pb" label="B" mainCount={16} pageSize={7} onLoad={onLoadB} />
      </>,
    )

    const rowsOf = (prefix: string): number =>
      container.querySelectorAll(`[data-tree-node^="session:${prefix}"]`).length
    expect(rowsOf('a')).toBe(MAX_VISIBLE_SESSIONS)
    expect(rowsOf('b')).toBe(MAX_VISIBLE_SESSIONS)

    // Кликаем «Показать ещё» в группе A — вторая кнопка в документе.
    const moreButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="group-show-more"]')]
    expect(moreButtons).toHaveLength(2)
    await click(moreButtons[0]!)

    expect(onLoadA).toHaveBeenCalledTimes(1)
    expect(onLoadB).not.toHaveBeenCalled()
    // Группа A раскрылась до 16, группа B осталась на первой порции.
    expect(rowsOf('a')).toBe(16)
    expect(rowsOf('b')).toBe(MAX_VISIBLE_SESSIONS)
  })

  it('«Show all (TOTAL)» догружает несколько страниц и раскрывает всё', async () => {
    // 5 загружено, на сервере 23 основные сессии, по 6 строк на страницу → 3 запроса.
    seedGroup('g', makeSessions(5, 'g'), 3)
    const onLoad = vi.fn()
    const container = await mountHarness(
      <GrowingGroup groupKey="g" mainCount={23} pageSize={6} onLoad={onLoad} />,
    )

    expect(button(container, '18 more')).toBeTruthy()
    await click(button(container, 'all 23'))

    expect(onLoad).toHaveBeenCalledTimes(3)
    expect(sessionIds(container)).toHaveLength(23)
    expect(button(container, 'Show fewer')).toBeTruthy()
  })

  it('страницы кончились, а серверный счёт больше загруженного — подпись по загруженному', async () => {
    // Загружено 9, сервер обещал 16, но страниц больше нет (next_offset === null).
    seedGroup('g', makeSessions(9, 'g'), 0)
    const onLoad = vi.fn()
    const container = await mountHarness(
      <GrowingGroup groupKey="g" mainCount={16} pageSize={7} onLoad={onLoad} />,
    )

    // Остаток считается по загруженному: 9 − 5 = 4, а не 11.
    expect(button(container, '4 more')).toBeTruthy()
    expect(button(container, '11 more')).toBeUndefined()
    // «Показать все» не обещает больше, чем есть: остаток влезает в порцию.
    expect(container.querySelector('[data-testid="group-show-all"]')).toBeNull()

    await click(button(container, '4 more'))

    // Новых страниц нет — подпись совпала с доставкой (4 строки из загруженных).
    expect(onLoad).not.toHaveBeenCalled()
    expect(sessionIds(container)).toHaveLength(9)
  })
})

describe('GroupNode — прокидка бейджа и запрет переноса (секции)', () => {
  /** Сбросить drop на обёртке группы: React слушает события на корне рендера. */
  async function dropOnWrapper(container: HTMLElement): Promise<void> {
    const wrapper = container.firstElementChild as HTMLElement
    const event = new Event('drop', { bubbles: true }) as Event & {
      dataTransfer?: { getData: () => string }
    }
    event.dataTransfer = { getData: () => 's9' }
    await act(async () => {
      wrapper.dispatchEvent(event)
    })
  }

  it('badge из пропа попадает в строку группы (например, «архив»)', async () => {
    const container = await mount({
      sessions: [{ id: 's1' }],
      badge: <span data-testid="project-archive-badge">archive</span>,
    })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    expect(group.querySelector('[data-testid="project-archive-badge"]')).not.toBeNull()
  })

  it('droppable=false — группа не принимает перенос сессии', async () => {
    const onDropSession = vi.fn()
    const container = await mount({ sessions: [{ id: 's1' }], onDropSession, droppable: false })

    await dropOnWrapper(container)

    expect(onDropSession).not.toHaveBeenCalled()
  })

  it('droppable по умолчанию — перенос сессии принимается', async () => {
    const onDropSession = vi.fn()
    const container = await mount({ sessions: [{ id: 's1' }], onDropSession })

    await dropOnWrapper(container)

    expect(onDropSession).toHaveBeenCalledWith('s9')
  })

  describe('подсветка группы при переносе (DnD-отклик)', () => {
    async function dragOverWrapper(container: HTMLElement): Promise<void> {
      const wrapper = container.firstElementChild as HTMLElement
      const event = new Event('dragover', { bubbles: true }) as Event & {
        dataTransfer?: { dropEffect: string; setData: () => void }
      }
      event.dataTransfer = { dropEffect: '', setData: () => {} }
      await act(async () => {
        wrapper.dispatchEvent(event)
      })
    }

    async function dragLeaveWrapper(container: HTMLElement, relatedInside: boolean): Promise<void> {
      const wrapper = container.firstElementChild as HTMLElement
      const child = wrapper.firstElementChild as HTMLElement
      const event = new Event('dragleave', { bubbles: true }) as Event & {
        dataTransfer?: { getData: () => string }
        relatedTarget?: Node | null
      }
      event.dataTransfer = { getData: () => '' }
      event.relatedTarget = relatedInside ? child : null
      await act(async () => {
        wrapper.dispatchEvent(event)
      })
    }

    it('drag-over добавляет подсветку на обёртку группы', async () => {
      const container = await mount({ sessions: [{ id: 's1' }] })

      await dragOverWrapper(container)

      const wrapper = container.firstElementChild as HTMLElement
      expect(wrapper.className).toContain('bg-primary/8')
    })

    it('переход на дочерний узел не снимает подсветку', async () => {
      const container = await mount({ sessions: [{ id: 's1' }] })

      await dragOverWrapper(container)
      await dragLeaveWrapper(container, true)

      const wrapper = container.firstElementChild as HTMLElement
      expect(wrapper.className).toContain('bg-primary/8')
    })

    it('уход с группы снимает подсветку, drop тоже', async () => {
      const onDropSession = vi.fn()
      const container = await mount({ sessions: [{ id: 's1' }], onDropSession })

      await dragOverWrapper(container)
      await dragLeaveWrapper(container, false)

      const wrapper = container.firstElementChild as HTMLElement
      expect(wrapper.className).not.toContain('bg-primary/8')

      await dragOverWrapper(container)
      await dropOnWrapper(container)
      expect(wrapper.className).not.toContain('bg-primary/8')
      expect(onDropSession).toHaveBeenCalledWith('s9')
    })

    it('droppable=false — подсветки нет', async () => {
      const container = await mount({ sessions: [{ id: 's1' }], droppable: false })

      await dragOverWrapper(container)

      const wrapper = container.firstElementChild as HTMLElement
      expect(wrapper.className).not.toContain('bg-primary/8')
    })
  })
})

describe('GroupNode — контекстное меню группы (ПКМ)', () => {
  /** Группа-строка в DOM (`[data-tree-node]` у `TreeNode` группы). */
  function groupRow(container: HTMLElement): HTMLElement {
    const row = container.querySelector<HTMLElement>('[data-tree-node]')
    expect(row).not.toBeNull()
    return row!
  }

  async function contextMenuOn(el: HTMLElement): Promise<MouseEvent> {
    const event = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 15,
      clientY: 25,
    })
    await act(async () => {
      el.dispatchEvent(event)
    })
    return event
  }

  it('без projectContextItems (группа «Без проекта»): пустого меню нет', async () => {
    const container = await mount({ id: '__none__', label: 'No project', sessions: [], projectId: null })
    const row = groupRow(container)

    await contextMenuOn(row)

    expect(document.querySelector('[data-cursor-menu]')).toBeNull()
    expect(document.querySelector('[data-testid="tree-node-menu"]')).toBeNull()
  })

  it('с projectContextItems: ПКМ открывает меню группы (регрессия)', async () => {
    const container = await mount({
      sessions: [],
      projectContextItems: [{ label: 'Rename', onClick: () => {} }],
    })
    const row = groupRow(container)

    const event = await contextMenuOn(row)

    expect(event.defaultPrevented).toBe(true)
    const menu = document.querySelector<HTMLElement>('[data-testid="tree-node-menu"]')
    expect(menu).not.toBeNull()
    expect(menu!.textContent).toContain('Rename')
  })
})

describe('GroupNode — offline-деградация remote-проекта', () => {  it('offline + origin=remote → opacity-60 и тултип «unavailable»', async () => {
    const container = await mount({ sessions: [{ id: 's1' }], origin: 'remote', offline: true })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    expect(group.className).toContain('opacity-60')
    expect(group.getAttribute('title')).toBe(enDict['hybrid.unavailableNode'])
  })

  it('online remote-проект не приглушается', async () => {
    const container = await mount({ sessions: [{ id: 's1' }], origin: 'remote', offline: false })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    expect(group.className).not.toContain('opacity-60')
    expect(group.getAttribute('title')).toBeNull()
  })

  it('local-проект не приглушается даже при offline', async () => {
    const container = await mount({ sessions: [{ id: 's1' }], origin: 'local', offline: true })

    const group = container.querySelector('[data-tree-node="group:p1"]')!
    expect(group.className).not.toContain('opacity-60')
  })
})
