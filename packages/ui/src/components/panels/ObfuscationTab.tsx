import { useEffect, useState } from 'react'
import { Icon } from '@/components/icon/Icon'
import { synthApi } from '@/lib/api/synthApi'
import type { SessionSecretPlaceholder } from '@/lib/api/security'
import { PanelTab } from './PanelTab'

interface ObfuscationTabProps {
  sessionId: string
}

/**
 * Вкладка «Словарь обфускации» (ADR-036): плейсхолдеры `⟦SYNTH_SECRET_N⟧` сессии
 * и их источник.
 *
 * PROP-145 (закрытие долга): маршрут отдаёт **адреса**, а не значения —
 * `placeholders` с источником (`vault` — ссылка на запись единого слоя секретов,
 * `legacy` — значение в карте сессии). Значения приходят только по явному
 * «Показать значения» (`?with_secrets=1`) и только legacy-записям: у
 * vault-ссылок значения в документе сессии нет — раскрытие живёт в разделе
 * «Секреты» под своим правом.
 *
 * Доступна только ADMIN/AUDITOR (права проверяются в RightPanel).
 *
 * PROP-145: файл/компонент называется `ObfuscationTab` — имя «секреты» занимает
 * вкладка правой панели `SecretsTab` (секреты проекта, `components/vault/*`).
 */
export function ObfuscationTab({ sessionId }: ObfuscationTabProps) {
  const [placeholders, setPlaceholders] = useState<SessionSecretPlaceholder[]>([])
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [revealed, setRevealed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    synthApi
      .getSessionSecrets(sessionId, { withSecrets: revealed })
      .then((res) => {
        if (cancelled) return
        setPlaceholders(res.placeholders ?? [])
        setSecrets(res.secrets ?? {})
      })
      .catch(() => {
        // Эндпоинт может быть не готов — показываем пустое состояние
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, revealed])

  if (loading && placeholders.length === 0) {
    return (
      <PanelTab>
        <div className="flex items-center justify-center h-full text-xs text-muted-foreground">...</div>
      </PanelTab>
    )
  }

  if (placeholders.length === 0) {
    return (
      <PanelTab>
        <div className="flex flex-col items-center justify-center h-full gap-2 text-center">
          <Icon name="shield-keyhole" className="h-6 w-6 text-muted-foreground" />
          <p className="text-xs text-muted-foreground">Секретов в этой сессии нет</p>
        </div>
      </PanelTab>
    )
  }

  return (
    <PanelTab>
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
            Карта обфускации
          </span>
          <button
            onClick={() => setRevealed(!revealed)}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[0.6875rem] text-muted-foreground hover:text-foreground hover:bg-interactive-hover transition-colors"
          >
            <Icon name={revealed ? 'eye-off' : 'eye'} className="size-3" />
            {revealed ? 'Скрыть значения' : 'Показать значения'}
          </button>
        </div>
        <div className="flex flex-col gap-1.5">
          {placeholders.map((entry) => {
            const value = secrets[entry.placeholder]
            const fromVault = entry.source === 'vault'
            return (
              <div
                key={entry.placeholder}
                className="flex items-start justify-between gap-2 rounded-lg border border-border/50 bg-card px-2 py-1.5 text-xs"
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="font-mono text-[0.6875rem] text-foreground break-all">
                    {entry.placeholder}
                  </span>
                  <span
                    className="shrink-0 rounded px-1 text-[0.5625rem] uppercase tracking-wide text-muted-foreground bg-interactive-hover"
                    title={
                      fromVault
                        ? `Значение — в хранилище секретов (${entry.scope ?? 'instance'}${entry.projectId ? ` / ${entry.projectId}` : ''})`
                        : 'Значение — в карте обфускации сессии (legacy)'
                    }
                  >
                    {fromVault ? 'vault' : 'сессия'}
                  </span>
                </span>
                <span
                  className={`font-mono text-[0.6875rem] break-all text-right ${
                    revealed && !fromVault ? 'text-foreground' : 'text-muted-foreground'
                  }`}
                  title={fromVault ? entry.secretId : undefined}
                >
                  {fromVault ? 'в vault' : value ?? '—'}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    </PanelTab>
  )
}
