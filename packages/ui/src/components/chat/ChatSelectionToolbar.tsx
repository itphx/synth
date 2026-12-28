/**
 * ChatSelectionToolbar: режим выделения сообщений и массовые операции над ними.
 *
 * Раньше жил в шапке чата (`Header.tsx`); вынесен в плавающую угловую панель
 * (`FloatingCornerToolbar`) — шапка остаётся только для общих индикаторов.
 *
 * Состояние выделения — в `chatStore` (`selectionBySession[sessionId]`):
 * адресуется по `id` сообщения (ADR-118 §7 — лента сортируется по `ord`,
 * позиционный индекс нестабилен).
 */
import { useCallback, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useChatStore, type MessageData } from '@/stores/chatStore'
import { useUIStore } from '@/stores/useUIStore'
import { applyHistoryPage } from '@/stores/transportStore'
import { synthApi } from '@/lib/api/synthApi'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { useNotification } from '@/hooks/useNotification'
import { confirm } from '@/lib/confirm'
import { Icon } from '../icon/Icon'
import { FloatingCornerToolbar } from '../ui/FloatingCornerToolbar'
import { ChatViewControls } from '../layout/ChatViewControls'

interface ChatSelectionToolbarProps {
  sessionId: string
  /**
   * Доступен ли режим выделения и массовые операции (только для изменяемой
   * сессии с непустой лентой). При `false` в тулбаре остаётся только
   * «Вид и плотность» ленты — они нужны в любом чате.
   */
  selectionEnabled?: boolean
}

/**
 * Стабильные пустые референсы: селектор zustand/`useSyncExternalStore` не
 * должен возвращать новый массив/`Set` на каждый вызов — иначе бесконечный
 * ре-рендер.
 */
const EMPTY_MESSAGES: MessageData[] = []
const EMPTY_SELECTED_IDS: Set<string> = new Set()

/** Компактная кнопка панели (иконка + подпись, иконки — из общего реестра Remix). */
const BULK_ACTION_CLASS =
  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground disabled:opacity-30'

