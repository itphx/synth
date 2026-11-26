import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

/**
 * PROP-145 (закрытие долга): вкладка «Словарь обфускации» показывает
 * **плейсхолдеры с источником**, а значения запрашивает только по явному
 * «Показать значения» (`with_secrets=1`).
 *
 * Ценно: по умолчанию ни одного значения не приходит (маска `•••` от сервера), а
 * vault-ссылки не раскрываются вовсе — их значение живёт в разделе «Секреты».
 */

const mocks = vi.hoisted(() => ({
  getSessionSecrets: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))

import { ObfuscationTab } from './ObfuscationTab'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const PLACEHOLDER_LEGACY = '⟦SYNTH_SECRET_1⟧'
const PLACEHOLDER_VAULT = '⟦SYNTH_SECRET_2⟧'

/** Ответ маршрута без раскрытия: плейсхолдеры + маска legacy-значения. */
function maskedPayload() {
  return {
    sessionId: 's1',
    placeholders: [
      { placeholder: PLACEHOLDER_LEGACY, source: 'legacy' as const },
      {
        placeholder: PLACEHOLDER_VAULT,
        source: 'vault' as const,
        secretId: 'vs_1',
        scope: 'instance' as const,
        projectId: null,
      },
    ],
    secrets: { [PLACEHOLDER_LEGACY]: '•••' },
  }
}

/** Ответ с явным раскрытием: значение legacy-записи. */
function revealedPayload() {
  return {
    ...maskedPayload(),
    secrets: { [PLACEHOLDER_LEGACY]: 'sk-real-value' },
  }
}

/** Доводит отложенные промисы эффектов до завершения. */
async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

async function renderTab(sessionId = 's1'): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(<ObfuscationTab sessionId={sessionId} />)
  })
  await act(async () => {})
  await flush()
  return container
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.getSessionSecrets.mockResolvedValue(maskedPayload())
})

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

describe('ObfuscationTab — плейсхолдеры и раскрытие (PROP-145)', () => {
  it('по умолчанию: плейсхолдеры с источником, значения — маска, vault не раскрыт', async () => {
    const container = await renderTab()

    // Значения не запрашивались вовсе.
    expect(mocks.getSessionSecrets).toHaveBeenCalledWith('s1', { withSecrets: false })

    const text = container.textContent ?? ''
    expect(text).toContain(PLACEHOLDER_LEGACY)
    expect(text).toContain(PLACEHOLDER_VAULT)
    // Источник виден: legacy — «сессия», vault-ссылка — «vault».
    expect(text).toContain('сессия')
    expect(text).toContain('vault')
    // Маска от сервера, не значение.
    expect(text).toContain('•••')
    expect(text).not.toContain('sk-real-value')
  })

  it('«Показать значения» запрашивает with_secrets=1 и показывает значение legacy', async () => {
    mocks.getSessionSecrets.mockResolvedValueOnce(maskedPayload())
    mocks.getSessionSecrets.mockResolvedValueOnce(revealedPayload())
    const container = await renderTab()

    const button = Array.from(container.querySelectorAll('button')).find((el) =>
      (el.textContent ?? '').includes('Показать значения'),
    )
    expect(button, 'кнопка раскрытия не найдена').toBeTruthy()

    await act(async () => {
      button!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await flush()

    expect(mocks.getSessionSecrets).toHaveBeenLastCalledWith('s1', { withSecrets: true })
    const text = container.textContent ?? ''
    expect(text).toContain('sk-real-value')
    // Vault-ссылка значения не отдаёт даже при раскрытии — там только адрес.
    expect(text).toContain('в vault')
  })

  it('пустой набор плейсхолдеров — пустое состояние', async () => {
    mocks.getSessionSecrets.mockResolvedValue({ sessionId: 's1', placeholders: [], secrets: {} })

    const container = await renderTab()

    expect(container.textContent ?? '').toContain('Секретов в этой сессии нет')
  })
})
