import { useEffect, useRef, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { synthApi, type ProjectData } from '@/lib/api/synthApi'
import { Toggle } from '@/components/ui/Toggle'
import { MultiSelectField } from '@/components/ui/settings'
import { PanelInput, PanelSelect } from '@/components/ui/PanelControls'
import { PanelSectionHeader } from '@/components/panels/PanelSection'
import { PanelCard } from '@/components/ui/PanelCard'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { ProjectAccessProjectionField } from '@/components/ui/ProjectAccessProjectionField'
import { accessProjectionOf, buildProjectAccessBody, draftGroupMembersOf, draftMembersOf, everyoneRoleOf, projectAccessDraftAfterProjection, type ProjectAccessProjection, type ProjectGrantRole } from '@/lib/projectAccess'
import { useUsersDirectory } from '@/hooks/useUsersDirectory'
import { useGroupsCatalog } from '@/hooks/useGroupsCatalog'
import { selectHasFeature, useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { usePanelTabLoading } from '@/components/panels/PanelTab'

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
export function ProjectAccessBlock({
  project,
  sessionId,
  onUpdated,
  readOnly = false,
}: {
  project: ProjectData
  sessionId?: string
  onUpdated: (updated: ProjectData) => void
  /** PROP-154: архивный проект — read-only: автосохранение и правки выключены. */
  readOnly?: boolean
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
    if (readOnly) return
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
    if (readOnly || draftKey === savedKeyRef.current) return
    const timer = setTimeout(() => {
      void persistAccess()
    }, PROJECT_ACCESS_AUTOSAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [draftKey, readOnly])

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
  const selectedIds = Object.keys(members)
  const userPagination = usePanelPagination({
    total: selectedIds.length,
    loaded: selectedIds.length,
  })
  const groupNames = [...groupsInCatalog, ...groupsOutsideCatalog]
  const groupPagination = usePanelPagination({
    total: groupNames.length,
    loaded: groupNames.length,
  })

  /** Смена проекции — переход между состояниями одного списка доступа. */
  const handleProjectionChange = (next: ProjectAccessProjection) => {
    if (readOnly || next === projection) return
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
    if (readOnly) return
    setMembers((prev) => {
      const out: Record<string, ProjectGrantRole> = {}
      for (const id of next) out[id] = prev[id] ?? 'viewer'
      return out
    })
  }

  const handleRoleChange = (id: string, role: ProjectGrantRole) => {
    if (readOnly) return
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
    if (readOnly) return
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
    if (readOnly) return
    setGroupMembers((prev) => ({ ...prev, [name]: role }))
  }

  /** Явное снятие гранта группе (единственный способ снять грант вне каталога). */
  const handleRemoveGroup = (name: string) => {
    if (readOnly) return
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

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="project-access">
      <PanelSectionHeader title={t('project.access.title')} />
      <ProjectAccessProjectionField
        value={projection}
        options={projectionOptions}
        onChange={handleProjectionChange}
        ariaLabel={t('project.access.title')}
        disabled={!hasUsers || readOnly}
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
            disabled={readOnly}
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
            disabled={readOnly}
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
            <>
            <ul className="space-y-2" data-testid="project-access-roles">
              {selectedIds.slice(0, userPagination.shown).map((id) => (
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
                      disabled={readOnly}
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
            <PanelListFooter pagination={userPagination} testId="project-access" />
            </>
          )}

          {/* ADR-140 Ф2: гранты группам — вторая ось того же списка доступа. */}
          <div className="flex min-w-0 flex-col gap-2" data-testid="project-access-groups">
            <PanelInput
              type="search"
              value={groupsCatalog.query}
              onChange={(e) => groupsCatalog.setQuery(e.target.value)}
              placeholder={t('project.access.groups.search')}
              aria-label={t('project.access.groups.search')}
              disabled={readOnly}
              data-testid="project-access-group-search"
            />
            <MultiSelectField
              label={t('project.access.groups.title')}
              values={selectedGroupNames}
              options={groupsCatalog.groups.map((g) => ({ value: g.name, label: g.name }))}
              onChange={handleGroupMembersChange}
              disabled={readOnly}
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
              <>
              <ul className="space-y-2" data-testid="project-access-group-roles">
                {groupNames.slice(0, groupPagination.shown).map((name) => {
                  const inCatalog = groupsInCatalog.includes(name)
                  return (
                  <PanelCard
                    key={name}
                    testId={
                      inCatalog
                        ? `project-access-group-card-${name}`
                        : `project-access-group-outside-${name}`
                    }
                    title={
                      inCatalog
                        ? name
                        : t('project.access.groups.notInCatalog', { name })
                    }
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
                        disabled={readOnly}
                        aria-label={t('project.access.groups.roleOf', { name })}
                        data-testid={`project-access-group-role-${name}`}
                        className="shrink-0"
                      >
                        <option value="viewer">{t('project.access.role.viewer')}</option>
                        <option value="editor">{t('project.access.role.editor')}</option>
                      </PanelSelect>
                    }
                    actions={
                      inCatalog || readOnly
                        ? undefined
                        : [
                            {
                              key: 'remove',
                              icon: 'close',
                              label: t('project.access.groups.remove'),
                              onClick: () => handleRemoveGroup(name),
                              destructive: true,
                              testId: `project-access-group-remove-${name}`,
                            },
                          ]
                    }
                  />
                  )
                })}
              </ul>
              <PanelListFooter pagination={groupPagination} testId="project-access-groups" />
              </>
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
            disabled={readOnly}
            ariaLabel={t('project.access.allowEdit')}
          />
        </label>
      )}
    </div>
  )
}
