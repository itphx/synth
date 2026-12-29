/**
 * PROP-154 (U2b): «Автоматизация памяти» — пайплайны архивного проекта не
 * инстанцируются/не публикуются/не запускаются.
 *
 * Кнопки «Подготовить пайплайн» (instantiate), «Запустить» и «Расписание»
 * disabled, обработчики не вызывают API; активный проект — работают.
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
  getPipelineTemplates: vi.fn(),
  getProjectPipelines: vi.fn(),
  listPipelineRuns: vi.fn(),
  instantiatePipelineTemplate: vi.fn(),
  publishProjectPipeline: vi.fn(),
  startPipelineRun: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { MemoryAutomationSection } from './MemoryAutomationSection'
import { useProjectsStore } from '@/stores/projectsStore'
import { useUIStore } from '@/stores/useUIStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PROJECT = {
  id: 'p1',
  name: 'Proj',
  owner_id: 'u1',
  members: {},
  description: '',
  current_task: '',
  invariants: '',
  icon: null,
  color: null,
  workspace: null,
  repos: null,
  status_messages: [],
  plan: null,
  created_at: '',
  updated_at: '',
}

const TEMPLATE_IDS = [
  'plugin:synth-memory:consolidation',
  'plugin:synth-memory:consolidate-facts',
  'plugin:synth-memory:reindex',
]

const templates = TEMPLATE_IDS.map((id) => ({ id, name: id, modes: ['act'] }))

function pipeline(templateId: string, id: string, publishedVersion?: number) {
  return {
    id,
    name: id,
    scope: 'project' as const,
    projectId: 'p1',
    draftVersion: 1,
    ...(publishedVersion ? { publishedVersion } : {}),
    hasDraft: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    installedBy: { pack: 'synth-memory', version: '0.1.0', templateId },
  }
}

async function renderSection(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <MemoryAutomationSection projectId="p1" sessionId="s1" isAdmin />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  await act(async () => {})
  return container
}

const query = (container: ParentNode, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function click(container: HTMLElement, testId: string): Promise<void> {
  const el = query(container, testId) as HTMLElement | null
  expect(el, `элемент ${testId}`).toBeTruthy()
  await act(async () => {
    el!.click()
  })
  await act(async () => {})
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getPipelineTemplates.mockResolvedValue(templates)
  // extract — опубликован (кнопки run есть, schedule нет); dedupe — не
  // опубликован (есть prepare = instantiate); reindex — опубликован.
  mocks.getProjectPipelines.mockResolvedValue([
    pipeline('plugin:synth-memory:consolidation', 'pl-extract', 1),
    pipeline('plugin:synth-memory:reindex', 'pl-reindex', 1),
  ])
  mocks.listPipelineRuns.mockResolvedValue([])
  mocks.instantiatePipelineTemplate.mockResolvedValue(
    pipeline('plugin:synth-memory:consolidate-facts', 'pl-new'),
  )
  mocks.publishProjectPipeline.mockResolvedValue({
    pipeline: pipeline('plugin:synth-memory:consolidate-facts', 'pl-new', 1),
    published: null,
  })
  mocks.startPipelineRun.mockResolvedValue({ id: 'run1' })

  useProjectsStore.setState({ projects: [PROJECT] as never, loading: false, error: null })
  useUIStore.setState({ scheduleDraft: null, rightPanelTab: 'memory' })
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
  document.body.innerHTML = ''
})

describe('MemoryAutomationSection — архивный проект (PROP-154)', () => {
  it('архивный проект: instantiate/run/schedule disabled, API не вызываются', async () => {
    useProjectsStore.setState({
      projects: [{ ...PROJECT, archived_at: '2026-01-01T00:00:00Z' }] as never,
      loading: false,
      error: null,
    })
    const container = await renderSection()

    const prepare = query(container, 'memory-automation-prepare-dedupe') as HTMLButtonElement | null
    expect(prepare).not.toBeNull()
    expect(prepare!.disabled).toBe(true)
    const run = query(container, 'memory-automation-run-extract') as HTMLButtonElement | null
    expect(run).not.toBeNull()
    expect(run!.disabled).toBe(true)
    const schedule = query(container, 'memory-automation-schedule-reindex') as HTMLButtonElement | null
    expect(schedule).not.toBeNull()
    expect(schedule!.disabled).toBe(true)

    await click(container, 'memory-automation-prepare-dedupe')
    await click(container, 'memory-automation-run-extract')
    await click(container, 'memory-automation-schedule-reindex')

    expect(mocks.instantiatePipelineTemplate).not.toHaveBeenCalled()
    expect(mocks.publishProjectPipeline).not.toHaveBeenCalled()
    expect(mocks.startPipelineRun).not.toHaveBeenCalled()
    expect(useUIStore.getState().scheduleDraft).toBeNull()
  })

  it('активный проект: prepare/run/schedule доступны', async () => {
    const container = await renderSection()

    const prepare = query(container, 'memory-automation-prepare-dedupe') as HTMLButtonElement
    expect(prepare.disabled).toBe(false)
    const run = query(container, 'memory-automation-run-extract') as HTMLButtonElement
    expect(run.disabled).toBe(false)
    const schedule = query(container, 'memory-automation-schedule-reindex') as HTMLButtonElement
    expect(schedule.disabled).toBe(false)

    await click(container, 'memory-automation-prepare-dedupe')
    expect(mocks.instantiatePipelineTemplate).toHaveBeenCalledWith(
      'plugin:synth-memory:consolidate-facts',
      { projectId: 'p1', ensure: true },
    )

    await click(container, 'memory-automation-run-extract')
    expect(mocks.startPipelineRun).toHaveBeenCalled()
  })
})
