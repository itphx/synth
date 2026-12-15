import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { PanelLoadingBar } from '@/components/ui/PanelLoadingBar'
import { PANEL_LOADING_DELAY_MS, useDelayedFlag } from '@/hooks/useDelayedFlag'

export { PANEL_LOADING_DELAY_MS }

/**
 * Реестр активных загрузок внутри вкладки: вложенные секции сообщают о своей
 * загрузке, чтобы общая полоса `PanelTab` показывала её, не добавляя строку
 * «Загрузка…» в поток и не сдвигая контент.
 */
export interface PanelTabLoadingRegistry {
  set: (id: symbol, loading: boolean) => void
}

export const PanelTabLoadingContext = createContext<PanelTabLoadingRegistry | null>(null)

/**
 * Сообщить каркасу вкладки о загрузке вложенной секции.
 *
 * Вызывать безусловно (до любых early-return). Вне `PanelTab` — no-op.
 * При размонтировании секция снимает свою отметку.
 */
export function usePanelTabLoading(loading: boolean): void {
  const registry = useContext(PanelTabLoadingContext)
  const id = useMemo(() => Symbol('panel-tab-loading'), [])

  useEffect(() => {
    if (!registry) return
    registry.set(id, loading)
    return () => registry.set(id, false)
  }, [registry, id, loading])
}

export interface PanelTabProps {
  children?: ReactNode
  footer?: ReactNode
  /** Корневая загрузка вкладки: включает отложенную полосу у верхней кромки. */
  loading?: boolean
}

/**
 * Каркас вкладки правой панели: собственный вертикальный скролл + фиксированный футер.
 * Скролл живёт во вкладке (внешний скролл RightPanel отключён) — см. packages/ui/AGENTS.md.
 *
 * Индикатор загрузки — абсолютная полоса у верхней кромки (`PanelLoadingBar`),
 * вне потока: появление/исчезновение полосы не сдвигает содержимое вкладки.
 */
export function PanelTab({ children, footer, loading = false }: PanelTabProps) {
  const registryRef = useRef<Map<symbol, boolean>>(new Map())
  const [registryActive, setRegistryActive] = useState(false)

  const setLoading = useCallback((id: symbol, value: boolean) => {
    const registry = registryRef.current
    if (value) registry.set(id, true)
    else registry.delete(id)
    setRegistryActive(registry.size > 0)
  }, [])

  const contextValue = useMemo<PanelTabLoadingRegistry>(() => ({ set: setLoading }), [setLoading])

  const active = loading || registryActive
  const showBar = useDelayedFlag(active, PANEL_LOADING_DELAY_MS)

  return (
    <PanelTabLoadingContext.Provider value={contextValue}>
      <div className="relative flex flex-col h-full">
        {showBar && <PanelLoadingBar />}
        <div
          className="flex-1 min-h-0 overflow-y-auto p-3 space-y-4"
          data-testid="panel-tab-body"
          aria-busy={active || undefined}
        >
          {children}
        </div>
        {footer !== undefined && (
          <div
            className="shrink-0 border-t border-border p-3 space-y-2"
            data-testid="panel-tab-footer"
          >
            {footer}
          </div>
        )}
      </div>
    </PanelTabLoadingContext.Provider>
  )
}
