// Предупреждение о доле описаний инструментов в контекстном окне.
//
// Если суммарные токены описаний инструментов (`tools` + `mcp.tools` +
// `plugin.tools`) превышают 20% окна модели — показываем предупреждение в
// «Составе промпта» и один раз на эпизод — стандартный тост (по образцу
// `useContextWindowWarning`): дедуп по сессии в sessionStorage + модульный
// набор, тост несёт `sessionId`.

import { useEffect } from 'react'
import { useNotification } from '@/hooks/useNotification'
import { useI18n } from '@/lib/i18n'

/** Порог доли описаний инструментов в контекстном окне, % (строго больше). */
export const TOOLS_PROMPT_WARN_PERCENT = 20

/** Ключи, по которым тост уже показан (страховка, если sessionStorage недоступен). */
const warnedKeys = new Set<string>()

/** Ключ дедупликации переживает перезагрузку вкладки (sessionStorage). */
function warningKey(sessionId: string): string {
  return `tools-prompt-warn:${sessionId}`
}

function readWarningFlag(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) !== null
  } catch {
    return false
  }
}

function writeWarningFlag(key: string): void {
  try {
    window.sessionStorage.setItem(key, '1')
  } catch {
    // storage недоступен (приватный режим/политика) — держит `warnedKeys`.
  }
}

/**
 * Тост «описания инструментов занимают >20% контекстного окна».
 *
 * Один тост на эпизод: пока условие выполняется, повторные рендеры/рост доли
 * не дублируют уведомление; при падении доли ниже порога ключ снимается —
 * следующий реальный рост предупреждает снова.
 */
export function useToolsPromptWarning(
  sessionId: string | undefined,
  toolsTokens: number,
  windowTokens: number,
  ready = true,
): void {
  const { notify } = useNotification()
  const { t } = useI18n()
  const over = windowTokens > 0
    && toolsTokens > 0
    && toolsTokens / windowTokens > TOOLS_PROMPT_WARN_PERCENT / 100
  const percent = windowTokens > 0 ? Math.round((toolsTokens / windowTokens) * 100) : 0

  useEffect(() => {
    if (!sessionId || !ready) return
    const key = warningKey(sessionId)
    if (!over) {
      try {
        window.sessionStorage.removeItem(key)
      } catch {
        // storage недоступен — модульный набор переживёт.
      }
      warnedKeys.delete(key)
      return
    }
    if (warnedKeys.has(key) || readWarningFlag(key)) return
    warnedKeys.add(key)
    writeWarningFlag(key)
    notify({
      text: t('chat.context.toolsWarning', { percent }),
      type: 'warning',
      category: 'queue',
      sessionId,
    })
  }, [sessionId, over, percent, ready, notify, t])
}

/** Сброс дедупликации тостов — только для тестов. */
export function resetToolsPromptWarningState(): void {
  warnedKeys.clear()
}
