import { describe, it, expect, afterEach } from 'vitest'
import { act, useMemo, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'

import { PANEL_LIST_CHUNK, usePanelPagination, type PanelPagination } from './usePanelPagination'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface HarnessConfig {
  total: number
  loaded: number
  /** `add` — страница добавляет `pageSize` строк; `stuck` — не меняет `loaded`; `none` — без `loadPage`; `deferred` — ждёт ручного `resolve`. */
  load?: 'add' | 'stuck' | 'none' | 'deferred'
  pageSize?: number
  /** Явное `hasMorePages`; по умолчанию — `loaded < total` для серверной загрузки. */
  hasMorePages?: boolean
  chunk?: number
  resetKey?: string | number | boolean | null
  /** Управление отложенной страницей для режима `deferred`. */
  deferred?: { resolve: (() => void) | null }
}

interface HarnessResult {
  pagination: PanelPagination
  loadCalls: number
  loaded: number
}

type Holder = { current: HarnessResult | null }

function Harness({ config, holder }: { config: HarnessConfig; holder: Holder }) {
  const loadMode = config.load ?? 'none'
  const pageSize = config.pageSize ?? PANEL_LIST_CHUNK
  const [loaded, setLoaded] = useState(config.loaded)
  const loadCallsRef = useRef(0)

  const loadPage = useMemo(() => {
    if (loadMode === 'none') return undefined
    return async () => {
      loadCallsRef.current += 1
      if (loadMode === 'stuck') return
      if (loadMode === 'deferred') {
        await new Promise<void>((resolve) => {
          if (config.deferred) config.deferred.resolve = resolve
        })
      }
      // Синхронный коммит: страница «доехала» до стора до резолва промиса.
      flushSync(() => {
        setLoaded((n) => Math.min(n + pageSize, config.total))
      })
    }
  }, [loadMode, pageSize, config.total, config.deferred])

  const hasMorePages =
    config.hasMorePages ?? (loadMode === 'none' ? false : loaded < config.total)

  const pagination = usePanelPagination({
    total: config.total,
    loaded,
    hasMorePages,
    loadPage,
    chunk: config.chunk,
    resetKey: config.resetKey,
  })

  holder.current = { pagination, loadCalls: loadCallsRef.current, loaded }

  return <div data-testid="shown">{pagination.shown}</div>
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve()
  }
}

const mounted: Array<{ root: Root; host: HTMLElement }> = []

async function mountPagination(config: HarnessConfig) {
  const holder: Holder = { current: null }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mounted.push({ root, host })

  let current = config
  const renderHarness = async (next: HarnessConfig) => {
    current = next
    await act(async () => {
      root.render(<Harness config={current} holder={holder} />)
    })
  }
  await renderHarness(current)

  const result = (): HarnessResult => {
    if (!holder.current) throw new Error('harness не отрендерен')
    return holder.current
  }

  return {
    result,
    async update(patch: Partial<HarnessConfig>) {
      await renderHarness({ ...current, ...patch })
    },
    async showMore() {
      await act(async () => {
        result().pagination.showMore()
        await flushMicrotasks()
      })
    },
    async showAll() {
      await act(async () => {
        result().pagination.showAll()
        await flushMicrotasks()
      })
    },
    async collapse() {
      await act(async () => {
        result().pagination.collapse()
      })
    },
  }
}

