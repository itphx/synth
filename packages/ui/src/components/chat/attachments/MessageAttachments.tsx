// Вложения отправленного сообщения (ADR-115): миниатюры, плееры и чипы файлов.

import { useEffect, useRef, useState } from 'react'
import type { MediaPartData, Part } from '@itphx/synth-shared/types'
import { Icon } from '@/components/icon/Icon'
import { useI18n } from '@/lib/i18n'
import { formatFileSize } from '@/lib/attachments/file-size'
import { attachmentContentUrl, attachmentThumbnailUrl } from '@/lib/api/attachments'
import { useChatStore } from '@/stores/chatStore'
import { attachmentFileIcon } from './AttachedFilesList'
import { AttachmentGallery, type AttachmentGalleryImage } from './AttachmentGallery'

export interface MessageAttachmentsProps {
  sessionId: string
  parts: Part[]
}

/** Медиа-часть сообщения с типизированными данными (ADR-115). */
export interface MediaPart {
  id: string
  type: 'image' | 'audio' | 'video' | 'file'
  data: MediaPartData
}

const MEDIA_PART_TYPES = new Set(['image', 'audio', 'video', 'file'])

/** Данные части похожи на `MediaPartData` (mime обязателен, остальное — по возможности). */
function isMediaPartData(data: unknown): data is MediaPartData {
  if (!data || typeof data !== 'object') return false
  const mime = (data as { mime?: unknown }).mime
  return typeof mime === 'string' && mime.length > 0
}

/** Часть сообщения → медиа-часть; текстовые/служебные части дают `null`. */
export function toMediaPart(part: Part): MediaPart | null {
  if (!part || typeof part.id !== 'string' || !MEDIA_PART_TYPES.has(part.type)) return null
  if (!isMediaPartData(part.data)) return null
  return { id: part.id, type: part.type as MediaPart['type'], data: part.data }
}

/** Медиа-части сообщения в исходном порядке (текст и тулы отбрасываются). */
export function mediaPartsOf(parts: Part[] | null | undefined): MediaPart[] {
  if (!parts || parts.length === 0) return []
  const result: MediaPart[] = []
  for (const part of parts) {
    const media = toMediaPart(part)
    if (media) result.push(media)
  }
  return result
}

/** Есть ли у сообщения хоть одно вложение — чтобы не схлопнуть ответ, состоящий только из картинки. */
export function hasMediaParts(parts: Part[] | null | undefined): boolean {
  return mediaPartsOf(parts).length > 0
}

/**
 * Задержки повторов миниатюры (мс), по одному на попытку.
 *
 * Первый повтор — почти сразу: чаще всего `404` на миниатюру означает не
 * «миниатюры нет», а гонку «сообщение принято, но ещё не материализовано в
 * историю» (оно лежит в очереди сессии, а `appendMessage` делает процессор).
 * Второй — с большим зазором: материализация ждёт Phase 1/границы шага.
 * После исчерпания — фоллбек на оригинал (прежнее поведение).
 */
const THUMB_RETRY_DELAYS_MS = [400, 1200] as const

/** Состояние превью: фоллбек на оригинал, номер попытки, терминальная ошибка. */
interface ThumbState {
  /** Миниатюры нет — показываем оригинал. */
  original: boolean
  /** Сколько повторов миниатюры уже сделано. */
  attempt: number
  /** Не отдался и оригинал — картинка остаётся битой (без цикла). */
  failed: boolean
  /** Счётчик перезапросов: меняет `key` у `<img>` (тот же URL, новый запрос). */
  nonce: number
}

const INITIAL_THUMB_STATE: ThumbState = { original: false, attempt: 0, failed: false, nonce: 0 }

