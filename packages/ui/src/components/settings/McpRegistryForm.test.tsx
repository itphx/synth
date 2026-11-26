import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React, { useEffect, useState } from 'react'

const mocks = vi.hoisted(() => ({
  // PROP-145: форма читает списки секретов через стор (`synthApi.listSecrets`),
  // а инлайн-создание идёт через `synthApi.createSecret`.
  listSecrets: vi.fn(),
  createSecret: vi.fn(),
}))

vi.mock('@/lib/api/synthApi', () => ({ synthApi: mocks }))
vi.mock('@/hooks/useNotification', () => ({ useNotification: () => ({ notify: vi.fn() }) }))

import type { McpServerConfig, VaultSecretMeta } from '@itphx/synth-shared'
import type { SecretCreateInput } from '@/lib/api/synthApi'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useSecretsStore } from '@/stores/secretsStore'
import { McpRegistryForm } from './McpRegistryForm'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const SECRET_INSTANCE: VaultSecretMeta = {
  id: 'sec_inst',
  name: 'gitverse-token',
  scope: 'instance',
  projectId: null,
  kind: 'token',
  mask: 'mask:aaaaaaaaaaaa',
  hasRefresh: false,
  state: 'active',
  initialized: true,
  revealable: true,
  createdBy: 'u1',
  createdAt: '',
  updatedAt: '',
}

const SECRET_PROJECT: VaultSecretMeta = {
  id: 'sec_prj',
  name: 'project-token',
  scope: 'project',
  projectId: 'p1',
  kind: 'basic',
  mask: 'mask:bbbbbbbbbbbb',
  hasRefresh: false,
  state: 'active',
  initialized: true,
  revealable: true,
  createdBy: 'u1',
  createdAt: '',
  updatedAt: '',
}

/** Последний конфиг формы — то, что ушло бы в `POST/PATCH /mcp/registry`. */
let latestConfig: McpServerConfig | null = null

function Harness({
  initial,
  projectId = null,
}: {
  initial: McpServerConfig
  projectId?: string | null
}) {
  const [config, setConfig] = useState<McpServerConfig>(initial)
  const [name, setName] = useState('srv')

  useEffect(() => {
    latestConfig = config
  }, [config])

  return (
    <McpRegistryForm
      title="Server"
      editing={false}
      name={name}
      onNameChange={setName}
      config={config}
      onConfigChange={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
      allowStdio
      saving={false}
      onSave={() => {}}
      onCancel={() => {}}
      projectId={projectId}
    />
  )
}

async function renderForm(
  initial: McpServerConfig,
  projectId: string | null = null,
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
          <Harness initial={initial} projectId={projectId} />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

/** Открыть Base UI select и кликнуть опцию по подписи (опции рендерятся в portal). */
async function selectOption(trigger: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    trigger.click()
  })
  const allOptions = [...document.body.querySelectorAll('[role="option"]')]
  const option = allOptions.find((o) => o.textContent?.trim().startsWith(label)) as
    | HTMLElement
    | undefined
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
}

/** Подписи опций открытого (последнего) селекта: попапы живут в portal. */
async function optionLabels(trigger: HTMLElement): Promise<string[]> {
  await act(async () => {
    trigger.click()
  })
  const popups = [...document.body.querySelectorAll('[data-slot="select-content"]')]
  const popup = popups[popups.length - 1]
  const labels = [...(popup?.querySelectorAll('[role="option"]') ?? [])].map(
    (o) => o.textContent?.trim() ?? '',
  )
  await act(async () => {
    // Закрыть список повторным кликом по триггеру.
    trigger.click()
  })
  return labels
}

/**
 * Дождаться ленивого блока инлайн-создания: он грузится отдельным чанком, и до
 * разрешения промиса в DOM нет ни кнопки, ни формы.
 */
async function waitForCreateButton(container: HTMLElement): Promise<HTMLElement> {
  await vi.waitFor(
    () => {
      expect(container.querySelector('[data-testid="mcp-auth-create-secret"]')).not.toBeNull()
    },
    { timeout: 5000, interval: 10 },
  )
  return container.querySelector('[data-testid="mcp-auth-create-secret"]') as HTMLElement
}

