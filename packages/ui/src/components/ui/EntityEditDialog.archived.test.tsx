/**
 * PROP-154: EntityEditDialog — страховка на архивной сущности.
 *
 * Если цель диалога — архивный проект/сессия (по стору), «Сохранить»
 * заблокирована и API не вызывается.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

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

const mocks = vi.hoisted(() => ({
  updateProject: vi.fn(),
  updateSession: vi.fn(),
  notify: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { EntityEditDialog } from './EntityEditDialog'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const ARCHIVED_AT = '2026-02-01T00:00:00.000Z'

const PROJECT = {
  id: 'p1',
  name: 'P',
  owner_id: 'u1',
  members: { u1: 'owner' },
  description: 'old description',
  current_task: '',
  invariants: '',
  icon: null as string | null,
  color: null as string | null,
  workspace: null,
  repos: null,
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

async function renderDialog(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <EntityEditDialog />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

function open(target: Parameters<ReturnType<typeof useEntityEditStore.getState>['openEntityEdit']>[0]) {
  return act(async () => {
    useEntityEditStore.getState().openEntityEdit(target)
  })
}

async function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  mocks.updateProject.mockImplementation(async (_id: string, data: Record<string, unknown>) => ({
    ...PROJECT,
    ...data,
  }))
  mocks.updateSession.mockImplementation(async (_id: string, data: Record<string, unknown>) => ({
    id: 's1',
    name: 'S',
    project_id: null,
    settings: { model: 'm' },
    ...data,
  }))
  useEntityEditStore.setState({ target: null })
  useProjectsStore.setState({ projects: [{ ...PROJECT }] as never })
  useSessionsStore.setState({
    sessions: [{ id: 's1', name: 'S', project_id: null, settings: { model: 'm' } }],
  } as never)
  useUIStore.setState({ activeCenterTabId: null, centerTabs: [] })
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
  vi.clearAllMocks()
})

describe('EntityEditDialog — архивная цель (PROP-154)', () => {
  it('архивный проект: Сохранить заблокировано, API не вызывается', async () => {
    useProjectsStore.setState({
      projects: [{ ...PROJECT, archived_at: ARCHIVED_AT }] as never,
    })
    await renderDialog()
    await open({ kind: 'project', id: 'p1', name: 'P', description: 'old description', icon: null, color: null })

    await setInputValue(document.body.querySelector('[data-testid="entity-edit-name"]')!, 'New name')
    const save = document.body.querySelector('[data-testid="entity-edit-save"]') as HTMLButtonElement
    expect(save.disabled).toBe(true)

    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.updateProject).not.toHaveBeenCalled()
    // Диалог не закрывается сам — человек видит, что сохранение недоступно.
    expect(useEntityEditStore.getState().target).not.toBeNull()
  })

  it('архивная сессия: Сохранить заблокировано, API не вызывается', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'S', project_id: null, archived_at: ARCHIVED_AT, settings: {} },
      ],
    } as never)
    await renderDialog()
    await open({ kind: 'session', id: 's1', name: 'S', icon: null, color: null })

    await setInputValue(document.body.querySelector('[data-testid="entity-edit-name"]')!, 'Renamed')
    const save = document.body.querySelector('[data-testid="entity-edit-save"]') as HTMLButtonElement
    expect(save.disabled).toBe(true)

    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.updateSession).not.toHaveBeenCalled()
  })

  it('активный проект — сохранение работает как раньше', async () => {
    await renderDialog()
    await open({ kind: 'project', id: 'p1', name: 'P', description: 'old description', icon: null, color: null })

    await setInputValue(document.body.querySelector('[data-testid="entity-edit-name"]')!, 'New name')
    const save = document.body.querySelector('[data-testid="entity-edit-save"]') as HTMLButtonElement
    expect(save.disabled).toBe(false)

    await act(async () => {
      save.click()
    })
    await act(async () => {})

    expect(mocks.updateProject).toHaveBeenCalledWith('p1', {
      name: 'New name',
      description: 'old description',
      icon: null,
      color: null,
    })
    expect(useEntityEditStore.getState().target).toBeNull()
  })
})