/**
 * Превью изображения в сетке (ADR-115): серверная миниатюра (`?variant=thumb`).
 *
 * Миниатюры нет (не применима/ещё не сгенерирована) — сервер отвечает `404`;
 * тогда до **двух** повторов с коротким backoff (`THUMB_RETRY_DELAYS_MS`), затем
 * однократный фоллбек на оригинал, затем — битая картинка без цикла.
 *
 * Оживление после материализации: сообщение, принятое в очередь, ещё не в
 * истории, поэтому раздача части отвечает `404`. Когда оно записывается
 * (`message.delivered` → `bumpDeliveryRevision`), превью, находившееся в
 * ошибке/фоллбеке, сбрасывается и перезапрашивается — без перезагрузки
 * страницы. Успешная миниатюра ревизию игнорирует (иначе лишний трафик и
 * мигание).
 */
function AttachmentThumbImage({
  sessionId,
  partId,
  alt,
}: {
  sessionId: string
  partId: string
  alt: string
}) {
  const revision = useChatStore((s) => s.deliveryRevisionBySession[sessionId] ?? 0)
  const [state, setState] = useState<ThumbState>(INITIAL_THUMB_STATE)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRevision = useRef(revision)

  // Таймер повтора не должен пережить размонтирование (иначе setState после
  // unmount и висящий таймер на каждую картинку).
  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current)
    },
    [],
  )

  useEffect(() => {
    if (revision === lastRevision.current) return
    lastRevision.current = revision
    // Сбрасываем только провалившееся превью: успешное не перезапрашиваем.
    setState((prev) =>
      prev.original || prev.failed ? { ...INITIAL_THUMB_STATE, nonce: prev.nonce + 1 } : prev,
    )
  }, [revision])

  const handleError = () => {
    if (state.failed) return
    if (state.original) {
      // Оригинал тоже не отдался — прежнее поведение: битая картинка, без цикла.
      setState((prev) => ({ ...prev, failed: true }))
      return
    }
    const delay = THUMB_RETRY_DELAYS_MS[state.attempt]
    if (delay === undefined) {
      // Повторы исчерпаны — миниатюры нет, подставляем оригинал.
      setState((prev) => ({ ...prev, original: true, attempt: 0, nonce: prev.nonce + 1 }))
      return
    }
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null
      setState((prev) => ({ ...prev, attempt: prev.attempt + 1, nonce: prev.nonce + 1 }))
    }, delay)
  }

  return (
    <img
      // Смена `key` — перезапрос того же URL (новый элемент, новый запрос).
      key={state.nonce}
      src={
        state.original
          ? attachmentContentUrl(sessionId, partId)
          : attachmentThumbnailUrl(sessionId, partId)
      }
      alt={alt}
      loading="lazy"
      onError={handleError}
      className="size-full object-cover"
    />
  )
}

/**
 * Вложения в теле сообщения: изображения сеткой миниатюр (клик — галерея),
 * аудио и видео — компактные плееры, прочие файлы — чипы с именем, размером
 * и ссылкой «открыть». Байты отдаёт `GET /sessions/:id/attachments/:partId`.
 *
 * Превью в ленте — **серверная миниатюра** (`?variant=thumb`, ADR-115): оригинал
 * 92-МБ видео не скачивается ради квадратика. Нет миниатюры (`404`) — до двух
 * повторов с коротким backoff, затем фоллбек на оригинал (картинки); у видео
 * `poster` при отсутствии миниатюры просто не показывается, а сам файл не
 * грузится до Play (`preload="none"`).
 *
 * Пустой список частей не оставляет в разметке ничего (`null`).
 */
