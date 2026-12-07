import { afterEach, describe, expect, it } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import React from 'react'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  compatibilityFromDraft,
  draftFromCompatibility,
  emptyCompatibilityDraft,
  type CompatibilityDraft,
} from '@/lib/api/compatibility'
import { CompatibilityFields } from './CompatibilityFields'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderFields(draft: CompatibilityDraft, saved = true): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <CompatibilityFields draft={draft} onChange={() => {}} saved={saved} />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return container
}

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

describe('CompatibilityFields: новые поля (cacheFormat, requireFinishReason)', () => {
  it('в свёрнутом блоке новых контролов нет, в развёрнутом — «авто» по умолчанию', async () => {
    const collapsed = await renderFields(emptyCompatibilityDraft(), false)
    expect(collapsed.querySelector('[data-testid="compatibility-panel"]')).toBeNull()
    expect(collapsed.querySelector('[data-testid="compatibility-cache-format"]')).toBeNull()

    const container = await renderFields(emptyCompatibilityDraft())
    const cacheFormat = container.querySelector('[data-testid="compatibility-cache-format"]')
    const requireFinishReason = container.querySelector(
      '[data-testid="compatibility-require-finish-reason"]',
    )
    expect(cacheFormat).toBeTruthy()
    expect(requireFinishReason).toBeTruthy()
    expect(cacheFormat!.textContent).toContain('Auto (prompt_cache_key)')
    expect(requireFinishReason!.textContent).toContain('Auto (Yes)')
  })

  it('сохранённые значения показываются в триггерах, «сброс» снова даёт «авто»', async () => {
    const saved = draftFromCompatibility({ cacheFormat: 'anthropic', requireFinishReason: false })
    const container = await renderFields(saved)
    expect(
      container.querySelector('[data-testid="compatibility-cache-format"]')!.textContent,
    ).toContain('anthropic')
    expect(
      container.querySelector('[data-testid="compatibility-require-finish-reason"]')!.textContent,
    ).toContain('No')

    const reset = await renderFields(emptyCompatibilityDraft())
    expect(
      reset.querySelector('[data-testid="compatibility-cache-format"]')!.textContent,
    ).toContain('Auto (prompt_cache_key)')
    expect(
      reset.querySelector('[data-testid="compatibility-require-finish-reason"]')!.textContent,
    ).toContain('Auto (Yes)')
  })
})

describe('CompatibilityFields: effort-режим (supportsEffortUpdates)', () => {
  it('контрол есть в развёрнутом блоке, по умолчанию «Авто (Нет)»', async () => {
    const container = await renderFields(emptyCompatibilityDraft())
    const effort = container.querySelector('[data-testid="compatibility-supports-effort-updates"]')
    expect(effort).toBeTruthy()
    expect(effort!.textContent).toContain('Auto (No)')
  })

  it('сохранённые true/false показываются в триггере', async () => {
    const enabled = await renderFields(draftFromCompatibility({ supportsEffortUpdates: true }))
    expect(
      enabled.querySelector('[data-testid="compatibility-supports-effort-updates"]')!.textContent,
    ).toContain('Yes')

    const disabled = await renderFields(draftFromCompatibility({ supportsEffortUpdates: false }))
    expect(
      disabled.querySelector('[data-testid="compatibility-supports-effort-updates"]')!.textContent,
    ).toContain('No')
    expect(
      disabled.querySelector('[data-testid="compatibility-supports-effort-updates"]')!.textContent,
    ).not.toContain('Auto')
  })
})

describe('CompatibilityFields: нативные видео/аудио (ADR-117)', () => {
  it('контролы есть в развёрнутом блоке, по умолчанию «авто»', async () => {
    const container = await renderFields(emptyCompatibilityDraft())
    const video = container.querySelector('[data-testid="compatibility-supports-native-video"]')
    const audio = container.querySelector('[data-testid="compatibility-native-audio-formats"]')
    expect(video).toBeTruthy()
    expect(audio).toBeTruthy()
    expect(video!.textContent).toContain('Auto')
    expect(audio!.textContent).toContain('Auto')
    // Мульти-селект форматов — только в режиме «Set list».
    expect(container.querySelector('[data-testid="compatibility-native-audio-format-wav"]')).toBeNull()
  })

  it('сохранённые значения показываются в контролах', async () => {
    const draft = draftFromCompatibility({
      supportsNativeVideo: false,
      nativeAudioFormats: ['wav'],
    })
    const container = await renderFields(draft)
    expect(
      container.querySelector('[data-testid="compatibility-supports-native-video"]')!.textContent,
    ).toContain('No')
    const chip = container.querySelector('[data-testid="compatibility-native-audio-format-wav"]') as HTMLElement
    expect(chip).toBeTruthy()
    expect(chip.getAttribute('aria-pressed')).toBe('true')
  })

  it('сохранённый пустой список аудио — режим «не принимает нативно»', async () => {
    const draft = draftFromCompatibility({ nativeAudioFormats: [] })
    const container = await renderFields(draft)
    expect(
      container.querySelector('[data-testid="compatibility-native-audio-formats"]')!.textContent,
    ).toContain('Not accepted natively')
  })
})

/** Открывает Base UI select и кликает опцию по подписи (опции рендерятся в portal). */
async function selectOption(trigger: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    trigger.click()
  })
  const listId = trigger.getAttribute('aria-controls')
  const scope = listId ? document.getElementById(listId) ?? document.body : document.body
  const option = [...scope.querySelectorAll('[role="option"]')].find(
    (o) => o.textContent?.trim().startsWith(label),
  ) as HTMLElement | undefined
  expect(option, `option "${label}"`).toBeTruthy()
  await act(async () => {
    option!.click()
  })
  await act(async () => {})
}

