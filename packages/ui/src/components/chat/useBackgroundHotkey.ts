// ADR-111 §detach: горячая клавиша `mod+b` (`Ctrl+B`/`Cmd+B`) — перевести все
// идущие блокирующие прогоны активной сессии в фон. Слушатель на `window`,
// снимается на размонтировании (PROP-167, шаг 0 — общий matcher).

import { useEffect, useRef } from 'react'
import { moveSessionToBackground } from '@/lib/backgroundDetach'
import { isEditableEventTarget, matchShortcut } from '@/lib/shortcuts'

/**
 * Глобальный `mod+b` в чате.
 *
 * Активна только пока сессия стримит (`enabled`). Не срабатывает при
 * автоповторе (`e.repeat`), во время IME-композиции (`e.isComposing`) и когда
 * фокус в поле ввода: из композера чата (`[data-chat-input="true"]`) — можно,
 * из чужих полей (настройки, поиск, переименования) и `contenteditable` — нет.
 */
export function useBackgroundHotkey(sessionId: string, enabled: boolean): void {
  const inFlight = useRef(false)

  useEffect(() => {
    if (!enabled || !sessionId) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (!matchShortcut(event, 'mod+b')) return
      const target =
        event.target instanceof Element ? event.target : document.activeElement
      if (isEditableEventTarget(target)) {
        const el = target as HTMLElement | null
        // Композер чата — разрешённое поле; contenteditable — всегда мимо.
        const isChatInput =
          el !== null &&
          el.isContentEditable !== true &&
          typeof el.closest === 'function' &&
          el.closest('[data-chat-input="true"]') !== null
        if (!isChatInput) return
      }
      if (inFlight.current) return

      event.preventDefault()
      inFlight.current = true
      void moveSessionToBackground(sessionId).finally(() => {
        inFlight.current = false
      })
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionId, enabled])
}
