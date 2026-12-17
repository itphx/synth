import { afterEach, describe, expect, it, vi } from 'vitest'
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

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useInstructionsStore, type UsedInstructionFile } from '@/stores/instructionsStore'
import { fetchUsedInstructions } from '@/lib/api/instructions'
import { InstructionsSection } from './InstructionsSection'

// Секция на монтировании тянет последний снимок из реестра движка
// (`GET /context/instructions/used`) — в тестах сеть не нужна. Остальной
// модуль (`instructionsApi`) остаётся настоящим: его спредит `synthApi`.
vi.mock('@/lib/api/instructions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/instructions')>()
  return { ...actual, fetchUsedInstructions: vi.fn().mockResolvedValue(null) }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
}

async function renderSection(sessionId?: string): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <InstructionsSection sessionId={sessionId} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

/** Раскрыть свёрнутый блок (как «Встроенные инструменты»). */
async function expand(container: HTMLElement): Promise<void> {
  const toggle = container.querySelector('button[aria-expanded]')
  expect(toggle).toBeTruthy()
  await act(async () => {
    ;(toggle as HTMLButtonElement).click()
  })
  await flush()
}

function seed(sessionId: string, files: UsedInstructionFile[], total: number): void {
  useInstructionsStore.setState({
    usedBySession: { [sessionId]: files },
    totalBySession: { [sessionId]: total },
  })
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  useInstructionsStore.setState({
    infoBySession: {},
    loadingBySession: {},
    errorBySession: {},
    usedBySession: {},
    totalBySession: {},
  })
  document.body.innerHTML = ''
})

describe('InstructionsSection — таблица фактически использованных инструкций', () => {
  it('пустое состояние без данных сессии', async () => {
    const container = await renderSection('s1')
    expect(container.textContent).toContain(enDict['rightPanel.stats.instructions'])
    expect(container.textContent).toContain(enDict['rightPanel.stats.noData'])
    expect(byTestId(container, 'stats-instructions')).toBeNull()
  })

  it('рисует строки из стора: путь, источник, символы, статус', async () => {
    seed(
      's1',
      [
        {
          path: './AGENTS.md',
          chars: 12_345,
          truncated: false,
          blocked: false,
          source: 'initial',
        },
        {
          path: './packages/ui/AGENTS.md',
          chars: 900,
          truncated: true,
          blocked: false,
          source: 'lazy',
          tool: 'read_file',
        },
      ],
      13_245,
    )
    const container = await renderSection('s1')
    await expand(container)

    const table = byTestId(container, 'stats-instructions')
    expect(table).not.toBeNull()
    // Колонки — из словаря, а не сырые ключи.
    expect(table!.textContent).toContain(enDict['rightPanel.stats.instructionsColFile'])
    expect(table!.textContent).toContain(enDict['rightPanel.stats.instructionsColSource'])
    expect(table!.textContent).toContain(enDict['rightPanel.stats.instructionsColChars'])
    expect(table!.textContent).toContain(enDict['rightPanel.stats.instructionsColStatus'])

    const first = byTestId(container, 'stats-instruction-./AGENTS.md')
    expect(first).not.toBeNull()
    expect(first!.getAttribute('data-status')).toBe('ok')
    expect(first!.textContent).toContain('./AGENTS.md')
    expect(first!.textContent).toContain(enDict['rightPanel.stats.instructionsSource.chain'])
    expect(first!.textContent).toContain((12_345).toLocaleString('en'))
    expect(first!.textContent).toContain(enDict['rightPanel.stats.instructionsStatus.ok'])

    const second = byTestId(container, 'stats-instruction-./packages/ui/AGENTS.md')
    expect(second!.getAttribute('data-status')).toBe('truncated')
    expect(second!.textContent).toContain(enDict['rightPanel.stats.instructionsSource.lazy'])
    expect(second!.textContent).toContain(enDict['rightPanel.stats.instructionsStatus.truncated'])
  })

  it('заблокированный файл помечается статусом blocked', async () => {
    seed(
      's1',
      [
        {
          path: './AGENTS.md',
          chars: 0,
          truncated: false,
          blocked: true,
          source: 'initial',
        },
      ],
      0,
    )
    const container = await renderSection('s1')
    await expand(container)

    const row = byTestId(container, 'stats-instruction-./AGENTS.md')
    expect(row!.getAttribute('data-status')).toBe('blocked')
    expect(row!.textContent).toContain(enDict['rightPanel.stats.instructionsStatus.blocked'])
  })

  it('данные другой сессии не показываются', async () => {
    seed(
      'other',
      [
        {
          path: './AGENTS.md',
          chars: 10,
          truncated: false,
          blocked: false,
          source: 'initial',
        },
      ],
      10,
    )
    const container = await renderSection('s1')
    expect(container.textContent).toContain(enDict['rightPanel.stats.noData'])
  })

  it('после перезагрузки страницы тянет снимок из реестра движка', async () => {
    vi.mocked(fetchUsedInstructions).mockResolvedValueOnce({
      session_id: 's1',
      files: [
        { path: './AGENTS.md', chars: 53_982, truncated: true, scanned: true, blocked: false },
      ],
      total_chars: 53_982,
      total_raw_chars: 91_269,
      total_limited: false,
      updated_at: '2026-12-17T10:00:00.000Z',
    })

    const container = await renderSection('s1')
    await flush()

    expect(fetchUsedInstructions).toHaveBeenCalledWith('s1')
    // Стор засеян — таблица не пуста без событий.
    expect(useInstructionsStore.getState().usedBySession['s1']).toHaveLength(1)
    expect(useInstructionsStore.getState().totalBySession['s1']).toBe(53_982)
    await expand(container)
    const row = byTestId(container, 'stats-instruction-./AGENTS.md')
    expect(row).not.toBeNull()
    expect(row!.getAttribute('data-status')).toBe('truncated')
  })
})
