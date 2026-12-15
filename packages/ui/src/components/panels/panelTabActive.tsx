import { createContext, useContext, type ReactNode } from 'react'

/**
 * Признак «вкладка правой панели видима».
 *
 * Посещённые вкладки не размонтируются при переключении (см. `RightPanel`),
 * поэтому фоновый опрос внутри вкладки должен уметь приостановиться, пока она
 * скрыта. По умолчанию (вне провайдера, например в изолированных тестах)
 * считается, что вкладка видима.
 */
const PanelTabActiveContext = createContext<boolean>(true)

export function PanelTabActiveProvider({
  active,
  children,
}: {
  active: boolean
  children: ReactNode
}) {
  return <PanelTabActiveContext.Provider value={active}>{children}</PanelTabActiveContext.Provider>
}

export function usePanelTabActive(): boolean {
  return useContext(PanelTabActiveContext)
}
