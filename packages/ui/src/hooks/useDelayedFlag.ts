import { useEffect, useState } from 'react'

/**
 * Задержка показа индикатора загрузки, мс.
 *
 * Быстрые ответы (кэш, локальный API) не должны мигать полосой — индикатор
 * появляется только если загрузка длится дольше задержки.
 */
export const PANEL_LOADING_DELAY_MS = 150

/**
 * Отложенный булев флаг: `true` показывается не раньше `delayMs` после
 * установки `flag === true`; `flag === false` снимает его немедленно.
 *
 * Таймер очищается при размонтировании и при снятии флага.
 */
export function useDelayedFlag(flag: boolean, delayMs = PANEL_LOADING_DELAY_MS): boolean {
  const [elapsed, setElapsed] = useState(false)

  useEffect(() => {
    if (!flag) {
      setElapsed(false)
      return
    }
    const timer = setTimeout(() => setElapsed(true), delayMs)
    return () => clearTimeout(timer)
  }, [flag, delayMs])

  return flag && elapsed
}