export function MessageAttachments({ sessionId, parts }: MessageAttachmentsProps) {
  const { t } = useI18n()
  const [gallery, setGallery] = useState<{ open: boolean; index: number }>({ open: false, index: 0 })

  const media = mediaPartsOf(parts)
  if (media.length === 0) return null

  const images = media.filter((part) => part.type === 'image')
  const audio = media.filter((part) => part.type === 'audio')
  const video = media.filter((part) => part.type === 'video')
  const files = media.filter((part) => part.type === 'file')

  // Имя — из метаданных части; без имени показываем нейтральное «Файл».
  const nameOf = (part: MediaPart): string =>
    part.data.name?.trim() || t('chat.message.attachments.file')
  const urlOf = (part: MediaPart): string => attachmentContentUrl(sessionId, part.id)
  const imageAltOf = (part: MediaPart): string =>
    t('chat.message.attachments.imageAlt', { name: nameOf(part) })

  const galleryImages: AttachmentGalleryImage[] = images.map((part) => ({
    url: urlOf(part),
    name: nameOf(part),
  }))

  return (
    <div className="mb-2 flex flex-col gap-2" data-testid="message-attachments">
      {images.length > 0 && (
        <div className="grid max-w-[18rem] grid-cols-4 gap-2" data-testid="message-attachments-images">
          {images.map((part, index) => (
            <button
              key={part.id}
              type="button"
              onClick={() => setGallery({ open: true, index })}
              aria-label={imageAltOf(part)}
              title={nameOf(part)}
              data-testid="message-attachment-image"
              className="aspect-square overflow-hidden rounded-lg border border-border bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <AttachmentThumbImage sessionId={sessionId} partId={part.id} alt={imageAltOf(part)} />
            </button>
          ))}
        </div>
      )}

      {audio.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="message-attachments-audio">
          {audio.map((part) => (
            <div
              key={part.id}
              data-testid="message-attachment-audio"
              className="flex max-w-full flex-col gap-1 rounded-lg border border-border px-2 py-1.5"
            >
              <span className="flex min-w-0 items-center gap-1.5 text-xs">
                <Icon name="file-music" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 max-w-[16rem] truncate">{nameOf(part)}</span>
                <span className="sr-only">{t('chat.message.attachments.audio')}</span>
              </span>
              <audio
                controls
                preload="metadata"
                src={urlOf(part)}
                aria-label={nameOf(part)}
                data-testid="message-attachment-audio-player"
                className="h-9 w-full max-w-[280px]"
              />
            </div>
          ))}
        </div>
      )}

      {video.length > 0 && (
        <div className="flex flex-col gap-2" data-testid="message-attachments-video">
          {video.map((part) => (
            <div key={part.id} data-testid="message-attachment-video" className="flex flex-col gap-1">
              <span className="flex min-w-0 items-center gap-1.5 text-xs">
                <Icon name="file-3" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 max-w-[16rem] truncate">{nameOf(part)}</span>
                <span className="sr-only">{t('chat.message.attachments.video')}</span>
              </span>
              <video
                controls
                preload="none"
                poster={attachmentThumbnailUrl(sessionId, part.id)}
                src={urlOf(part)}
                aria-label={nameOf(part)}
                data-testid="message-attachment-video-player"
                className="max-h-[240px] w-full max-w-[320px] rounded-lg border border-border bg-muted"
              />
            </div>
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="message-attachments-files">
          {files.map((part) => (
            <div
              key={part.id}
              data-testid="message-attachment-file"
              title={nameOf(part)}
              className="flex max-w-full items-center gap-1.5 rounded-lg border border-border px-2 py-1 text-xs"
            >
              <Icon
                name={attachmentFileIcon({ mimeType: part.data.mime })}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 max-w-[12rem] truncate">{nameOf(part)}</span>
              {part.data.size > 0 && (
                <span className="shrink-0 text-muted-foreground">{formatFileSize(part.data.size)}</span>
              )}
              <span className="sr-only">{t('chat.message.attachments.file')}</span>
              <a
                href={urlOf(part)}
                target="_blank"
                rel="noreferrer"
                data-testid="message-attachment-open"
                aria-label={`${t('chat.message.attachments.open')}: ${nameOf(part)}`}
                title={`${t('chat.message.attachments.open')}: ${nameOf(part)}`}
                className="flex shrink-0 items-center gap-1 rounded px-1 text-primary hover:bg-primary/10 pointer-coarse:min-h-10"
              >
                <Icon name="external-link" className="size-3.5" />
                {t('chat.message.attachments.open')}
              </a>
            </div>
          ))}
        </div>
      )}

      {images.length > 0 && (
        <AttachmentGallery
          sessionId={sessionId}
          images={galleryImages}
          open={gallery.open}
          index={gallery.index}
          onIndexChange={(index) => setGallery({ open: true, index })}
          onOpenChange={(open) => setGallery((prev) => ({ ...prev, open }))}
        />
      )}
    </div>
  )
}