afterEach(async () => {
  while (mounted.length > 0) {
    const { root, host } = mounted.pop()!
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
  document.body.innerHTML = ''
})

describe('usePanelPagination', () => {
  it('порция 20 из 50 загруженных: «ещё» добавляет 20, затем остаток, «Свернуть» возвращает', async () => {
    const h = await mountPagination({ total: 50, loaded: 50 })
    let p = h.result().pagination
    expect(p.shown).toBe(20)
    expect(p.total).toBe(50)
    expect(p.moreCount).toBe(20)
    expect(p.canShowMore).toBe(true)
    expect(p.canShowAll).toBe(true)
    expect(p.canCollapse).toBe(false)
    expect(h.result().loadCalls).toBe(0)

    await h.showMore()
    p = h.result().pagination
    expect(p.shown).toBe(40)
    expect(p.moreCount).toBe(10)
    expect(p.canShowMore).toBe(true)
    expect(p.canShowAll).toBe(true)
    expect(p.canCollapse).toBe(false)

    await h.showMore()
    p = h.result().pagination
    expect(p.shown).toBe(50)
    expect(p.canShowMore).toBe(false)
    expect(p.canShowAll).toBe(false)
    expect(p.canCollapse).toBe(true)
    expect(h.result().loadCalls).toBe(0)

    await h.collapse()
    p = h.result().pagination
    expect(p.shown).toBe(20)
    expect(p.canCollapse).toBe(false)
    expect(p.moreCount).toBe(20)
  })

  it('догрузка страницы: «ещё 20» тянет одну страницу (20) и показывает +20', async () => {
    const h = await mountPagination({ total: 60, loaded: 20, load: 'add', pageSize: 20 })
    let p = h.result().pagination
    expect(p.shown).toBe(20)
    expect(p.moreCount).toBe(20)
    expect(p.total).toBe(60)
    expect(p.canShowMore).toBe(true)
    expect(p.canShowAll).toBe(true)

    await h.showMore()
    p = h.result().pagination
    const r = h.result()
    expect(r.loadCalls).toBe(1)
    expect(r.loaded).toBe(40)
    expect(p.shown).toBe(40)
    expect(p.moreCount).toBe(20)
    expect(p.total).toBe(60)
    expect(p.loading).toBe(false)
  })

  it('«ещё» догружает столько страниц, сколько нужно для порции (страница меньше порции)', async () => {
    const h = await mountPagination({ total: 60, loaded: 20, load: 'add', pageSize: 10 })
    await h.showMore()
    const r = h.result()
    expect(r.loadCalls).toBe(2) // 20 → 30 → 40
    expect(r.loaded).toBe(40)
    expect(r.pagination.shown).toBe(40)
    expect(r.pagination.moreCount).toBe(20)
  })

  it('«все TOTAL» догружает все страницы и раскрывает список', async () => {
    const h = await mountPagination({ total: 60, loaded: 20, load: 'add', pageSize: 20 })
    expect(h.result().pagination.canShowAll).toBe(true)

    await h.showAll()
    const r = h.result()
    expect(r.loadCalls).toBe(2)
    expect(r.loaded).toBe(60)
    expect(r.pagination.shown).toBe(60)
    expect(r.pagination.canShowMore).toBe(false)
    expect(r.pagination.canShowAll).toBe(false)
    expect(r.pagination.canCollapse).toBe(true)
    expect(r.pagination.loading).toBe(false)
  })

  it('без серверной пагинации видно только loaded; «все» есть и при остатке ≤ 20', async () => {
    const h = await mountPagination({ total: 50, loaded: 30 })
    let p = h.result().pagination
    expect(p.total).toBe(30)
    expect(p.moreCount).toBe(10)
    expect(p.canShowMore).toBe(true)
    // Новое правило: «все TOTAL» показывается рядом с «ещё» при любом остатке.
    expect(p.canShowAll).toBe(true)
    expect(h.result().loadCalls).toBe(0)

    await h.showMore()
    p = h.result().pagination
    expect(p.shown).toBe(30)
    expect(p.canShowMore).toBe(false)
    expect(p.canShowAll).toBe(false)
    expect(p.canCollapse).toBe(true)
    expect(h.result().loadCalls).toBe(0)
  })

  it('«все TOTAL» при остатке ≤ 20 раскрывает загруженное (клик «все»)', async () => {
    const h = await mountPagination({ total: 50, loaded: 30 })
    expect(h.result().pagination.canShowAll).toBe(true)

    await h.showAll()
    const p = h.result().pagination
    expect(p.shown).toBe(30)
    expect(p.canShowMore).toBe(false)
    expect(p.canCollapse).toBe(true)
    expect(h.result().loadCalls).toBe(0)
  })

  it('без серверной пагинации «все TOTAL» только раскрывает загруженное, без догрузок', async () => {
    const h = await mountPagination({ total: 50, loaded: 50 })
    const p = h.result().pagination
    expect(p.canShowAll).toBe(true)
    await h.showAll()
    const r = h.result()
    expect(r.pagination.shown).toBe(50)
    expect(r.pagination.canCollapse).toBe(true)
    expect(r.loadCalls).toBe(0)
  })

  it('resetKey сбрасывает видимую порцию к 20', async () => {
    const h = await mountPagination({ total: 50, loaded: 50, resetKey: 'all' })
    await h.showMore()
    expect(h.result().pagination.shown).toBe(40)

    await h.update({ resetKey: 'filter:a' })
    const p = h.result().pagination
    expect(p.shown).toBe(20)
    expect(p.moreCount).toBe(20)
  })

  it('loadPage, не меняющий loaded, не зацикливает и снимает loading', async () => {
    const h = await mountPagination({ total: 60, loaded: 20, load: 'stuck' })
    await h.showMore()
    let r = h.result()
    expect(r.loadCalls).toBe(1)
    expect(r.pagination.loading).toBe(false)
    expect(r.pagination.shown).toBe(20)

    await h.showAll()
    r = h.result()
    expect(r.loadCalls).toBe(2)
    expect(r.pagination.loading).toBe(false)
  })

  it('повторный клик во время загрузки игнорируется, loading снимается по завершении', async () => {
    const deferred: { resolve: (() => void) | null } = { resolve: null }
    const h = await mountPagination({
      total: 60,
      loaded: 20,
      load: 'deferred',
      pageSize: 20,
      deferred,
    })
    await act(async () => {
      h.result().pagination.showMore()
    })
    let r = h.result()
    expect(r.pagination.loading).toBe(true)
    expect(r.loadCalls).toBe(1)

    // Второй клик, пока страница в полёте, — no-op (страница не запрашивается заново).
    await act(async () => {
      r.pagination.showMore()
      await flushMicrotasks()
    })
    r = h.result()
    expect(r.loadCalls).toBe(1)
    expect(r.pagination.loading).toBe(true)

    await act(async () => {
      deferred.resolve?.()
      await flushMicrotasks()
    })
    r = h.result()
    expect(r.pagination.loading).toBe(false)
    expect(r.loaded).toBe(40)
    expect(r.pagination.shown).toBe(40)
  })

  it('пустой список: кнопок нет, итог ноль', async () => {
    const h = await mountPagination({ total: 0, loaded: 0 })
    const p = h.result().pagination
    expect(p.shown).toBe(20)
    expect(p.total).toBe(0)
    expect(p.moreCount).toBe(0)
    expect(p.canShowMore).toBe(false)
    expect(p.canShowAll).toBe(false)
    expect(p.canCollapse).toBe(false)
  })

  it('кастомная порция chunk', async () => {
    const h = await mountPagination({ total: 12, loaded: 12, chunk: 5 })
    let p = h.result().pagination
    expect(p.shown).toBe(5)
    expect(p.moreCount).toBe(5)
    expect(p.canShowAll).toBe(true)
    await h.showMore()
    p = h.result().pagination
    expect(p.shown).toBe(10)
    expect(p.moreCount).toBe(2)
    expect(p.canShowAll).toBe(true) // остаток 2 ≤ порции 5, «все» всё равно есть
    await h.showMore()
    p = h.result().pagination
    expect(p.shown).toBe(12)
    expect(p.canCollapse).toBe(true)
    await h.collapse()
    expect(h.result().pagination.shown).toBe(5)
  })
})