/**
 * Рендер с состоянием: `onChange` обновляет черновик (как в реальной форме), —
 * так проверяется полный три-стейт «авто → да/нет → авто».
 */
async function renderControlledFields(
  initial: CompatibilityDraft,
): Promise<{ container: HTMLElement; changes: CompatibilityDraft[] }> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  const changes: CompatibilityDraft[] = []

  function Host() {
    const [draft, setDraft] = useState(initial)
    return (
      <CompatibilityFields
        draft={draft}
        saved
        onChange={(next) => {
          changes.push(next)
          setDraft(next)
        }}
      />
    )
  }

  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <Host />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return { container, changes }
}

const cacheTokensTrigger = (container: HTMLElement): HTMLElement =>
  container.querySelector('[data-testid="compatibility-cache-tokens-in-prompt"]') as HTMLElement

describe('CompatibilityFields: семантика usage (cacheTokensInPrompt)', () => {
  it('контрол есть в развёрнутом блоке, «Авто» — авто-детект, а не «Да»', async () => {
    const container = await renderFields(emptyCompatibilityDraft())
    const trigger = cacheTokensTrigger(container)
    expect(trigger).toBeTruthy()
    // «Авто (on)» читалось бы как «явно включено»: для этого поля незаданное
    // значение означает авто-детект семантики по ответу провайдера.
    expect(trigger.textContent).toContain('Auto (detect from response)')
    expect(trigger.textContent).not.toContain('Auto (on)')
  })

  it('сохранённые true/false показываются в триггере', async () => {
    const on = await renderFields(draftFromCompatibility({ cacheTokensInPrompt: true }))
    expect(cacheTokensTrigger(on).textContent).toContain('Yes')

    const off = await renderFields(draftFromCompatibility({ cacheTokensInPrompt: false }))
    expect(cacheTokensTrigger(off).textContent).toContain('No')
    expect(cacheTokensTrigger(off).textContent).not.toContain('Auto')
  })

  it('три-стейт: «Нет» → явный false в payload, «Авто» → поле не отправляется', async () => {
    const { container, changes } = await renderControlledFields(emptyCompatibilityDraft())

    await selectOption(cacheTokensTrigger(container), 'No')
    const explicit = changes.at(-1)!
    expect(explicit.cacheTokensInPrompt).toBe('false')
    // Явное значение уходит на сервер как boolean.
    expect(compatibilityFromDraft(explicit)).toEqual({ cacheTokensInPrompt: false })
    expect(cacheTokensTrigger(container).textContent).toContain('No')

    // Обратно в «Авто» — «не задано»: ключ в payload не попадает вовсе.
    await selectOption(cacheTokensTrigger(container), 'Auto (detect from response)')
    const auto = changes.at(-1)!
    expect(auto.cacheTokensInPrompt).toBe('')
    expect(compatibilityFromDraft(auto)).toBeNull()

    // И «Да» — явное true.
    await selectOption(cacheTokensTrigger(container), 'Yes')
    expect(compatibilityFromDraft(changes.at(-1)!)).toEqual({ cacheTokensInPrompt: true })
  })
})

const contentFormatTrigger = (container: HTMLElement): HTMLElement =>
  container.querySelector('[data-testid="compatibility-content-format"]') as HTMLElement

describe('CompatibilityFields: формат content (contentFormat, ADR-117)', () => {
  it('селект есть в развёрнутом блоке, по умолчанию — «Авто (строка)»', async () => {
    const container = await renderFields(emptyCompatibilityDraft())
    const trigger = contentFormatTrigger(container)
    expect(trigger).toBeTruthy()
    expect(trigger.textContent).toContain('Auto (string)')
  })

  it('сохранённый parts показывается в триггере', async () => {
    const container = await renderFields(draftFromCompatibility({ contentFormat: 'parts' }))
    expect(contentFormatTrigger(container).textContent).toContain('Array of parts')
  })

  it('сохранённый явный string не схлопывается в «авто»', async () => {
    const container = await renderFields(draftFromCompatibility({ contentFormat: 'string' }))
    expect(contentFormatTrigger(container).textContent).toContain('String')
  })

  it('выбор «Массив частей»/«Строка» сохраняется в черновике и уходит в payload', async () => {
    const { container, changes } = await renderControlledFields(emptyCompatibilityDraft())

    await selectOption(contentFormatTrigger(container), 'Array of parts')
    const explicit = changes.at(-1)!
    expect(explicit.contentFormat).toBe('parts')
    // Явное значение уходит на сервер (legacy-поведение).
    expect(compatibilityFromDraft(explicit)).toEqual({ contentFormat: 'parts' })
    expect(contentFormatTrigger(container).textContent).toContain('Array of parts')

    // Явная «Строка» — тоже значение: перекрывает провайдерский `parts`.
    await selectOption(contentFormatTrigger(container), 'String')
    const stringDraft = changes.at(-1)!
    expect(stringDraft.contentFormat).toBe('string')
    expect(compatibilityFromDraft(stringDraft)).toEqual({ contentFormat: 'string' })

    // «Авто» — дефолт сервера, поле в payload не попадает.
    await selectOption(contentFormatTrigger(container), 'Auto (string)')
    const auto = changes.at(-1)!
    expect(auto.contentFormat).toBe('')
    expect(compatibilityFromDraft(auto)).toBeNull()
  })
})
