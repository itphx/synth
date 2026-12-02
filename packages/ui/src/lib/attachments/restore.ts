// ADR-115: восстановление вложений сообщения в композер (возврат текста в поле ввода).
//
// Один шов на все пути «вернуть реплику в композер»: действие «Повторить»
// (`ChatTab`), возврат из очереди (`useSessionComposer`). Раньше помощник жил
// внутри `ChatTab`, поэтому возврат из очереди терял вложения: текст с маркером
// `[image: …]` возвращался, а самого вложения в композере не было.

import type { MediaPartData, Part } from '@itphx/synth-shared/types'
import { attachmentThumbnailUrl } from '@/lib/api/attachments'
import { useAttachmentsStore, type RestorableAttachment } from '@/stores/attachmentsStore'

/** Типы частей, которые являются вложением (ADR-115). */
const MEDIA_PART_TYPES = new Set(['image', 'audio', 'video', 'file'])

/**
 * Восстановить вложения сообщения в композер.
 *
 * У медиа-части есть `blobPath` (серверный id вложения) и метаданные; исходного
 * `File` в истории нет, поэтому элементы сразу `ready`. Для изображений
 * `previewUrl` — **миниатюра** (`?variant=thumb`, ADR-115): превью 64×64 в
 * композере не должно тянуть полноразмерный оригинал (локального object URL
 * уже не существует). Нет миниатюры — `AttachedFilesList` один раз подставит
 * оригинал.
 *
 * Пустой/отсутствующий список частей — no-op (сообщение без вложений).
 *
 * `options.limit` — потолок черновика: `null` — без потолка (возврат пачки
 * сообщений из очереди и «Повторить»: лимит проверяется на отправке, иначе
 * часть вложений терялась бы при восстановлении молча).
 */
export function restoreAttachmentsFromMessage(
  sessionId: string,
  parts: Part[] | null | undefined,
  options?: { limit?: number | null },
): void {
  if (!parts || parts.length === 0) return
  const items: RestorableAttachment[] = []
  for (const part of parts) {
    if (!MEDIA_PART_TYPES.has(part.type)) continue
    const data = part.data as MediaPartData | undefined
    if (!data || typeof data.blobPath !== 'string' || data.blobPath === '') continue
    const mimeType = typeof data.mime === 'string' && data.mime !== '' ? data.mime : 'application/octet-stream'
    items.push({
      blobPath: data.blobPath,
      mimeType,
      size: typeof data.size === 'number' ? data.size : 0,
      name: data.name,
      partId: part.id,
      previewUrl: mimeType.toLowerCase().startsWith('image/')
        ? attachmentThumbnailUrl(sessionId, part.id)
        : undefined,
    })
  }
  if (items.length > 0) useAttachmentsStore.getState().restore(sessionId, items, options)
}
