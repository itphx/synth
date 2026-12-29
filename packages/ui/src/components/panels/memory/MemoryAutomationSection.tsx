import React, { useCallback, useEffect, useState } from 'react'
import {
  synthApi,
  type PipelineRunRecord,
  type PipelineTemplate,
  type ProjectPipeline,
} from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { formatDateTime } from '@/lib/formatDate'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { PANEL_BADGE } from '@/components/ui/PanelCard'
import { useUIStore } from '@/stores/useUIStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { isArchived } from '@/lib/archive'
import { PanelBlock } from '../PanelSection'
import { usePanelTabLoading } from '../PanelTab'

/** Действие секции «Автоматизация» памяти (ADR-101/ADR-160: шаблоны плагина памяти). */
interface MemoryAutomationAction {
  key: 'extract' | 'dedupe' | 'reindex'
  /** id шаблона пайплайна плагина памяти (ADR-160 Ф10). */
  templateId: string
  /** Можно ли повесить действие на расписание (у извлечения вход — сессия). */
  schedulable: boolean
  /** i18n-ключ названия/подписи/имени расписания. */
  titleKey: string
  hintKey: string
  scheduleNameKey?: string
  /** Payload разового прогона — `{sessionId}` текущей сессии. */
  withSession?: boolean
}

/**
 * Три действия над памятью: извлечение фактов из текущей сессии (только
 * разово — входом служит `sessionId`), слияние дублей и переиндексация проекта
 * (можно и разово, и по расписанию).
 */
const MEMORY_AUTOMATION_ACTIONS: MemoryAutomationAction[] = [
  {
    key: 'extract',
    templateId: 'plugin:synth-memory:consolidation',
    schedulable: false,
    titleKey: 'rightPanel.memory.automation.extract.title',
    hintKey: 'rightPanel.memory.automation.extract.hint',
    withSession: true,
  },
  {
    key: 'dedupe',
    templateId: 'plugin:synth-memory:consolidate-facts',
    schedulable: true,
    titleKey: 'rightPanel.memory.automation.dedupe.title',
    hintKey: 'rightPanel.memory.automation.dedupe.hint',
    scheduleNameKey: 'rightPanel.memory.automation.dedupe.scheduleName',
  },
  {
    key: 'reindex',
    templateId: 'plugin:synth-memory:reindex',
    schedulable: true,
    titleKey: 'rightPanel.memory.automation.reindex.title',
    hintKey: 'rightPanel.memory.automation.reindex.hint',
    scheduleNameKey: 'rightPanel.memory.automation.reindex.scheduleName',
  },
]

/** Цвет бейджа статуса прогона пайплайна (как в админ-разделе «Аддоны»). */
const RUN_STATUS_CLASS: Record<PipelineRunRecord['status'], string> = {
  pending: 'bg-muted text-muted-foreground',
  running: 'bg-primary/15 text-primary',
  awaiting_human: 'bg-status-warning/15 text-status-warning',
  done: 'bg-status-success/15 text-status-success',
  failed: 'bg-destructive/15 text-destructive',
  cancelled: 'bg-muted text-muted-foreground',
}

/**
 * ADR-101: секция «Автоматизация» памяти — только ADMIN и только при проекте:
 * встроенные шаблоны, «Подготовить пайплайн», разовый запуск и deep-link в
 * «Автоматизацию» с предзаполненной формой расписания.
 */
