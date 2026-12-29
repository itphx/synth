/**
 * AgentModeSelector: управляемый режим (`value`/`onChange`) — для панелей, где
 * селектор задаёт значение, а не настройку сессии (проектные умолчания).
 *
 * Контракт:
 * - значение берётся из `value`;
 * - выбор → только `onChange(id)`: `synthApi.updateSession` не зовётся,
 *   `activeAgentId` стора не меняется;
 * - `allowClear` — пункт «Не задано» вверху списка (`onChange(null)`),
 *   сброс на умолчание в управляемом режиме не показывается;
 * - `agentsScope: 'instance'` грузит весь реестр через `GET /agents/all`
 *   (`synthApi.getAllAgents()`), не сужая allowlist.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

vi.mock('@/lib/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: 'desktop', isTouch: false }),
}))

const api = vi.hoisted(() => ({
  getAgents: vi.fn(),
  getAllAgents: vi.fn(),
  updateSession: vi.fn(),
}))
vi.mock('@/lib/api/synthApi', () => ({ synthApi: api }))

// Примитив дропдауна заменяем сквозными элементами: тест проверяет логику
// селектора, а не поведение Radix.
vi.mock('@radix-ui/react-dropdown-menu', async () => {
  const ReactMod = await import('react')
  const Passthrough = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(ReactMod.Fragment, null, children)
  return {
    Root: Passthrough,
    Trigger: Passthrough,
    Portal: Passthrough,
    Content: ({ children }: { children?: React.ReactNode }) =>
      ReactMod.createElement('div', null, children),
    Separator: () => ReactMod.createElement('hr'),
    Item: ({ children, disabled, onClick }: { children?: React.ReactNode; disabled?: boolean; onClick?: () => void }) =>
      ReactMod.createElement('button', { type: 'button', disabled, onClick }, children),
  }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { AgentModeSelector } from './AgentModeSelector'
import { useAgentsStore } from '@/stores/agentsStore'
import type { AgentInfo } from '@/lib/api/synthApi'

const roots: Array<{ root: Root; container: HTMLElement }> = []

function makeAgent(id: string, display_name: string): AgentInfo {
  return {
    id,
    display_name,
    capabilities: [],
    enabled: true,
    icon: null,
    color: null,
    description: null,
    available: true,
    mode: 'simple',
    agent_mode: null,
    max_steps: null,
    provider: null,
    model: null,
    context_file: null,
    is_builtin: true,
    is_overridden: false,
  }
}

const AGENTS: AgentInfo[] = [
  makeAgent('developer', 'Разработчик'),
  makeAgent('alistent', 'Алистент'),
]

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(props: Parameters<typeof AgentModeSelector>[0]): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<AgentModeSelector {...props} />)
  })
  await flush()
  return container
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text))
}

async function clickButton(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  api.getAgents.mockResolvedValue({ agents: AGENTS, default_agent: 'developer' })
  api.getAllAgents.mockResolvedValue({ agents: AGENTS, default_agent: 'developer' })
  api.updateSession.mockResolvedValue({})
  useAgentsStore.setState({
    agents: AGENTS,
    activeAgentId: 'developer',
    defaultAgentId: 'developer',
    loading: false,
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
})

describe('AgentModeSelector: управляемый режим', () => {
  it('показывает агента из value; выбор → onChange без updateSession и без смены стора', async () => {
    useAgentsStore.setState({ activeAgentId: 'tester' })
    const onChange = vi.fn()
    const container = await mount({ value: 'alistent', onChange })

    expect(container.querySelector('.model-selector-trigger')!.textContent).toContain('Алистент')

    const item = findButton(container, 'Разработчик')
    expect(item).toBeDefined()
    await clickButton(item!)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('developer')
    expect(api.updateSession).not.toHaveBeenCalled()
    expect(useAgentsStore.getState().activeAgentId).toBe('tester')
    // Сброса на агента по умолчанию в управляемом режиме нет.
    expect(container.querySelector('[data-testid="agents-reset-default"]')).toBeNull()
  })

  it('allowClear: пункт «Не задано» вверху списка → onChange(null)', async () => {
    const onChange = vi.fn()
    const container = await mount({ value: 'alistent', onChange, allowClear: true })

    const clear = findButton(container, 'chat.modelControls.notSet')
    expect(clear).toBeDefined()
    await clickButton(clear!)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(null)
    expect(api.updateSession).not.toHaveBeenCalled()
  })

  it('agentsScope: instance грузит всех агентов через GET /agents/all', async () => {
    const onChange = vi.fn()
    await mount({ value: null, onChange, agentsScope: 'instance', allowClear: true })

    expect(api.getAllAgents).toHaveBeenCalled()
    expect(api.getAgents).not.toHaveBeenCalled()
  })

  it('пустое значение показывает placeholder', async () => {
    const container = await mount({ value: null, onChange: vi.fn(), placeholder: 'Не задано' })
    expect(container.querySelector('.model-selector-trigger')!.textContent).toContain('Не задано')
  })
})
