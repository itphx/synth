import { afterEach, describe, expect, it } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { TooltipProvider } from '@/components/ui/tooltip'

import { ModelPairSelect, type ModelPairSelectProps } from './ModelPairSelect'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

const BASE_PROPS: ModelPairSelectProps = {
  label: 'Pair',
  provider: 'itphx',
  model: 'model-a',
  providers: [{ name: 'itphx' }, { name: 'ollama' }],
  models: [{ name: 'model-a', provider: 'itphx' }],
  providerLabel: 'Provider',
  modelLabel: 'Model',
  providerTooltip: 'Provider help',
  modelTooltip: 'Model help',
  providerTestId: 'pair-provider',
  modelTestId: 'pair-model',
  onProviderChange: () => {},
  onModelChange: () => {},
}

async function renderPair(overrides: Partial<ModelPairSelectProps> = {}): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(
      <TooltipProvider>
        <ModelPairSelect {...BASE_PROPS} {...overrides} />
      </TooltipProvider>,
    )
  })
  return host
}

function labelByText(host: HTMLElement, text: string): HTMLLabelElement | undefined {
  return Array.from(host.querySelectorAll('label')).find(
    (label) => label.textContent?.trim() === text,
  ) as HTMLLabelElement | undefined
}

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  document.body.innerHTML = ''
})

describe('ModelPairSelect — подписи и подсказки (ADR-072/ADR-089)', () => {
  it('в variant=settings рендерит подписи «Provider»/«Model» и иконку ⓘ рядом с каждой', async () => {
    const host = await renderPair({ variant: 'settings' })

    const providerLabel = labelByText(host, 'Provider')
    const modelLabel = labelByText(host, 'Model')
    expect(providerLabel).toBeTruthy()
    expect(modelLabel).toBeTruthy()

    const providerTooltip = providerLabel!.querySelector('[data-testid="settings-field-tooltip"]')
    const modelTooltip = modelLabel!.querySelector('[data-testid="settings-field-tooltip"]')
    expect(providerTooltip).not.toBeNull()
    expect(modelTooltip).not.toBeNull()
    expect(providerTooltip!.getAttribute('aria-label')).toBe('Provider help')
    expect(modelTooltip!.getAttribute('aria-label')).toBe('Model help')
  })

  it('в variant=compact не рендерит подписи и висящие иконки, даже если tooltip передан', async () => {
    const host = await renderPair({ variant: 'compact' })

    expect(host.querySelectorAll('label')).toHaveLength(0)
    expect(host.querySelectorAll('[data-testid="settings-field-tooltip"]')).toHaveLength(0)

    expect(
      host.querySelector('[data-testid="pair-provider"]')?.getAttribute('aria-label'),
    ).toBe('Pair — Provider')
    expect(
      host.querySelector('[data-testid="pair-model"]')?.getAttribute('aria-label'),
    ).toBe('Pair — Model')
  })
})

describe('ModelPairSelect — видимое имя модели (displayName)', () => {
  it('в пункте списка — displayName, техническое имя — в подсказке пункта', async () => {
    const host = await renderPair({
      model: 'model-a',
      models: [{ name: 'model-a', provider: 'itphx', displayName: 'Модель А' }],
    })

    const trigger = host.querySelector('[data-testid="pair-model"]') as HTMLElement
    await act(async () => {
      trigger.click()
    })
    await act(async () => {})

    const options = [...document.body.querySelectorAll('[role="option"]')]
    const option = options.find((el) => (el.textContent ?? '').trim() === 'Модель А')
    expect(option).toBeTruthy()
    expect(option!.getAttribute('title')).toBe('model-a')
    // Техническое имя в списке не показывается как подпись.
    expect(options.some((el) => (el.textContent ?? '').trim() === 'model-a')).toBe(false)
  })

  it('триггер показывает displayName выбранной модели', async () => {
    const host = await renderPair({
      model: 'model-a',
      models: [{ name: 'model-a', provider: 'itphx', displayName: 'Модель А' }],
    })

    const trigger = host.querySelector('[data-testid="pair-model"]') as HTMLElement
    expect(trigger.textContent).toContain('Модель А')
  })

  it('без displayName подпись — техническое имя, подсказки нет', async () => {
    const host = await renderPair({
      model: 'model-a',
      models: [{ name: 'model-a', provider: 'itphx' }],
    })

    const trigger = host.querySelector('[data-testid="pair-model"]') as HTMLElement
    expect(trigger.textContent).toContain('model-a')
    expect(trigger.getAttribute('title')).toBeNull()
  })
})

describe('ModelPairSelect — постраничный каталог моделей (ADR-095, C1)', () => {  it('выбранная модель видна, даже если её нет в загруженной странице', async () => {
    const host = await renderPair({
      model: 'model-off-page',
      models: [{ name: 'model-a', provider: 'itphx' }],
    })

    const trigger = host.querySelector('[data-testid="pair-model"]') as HTMLElement
    await act(async () => {
      trigger.click()
    })
    await act(async () => {})

    const options = [...document.body.querySelectorAll('[role="option"]')].map((el) =>
      (el.textContent ?? '').trim(),
    )
    expect(options).toContain('model-off-page')
  })

  it('в списке нет дубля, если модель уже в загруженной странице', async () => {
    const host = await renderPair({
      model: 'model-a',
      models: [{ name: 'model-a', provider: 'itphx' }],
    })

    const trigger = host.querySelector('[data-testid="pair-model"]') as HTMLElement
    await act(async () => {
      trigger.click()
    })
    await act(async () => {})

    const options = [...document.body.querySelectorAll('[role="option"]')].map((el) =>
      (el.textContent ?? '').trim(),
    )
    expect(options.filter((o) => o === 'model-a')).toHaveLength(1)
  })
})

describe('ModelPairSelect — disabled (архивная сессия)', () => {
  it('пробрасывает disabled в оба селектора (провайдер и модель)', async () => {
    const host = await renderPair({ disabled: true })

    const provider = host.querySelector('[data-testid="pair-provider"]') as HTMLButtonElement
    const model = host.querySelector('[data-testid="pair-model"]') as HTMLButtonElement
    expect(provider.disabled).toBe(true)
    expect(model.disabled).toBe(true)
  })

  it('по умолчанию селекторы активны', async () => {
    const host = await renderPair()

    const provider = host.querySelector('[data-testid="pair-provider"]') as HTMLButtonElement
    const model = host.querySelector('[data-testid="pair-model"]') as HTMLButtonElement
    expect(provider.disabled).toBe(false)
    expect(model.disabled).toBe(false)
  })
})
