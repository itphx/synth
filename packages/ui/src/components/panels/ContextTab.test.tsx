import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  getOptimization: vi.fn(),
  updateOptimization: vi.fn(),
  deleteStickyNote: vi.fn(),
  updateStickyNote: vi.fn(),
  updateSession: vi.fn(),
  getToolsPolicyInfo: vi.fn(),
  getMcpPolicyInfo: vi.fn(),
  getToolsModeInfo: vi.fn(),
  summarizeSession: vi.fn(),
  clearSession: vi.fn(),
  getSessionMessages: vi.fn(),
  applyHistoryPage: vi.fn(),
  notify: vi.fn(),
  confirm: vi.fn(),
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
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))
vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/stores/transportStore', () => ({
  applyHistoryPage: mocks.applyHistoryPage,
  isTransportConnected: () => false,
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { ContextTab } from './ContextTab'
import { useUIStore } from '@/stores/useUIStore'
import { useChatStore } from '@/stores/chatStore'
import { useSessionsStore } from '@/stores/sessionsStore'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const OPTIMIZATION = {
  context_optimization: 'none',
  sliding_window_mode: 'messages',
  sliding_window_message_limit: 10,
  sliding_window_token_threshold: 80,
  summarization_enabled: false,
  summarization_trigger_mode: 'messages',
  summarize_after_n: 10,
  summarize_token_threshold: 50,
  summarization_keep_tokens: 5000,
  compaction_keep_tokens: 15000,
  compaction_token_threshold: 85,
}

/** Установить значение контролируемого input так, как это делает React. */
function setNativeValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Выбрать опцию нативного селекта панели (`PanelSelect`). */
async function selectOption(select: HTMLSelectElement, label: string): Promise<void> {
  const option = [...select.options].find((o) => o.textContent?.trim().startsWith(label))
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(
      select,
      option!.value,
    )
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

const selectedLabel = (select: HTMLElement) =>
  (select as HTMLSelectElement).options[(select as HTMLSelectElement).selectedIndex]?.textContent ?? ''

async function renderContext(): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ContextTab />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

beforeEach(() => {
  mocks.getOptimization.mockResolvedValue(OPTIMIZATION)
  mocks.updateOptimization.mockResolvedValue({})
  mocks.confirm.mockResolvedValue(true)
  mocks.summarizeSession.mockResolvedValue({ status: 'enqueued', stream_id: 'st-1' })
  mocks.clearSession.mockResolvedValue({ id: 's1' })
  mocks.getSessionMessages.mockResolvedValue({ messages: [], session_id: 's1' })
  mocks.deleteStickyNote.mockResolvedValue({
    notes: [{ id: 'n2', content: 'осталась', disabled: false }],
  })
  mocks.updateSession.mockImplementation(async (_id: string, data: { settings: Record<string, unknown> }) => {
    const current = useSessionsStore.getState().sessions.find((s) => s.id === 's1')
    return {
      ...(current ?? { id: 's1', name: 'S', project_id: null }),
      settings: { ...((current?.settings ?? {}) as Record<string, unknown>), ...data.settings },
    }
  })
  mocks.getToolsPolicyInfo.mockResolvedValue({ policy: 'auto', isOverridden: false, defaults: 'auto' })
  mocks.getMcpPolicyInfo.mockResolvedValue({ policy: 'consistency', isOverridden: false, defaults: 'consistency' })
  mocks.getToolsModeInfo.mockResolvedValue({
    toolsMode: 'auto',
    modeThreshold: 100,
    maxLoaded: 30,
    isOverridden: false,
    defaults: { toolsMode: 'auto', modeThreshold: 100, maxLoaded: 30 },
  })

  useUIStore.setState({
    activeCenterTabId: 'tab-1',
    centerTabs: [{ id: 'tab-1', type: 'chat', title: 'Chat', data: { sessionId: 's1' } }],
  })
  useChatStore.setState({ stickyNotesBySession: {}, streamFinishTickBySession: {} })
  useSessionsStore.setState({
    sessions: [
      { id: 's1', name: 'S', project_id: null, settings: { model: 'm' } },
    ],
  } as never)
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


describe('ContextTab — удаление заметки', () => {
  it('без подтверждения deleteStickyNote не вызывается; после — вызывается', async () => {
    useChatStore.setState({
      stickyNotesBySession: {
        s1: [
          { id: 'n1', content: 'заметка 1', disabled: false, created_at: '', updated_at: '' },
          { id: 'n2', content: 'осталась', disabled: false, created_at: '', updated_at: '' },
        ],
      },
    })
    const container = await renderContext()
    const buttons = [...container.querySelectorAll('button')]
    const del = buttons.find(
      (b) => b.getAttribute('title') === enDict['common.delete'],
    ) as HTMLButtonElement
    expect(del).toBeTruthy()

    mocks.confirm.mockResolvedValueOnce(false)
    await act(async () => { del.click() })
    await act(async () => {})
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['chat.notes.deleteTitle'],
        message: enDict['chat.notes.deleteConfirm'],
        variant: 'danger',
      }),
    )
    expect(mocks.deleteStickyNote).not.toHaveBeenCalled()

    await act(async () => { del.click() })
    await act(async () => {})
    expect(mocks.deleteStickyNote).toHaveBeenCalledWith('s1', 'n1')
    expect(useChatStore.getState().stickyNotesBySession.s1?.map((n) => n.id)).toEqual(['n2'])
  })
})

