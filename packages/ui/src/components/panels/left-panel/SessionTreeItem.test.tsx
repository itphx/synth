import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { SessionTreeItem } from './SessionTreeItem'

/**
 * `left-panel/SessionTreeItem.tsx` (ADR-095) — рекурсивный рендер дерева сессий.
 * Ключевая логика: дочерние сессии рисуются для раскрытых узлов на **любой**
 * глубине (ограничение `depth < 2` снято: саб-агенты третьего+ уровня терялись),
 * защита от цикла — набор id предков.
 */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

type Session = { id: string; name?: string; completed_at?: string | null; archived_at?: string | null }

const renderSessionNode = vi.fn((s: Session, depth: number) => ({
  id: `session:${s.id}`,
  label: s.name ?? s.id,
  depth,
  hasChildren: true,
  isExpanded: true,
  onToggle: () => {},
}))

async function mount(opts: {
  session: Session
  depth: number
  childrenByParentId?: Record<string, Session[]>
  expandedSessions?: Set<string>
}): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SessionTreeItem
          session={opts.session}
          depth={opts.depth}
          childrenByParentId={opts.childrenByParentId ?? {}}
          renderSessionNode={renderSessionNode}
          expandedSessions={opts.expandedSessions ?? new Set()}
          onToggleExpand={() => {}}
        />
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

describe('SessionTreeItem — рекурсия и ограничение глубины', () => {
  it('раскрытый узел рендерит дочерние сессии', async () => {
    const container = await mount({
      session: { id: 's1', name: 'One' },
      depth: 0,
      childrenByParentId: { s1: [{ id: 'c1', name: 'Child' }] },
      expandedSessions: new Set(['s1']),
    })

    expect(sessionIds(container)).toEqual(['session:s1', 'session:c1'])
  })

  it('свёрнутый узел не рендерит дочерние сессии', async () => {
    const container = await mount({
      session: { id: 's1', name: 'One' },
      depth: 0,
      childrenByParentId: { s1: [{ id: 'c1' }] },
      expandedSessions: new Set(),
    })

    expect(sessionIds(container)).toEqual(['session:s1'])
  })

  it('глубина вложенности не ограничена: дети рисуются и на depth=2', async () => {
    const container = await mount({
      session: { id: 's1', name: 'One' },
      depth: 2,
      childrenByParentId: { s1: [{ id: 'c1' }] },
      expandedSessions: new Set(['s1']),
    })

    expect(sessionIds(container)).toEqual(['session:s1', 'session:c1'])
  })

  it('цикл в данных не разворачивается бесконечно (набор предков)', async () => {
    // a → b → a: второй заход в `a` не раскрывается, рендер завершается.
    const container = await mount({
      session: { id: 'a', name: 'A' },
      depth: 0,
      childrenByParentId: { a: [{ id: 'b' }], b: [{ id: 'a' }] },
      expandedSessions: new Set(['a', 'b']),
    })

    expect(sessionIds(container)).toEqual(['session:a', 'session:b'])
  })

  it('самоссылка (parent_id === id) не рисуется повторно', async () => {
    const container = await mount({
      session: { id: 'a', name: 'A' },
      depth: 0,
      childrenByParentId: { a: [{ id: 'a' }] },
      expandedSessions: new Set(['a']),
    })

    expect(sessionIds(container)).toEqual(['session:a'])
  })

  it('глубина передаётся возрастающей в renderSessionNode', async () => {
    const container = await mount({
      session: { id: 's1', name: 'One' },
      depth: 0,
      childrenByParentId: { s1: [{ id: 'c1' }], c1: [{ id: 'g1' }] },
      expandedSessions: new Set(['s1', 'c1']),
    })

    expect(sessionIds(container)).toEqual(['session:s1', 'session:c1', 'session:g1'])
    expect(renderSessionNode).toHaveBeenCalledWith(expect.objectContaining({ id: 'g1' }), 2, expect.any(Boolean), expect.any(Boolean), expect.any(Function))
  })
})

describe('SessionTreeItem — серверные метки PROP-154', () => {
  it('галочка «завершена» с нейтральной подписью (не «Вы отметили…»)', async () => {
    const container = await mount({
      session: { id: 's1', name: 'One', completed_at: '2026-02-01T00:00:00.000Z' },
      depth: 0,
    })

    const badge = container.querySelector('[data-testid="session-completed-badge"]')
    expect(badge).not.toBeNull()
    // Галочка видна всем, кто поставил отметку — дело плашки в чате.
    expect(badge!.getAttribute('title')).toBe('Session completed')
  })

  it('бейдж «архив» — только у архивной сессии', async () => {
    const archived = await mount({
      session: { id: 's1', name: 'One', archived_at: '2026-02-01T00:00:00.000Z' },
      depth: 0,
    })
    expect(archived.querySelector('[data-testid="session-archive-badge"]')).not.toBeNull()

    const active = await mount({ session: { id: 's2', name: 'Two' }, depth: 0 })
    expect(active.querySelector('[data-testid="session-archive-badge"]')).toBeNull()
  })
})
