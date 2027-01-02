/**
 * ReferencesFilesSection — раздел «Файлы» вкладки «Ссылки».
 *
 * Закреплено:
 * - карточки со всеми типами операций (бейджи), данные из серверного снимка;
 * - клик по пути и действие «Открыть» → preview-вкладка `file-viewer` справа;
 * - пустое состояние;
 * - live-событие `fs.changed`: новый путь добавляется карточкой, известный —
 *   объединяет `ops`, а серверный `count` не растёт;
 * - перечитывание снимка при новом сообщении в сессии (окно debounce).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import type { SessionFileOp } from '@itphx/synth-shared/types'

const mocks = vi.hoisted(() => ({
  getSessionFiles: vi.fn(),
}))

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ReferencesFilesSection } from './ReferencesFilesSection'
import { useSessionFilesStore } from '@/stores/sessionFilesStore'
import { useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderSection(
  props: { sessionId?: string; projectId?: string | null; archived?: boolean } = {},
): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <ReferencesFilesSection
            sessionId={props.sessionId ?? 's1'}
            projectId={props.projectId === undefined ? 'p1' : props.projectId}
            archived={props.archived}
          />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

const OP_LABEL: Record<SessionFileOp, string> = {
  mentioned: enDict['reference.files.op.mentioned'],
  read: enDict['reference.files.op.read'],
  created: enDict['reference.files.op.created'],
  changed: enDict['reference.files.op.changed'],
  deleted: enDict['reference.files.op.deleted'],
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionFiles.mockResolvedValue({ files: [] })
  useSessionFilesStore.setState({ liveBySession: {} })
  useChatStore.setState({ messagesBySession: {} })
  useUIStore.setState({
    centerTabs: [],
    activeCenterTabId: null,
    centerPanes: [{ id: 'pane-1', tabIds: [], activeTabId: null }],
    activePaneId: 'pane-1',
  })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('ReferencesFilesSection — карточки и операции', () => {
  it('показывает карточки со всеми типами операций и их бейджами', async () => {
    mocks.getSessionFiles.mockResolvedValue({
      files: [
        {
          path: 'src/app.ts',
          ops: ['mentioned', 'read', 'created', 'changed', 'deleted'],
          count: 7,
          lastAt: '2026-01-02T10:00:00.000Z',
          actor: 'agent',
        },
        {
          path: 'docs/readme.md',
          ops: ['mentioned'],
          count: 1,
          lastAt: '2026-01-01T10:00:00.000Z',
          actor: 'user',
        },
      ],
    })
    const container = await renderSection()

    expect(mocks.getSessionFiles).toHaveBeenCalledWith('s1')
    expect(byTestId(container, 'reference-files-section')).not.toBeNull()
    expect(byTestId(container, 'reference-files-section-count')?.textContent).toBe('2')

    const card = byTestId(container, 'reference-file-src/app.ts')
    expect(card).not.toBeNull()
    for (const op of ['mentioned', 'read', 'created', 'changed', 'deleted'] as SessionFileOp[]) {
      const badge = byTestId(container, `reference-file-src/app.ts-op-${op}`)
      expect(badge, `бейдж ${op}`).not.toBeNull()
      expect(badge!.textContent).toBe(OP_LABEL[op])
    }
    expect(byTestId(container, 'reference-file-docs/readme.md')).not.toBeNull()
    // Детали: серверный счётчик событий и кто был последним.
    expect(byTestId(container, 'reference-file-src/app.ts-count')?.textContent).toBe(
      `${enDict['reference.files.events']}7`,
    )
    expect(byTestId(container, 'reference-file-src/app.ts-actor')?.textContent).toContain(
      enDict['reference.files.actor.agent'],
    )
  })

  it('пустое состояние, если файлов нет', async () => {
    const container = await renderSection()
    expect(byTestId(container, 'reference-files-empty')).not.toBeNull()
    expect(byTestId(container, 'reference-files-empty')?.textContent).toContain(
      enDict['reference.files.empty'],
    )
    expect(byTestId(container, 'reference-file-docs/readme.md')).toBeNull()
  })
})

describe('ReferencesFilesSection — открытие файла', () => {
  beforeEach(() => {
    mocks.getSessionFiles.mockResolvedValue({
      files: [
        {
          path: 'src/app.ts',
          ops: ['changed'],
          count: 1,
          lastAt: '2026-01-02T10:00:00.000Z',
          actor: 'agent',
        },
      ],
    })
  })

  it('действие «Открыть» открывает preview-вкладку file-viewer', async () => {
    const container = await renderSection()
    const open = byTestId(container, 'reference-file-src/app.ts-open')
    expect(open).not.toBeNull()

    await act(async () => {
      open!.click()
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'file-p1/src/app.ts')
    expect(tab).toBeTruthy()
    expect(tab!.type).toBe('file-viewer')
    expect(tab!.preview).toBe(true)
  })

  it('клик по пути в карточке тоже открывает файл', async () => {
    const container = await renderSection()
    const title = byTestId(container, 'reference-file-src/app.ts-title')
    expect(title).not.toBeNull()

    await act(async () => {
      title!.click()
    })

    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'file-p1/src/app.ts')
    expect(tab?.preview).toBe(true)
  })

  it('архивная сессия: просмотр файла открывается (read-only не блокирует)', async () => {
    const container = await renderSection({ archived: true })
    const open = byTestId(container, 'reference-file-src/app.ts-open') as HTMLButtonElement | null
    expect(open).not.toBeNull()
    expect(open!.disabled).toBe(false)

    await act(async () => {
      open!.click()
    })
    const tab = useUIStore.getState().centerTabs.find((t) => t.id === 'file-p1/src/app.ts')
    expect(tab?.preview).toBe(true)
  })

  it('без проекта открытие недоступно (действие выключено)', async () => {
    const container = await renderSection({ projectId: null })
    const open = byTestId(container, 'reference-file-src/app.ts-open') as HTMLButtonElement | null
    expect(open).not.toBeNull()
    expect(open!.disabled).toBe(true)

    await act(async () => {
      open!.click()
    })
    expect(useUIStore.getState().centerTabs).toEqual([])
  })
})

describe('ReferencesFilesSection — live-хвост fs.changed', () => {
  beforeEach(() => {
    mocks.getSessionFiles.mockResolvedValue({
      files: [
        {
          path: 'src/app.ts',
          ops: ['read'],
          count: 4,
          lastAt: '2026-01-01T10:00:00.000Z',
          actor: 'agent',
        },
      ],
    })
  })

  it('добавляет новый путь из live и обновляет известный (ops union, count не растёт)', async () => {
    const container = await renderSection()
    expect(byTestId(container, 'reference-file-fresh.ts')).toBeNull()

    await act(async () => {
      useSessionFilesStore.getState().applyFsChanged({
        session_id: 's1',
        scope: 'file',
        paths: ['src/app.ts'],
        op: 'write',
      })
    })

    // Известный путь: ops объединены, серверный count остался прежним (не вырос).
    expect(byTestId(container, 'reference-file-src/app.ts-op-read')).not.toBeNull()
    expect(byTestId(container, 'reference-file-src/app.ts-op-changed')).not.toBeNull()
    expect(byTestId(container, 'reference-file-src/app.ts-count')?.textContent).toBe(
      `${enDict['reference.files.events']}4`,
    )

    // Новый путь — отдельной карточкой из live.
    await act(async () => {
      useSessionFilesStore.getState().applyFsChanged({
        session_id: 's1',
        scope: 'file',
        paths: ['fresh.ts'],
        op: 'write',
      })
    })
    const fresh = byTestId(container, 'reference-file-fresh.ts')
    expect(fresh).not.toBeNull()
    expect(byTestId(container, 'reference-file-fresh.ts-op-changed')).not.toBeNull()
  })

  it('событие scope:all не меняет список', async () => {
    const container = await renderSection()
    await act(async () => {
      useSessionFilesStore.getState().applyFsChanged({
        session_id: 's1',
        scope: 'all',
        paths: ['noise.ts'],
        op: 'write',
      })
    })
    expect(byTestId(container, 'reference-file-noise.ts')).toBeNull()
  })
})

describe('ReferencesFilesSection — перечитывание снимка', () => {
  it('при новом сообщении в сессии перечитывает серверный список (debounce)', async () => {
    vi.useFakeTimers()
    mocks.getSessionFiles.mockResolvedValue({ files: [] })
    await renderSection()
    expect(mocks.getSessionFiles).toHaveBeenCalledTimes(1)

    await act(async () => {
      useChatStore.setState({
        messagesBySession: {
          s1: [
            {
              id: 'm1',
              index: 0,
              role: 'assistant',
              status: 'completed',
              content: '',
              timestamp: '2026-01-02T10:00:00.000Z',
            } as never,
          ],
        },
      })
    })

    // До истечения окна debounce запроса нет.
    expect(mocks.getSessionFiles).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(800)
    })
    await act(async () => {})

    expect(mocks.getSessionFiles).toHaveBeenCalledTimes(2)
    expect(mocks.getSessionFiles).toHaveBeenLastCalledWith('s1')
  })
})