describe('ContextTab — базовая отрисовка', () => {
  it('рендерит блоки оптимизации контекста и не содержит MCP-таблицы', async () => {
    const container = await renderContext()
    expect(container.querySelector('[data-testid="context-mcp-list"]')).toBeNull()
    // Отдельной кнопки Save нет — сохранение идёт по контролам (см. ниже).
    expect(container.querySelector('[data-testid="panel-tab-footer"]')).toBeNull()
    expect(container.textContent).toContain(enDict['rightPanel.context.stickyNotes'])
    expect(container.textContent).toContain(enDict['rightPanel.context.optimization.sliding_window'])
    expect(container.textContent).toContain(enDict['rightPanel.context.optimization.summarization'])
    expect(container.textContent).toContain(enDict['rightPanel.context.optimization.compaction'])
    expect(container.textContent).toContain(enDict['rightPanel.context.summarizationKeepTokens'])
    expect(container.textContent).toContain(enDict['rightPanel.context.compactionKeepTokens'])
    expect(container.textContent).toContain(enDict['rightPanel.context.compactionThreshold'])
  })

  it('тумблеры сохраняют сразу: во время сохранения — pending-индикация без «запрета»', async () => {
    let resolveUpdate: (value: unknown) => void = () => {}
    mocks.updateOptimization.mockImplementation(
      () => new Promise((resolve) => { resolveUpdate = resolve }),
    )
    const container = await renderContext()

    const switchAt = (i: number) =>
      container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[i]
    expect(container.querySelectorAll('button[role="switch"]')).toHaveLength(3)

    await act(async () => {
      switchAt(0).click()
    })

    const pending = switchAt(0)
    expect(pending.disabled).toBe(false)
    expect(pending.getAttribute('aria-busy')).toBe('true')
    expect(pending.classList.contains('cursor-progress')).toBe(true)
    expect(container.querySelectorAll('button[role="switch"]')[1].getAttribute('aria-busy')).toBe('true')

    await act(async () => {
      resolveUpdate({})
    })
    expect(switchAt(0).getAttribute('aria-busy')).toBeNull()
    expect(switchAt(0).classList.contains('cursor-progress')).toBe(false)
    // Тумблер сохраняет сразу: режим улетает на сервер без отдельной кнопки Save.
    expect(mocks.updateOptimization).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ context_optimization: 'sliding_window' }),
    )
  })

  it('изменение числа сохраняется сразу (без кнопки Save)', async () => {
    const container = await renderContext()
    const input = container.querySelector<HTMLInputElement>('input[type="number"]')
    expect(input).not.toBeNull()
    expect(input!.disabled).toBe(false)

    await act(async () => {
      setNativeValue(input!, '15')
    })

    expect(mocks.updateOptimization).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ sliding_window_message_limit: 15 }),
    )
  })

  it('при ошибке сохранения числа значение откатывается к прежнему', async () => {
    mocks.updateOptimization.mockRejectedValueOnce(new Error('boom'))
    const container = await renderContext()
    const input = container.querySelector<HTMLInputElement>('input[type="number"]')!
    expect(input.value).toBe('10')

    await act(async () => {
      setNativeValue(input, '15')
    })
    await act(async () => {})

    // Оптимистичное значение откатано к серверному.
    expect(container.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('10')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['panel.saveError'], type: 'error' }),
    )
  })

  it('при ошибке сохранения радио выбор откатывается к прежнему', async () => {
    mocks.updateOptimization.mockRejectedValueOnce(new Error('boom'))
    const container = await renderContext()
    // Радио-кнопки: [0] окно/сообщения, [1] окно/токены, [2] суммаризация/сообщения, [3] суммаризация/токены.
    const radios = () =>
      container.querySelectorAll<HTMLButtonElement>('button[data-compact].rounded-full')
    expect(radios()).toHaveLength(4)
    expect(radios()[0].className).toContain('bg-primary')
    expect(radios()[1].className).not.toContain('bg-primary')

    await act(async () => {
      radios()[1].click()
    })
    await act(async () => {})

    // Выбор «токены» откатан к «сообщениям».
    expect(radios()[0].className).toContain('bg-primary')
    expect(radios()[1].className).not.toContain('bg-primary')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['panel.saveError'], type: 'error' }),
    )
  })

  it('при ошибке сохранения тумблеры откатываются к серверному состоянию', async () => {
    mocks.updateOptimization.mockRejectedValueOnce(new Error('boom'))
    const container = await renderContext()
    const switchAt = (i: number) =>
      container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')[i]
    expect(switchAt(0).getAttribute('aria-checked')).toBe('false')
    expect(switchAt(1).getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      switchAt(0).click()
    })
    await act(async () => {})

    // Оптимистичное включение откатано; соседний тумблер не «залип» выключенным/включённым.
    expect(switchAt(0).getAttribute('aria-checked')).toBe('false')
    expect(switchAt(1).getAttribute('aria-checked')).toBe('false')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: enDict['panel.saveError'], type: 'error' }),
    )
  })
})

