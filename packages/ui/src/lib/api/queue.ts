// queue: домен API v2 (ADR-095) — объект `queueApi` и его DTO.

import type { EnqueuedMessageSnapshot } from '@itphx/synth-shared/types'
import { BASE_URL, fetchJSON } from './base'

/**
 * Адресация элемента очереди (ADR-104): `id` приоритетнее `index`; число —
 * обратная совместимость (= `index`).
 */
export type QueueTarget = number | { id?: string; index?: number }

function targetQuery(target?: QueueTarget): string {
  if (typeof target === 'number') return `?index=${target}`
  if (target && typeof target.id === 'string' && target.id !== '') {
    return `?id=${encodeURIComponent(target.id)}`
  }
  if (target && target.index !== undefined) return `?index=${target.index}`
  return ''
}

function targetBody(target?: QueueTarget): Record<string, unknown> {
  if (typeof target === 'number') return { index: target }
  if (target && typeof target.id === 'string' && target.id !== '') return { id: target.id }
  if (target && target.index !== undefined) return { index: target.index }
  return {}
}

export const queueApi = {
  // Очередь (API v2 — /queue/:sessionId)
  async clearQueue(sessionId: string): Promise<void> {
    return fetchJSON(`${BASE_URL}/queue/${encodeURIComponent(sessionId)}/clear`, {
      method: 'POST',
    })
  },

  /**
   * Переупорядочивание очереди (DnD): `POST /queue/:sessionId/reorder {ids}`.
   *
   * `ids` — полный желаемый порядок серверных id (неизвестные элементы
   * остаются в конце). `409 QUEUE_CHANGED` — очередь на сервере уже другая
   * (элемент увели/добавили): вызывающий перечитывает очередь; `400` —
   * некорректный запрос. Код ошибки — `error.code` (см. `isQueueChangedError`).
   */
  async reorderQueue(sessionId: string, ids: string[]): Promise<void> {
    await fetchJSON<void>(`${BASE_URL}/queue/${encodeURIComponent(sessionId)}/reorder`, {
      method: 'POST',
      body: JSON.stringify({ ids }),
    })
  },

  /**
   * Вернуть сообщение (или всю очередь) в поле ввода.
   *
   * `texts` — тексты возвращённых сообщений (прежний контракт). Аддитивно
   * `messages` — снимки с частями (ADR-118 §3): по ним композер восстанавливает
   * чипы вложений (ADR-115) — без снимка возврат терял картинки/файлы.
   */
  async returnQueue(
    sessionId: string,
    target?: QueueTarget,
  ): Promise<{ texts: string[]; messages?: EnqueuedMessageSnapshot[] }> {
    const base = `${BASE_URL}/queue/${encodeURIComponent(sessionId)}/return`
    return fetchJSON(`${base}${targetQuery(target)}`, {
      method: 'POST',
    })
  },

  /**
   * Принудительный steer: сообщение из очереди уходит в текущий ход (ADR-104).
   * Адресация — `id` (приоритет) или `index`; без них сервер берёт первое.
   * Ответ 202; 409 `NO_ACTIVE_TURN`/`CONFLICT`, 429 при лимите инъекций, 404 — нет элемента.
   */
  async steerQueue(
    sessionId: string,
    target?: QueueTarget,
  ): Promise<{ steered: boolean; pending_count: number }> {
    return fetchJSON(`${BASE_URL}/queue/${encodeURIComponent(sessionId)}/steer`, {
      method: 'POST',
      ...(target !== undefined ? { body: JSON.stringify(targetBody(target)) } : {}),
    })
  },

  async resumeQueue(sessionId: string): Promise<void> {
    return fetchJSON(`${BASE_URL}/queue/${encodeURIComponent(sessionId)}/resume`, {
      method: 'POST',
    })
  },

  // API v2: немедленный повтор при backoff (без ожидания паузы)
  async retryQueueNow(sessionId: string): Promise<void> {
    await fetchJSON(`${BASE_URL}/queue/${encodeURIComponent(sessionId)}/retry-now`, {
      method: 'POST',
    })
  },

  // API v2: отменить повторные попытки (снять pending, разблокировать)
  async cancelQueueRetry(sessionId: string): Promise<void> {
    await fetchJSON(`${BASE_URL}/queue/${encodeURIComponent(sessionId)}/cancel-retry`, {
      method: 'POST',
    })
  },
}

/** Код ошибки «очередь изменилась» (`409 QUEUE_CHANGED` на `reorder`). */
export const QUEUE_CHANGED_CODE = 'QUEUE_CHANGED'

/**
 * Код отказа `409`: сообщение уже выполняется в текущем ходе (`MESSAGE_RUNNING`).
 *
 * Элемент очереди взят в работу — вернуть/удалить/вклинить его нельзя. Код
 * различаем **по `code`**, а не по статусу: 409 у очереди означает и
 * `NO_ACTIVE_TURN`, и `QUEUE_CHANGED`, и лимиты — общий текст «ошибка очереди»
 * не подсказывает человеку, что произошло.
 */
export const MESSAGE_RUNNING_CODE = 'MESSAGE_RUNNING'

/** Ошибка «сообщение уже выполняется в текущем ходе» (`409 MESSAGE_RUNNING`). */
export function isMessageRunningError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  return (err as { code?: unknown }).code === MESSAGE_RUNNING_CODE
}

/**
 * Ошибка «элемента очереди с таким id больше нет» (`404`).
 *
 * Строка устарела (её вернули/применили в другом клиенте): локальный список
 * недостоверен, вызывающий перечитывает состав очереди.
 */
export function isQueueItemNotFoundError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  return (err as { status?: unknown }).status === 404
}

/**
 * Ошибка «очередь изменилась»: сервер уже переставил/изменил очередь, запрос
 * `reorder` применять не к чему — вызывающий перечитывает состав очереди
 * (`GET /sessions/:id`) вместо локального переупорядочивания.
 */
export function isQueueChangedError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const status = (err as { status?: number }).status
  const code = (err as { code?: string }).code
  if (code) return code === QUEUE_CHANGED_CODE
  // Старое ядро может не отдавать `code` — 409 на `reorder` и есть «изменилась».
  return status === 409
}
