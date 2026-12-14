import React, { useCallback, useEffect, useState } from 'react'
import {
  synthApi,
  type MemoryProvidersResponse,
  type SessionMemoryResponse,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { PanelTab } from './PanelTab'
import { Section, statusOf } from './memory/shared'
import { MemoryProviderStatusSection } from './memory/MemoryProviderStatusSection'
import { MemoryProviderDisabledSection } from './memory/MemoryProviderDisabledSection'
import { MemoryProviderActions } from './memory/MemoryProviderActions'
import { MemoryProviderStatsSection } from './memory/MemoryProviderStats'
import { MemoryFactsSection } from './memory/MemoryFactsSection'
import { MemoryIndexesSection } from './memory/MemoryIndexesSection'
import { MemoryAutomationSection } from './memory/MemoryAutomationSection'
import { MemoryLastContextSection } from './memory/MemoryLastContextSection'

/**
 * ADR-107 / ADR-160: вкладка «Память» правой панели.
 *
 * Три состояния (ADR-160 §UI):
 * 1. на инстансе нет активных провайдеров памяти → «память недоступна» +
 *    переход в настройки «Плагины»;
 * 2. провайдеры есть, но в проекте не подключены (или выбранный провайдер не
 *    установлен — `missing`) → селектор провайдера + «Подключить»
 *    (`PUT /projects/:id { memory: { provider } }`);
 * 3. провайдер подключён → статус/готовность, действия (отключить, очистить
 *    данные), факты/recall последнего хода, индексы, статистика провайдера и
 *    список фактов со скоупами/тегами и правкой видимости.
 *
 * Сессия без проекта видит только `instance`-скоуп (факты и индексы инстанса),
 * проектных действий нет (ADR-160 Q2).
 *
 * Секции вынесены в `./memory/*` (файл-оркестратор держим компактным).
 */
export const MemoryTab: React.FC = () => {
  const { t } = useI18n()

  const [data, setData] = useState<SessionMemoryResponse | null>(null)
  const [providersInfo, setProvidersInfo] = useState<MemoryProvidersResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  // Активная сессия — как в «Статистике» (активный center-tab).
  const activeTabId = useUIStore((s) => s.activeCenterTabId)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeTab = centerTabs.find((tab) => tab.id === activeTabId)
  const sessionId = activeTab?.data?.sessionId

  const user = useAuthStore((s) => s.user)
  const isAdmin = !!user?.roles?.some((role) => role === 'ADMIN')
  const setSettingsPage = useUIStore((s) => s.setSettingsPage)
  const setSettingsDialogOpen = useUIStore((s) => s.setSettingsDialogOpen)

  const load = useCallback(async () => {
    if (!sessionId) {
      setData(null)
      setProvidersInfo(null)
      setError(null)
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const [memory, providers] = await Promise.all([
        synthApi.getSessionMemory(sessionId),
        Promise.resolve()
          .then(() => synthApi.getMemoryProviders())
          .catch(() => null),
      ])
      setData(memory)
      setProvidersInfo(providers)
    } catch (err) {
      setData(null)
      setError(
        statusOf(err) === 503
          ? t('rightPanel.memory.unavailable')
          : t('rightPanel.memory.error', {
              error: err instanceof Error ? err.message : t('common.error'),
            }),
      )
    } finally {
      setLoading(false)
    }
  }, [sessionId, t])

  useEffect(() => {
    void load()
  }, [load])

  /** Перечитать состояние сессии и обновить статистику/факты секций. */
  const reloadAll = useCallback(async (): Promise<void> => {
    await load()
    setReloadTick((value) => value + 1)
  }, [load])

  if (!sessionId) {
    return (
      <PanelTab>
        <div className="py-2 text-center text-sm text-muted-foreground">
          {t('rightPanel.memory.noSession')}
        </div>
      </PanelTab>
    )
  }

  const providers = providersInfo?.providers ?? []
  const noProviders = providersInfo !== null && providers.length === 0
  const providerName = data?.provider?.name ?? null
  const providerActive = data?.provider?.active === true
  const providerMissing = data?.provider?.missing === true
  const projectId = data?.scope?.projectId
  const hasProject = !!projectId
  const isRemote = hasProject && projectId!.startsWith('remote:')
  const connected = !!data && !noProviders && providerActive && !!providerName
  const projectProvider = data?.projectMemory?.provider ?? null
  const missingName = providerMissing
    ? (projectProvider ?? providerName ?? null)
    : projectProvider && (providersInfo?.missing ?? []).includes(projectProvider)
      ? projectProvider
      : null
  const providerMeta = providers.find((provider) => provider.name === providerName)

  const indexes = data?.indexes ?? {
    total: 0,
    project: 0,
    instance: 0,
    ready: 0,
    building: 0,
    failed: 0,
    items: [],
  }
  const factsActive = data?.facts?.active ?? 0

  const openPluginsSettings = (): void => {
    setSettingsPage('plugins')
    setSettingsDialogOpen(true)
  }

  return (
    <PanelTab>
      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive min-w-0"
        >
          <span className="min-w-0 break-words">{error}</span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void load()}
            data-testid="memory-retry"
          >
            <Icon name="refresh" className="size-3.5" />
            {t('rightPanel.memory.retry')}
          </Button>
        </div>
      )}

      {loading && !data && (
        <div
          role="status"
          aria-live="polite"
          data-testid="memory-loading"
          className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground"
        >
          <Icon name="refresh" className="size-3.5 animate-spin" />
          {t('rightPanel.memory.loading')}
        </div>
      )}

      {data && noProviders && (
        <div
          data-testid="memory-no-providers"
          className="space-y-2 rounded-lg border border-border bg-card p-3"
        >
          <div className="text-xs font-medium text-foreground">
            {t('rightPanel.memory.noProviders.title')}
          </div>
          <p className="text-[0.6875rem] text-muted-foreground break-words">
            {t('rightPanel.memory.noProviders.hint')}
          </p>
          <Button
            variant="outline"
            size="sm"
            data-testid="memory-open-plugins-settings"
            onClick={openPluginsSettings}
          >
            <Icon name="plug" className="size-3.5" />
            {t('rightPanel.memory.noProviders.openSettings')}
          </Button>
        </div>
      )}

      {data && !noProviders && connected && (
        <>
          <MemoryProviderStatusSection data={data} providerMeta={providerMeta} />

          {!hasProject && (
            <div
              data-testid="memory-no-project-notice"
              className="rounded-lg bg-muted p-2 text-[0.6875rem] text-muted-foreground break-words"
            >
              {t('rightPanel.memory.noProjectNotice')}
            </div>
          )}
          {isRemote && (
            <div
              data-testid="memory-remote-notice"
              className="rounded-lg bg-muted p-2 text-[0.6875rem] text-muted-foreground break-words"
            >
              {t('rightPanel.memory.remoteNotice')}
            </div>
          )}

          {(projectId || isAdmin) && (
            <MemoryProviderActions
              providerName={providerName as string}
              projectId={projectId}
              isAdmin={isAdmin}
              onChanged={reloadAll}
            />
          )}

          <MemoryLastContextSection lastContext={data.lastContext ?? null} />

          {!isRemote && (
            <MemoryProviderStatsSection
              providerName={providerName as string}
              projectId={projectId}
              reloadKey={reloadTick}
            />
          )}

          <MemoryFactsSection
            providerName={providerName as string}
            projectId={projectId}
            isAdmin={isAdmin}
            remote={isRemote}
            reloadKey={reloadTick}
            onMutated={() => {
              setReloadTick((value) => value + 1)
            }}
          />

          <MemoryIndexesSection
            indexes={indexes}
            factsActive={factsActive}
            projectId={projectId}
            isAdmin={isAdmin}
            onReload={reloadAll}
          />

          <MemoryAutomationSection
            projectId={projectId}
            sessionId={sessionId}
            isAdmin={isAdmin}
          />

          {indexes.failed > 0 && (
            <Section title={t('rightPanel.memory.hints')}>
              <p
                data-testid="memory-hint-failed-indexes"
                className="text-xs text-status-warning break-words"
              >
                {t('rightPanel.memory.hint.failedIndexes')}
              </p>
            </Section>
          )}
        </>
      )}

      {data && !noProviders && !connected && (
        <>
          <MemoryProviderStatusSection data={data} providerMeta={providerMeta} />
          <MemoryProviderDisabledSection
            providers={providers}
            missing={missingName}
            projectId={projectId}
            hasProject={hasProject}
            initialProvider={projectProvider ?? providerName}
            onConnected={reloadAll}
          />
        </>
      )}
    </PanelTab>
  )
}