export function ChatSelectionToolbar({
  sessionId,
  selectionEnabled = true,
}: ChatSelectionToolbarProps) {
  const { t } = useI18n()
  const { notify } = useNotification()

  const selectionState = useChatStore((s) => s.selectionBySession[sessionId])
  const selectionMode = selectionState?.mode ?? false
  // ADR-118 §7: выделение адресуется по `id` (лента сортируется по `ord`).
  const selectedIds = selectionState?.ids ?? EMPTY_SELECTED_IDS
  const selectedCount = selectedIds.size
  const sessionMessages = useChatStore((s) => s.messagesBySession[sessionId] ?? EMPTY_MESSAGES)
  const totalMessageCount = sessionMessages.length
  /** Открыт поповер «Вид и плотность» — пока он открыт, панель держим закреплённой. */
  const [viewMenuOpen, setViewMenuOpen] = useState(false)

  const handleToggleSelectionMode = useCallback(() => {
    useChatStore.getState().toggleSelectionMode(sessionId)
  }, [sessionId])

  const handleSelectAll = useCallback(() => {
    useChatStore.getState().selectAllMessages(sessionId)
  }, [sessionId])

  const handleClearSelection = useCallback(() => {
    useChatStore.getState().clearSelection(sessionId)
  }, [sessionId])

  const afterBulkReload = useCallback(async () => {
    const result = await synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT })
    // Снимок — страница истории: мерж, а не `setMessages` (иначе догруженные
    // старые страницы ленты терялись бы).
    applyHistoryPage(sessionId, result)
    useChatStore.getState().clearSelection(sessionId)
  }, [sessionId])

  const handleBulkPin = useCallback(async () => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    // Determine target state: if ALL are pinned → unpin, else → pin
    const selectedMsgs = sessionMessages.filter((m) => m.id && selectedIds.has(m.id))
    const allPinned = selectedMsgs.length > 0 && selectedMsgs.every((m) => m.pinned)
    const targetState = !allPinned
    try {
      await synthApi.batchMessages(sessionId, 'pin', ids, targetState)
      await afterBulkReload()
      notify({
        text: targetState
          ? t('chat.selection.pinned', { count: ids.length })
          : t('chat.selection.unpinned', { count: ids.length }),
        type: 'info',
        category: 'message',
        sessionId,
      })
    } catch (e) {
      notify({
        text: t('chat.selection.error', { message: (e as Error).message }),
        type: 'error',
        category: 'error',
        sessionId,
      })
    }
  }, [sessionId, selectedIds, sessionMessages, afterBulkReload, notify, t])

  const handleBulkToggle = useCallback(async () => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    // Determine target state: if ALL are disabled → enable, else → disable
    const selectedMsgs = sessionMessages.filter((m) => m.id && selectedIds.has(m.id))
    const allDisabled = selectedMsgs.length > 0 && selectedMsgs.every((m) => m.disabled)
    const targetState = !allDisabled
    try {
      await synthApi.batchMessages(sessionId, 'toggle', ids, targetState)
      await afterBulkReload()
      notify({
        text: targetState
          ? t('chat.selection.disabled', { count: ids.length })
          : t('chat.selection.enabled', { count: ids.length }),
        type: 'info',
        category: 'message',
        sessionId,
      })
    } catch (e) {
      notify({
        text: t('chat.selection.error', { message: (e as Error).message }),
        type: 'error',
        category: 'error',
        sessionId,
      })
    }
  }, [sessionId, selectedIds, sessionMessages, afterBulkReload, notify, t])

  const handleBulkDelete = useCallback(async () => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    const ok = await confirm({
      title: t('chat.selection.deleteConfirmTitle', { count: ids.length }),
      variant: 'danger',
    })
    if (!ok) return
    try {
      await synthApi.batchMessages(sessionId, 'delete', ids)
      // Снимок ниже не увидит удалённые **самые новые** сообщения — защита от
      // гонки `ord > maxOrd` (`mergeServerMessages`) сохранила бы их; удаление
      // адресуем явно по id (multi-client — `message.deleted`).
      for (const id of ids) {
        useChatStore.getState().removeMessageById(sessionId, id)
      }
      await afterBulkReload()
      notify({
        text: t('chat.selection.deleted', { count: ids.length }),
        type: 'info',
        category: 'message',
        sessionId,
      })
    } catch (e) {
      notify({
        text: t('chat.selection.error', { message: (e as Error).message }),
        type: 'error',
        category: 'error',
        sessionId,
      })
    }
  }, [sessionId, selectedIds, afterBulkReload, notify, t])

  const handleForward = useCallback(() => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    // Режим переноса адресуется позициями ленты — переводим `id` → `index`.
    const positions = sessionMessages
      .map((m, position) => (m.id && selectedIds.has(m.id) ? position : -1))
      .filter((position) => position >= 0)
    if (positions.length === 0) return
    useUIStore.getState().enterForwardMode(sessionId, positions, 'forward')
  }, [sessionId, selectedIds, sessionMessages])

  return (
    <FloatingCornerToolbar
      corner="top-right"
      pinned={(selectionEnabled && selectionMode) || viewMenuOpen}
      label={selectionEnabled ? t('chat.selection.toolbar') : t('header.chatView.title')}
      testId="chat-selection-toolbar"
      // На тач-устройстве маленькая кнопка в углу открывает/закрывает панель
      // (в ней и «Режим выделения», и «Вид и плотность»).
      trigger={
        selectionEnabled
          ? { icon: 'checkbox-multiple', label: t('chat.selection.mode') }
          : { icon: 'menu', label: t('header.chatView.title') }
      }
    >
      {selectionEnabled && (!selectionMode ? (
        <button
          type="button"
          onClick={handleToggleSelectionMode}
          className={`${BULK_ACTION_CLASS} flex items-center gap-1`}
          title={t('chat.selection.mode')}
          aria-label={t('chat.selection.mode')}
          data-testid="chat-selection-mode"
        >
          <Icon name="checkbox-multiple" className="size-3.5" />
          {t('chat.selection.mode')}
        </button>
      ) : (
        <>
          <button
            type="button"
            onClick={handleToggleSelectionMode}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[0.6875rem] font-medium text-primary transition-colors hover:bg-primary/10"
            title={t('chat.selection.exit')}
            aria-label={t('chat.selection.exit')}
            data-testid="chat-selection-exit"
          >
            <Icon name="close" className="size-3.5" />
            {t('chat.selection.exit')}
          </button>
          <button
            type="button"
            onClick={handleSelectAll}
            className={BULK_ACTION_CLASS}
            title={t('chat.selection.selectAll')}
            aria-label={t('chat.selection.selectAll')}
            data-testid="chat-selection-select-all"
          >
            <Icon name="checkbox" className="size-3.5" />
            {t('chat.selection.selectAll')}
          </button>
          <button
            type="button"
            onClick={handleClearSelection}
            className={BULK_ACTION_CLASS}
            title={t('chat.selection.clear')}
            aria-label={t('chat.selection.clear')}
            data-testid="chat-selection-clear"
          >
            <Icon name="checkbox-blank" className="size-3.5" />
            {t('chat.selection.clear')}
          </button>
          <span className="mx-0.5 text-[0.6875rem] tabular-nums text-muted-foreground">
            {selectedCount}/{totalMessageCount}
          </span>
          <button
            type="button"
            onClick={handleBulkPin}
            disabled={selectedCount === 0}
            className={BULK_ACTION_CLASS}
            title={t('chat.selection.pin')}
            aria-label={t('chat.selection.pin')}
            data-testid="chat-selection-pin"
          >
            <Icon name="pushpin" className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={handleBulkToggle}
            disabled={selectedCount === 0}
            className={BULK_ACTION_CLASS}
            title={t('chat.selection.toggle')}
            aria-label={t('chat.selection.toggle')}
            data-testid="chat-selection-toggle"
          >
            <Icon name="eye-off" className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={handleBulkDelete}
            disabled={selectedCount === 0}
            className="inline-flex items-center rounded px-1 py-0.5 text-[0.6875rem] text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-30"
            title={t('chat.selection.delete')}
            aria-label={t('chat.selection.delete')}
            data-testid="chat-selection-delete"
          >
            <Icon name="trash-2" className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={handleForward}
            disabled={selectedCount === 0}
            className={BULK_ACTION_CLASS}
            title={t('chat.selection.forward')}
            aria-label={t('chat.selection.forward')}
            data-testid="chat-selection-forward"
          >
            <Icon name="corner-up-right" className="size-3.5" />
            {t('chat.selection.forward')}
          </button>
        </>
      ))}
      {selectionEnabled && (
        <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />
      )}
      {/* `sideOffset=12`: у панели свой нижний padding 4px (кнопка `h-6` в`py-1`),
          поэтому 12 даёт видимый вертикальный зазор ~8px между панелью и поповером. */}
      <ChatViewControls onOpenChange={setViewMenuOpen} sideOffset={12} />
    </FloatingCornerToolbar>
  )
}
