import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
}))

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { PromptCompositionSection } from './PromptCompositionSection'
import { resetToolsPromptWarningState } from '@/hooks/useToolsPromptWarning'
import type { PromptInfoResponse } from '@/lib/api/synthApi'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

function promptInfo(entries: Array<{ key: string; estTokens: number }>): PromptInfoResponse {
  return {
    manifest: {
      totalChars: 1000,
      estTokens: 250,
      staticPrefixChars: 0,
      entries: entries.map((e) => ({
        key: e.key,
        label: e.key,
        tier: 'stable' as const,
        chars: e.estTokens * 4,
        estTokens: e.estTokens,
        status: 'loaded' as const,
      })),
    },
    history: {
      messages: { count: 0, chars: 0, estTokens: 0 },
      stateMessages: [],
      excluded: { disabled: 0, hidden: 0, info: 0 },
      attachments: { count: 0, chars: 0 },
      secretPlaceholders: 0,
    },
    promptState: null,
    lastPromptMeta: null,
  } as unknown as PromptInfoResponse
}

async function renderSection(
  info: PromptInfoResponse | null,
  windowTokens: number,
  sessionId = 's1',
): Promise<{ root: Root; container: HTMLElement }> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <PromptCompositionSection promptInfo={info} windowTokens={windowTokens} sessionId={sessionId} />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return { root, container }
}

beforeEach(() => {
  window.sessionStorage.clear()
  resetToolsPromptWarningState()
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

describe('PromptCompositionSection — предупреждение о доле описаний инструментов', () => {
  it('показывает предупреждение и тост, когда тулы занимают >20% окна (tools + mcp.tools + plugin.tools)', async () => {
    const info = promptInfo([
      { key: 'tools', estTokens: 30000 },
      { key: 'mcp.tools', estTokens: 20000 },
      { key: 'plugin.tools', estTokens: 10000 },
      { key: 'role', estTokens: 5000 },
    ])
    const { container } = await renderSection(info, 200000)

    const warning = container.querySelector('[data-testid="tools-prompt-warning"]')
    expect(warning).not.toBeNull()
    // 60000 / 200000 = 30%.
    expect(warning!.textContent).toContain('30%')
    expect(warning!.textContent).toContain('tools.mode=search')

    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0]![0]).toMatchObject({
      type: 'warning',
      category: 'queue',
      sessionId: 's1',
    })
    expect(mocks.notify.mock.calls[0]![0].text).toContain('30%')
  })

  it('не предупреждает, когда доля ровно 20% или меньше', async () => {
    const info = promptInfo([{ key: 'tools', estTokens: 40000 }])
    const { container } = await renderSection(info, 200000)

    expect(container.querySelector('[data-testid="tools-prompt-warning"]')).toBeNull()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('не предупреждает при неизвестном окне (windowTokens = 0)', async () => {
    const info = promptInfo([{ key: 'tools', estTokens: 100000 }])
    const { container } = await renderSection(info, 0)

    expect(container.querySelector('[data-testid="tools-prompt-warning"]')).toBeNull()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('дедупликация: один тост на эпизод, повтор после падения ниже порога', async () => {
    const over = promptInfo([{ key: 'tools', estTokens: 60000 }])
    const under = promptInfo([{ key: 'tools', estTokens: 10000 }])
    const { root } = await renderSection(over, 200000)
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    // Повторный рендер с тем же превышением — без нового тоста.
    await act(async () => {
      root.render(
        <I18nProvider>
          <PromptCompositionSection promptInfo={over} windowTokens={200000} sessionId="s1" />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    // Доля упала ниже порога — эпизод закрыт, ключ снят.
    await act(async () => {
      root.render(
        <I18nProvider>
          <PromptCompositionSection promptInfo={under} windowTokens={200000} sessionId="s1" />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(1)

    // Новый рост — новый тост.
    await act(async () => {
      root.render(
        <I18nProvider>
          <PromptCompositionSection promptInfo={over} windowTokens={200000} sessionId="s1" />
        </I18nProvider>,
      )
    })
    await act(async () => {})
    expect(mocks.notify).toHaveBeenCalledTimes(2)
  })
})
