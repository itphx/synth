import { useEffect, useState } from 'react'
import { Icon } from '@/components/icon/Icon'
import { PanelSectionEmpty } from './PanelSection'
import { PanelListFooter } from './PanelListFooter'
import { usePanelTabLoading } from './PanelTab'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { synthApi } from '@/lib/api/synthApi'
import type { SessionSecretPlaceholder } from '@/lib/api/security'
import { useI18n } from '@/lib/i18n'
import { useAuthStore } from '@/stores/authStore'
import { useSessionsStore } from '@/stores/sessionsStore'

export interface SessionSecretsSectionProps {
  /** Сессия контекста; `null` — панель открыта на выделенном проекте. */
  sessionId: string | null
  /** Число плейсхолдеров сессии — счётчик в шапке секции вкладки «Секреты». */
  onCountChange?: (count: number) => void
}

/** Причина отказа чтения: `403` — нет права на карту, остальное — сбой чтения. */
type LoadError = 'forbidden' | 'failed'

/**
 * Секреты сессии — блок вкладки «Секреты» правой панели (ADR-036, ADR-151).
 *
 * Маршрут отдаёт **адреса**, а не значения: `placeholders` с источником
 * (`vault` — ссылка на запись единого слоя секретов, `legacy` — значение в карте
 * сессии). Значения приходят только по явному «Показать значения»
 * (`?with_secrets=1`) и только legacy-записям: у vault-ссылок значения в
 * документе сессии нет — раскрытие живёт в разделе «Секреты» под своим правом.
 *
 * Блок виден всем (решение владельца), содержимое решает сервер: маски —
 * владелец сессии/ADMIN/AUDITOR, значения — владелец/ADMIN. Кнопку раскрытия
 * поэтому показываем только тем, кому сервер значения отдаст: иначе `AUDITOR`
 * нажимал бы её и получал `403`, который раньше молча проглатывался.
 */
export function SessionSecretsSection({ sessionId, onCountChange }: SessionSecretsSectionProps) {
  const { t } = useI18n()
  const [placeholders, setPlaceholders] = useState<SessionSecretPlaceholder[]>([])
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [revealed, setRevealed] = useState(false)
  const [error, setError] = useState<LoadError | null>(null)
  const pagination = usePanelPagination({
    total: placeholders.length,
    loaded: placeholders.length,
  })

  // Загрузка секции — общей полосой вкладки (хук безусловно, до early-return).
  usePanelTabLoading(!!sessionId && loading && placeholders.length === 0)

  // Счётчик секции (шапка вкладки) следует за числом плейсхолдеров.
  useEffect(() => {
    onCountChange?.(placeholders.length)
  }, [placeholders.length, onCountChange])

  const user = useAuthStore((s) => s.user)
  // Владелец сессии — из стора: DTO сессии snake_case (`user_id`/`owner_id`).
  const session = useSessionsStore((s) =>
    sessionId ? (s.sessions.find((item) => item.id === sessionId) ?? null) : null,
  )

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    setLoading(true)
    setError(null)
    synthApi
      .getSessionSecrets(sessionId, { withSecrets: revealed })
      .then((res) => {
        if (cancelled) return
        setPlaceholders(res.placeholders ?? [])
        setSecrets(res.secrets ?? {})
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // Ошибку не глотаем: иначе «нет доступа» выглядит как «секретов нет».
        setError((err as { status?: number } | null)?.status === 403 ? 'forbidden' : 'failed')
        setPlaceholders([])
        setSecrets({})
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, revealed])

  const ownerId = session?.user_id || session?.owner_id || null
  const canReveal = !!user && (user.roles.includes('ADMIN') || (!!ownerId && user.id === ownerId))
  // Кнопка нужна только когда есть что раскрывать: у vault-ссылок значения нет.
  const hasLegacy = placeholders.some((entry) => entry.source === 'legacy')

  if (!sessionId) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="secrets-session-requires-session">
        {t('secrets.session.requiresSession')}
      </p>
    )
  }

  if (error) {
    return (
      <div
        role="alert"
        data-testid="secrets-session-error"
        className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
      >
        {error === 'forbidden' ? t('secrets.session.forbidden') : t('secrets.session.loadFailed')}
      </div>
    )
  }

  if (loading && placeholders.length === 0) {
    return null
  }

  if (placeholders.length === 0) {
    return (
      <PanelSectionEmpty
        icon="shield-keyhole"
        title={t('secrets.session.empty')}
        hint={t('secrets.session.emptyHint')}
        testId="secrets-session-empty"
      />
    )
  }

  return (
    <div className="space-y-2 min-w-0" data-testid="secrets-session">
      {hasLegacy && canReveal && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setRevealed((value) => !value)}
            data-testid="secrets-session-reveal"
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
          >
            <Icon name={revealed ? 'eye-off' : 'eye'} className="size-3" />
            {revealed ? t('secrets.session.hideValues') : t('secrets.session.showValues')}
          </button>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        {placeholders.slice(0, pagination.shown).map((entry) => {
          const value = secrets[entry.placeholder]
          const fromVault = entry.source === 'vault'
          return (
            // Строка — на подложке `surface-inset`: карточку даёт `PanelSection`,
            // второй рамки внутри неё быть не должно.
            <div
              key={entry.placeholder}
              data-testid="secrets-session-row"
              data-placeholder={entry.placeholder}
              className="flex items-start justify-between gap-2 rounded-md bg-surface-inset px-2 py-1.5 text-xs"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="font-mono text-[0.6875rem] text-foreground break-all">
                  {entry.placeholder}
                </span>
                <span
                  className="shrink-0 rounded bg-interactive-hover px-1 text-[0.5625rem] uppercase tracking-wide text-muted-foreground"
                  title={
                    fromVault
                      ? t('secrets.session.vaultHint', {
                          scope: entry.scope ?? 'instance',
                          project: entry.projectId ? ` / ${entry.projectId}` : '',
                        })
                      : undefined
                  }
                >
                  {fromVault
                    ? t('secrets.session.sourceVault')
                    : t('secrets.session.sourceSession')}
                </span>
              </span>
              <span
                className={`font-mono text-[0.6875rem] break-all text-right ${
                  revealed && !fromVault ? 'text-foreground' : 'text-muted-foreground'
                }`}
                title={fromVault ? entry.secretId : undefined}
              >
                {fromVault ? t('secrets.session.inVault') : (value ?? '—')}
              </span>
            </div>
          )
        })}
      </div>
      <PanelListFooter pagination={pagination} testId="secrets-session" />
    </div>
  )
}
