/**
 * ModelSelector: **модель задана агентом** (`agent_model` в DTO сессии).
 *
 * Пара `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею
 * настройки сессии, роутер и балансир. Поэтому композер показывает именно её,
 * селектор **отключён** (дропдаун не открывается), а причина — в подсказке:
 * «Модель задана в параметрах агента» + имя агента + предупреждение, если пара
 * не разрешается (ход завершится ошибкой).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { ModelSelector } from './ModelSelector'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useAgentsStore } from '@/stores/agentsStore'
import type { ModelInfo, ProviderInfo } from '@/lib/api/synthApi'
import type { ModelsPage } from '@/lib/api/models'
import type { SessionData } from '@/lib/api/sessions'

vi.mock('@/lib/i18n', () => ({
  // Ключ + параметры: тест видит, что в подсказку попало имя агента.
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${Object.values(params).join(' ')}` : key,
  }),
}))

vi.mock('@/lib/api/synthApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/synthApi')>()
  return {
    ...actual,
    synthApi: {
      ...actual.synthApi,
      getProviders: vi.fn(async () => ({ providers: [], default_provider: '' })),
      getModelGroups: vi.fn(async () => ({
        groups: [],
        page: { models: [], total: 0, offset: 0, limit: 100, next_offset: null } satisfies ModelsPage,
      })),
      updateSession: vi.fn(async () => ({})),
      listModelGroups: vi.fn(async () => ({ groups: [], total: 0, offset: 0, limit: 200, next_offset: null })),
    },
  }
})

if (typeof Element.prototype.scrollTo !== 'function') {
  Element.prototype.scrollTo = () => {}
}

/**
 * Зона устройства: в jsdom `matchMedia` нет и `useDevice` вернул бы desktop.
 * Мобильная раскладка переключается здесь же — от неё зависит форма триггера.
 */
const device = vi.hoisted(() => ({ type: 'desktop' as 'desktop' | 'phone' | 'tablet' }))
vi.mock('@/hooks/useDevice', () => ({
  useDevice: () => ({ deviceType: device.type, isTouch: device.type !== 'desktop' }),
}))
if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PROVIDERS: ProviderInfo[] = [
  // Брендовая иконка: по ней в мобильном триггере видно, что это иконка
  // провайдера пары (`<img>`), а не щит фиксации (svg-иконка)].
  { name: 'deepseek', type: 'openai', icon: 'brand:deepseek', url: '', model: '', enabled: true },
]

const AGENT_MODEL: ModelInfo = {
  id: 'deepseek/deepseek-v4-pro',
  name: 'deepseek-v4-pro',
  displayName: 'DeepSeek Pro',
  provider: 'deepseek',
  enabled: true,
  isDefault: false,
  context_window: 200000,
}

const SESSION_MODEL: ModelInfo = {
  id: 'deepseek/deepseek-v4.1-flash',
  name: 'deepseek-v4.1-flash',
  provider: 'deepseek',
  enabled: true,
  isDefault: false,
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(rounds = 6): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function mount(): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ModelSelector sessionId="s1" />)
  })
  await flush()
  return container
}

function trigger(container: HTMLElement): HTMLElement {
  return container.querySelector('.model-selector-trigger') as HTMLElement
}

function tooltipLines(container: HTMLElement): Array<{ text: string; muted?: boolean }> {
  const raw = trigger(container).getAttribute('data-title-tip-lines')
  return raw ? (JSON.parse(raw) as Array<{ text: string; muted?: boolean }>) : []
}

/** Сессия с парой сессии и (опционально) парой агента. */
function setSession(agentModel: SessionData['agent_model']): void {
  useSessionsStore.setState({
    sessions: [{
      id: 's1',
      name: 'S',
      project_id: null,
      settings: { agentRole: 'fixer', provider: 'deepseek', model: 'deepseek-v4.1-flash' },
      agent_model: agentModel,
    }],
  } as never)
}

