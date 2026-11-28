// questionStore: вопросы пользователю сессии (этап 1 roadmap 0.13 — блок 1.3).
//
// Хранит записи вопросов (`QuestionRecord`) по сессиям. Вопрос — персистентная
// запись на сервере (ADR-096, порт `QuestionRepository`): она переживает
// реконнект UI, поэтому список восстанавливается по
// `GET /api/v2/sessions/:id/questions?status=pending`, а live-обновление
// приходит событиями `user_question.*` (диспетчер `stores/transportStore.ts`).
//
// Порядок записей: pending — первыми (ждут ответа), внутри группы — свежие
// первыми (по `createdAt`).

import { create } from 'zustand'
import type { QuestionRecord } from '@itphx/synth-shared/types'

/** Черновик набранных ответов дока вопросов (память инстанса, не персист). */
export interface QuestionDraft {
  /** Текущий вопрос (индекс в записи). */
  step: number
  /** Выбранные значения вариантов по индексу вопроса. */
  selected: Record<number, string[]>
  /** Текст «своего ответа» по индексу вопроса. */
  custom: Record<number, string>
  /** Раскрыто ли поле «свой ответ» по индексу вопроса. */
  customOpen: Record<number, boolean>
  /** Текущий шаг дока: ответы или итоговая проверка. */
  phase: 'answer' | 'reviewing'
  /** Свёрнут ли док. */
  collapsed: boolean
  /** Была ли попытка продолжить/отправить без ответов на все вопросы. */
  attempted: boolean
}

interface QuestionStore {
  /** Записи вопросов по сессиям (pending — первыми, свежие первыми). */
  bySession: Record<string, QuestionRecord[]>
  /** Черновики дока: ключ `${sessionId}:${recordId}` (только память стора). */
  drafts: Record<string, QuestionDraft>

  /** Добавить запись, если её ещё нет (дедуп по `id`). */
  add: (sessionId: string, record: QuestionRecord) => void
  /** Добавить или заменить запись по `id`. */
  upsert: (sessionId: string, record: QuestionRecord) => void
  /** Убрать запись по `id`. */
  remove: (sessionId: string, id: string) => void
  /** Очистить записи сессии. */
  clearSession: (sessionId: string) => void
  /** Заменить весь набор записей сессии (восстановление после перезагрузки). */
  setAll: (sessionId: string, records: QuestionRecord[]) => void
  /**
   * Сохранить черновик дока вопросов сессии (ключ `${sessionId}:${recordId}`).
   *
   * Только память стора: переживает переключение вкладок и размонтирование
   * дока (развёрнутый композер, закрытие вкладки), но не reload страницы —
   * набранные ответы не «переезжают» в док другой сессии (ключ сессии).
   */
  saveDraft: (sessionId: string, recordId: string, draft: QuestionDraft) => void
  /** Черновик дока по сессии и записи (нет — undefined). */
  getDraft: (sessionId: string, recordId: string) => QuestionDraft | undefined
  /** Удалить черновик (успешная отправка/отмена — ответы больше не нужны). */
  clearDraft: (sessionId: string, recordId: string) => void
  /** Удалить все черновики сессии (вместе с записями при очистке сессии). */
  clearSessionDrafts: (sessionId: string) => void
}

/** Ключ черновика дока: ответы сессии A не должны попадать в док сессии B. */
function draftKey(sessionId: string, recordId: string): string {
  return `${sessionId}:${recordId}`
}

/** Время создания записи (0 — дата не разбирается). */
function createdAtMs(record: QuestionRecord): number {
  const parsed = Date.parse(record.createdAt ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/** Сортировка: pending — первыми, внутри группы — свежие первыми. */
function sortRecords(records: QuestionRecord[]): QuestionRecord[] {
  return [...records].sort((a, b) => {
    const aPending = a.status === 'pending' ? 0 : 1
    const bPending = b.status === 'pending' ? 0 : 1
    if (aPending !== bPending) return aPending - bPending
    return createdAtMs(b) - createdAtMs(a)
  })
}

export const useQuestionStore = create<QuestionStore>()((set, get) => ({
  bySession: {},

  add: (sessionId, record) => {
    const current = get().bySession[sessionId] ?? []
    if (current.some((q) => q.id === record.id)) return
    set((s) => ({
      bySession: { ...s.bySession, [sessionId]: sortRecords([...current, record]) },
    }))
  },

  upsert: (sessionId, record) => {
    const current = get().bySession[sessionId] ?? []
    const rest = current.filter((q) => q.id !== record.id)
    set((s) => ({
      bySession: { ...s.bySession, [sessionId]: sortRecords([...rest, record]) },
    }))
  },

  remove: (sessionId, id) => {
    const current = get().bySession[sessionId]
    if (!current) return
    const next = current.filter((q) => q.id !== id)
    if (next.length === 0) {
      set((s) => {
        const bySession = { ...s.bySession }
        delete bySession[sessionId]
        return { bySession }
      })
      get().clearDraft(sessionId, id)
      return
    }
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: next } }))
    get().clearDraft(sessionId, id)
  },

  clearSession: (sessionId) => {
    set((s) => {
      const bySession = { ...s.bySession }
      delete bySession[sessionId]
      return { bySession }
    })
    get().clearSessionDrafts(sessionId)
  },

  setAll: (sessionId, records) => {
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: sortRecords(records) } }))
  },

  drafts: {},

  saveDraft: (sessionId, recordId, draft) => {
    if (!sessionId || !recordId) return
    const key = draftKey(sessionId, recordId)
    set((s) => {
      if (s.drafts[key] === draft) return s
      return { drafts: { ...s.drafts, [key]: draft } }
    })
  },

  getDraft: (sessionId, recordId) => {
    if (!sessionId || !recordId) return undefined
    return get().drafts[draftKey(sessionId, recordId)]
  },

  clearDraft: (sessionId, recordId) => {
    if (!sessionId || !recordId) return
    const key = draftKey(sessionId, recordId)
    set((s) => {
      if (!(key in s.drafts)) return s
      const next = { ...s.drafts }
      delete next[key]
      return { drafts: next }
    })
  },

  clearSessionDrafts: (sessionId) => {
    if (!sessionId) return
    const prefix = `${sessionId}:`
    set((s) => {
      let changed = false
      const next: Record<string, QuestionDraft> = {}
      for (const [key, value] of Object.entries(s.drafts)) {
        if (key.startsWith(prefix)) {
          changed = true
          continue
        }
        next[key] = value
      }
      if (!changed) return s
      return { drafts: next }
    })
  },
}))

/**
 * Записи вопросов сессии, ожидающие ответа (`status === 'pending'`).
 *
 * Вне React вызывается без второго аргумента (берётся текущее состояние
 * стора); в компоненте — с явным списком записей сессии, чтобы подписка
 * оставалась реактивной.
 */
export function pendingFor(
  sessionId: string,
  records?: QuestionRecord[],
): QuestionRecord[] {
  const list = records ?? (useQuestionStore.getState().bySession[sessionId] ?? [])
  return list.filter((q) => q.status === 'pending')
}
