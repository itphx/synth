import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'
import { useProjectLogStore } from '@/stores/projectLogStore'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { useActiveProject } from '@/hooks/useActiveProject'
import { formatDateTime } from '@/lib/formatDate'
import { synthApi, type ProjectData, type ProjectInvariant, type ProjectInvariantsResponse, type ProjectLogEntryDto, type ProjectMcpResponse, type ProjectSkillsResponse, type EffectiveSkillEntry, type ExecutionProfilesDto } from '@/lib/api/synthApi'
import type { WorktreeSummary } from '@/lib/api/synthApi'
import { Icon } from '@/components/icon/Icon'
import { Toggle } from '@/components/ui/Toggle'
import { Button } from '@/components/ui/button'
import { resolveIconName, resolveIconColor } from '@/lib/entityIcon'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { InfoField as Field, MultiSelectField } from '@/components/ui/settings'
import { PanelAddButton, PanelField, PanelIconButton, PanelInput, PanelSelect, PanelTextarea } from '@/components/ui/PanelControls'
import { PanelEditor } from '@/components/ui/PanelEditor'
import {
  PanelBlock,
  PanelSection,
  PanelSectionEmpty,
  PanelSectionHeader,
} from './PanelSection'
import { PanelCard, type PanelCardBadge, type PanelCardField } from '@/components/ui/PanelCard'
import { DirectoryPickerDialog } from '@/components/ui/DirectoryPickerDialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { CreateProjectPopover } from '@/components/panels/CreateProjectPopover'
import { SnippetScopeEditor } from '@/components/snippets/SnippetScopeEditor'
import { ProjectAccessProjectionField } from '@/components/ui/ProjectAccessProjectionField'
import {
  accessProjectionOf,
  buildProjectAccessBody,
  canEditProjectContent,
  canManageProject,
  draftGroupMembersOf,
  draftMembersOf,
  everyoneRoleOf,
  projectAccessDraftAfterProjection,
  type ProjectAccessProjection,
  type ProjectGrantRole,
} from '@/lib/projectAccess'
import { canEditSessionContent } from '@/lib/sessionAccess'
import { useUsersDirectory } from '@/hooks/useUsersDirectory'
import { useGroupsCatalog } from '@/hooks/useGroupsCatalog'
import { selectHasFeature, useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { markdownToPlain } from '@/lib/markdown/plain'
import { MARKDOWN_LIMITS } from '@/lib/markdown/limits'
import { utf8ByteLength } from '@/lib/providerAdvanced'
import { PlanSummary, type PlanItemDraft } from './work/PlanSummary'
import { WorkModal, type WorkTab } from './work/WorkModal'
import { PanelTab, usePanelTabLoading } from './PanelTab'
import { useWorktreesStore } from '@/stores/worktreesStore'
import { mcpRegistryErrorMessage, mcpRevisionForProject, useMcpStore } from '@/stores/mcpStore'
import { McpRegistryForm } from '@/components/settings/McpRegistryForm'
import { useMcpSecretLabels } from '@/components/settings/useMcpSecretLabels'
import { useMcpRegistryEditor } from '@/components/settings/useMcpRegistryEditor'
import { skillsRevisionForProject, useSkillsStore } from '@/stores/skillsStore'
import { useExecutionProfilesStore } from '@/stores/executionProfilesStore'
import { ProjectLlmBlock } from './ProjectLlmSection'
import { confirm } from '@/lib/confirm'
import type { ProjectPlan, McpRegistryEntry } from '@itphx/synth-shared'

/** Дефолтные колонки нового плана (PROP-054). */
const DEFAULT_PLAN_COLUMN_KEYS = [
  'work.plan.defaultColumn.backlog',
  'work.plan.defaultColumn.todo',
  'work.plan.defaultColumn.doing',
  'work.plan.defaultColumn.done',
] as const

/** Сколько последних записей журнала показывает панель. */
const JOURNAL_PREVIEW_ENTRIES = 5

export function ProjectTab() {
  const { t, locale } = useI18n()
  const { notify } = useNotification()

  // Проект активного контекста: выделенный проект в левой панели → проект
  // активной сессии/вкладки. Сессия **опциональна**: в режиме выделенного
  // проекта её нет, поэтому сессионные блоки (ToDo, worktree) скрываются.
  const { projectId, sessionId } = useActiveProject()
  // PROP-145: секреты проекта живут в отдельной вкладке правой панели — блок
  // секретов в панели проекта лишь переключает её.
  const session = useSessionsStore((s) =>
    sessionId ? s.sessions.find((ses) => ses.id === sessionId) : undefined,
  )

  const [project, setProject] = useState<ProjectData | null>(null)
  const [loading, setLoading] = useState(false)
  const [workspaceDraft, setWorkspaceDraft] = useState('')
  // ADR-075: выбор каталога через FS-диалог + подтверждение пути вне workspacesRoot.
  const [pickerOpen, setPickerOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pendingWorkspace, setPendingWorkspace] = useState<string | null>(null)
  // PROP-054: открытая вкладка модального рабочего окна (null — окно закрыто).
  const [workTab, setWorkTab] = useState<WorkTab | null>(null)

  // ADR-071 §2.4: проектный MCP-скоуп (owner/lead/admin)
  const user = useAuthStore((s) => s.user)
  // ADR-075: managed-развёртывание владеет ФС проекта — путь не редактируется.
  const deployment = useAuthStore((s) => s.deployment)
  const [projectMcp, setProjectMcp] = useState<ProjectMcpResponse | null>(null)
  const [mcpRegistry, setMcpRegistry] = useState<McpRegistryEntry[]>([])
  // Отказ загрузки скоупа — честное пустое состояние вместо вечного «Загрузка…».
  const [mcpFailed, setMcpFailed] = useState(false)
  /**
   * PROP-146: сигнал локального перечитывания MCP-скоупа и реестра.
   *
   * Создание/правка/удаление **проектной** записи меняет и состав
   * `knownServers`, и реестр; ждать события шины не нужно — панель перечитывает
   * оба ответа сама (событие потом придёт и просто обновит тот же снимок).
   */
  const [mcpRefreshToken, setMcpRefreshToken] = useState(0)

  // ADR-126 §11: проектный скоуп скиллов (owner/lead/admin)
  const [projectSkills, setProjectSkills] = useState<ProjectSkillsResponse | null>(null)
  const [skillsFailed, setSkillsFailed] = useState(false)

  const projects = useProjectsStore((s) => s.projects)
  // Актуальная запись проекта из стора — единственный источник правды. Локальная
  // копия ниже нужна для черновиков (workspace/invariants), но обязана следовать
  // за стором: изменения извне вкладки (например, `EntityEditDialog`) приходят
  // через `updateProjectInList` и без синхронизации здесь не отображались.
  const storeProject = useProjectsStore((s) =>
    projectId ? s.projects.find((p) => p.id === projectId) ?? null : null,
  )

  const { run, isPending } = usePanelSettingSave({ sessionId: sessionId || undefined })

  /**
   * Сигналы «скоуп проекта изменился на сервере» — от них перечитываются
   * проектные MCP- и skill-скоупы (эффекты ниже):
   *
   * - `project.updatedAt` — деталь проекта перезаписана событием `project.updated`
   *   (`transportStore` перечитывает её через `getProject`, который кладёт
   *   свежую запись в `projectsStore`; сервер двигает `updatedAt` и при смене
   *   скоупа);
   * - scoped-счётчики сторов — инстансные `mcp.updated`/`skills.updated` со
   *   `scope: 'project'` и **своим** `projectId`. Чужой проект счётчик не
   *   двигает, поэтому его события эту панель не перечитывают.
   *
   * Черновики панели (тумблеры-переключатели в полёте, `workspaceDraft`) не
   * сбрасываются: перечитывается только серверный скоуп.
   */
  const projectUpdatedAt = storeProject?.updated_at ?? ''
  const projectMcpRevision = useMcpStore((s) => mcpRevisionForProject(s, projectId))
  const projectSkillsRevision = useSkillsStore((s) => skillsRevisionForProject(s, projectId))

  // Право управления проектными скоупами (MCP и скиллы). Учитывает локальный
  // мир standalone/гибрида (`deployment === 'standalone'`), где личность
  // инстанса — и есть владелец локальных проектов; в managed правило прежнее.
  const canManageMcp = canManageProject(project ?? storeProject, user, {
    standalone: deployment === 'standalone',
  })

  // PROP-054: право изменять содержимое проекта (план/журнал/инварианты).
  // VIEWER читает, но кнопок правки не видит (инвариант 21).
  const canEditProject = canEditProjectContent(project ?? storeProject, user, {
    standalone: deployment === 'standalone',
  })

  // PROP-133 §4: право менять доступ к проекту — то же, что и управление
  // проектом (автор/OWNER/LEAD/ADMIN). EDITOR доступ не меняет.
  const canManageAccess = canManageProject(project ?? storeProject, user, {
    standalone: deployment === 'standalone',
  })

  // Право изменять ToDo сессии — отдельная ось (write-доступ к сессии).
  const canEditTodos = canEditSessionContent(session, user, project ?? storeProject, {
    standalone: deployment === 'standalone',
  })

  useEffect(() => {
    if (!projectId || !canManageMcp) {
      setProjectMcp(null)
      setMcpRegistry([])
      setMcpFailed(false)
      return
    }
    let cancelled = false
    // Реестр (`/mcp/registry`) есть только у backend: в standalone он отвечает
    // 404. Падение реестра не должно обнулять скоуп проекта — список серверов
    // берётся из `knownServers` ответа `GET /projects/:id/mcp`, реестр нужен
    // лишь для бейджа «системный». Поэтому `allSettled`, а не `all`.
    Promise.allSettled([synthApi.getProjectMcp(projectId), synthApi.getMcpRegistry()])
      .then(([mcpResult, registryResult]) => {
        if (cancelled) return
        if (mcpResult.status === 'fulfilled') {
          setProjectMcp(mcpResult.value)
          setMcpFailed(false)
        } else {
          setProjectMcp(null)
          setMcpFailed(true)
        }
        setMcpRegistry(registryResult.status === 'fulfilled' ? registryResult.value.entries : [])
      })
    return () => { cancelled = true }
  }, [projectId, canManageMcp, projectUpdatedAt, projectMcpRevision, mcpRefreshToken])

  useEffect(() => {
    if (!projectId || !canManageMcp) {
      setProjectSkills(null)
      setSkillsFailed(false)
      return
    }
    let cancelled = false
    Promise.resolve()
      .then(() => synthApi.getProjectSkills(projectId))
      .then((skills) => {
        if (cancelled) return
        setProjectSkills(skills)
        setSkillsFailed(false)
      })
      .catch(() => {
        if (cancelled) return
        setProjectSkills(null)
        setSkillsFailed(true)
      })
    return () => { cancelled = true }
  }, [projectId, canManageMcp, projectUpdatedAt, projectSkillsRevision])

  const handleToggleProjectMcp = async (name: string, kind: 'enabled' | 'defaultOn') => {
    if (!projectId || !projectMcp) return
    const key = `mcp:${name}`
    if (isPending(key)) return
    const enabled = new Set(projectMcp.enabled)
    const defaultOn = new Set(projectMcp.defaultOn)
    if (kind === 'enabled') {
      if (enabled.has(name)) {
        enabled.delete(name)
        defaultOn.delete(name)
      } else {
        enabled.add(name)
      }
    } else if (defaultOn.has(name)) {
      defaultOn.delete(name)
    } else {
      defaultOn.add(name)
      enabled.add(name)
    }
    await run({
      key,
      run: () => synthApi.updateProjectMcp(projectId, {
        enabled: [...enabled],
        defaultOn: [...defaultOn],
      }),
      onSuccess: (updated) => setProjectMcp(updated),
    })
  }

  /** ADR-126 §11: проектный скоуп скиллов — «Доступен»/«Включён по умолчанию». */
  const handleToggleProjectSkill = async (name: string, kind: 'enabled' | 'defaultOn') => {
    if (!projectId || !projectSkills) return
    const key = `skill:${name}`
    if (isPending(key)) return
    const enabled = new Set(projectSkills.enabled)
    const defaultOn = new Set(projectSkills.defaultOn)
    if (kind === 'enabled') {
      if (enabled.has(name)) {
        enabled.delete(name)
        defaultOn.delete(name)
      } else {
        enabled.add(name)
      }
    } else if (defaultOn.has(name)) {
      defaultOn.delete(name)
    } else {
      defaultOn.add(name)
      enabled.add(name)
    }
    await run({
      key,
      run: () => synthApi.updateProjectSkills(projectId, {
        enabled: [...enabled],
        defaultOn: [...defaultOn],
      }),
      onSuccess: (updated) => setProjectSkills(updated),
      errorKey: (err) => (
        (err as { status?: number })?.status === 403
          ? 'projectTab.skills.forbidden'
          : 'panel.saveError'
      ),
    })
  }

  useEffect(() => {
    if (!projectId) {
      useProjectsStore
        .getState()
        .loadProjects()
        .catch(() => {})
    }
  }, [projectId])

  useEffect(() => {
    let cancelled = false

    if (!projectId) {
      setProject(null)
      setWorkspaceDraft('')
      return
    }

    setLoading(true)
    useProjectsStore
      .getState()
      .getProject(projectId)
      .then((p) => {
        if (cancelled) return
        setProject(p)
        setWorkspaceDraft(p?.workspace || '')
      })
      .catch(() => {
        if (!cancelled) notify({ text: t('projectTab.loadError'), type: 'error', category: 'error', sessionId: sessionId || undefined })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [projectId, sessionId, notify, t])

  // Синхронизация локальной копии со стором: изменения проекта извне вкладки
  // (сохранение в `EntityEditDialog` → `updateProjectInList`) обновляют стор, но
  // не локальный `project`. Сравниваем по ссылке: все локальные обработчики
  // записывают в стор тот же объект, поэтому черновики (workspace/invariants) не
  // затираются и лишних ререндеров нет.
  useEffect(() => {
    if (!storeProject) return
    setProject((prev) => (prev === storeProject ? prev : storeProject))
  }, [storeProject])

  // Нет проекта: сессия без проекта (предложение привязать) либо вовсе
  // нет активного контекста (не выбран ни проект, ни сессия).
  if (!projectId) {
    if (!session) {
      return (
        <PanelTab>
          <div className="text-sm text-muted-foreground">
            {t('rightPanel.params.noSessions')}
          </div>
        </PanelTab>
      )
    }

    const handleAttachProject = async (e: React.ChangeEvent<HTMLSelectElement>) => {
      const targetId = e.target.value
      if (!targetId) return
      const updated = await useSessionsStore.getState().moveSession(session.id, targetId)
      if (!updated) {
        notify({ text: t('projectTab.noProject.moveError'), type: 'error', category: 'error', sessionId: sessionId || undefined })
        return
      }
      notify({ text: t('projectTab.noProject.attached'), type: 'success', category: 'system', sessionId: sessionId || undefined })
    }

    return (
      <PanelTab>
        <PanelBlock title={t('rightPanel.tab.project')}>
          <div className="rounded-lg border border-border bg-surface-inset px-3 py-4 text-center space-y-3">
            <div className="text-xs text-muted-foreground">{t('projectTab.noProject.title')}</div>
            <div className="text-[0.625rem] text-muted-foreground/60">{t('projectTab.noProject.hint')}</div>
            <div className="flex flex-col gap-2">
              <CreateProjectPopover
                align="center"
                trigger={
                  <button
                    type="button"
                    className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 transition-opacity"
                  >
                    {t('projectTab.noProject.create')}
                  </button>
                }
                onCreated={async (created) => {
                  const updated = await useSessionsStore.getState().moveSession(session.id, created.id)
                  if (!updated) {
                    notify({ text: t('projectTab.noProject.moveError'), type: 'error', category: 'error', sessionId: sessionId || undefined })
                    return
                  }
                  notify({ text: t('projectTab.noProject.created'), type: 'success', category: 'system', sessionId: sessionId || undefined })
                }}
                onError={() => {
                  notify({ text: t('projectTab.noProject.createError'), type: 'error', category: 'error', sessionId: sessionId || undefined })
                }}
              />
              <PanelSelect
                value=""
                onChange={handleAttachProject}
                aria-label={t('projectTab.noProject.attachPlaceholder')}
              >
                <option value="" disabled>{t('projectTab.noProject.attachPlaceholder')}</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </PanelSelect>
            </div>
          </div>
        </PanelBlock>
      </PanelTab>
    )
  }

  if (loading && !project) {
    return <PanelTab loading />
  }

  // ADR-075: managed-проект (ФС у backend) и remote-проект (локальный UI без доступа к ФС)
  // — workspace задаётся сервером, поле только для чтения.
  const isRemoteProject = project?.origin === 'remote' || (project?.id?.startsWith('remote:') ?? false)
  const workspaceReadOnly = deployment === 'managed' || isRemoteProject

  /**
   * ADR-075: сохранить workspace. При 409 `WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED`
   * (путь вне `workspacesRoot`, политика confirm) показывает ConfirmDialog и
   * повторяет запрос с `confirmOutsideRoot: true`; 403 — понятная ошибка.
   */
  const performSaveWorkspace = async (path: string, confirmOutsideRoot = false) => {
    if (!project) return
    await run({
      key: 'workspace',
      run: () => synthApi.updateProject(project.id, { workspace: path, confirmOutsideRoot }),
      onSuccess: (updated) => {
        setProject(updated)
        setWorkspaceDraft(updated.workspace || '')
        useProjectsStore.getState().updateProjectInList(updated)
      },
      // Спец-ошибки (409 confirm-required, 403 deny) обрабатываем сами — без общего тоста.
      silentError: true,
      onError: (err) => {
        const e = err as { status?: number; code?: string }
        if (!confirmOutsideRoot && e?.code === 'WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED') {
          setPendingWorkspace(path)
          setConfirmOpen(true)
          return
        }
        if (e?.status === 403 || e?.code === 'WORKSPACE_OUTSIDE_ROOT_DENIED') {
          notify({ text: t('workspace.error.denied'), type: 'error', category: 'error', sessionId: sessionId || undefined })
          return
        }
        const msg = err instanceof Error ? err.message : String(err)
        notify({ text: `${t('panel.saveError')}: ${msg}`, type: 'error', category: 'error', sessionId: sessionId || undefined })
      },
    })
  }

  const handleSaveWorkspace = async (pathArg?: string) => {
    if (!project) return
    const path = (pathArg ?? workspaceDraft).trim()
    if (!path) {
      notify({ text: t('projectTab.workspace.pathRequired'), type: 'warning', category: 'error', sessionId: sessionId || undefined })
      return
    }
    // Автосохранение: без изменений — тихо ничего не отправляем.
    if (path === (project.workspace ?? '')) return
    await performSaveWorkspace(path)
  }

  const confirmOutsideSave = () => {
    const target = pendingWorkspace
    setPendingWorkspace(null)
    if (target) void performSaveWorkspace(target, true)
  }

  /**
   * Применить новый план проекта: деталь кладём в стор (`updateProjectInList`),
   * панель подхватывает её эффектом синхронизации со стором.
   */
  const applyPlan = (next: ProjectPlan | null) => {
    if (!projectId) return
    const store = useProjectsStore.getState()
    const current = store.projects.find((p) => p.id === projectId)
    if (!current) return
    store.updateProjectInList({ ...current, plan: next })
  }

  const notifyError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    notify({
      text: `${t('panel.saveError')}: ${msg}`,
      type: 'error',
      category: 'error',
      sessionId: sessionId || undefined,
    })
  }

  /** PROP-054: «+ пункт» — точечное создание пункта плана. */
  const handleAddPlanItem = async (input: PlanItemDraft) => {
    if (!projectId) return
    try {
      const response = await synthApi.createProjectPlanItem(projectId, input)
      applyPlan(response.plan ?? null)
    } catch (err) {
      notifyError(err)
    }
  }

  /** PROP-054: правка пункта плана — поля и (если сменилась) колонка. */
  const handleUpdatePlanItem = async (itemId: string, input: PlanItemDraft) => {
    if (!projectId) return
    try {
      const current = project?.plan?.items.find((item) => item.id === itemId)
      let response = await synthApi.updateProjectPlanItem(projectId, itemId, {
        title: input.title,
        description: input.description ?? '',
        priority: input.priority,
      })
      if (current && current.columnId !== input.columnId) {
        response = await synthApi.moveProjectPlanItem(projectId, itemId, {
          columnId: input.columnId,
        })
      }
      applyPlan(response.plan ?? null)
    } catch (err) {
      notifyError(err)
    }
  }

  /** PROP-054: удаление пункта плана (с подтверждением). */
  const handleDeletePlanItem = async (itemId: string) => {
    if (!projectId) return
    const ok = await confirm({
      title: t('work.confirm.deleteItemTitle'),
      message: t('work.confirm.deleteItemMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const response = await synthApi.deleteProjectPlanItem(projectId, itemId)
      applyPlan(response.plan ?? null)
    } catch (err) {
      notifyError(err)
    }
  }

  /** Пустой план — создать его с дефолтными колонками. */
  const handleCreatePlan = async () => {
    if (!projectId) return
    try {
      let plan: ProjectPlan | null = null
      for (const key of DEFAULT_PLAN_COLUMN_KEYS) {
        const response = await synthApi.createProjectPlanColumn(projectId, { name: t(key) })
        plan = response.plan ?? plan
      }
      applyPlan(plan)
    } catch (err) {
      notifyError(err)
    }
  }

  const openProjectEdit = () => {
    if (!project) return
    useEntityEditStore.getState().openEntityEdit({
      kind: 'project',
      id: project.id,
      name: project.name,
      description: project.description ?? '',
      icon: project.icon ?? null,
      color: project.color ?? null,
    })
  }

  return (
    <PanelTab>
      <PanelBlock title={t('rightPanel.tab.project')}>
        <div className="space-y-1.5">
          <Field
            label={t('projectTab.info.name')}
            valueNode={
              <button
                type="button"
                data-testid="project-edit-trigger"
                onClick={openProjectEdit}
                disabled={!project}
                title={t('leftPanel.editProject')}
                className="inline-flex min-w-0 items-center justify-end gap-1.5 rounded-md px-1 py-0.5 text-left align-middle transition-colors hover:bg-interactive-hover disabled:cursor-default"
              >
                <Icon
                  name={resolveIconName(project?.icon) ?? 'folder-3'}
                  className="size-4 shrink-0"
                  style={resolveIconColor(project?.color) ? { color: resolveIconColor(project?.color) } : undefined}
                />
                <span className="min-w-0 break-words">{project?.name || '—'}</span>
              </button>
            }
          />
          <Field label={t('projectTab.info.id')} value={project?.id || '—'} mono />
          <Field label={t('projectTab.info.creator')} value={project?.owner_id || '—'} />
          <Field label={t('projectTab.info.created')} value={formatDateTime(project?.created_at, locale)} />
        </div>

        {/* ADR-140 Ф3: владение проектом — передача другому пользователю. */}
        {project && (
          <div className="space-y-2">
            <ProjectOwnershipBlock
              project={project}
              sessionId={sessionId ?? undefined}
              onUpdated={(updated) => {
                setProject(updated)
                useProjectsStore.getState().updateProjectInList(updated)
              }}
            />
          </div>
        )}
      </PanelBlock>

      {/* PROP-054: компактный план — группы по колонкам, полный список — в модальном окне. */}
      <PlanSummary
        plan={project?.plan ?? null}
        canEdit={canEditProject}
        onAddItem={canEditProject ? (input) => void handleAddPlanItem(input) : undefined}
        onUpdateItem={
          canEditProject ? (itemId, input) => void handleUpdatePlanItem(itemId, input) : undefined
        }
        onDeleteItem={canEditProject ? (itemId) => void handleDeletePlanItem(itemId) : undefined}
        onCreatePlan={canEditProject ? () => void handleCreatePlan() : undefined}
        onOpenBoard={() => setWorkTab('board')}
      />

      {/* PROP-054: инварианты — список карточек + inline-редактор в панели; окно — в заголовке. */}
      <InvariantsSection
        projectId={project?.id ?? null}
        items={
          project?.invariants_list
            ?? (project?.invariants?.trim() ? [{ id: 'legacy', text: project.invariants }] : [])
        }
        canEdit={canEditProject}
        onOpenBoard={() => setWorkTab('invariants')}
        onSaved={(state) => {
          const base = project ?? storeProject
          if (!base) return
          const updated: ProjectData = {
            ...base,
            invariants: state.invariants,
            invariants_list: state.items ?? [],
            invariants_meta: state.invariants_meta ?? null,
            updated_at: state.updated_at ?? base.updated_at,
          }
          setProject(updated)
          useProjectsStore.getState().updateProjectInList(updated)
        }}
      />

      <DirectoryPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        value={workspaceDraft}
        onSelect={(path) => {
          setWorkspaceDraft(path)
          void handleSaveWorkspace(path)
        }}
      />

      {/* ADR-114 §9: инвентарь worktree проекта (per-session рабочий каталог). */}
      {project && session && (
        <WorktreesBlock projectId={project.id} sessionId={session.id} />
      )}

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(next) => {
          setConfirmOpen(next)
          if (!next) {
            setPendingWorkspace(null)
            setWorkspaceDraft(project?.workspace ?? '')
          }
        }}
        title={t('workspace.outsideRootConfirmTitle')}
        message={t('workspace.outsideRootConfirmMessage', { path: pendingWorkspace ?? '' })}
        variant="warning"
        onConfirm={confirmOutsideSave}
      />

      {canManageMcp && (
        <ProjectMcpBlock
          projectId={projectId}
          mcp={projectMcp}
          registry={mcpRegistry}
          sources={projectMcp?.sources ?? {}}
          remote={project?.origin === 'remote'}
          failed={mcpFailed}
          onToggle={handleToggleProjectMcp}
          isPending={(name) => isPending(`mcp:${name}`)}
          onRegistryChanged={() => setMcpRefreshToken((n) => n + 1)}
        />
      )}

      {/* PROP-145: секреты проекта живут в отдельной вкладке «Секреты» — в блоке «Проект» их нет. */}

      {canManageMcp && (
        <PanelSection
          title={t('projectTab.skills.title')}
          count={projectSkills ? String(projectSkills.skills.length) : undefined}
        >
          <ProjectSkillsBlock
            skills={projectSkills}
            failed={skillsFailed}
            isPending={(name) => isPending(`skill:${name}`)}
            onToggle={handleToggleProjectSkill}
          />
        </PanelSection>
      )}

      {/* ADR-126 §4: проектные сниппеты — `#name` в workspace проекта. */}
      {project && (
        <SnippetScopeEditor
          variant="panel"
          scope="project"
          projectId={project.id}
          canEdit={canEditProject}
        />
      )}

      {/* PROP-054: журнал — последние записи страницы; полный список — в модальном окне. */}
      <ProjectJournalPreview
        projectId={projectId}
        canEdit={canEditProject}
        onOpenBoard={() => setWorkTab('journal')}
      />

      {/* Настройки проекта — одним блоком внизу вкладки (после всех списков):
          рабочий каталог → исполнение → модели и агенты. */}
      <PanelBlock testId="project-settings-block">
        <div className="space-y-2">
          <PanelSectionHeader title={t('projectTab.workspace.title')} />
          <div className="flex gap-2">
            <PanelInput
              type="text"
              value={workspaceDraft}
              onChange={(e) => setWorkspaceDraft(e.target.value)}
              placeholder={t('projectTab.workspace.placeholder')}
              readOnly={workspaceReadOnly}
              className={`flex-1 font-mono${workspaceReadOnly ? ' cursor-default opacity-70' : ''}`}
              onKeyDown={(e) => !workspaceReadOnly && e.key === 'Enter' && void handleSaveWorkspace()}
              onBlur={() => !workspaceReadOnly && void handleSaveWorkspace()}
              data-testid="project-workspace-input"
            />
            {!workspaceReadOnly && (
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => setPickerOpen(true)}
                data-testid="project-workspace-browse"
              >
                {t('workspace.select')}
              </Button>
            )}
          </div>
          {workspaceReadOnly && (
            <div className="text-[0.625rem] text-muted-foreground/70" data-testid="project-workspace-readonly">
              {t('workspace.managedReadOnly')}
            </div>
          )}
          <div className="text-[0.625rem] text-muted-foreground/60">{t('projectTab.workspace.hint')}</div>
        </div>

        {/* PROP-135 Ф6a/6b-2a: профиль исполнения проекта и потолок профилей. */}
        {project && (
          <div className="space-y-2 border-t border-border pt-2">
            <PanelSectionHeader title={t('projectTab.executor.title')} />
            <ProjectExecutorBlock
              project={project}
              canManage={canManageMcp}
              sessionId={sessionId ?? undefined}
              onUpdated={(updated) => {
                setProject(updated)
                useProjectsStore.getState().updateProjectInList(updated)
              }}
            />
          </div>
        )}

        {/* п.13: дефолтный агент/модель проекта и allowlist агентов/моделей. */}
        {project && (
          <div className="space-y-2 border-t border-border pt-2">
            <PanelSectionHeader title={t('projectTab.llm.title')} />
            <ProjectLlmBlock
              project={project}
              canManage={canManageMcp}
              sessionId={sessionId ?? undefined}
              onUpdated={(updated) => {
                setProject(updated)
                useProjectsStore.getState().updateProjectInList(updated)
              }}
            />
          </div>
        )}

        {/* PROP-133 §4: блок «Доступ» — три проекции состояния списка доступа. */}
        {canManageAccess && project && (
          <div className="space-y-2 border-t border-border pt-2" data-testid="project-access-section">
            <ProjectAccessBlock
              project={project}
              sessionId={sessionId ?? undefined}
              onUpdated={(updated) => {
                setProject(updated)
                useProjectsStore.getState().updateProjectInList(updated)
              }}
            />
          </div>
        )}
      </PanelBlock>

      {/* PROP-054: модальное рабочее окно (доска/ToDo/журнал/инварианты/статистика). */}
      <WorkModal
        open={workTab !== null}
        onOpenChange={(open) => {
          if (open) return
          setWorkTab(null)
          // Деталь проекта могла измениться (план/инварианты) — перечитываем её
          // точечно (не `loadProjects()`: список — сводки, он затирал бы панель).
          if (projectId) void useProjectsStore.getState().getProject(projectId)
        }}
        projectId={projectId}
        sessionId={sessionId}
        initialTab={workTab ?? 'board'}
        canEdit={canEditProject}
        canEditTodos={canEditTodos}
        testId="project-work-modal"
      />
    </PanelTab>
  )
}

/** Текст ошибки из неизвестного исключения. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Нужен ли явный `force` для удаления: сервер отдаёт `409 WORKTREE_DIRTY` с
 * `error.forceRequired = true` (ADR-114 §7.2) — молча снести незакоммиченные
 * изменения нельзя, поэтому UI показывает второй шаг подтверждения.
 */
function isForceRequired(err: unknown): boolean {
  const e = err as { forceRequired?: unknown; code?: unknown } | null
  return e?.forceRequired === true || e?.code === 'WORKTREE_DIRTY'
}

/**
 * ADR-114 §9: инвентарь worktree проекта — список записей с действиями
 * (создать/привязать/удалить/очистить).
 *
 * Источник истины — сервер (`GET /api/v2/projects/:id/worktrees`), live-обновление
 * — событие `worktree.updated` (стор `stores/worktreesStore.ts`). Привязка
 * сессии — `PATCH /api/v2/sessions/:id { worktreeId }`.
 */
function WorktreesBlock({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const { t } = useI18n()
  const { notify } = useNotification()

  const worktrees = useWorktreesStore((s) => s.byProject[projectId])
  const loading = useWorktreesStore((s) => Boolean(s.loadingByProject[projectId]))
  const error = useWorktreesStore((s) => s.error)
  const refresh = useWorktreesStore((s) => s.refresh)
  const createWorktree = useWorktreesStore((s) => s.create)
  const removeWorktree = useWorktreesStore((s) => s.remove)
  const pruneWorktrees = useWorktreesStore((s) => s.prune)
  const bindWorktree = useWorktreesStore((s) => s.bind)

  const sessions = useSessionsStore((s) => s.sessions)
  const currentSession = sessions.find((s) => s.id === sessionId)
  const boundWorktreeId = currentSession?.worktree?.worktree_id ?? null
  const sessionName = (id: string) => sessions.find((s) => s.id === id)?.name || id

  const [formOpen, setFormOpen] = useState(false)
  const [branch, setBranch] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)

  // Загрузка инвентаря worktree — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(loading && !worktrees)

  useEffect(() => {
    if (!projectId) return
    void refresh(projectId)
  }, [projectId, refresh])

  const handleCreate = async () => {
    if (busy) return
    setBusy(true)
    try {
      await createWorktree(projectId, {
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        ...(name.trim() ? { name: name.trim() } : {}),
      })
      setBranch('')
      setName('')
      setFormOpen(false)
      notify({ text: t('worktrees.created'), type: 'success', category: 'system', sessionId })
    } catch (err) {
      notify({ text: t('worktrees.createError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
    } finally {
      setBusy(false)
    }
  }

  /** Удаление worktree: подтверждение → (при `forceRequired`) второй шаг → повтор с `force`. */
  const handleRemove = async (worktree: WorktreeSummary) => {
    const ok = await confirm({
      title: t('worktrees.confirm.removeTitle'),
      message: t('worktrees.confirm.removeMessage', { name: worktree.name }),
      variant: 'danger',
    })
    if (!ok) return
    try {
      await removeWorktree(projectId, worktree.id)
      notify({ text: t('worktrees.removed'), type: 'success', category: 'system', sessionId })
      return
    } catch (err) {
      if (!isForceRequired(err)) {
        notify({ text: t('worktrees.removeError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
        return
      }
    }
    // Второй шаг: в worktree есть незакоммиченные изменения — удаление снимет
    // их вместе с каталогом (ADR-114 §7.2). Без явного подтверждения — отказ.
    const forced = await confirm({
      title: t('worktrees.confirm.forceTitle'),
      message: t('worktrees.confirm.forceMessage', { name: worktree.name }),
      variant: 'danger',
    })
    if (!forced) return
    try {
      await removeWorktree(projectId, worktree.id, { force: true })
      notify({ text: t('worktrees.removed'), type: 'success', category: 'system', sessionId })
    } catch (err) {
      notify({ text: t('worktrees.removeError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
    }
  }

  const handlePrune = async () => {
    const ok = await confirm({
      title: t('worktrees.confirm.pruneTitle'),
      message: t('worktrees.confirm.pruneMessage'),
      variant: 'warning',
    })
    if (!ok) return
    try {
      const result = await pruneWorktrees(projectId)
      notify({
        text: t('worktrees.pruned', { count: String(result.recordsRemoved) }),
        type: 'success',
        category: 'system',
        sessionId,
      })
    } catch (err) {
      notify({ text: t('worktrees.pruneError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
    }
  }

  const handleAttach = async (worktree: WorktreeSummary) => {
    try {
      await bindWorktree(sessionId, worktree.id)
      notify({ text: t('worktrees.session.bound', { name: worktree.name }), type: 'success', category: 'system', sessionId })
    } catch (err) {
      notify({ text: t('worktrees.session.bindError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
    }
  }

  const handleDetach = async () => {
    try {
      await bindWorktree(sessionId, null)
      notify({ text: t('worktrees.session.projectDir'), type: 'success', category: 'system', sessionId })
    } catch (err) {
      notify({ text: t('worktrees.session.bindError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
    }
  }

  return (
    <PanelSection
      title={t('worktrees.title')}
      count={worktrees === undefined ? undefined : String(worktrees.length)}
      testId="project-worktrees-section"
      actions={
        <>
          <PanelIconButton
            compact
            icon="delete-bin"
            label={t('worktrees.action.prune')}
            onClick={() => void handlePrune()}
            disabled={busy}
            testId="worktrees-prune"
          />
          <PanelAddButton
            label={t('worktrees.create')}
            onClick={() => setFormOpen((v) => !v)}
            testId="worktrees-create-toggle"
          />
        </>
      }
    >
    <div className="worktrees-panel space-y-2" data-testid="project-worktrees">
      {formOpen && (
        <div className="space-y-2 rounded-lg border border-border bg-surface-inset px-3 py-2" data-testid="worktrees-create-form">
          <PanelField label={t('worktrees.form.branch')}>
            <PanelInput
              type="text"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder={t('worktrees.form.branchPlaceholder')}
              aria-label={t('worktrees.form.branch')}
              className="font-mono"
              data-testid="worktrees-branch-input"
            />
          </PanelField>
          <PanelField label={t('worktrees.form.name')}>
            <PanelInput
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('worktrees.form.namePlaceholder')}
              aria-label={t('worktrees.form.name')}
              className="font-mono"
              data-testid="worktrees-name-input"
            />
          </PanelField>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.625rem] text-muted-foreground/60">{t('worktrees.form.hint')}</span>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleCreate()}
              disabled={busy}
              data-testid="worktrees-create-submit"
            >
              {t('worktrees.create')}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <div className="text-xs text-destructive" data-testid="worktrees-error">
          {t('worktrees.loadError', { error })}
        </div>
      )}

      {worktrees && worktrees.length === 0 && (
        <PanelSectionEmpty
          icon="git-branch"
          title={t('worktrees.empty')}
          hint={t('worktrees.emptyHint')}
          testId="worktrees-empty"
        />
      )}

      {worktrees && worktrees.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2" data-testid="worktrees-list">
          <ul className="space-y-2">
            {worktrees.map((worktree) => {
              const wtTestId = `worktree-${worktree.id}`
              const badges: PanelCardBadge[] = [
                { label: worktree.branch, tone: 'muted', testId: `${wtTestId}-branch` },
              ]
              if (worktree.dirty) {
                badges.push({ label: t('worktrees.badge.dirty'), tone: 'error' })
              }
              if (worktree.exists === false) {
                badges.push({ label: t('worktrees.badge.missing'), tone: 'muted' })
              }
              if (worktree.attachedSessionId) {
                badges.push({ label: t('worktrees.badge.attached'), tone: 'primary' })
              }
              return (
                <PanelCard
                  key={worktree.id}
                  testId={wtTestId}
                  title={worktree.name}
                  badges={badges}
                  details={{
                    testId: `${wtTestId}-details`,
                    content: (
                      <div className="flex flex-col gap-0.5">
                        <span className="break-all font-mono" dir="ltr">
                          {worktree.directory}
                        </span>
                        {worktree.attachedSessionId && (
                          <span>
                            {t('worktrees.row.session', {
                              name: sessionName(worktree.attachedSessionId),
                            })}
                          </span>
                        )}
                      </div>
                    ),
                  }}
                >
                  <div className="flex flex-wrap items-center justify-end gap-1">
                    {boundWorktreeId === worktree.id ? (
                      <Button
                        variant="outline-muted"
                        size="sm"
                        onClick={() => void handleDetach()}
                        data-testid={`worktree-${worktree.id}-detach`}
                      >
                        {t('worktrees.action.detach')}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void handleAttach(worktree)}
                        data-testid={`worktree-${worktree.id}-attach`}
                      >
                        {t('worktrees.action.attach')}
                      </Button>
                    )}
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => void handleRemove(worktree)}
                      data-testid={`worktree-${worktree.id}-remove`}
                    >
                      {t('worktrees.action.remove')}
                    </Button>
                  </div>
                </PanelCard>
              )
            })}
          </ul>
        </div>
      )}
    </div>
    </PanelSection>
  )
}

/** Debounce автосохранения настроек исполнения проекта (мс). */
const PROJECT_EXECUTOR_AUTOSAVE_DEBOUNCE_MS = 500

/**
 * PROP-135 Ф6a: профиль исполнения проекта и потолок разрешённых профилей.
 *
 * Автосохранение (как в `SessionSettingsTab`): селекты — сразу, списки — с
 * debounce ~500 мс; статус — тосты `panel.saved`/`panel.saveError` через
 * `usePanelSettingSave`. Кнопки «Сохранить» нет; «Сбросить» возвращает
 * значения формы к последним сохранённым (данные не чистит).
 *
 * ADR-135 (аддендум): пустой список разрешённых = «профилей нет» — селект
 * профиля заблокирован.
 */
function ProjectExecutorBlock({
  project,
  canManage,
  sessionId,
  onUpdated,
}: {
  project: ProjectData
  canManage: boolean
  sessionId?: string
  onUpdated: (updated: ProjectData) => void
}) {
  const { t } = useI18n()
  const { run, isPending } = usePanelSettingSave({ sessionId })

  const executor = project.executor ?? null
  const configuredProfile = executor?.profile ?? ''
  const configuredAllowed = executor?.allowedProfiles ?? []
  // PROP-135 (браузерный контур): отдельные значения браузерного пула.
  const configuredBrowserProfile = executor?.browserProfile ?? ''
  const configuredBrowserAllowed = executor?.allowedBrowserProfiles ?? []

  const [profiles, setProfiles] = useState<ExecutionProfilesDto | null>(null)
  const [profilesFailed, setProfilesFailed] = useState(false)
  const [profileDraft, setProfileDraft] = useState(configuredProfile)
  const [allowedDraft, setAllowedDraft] = useState<string[]>([...configuredAllowed])
  const [browserProfileDraft, setBrowserProfileDraft] = useState(configuredBrowserProfile)
  const [browserAllowedDraft, setBrowserAllowedDraft] = useState<string[]>([...configuredBrowserAllowed])

  /** Последние успешно сохранённые значения — «Сбросить» возвращает их. */
  const savedRef = useRef({
    profile: configuredProfile,
    allowed: [...configuredAllowed],
    browserProfile: configuredBrowserProfile,
    browserAllowed: [...configuredBrowserAllowed],
  })
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<(() => void) | null>(null)

  // Каталог профилей читается при открытии секции: он нужен и для селекта, и для
  // списка «разрешённых». Ошибка не блокирует вкладку — показываем текущее
  // значение (профиль по умолчанию неизвестен → нейтральная подпись).
  //
  // Только при праве управления: чтение `/execution/profiles` в managed — ADMIN/LEAD,
  // иначе редактор проекта получал бы 403 на каждом открытии вкладки.
  //
  // `executionRevision` — событие шины `execution.updated`: профиль могли
  // создать/переименовать в разделе «Исполнение», и селект должен увидеть новый
  // состав без перезагрузки страницы. Перечитывается только каталог: черновики
  // (`profileDraft`/`allowedDraft`/браузерные) сбрасывает лишь эффект ниже по
  // `executor`, так что начатая правка не теряется.
  const executionRevision = useExecutionProfilesStore((s) => s.revision)
  useEffect(() => {
    if (!canManage) return
    let cancelled = false
    Promise.resolve()
      .then(() => synthApi.getExecutionProfiles())
      .then((dto) => {
        if (cancelled) return
        setProfiles(dto)
        setProfilesFailed(false)
      })
      .catch(() => {
        if (cancelled) return
        setProfiles(null)
        setProfilesFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [canManage, executionRevision])

  // Изменения проекта извне секции (сохранение, другой клиент) синхронизируют черновик.
  // Потолок не задан (`null`/`undefined`) — проект не ограничивает: отмечаем
  // весь каталог (иначе селект был бы «выключен», хотя профиль разрешён).
  useEffect(() => {
    const execCatalog = (profiles?.profiles ?? []).map((name) => name.trim()).filter(Boolean)
    const browserCat = (profiles?.browserProfiles?.length
      ? profiles.browserProfiles
      : profiles?.browserDefaultProfile
        ? [profiles.browserDefaultProfile]
        : []
    ).map((name) => name.trim()).filter(Boolean)
    setProfileDraft(executor?.profile ?? '')
    setAllowedDraft([...(executor?.allowedProfiles ?? execCatalog)])
    setBrowserProfileDraft(executor?.browserProfile ?? '')
    setBrowserAllowedDraft([...(executor?.allowedBrowserProfiles ?? browserCat)])
    savedRef.current = {
      profile: executor?.profile ?? '',
      allowed: [...(executor?.allowedProfiles ?? execCatalog)],
      browserProfile: executor?.browserProfile ?? '',
      browserAllowed: [...(executor?.allowedBrowserProfiles ?? browserCat)],
    }
  }, [executor, profiles])

  // Опции: каталог инстанса + сохранённые значения проекта (даже если профиль
  // исчез из каталога — иначе текущий выбор нельзя было бы увидеть).
  const profileNames: string[] = []
  const seen = new Set<string>()
  const pushName = (name: string | undefined) => {
    const trimmed = (name ?? '').trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    profileNames.push(trimmed)
  }
  for (const name of profiles?.profiles ?? []) pushName(name)
  pushName(configuredProfile)
  for (const name of configuredAllowed) pushName(name)

  // Браузерный каталог — отдельный: `browserProfiles` (пусто → дефолт).
  const browserCatalog = (profiles?.browserProfiles?.length
    ? profiles.browserProfiles
    : profiles?.browserDefaultProfile
      ? [profiles.browserDefaultProfile]
      : []
  )
  const browserNames: string[] = []
  const pushBrowser = (name: string | undefined) => {
    const trimmed = (name ?? '').trim()
    if (!trimmed || browserNames.includes(trimmed)) return
    browserNames.push(trimmed)
  }
  for (const name of browserCatalog) pushBrowser(name)
  pushBrowser(configuredBrowserProfile)
  for (const name of configuredBrowserAllowed) pushBrowser(name)

  const saved = savedRef.current
  const dirty =
    profileDraft !== saved.profile ||
    browserProfileDraft !== saved.browserProfile ||
    allowedDraft.length !== saved.allowed.length ||
    allowedDraft.some((name) => !saved.allowed.includes(name)) ||
    browserAllowedDraft.length !== saved.browserAllowed.length ||
    browserAllowedDraft.some((name) => !saved.browserAllowed.includes(name))

  /** Сохранение текущих значений блока (общий шаг для immediate/debounce). */
  const saveExecutor = useCallback(() => {
    const values = {
      profile: profileDraft.trim(),
      allowed: [...allowedDraft],
      browserProfile: browserProfileDraft.trim(),
      browserAllowed: [...browserAllowedDraft],
    }
    void run({
      key: 'project-executor',
      run: async () => {
        const updated = await synthApi.updateProject(project.id, {
          executor: {
            // null сбрасывает профиль (наследование);
            // пустой список разрешённых = «профилей нет» (ADR-135).
            profile: values.profile || null,
            allowedProfiles: values.allowed,
            browserProfile: values.browserProfile || null,
            allowedBrowserProfiles: values.browserAllowed,
          },
        })
        return { updated, values }
      },
      onSuccess: ({ updated, values: savedValues }) => {
        savedRef.current = {
          profile: savedValues.profile,
          allowed: savedValues.allowed,
          browserProfile: savedValues.browserProfile,
          browserAllowed: savedValues.browserAllowed,
        }
        onUpdated(updated)
      },
      onError: () => {
        // Откат к сохранённым значениям (никаких «залипших» правок).
        const current = savedRef.current
        setProfileDraft(current.profile)
        setAllowedDraft([...current.allowed])
        setBrowserProfileDraft(current.browserProfile)
        setBrowserAllowedDraft([...current.browserAllowed])
      },
    })
  }, [allowedDraft, browserAllowedDraft, browserProfileDraft, onUpdated, profileDraft, project.id, run])

  // Автосохранение: селекты — сразу, списки — с debounce ~500 мс.
  useEffect(() => {
    if (!canManage || !dirty) return
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    pendingSaveRef.current = null
    const immediate =
      profileDraft !== savedRef.current.profile ||
      browserProfileDraft !== savedRef.current.browserProfile
    const save = () => {
      void saveExecutor()
    }
    if (immediate) {
      save()
    } else {
      pendingSaveRef.current = save
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null
        pendingSaveRef.current = null
        save()
      }, PROJECT_EXECUTOR_AUTOSAVE_DEBOUNCE_MS)
    }
  }, [allowedDraft, browserAllowedDraft, browserProfileDraft, canManage, dirty, profileDraft, saveExecutor])

  // Best-effort дофлаш отложенного сохранения при размонтировании.
  useEffect(() => {
    return () => {
      const flush = pendingSaveRef.current
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      pendingSaveRef.current = null
      flush?.()
    }
  }, [])

  /** «Сбросить»: значения формы возвращаются к сохранённым (данные не чистятся). */
  const handleReset = () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    pendingSaveRef.current = null
    const current = savedRef.current
    setProfileDraft(current.profile)
    setAllowedDraft([...current.allowed])
    setBrowserProfileDraft(current.browserProfile)
    setBrowserAllowedDraft([...current.browserAllowed])
  }

  const toggleAllowed = (name: string) => {
    setAllowedDraft((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    )
  }

  const toggleBrowserAllowed = (name: string) => {
    setBrowserAllowedDraft((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name],
    )
  }

  const defaultProfileLabel = profiles
    ? t('projectTab.executor.profileDefault', { profile: profiles.defaultProfile })
    : t('projectTab.executor.profileDefaultUnknown')
  const defaultBrowserProfileLabel = profiles?.browserDefaultProfile
    ? t('projectTab.executor.browserProfileDefault', { profile: profiles.browserDefaultProfile })
    : t('projectTab.executor.profileDefaultUnknown')

  // `inline` (standalone/hybrid): исполнение в процессе, профилей нет — селекторы
  // и сохранение неприменимы, показываем пояснение вместо контролов.
  if (profiles?.provider === 'inline') {
    return (
      <div className="flex min-w-0 flex-col gap-2" data-testid="project-executor">
        <div className="text-xs text-muted-foreground" data-testid="project-executor-not-applicable">
          {t('projectTab.executor.notApplicable')}
        </div>
      </div>
    )
  }

  const busy = isPending('project-executor')

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="project-executor">
      {/* Подсекция «Исполнитель». */}
      <div className="flex min-w-0 flex-col gap-2" data-testid="project-executor-exec">
        <span className="text-xs font-medium text-foreground">{t('projectTab.executor.execSection')}</span>
        <PanelField label={t('projectTab.executor.profile')}>
          <PanelSelect
            value={profileDraft}
            onChange={(e) => setProfileDraft(e.target.value)}
            disabled={!canManage || busy || allowedDraft.length === 0}
            aria-label={t('projectTab.executor.profile')}
            data-testid="project-executor-profile"
          >
            <option value="">{defaultProfileLabel}</option>
            {profileNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </PanelSelect>
        </PanelField>

        <div className="flex flex-col gap-1" data-testid="project-executor-allowed">
          <span className="text-xs text-muted-foreground">{t('projectTab.executor.allowed')}</span>
          {profileNames.length === 0 ? (
            <span className="text-[0.625rem] text-muted-foreground/60">
              {t('projectTab.executor.allowedEmpty')}
            </span>
          ) : (
            <div className="flex flex-wrap gap-x-3 gap-y-1.5" role="group" aria-label={t('projectTab.executor.allowed')}>
              {profileNames.map((name) => (
                <label key={name} className="flex items-center gap-1.5 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={allowedDraft.includes(name)}
                    onChange={() => toggleAllowed(name)}
                    disabled={!canManage || busy}
                    data-testid={`project-executor-allowed-${name}`}
                  />
                  <span className="font-mono">{name}</span>
                </label>
              ))}
            </div>
          )}
          <span className="text-[0.625rem] text-muted-foreground/60">
            {t('projectTab.executor.allowedHint')}
          </span>
        </div>
      </div>

      {/* Подсекция «Браузер» — те же строки, отдельный каталог. */}
      <div
        className="flex min-w-0 flex-col gap-2 border-t border-border/60 pt-3"
        data-testid="project-browser-profile"
      >
        <span className="text-xs font-medium text-foreground">{t('projectTab.executor.browserSection')}</span>
        <PanelField label={t('projectTab.executor.browserProfile')}>
          <PanelSelect
            value={browserProfileDraft}
            onChange={(e) => setBrowserProfileDraft(e.target.value)}
            disabled={!canManage || busy || browserAllowedDraft.length === 0}
            aria-label={t('projectTab.executor.browserProfile')}
            data-testid="project-browser-profile-select"
          >
            <option value="">{defaultBrowserProfileLabel}</option>
            {browserNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </PanelSelect>
        </PanelField>

        <div className="flex flex-col gap-1" data-testid="project-browser-allowed">
          <span className="text-xs text-muted-foreground">{t('projectTab.executor.allowedBrowserProfiles')}</span>
          {browserNames.length === 0 ? (
            <span className="text-[0.625rem] text-muted-foreground/60">
              {t('projectTab.executor.allowedEmpty')}
            </span>
          ) : (
            <div
              className="flex flex-wrap gap-x-3 gap-y-1.5"
              role="group"
              aria-label={t('projectTab.executor.allowedBrowserProfiles')}
            >
              {browserNames.map((name) => (
                <label key={name} className="flex items-center gap-1.5 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={browserAllowedDraft.includes(name)}
                    onChange={() => toggleBrowserAllowed(name)}
                    disabled={!canManage || busy}
                    data-testid={`project-browser-allowed-${name}`}
                  />
                  <span className="font-mono">{name}</span>
                </label>
              ))}
            </div>
          )}
          <span className="text-[0.625rem] text-muted-foreground/60">
            {t('projectTab.executor.allowedBrowserProfilesHint')}
          </span>
        </div>
      </div>

      {profilesFailed && (
        <div className="text-[0.625rem] text-status-warning" data-testid="project-executor-profiles-error">
          {t('projectTab.executor.profilesLoadError')}
        </div>
      )}

      {canManage ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleReset}
            disabled={busy || !dirty}
            data-testid="project-executor-reset"
            className="rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-interactive-hover transition-colors disabled:opacity-50"
          >
            {t('projectTab.executor.reset')}
          </button>
        </div>
      ) : (
        <div className="text-[0.625rem] text-muted-foreground/70" data-testid="project-executor-readonly">
          {t('projectTab.executor.readOnly')}
        </div>
      )}
    </div>
  )
}

/**
 * ADR-071 §2.4 / PROP-146: проектный скоуп MCP.
 *
 * Список — `knownServers` проекта: instance-записи (`scopeId: null`) плюс
 * **проектные** записи этого проекта. Разделение прав следует модели PROP-146:
 *
 * - instance-запись — проект управляет только тумблерами «Доступен»/
 *   «По умолчанию» (сам сервер принадлежит инстансу);
 * - проектная запись (`origin: 'project'`) — принадлежит проекту: здесь её
 *   создают, правят и удаляют. `stdio` в проекте запрещён (запуск процесса —
 *   произвольный код на инстансе), поэтому форма предлагает только http/sse.
 */
function ProjectMcpBlock({
  projectId,
  mcp,
  registry,
  sources,
  remote,
  failed,
  onToggle,
  isPending,
  onRegistryChanged,
}: {
  /** Проект скоупа — им же помечается создаваемая проектная запись (PROP-146). */
  projectId: string
  mcp: ProjectMcpResponse | null
  registry: McpRegistryEntry[]
  /**
   * PROP-125: источник каждого известного сервера (`local`/`server`).
   * Отсутствие карты — источник неизвестен, бейдж «серверный» не рисуется.
   */
  sources: Record<string, 'local' | 'server'>
  /** Проект удалённого мира гибрида — все его серверы живут на сервере. */
  remote?: boolean
  failed?: boolean
  onToggle: (name: string, kind: 'enabled' | 'defaultOn') => void
  isPending: (name: string) => boolean
  /** PROP-146: перечитать скоуп и реестр после правки проектных записей. */
  onRegistryChanged: () => void
}) {
  const { t, locale } = useI18n()
  const { notify } = useNotification()
  const addRegistryEntry = useMcpStore((s) => s.addRegistryEntry)
  const updateRegistryEntry = useMcpStore((s) => s.updateRegistryEntry)
  const deleteRegistryEntry = useMcpStore((s) => s.deleteRegistryEntry)

  /**
   * Редактор **проектной** записи реестра (PROP-146).
   *
   * - скоуп (`origin: 'project'` + `projectId`) задаётся только при создании:
   *   для сервера он неизменяем (`MCP_SCOPE_IMMUTABLE`);
   * - флаг `enabledByDefault` («включён по умолчанию для новых проектов») —
   *   свойство instance-записи, проектной он не отправляется.
   */
  const editor = useMcpRegistryEditor({
    addEntry: async (input) => {
      await addRegistryEntry({
        name: input.name,
        config: input.config,
        origin: 'project',
        projectId,
        remoteMode: input.remoteMode,
      })
      onRegistryChanged()
    },
    updateEntry: async (id, input) => {
      await updateRegistryEntry(id, {
        name: input.name,
        config: input.config,
        remoteMode: input.remoteMode,
      })
      onRegistryChanged()
    },
    deleteEntry: async (id) => {
      await deleteRegistryEntry(id)
      onRegistryChanged()
    },
    // Ошибка сервера — как есть; исключение — запрет stdio в проекте
    // (`MCP_PROJECT_STDIO_FORBIDDEN`, PROP-146) и отказы секретов vault
    // (`MCP_SECRET_*`, PROP-145): оба приходят машинными кодами и переводятся
    // тем же правилом, что и в сторе (`mcpRegistryErrorMessage`), иначе
    // пользователю ушла бы серверная строка.
    onError: (message, error) => {
      notify({
        text: t('projectTab.mcp.saveError', { error: mcpRegistryErrorMessage(error, message) }),
        type: 'error',
        category: 'error',
      })
    },
  })

  // PROP-145: подписи ссылок на секреты vault в списке серверов проекта.
  const secretLabel = useMcpSecretLabels(registry.map((entry) => entry.config.auth))
  // Загрузка MCP-скоупа проекта — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(!mcp && !failed)

  const form = editor.editing ? (
    <McpRegistryForm
      title={editor.editing === '__new__' ? t('projectTab.mcp.newServer') : t('projectTab.mcp.editServer')}
      editing={editor.editing !== '__new__'}
      name={editor.formName}
      onNameChange={editor.setFormName}
      config={editor.formConfig}
      onConfigChange={editor.updateConfig}
      allowStdio={false}
      typeDescription={t('projectTab.mcp.httpOnly')}
      // PROP-145: проектная запись может ссылаться на секреты своего проекта
      // (и на instance-секреты) — скоуп передаётся форме, чтобы он знал список.
      projectId={projectId}
      saving={editor.savingForm}
      onSave={editor.handleSave}
      onCancel={editor.closeForm}
    />
  ) : null

  if (!mcp) {
    // Отказ загрузки — пустое состояние с причиной (иначе блок висел бы
    // «Загрузка…» вечно: повтора запроса у панели нет).
    if (failed) {
      return (
        <PanelSection title={t('projectTab.mcp.title')}>
          <PanelSectionEmpty
            icon="plug"
            title={t('projectTab.mcp.loadError')}
            testId="project-mcp-error"
          />
        </PanelSection>
      )
    }
    return null
  }

  const entryByName = new Map(registry.map((entry) => [entry.name, entry]))

  return (
    <PanelSection
      title={t('projectTab.mcp.title')}
      count={String(mcp.knownServers.length)}
      testId="project-mcp-section"
      actions={
        !editor.editing ? (
          <PanelAddButton
            label={t('projectTab.mcp.addServer')}
            onClick={editor.openAdd}
            testId="project-mcp-add"
          />
        ) : undefined
      }
    >
    <div className="flex flex-col gap-2" data-testid="project-mcp-block">
      {form}

      {mcp.knownServers.length === 0 ? (
        <PanelSectionEmpty
          icon="plug"
          title={t('projectTab.mcp.empty')}
          testId="project-mcp-empty"
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-2" data-testid="project-mcp-list">
          <ul className="space-y-2">
            {mcp.knownServers.map((name) => {
              const entry = entryByName.get(name)
              // PROP-146: проектная запись проекта — своя у проекта, поэтому его
              // имя/подключение правятся здесь, а не в админской панели.
              const isProjectEntry = entry?.origin === 'project'
              // PROP-125: серверный источник — по карте источников или по удалённому проекту.
              const isServerSource = sources[name] === 'server' || remote === true
              const enabled = mcp.enabled.includes(name) || mcp.defaultOn.includes(name)
              const defaultOn = mcp.defaultOn.includes(name)
              const mcpTestId = `project-mcp-${name}`
              const badges: PanelCardBadge[] = []
              if (entry) {
                badges.push({
                  label: isProjectEntry
                    ? t('projectTab.mcp.originProject')
                    : t('projectTab.mcp.originInstance'),
                  tone: isProjectEntry ? 'muted' : 'primary',
                  testId: `${mcpTestId}-origin`,
                })
              }
              if (isServerSource) {
                badges.push({
                  label: t('projectTab.mcp.source.server'),
                  tone: 'primary',
                  testId: `${mcpTestId}-source`,
                })
              }
              // PROP-145: запись со ссылкой на секрет vault — имя секрета
              // (значения секрета в UI нет).
              if (entry?.config.auth?.kind === 'secret') {
                const label = secretLabel(entry.config.auth)
                if (label !== null) {
                  badges.push({
                    label,
                    tone: 'muted',
                    testId: `${mcpTestId}-secret`,
                  })
                }
              }
              const detailsText = isProjectEntry
                ? t('projectTab.mcp.projectHint')
                : entry
                  ? t('projectTab.mcp.systemHint')
                  : undefined
              // Автор и время добавления записи реестра — в «Подробностях» карточки.
              const detailFields: PanelCardField[] = []
              if (entry?.author) {
                detailFields.push({
                  label: t('mcp.field.author'),
                  value: entry.author.username ?? entry.author.userId,
                })
              }
              if (entry?.createdAt) {
                detailFields.push({
                  label: t('mcp.field.createdAt'),
                  value: formatDateTime(entry.createdAt, locale),
                })
              }
              return (
                <PanelCard
                  key={name}
                  testId={mcpTestId}
                  title={name}
                  badges={badges}
                  aside={
                    isProjectEntry ? undefined : (
                      <>
                        <label className="flex items-center gap-1">
                          <span className="text-[0.625rem] text-muted-foreground">{t('projectTab.mcp.available')}</span>
                          <Toggle
                            enabled={enabled}
                            onToggle={() => onToggle(name, 'enabled')}
                            pending={isPending(name)}
                            ariaLabel={`${name}: ${t('projectTab.mcp.available')}`}
                          />
                        </label>
                        <label className="flex items-center gap-1">
                          <span className="text-[0.625rem] text-muted-foreground">{t('projectTab.mcp.defaultOn')}</span>
                          <Toggle
                            enabled={defaultOn}
                            onToggle={() => onToggle(name, 'defaultOn')}
                            pending={isPending(name)}
                            ariaLabel={`${name}: ${t('projectTab.mcp.defaultOn')}`}
                          />
                        </label>
                      </>
                    )
                  }
                  details={
                    detailsText || detailFields.length > 0
                      ? {
                          testId: `${mcpTestId}-details`,
                          ...(detailFields.length > 0 ? { fields: detailFields } : {}),
                          ...(detailsText
                            ? { content: <span className="text-xs">{detailsText}</span> }
                            : {}),
                        }
                      : undefined
                  }
                  actions={
                    isProjectEntry
                      ? [
                          {
                            key: 'edit',
                            icon: 'edit-2',
                            label: t('mcp.edit'),
                            onClick: () => entry && editor.openEdit(entry),
                            testId: `${mcpTestId}-edit`,
                          },
                          {
                            key: 'delete',
                            icon: 'delete-bin',
                            label: t('mcp.delete'),
                            onClick: () => entry && void editor.requestDelete(entry),
                            destructive: true,
                            testId: `${mcpTestId}-delete`,
                          },
                        ]
                      : undefined
                  }
                />
              )
            })}
          </ul>
        </div>
      )}

    </div>
    </PanelSection>
  )
}

/** ADR-126 §11: проектный скоуп скиллов — «Доступен» и «Включён по умолчанию». */
function ProjectSkillsBlock({
  skills,
  failed,
  isPending,
  onToggle,
}: {
  skills: ProjectSkillsResponse | null
  failed?: boolean
  isPending: (name: string) => boolean
  onToggle: (name: string, kind: 'enabled' | 'defaultOn') => void
}) {
  const { t } = useI18n()

  // Загрузка skill-скоупа проекта — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(!skills && !failed)

  if (!skills) {
    if (failed) {
      return (
        <div
          className="rounded-lg border border-border bg-surface-inset px-3 py-2"
          data-testid="project-skills-error"
        >
          <div className="text-xs text-destructive">{t('projectTab.skills.loadError')}</div>
        </div>
      )
    }
    return null
  }

  if (skills.skills.length === 0) {
    return (
      <PanelSectionEmpty
        icon="tools"
        title={t('projectTab.skills.empty')}
        testId="project-skills-empty"
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="project-skills-list">
      <ul className="space-y-2">
        {skills.skills.map((skill: EffectiveSkillEntry) => {
          const enabled = skills.enabled.includes(skill.name) || skills.defaultOn.includes(skill.name)
          const defaultOn = skills.defaultOn.includes(skill.name)
          const skillTestId = `project-skill-${skill.name}`
          const badges: PanelCardBadge[] = [
            { label: t(`skills.scope.${skill.scope}`), tone: 'muted' },
          ]
          if (!skill.trusted) {
            badges.push({ label: t('skills.untrusted'), tone: 'error' })
          }
          return (
            <PanelCard
              key={skill.name}
              testId={skillTestId}
              title={skill.name}
              badges={badges}
              aside={
                <>
                  <label className="flex items-center gap-1">
                    <span className="text-[0.625rem] text-muted-foreground">{t('projectTab.skills.available')}</span>
                    <Toggle
                      enabled={enabled}
                      onToggle={() => onToggle(skill.name, 'enabled')}
                      pending={isPending(skill.name)}
                      ariaLabel={`${skill.name}: ${t('projectTab.skills.available')}`}
                    />
                  </label>
                  <label className="flex items-center gap-1">
                    <span className="text-[0.625rem] text-muted-foreground">{t('projectTab.skills.defaultOn')}</span>
                    <Toggle
                      enabled={defaultOn}
                      onToggle={() => onToggle(skill.name, 'defaultOn')}
                      pending={isPending(skill.name)}
                      ariaLabel={`${skill.name}: ${t('projectTab.skills.defaultOn')}`}
                    />
                  </label>
                </>
              }
              details={
                skill.description
                  ? { testId: `${skillTestId}-details`, content: <span className="text-xs">{skill.description}</span> }
                  : undefined
              }
            />
          )
        })}
      </ul>
    </div>
  )
}

/** Окно автосохранения формы доступа (мс), как у остальных настроек панели. */
const PROJECT_ACCESS_AUTOSAVE_DEBOUNCE_MS = 500

/** Черновик формы доступа для сравнения/автосохранения. */
interface AccessDraftSnapshot {
  projection: ProjectAccessProjection
  members: Record<string, ProjectGrantRole>
  everyoneRole: ProjectGrantRole
  groupMembers: Record<string, ProjectGrantRole>
}

function accessSnapshotOf(project: ProjectData): AccessDraftSnapshot {
  return {
    projection: accessProjectionOf(project),
    members: draftMembersOf(project),
    everyoneRole: everyoneRoleOf(project),
    groupMembers: draftGroupMembersOf(project),
  }
}

/** Стабильный ключ черновика (порядок ключей записей не важен). */
function accessDraftKey(snapshot: AccessDraftSnapshot): string {
  const entries = (record: Record<string, ProjectGrantRole>) =>
    Object.keys(record).sort().map((key) => [key, record[key]])
  return JSON.stringify([
    snapshot.projection,
    entries(snapshot.members),
    snapshot.everyoneRole,
    entries(snapshot.groupMembers),
  ])
}

/**
 * PROP-133 §4: блок «Доступ» — три проекции состояния списка доступа.
 *
 * Проекции — **не отдельный флаг**, а три состояния одного списка (PROP-133):
 * «Только автору» / «Только выбранным» / «Всем пользователям». Текущая
 * проекция берётся из DTO (`visibility`, производное сервером), сохранение
 * уходит **одним** `PUT /projects/:id` с полной заменой `members`,
 * `group_members` и `everyone_role` (PROP-133 §3.1).
 *
 * Гранты группам (ADR-140 Ф2) — в том же списке доступа: выбор доступен
 * только там, где сервер объявил фичу `features.users`
 * (`GET /api/v2/meta`): в standalone раздела пользователей нет, поэтому
 * предлагается только «Только автору» (read-only).
 */
function ProjectAccessBlock({
  project,
  sessionId,
  onUpdated,
}: {
  project: ProjectData
  sessionId?: string
  onUpdated: (updated: ProjectData) => void
}) {
  const { t } = useI18n()
  const { run } = usePanelSettingSave({ sessionId })

  // Признак «инстанс обслуживает /users*» (PROP-125): без него выбирать
  // участников нечем (и эндпоинта может не быть вовсе).
  const hasUsers = useInstanceCapabilitiesStore(selectHasFeature('users'))
  useEffect(() => {
    void useInstanceCapabilitiesStore.getState().load()
  }, [])
  const directory = useUsersDirectory(hasUsers)
  const groupsCatalog = useGroupsCatalog(hasUsers)

  // Загрузка каталогов доступа — общей полосой вкладки, без строк в потоке.
  usePanelTabLoading(directory.loading || groupsCatalog.loading)

  const [projection, setProjection] = useState<ProjectAccessProjection>(() =>
    accessProjectionOf(project),
  )
  const [members, setMembers] = useState<Record<string, ProjectGrantRole>>(() =>
    draftMembersOf(project),
  )
  const [everyoneRole, setEveryoneRole] = useState<ProjectGrantRole>(() =>
    everyoneRoleOf(project),
  )
  // ADR-140 Ф2: гранты группам (`имя группы → роль`). Черновик сеется из
  // DTO, а не из каталога: грант вне каталога не должен потеряться.
  const [groupMembers, setGroupMembers] = useState<Record<string, ProjectGrantRole>>(() =>
    draftGroupMembersOf(project),
  )

  // Автосохранение: ключ текущего черновика vs последнего сохранённого.
  const draftSnapshot: AccessDraftSnapshot = { projection, members, everyoneRole, groupMembers }
  const draftKey = accessDraftKey(draftSnapshot)
  const draftRef = useRef<AccessDraftSnapshot>(draftSnapshot)
  draftRef.current = draftSnapshot
  const savedKeyRef = useRef(draftKey)
  const projectRef = useRef(project)
  projectRef.current = project

  // Синхронизация с сервером: внешнее изменение (`project.updated`) или ответ
  // на нашу же запись применяются, только если нет незавершённых локальных
  // правок — иначе ответ затирал бы то, что пользователь успел изменить.
  useEffect(() => {
    if (accessDraftKey(draftRef.current) !== savedKeyRef.current) return
    const next = accessSnapshotOf(project)
    savedKeyRef.current = accessDraftKey(next)
    setProjection(next.projection)
    setMembers(next.members)
    setEveryoneRole(next.everyoneRole)
    setGroupMembers(next.groupMembers)
  }, [project])

  /** Автосохранение доступа: черновик уходит на сервер через debounce. */
  const persistAccess = async (): Promise<void> => {
    const next = draftRef.current
    const key = accessDraftKey(next)
    if (key === savedKeyRef.current) return
    const body = buildProjectAccessBody(
      next.projection,
      next.members,
      next.everyoneRole,
      next.groupMembers,
    )
    await run({
      key: 'project-access',
      run: () => synthApi.updateProject(projectRef.current.id, body),
      onSuccess: (updated) => {
        const server = accessSnapshotOf(updated)
        savedKeyRef.current = accessDraftKey(server)
        if (accessDraftKey(draftRef.current) === key) {
          setProjection(server.projection)
          setMembers(server.members)
          setEveryoneRole(server.everyoneRole)
          setGroupMembers(server.groupMembers)
        }
        onUpdated(updated)
      },
      // Ошибка: тост уже показан хуком — откатываем черновик к серверному.
      onError: () => {
        const fallback = accessSnapshotOf(projectRef.current)
        savedKeyRef.current = accessDraftKey(fallback)
        setProjection(fallback.projection)
        setMembers(fallback.members)
        setEveryoneRole(fallback.everyoneRole)
        setGroupMembers(fallback.groupMembers)
      },
      // 403 — нет права управлять доступом; 400 — недопустимое состояние
      // (например, роль владельца понижена). Остальное — общий текст панели.
      errorKey: (err) => {
        const status = (err as { status?: number })?.status
        if (status === 403) return 'project.access.forbidden'
        if (status === 400) return 'project.access.invalid'
        return 'panel.saveError'
      },
    })
  }

  useEffect(() => {
    if (draftKey === savedKeyRef.current) return
    const timer = setTimeout(() => {
      void persistAccess()
    }, PROJECT_ACCESS_AUTOSAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [draftKey])

  const userLabel = (id: string): string => {
    const found = directory.users.find((u) => u.id === id)
    if (found) return found.display_name || found.username
    return id
  }

  /** Имена групп, известные загруженному каталогу. */
  const catalogGroupNames = groupsCatalog.groups.map((g) => g.name)

  /** Выбранные группы: из каталога и «вне каталога» (грант сохранён, а группы в каталоге нет). */
  const selectedGroupNames = Object.keys(groupMembers)
  const groupsInCatalog = selectedGroupNames.filter((name) => catalogGroupNames.includes(name))
  const groupsOutsideCatalog = selectedGroupNames.filter(
    (name) => !catalogGroupNames.includes(name),
  )

  /** Смена проекции — переход между состояниями одного списка доступа. */
  const handleProjectionChange = (next: ProjectAccessProjection) => {
    if (next === projection) return
    // Правило перехода — в `lib/projectAccess` (единственный источник правды).
    const draft = projectAccessDraftAfterProjection(
      next,
      projection,
      members,
      everyoneRole,
      groupMembers,
    )
    setProjection(draft.projection)
    setMembers(draft.members)
    setEveryoneRole(draft.everyoneRole)
    setGroupMembers(draft.groupMembers)
  }

  const handleMembersChange = (next: string[]) => {
    setMembers((prev) => {
      const out: Record<string, ProjectGrantRole> = {}
      for (const id of next) out[id] = prev[id] ?? 'viewer'
      return out
    })
  }

  const handleRoleChange = (id: string, role: ProjectGrantRole) => {
    setMembers((prev) => ({ ...prev, [id]: role }))
  }

  /**
   * ADR-140 Ф2: смена набора групп из мультиселекта.
   *
   * `MultiSelectField` отдаёт только те значения, что есть в `options`
   * (известный баг `toggle` — значения вне каталога выпадают из результата).
   * Поэтому гранты вне каталога **мержим обратно**: иначе полная замена
   * `group_members` тихо удалила бы их. Снять такой грант можно явной
   * кнопкой «снять» в строке «не в каталоге».
   */
  const handleGroupMembersChange = (next: string[]) => {
    setGroupMembers((prev) => {
      const out: Record<string, ProjectGrantRole> = {}
      for (const [name, role] of Object.entries(prev)) {
        if (!catalogGroupNames.includes(name)) out[name] = role
      }
      for (const rawName of next) {
        const name = rawName.trim()
        if (!name) continue
        out[name] = prev[name] ?? 'viewer'
      }
      return out
    })
  }

  const handleGroupRoleChange = (name: string, role: ProjectGrantRole) => {
    setGroupMembers((prev) => ({ ...prev, [name]: role }))
  }

  /** Явное снятие гранта группе (единственный способ снять грант вне каталога). */
  const handleRemoveGroup = (name: string) => {
    setGroupMembers((prev) => {
      if (!(name in prev)) return prev
      const out = { ...prev }
      delete out[name]
      return out
    })
  }

  const projectionOptions: { value: ProjectAccessProjection; label: string }[] = hasUsers
    ? [
        { value: 'author', label: t('project.access.author') },
        { value: 'selected', label: t('project.access.selected') },
        { value: 'all', label: t('project.access.all') },
      ]
    : [{ value: 'author', label: t('project.access.author') }]

  const selectedIds = Object.keys(members)

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="project-access">
      <PanelSectionHeader title={t('project.access.title')} />
      <ProjectAccessProjectionField
        value={projection}
        options={projectionOptions}
        onChange={handleProjectionChange}
        ariaLabel={t('project.access.title')}
        disabled={!hasUsers}
        testIdPrefix="project-access"
      />

      {!hasUsers && (
        <div
          className="text-[0.625rem] text-muted-foreground/60"
          data-testid="project-access-single-user"
        >
          {t('project.access.singleUser')}
        </div>
      )}

      {hasUsers && projection === 'selected' && (
        <div className="flex min-w-0 flex-col gap-2" data-testid="project-access-selected-users">
          <PanelInput
            type="search"
            value={directory.query}
            onChange={(e) => directory.setQuery(e.target.value)}
            placeholder={t('project.access.usersSearch')}
            aria-label={t('project.access.usersSearch')}
            data-testid="project-access-user-search"
          />
          <MultiSelectField
            label={t('project.access.users')}
            values={selectedIds}
            options={directory.users.map((u) => ({
              value: u.id,
              label: u.display_name || u.username,
            }))}
            onChange={handleMembersChange}
            testIdPrefix="project-access-user"
            emptyText={directory.loading ? undefined : t('project.access.usersEmpty')}
          />
          {directory.failed && (
            <div
              className="text-[0.625rem] text-destructive"
              data-testid="project-access-users-error"
            >
              {t('project.access.usersLoadError')}
            </div>
          )}
          {selectedIds.length > 0 && (
            <ul className="space-y-2" data-testid="project-access-roles">
              {selectedIds.map((id) => (
                <PanelCard
                  key={id}
                  testId={`project-access-user-role-${id}`}
                  title={userLabel(id)}
                  badges={[
                    {
                      label: t(`project.access.role.${members[id]}`),
                      tone: members[id] === 'editor' ? 'primary' : 'muted',
                      testId: `project-access-user-role-badge-${id}`,
                    },
                  ]}
                  aside={
                    <PanelSelect
                      value={members[id]}
                      onChange={(e) =>
                        handleRoleChange(id, e.target.value as ProjectGrantRole)
                      }
                      aria-label={t('project.access.roleOf', { name: userLabel(id) })}
                      data-testid={`project-access-role-${id}`}
                      className="shrink-0"
                    >
                      <option value="viewer">{t('project.access.role.viewer')}</option>
                      <option value="editor">{t('project.access.role.editor')}</option>
                    </PanelSelect>
                  }
                />
              ))}
            </ul>
          )}

          {/* ADR-140 Ф2: гранты группам — вторая ось того же списка доступа. */}
          <div className="flex min-w-0 flex-col gap-2" data-testid="project-access-groups">
            <PanelInput
              type="search"
              value={groupsCatalog.query}
              onChange={(e) => groupsCatalog.setQuery(e.target.value)}
              placeholder={t('project.access.groups.search')}
              aria-label={t('project.access.groups.search')}
              data-testid="project-access-group-search"
            />
            <MultiSelectField
              label={t('project.access.groups.title')}
              values={selectedGroupNames}
              options={groupsCatalog.groups.map((g) => ({ value: g.name, label: g.name }))}
              onChange={handleGroupMembersChange}
              testIdPrefix="project-access-group"
              emptyText={
                groupsCatalog.loading ? undefined : t('project.access.groups.empty')
              }
            />
            {groupsCatalog.failed && (
              <div
                className="text-[0.625rem] text-destructive"
                data-testid="project-access-groups-error"
              >
                {t('project.access.groups.loadError')}
              </div>
            )}
            {selectedGroupNames.length > 0 && (
              <ul className="space-y-2" data-testid="project-access-group-roles">
                {groupsInCatalog.map((name) => (
                  <PanelCard
                    key={name}
                    testId={`project-access-group-card-${name}`}
                    title={name}
                    badges={[
                      {
                        label: t(`project.access.role.${groupMembers[name]}`),
                        tone: groupMembers[name] === 'editor' ? 'primary' : 'muted',
                        testId: `project-access-group-role-badge-${name}`,
                      },
                    ]}
                    aside={
                      <PanelSelect
                        value={groupMembers[name]}
                        onChange={(e) =>
                          handleGroupRoleChange(name, e.target.value as ProjectGrantRole)
                        }
                        aria-label={t('project.access.groups.roleOf', { name })}
                        data-testid={`project-access-group-role-${name}`}
                        className="shrink-0"
                      >
                        <option value="viewer">{t('project.access.role.viewer')}</option>
                        <option value="editor">{t('project.access.role.editor')}</option>
                      </PanelSelect>
                    }
                  />
                ))}
                {/* Грант вне каталога: сохраняем и даём снять явно. */}
                {groupsOutsideCatalog.map((name) => (
                  <PanelCard
                    key={name}
                    testId={`project-access-group-outside-${name}`}
                    title={t('project.access.groups.notInCatalog', { name })}
                    badges={[
                      {
                        label: t(`project.access.role.${groupMembers[name]}`),
                        tone: groupMembers[name] === 'editor' ? 'primary' : 'muted',
                        testId: `project-access-group-role-badge-${name}`,
                      },
                    ]}
                    aside={
                      <PanelSelect
                        value={groupMembers[name]}
                        onChange={(e) =>
                          handleGroupRoleChange(name, e.target.value as ProjectGrantRole)
                        }
                        aria-label={t('project.access.groups.roleOf', { name })}
                        data-testid={`project-access-group-role-${name}`}
                        className="shrink-0"
                      >
                        <option value="viewer">{t('project.access.role.viewer')}</option>
                        <option value="editor">{t('project.access.role.editor')}</option>
                      </PanelSelect>
                    }
                    actions={[
                      {
                        key: 'remove',
                        icon: 'close',
                        label: t('project.access.groups.remove'),
                        onClick: () => handleRemoveGroup(name),
                        destructive: true,
                        testId: `project-access-group-remove-${name}`,
                      },
                    ]}
                  />
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {hasUsers && projection === 'all' && (
        <label
          className="flex items-center justify-between gap-2 text-xs text-foreground"
          data-testid="project-access-all-editor"
        >
          <span className="min-w-0">{t('project.access.allowEdit')}</span>
          <Toggle
            enabled={everyoneRole === 'editor'}
            onToggle={() => setEveryoneRole(everyoneRole === 'editor' ? 'viewer' : 'editor')}
            ariaLabel={t('project.access.allowEdit')}
          />
        </label>
      )}
    </div>
  )
}

/**
 * ADR-140 Ф3: блок «Владение» — передача владения проектом.
 *
 * Право передачи — **не** «управление содержимым»: текущий владелец или
 * `ADMIN` (`LEAD`, участники с ролью `owner` и `EDITOR` — нет; серверный
 * `canTransfer`). UI лишь прячет недоступное действие, enforcement — на сервере.
 *
 * Каталог пользователей грузится только тем, кто может передавать владение:
 * остальным выбирать некому, а каталог — лишний запрос. Владелец показывается
 * по `owner_id`, а имя (`display_name`) — когда каталог загружен.
 */
function ProjectOwnershipBlock({
  project,
  sessionId,
  onUpdated,
}: {
  project: ProjectData
  sessionId?: string
  onUpdated: (updated: ProjectData) => void
}) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const user = useAuthStore((s) => s.user)

  // Признак «инстанс обслуживает /users*» (PROP-125): без него выбирать
  // получателя нечем (и эндпоинта может не быть вовсе).
  const hasUsers = useInstanceCapabilitiesStore(selectHasFeature('users'))
  useEffect(() => {
    void useInstanceCapabilitiesStore.getState().load()
  }, [])

  const isOwner = Boolean(user) && project.owner_id === user?.id
  const isAdmin = (user?.roles ?? []).includes('ADMIN')
  const canTransfer = hasUsers && Boolean(user) && (isOwner || isAdmin)
  const directory = useUsersDirectory(canTransfer)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingUserId, setPendingUserId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Защита от двойной отправки: `busy` в состоянии обновляется не сразу,
  // а два клика подряд успевают пройти до ререндера (защита — на ref).
  const busyRef = useRef(false)

  // Загрузка каталога получателей — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(canTransfer && pickerOpen && directory.loading)

  const owner = directory.users.find((u) => u.id === project.owner_id)
  const ownerLabel = owner ? owner.display_name || owner.username : project.owner_id

  /**
   * Получатели: текущий владелец не предлагается (передача самому себе —
   * ошибка сервера), как и сам пользователь (то же ограничение сервера).
   * Сервисные идентичности (`service:<keyId>`) — не люди.
   */
  const candidates = directory.users.filter(
    (u) => u.id !== project.owner_id && u.id !== user?.id && !u.id.startsWith('service:'),
  )
  const pendingUser = pendingUserId
    ? (directory.users.find((u) => u.id === pendingUserId) ?? null)
    : null

  const performTransfer = async (targetId: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      const updated = await useProjectsStore.getState().transferProject(project.id, targetId)
      if (!updated) return
      onUpdated(updated)
      setPickerOpen(false)
      notify({
        text: t('project.access.transfer.success'),
        type: 'success',
        category: 'system',
        sessionId: sessionId || undefined,
      })
    } catch (err) {
      // 403 — нет права передавать; 400 — недопустимый получатель
      // (неизвестный/неактивный, передача самому себе, сервисная личность).
      const status = (err as { status?: number })?.status
      const text =
        status === 403
          ? t('project.access.transfer.forbidden')
          : status === 400
            ? t('project.access.transfer.invalid')
            : `${t('project.access.transfer.error')}: ${err instanceof Error ? err.message : String(err)}`
      notify({
        text,
        type: 'error',
        category: 'error',
        sessionId: sessionId || undefined,
      })
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="project-transfer">
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-xs text-muted-foreground">
          {t('project.access.transfer.owner')}
        </span>
        <span
          className="min-w-0 flex-1 truncate text-right text-xs text-foreground"
          data-testid="project-transfer-owner"
        >
          {ownerLabel}
        </span>
        {canTransfer && (
          <PanelIconButton
            compact
            icon="arrow-left-right"
            label={t('project.access.transfer.action')}
            onClick={() => setPickerOpen((v) => !v)}
            disabled={busy}
            testId="project-transfer-open"
          />
        )}
      </div>

      {canTransfer && pickerOpen && (
        <div className="flex min-w-0 flex-col gap-1.5" data-testid="project-transfer-picker">
          <PanelInput
            type="search"
            value={directory.query}
            onChange={(e) => directory.setQuery(e.target.value)}
            placeholder={t('project.access.usersSearch')}
            aria-label={t('project.access.usersSearch')}
            data-testid="project-transfer-search"
          />
          {!directory.loading && candidates.length === 0 && (
            <div
              className="text-[0.625rem] text-muted-foreground/60"
              data-testid="project-transfer-empty"
            >
              {t('project.access.usersEmpty')}
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-1">
            {candidates.map((u) => (
              <button
                key={u.id}
                type="button"
                onClick={() => setPendingUserId(u.id)}
                className="min-h-6 min-w-0 truncate rounded border border-border px-2 py-1 text-left text-xs text-foreground transition-colors hover:bg-interactive-hover"
                data-testid={`project-transfer-user-${u.id}`}
              >
                {u.display_name || u.username}
              </button>
            ))}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pendingUser !== null}
        onOpenChange={(next) => {
          if (!next) setPendingUserId(null)
        }}
        title={t('project.access.transfer.confirmTitle')}
        message={
          pendingUser
            ? t('project.access.transfer.confirmText', {
                name: pendingUser.display_name || pendingUser.username,
              })
            : undefined
        }
        variant="warning"
        confirmTestId="project-transfer-confirm"
        onConfirm={() => {
          if (pendingUser) void performTransfer(pendingUser.id)
        }}
      />
    </div>
  )
}

/**
 * PROP-054: инварианты — список карточек `PanelCard` (по одной на элемент)
 * с inline-редактором `PanelEditor` прямо в панели; кнопка окна (полный
 * Markdown-редактор) — в заголовке секции (лимит элемента — 8 КиБ).
 */
function InvariantsSection({
  projectId,
  items,
  canEdit,
  onOpenBoard,
  onSaved,
}: {
  projectId: string | null
  /** Список инвариантов проекта (источник истины, у legacy — один `legacy`). */
  items: ProjectInvariant[]
  canEdit: boolean
  onOpenBoard: () => void
  /** Новое состояние списка после мутации (ответ API). */
  onSaved: (state: ProjectInvariantsResponse) => void
}) {
  const { t, locale } = useI18n()
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  /** Поля «Подробностей» элемента: у legacy без меты значения — «—». */
  const detailFields = (item: ProjectInvariant): PanelCardField[] => [
    { label: t('projectTab.invariants.field.createdBy'), value: item.createdBy || '—' },
    {
      label: t('projectTab.invariants.field.createdAt'),
      value: item.createdAt ? formatDateTime(item.createdAt, locale) : '—',
    },
    { label: t('projectTab.invariants.field.updatedBy'), value: item.updatedBy || '—' },
    {
      label: t('projectTab.invariants.field.updatedAt'),
      value: item.updatedAt ? formatDateTime(item.updatedAt, locale) : '—',
    },
    { label: t('projectTab.invariants.field.id'), value: item.id, mono: true },
  ]

  const closeEditors = () => {
    setAdding(false)
    setAddDraft('')
    setEditingId(null)
    setEditDraft('')
    setError(null)
  }

  const toggleAdd = () => {
    setActionError(null)
    if (adding) {
      closeEditors()
      return
    }
    setEditingId(null)
    setEditDraft('')
    setError(null)
    setAddDraft('')
    setAdding(true)
  }

  const startEdit = (item: ProjectInvariant) => {
    setActionError(null)
    setAdding(false)
    setAddDraft('')
    setError(null)
    setEditingId(item.id)
    setEditDraft(item.text)
  }

  const checkLimit = (text: string): boolean => {
    if (utf8ByteLength(text) <= MARKDOWN_LIMITS.invariantItem) return true
    setError(t('work.invariants.itemLimit', { limit: MARKDOWN_LIMITS.invariantItem }))
    return false
  }

  const submitAdd = async () => {
    if (!projectId || saving) return
    const text = addDraft.trim()
    if (!text || !checkLimit(text)) return
    setSaving(true)
    setError(null)
    try {
      const state = await synthApi.createProjectInvariant(projectId, text)
      setSaving(false)
      closeEditors()
      onSaved(state)
    } catch (err) {
      setSaving(false)
      setError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  const submitEdit = async (itemId: string) => {
    if (!projectId || saving) return
    const text = editDraft.trim()
    if (!text || !checkLimit(text)) return
    setSaving(true)
    setError(null)
    try {
      const state = await synthApi.updateProjectInvariant(projectId, itemId, text)
      setSaving(false)
      closeEditors()
      onSaved(state)
    } catch (err) {
      setSaving(false)
      setError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  const handleDelete = async (item: ProjectInvariant) => {
    if (!projectId || saving) return
    setActionError(null)
    const ok = await confirm({
      title: t('projectTab.invariants.deleteConfirmTitle'),
      message: t('projectTab.invariants.deleteConfirmMessage'),
      variant: 'danger',
    })
    if (!ok) return
    setSaving(true)
    try {
      const state = await synthApi.deleteProjectInvariant(projectId, item.id)
      setSaving(false)
      if (editingId === item.id) closeEditors()
      onSaved(state)
    } catch (err) {
      setSaving(false)
      setActionError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  return (
    <PanelSection
      title={t('projectTab.invariants.title')}
      count={String(items.length)}
      testId="project-invariants-section"
      actions={
        <>
          <PanelIconButton
            compact
            icon="layout-masonry"
            label={t('work.modal.tab.invariants')}
            onClick={onOpenBoard}
            testId="project-invariants-board"
          />
          {canEdit && (
            <PanelAddButton
              label={t('work.invariants.add')}
              onClick={toggleAdd}
              testId="project-invariants-add"
            />
          )}
        </>
      }
    >
      {actionError && (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 p-2 text-xs text-destructive break-words"
          data-testid="project-invariants-error"
        >
          {actionError}
        </div>
      )}
      {adding && (
        <PanelEditor
          testId="project-invariants-add-editor"
          title={t('work.invariants.add')}
          onSubmit={() => void submitAdd()}
          onCancel={closeEditors}
          saving={saving}
          error={error}
          errorTestId="project-invariants-add-error"
          saveTestId="project-invariants-add-submit"
          cancelTestId="project-invariants-add-cancel"
        >
          <PanelField label={t('work.invariants.title')}>
            <PanelTextarea
              autoFocus
              value={addDraft}
              onChange={(e) => setAddDraft(e.target.value)}
              rows={8}
              aria-label={t('work.invariants.add')}
              data-testid="project-invariants-add-textarea"
            />
          </PanelField>
        </PanelEditor>
      )}
      {items.length > 0 ? (
        <ul className="space-y-2">
          {items.map((item) => {
            const itemTestId = `project-invariants-item-${item.id}`
            return (
              <PanelCard
                key={item.id}
                testId={itemTestId}
                text={markdownToPlain(item.text)}
                textTestId={`${itemTestId}-text`}
                details={{ fields: detailFields(item), testId: `${itemTestId}-details` }}
                actions={
                  canEdit
                    ? [
                        {
                          key: 'edit',
                          icon: 'edit-2',
                          label: t('work.invariants.edit'),
                          onClick: () => startEdit(item),
                          testId: `${itemTestId}-edit`,
                        },
                        {
                          key: 'delete',
                          icon: 'delete-bin',
                          label: t('common.delete'),
                          onClick: () => void handleDelete(item),
                          destructive: true,
                          testId: `${itemTestId}-delete`,
                        },
                      ]
                    : undefined
                }
              >
                {editingId === item.id && (
                  <PanelEditor
                    testId={`${itemTestId}-editor`}
                    title={t('work.invariants.edit')}
                    entityId={item.id}
                    onSubmit={() => void submitEdit(item.id)}
                    onCancel={closeEditors}
                    saving={saving}
                    error={error}
                    errorTestId={`${itemTestId}-error`}
                    saveTestId={`${itemTestId}-submit`}
                    cancelTestId={`${itemTestId}-cancel`}
                  >
                    <PanelField label={t('work.invariants.title')}>
                      <PanelTextarea
                        autoFocus
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={8}
                        aria-label={t('work.invariants.edit')}
                        data-testid={`${itemTestId}-textarea`}
                      />
                    </PanelField>
                  </PanelEditor>
                )}
              </PanelCard>
            )
          })}
        </ul>
      ) : !adding ? (
        <PanelSectionEmpty
          icon="shield"
          title={t('work.invariants.empty')}
          testId="project-invariants-empty"
        />
      ) : null}
    </PanelSection>
  )
}

/**
 * PROP-054: журнал проекта — последние записи страницы
 * (`GET /projects/:id/log`), полный список — в модальном окне.
 *
 * Журнал вынесен из детали проекта: источник — страница журнала (стор
 * `stores/projectLogStore.ts`), live-обновление — событие `project.updated`
 * с `kind: 'log'`.
 */
function ProjectJournalPreview({
  projectId,
  canEdit,
  onOpenBoard,
}: {
  projectId: string | null
  /** Право изменять содержимое проекта: создание записи (VIEWER читает). */
  canEdit: boolean
  /** Открыть полный журнал в модальном окне. */
  onOpenBoard: () => void
}) {
  const { t, locale } = useI18n()
  const page = useProjectLogStore((s) => (projectId ? s.byProject[projectId] : undefined))
  const refresh = useProjectLogStore((s) => s.refresh)
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!projectId) return
    void refresh(projectId)
  }, [projectId, refresh])

  // Загрузка журнала — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(!!projectId && !!page?.loading && (page?.entries?.length ?? 0) === 0)

  if (!projectId) {
    return (
      <div className="text-[0.625rem] text-muted-foreground/60" data-testid="project-journal">
        {t('projectTab.log.hint')}
      </div>
    )
  }

  const closeAdd = () => {
    setAdding(false)
    setAddDraft('')
    setError(null)
  }

  const toggleAdd = () => {
    if (adding) {
      closeAdd()
      return
    }
    setAddDraft('')
    setError(null)
    setAdding(true)
  }

  const submitAdd = async () => {
    if (!projectId || saving) return
    const text = addDraft.trim()
    if (!text) {
      closeAdd()
      return
    }
    if (utf8ByteLength(text) > MARKDOWN_LIMITS.journalEntry) {
      setError(t('work.journal.itemLimit', { limit: MARKDOWN_LIMITS.journalEntry }))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await synthApi.createProjectLogEntry(projectId, { text })
      setSaving(false)
      closeAdd()
      await refresh(projectId)
    } catch (err) {
      setSaving(false)
      setError(`${t('panel.saveError')}: ${errorText(err)}`)
    }
  }

  /** Поля «Подробностей» записи: у legacy-записи без меты значения — «—». */
  const detailFields = (entry: ProjectLogEntryDto): PanelCardField[] => {
    const fields: PanelCardField[] = [
      { label: t('projectTab.log.field.createdBy'), value: entry.author || '—' },
      {
        label: t('projectTab.log.field.createdAt'),
        value: entry.created_at ? formatDateTime(entry.created_at, locale) : '—',
      },
      { label: t('projectTab.log.field.updatedBy'), value: entry.updated_by || '—' },
      {
        label: t('projectTab.log.field.updatedAt'),
        value: entry.updated_at ? formatDateTime(entry.updated_at, locale) : '—',
      },
    ]
    if (entry.session_id) {
      fields.push({
        label: t('projectTab.log.field.session'),
        value: entry.session_id,
        mono: true,
      })
    }
    fields.push({ label: t('projectTab.log.field.id'), value: entry.id, mono: true })
    return fields
  }

  const entries = (page?.entries ?? []).slice(0, JOURNAL_PREVIEW_ENTRIES)

  return (
    <PanelSection
      title={t('projectTab.log.title')}
      count={page?.total === undefined ? undefined : String(page.total)}
      testId="project-journal-section"
      actions={
        <>
          <PanelIconButton
            compact
            icon="layout-masonry"
            label={t('work.modal.tab.journal')}
            onClick={onOpenBoard}
            testId="project-journal-all"
          />
          {canEdit && (
            <PanelAddButton
              label={t('work.journal.add')}
              onClick={toggleAdd}
              testId="project-journal-add"
            />
          )}
        </>
      }
    >
      {adding && (
        <PanelEditor
          testId="project-journal-add-editor"
          title={t('work.journal.add')}
          onSubmit={() => void submitAdd()}
          onCancel={closeAdd}
          saving={saving}
          error={error}
          errorTestId="project-journal-add-error"
          saveTestId="project-journal-add-submit"
          cancelTestId="project-journal-add-cancel"
        >
          <PanelField label={t('work.journal.placeholder')}>
            <PanelTextarea
              autoFocus
              value={addDraft}
              onChange={(e) => setAddDraft(e.target.value)}
              rows={4}
              aria-label={t('work.journal.add')}
              placeholder={t('work.journal.placeholder')}
              data-testid="project-journal-add-textarea"
            />
          </PanelField>
        </PanelEditor>
      )}
      <div className="flex min-w-0 flex-col gap-2" data-testid="project-journal">
        {!page?.loading && entries.length === 0 && !adding && (
          <PanelSectionEmpty
            icon="newspaper"
            title={t('work.journal.empty')}
            testId="project-journal-empty"
          />
        )}

        {entries.length > 0 && (
          <ul className="space-y-2">
            {entries.map((entry) => {
              const entryTestId = `project-journal-entry-${entry.id}`
              return (
                <PanelCard
                  key={entry.id}
                  testId={entryTestId}
                  text={markdownToPlain(entry.text)}
                  textTestId={`${entryTestId}-text`}
                  details={{ fields: detailFields(entry), testId: `${entryTestId}-details` }}
                  badges={[
                    {
                      label: entry.author ?? t('work.journal.unknownAuthor'),
                      tone: 'muted',
                      testId: `${entryTestId}-author`,
                    },
                    {
                      label: formatDateTime(entry.created_at, locale),
                      tone: 'muted',
                      testId: `${entryTestId}-date`,
                    },
                  ]}
                />
              )
            })}
          </ul>
        )}
      </div>
    </PanelSection>
  )
}
