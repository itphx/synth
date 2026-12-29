import { useEffect } from 'react'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useWorktreesStore } from '@/stores/worktreesStore'
import { PanelCard, type PanelCardBadge } from '@/components/ui/PanelCard'
import { Toggle } from '@/components/ui/Toggle'
import { PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { usePanelTabLoading } from '@/components/panels/PanelTab'

/**
 * ADR-114 §9: рабочий каталог сессии — каталог проекта или один из worktree
 * проекта. Карточки: «Каталог проекта» и каждая worktree; привязка — тумблером
 * в шапке карточки (активна ровно одна).
 *
 * Привязка меняется через `PATCH /api/v2/sessions/:id { worktreeId }` (null —
 * снять привязку). Ответ PATCH — обновлённая сессия, стор обновляет снимок
 * привязки (`session.worktree`), поэтому шапка сессии показывает актуальный
 * worktree без дополнительного запроса.
 */
export function WorktreeSelector({ sessionId, projectId, readOnly = false }: { sessionId: string; projectId: string | null; /** Архивная сессия — read-only: привязка недоступна. */ readOnly?: boolean }) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const worktrees = useWorktreesStore((s) => (projectId ? s.byProject[projectId] : undefined))
  const loading = useWorktreesStore((s) => Boolean(projectId && s.loadingByProject[projectId]))
  const refresh = useWorktreesStore((s) => s.refresh)
  const bind = useWorktreesStore((s) => s.bind)
  const sessions = useSessionsStore((s) => s.sessions)
  const session = sessions.find((x) => x.id === sessionId)
  const boundId = session?.worktree?.worktree_id ?? ''
  const { run, isPending } = usePanelSettingSave({ sessionId })
  const pending = isPending('worktree')
  const worktreeList = worktrees ?? []
  const pagination = usePanelPagination({ total: worktreeList.length, loaded: worktreeList.length })

  // Загрузка списка worktree — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(loading && !worktrees)

  useEffect(() => {
    if (!projectId) return
    void refresh(projectId)
  }, [projectId, refresh])

  const handleBind = async (value: string | null) => {
    if (readOnly) return
    await run({
      key: 'worktree',
      run: () => bind(sessionId, value),
      // Ошибку показываем сами: в сообщении нужен текст ответа сервера.
      silentError: true,
      onError: (err) => {
        notify({
          text: t('worktrees.session.bindError', {
            error: err instanceof Error ? err.message : String(err),
          }),
          type: 'error',
          category: 'error',
          sessionId,
        })
      },
    })
  }

  const sessionName = (id: string) => {
    const attached = sessions.find((x) => x.id === id)
    return attached?.name || id
  }

  if (!projectId) {
    return (
      <PanelSectionEmpty
        icon="git-branch"
        title={t('worktrees.session.empty')}
        hint={t('worktrees.session.hint')}
        testId="session-worktrees-empty"
      />
    )
  }

  return (
    <div className="worktrees-panel space-y-2" data-testid="session-worktrees">
      <ul className="space-y-2">
        <PanelCard
          testId="session-worktree-project"
          title={t('worktrees.session.projectDir')}
          aside={
            <label className="flex items-center gap-1">
              <Toggle
                enabled={boundId === ''}
                onToggle={() => void handleBind(null)}
                disabled={readOnly || pending}
                pending={pending}
                ariaLabel={t('worktrees.session.projectDir')}
              />
            </label>
          }
        />
        {worktreeList.slice(0, pagination.shown).map((worktree) => {
          const wtTestId = `session-worktree-${worktree.id}`
          const active = boundId === worktree.id
          const badges: PanelCardBadge[] = [
            { label: worktree.branch, tone: 'muted', testId: `${wtTestId}-branch` },
          ]
          if (worktree.dirty) {
            badges.push({ label: t('worktrees.badge.dirty'), tone: 'error' })
          }
          if (worktree.exists === false) {
            badges.push({ label: t('worktrees.badge.missing'), tone: 'muted' })
          }
          return (
            <PanelCard
              key={worktree.id}
              testId={wtTestId}
              title={worktree.name}
              badges={badges}
              aside={
                <label className="flex items-center gap-1">
                  <Toggle
                    enabled={active}
                    onToggle={() => void handleBind(active ? null : worktree.id)}
                    disabled={readOnly || pending}
                    pending={pending}
                    ariaLabel={worktree.name}
                  />
                </label>
              }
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
            />
          )
        })}
      </ul>
      <PanelListFooter pagination={pagination} testId="session-worktrees" />
      {worktrees && worktrees.length === 0 && (
        <PanelSectionEmpty
          icon="git-branch"
          title={t('worktrees.session.empty')}
          hint={t('worktrees.session.hint')}
          testId="session-worktrees-empty"
        />
      )}
    </div>
  )
}
