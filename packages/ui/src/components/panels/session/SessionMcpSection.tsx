import type { McpServerEffective } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { PanelCard, type PanelCardBadge, type PanelCardField, type PanelCardTone } from '@/components/ui/PanelCard'
import { Toggle } from '@/components/ui/Toggle'
import { PanelSection } from '@/components/panels/PanelSection'

export interface SessionMcpSectionProps {
  servers: McpServerEffective[]
  loading: boolean
  isPending: (key: string) => boolean
  /** Точечный toggle сервера в сессии (ADR-071 §2.4). */
  onToggle: (server: McpServerEffective) => void
}

/** MCP-скоуп сессии (ADR-071 §2.4): эффективные серверы и их точечные переключатели. */
export function SessionMcpSection({ servers, loading, isPending, onToggle }: SessionMcpSectionProps) {
  const { t, locale } = useI18n()

  return (
    <PanelSection
      title={t('sessionSettings.mcp.title')}
      count={String(servers.length)}
      testId="session-mcp-section"
    >
      {loading && servers.length === 0 ? null : (
        <div className="flex min-w-0 flex-col gap-2" data-testid="session-mcp-list">
          <ul className="space-y-2">
            {servers.map((srv) => {
              const mcpTestId = `session-mcp-${srv.name}`
              const status = srv.status ?? (srv.enabled ? 'connected' : 'disabled')
              const statusTone: PanelCardTone =
                status === 'connected'
                  ? 'success'
                  : status === 'error' || status === 'circuit-open'
                    ? 'error'
                    : 'muted'
              const badges: PanelCardBadge[] = [
                {
                  label: t(`rightPanel.stats.mcpLevel.${srv.level}`),
                  tone: 'muted',
                  testId: `${mcpTestId}-level`,
                },
              ]
              if (srv.source === 'server') {
                badges.push({
                  label: t('sessionSettings.mcp.source.server'),
                  tone: 'primary',
                  testId: `${mcpTestId}-source`,
                })
              }
              badges.push({
                label: t(`rightPanel.stats.mcpStatus.${status}`),
                tone: statusTone,
                testId: `${mcpTestId}-status`,
                title: !srv.enabled && srv.reason
                  ? t(`rightPanel.stats.mcpReason.${srv.reason}`)
                  : undefined,
              })
              // Автор/время записи и подключения — в «Подробностях» карточки.
              const detailFields: PanelCardField[] = []
              if (srv.author) {
                detailFields.push({
                  label: t('mcp.field.author'),
                  value: srv.author.username ?? srv.author.userId,
                })
              }
              if (srv.connectedAt) {
                detailFields.push({
                  label: t('mcp.field.connectedAt'),
                  value: formatDateTime(srv.connectedAt, locale),
                })
              }
              if (srv.createdAt) {
                detailFields.push({
                  label: t('mcp.field.createdAt'),
                  value: formatDateTime(srv.createdAt, locale),
                })
              }
              const hasDetails = Boolean(srv.description) || detailFields.length > 0
              return (
                <PanelCard
                  key={srv.name}
                  testId={mcpTestId}
                  title={srv.name}
                  badges={badges}
                  aside={
                    <label className="flex items-center gap-1">
                      <Toggle
                        enabled={srv.enabled}
                        onToggle={() => onToggle(srv)}
                        disabled={srv.reason === 'system_disabled' || srv.reason === 'project_disabled'}
                        pending={isPending(`mcp:${srv.name}`)}
                        ariaLabel={srv.enabled ? t('mcp.disable') : t('mcp.enable')}
                      />
                    </label>
                  }
                  error={srv.error}
                  details={hasDetails ? {
                    testId: `${mcpTestId}-details`,
                    ...(detailFields.length > 0 ? { fields: detailFields } : {}),
                    ...(srv.description
                      ? { content: <span className="text-xs">{srv.description}</span> }
                      : {}),
                  } : undefined}
                />
              )
            })}
          </ul>
        </div>
      )}
    </PanelSection>
  )
}