describe('ContextTab — режимы сжатия контекста', () => {
  const switches = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
  const numbers = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLInputElement>('input[type="number"]')]

  it('загружает режим compaction: включён третий тумблер, значения из ответа', async () => {
    mocks.getOptimization.mockResolvedValue({
      ...OPTIMIZATION,
      context_optimization: 'compaction',
      compaction_keep_tokens: 18000,
      compaction_token_threshold: 90,
    })
    const container = await renderContext()

    expect(switches(container).map((s) => s.getAttribute('aria-checked'))).toEqual([
      'false',
      'false',
      'true',
    ])
    // [0..1] окно, [2..3] триггеры суммаризации, [4] хвост суммаризации,
    // [5] порог компактизации, [6] хвост компактизации.
    expect(numbers(container).map((i) => i.value)).toEqual([
      '10',
      '80',
      '10',
      '50',
      '5000',
      '90',
      '18000',
    ])
  })

  it('включение компактизации выключает остальные режимы, summarization_enabled=true', async () => {
    mocks.getOptimization.mockResolvedValue({
      ...OPTIMIZATION,
      context_optimization: 'summarization',
    })
    const container = await renderContext()
    expect(switches(container).map((s) => s.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
    ])

    await act(async () => {
      switches(container)[2].click()
    })

    expect(switches(container).map((s) => s.getAttribute('aria-checked'))).toEqual([
      'false',
      'false',
      'true',
    ])
    expect(mocks.updateOptimization).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        context_optimization: 'compaction',
        summarization_enabled: true,
        summarization_keep_tokens: 5000,
        compaction_keep_tokens: 15000,
        compaction_token_threshold: 85,
      }),
    )
  })

  it('выключение суммаризации даёт режим none и summarization_enabled=false', async () => {
    mocks.getOptimization.mockResolvedValue({
      ...OPTIMIZATION,
      context_optimization: 'summarization',
    })
    const container = await renderContext()

    await act(async () => {
      switches(container)[1].click()
    })

    expect(mocks.updateOptimization).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        context_optimization: 'none',
        summarization_enabled: false,
      }),
    )
    expect(switches(container).map((s) => s.getAttribute('aria-checked'))).toEqual([
      'false',
      'false',
      'false',
    ])
  })

  it('включение скользящего окна держит legacy-флаг сжатия включённым', async () => {
    const container = await renderContext()

    await act(async () => {
      switches(container)[0].click()
    })

    expect(mocks.updateOptimization).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        context_optimization: 'sliding_window',
        summarization_enabled: true,
      }),
    )
  })

  it('legacy-сессия (none + summarization_enabled) показывается как суммаризация', async () => {
    mocks.getOptimization.mockResolvedValue({
      ...OPTIMIZATION,
      context_optimization: 'none',
      summarization_enabled: true,
    })
    const container = await renderContext()

    expect(switches(container).map((s) => s.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
    ])
  })

  it('правка числа в legacy-сессии не выключает сжатие', async () => {
    mocks.getOptimization.mockResolvedValue({
      ...OPTIMIZATION,
      context_optimization: 'none',
      summarization_enabled: true,
    })
    const container = await renderContext()

    await act(async () => {
      setNativeValue(numbers(container)[4], '7000')
    })

    expect(mocks.updateOptimization).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({
        context_optimization: 'summarization',
        summarization_enabled: true,
        summarization_keep_tokens: 7000,
      }),
    )
  })

  it('невыбранный пункт радио не выглядит отключённым: значение редактируется', async () => {
    // Фикстура: активен триггер «N сообщений», значит «Заполнение окна» не выбран.
    const container = await renderContext()
    const tokenInput = numbers(container)[1]
    expect(tokenInput).toBeTruthy()
    expect(tokenInput.disabled).toBe(false)
    // Строка не приглушена (раньше был `opacity-40` у невыбранного пункта).
    const row = tokenInput.closest('div.flex.items-center.justify-between')!
    expect(row.className).not.toContain('opacity-40')
    expect(row.className).not.toContain('opacity-50')

    await act(async () => {
      setNativeValue(tokenInput, '90')
    })
    expect(mocks.updateOptimization).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ sliding_window_token_threshold: 90 }),
    )
  })

  it('выключенный режим гасит весь набор контролов, включённый — нет', async () => {
    // Фикстура: `context_optimization: 'none'` — все три режима выключены.
    const off = await renderContext()
    const offBlocks = [...off.querySelectorAll('[data-disabled="true"]')]
    expect(offBlocks.length).toBe(3)
    for (const block of offBlocks) {
      expect(block.className).toContain('opacity-50')
      expect(block.className).toContain('pointer-events-none')
    }

    mocks.getOptimization.mockResolvedValue({
      ...OPTIMIZATION,
      context_optimization: 'sliding_window',
    })
    const on = await renderContext()
    const onBlocks = [...on.querySelectorAll('[data-disabled="true"]')]
    // Включён скользящий режим — его блок активен, выключены только два других.
    expect(onBlocks.length).toBe(2)
  })

  it('поля сжатия сохраняются сразу: хвост суммаризации, порог и хвост компактизации', async () => {
    const container = await renderContext()

    await act(async () => {
      setNativeValue(numbers(container)[4], '7000')
    })
    expect(mocks.updateOptimization).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ summarization_keep_tokens: 7000 }),
    )

    await act(async () => {
      setNativeValue(numbers(container)[5], '90')
    })
    expect(mocks.updateOptimization).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ compaction_token_threshold: 90 }),
    )

    await act(async () => {
      setNativeValue(numbers(container)[6], '20000')
    })
    expect(mocks.updateOptimization).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ compaction_keep_tokens: 20000 }),
    )
  })
})

