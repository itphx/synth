import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useAuthStore } from '@/stores/authStore'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { useActiveProject } from '@/hooks/useActiveProject'
import { formatDateTime } from '@/lib/formatDate'
import { isArchived } from '@/lib/archive'
import { synthApi, type ProjectData, type ProjectMcpResponse, type ProjectSkillsResponse } from '@/lib/api/synthApi'
import { Icon } from '@/components/icon/Icon'
import { Button } from '@/components/ui/button'
import { resolveIconName, resolveIconColor } from '@/lib/entityIcon'
import { useEntityEditStore } from '@/stores/entityEditStore'
import { InfoField as Field } from '@/components/ui/settings'
import { PanelInput, PanelSelect } from '@/components/ui/PanelControls'
import { ArchiveReadOnlyBanner } from '@/components/ui/ArchiveReadOnlyBanner'
import { PanelBlock, PanelSection, PanelSectionHeader } from '@/components/panels/PanelSection'
import { DirectoryPickerDialog } from '@/components/ui/DirectoryPickerDialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { CreateProjectPopover } from '@/components/panels/CreateProjectPopover'
import { SnippetScopeEditor } from '@/components/snippets/SnippetScopeEditor'
import { canEditProjectContent, canManageProject } from '@/lib/projectAccess'
import { canEditSessionContent } from '@/lib/sessionAccess'
import { PlanSummary, type PlanItemDraft } from '@/components/panels/work/PlanSummary'
import { WorkModal, type WorkTab } from '@/components/panels/work/WorkModal'
import { PanelTab } from '@/components/panels/PanelTab'
import { mcpRevisionForProjectScope, useMcpStore } from '@/stores/mcpStore'
import { skillsRevisionForProjectScope, useSkillsStore } from '@/stores/skillsStore'
import { ProjectLlmBlock } from '@/components/panels/ProjectLlmSection'
import { ProjectInstructionsLimits } from '@/components/panels/project/ProjectInstructionsLimits'
import { confirm } from '@/lib/confirm'
import type { ProjectPlan, McpRegistryEntry } from '@itphx/synth-shared'
import { DEFAULT_PLAN_COLUMN_KEYS } from '@/components/panels/project/helpers'
import { WorktreesBlock } from '@/components/panels/project/WorktreesBlock'
import { ProjectExecutorBlock } from '@/components/panels/project/ProjectExecutorBlock'
import { ProjectMcpBlock } from '@/components/panels/project/ProjectMcpBlock'
import { ProjectSkillsBlock } from '@/components/panels/project/ProjectSkillsBlock'
import { ProjectAccessBlock } from '@/components/panels/project/ProjectAccessBlock'
import { ProjectOwnershipBlock } from '@/components/panels/project/ProjectOwnershipBlock'
import { InvariantsSection } from '@/components/panels/project/InvariantsSection'
import { ProjectJournalPreview } from '@/components/panels/project/ProjectJournalPreview'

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

  // PROP-154: архивный проект — read-only (сервер отвечает 409 PROJECT_ARCHIVED).
  // Признак — общий шов `lib/archive` (единая проверка для всех панелей).
  const archived = isArchived(project) || isArchived(storeProject)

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
  const projectMcpRevision = useMcpStore((s) => mcpRevisionForProjectScope(s, projectId))
  const projectSkillsRevision = useSkillsStore((s) => skillsRevisionForProjectScope(s, projectId))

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

  // PROP-154: архивный проект ничего не мутирует — права записи сужаются архивом
  // (сервер отвечает `409 PROJECT_ARCHIVED`).
  const canManageMcpActive = canManageMcp && !archived
  const canEditProjectActive = canEditProject && !archived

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
    if (!projectId || !projectMcp || archived) return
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
    if (!projectId || !projectSkills || archived) return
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
      // PROP-154: архивная сессия — read-only, привязка к проекту запрещена.
      if (isArchived(session)) return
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
                disabled={isArchived(session)}
                aria-label={t('projectTab.noProject.attachPlaceholder')}
              >
                <option value="" disabled>{t('projectTab.noProject.attachPlaceholder')}</option>
                {/* PROP-154: архивный проект — read-only, целью привязки не предлагается. */}
                {projects.filter((p) => !isArchived(p)).map((p) => (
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
  // PROP-154: архивный проект — путь не редактируется, кнопка выбора скрыта
  // (причину объясняет плашка сверху; текст «managed» остаётся только для него).
  const workspaceLocked = workspaceReadOnly || archived

  /**
   * ADR-075: сохранить workspace. При 409 `WORKSPACE_OUTSIDE_ROOT_CONFIRM_REQUIRED`
   * (путь вне `workspacesRoot`, политика confirm) показывает ConfirmDialog и
   * повторяет запрос с `confirmOutsideRoot: true`; 403 — понятная ошибка.
   */
  const performSaveWorkspace = async (path: string, confirmOutsideRoot = false) => {
    if (!project || archived) return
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
    if (!project || archived) return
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
    if (target && !archived) void performSaveWorkspace(target, true)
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
    if (!projectId || archived) return
    try {
      const response = await synthApi.createProjectPlanItem(projectId, input)
      applyPlan(response.plan ?? null)
    } catch (err) {
      notifyError(err)
    }
  }

  /** PROP-054: правка пункта плана — поля и (если сменилась) колонка. */
  const handleUpdatePlanItem = async (itemId: string, input: PlanItemDraft) => {
    if (!projectId || archived) return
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
    if (!projectId || archived) return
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
    if (!projectId || archived) return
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
    if (!project || archived) return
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
      {/* PROP-154: архивный проект — read-only (общая плашка правой панели). */}
      {archived && <ArchiveReadOnlyBanner kind="project" />}
      <PanelBlock title={t('rightPanel.tab.project')}>
        <div className="space-y-1.5">
          <Field
            label={t('projectTab.info.name')}
            valueNode={
              <button
                type="button"
                data-testid="project-edit-trigger"
                onClick={openProjectEdit}
                disabled={!project || archived}
                title={t('leftPanel.editProject')}
                className="inline-flex min-w-0 items-center justify-end gap-1.5 rounded-md px-1 py-0.5 text-left align-middle transition-colors hover:bg-interactive-hover disabled:cursor-default disabled:opacity-60"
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
        canEdit={canEditProjectActive}
        onAddItem={canEditProjectActive ? (input) => void handleAddPlanItem(input) : undefined}
        onUpdateItem={
          canEditProjectActive ? (itemId, input) => void handleUpdatePlanItem(itemId, input) : undefined
        }
        onDeleteItem={canEditProjectActive ? (itemId) => void handleDeletePlanItem(itemId) : undefined}
        onCreatePlan={canEditProjectActive ? () => void handleCreatePlan() : undefined}
        onOpenBoard={() => setWorkTab('board')}
      />

      {/* PROP-054: инварианты — список карточек + inline-редактор в панели; окно — в заголовке. */}
      <InvariantsSection
        projectId={project?.id ?? null}
        items={
          project?.invariants_list
            ?? (project?.invariants?.trim() ? [{ id: 'legacy', text: project.invariants }] : [])
        }
        canEdit={canEditProjectActive}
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
        <WorktreesBlock projectId={project.id} sessionId={session.id} readOnly={archived} />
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
          readOnly={archived}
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
            readOnly={archived}
          />
        </PanelSection>
      )}

      {/* ADR-126 §4: проектные сниппеты — `#name` в workspace проекта. */}
      {project && (
        <SnippetScopeEditor
          variant="panel"
          scope="project"
          projectId={project.id}
          canEdit={canEditProjectActive}
        />
      )}

      {/* PROP-054: журнал — пагинируемый список страницы (китовый футер); полный — в модальном окне. */}
      <ProjectJournalPreview
        projectId={projectId}
        canEdit={canEditProjectActive}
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
              readOnly={workspaceLocked}
              className={`flex-1 font-mono${workspaceLocked ? ' cursor-default opacity-70' : ''}`}
              onKeyDown={(e) => !workspaceLocked && e.key === 'Enter' && void handleSaveWorkspace()}
              onBlur={() => !workspaceLocked && void handleSaveWorkspace()}
              data-testid="project-workspace-input"
            />
            {!workspaceLocked && (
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
              canManage={canManageMcpActive}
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
              canManage={canManageMcpActive}
              sessionId={sessionId ?? undefined}
              onUpdated={(updated) => {
                setProject(updated)
                useProjectsStore.getState().updateProjectInList(updated)
              }}
            />
          </div>
        )}

        {/* ADR-069 §9.3: лимиты проектных инструкций (AGENTS.md) — перекрывают
            инстансные; сброс возвращает к значениям инстанса. */}
        {project && (
          <div className="space-y-2 border-t border-border pt-2">
            <PanelSectionHeader title={t('projectTab.instructionsLimits.title')} />
            <ProjectInstructionsLimits
              projectId={project.id}
              canManage={canManageMcpActive}
              sessionId={sessionId ?? undefined}
            />
          </div>
        )}

        {/* PROP-133 §4: блок «Доступ» — три проекции состояния списка доступа. */}
        {canManageAccess && project && (
          <div className="space-y-2 border-t border-border pt-2" data-testid="project-access-section">
            <ProjectAccessBlock
              project={project}
              sessionId={sessionId ?? undefined}
              readOnly={archived}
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
