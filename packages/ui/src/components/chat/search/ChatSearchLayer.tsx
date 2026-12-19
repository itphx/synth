// Слой плавающей панели поиска поверх центральной области.
//
// Рендерится в `CenterPanel` на любой вкладке: область «Сессия» доступна
// только на вкладке чата, иначе — «Проект» (если есть проект) или «Везде».
// Шорткат `Ctrl+F`/`Cmd+F` открывает панель на вкладке чата, когда фокус не в
// поле ввода.
import { useEffect } from 'react'
import { useActiveProject } from '@/hooks/useActiveProject'
import { useUIStore } from '@/stores/useUIStore'
import { ChatSearchPanel } from './ChatSearchPanel'

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  return el.isContentEditable === true || EDITABLE_TAGS.has(el.tagName)
}

export function ChatSearchLayer() {
  const open = useUIStore((s) => s.chatSearchOpen)
  const activeCenterTabId = useUIStore((s) => s.activeCenterTabId)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const { projectId } = useActiveProject()

  const activeTab = centerTabs.find((tab) => tab.id === activeCenterTabId)
  const sessionId = activeTab?.type === 'chat' ? (activeTab.data.sessionId ?? null) : null

  // Шорткат Ctrl+F / Cmd+F на вкладке чата (фокус не в поле ввода).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      if (event.key.toLowerCase() !== 'f') return
      if (isEditableTarget(event.target)) return
      if (isEditableTarget(document.activeElement)) return
      const state = useUIStore.getState()
      const tab = state.centerTabs.find((t) => t.id === state.activeCenterTabId)
      if (tab?.type !== 'chat') return
      event.preventDefault()
      state.openChatSearch()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  if (!open) return null

  return (
    <div className="absolute top-2 right-3 z-30" data-testid="chat-search-layer">
      <ChatSearchPanel
        sessionId={sessionId}
        projectId={projectId}
        onClose={() => useUIStore.getState().closeChatSearch()}
      />
    </div>
  )
}