describe('ContextTab — per-session политики инструментов и режим предъявления (ADR-071 §2.3)', () => {
  it('переопределяет обе политики (встроенные + MCP) и сохраняет их', async () => {
    const container = await renderContext()
    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement | null
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement | null
    expect(toolsTrigger).not.toBeNull()
    expect(mcpTrigger).not.toBeNull()
    // Наследование: «Глобальная (<короткое имя глобальной политики>)».
    expect(selectedLabel(toolsTrigger!)).toContain('Global')
    expect(selectedLabel(toolsTrigger!)).toContain('By provider')
    expect(selectedLabel(mcpTrigger!)).toContain('Global')
    expect(selectedLabel(mcpTrigger!)).toContain('Consistency')

    await selectOption(toolsTrigger!, 'Available only')
    await selectOption(mcpTrigger!, 'Consistency')

    expect(mocks.updateSession).toHaveBeenCalled()
    const calls = mocks.updateSession.mock.calls.map((c) => c[1].settings)
    expect(calls.some((s) => s.toolsPolicy === 'available')).toBe(true)
    expect(calls.some((s) => s.mcpPolicy === 'consistency')).toBe(true)
  })

  it('при ошибке запроса глобальных политик показывает фоллбек «Global»', async () => {
    mocks.getToolsPolicyInfo.mockRejectedValue(new Error('boom'))
    mocks.getMcpPolicyInfo.mockRejectedValue(new Error('boom'))
    mocks.getToolsModeInfo.mockRejectedValue(new Error('boom'))
    const container = await renderContext()

    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement
    const modeTrigger = container.querySelector(
      'select[aria-label="Global tool presentation mode"]',
    ) as HTMLSelectElement
    expect(selectedLabel(toolsTrigger)).toContain('Global')
    expect(selectedLabel(mcpTrigger)).toContain('Global')
    expect(selectedLabel(modeTrigger)).toContain('Global')
    // Без скобки со значением — только фоллбек-метка.
    expect(selectedLabel(toolsTrigger)).not.toContain('(')
    expect(selectedLabel(mcpTrigger)).not.toContain('(')
    expect(selectedLabel(modeTrigger)).not.toContain('(')
  })

  it('подтягивает per-session переопределения обеих политик и режима', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', toolsPolicy: 'consistency', mcpPolicy: 'available', toolsMode: 'search' },
        },
      ],
    } as never)
    const container = await renderContext()

    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement
    const modeTrigger = container.querySelector(
      'select[aria-label="Global tool presentation mode"]',
    ) as HTMLSelectElement
    expect(selectedLabel(toolsTrigger)).toContain('Consistency')
    expect(selectedLabel(mcpTrigger)).toContain('Available only')
    expect(selectedLabel(modeTrigger)).toContain('Search')
  })

  it('сброс на «Глобальная» шлёт пустую строку и не зацикливает сохранение', async () => {
    useSessionsStore.setState({
      sessions: [
        {
          id: 's1',
          name: 'S',
          project_id: null,
          settings: { model: 'm', toolsPolicy: 'consistency', mcpPolicy: 'available', toolsMode: 'search' },
        },
      ],
    } as never)
    // Сервер снимает ключ при пустой строке (PATCH /sessions/:id).
    mocks.updateSession.mockImplementation(async (_id: string, data: { settings: Record<string, unknown> }) => {
      const current = useSessionsStore.getState().sessions.find((s) => s.id === 's1')
      const settings = { ...((current?.settings ?? {}) as Record<string, unknown>), ...data.settings }
      if (settings.toolsPolicy === '') delete settings.toolsPolicy
      if (settings.mcpPolicy === '') delete settings.mcpPolicy
      if (settings.toolsMode === '') delete settings.toolsMode
      return { ...(current ?? { id: 's1', name: 'S', project_id: null }), settings }
    })
    const container = await renderContext()
    const toolsTrigger = container.querySelector(
      'select[aria-label="Global built-in tools policy"]',
    ) as HTMLSelectElement
    const mcpTrigger = container.querySelector(
      'select[aria-label="Global MCP policy"]',
    ) as HTMLSelectElement
    const modeTrigger = container.querySelector(
      'select[aria-label="Global tool presentation mode"]',
    ) as HTMLSelectElement

    await selectOption(toolsTrigger, 'Global')
    await act(async () => {})
    expect(mocks.updateSession).toHaveBeenCalledTimes(1)
    expect(mocks.updateSession.mock.calls[0]![1].settings.toolsPolicy).toBe('')

    await selectOption(mcpTrigger, 'Global')
    await act(async () => {})
    expect(mocks.updateSession).toHaveBeenCalledTimes(2)
    expect(mocks.updateSession.mock.calls[1]![1].settings.mcpPolicy).toBe('')

    await selectOption(modeTrigger, 'Global')
    await act(async () => {})
    expect(mocks.updateSession).toHaveBeenCalledTimes(3)
    expect(mocks.updateSession.mock.calls[2]![1].settings.toolsMode).toBe('')

    // После ответа сервера без ключей повторных PATCH нет.
    await act(async () => {})
    expect(mocks.updateSession).toHaveBeenCalledTimes(3)
  })

  it('режим предъявления: выбор search сохраняется в session.settings.toolsMode', async () => {
    const container = await renderContext()
    const modeTrigger = container.querySelector(
      'select[aria-label="Global tool presentation mode"]',
    ) as HTMLSelectElement
    expect(selectedLabel(modeTrigger)).toContain('Global')
    expect(selectedLabel(modeTrigger)).toContain('Auto')

    await selectOption(modeTrigger, 'Search')
    expect(mocks.updateSession).toHaveBeenCalledWith('s1', { settings: { toolsMode: 'search' } })
  })
})

