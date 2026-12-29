import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useNotification } from '@/hooks/useNotification'
import type { WorktreeSummary } from '@/lib/api/synthApi'
import { Button } from '@/components/ui/button'
import { PanelAddButton, PanelField, PanelIconButton, PanelInput } from '@/components/ui/PanelControls'
import { PanelSection, PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelCard, type PanelCardBadge } from '@/components/ui/PanelCard'
import { usePanelTabLoading } from '@/components/panels/PanelTab'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { useWorktreesStore } from '@/stores/worktreesStore'
import { confirm } from '@/lib/confirm'
import { errorText, isForceRequired } from '@/components/panels/project/helpers'

/**
 * ADR-114 §9: инвентарь worktree проекта — список записей с действиями
 * (создать/привязать/удалить/очистить).
 *
 * Источник истины — сервер (`GET /api/v2/projects/:id/worktrees`), live-обновление
 * — событие `worktree.updated` (стор `stores/worktreesStore.ts`). Привязка
 * сессии — `PATCH /api/v2/sessions/:id { worktreeId }`.
 */
export function WorktreesBlock({
  projectId,
  sessionId,
  readOnly = false,
}: {
  projectId: string
  sessionId: string
  /** PROP-154: архивный проект/сессия — read-only: создание/удаление/привязка заблокированы. */
  readOnly?: boolean
}) {
  const { t } = useI18n()
  const { notify } = useNotification()

  const worktrees = useWorktreesStore((s) => s.byProject[projectId])
  const worktreeItems = worktrees ?? []
  const pagination = usePanelPagination({
    total: worktreeItems.length,
    loaded: worktreeItems.length,
  })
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
    if (busy || readOnly) return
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
    if (readOnly) return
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
    if (readOnly) return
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
    if (readOnly) return
    try {
      await bindWorktree(sessionId, worktree.id)
      notify({ text: t('worktrees.session.bound', { name: worktree.name }), type: 'success', category: 'system', sessionId })
    } catch (err) {
      notify({ text: t('worktrees.session.bindError', { error: errorText(err) }), type: 'error', category: 'error', sessionId })
    }
  }

  const handleDetach = async () => {
    if (readOnly) return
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
        readOnly ? undefined : (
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
        )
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
            {worktreeItems.slice(0, pagination.shown).map((worktree) => {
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
                        disabled={readOnly}
                        data-testid={`worktree-${worktree.id}-detach`}
                      >
                        {t('worktrees.action.detach')}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void handleAttach(worktree)}
                        disabled={readOnly}
                        data-testid={`worktree-${worktree.id}-attach`}
                      >
                        {t('worktrees.action.attach')}
                      </Button>
                    )}
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => void handleRemove(worktree)}
                      disabled={readOnly}
                      data-testid={`worktree-${worktree.id}-remove`}
                    >
                      {t('worktrees.action.remove')}
                    </Button>
                  </div>
                </PanelCard>
              )
            })}
          </ul>
          <PanelListFooter pagination={pagination} testId="project-worktrees" />
        </div>
      )}
    </div>
    </PanelSection>
  )
}
