import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18n, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import type { TreeNodeBase } from '@/components/tree'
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
  onLoadMoreSessions?: () => Promise<void> | void
  onLoadAllSessions?: () => Promise<void> | void
  loadingAllSessions?: boolean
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
  onLoadMoreSessions,
  onLoadAllSessions,
  loadingAllSessions,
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
      onLoadMoreSessions={onLoadMoreSessions}
      onLoadAllSessions={onLoadAllSessions}
      loadingAllSessions={loadingAllSessions}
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
  it('первая порция — MAX_VISIBLE_SESSIONS, дальше «Show N more» на остаток', async () => {
    const container = await mount({ sessions: makeSessions(7) })

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    expect(button(container, 'Show 2 more')).toBeTruthy()
  })

  it('12 сессий: «Show 7 more» добавляет 7 строк и появляется «Show fewer»', async () => {
    const container = await mount({ sessions: makeSessions(12) })

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    await click(button(container, 'Show 7 more'))

    expect(sessionIds(container)).toHaveLength(12)
    expect(button(container, 'Show 7 more')).toBeUndefined()
    expect(button(container, 'Show fewer')).toBeTruthy()
  })

  it('40 сессий: порция +20 строк, затем «Show all (40)», «Show fewer» возвращает к 5', async () => {
    const container = await mount({ sessions: makeSessions(40) })

    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
    expect(button(container, `Show ${SESSIONS_SHOW_MORE_CHUNK} more`)).toBeTruthy()

    await click(button(container, `Show ${SESSIONS_SHOW_MORE_CHUNK} more`))
    // 5 + 20 = 25 строк, остаток — вторая кнопка «всё сразу».
    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS + SESSIONS_SHOW_MORE_CHUNK)
    expect(button(container, 'Show all (40)')).toBeTruthy()

    await click(button(container, 'Show all (40)'))
    expect(sessionIds(container)).toHaveLength(40)

    await click(button(container, 'Show fewer'))
    expect(sessionIds(container)).toHaveLength(MAX_VISIBLE_SESSIONS)
  })

  it('«Show N more» сначала догружает страницу, если порция больше загруженного', async () => {
    // Загружено 6 основных сессий, а всего их 30 — порция упирается в загруженное.
    const onLoadMoreSessions = vi.fn(async () => {})
    const container = await mount({ sessions: makeSessions(6), mainCount: 30, onLoadMoreSessions })

    // Остаток считается по серверному счёту: 30 − 5 = 25, порция — 20.
    await click(button(container, `Show ${SESSIONS_SHOW_MORE_CHUNK} more`))

    // Показанных (5) + порция (20) > загруженного (6) — страница догружена.
    expect(onLoadMoreSessions).toHaveBeenCalledTimes(1)
    // Новых строк не появилось: страница ещё не пришла (мок ничего не добавляет).
    expect(sessionIds(container)).toHaveLength(6)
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
    expect(button(container, 'Show 16 more')).toBeTruthy()
    expect(button(container, 'Show 93 more')).toBeUndefined()
  })

  it('«Show all» догружает страницы и раскрывает группу целиком', async () => {
    const onLoadAllSessions = vi.fn(async () => {})
    const container = await mount({
      sessions: makeSessions(40),
      onLoadAllSessions,
      loadingAllSessions: false,
    })

    await click(button(container, 'Show all (40)'))
    expect(onLoadAllSessions).toHaveBeenCalledTimes(1)
    expect(sessionIds(container)).toHaveLength(40)
  })

  it('пока идёт загрузка «всего», вторая кнопка показывает «Loading…» и заблокирована', async () => {
    const container = await mount({ sessions: makeSessions(40), loadingAllSessions: true })

    const all = button(container, enDict['leftPanel.loadingMoreSessions'])
    expect(all).toBeTruthy()
    expect(all!.disabled).toBe(true)
  })
})

describe('GroupNode — offline-деградация remote-проекта', () => {
  it('offline + origin=remote → opacity-60 и тултип «unavailable»', async () => {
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
