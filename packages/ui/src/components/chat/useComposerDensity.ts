import { useLayoutEffect, useRef, useState } from 'react'
import {
  measureToolbarContent,
  nextComposerDensity,
  type ComposerDensity,
} from '@/lib/composerDensity'

/**
 * PROP-165: ступень компактности тулбара композера по фактическому замеру
 * (естественная ширина содержимого против доступной с запасом). Реагирует на
 * изменение ширины (ResizeObserver на тулбар и его потомков), поэтому работает
 * в любой раскладке и при любом масштабе интерфейса: длинное имя модели/агента
 * не помещается и в «широкой» колонке, а uiScale меняет rem-размеры, не px.
 */
export function useComposerDensity(): {
  density: ComposerDensity
  toolbarRef: React.RefObject<HTMLDivElement | null>
} {
  const [density, setDensity] = useState<ComposerDensity>('normal')
  const contentByLevelRef = useRef<Partial<Record<ComposerDensity, number>>>({})
  const toolbarRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const el = toolbarRef.current
    if (!el) return
    const measure = () => {
      const contentW = measureToolbarContent(el)
      const availW = el.clientWidth
      contentByLevelRef.current[density] = contentW
      const next = nextComposerDensity(density, contentW, availW, contentByLevelRef.current)
      if (next !== density) setDensity(next)
    }
    measure()
    // jsdom (тесты) может не иметь ResizeObserver — фоллбек на resize окна.
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    for (const node of Array.from(el.querySelectorAll('*'))) ro.observe(node)
    return () => ro.disconnect()
  }, [density])

  return { density, toolbarRef }
}
