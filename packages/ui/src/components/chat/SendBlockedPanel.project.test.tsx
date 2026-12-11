/**
 * SendBlockedPanel: выбранное значение вне allowlist проекта (п.13).
 *
 * `POST /sessions/:id/prompt` (и `PATCH` сессии) отвечает `403 AGENT_FORBIDDEN`
 * / `403 MODEL_FORBIDDEN` с `details {projectId, agent}` / `{projectId,
 * provider, model}`. Плашка обязана объяснить, что ограничение проектное, и
 * назвать проект: иначе человек ищет поломку в каталоге/ACL, хотя нужно просто
 * выбрать другое значение (или попросить владельца расширить список).
 *
 * Тексты берутся из реального словаря (`en`), чтобы тест падал и при
 * рассинхроне ключей i18n, а не только разметки.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { useProjectsStore } from '@/stores/projectsStore'
import { SendBlockedPanel, sendBlockedFromError } from './SendBlockedPanel'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function render(state: Parameters<typeof SendBlockedPanel>[0]['state']): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SendBlockedPanel state={state} />
      </I18nProvider>,
    )
  })
  await flush()
  return container
}

beforeAll(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

beforeEach(() => {
  useProjectsStore.setState({
    projects: [{ id: 'p1', name: 'Project P' }],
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
  document.body.innerHTML = ''
})

/** Ошибка отправки от ядра: `403` с кодом и `details`. */
function forbiddenError(code: string, details: unknown) {
  return Object.assign(new Error(code), { status: 403, code, details })
}

const byTestId = (id: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${id}"]`)

describe('SendBlockedPanel: AGENT_FORBIDDEN / MODEL_FORBIDDEN (п.13)', () => {
  it('AGENT_FORBIDDEN: разбирается с проектом и агентом', () => {
    expect(sendBlockedFromError(forbiddenError('AGENT_FORBIDDEN', { projectId: 'p1', agent: 'fixer' })))
      .toEqual({ code: 'AGENT_FORBIDDEN', projectId: 'p1', agent: 'fixer' })
    // snake_case от гибридного/старого сервера — тот же разбор.
    expect(sendBlockedFromError(forbiddenError('AGENT_FORBIDDEN', { project_id: 'p1', agent: 'fixer' })))
      .toEqual({ code: 'AGENT_FORBIDDEN', projectId: 'p1', agent: 'fixer' })
  })

  it('MODEL_FORBIDDEN: разбирается с проектом и парой', () => {
    expect(sendBlockedFromError(forbiddenError('MODEL_FORBIDDEN', {
      projectId: 'p1',
      provider: 'itphx',
      model: 'm9',
    }))).toEqual({ code: 'MODEL_FORBIDDEN', projectId: 'p1', provider: 'itphx', model: 'm9' })
  })

  it('AGENT_FORBIDDEN: человекочитаемый текст с именем проекта', async () => {
    await render({ code: 'AGENT_FORBIDDEN', projectId: 'p1', agent: 'fixer' })

    const panel = byTestId('send-blocked-panel')
    expect(panel).toBeTruthy()
    expect(panel?.textContent).toContain(
      enDict['chat.sendBlocked.agentForbidden'].replace('{agent}', 'fixer'),
    )
    const hint = byTestId('send-blocked-project-hint')
    expect(hint?.textContent).toContain(
      enDict['chat.sendBlocked.projectScope'].replace('{project}', 'Project P'),
    )
    expect(hint?.textContent).toContain(enDict['chat.sendBlocked.projectForbiddenHint'])
  })

  it('MODEL_FORBIDDEN: человекочитаемый текст с парой и проектом', async () => {
    await render({ code: 'MODEL_FORBIDDEN', projectId: 'p1', provider: 'itphx', model: 'm9' })

    const panel = byTestId('send-blocked-panel')
    expect(panel?.textContent).toContain(
      enDict['chat.sendBlocked.modelForbidden'].replace('{pair}', 'itphx/m9'),
    )
    expect(byTestId('send-blocked-project-hint')?.textContent)
      .toContain(enDict['chat.sendBlocked.projectScope'].replace('{project}', 'Project P'))
  })

  it('проект неизвестен (не загружен) — текст без имени, но с подсказкой', async () => {
    useProjectsStore.setState({ projects: [] } as never)
    await render({ code: 'MODEL_FORBIDDEN', projectId: 'p9', provider: 'itphx', model: 'm9' })

    const hint = byTestId('send-blocked-project-hint')
    expect(hint?.textContent).toBe(enDict['chat.sendBlocked.projectForbiddenHint'])
    expect(byTestId('send-blocked-panel')?.textContent).toContain('itphx/m9')
  })
})