/** Изменить controlled-инпут так, чтобы React увидел `onChange` (форма создания). */
async function setInputValue(testId: string, value: string): Promise<void> {
  const el = document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  latestConfig = null
  mocks.listSecrets.mockImplementation(
    async (ref: { scope: string; projectId: string | null }) => ({
      secrets: ref.scope === 'project' ? [SECRET_PROJECT] : [SECRET_INSTANCE],
      total: 1,
      offset: 0,
      limit: 50,
      next_offset: null,
    }),
  )
  // Списки уже прочитаны: форма не делает лишних запросов в большинстве тестов.
  useSecretsStore.setState({
    items: { instance: [SECRET_INSTANCE], p1: [SECRET_PROJECT] },
    refs: {},
    loading: {},
    error: {},
    revision: 0,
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
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('McpRegistryForm — авторизация записи (PROP-145)', () => {
  it('варианты авторизации: нет / внешний доступ (OAuth) / секрет vault', async () => {
    const container = await renderForm({ type: 'http', url: 'http://x' })
    const trigger = container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement
    expect(trigger).not.toBeNull()
    const labels = await optionLabels(trigger)
    expect(labels[0]).toContain(enDict['mcp.auth.none'])
    expect(labels[1]).toContain(enDict['mcp.auth.credential'])
    expect(labels[2]).toContain(enDict['mcp.auth.secret'])
  })

  it('instance-запись: только instance-секреты, в payload — scope instance', async () => {
    const container = await renderForm({ type: 'http', url: 'http://x' })
    await selectOption(
      container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )

    const select = container.querySelector('[data-testid="mcp-auth-secret-select"]') as HTMLElement
    expect(select).not.toBeNull()
    const labels = await optionLabels(select)
    expect(labels).toHaveLength(1)
    expect(labels[0]).toContain('gitverse-token')
    expect(labels[0]).toContain(enDict['mcp.auth.scope.instance'])

    await selectOption(select, 'gitverse-token')
    expect(latestConfig?.auth).toEqual({
      kind: 'secret',
      secretId: 'sec_inst',
      scope: 'instance',
    })
  })

  it('проектная запись: проектные и instance-секреты с пометкой скоупа, payload — scope project + projectId', async () => {
    const container = await renderForm({ type: 'http', url: 'http://x' }, 'p1')
    await selectOption(
      container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )

    const select = container.querySelector('[data-testid="mcp-auth-secret-select"]') as HTMLElement
    const labels = await optionLabels(select)
    expect(labels).toHaveLength(2)
    expect(labels[0]).toContain('project-token')
    expect(labels[0]).toContain(enDict['mcp.auth.scope.project'])
    expect(labels[1]).toContain('gitverse-token')
    expect(labels[1]).toContain(enDict['mcp.auth.scope.instance'])

    await selectOption(select, 'project-token')
    expect(latestConfig?.auth).toEqual({
      kind: 'secret',
      secretId: 'sec_prj',
      scope: 'project',
      projectId: 'p1',
    })
  })

  it('для stdio вариант «секрет vault» недоступен с пояснением', async () => {
    const container = await renderForm({ type: 'stdio', command: 'npx' })
    const trigger = container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement
    const labels = await optionLabels(trigger)
    expect(labels).not.toContain(enDict['mcp.auth.secret'])
    expect(container.textContent).toContain(enDict['mcp.auth.stdioUnavailable'])
  })

  it('смена вида авторизации очищает ссылку на секрет', async () => {
    const container = await renderForm({
      type: 'http',
      url: 'http://x',
      auth: { kind: 'secret', secretId: 'sec_inst', scope: 'instance' },
    })
    // Режим восстановлен из сохранённого `auth`.
    expect(container.querySelector('[data-testid="mcp-auth-secret-select"]')).not.toBeNull()

    await selectOption(
      container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.none'],
    )
    expect(latestConfig?.auth).toBeUndefined()
    expect(container.querySelector('[data-testid="mcp-auth-secret-select"]')).toBeNull()
  })

  it('возврат на «внешний доступ» не теряет сохранённую привязку credential', async () => {
    const container = await renderForm({
      type: 'http',
      url: 'http://x',
      auth: { kind: 'credential', credentialId: 'extc_1' },
    })
    const trigger = container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement

    await selectOption(trigger, enDict['mcp.auth.secret'])
    expect(latestConfig?.auth).toBeUndefined()

    await selectOption(trigger, enDict['mcp.auth.credential'])
    expect(latestConfig?.auth).toEqual({ kind: 'credential', credentialId: 'extc_1' })
  })

  it('значение секрета не появляется в DOM (только имя, вид и маска)', async () => {
    // Даже если ответ сервера содержал бы секретные поля, форма их не рендерит.
    const leaky = {
      ...SECRET_INSTANCE,
      value: 'super-secret-token-value',
      material: 'enc:v1:iv:tag:ciphertext',
    } as unknown as VaultSecretMeta
    useSecretsStore.setState({ items: { instance: [leaky] }, refs: {}, loading: {}, error: {} })

    const container = await renderForm({
      type: 'http',
      url: 'http://x',
      auth: { kind: 'secret', secretId: 'sec_inst', scope: 'instance' },
    })
    const html = container.innerHTML
    expect(html).not.toContain('super-secret-token-value')
    expect(html).not.toContain('enc:v1:iv:tag:ciphertext')
    expect(html).toContain('gitverse-token')
  })

  it('пустое состояние: «секретов нет» и кнопка создания секрета', async () => {
    useSecretsStore.setState({ items: { instance: [] }, refs: {}, loading: {}, error: {} })
    const container = await renderForm({ type: 'http', url: 'http://x' })

    await selectOption(
      container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )
    expect(container.querySelector('[data-testid="mcp-auth-secret-select"]')).toBeNull()
    expect(
      container.querySelector('[data-testid="mcp-auth-secret-empty"]')!.textContent,
    ).toContain(enDict['mcp.auth.secretEmpty'])
    expect(await waitForCreateButton(container)).not.toBeNull()
  })

  it('инлайн-создание instance-секрета: форма внутри коннектора, автоподстановка в селект', async () => {
    useSecretsStore.setState({ items: { instance: [] }, refs: {}, loading: {}, error: {} })
    const container = await renderForm({ type: 'http', url: 'http://x' })

    await selectOption(
      container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )

    // Скоуп создания подписан: instance-запись — instance-секрет.
    const createButton = await waitForCreateButton(container)
    expect(
      container.querySelector('[data-testid="secret-inline-create-scope"]')!.textContent,
    ).toContain(enDict['mcp.auth.createSecretScope'].replace('{scope}', enDict['mcp.auth.scope.instance']))

    // Форма разворачивается на месте (ленивый чанк) — никакого диалога.
    await act(async () => {
      createButton.click()
    })
    await vi.waitFor(
      () => {
        expect(
          document.querySelector('[data-testid="secret-inline-create-form-name"]'),
        ).not.toBeNull()
      },
      { timeout: 5000, interval: 10 },
    )
    expect(document.querySelector('[role="dialog"]')).toBeNull()

    const created: VaultSecretMeta = { ...SECRET_INSTANCE, id: 'sec_new', name: 'brand-new' }
    mocks.createSecret.mockResolvedValue(created)

    await setInputValue('secret-inline-create-form-name', 'brand-new')
    await setInputValue('secret-inline-create-form-value', 'super-secret-value')
    await act(async () => {
      ;(document.querySelector('[data-testid="secret-inline-create-form-submit"]') as HTMLElement).click()
    })
    await act(async () => {})

    // Создание ушло в скоуп записи (instance — без project_id).
    const payload = mocks.createSecret.mock.calls[0]![0] as SecretCreateInput
    expect(payload).toMatchObject({ name: 'brand-new', scope: 'instance' })
    expect(payload.project_id).toBeUndefined()

    // Созданный секрет подставился в селектор автоматически.
    expect(latestConfig?.auth).toEqual({
      kind: 'secret',
      secretId: 'sec_new',
      scope: 'instance',
    })
    // Значение в DOM не попадает — только имя.
    expect(container.innerHTML).not.toContain('super-secret-value')
  })

  it('инлайн-создание из проектной записи: скоуп project и project_id', async () => {
    useSecretsStore.setState({ items: { instance: [], p1: [] }, refs: {}, loading: {}, error: {} })
    const container = await renderForm({ type: 'http', url: 'http://x' }, 'p1')

    await selectOption(
      container.querySelector('[data-testid="mcp-auth-kind"]') as HTMLElement,
      enDict['mcp.auth.secret'],
    )
    const createButton = await waitForCreateButton(container)
    await act(async () => {
      createButton.click()
    })
    await vi.waitFor(
      () => {
        expect(
          document.querySelector('[data-testid="secret-inline-create-form-name"]'),
        ).not.toBeNull()
      },
      { timeout: 5000, interval: 10 },
    )

    mocks.createSecret.mockResolvedValue({ ...SECRET_PROJECT, id: 'sec_new_prj', name: 'prj-new' })

    await setInputValue('secret-inline-create-form-name', 'prj-new')
    await setInputValue('secret-inline-create-form-value', 'project-secret-value')
    await act(async () => {
      ;(document.querySelector('[data-testid="secret-inline-create-form-submit"]') as HTMLElement).click()
    })
    await act(async () => {})

    const payload = mocks.createSecret.mock.calls[0]![0] as SecretCreateInput
    expect(payload).toMatchObject({ name: 'prj-new', scope: 'project', project_id: 'p1' })
    expect(latestConfig?.auth).toEqual({
      kind: 'secret',
      secretId: 'sec_new_prj',
      scope: 'project',
      projectId: 'p1',
    })
  })
})
