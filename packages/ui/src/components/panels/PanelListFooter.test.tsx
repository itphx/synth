import { describe, it, expect, afterEach, vi } from 'vitest'
import { act } from 'react'
import type { ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { dict as enDict } from '@/lib/i18n/messages/en'
import type { PanelPagination } from '@/hooks/usePanelPagination'
import { PanelListFooter } from './PanelListFooter'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function render(element: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })
  await act(async () => {
    root.render(<I18nProvider>{element}</I18nProvider>)
  })
  return host
}

function useLocale(locale: 'ru' | 'en'): void {
  useI18nStore.setState({
    locale,
    dictionary: locale === 'ru' ? ruDict : enDict,
    loadingLocale: null,
  })
}

function makePagination(overrides: Partial<PanelPagination> = {}): PanelPagination {
  return {
    shown: 20,
    total: 50,
    canShowMore: true,
    canShowAll: false,
    canCollapse: false,
    moreCount: 20,
    loading: false,
    showMore: vi.fn(),
    showAll: vi.fn(),
    collapse: vi.fn(),
    ...overrides,
  }
}

const byTestId = (host: HTMLElement, id: string): HTMLButtonElement | null =>
  host.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  document.body.innerHTML = ''
  useLocale('en')
})

describe('PanelListFooter', () => {
  it('ru: «Показать», кнопка «ещё 20» и кнопка «все 50»', async () => {
    useLocale('ru')
    const host = await render(
      <PanelListFooter pagination={makePagination({ canShowAll: true })} testId="lst" />,
    )
    expect(host.querySelector('[data-testid="lst-footer"]')).not.toBeNull()
    const label = host.querySelector('span.text-xs.text-muted-foreground')
    expect(label?.textContent).toBe('Показать')
    expect(byTestId(host, 'lst-more')?.textContent).toBe('ещё 20')
    expect(byTestId(host, 'lst-all')?.textContent).toBe('все 50')
    expect(byTestId(host, 'lst-collapse')).toBeNull()
  })

  it('en: та же разметка с английскими подписями', async () => {
    useLocale('en')
    const host = await render(
      <PanelListFooter pagination={makePagination({ canShowAll: true })} testId="lst" />,
    )
    const label = host.querySelector('span.text-xs.text-muted-foreground')
    expect(label?.textContent).toBe('Show')
    expect(byTestId(host, 'lst-more')?.textContent).toBe('20 more')
    expect(byTestId(host, 'lst-all')?.textContent).toBe('all 50')
  })

  it('при canShowAll=false кнопки «все» нет', async () => {
    useLocale('ru')
    const host = await render(<PanelListFooter pagination={makePagination()} testId="lst" />)
    expect(byTestId(host, 'lst-more')?.textContent).toBe('ещё 20')
    expect(byTestId(host, 'lst-all')).toBeNull()
  })

  it('при canCollapse без canShowMore — только «Свернуть»', async () => {
    useLocale('ru')
    const host = await render(
      <PanelListFooter
        pagination={makePagination({
          shown: 50,
          canShowMore: false,
          canShowAll: false,
          canCollapse: true,
          moreCount: 0,
        })}
        testId="lst"
      />,
    )
    expect(byTestId(host, 'lst-more')).toBeNull()
    expect(byTestId(host, 'lst-all')).toBeNull()
    expect(byTestId(host, 'lst-collapse')?.textContent).toBe('Свернуть')
  })

  it('при loading подписи «Загрузка…» и кнопки disabled', async () => {
    useLocale('ru')
    const host = await render(
      <PanelListFooter
        pagination={makePagination({ canShowAll: true, loading: true })}
        testId="lst"
      />,
    )
    const more = byTestId(host, 'lst-more')!
    const all = byTestId(host, 'lst-all')!
    expect(more.textContent).toBe('Загрузка…')
    expect(more.disabled).toBe(true)
    expect(all.textContent).toBe('Загрузка…')
    expect(all.disabled).toBe(true)
  })

  it('классы кнопок как в GroupNode: без рамок и без size="icon"', async () => {
    useLocale('ru')
    const host = await render(
      <PanelListFooter pagination={makePagination({ canShowAll: true })} testId="lst" />,
    )
    const more = byTestId(host, 'lst-more')!
    expect(more.className).toContain('px-2')
    expect(more.className).toContain('py-0.5')
    expect(more.className).toContain('text-xs')
    expect(more.className).not.toContain('border')
    expect(more.getAttribute('size')).toBeNull()

    const all = byTestId(host, 'lst-all')!
    expect(all.className).toContain('shrink-0')
    expect(all.className).toContain('opacity-80')
    expect(all.className).not.toContain('border')
  })

  it('без canShowMore и canCollapse ничего не рендерит', async () => {
    useLocale('ru')
    const host = await render(
      <PanelListFooter
        pagination={makePagination({ canShowMore: false, canShowAll: false, canCollapse: false })}
        testId="lst"
      />,
    )
    expect(host.querySelector('[data-testid="lst-footer"]')).toBeNull()
    expect(host.textContent).toBe('')
  })

  it('клики вызывают showMore/showAll/collapse', async () => {
    useLocale('ru')
    const pagination = makePagination({ canShowAll: true })
    const host = await render(<PanelListFooter pagination={pagination} testId="lst" />)
    await act(async () => {
      byTestId(host, 'lst-more')!.click()
      byTestId(host, 'lst-all')!.click()
    })
    expect(pagination.showMore).toHaveBeenCalledTimes(1)
    expect(pagination.showAll).toHaveBeenCalledTimes(1)

    const collapsePagination = makePagination({
      canShowMore: false,
      canShowAll: false,
      canCollapse: true,
      moreCount: 0,
    })
    const host2 = await render(<PanelListFooter pagination={collapsePagination} testId="lst2" />)
    await act(async () => {
      byTestId(host2, 'lst2-collapse')!.click()
    })
    expect(collapsePagination.collapse).toHaveBeenCalledTimes(1)
  })
})
