import React, { useCallback, useEffect, useState } from 'react'
import {
  synthApi,
  type MemoryProvidersResponse,
  type SessionMemoryResponse,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'
import { useMemoryStore } from '@/stores/memoryStore'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { PanelSection } from './PanelSection'
import { PanelTab } from './PanelTab'
import { isNetworkError } from '@/lib/api/errors'
import { statusOf } from './memory/shared'
import { MemoryProviderStatusSection } from './memory/MemoryProviderStatusSection'
import { MemoryFactsSection } from './memory/MemoryFactsSection'
import { MemoryIndexesSection } from './memory/MemoryIndexesSection'
import { MemoryAutomationSection } from './memory/MemoryAutomationSection'

/**
 * ADR-107 / ADR-160: вкладка «Память» правой панели.
 *
 * Три состояния (ADR-160 §UI):
 * 1. на инстансе нет активных провайдеров памяти → «память недоступна» +
 *    переход в настройки «Плагины»;
 * 2. провайдеры есть, но в проекте не подключены (или выбранный провайдер не
 *    установлен — `missing`) → статус с селектором провайдера и «Включить»
 *    (`PUT /projects/:id { memory: { provider } }`);
 * 3. провайдер подключён → список фактов со скоупами/тегами и правкой
 *    видимости, индексы, автоматизация и статус с управлением провайдером
 *    проекта.
 *
 * Секция «Статус» рендерится всегда (и в подключённом, и в неподключённом
 * состоянии) в самом низу вкладки: бейджи/строки + селектор провайдера и
 * «Включить»/«Выключить»/«Сменить провайдера» с подтверждением.
 *
 * Действия провайдера с данными («Очистить данные», «Очистить данные
 * инстанса») — только в админ-разделе «Настройки → Память» (`MemorySettings`,
 * `settings/MemoryProviderActions.tsx`): во вкладке их нет намеренно — смена и
 * выключение провайдера данные не удаляют.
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
  // Событие шины `memory.updated` (ADR-107, инвариант 27): счётчик растёт —
  // перечитываем срез сессии и все секции вкладки.
  const memoryRevision = useMemoryStore((s) => s.revision)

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
          : isNetworkError(err)
            ? t('rightPanel.memory.timeout')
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

  /**
   * Память изменилась в другом клиенте/агентом (`memory.updated`, инвариант 27):
   * перечитываем срез сессии и секции. Первый рендер пропускаем
   * (`revision === 0`) — начальную загрузку делает эффект выше.
   */
  useEffect(() => {
    if (!memoryRevision) return
    void reloadAll()
  }, [memoryRevision, reloadAll])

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
  const projectId = data?.scope?.projectId
  const hasProject = !!projectId
  const isRemote = hasProject && projectId!.startsWith('remote:')
  const connected = !!data && !noProviders && providerActive && !!providerName
  const providerMeta = providers.find((provider) => provider.name === providerName)
  const providersMissing = providersInfo?.missing ?? []

  const indexes = data?.indexes ?? {
    total: 0,
    project: 0,
    instance: 0,
    ready: 0,
    building: 0,
    failed: 0,
    items: [],
  }

  const openPluginsSettings = (): void => {
    setSettingsPage('plugins')
    setSettingsDialogOpen(true)
  }

  return (
    <PanelTab loading={loading && !data}>
      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words min-w-0"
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

      {data && !noProviders && (
        <>
          {connected && (
            /* Факты — первая секция: фильтры области/промпта/статуса сверху. */
            <MemoryFactsSection
              providerName={providerName as string}
              projectId={projectId}
              promptFactIds={data.lastContext?.facts?.factIds}
              isAdmin={isAdmin}
              remote={isRemote}
              reloadKey={reloadTick}
              onMutated={() => {
                setReloadTick((value) => value + 1)
              }}
            />
          )}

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

          {connected && (
            <>
              <MemoryIndexesSection
                indexes={indexes}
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
                <PanelSection title={t('rightPanel.memory.hints')}>
                  <p
                    data-testid="memory-hint-failed-indexes"
                    className="text-xs text-status-warning break-words"
                  >
                    {t('rightPanel.memory.hint.failedIndexes')}
                  </p>
                </PanelSection>
              )}
            </>
          )}

          {/* Статус — всегда в самом низу вкладки: бейджи/строки и управление
              провайдером памяти проекта (селектор + включить/выключить/сменить). */}
          <MemoryProviderStatusSection
            data={data}
            providerMeta={providerMeta}
            providers={providers}
            hasProject={hasProject}
            isRemote={isRemote}
            providersMissing={providersMissing}
            onChanged={reloadAll}
          />
        </>
      )}
    </PanelTab>
  )
}
