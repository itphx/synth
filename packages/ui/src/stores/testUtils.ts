import { useChatStore } from './chatStore'

/**
 * Сброс `chatStore` к пустому состоянию для тестов (общий хелпер вместо
 * дублирования `EMPTY_STORE` в нескольких наборах).
 */
export function resetChatStore(): void {
  useChatStore.setState({
    messagesBySession: {},
    partsBySession: {},
    turnBySession: {},
    streamFinishTickBySession: {},
    deliveryRevisionBySession: {},
    queueBySession: {},
    pendingBySession: {},
    startingBySession: {},
    retryBySession: {},
    subagentRetryBySession: {},
    subagentResumingBySession: {},
    finalErrorBySession: {},
    dismissedDurableErrorBySession: {},
    stickyNotesBySession: {},
    summarizationPendingBySession: {},
    contextUsageBySession: {},
    liveSubagentUsageBySession: {},
    historyPageBySession: {},
  } as Partial<ReturnType<typeof useChatStore.getState>>)
}
