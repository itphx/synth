// Строка очереди из pending-сообщения сессии.
//
// Вынесено из `ChatTab`, потому что преобразование нужно и загрузке сессии
// (первичная подгрузка `pending_messages`), и общему контроллеру композера
// (`useSessionComposer` → перечитывание очереди у API). Модуль отдельный —
// чтобы не было циклического импорта «композер → ChatTab → композер».

import type { MessageData, QueuedMessage } from '@/stores/chatStore'
import { mediaPartsOf } from './attachments/MessageAttachments'

/**
 * `pending_messages` сессии → строка очереди (`QueuedMessage`).
 * ADR-115: число вложений считаем по медиа-частям сообщения.
 */
export function toQueuedMessage(pm: MessageData): QueuedMessage {
  const streamId = streamIdOf(pm)
  return {
    id: pm.id,
    // ADR-118 §4: поток сообщения — второй адрес строки. Событие `stream.start`
    // называет поток, и у служебных сообщений он не совпадает с `Message.id`
    // (см. `QueuedMessage.streamId`) — без него строку снять нечем.
    ...(streamId ? { streamId } : {}),
    content: pm.content,
    agentRole: pm.agent_role || null,
    attachmentCount: mediaPartsOf(pm.parts).length,
  }
}

/** `metadata.stream_id` сообщения (пусто — метаданных нет/старое ядро). */
function streamIdOf(pm: MessageData): string {
  const raw = pm.metadata?.stream_id
  return typeof raw === 'string' ? raw : ''
}
