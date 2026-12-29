import { useMemo, useState } from 'react'
import type { TodoItem, TodoPriority, TodoStatus } from '@itphx/synth-shared'
import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { confirm } from '@/lib/confirm'
import { canEditSessionContent } from '@/lib/sessionAccess'
import { synthApi, type ProjectData, type SessionData } from '@/lib/api/synthApi'
import { useAuthStore } from '@/stores/authStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { PanelAddButton, PanelIconButton } from '@/components/ui/PanelControls'
import { PanelSection } from '@/components/panels/PanelSection'
import { TodoSummary } from '@/components/panels/work/TodoSummary'
import { WorkModal, type WorkTab } from '@/components/panels/work/WorkModal'

/**
 * PROP-054: ToDo сессии — компактные группы по статусам (`TaskGroup`/`TaskRow`).
 *
 * Права — write-доступ к сессии (`canEditSessionContent`): VIEWER/чужой видят
 * список, но не кнопки правки; enforcement остаётся на сервере.
 * Связь `planItemId` показывается названием пункта плана проекта (ADR-039).
 */
export function SessionTodosSection({
  session,
  project,
}: {
  session: SessionData
  project: ProjectData | null
}) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const user = useAuthStore((s) => s.user)
  const deployment = useAuthStore((s) => s.deployment)
  const [workTab, setWorkTab] = useState<WorkTab | null>(null)
  const [adding, setAdding] = useState(false)

  const todos = session.todos ?? []
  // PROP-154: архивная сессия — read-only: кнопки правки ToDo не показываем.
  const isArchived = typeof session.archived_at === 'string' && session.archived_at !== ''
  const canEdit = !isArchived && canEditSessionContent(session, user, project, {
    standalone: deployment === 'standalone',
  })
  /** Есть что очищать — «Очистить выполненные» показывается только тогда. */
  const hasCompletedTodos = todos.some(
    (todo) => todo.status === 'completed' || todo.status === 'cancelled',
  )

  /** Названия пунктов плана проекта — по `planItemId`. */
  const planItemTitles = useMemo(() => {
    const titles: Record<string, string> = {}
    for (const item of project?.plan?.items ?? []) {
      titles[item.id] = item.title
    }
    return titles
  }, [project?.plan?.items])

  /** Применить новый список ToDo к сессии в сторе. */
  const applyTodos = (next: TodoItem[]) => {
    useSessionsStore.getState().upsertSession({ ...session, todos: next })
  }

  const notifyError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err)
    notify({
      text: `${t('panel.saveError')}: ${msg}`,
      type: 'error',
      category: 'error',
      sessionId: session.id,
    })
  }

  const handleAdd = async (content: string, status: TodoStatus) => {
    try {
      const response = await synthApi.createSessionTodo(session.id, { content, status })
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  const handleUpdate = async (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; priority?: TodoPriority | null },
  ) => {
    try {
      const response = await synthApi.updateSessionTodo(session.id, todoId, patch)
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  const handleDelete = async (todoId: string) => {
    const ok = await confirm({
      title: t('work.confirm.deleteTodoTitle'),
      message: t('work.confirm.deleteTodoMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const response = await synthApi.deleteSessionTodo(session.id, todoId)
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  const handleClear = async () => {
    const ok = await confirm({
      title: t('work.confirm.clearTodosTitle'),
      message: t('work.confirm.clearTodosMessage'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const response = await synthApi.clearSessionTodos(session.id, {
        statuses: ['completed', 'cancelled'],
      })
      applyTodos(response.todos ?? [])
    } catch (err) {
      notifyError(err)
    }
  }

  return (
    <>
      <PanelSection
        title={t('sessionTab.todos.title')}
        count={String(todos.length)}
        testId="session-todos-section"
        actions={
          <>
            <PanelIconButton
              compact
              icon="layout-masonry"
              label={t('work.modal.tab.todos')}
              onClick={() => setWorkTab('todos')}
              testId="session-todos-board"
            />
            {/* «Очистить выполненные» — иконочная кнопка в заголовке секции,
                того же размера, что и «+» (компактные 24px). */}
            {canEdit && hasCompletedTodos && (
              <PanelIconButton
                compact
                icon="delete-bin"
                label={t('work.todo.clearCompleted')}
                onClick={() => void handleClear()}
                testId="session-todos-clear"
              />
            )}
            {canEdit && (
              <PanelAddButton
                label={t('work.todo.addAction')}
                onClick={() => setAdding((value) => !value)}
                testId="session-todos-add"
              />
            )}
          </>
        }
      >
        <TodoSummary
          todos={todos}
          canEdit={canEdit}
          planItemTitles={planItemTitles}
          onOpenPlanItem={() => setWorkTab('board')}
          onAdd={canEdit ? (content, status) => void handleAdd(content, status) : undefined}
          onUpdate={canEdit ? (todoId, patch) => void handleUpdate(todoId, patch) : undefined}
          onDelete={canEdit ? (todoId) => void handleDelete(todoId) : undefined}
          onClearCompleted={canEdit ? () => void handleClear() : undefined}
          testId="session-todos"
          cardItems
          externalAdd
          adding={adding}
          onAddingChange={setAdding}
        />
      </PanelSection>

      <WorkModal
        open={workTab !== null}
        onOpenChange={(open) => {
          if (open) return
          setWorkTab(null)
        }}
        projectId={session.project_id}
        sessionId={session.id}
        initialTab={workTab ?? 'board'}
        canEdit={false}
        canEditTodos={canEdit}
        testId="session-work-modal"
      />
    </>
  )
}