export const MemoryAutomationSection: React.FC<{
  projectId?: string
  sessionId?: string
  isAdmin: boolean
}> = ({ projectId, sessionId, isAdmin }) => {
  const { t, locale } = useI18n()
  const setRightPanelTab = useUIStore((s) => s.setRightPanelTab)
  const setScheduleDraft = useUIStore((s) => s.setScheduleDraft)

  const enabled = isAdmin && !!projectId
  // PROP-154: в архивном проекте пайплайны не инстанцируются/не публикуются/не
  // запускаются (инстанс-подготовка и ручной прогон — мутации).
  const project = useProjectsStore((s) =>
    projectId ? s.projects.find((entry) => entry.id === projectId) : undefined,
  )
  const archived = isArchived(project)

  const [templates, setTemplates] = useState<PipelineTemplate[] | null>(null)
  const [pipelines, setPipelines] = useState<ProjectPipeline[] | null>(null)
  const [lastRuns, setLastRuns] = useState<Record<string, PipelineRunRecord | null>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionErrors, setActionErrors] = useState<Record<string, string | undefined>>({})
  // Старый сервер не отдаёт `installedBy.templateId` — запоминаем связь,
  // созданную в этой сессии, чтобы строка нашла свой пайплайн.
  const [boundPipelines, setBoundPipelines] = useState<Record<string, string>>({})

  /** Пайплайн проекта, созданный из встроенного шаблона. */
  const findPipeline = useCallback(
    (templateId: string): ProjectPipeline | undefined => {
      const list = pipelines ?? []
      return (
        list.find((pipeline) => pipeline.installedBy?.templateId === templateId) ??
        (boundPipelines[templateId]
          ? list.find((pipeline) => pipeline.id === boundPipelines[templateId])
          : undefined)
      )
    },
    [boundPipelines, pipelines],
  )

  const loadAutomation = useCallback(async () => {
    if (!projectId) return
    setLoading(true)
    setError(null)
    try {
      // `projectId` — `remote:`-id для удалённого проекта: сервер отдаёт
      // шаблоны своего инстанса (локальные ему не соответствуют).
      const [templateList, pipelineList] = await Promise.all([
        synthApi.getPipelineTemplates(projectId),
        synthApi.getProjectPipelines(projectId),
      ])
      setTemplates(templateList)
      setPipelines(pipelineList)

      // Последний прогон — по каждому найденному пайплайну. Ошибка прогона
      // не ломает секцию: строка остаётся «ещё не запускался».
      const entries = await Promise.all(
        MEMORY_AUTOMATION_ACTIONS.map(async (action) => {
          const pipeline = pipelineList.find(
            (candidate) => candidate.installedBy?.templateId === action.templateId,
          )
          if (!pipeline) return [action.templateId, null] as const
          try {
            const runs = await synthApi.listPipelineRuns(projectId, pipeline.id, { limit: 1 })
            return [action.templateId, runs[0] ?? null] as const
          } catch {
            return [action.templateId, null] as const
          }
        }),
      )
      setLastRuns(Object.fromEntries(entries))
    } catch (err) {
      setError(
        t('rightPanel.memory.automation.loadError', {
          error: err instanceof Error ? err.message : t('common.error'),
        }),
      )
    } finally {
      setLoading(false)
    }
  }, [projectId, t])

  useEffect(() => {
    if (!enabled) return
    void loadAutomation()
  }, [enabled, loadAutomation])

  /** Понятная ошибка действия автоматизации (inline, без падения секции). */
  const automationMessage = (err: unknown, key: string): string =>
    t(key, { error: err instanceof Error ? err.message : t('common.error') })

  const setActionError = (key: string, message: string | undefined): void => {
    setActionErrors((prev) => ({ ...prev, [key]: message }))
  }

  /** «Подготовить пайплайн»: инстанцировать (ensure) и опубликовать при необходимости. */
  const handlePrepare = async (action: MemoryAutomationAction): Promise<void> => {
    if (!projectId || busy || archived) return
    setBusy(action.key)
    setActionError(action.key, undefined)
    try {
      let pipeline = findPipeline(action.templateId)
      if (!pipeline) {
        pipeline = await synthApi.instantiatePipelineTemplate(action.templateId, {
          projectId,
          ensure: true,
        })
        setBoundPipelines((prev) => ({ ...prev, [action.templateId]: pipeline!.id }))
      }
      if (!pipeline.publishedVersion) {
        await synthApi.publishProjectPipeline(projectId, pipeline.id)
      }
      // Последний прогон — сразу по подготовленному пайплайну.
      const runs = await synthApi
        .listPipelineRuns(projectId, pipeline.id, { limit: 1 })
        .catch(() => [] as PipelineRunRecord[])
      setLastRuns((prev) => ({ ...prev, [action.templateId]: runs[0] ?? null }))
      await loadAutomation()
    } catch (err) {
      setActionError(
        action.key,
        automationMessage(err, 'rightPanel.memory.automation.prepareError'),
      )
    } finally {
      setBusy(null)
    }
  }

  /** «Запустить сейчас»: ручной прогон опубликованного пайплайна. */
  const handleRun = async (action: MemoryAutomationAction): Promise<void> => {
    const pipeline = findPipeline(action.templateId)
    if (!projectId || !pipeline?.publishedVersion || busy || archived) return
    setBusy(action.key)
    setActionError(action.key, undefined)
    try {
      const payload = action.withSession && sessionId ? { sessionId } : undefined
      await synthApi.startPipelineRun(projectId, pipeline.id, {
        trigger: { kind: 'manual', ...(payload ? { payload } : {}) },
      })
      const runs = await synthApi
        .listPipelineRuns(projectId, pipeline.id, { limit: 1 })
        .catch(() => [] as PipelineRunRecord[])
      setLastRuns((prev) => ({ ...prev, [action.templateId]: runs[0] ?? null }))
    } catch (err) {
      setActionError(action.key, automationMessage(err, 'rightPanel.memory.automation.runError'))
    } finally {
      setBusy(null)
    }
  }

  /** «Расписание»: deep-link в «Автоматизацию» с предзаполненной формой (не создаёт). */
  const handleSchedule = (action: MemoryAutomationAction): void => {
    const pipeline = findPipeline(action.templateId)
    if (!projectId || !pipeline?.publishedVersion || !action.schedulable || archived) return
    setScheduleDraft({
      name: t(action.scheduleNameKey ?? action.titleKey),
      projectId,
      pipelineId: pipeline.id,
      ...(action.withSession && sessionId ? { payload: { sessionId } } : {}),
      cron: '0 3 * * *',
    })
    setRightPanelTab('automation')
  }

  // Загрузка шаблонов — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(loading && !templates && !error)

  if (!enabled) return null

  return (
    <PanelBlock title={t('rightPanel.memory.automation.title')}>
      <p className="text-[0.6875rem] text-muted-foreground break-words">
        {t('rightPanel.memory.automation.description')}
      </p>

      {error && (
        <div
          role="alert"
          aria-live="polite"
          data-testid="memory-automation-error"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words min-w-0"
        >
          <span className="min-w-0 break-words">{error}</span>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void loadAutomation()}
            data-testid="memory-automation-retry"
          >
            <Icon name="refresh" className="size-3.5" />
            {t('rightPanel.memory.automation.retry')}
          </Button>
        </div>
      )}

      {templates && (
        <ul className="space-y-2" data-testid="memory-automation-list">
          {MEMORY_AUTOMATION_ACTIONS.map((action) => {
            const templateAvailable = templates.some(
              (template) => template.id === action.templateId,
            )
            const pipeline = findPipeline(action.templateId)
            const published = pipeline?.publishedVersion
            const run = lastRuns[action.templateId] ?? null
            const rowBusy = busy === action.key
            const anyBusy = busy !== null
            const actionError = actionErrors[action.key]
            const blockedHint = t('rightPanel.memory.automation.runBlocked')

            return (
              <li
                key={action.key}
                data-testid={`memory-automation-row-${action.key}`}
                className="space-y-1.5 rounded-md border border-border/60 p-2 min-w-0"
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground break-words">
                    {t(action.titleKey)}
                  </div>
                  <div className="text-[0.6875rem] text-muted-foreground break-words">
                    {t(action.hintKey)}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <span
                    data-testid={`memory-automation-template-${action.key}`}
                    className={cn(
                      PANEL_BADGE,
                      templateAvailable
                        ? 'bg-status-success/15 text-status-success'
                        : 'bg-status-warning/15 text-status-warning',
                    )}
                  >
                    {templateAvailable
                      ? t('rightPanel.memory.automation.template.available')
                      : t('rightPanel.memory.automation.template.missing')}
                  </span>
                  <span
                    data-testid={`memory-automation-pipeline-${action.key}`}
                    className={cn(
                      PANEL_BADGE,
                      published
                        ? 'bg-status-success/15 text-status-success'
                        : 'bg-muted text-muted-foreground',
                    )}
                  >
                    {published
                      ? t('rightPanel.memory.automation.pipeline.published', {
                          version: String(published),
                        })
                      : t('rightPanel.memory.automation.pipeline.none')}
                  </span>
                </div>

                <div
                  data-testid={`memory-automation-lastrun-${action.key}`}
                  className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-muted-foreground min-w-0"
                >
                  <span>{t('rightPanel.memory.automation.lastRun')}:</span>
                  {run ? (
                    <>
                      <span
                        className={cn(
                          PANEL_BADGE,
                          RUN_STATUS_CLASS[run.status] ?? 'bg-muted text-muted-foreground',
                        )}
                      >
                        {t(`rightPanel.memory.automation.status.${run.status}`)}
                      </span>
                      <span className="tabular-nums">
                        {formatDateTime(
                          run.createdAt ?? run.startedAt ?? run.finishedAt,
                          locale,
                        )}
                      </span>
                    </>
                  ) : (
                    <span>{t('rightPanel.memory.automation.lastRun.none')}</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!published && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void handlePrepare(action)}
                      disabled={anyBusy || !templateAvailable || archived}
                      data-testid={`memory-automation-prepare-${action.key}`}
                    >
                      <Icon name="refresh" className={cn('size-3', rowBusy && 'animate-spin')} />
                      {t('rightPanel.memory.automation.prepare')}
                    </Button>
                  )}
                  <Button
                    variant={published ? 'primary' : 'outline'}
                    size="sm"
                    onClick={() => void handleRun(action)}
                    disabled={anyBusy || !published || archived}
                    title={!published ? blockedHint : undefined}
                    data-testid={`memory-automation-run-${action.key}`}
                  >
                    <Icon name="rocket" className="size-3" />
                    {t('rightPanel.memory.automation.run')}
                  </Button>
                  {action.schedulable && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleSchedule(action)}
                      disabled={anyBusy || !published || archived}
                      title={!published ? blockedHint : undefined}
                      data-testid={`memory-automation-schedule-${action.key}`}
                    >
                      <Icon name="calendar-schedule" className="size-3" />
                      {t('rightPanel.memory.automation.schedule')}
                    </Button>
                  )}
                </div>

                {!published && (
                  <p
                    className="text-[0.6875rem] text-muted-foreground break-words"
                    data-testid={`memory-automation-blocked-${action.key}`}
                  >
                    {blockedHint}
                  </p>
                )}

                {actionError && (
                  <div
                    role="alert"
                    aria-live="polite"
                    data-testid={`memory-automation-action-error-${action.key}`}
                    className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive break-words"
                  >
                    {actionError}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </PanelBlock>
  )
}