beforeEach(() => {
  device.type = 'desktop'
  useProvidersStore.setState({
    providers: PROVIDERS,
    models: [AGENT_MODEL, SESSION_MODEL],
    catalogModels: [AGENT_MODEL, SESSION_MODEL],
    catalogLoaded: true,
    catalogLoading: false,
    modelsError: null,
    modelGroups: [],
    favorites: [],
    recents: [],
    selectedProviderName: 'deepseek',
    selectedModelName: 'deepseek-v4.1-flash',
  })
  useAgentsStore.setState({
    agents: [{
      id: 'fixer',
      display_name: 'Фиксер',
      capabilities: [],
      enabled: true,
      icon: null,
      color: null,
      description: null,
      available: true,
      mode: 'simple',
      agent_mode: ['primary'],
      max_steps: null,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      context_file: null,
      is_builtin: true,
      is_overridden: false,
    }],
    activeAgentId: 'fixer',
    defaultAgentId: 'fixer',
  } as never)
  setSession({ provider: 'deepseek', model: 'deepseek-v4-pro', failure: null })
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

describe('ModelSelector: модель задана агентом', () => {
  it('подпись — модель агента (видимое имя), а не пара сессии', async () => {
    const container = await mount()
    expect(trigger(container).textContent).toContain('DeepSeek Pro')
    expect(trigger(container).textContent).not.toContain('deepseek-v4.1-flash')
  })

  it('селектор отключён: клик не открывает список', async () => {
    const container = await mount()
    const button = trigger(container)
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      button.click()
    })
    await flush()
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
    expect(document.body.querySelector('input')).toBeNull()
  })

  it('в подсказке — причина, имя агента и сведения о модели (как у обычной модели)', async () => {
    const container = await mount()
    const lines = tooltipLines(container).map((line) => line.text)
    expect(lines[0]).toBe('chat.modelControls.agentModelFixed')
    expect(lines).toContain('chat.modelControls.agentModelAgent Фиксер')
    // Провайдер, видимое имя и окно контекста — тот же состав, что у
    // незаблокированной модели; техническое имя — если отличается от видимого.
    expect(lines).toContain('deepseek')
    expect(lines).toContain('DeepSeek Pro')
    expect(lines).toContain(`rightPanel.stats.contextWindow: ${(200000).toLocaleString()}`)
    expect(lines).toContain('chat.modelControls.technicalName: deepseek-v4-pro')
  })

  it('пара не разрешается → предупреждение в подсказке', async () => {
    setSession({ provider: null, model: 'no-such-model', failure: 'agent_model_unknown' })
    const container = await mount()
    const lines = tooltipLines(container).map((line) => line.text)
    expect(lines).toContain('chat.modelControls.agentModelUnknown')
    // Подпись — объявленная модель (в каталоге её нет).
    expect(trigger(container).textContent).toContain('no-such-model')
  })

  it('неоднозначная модель → свой текст предупреждения', async () => {
    setSession({ provider: null, model: 'shared-model', failure: 'agent_model_ambiguous' })
    const container = await mount()
    expect(tooltipLines(container).map((line) => line.text))
      .toContain('chat.modelControls.agentModelAmbiguous')
  })

  it('агент пару не задаёт (agent_model: null) → обычный селектор', async () => {
    setSession(null)
    const container = await mount()
    const button = trigger(container)
    expect(button.hasAttribute('disabled')).toBe(false)
    expect(button.textContent).toContain('deepseek-v4.1-flash')
  })

  it('балансир не подменяет подпись: пара агента сильнее группы', async () => {
    useSessionsStore.setState({
      sessions: [{
        id: 's1',
        name: 'S',
        project_id: null,
        settings: {
          agentRole: 'fixer',
          provider: 'deepseek',
          model: 'deepseek-v4.1-flash',
          modelGroup: 'fast',
        },
        agent_model: { provider: 'deepseek', model: 'deepseek-v4-pro', failure: null },
      }],
    } as never)
    const container = await mount()
    expect(trigger(container).textContent).toContain('DeepSeek Pro')
    expect(trigger(container).textContent).not.toContain('fast')
  })
})

describe('ModelSelector: модель задана агентом — мобильная раскладка', () => {
  /** Иконка провайдера — `img` бренда. */
  const providerIconSrc = (button: HTMLElement): string | null =>
    button.querySelector('img')?.getAttribute('src') ?? null

  it('на телефоне — только иконка провайдера, подписи нет (как у незафиксированной модели)', async () => {
    device.type = 'phone'
    const container = await mount()
    const button = trigger(container)

    // Подпись скрыта — в триггере только иконка провайдера пары.
    expect(button.textContent?.trim()).toBe('')
    expect(providerIconSrc(button)).toBe('/assets/providers/deepseek.svg')
    // Кнопка по-прежнему отключена, причина — в подсказке.
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.getAttribute('aria-label')).toBe('DeepSeek Pro')
    expect(tooltipLines(container).map((line) => line.text)).toContain('chat.modelControls.agentModelFixed')
  })

  it('на телефоне незафиксированная модель выглядит так же: только иконка провайдера', async () => {
    device.type = 'phone'
    setSession(null)
    const container = await mount()
    const button = trigger(container)

    expect(button.textContent?.trim()).toBe('')
    expect(providerIconSrc(button)).toBe('/assets/providers/deepseek.svg')
    expect(button.hasAttribute('disabled')).toBe(false)
  })

  it('на десктопе — иконка провайдера (как у обычной модели) и подпись модели', async () => {
    const container = await mount()
    const button = trigger(container)

    expect(button.textContent).toContain('DeepSeek Pro')
    expect(providerIconSrc(button)).toBe('/assets/providers/deepseek.svg')
    expect(button.hasAttribute('disabled')).toBe(true)
  })
})
