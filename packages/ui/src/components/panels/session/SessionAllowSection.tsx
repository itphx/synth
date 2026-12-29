// Значение (`findPermissionRuleMeta`) — только через subpath: корень пакета
// реэкспортирует `config/` (`node:fs`/`node:os`) и ломает браузерный бандл
// (гейт — `lib/shared-root-imports.test.ts`).
import { findPermissionRuleMeta } from '@itphx/synth-shared/types'
import type { PermissionRuleMeta } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { confirm } from '@/lib/confirm'
import { getToolDisplayName } from '@/lib/toolIcons'
import { formatDateTime } from '@/lib/formatDate'
import { synthApi, type SessionData } from '@/lib/api/synthApi'
import type { PanelSettingSave } from '@/hooks/usePanelSettingSave'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { PanelCard } from '@/components/ui/PanelCard'
import { PanelSection, PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelListFooter } from '@/components/panels/PanelListFooter'

export interface SessionAllowSectionProps {
  session: SessionData
  sessionId: string | undefined
  /** Единый шаг сохранения вкладки: pending по ключу, тосты, откат. */
  run: PanelSettingSave['run']
  isPending: (key: string) => boolean
  /** Архивная сессия — read-only: удаление правил недоступно. */
  readOnly?: boolean
}

/**
 * Сессионные одобрения (ADR-029): allow-правила, добавленные при «Разрешить в сессии».
 * Правило может быть строкой ('allow' — весь тул) или объектом { путь: 'allow' }
 * (конкретный путь). Панель показывает «тул: путь» для объектных правил.
 */
export function SessionAllowSection({ session, sessionId, run, isPending, readOnly = false }: SessionAllowSectionProps) {
  const { t, locale } = useI18n()
  const sessionPermission = session?.settings.permission as { rules?: Record<string, string | Record<string, string>>; askTimeoutMs?: number } | undefined
  const sessionAllowRules = sessionPermission?.rules
    ? Object.entries(sessionPermission.rules).flatMap(([tool, value]) => {
        const toolLabel = getToolDisplayName(tool)
        if (typeof value === 'string') {
          if (value !== 'allow') return []
          const label = tool === 'execute_shell'
            ? t('sessionSettings.allow.shellAll')
            : toolLabel
          return [{ label, tool, path: undefined as string | undefined }]
        }
        if (value && typeof value === 'object') {
          return Object.entries(value as Record<string, string>)
            .filter(([, a]) => a === 'allow')
            .map(([key]) => ({
              label: tool === 'execute_shell'
                ? t('sessionSettings.allow.shellPattern', { pattern: key })
                : `${toolLabel}: ${key}`,
              tool,
              path: key,
            }))
        }
        return []
      })
    : []

  const pagination = usePanelPagination({
    total: sessionAllowRules.length,
    loaded: sessionAllowRules.length,
  })

  const handleRemoveAllowRule = async (rule: { tool: string; path?: string; label: string }) => {
    if (!sessionId || !session || readOnly) return
    const ok = await confirm({
      title: t('sessionSettings.allow.removeConfirmTitle'),
      message: t('sessionSettings.allow.removeConfirmMessage', { rule: rule.label }),
      variant: 'danger',
    })
    if (!ok) return
    const rules = { ...(sessionPermission?.rules ?? {}) }
    if (rule.path !== undefined) {
      const obj = { ...(rules[rule.tool] as Record<string, string> | undefined ?? {}) }
      delete obj[rule.path]
      if (Object.keys(obj).length === 0) delete rules[rule.tool]
      else rules[rule.tool] = obj
    } else {
      delete rules[rule.tool]
    }
    const nextPermission = { ...(sessionPermission ?? {}), rules }
    await run({
      key: `permission:${rule.tool}:${rule.path ?? ''}`,
      run: () => synthApi.updateSession(sessionId, {
        settings: { ...session.settings, permission: nextPermission },
      }),
      onSuccess: (updated) => useSessionsStore.getState().upsertSession(updated),
    })
  }

  return (
    <PanelSection
      title={t('sessionSettings.allow.title')}
      count={String(sessionAllowRules.length)}
      testId="session-allow-section"
    >
      {sessionAllowRules.length === 0 ? (
        <PanelSectionEmpty
          icon="shield-check"
          title={t('sessionSettings.allow.empty')}
          hint={t('sessionSettings.allow.hint')}
          testId="session-allow-empty"
        />
      ) : (
        <ul className="space-y-2" data-testid="session-allow-list">
          {sessionAllowRules.slice(0, pagination.shown).map((rule, index) => {
            const ruleTestId = `session-allow-${rule.tool}${rule.path !== undefined ? `-${rule.path}` : ''}`
            // ADR-029: автор/время выдачи — из `settings.permissionRuleMeta`;
            // у старых правил записи нет — показываем «—».
            const meta = findPermissionRuleMeta(
              (session.settings.permissionRuleMeta as PermissionRuleMeta[] | undefined),
              rule.tool,
              rule.path,
            )
            return (
              <PanelCard
                key={`${rule.tool}:${rule.path ?? ''}:${index}`}
                testId={ruleTestId}
                title={<span className="font-mono text-xs">{rule.label}</span>}
                details={{
                  testId: `${ruleTestId}-details`,
                  fields: [
                    {
                      label: t('sessionSettings.allow.field.by'),
                      value: meta?.by || '—',
                      testId: `${ruleTestId}-by`,
                    },
                    {
                      label: t('sessionSettings.allow.field.at'),
                      value: meta?.at ? formatDateTime(meta.at, locale) : '—',
                      testId: `${ruleTestId}-at`,
                    },
                    {
                      label: t('sessionSettings.allow.field.tool'),
                      value: rule.tool,
                      mono: true,
                      testId: `${ruleTestId}-tool`,
                    },
                    {
                      label: t('sessionSettings.allow.field.path'),
                      value: rule.path ?? '—',
                      mono: true,
                      testId: `${ruleTestId}-path`,
                    },
                  ],
                }}
                actions={[
                  {
                    key: 'remove',
                    icon: 'delete-bin',
                    label: t('sessionSettings.allow.remove'),
                    destructive: true,
                    onClick: () => void handleRemoveAllowRule(rule),
                    disabled: readOnly || isPending(`permission:${rule.tool}:${rule.path ?? ''}`),
                  },
                ]}
              />
            )
          })}
        </ul>
      )}
      <PanelListFooter pagination={pagination} testId="session-allow" />
    </PanelSection>
  )
}