describe('ContextTab — ручные действия сессии', () => {
  const button = (container: HTMLElement, testId: string) =>
    container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)

  it('«Суммаризировать сейчас» — summarizeSession(..., "summarization")', async () => {
    const container = await renderContext()
    const sum = button(container, 'context-summarize-now')
    expect(sum, 'кнопка суммаризации').toBeTruthy()

    await act(async () => {
      sum!.click()
    })
    await act(async () => {})

    expect(mocks.summarizeSession).toHaveBeenCalledWith('s1', 'summarization')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['rightPanel.context.summarizeEnqueued'],
        type: 'info',
        category: 'queue',
        sessionId: 's1',
      }),
    )
  })

  it('«Компактизировать сейчас» — summarizeSession(..., "compaction")', async () => {
    const container = await renderContext()
    const compact = button(container, 'context-compact-now')
    expect(compact, 'кнопка компактизации').toBeTruthy()

    await act(async () => {
      compact!.click()
    })
    await act(async () => {})

    expect(mocks.summarizeSession).toHaveBeenCalledWith('s1', 'compaction')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['rightPanel.context.compactEnqueued'],
        type: 'info',
        category: 'queue',
        sessionId: 's1',
      }),
    )
  })

  it('400 INVALID_REQUEST — info «нечего сжимать», а не error', async () => {
    mocks.summarizeSession.mockRejectedValueOnce(
      Object.assign(new Error('No messages to compress'), { status: 400 }),
    )
    const container = await renderContext()

    await act(async () => {
      button(container, 'context-summarize-now')!.click()
    })
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['rightPanel.context.nothingToSummarize'],
        type: 'info',
      }),
    )
    expect(mocks.notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
    )
  })

  it('прочая ошибка — error-уведомление summarizeError', async () => {
    mocks.summarizeSession.mockRejectedValueOnce(new Error('boom'))
    const container = await renderContext()

    await act(async () => {
      button(container, 'context-compact-now')!.click()
    })
    await act(async () => {})

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['rightPanel.context.compactError'],
        type: 'error',
      }),
    )
  })

  it('«Очистить сессию»: confirm → clearSession → перечитка истории → уведомление', async () => {
    const container = await renderContext()
    const clear = button(container, 'context-clear-session')
    expect(clear, 'кнопка очистки').toBeTruthy()

    await act(async () => {
      clear!.click()
    })
    await act(async () => {})

    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: enDict['leftPanel.confirmClearSession'],
        variant: 'warning',
      }),
    )
    expect(mocks.clearSession).toHaveBeenCalledWith('s1')
    expect(mocks.getSessionMessages).toHaveBeenCalledWith('s1', { limit: 200 })
    expect(mocks.applyHistoryPage).toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        text: enDict['chat.session.cleared'],
        type: 'success',
        sessionId: 's1',
      }),
    )
  })

  it('«Очистить сессию»: при отказе от confirm ничего не вызывается', async () => {
    mocks.confirm.mockResolvedValueOnce(false)
    const container = await renderContext()

    await act(async () => {
      button(container, 'context-clear-session')!.click()
    })
    await act(async () => {})

    expect(mocks.clearSession).not.toHaveBeenCalled()
    expect(mocks.getSessionMessages).not.toHaveBeenCalled()
  })

  it('read-only сессия (субагент): кнопок действий и блока «Очистка» нет', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'S', project_id: null, session_origin: 'subagent', settings: { model: 'm' } },
      ],
    } as never)
    const container = await renderContext()

    expect(button(container, 'context-summarize-now')).toBeNull()
    expect(button(container, 'context-compact-now')).toBeNull()
    expect(button(container, 'context-clear-session')).toBeNull()
    expect(container.textContent).not.toContain(enDict['rightPanel.context.clearGroup'])
    // Настройки сессии остаются доступными.
    expect(container.querySelectorAll('button[role="switch"]')).toHaveLength(3)
    expect(container.querySelector('select[aria-label="Global built-in tools policy"]')).not.toBeNull()
  })

  it('read-only сессия (архив): кнопок действий и блока «Очистка» нет', async () => {
    useSessionsStore.setState({
      sessions: [
        { id: 's1', name: 'S', project_id: null, archived_at: '2026-01-01T00:00:00Z', settings: { model: 'm' } },
      ],
    } as never)
    const container = await renderContext()

    expect(button(container, 'context-summarize-now')).toBeNull()
    expect(button(container, 'context-compact-now')).toBeNull()
    expect(button(container, 'context-clear-session')).toBeNull()
    expect(container.querySelectorAll('button[role="switch"]')).toHaveLength(3)
  })

  it('действия работают при выключенной авто-суммаризации/компактизации (тумблеры off)', async () => {
    // Фикстура по умолчанию: `context_optimization: 'none'` — все тумблеры off.
    const container = await renderContext()
    expect(
      [...container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
        .map((s) => s.getAttribute('aria-checked')),
    ).toEqual(['false', 'false', 'false'])

    const sum = button(container, 'context-summarize-now')!
    const compact = button(container, 'context-compact-now')!
    // Кнопка — вне disabled-обёртки (pointer-events-none/opacity-50).
    expect(sum.closest('[data-disabled="true"]')).toBeNull()
    expect(compact.closest('[data-disabled="true"]')).toBeNull()

    await act(async () => {
      sum.click()
    })
    await act(async () => {})
    await act(async () => {
      compact.click()
    })
    await act(async () => {})

    expect(mocks.summarizeSession).toHaveBeenNthCalledWith(1, 's1', 'summarization')
    expect(mocks.summarizeSession).toHaveBeenNthCalledWith(2, 's1', 'compaction')
  })
})
