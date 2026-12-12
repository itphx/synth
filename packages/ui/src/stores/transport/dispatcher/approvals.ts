import { claimActionToast } from '../../notificationStore'
import { PERMISSION_ASK_TIMEOUT_MS, parsePermissionPreview, parsePermissionTrigger, usePermissionStore } from '../../permissionStore'
import { useQuestionStore } from '../../questionStore'
import { useSessionsStore } from '../../sessionsStore'
import { isTurnActive } from '../live-turn'
import { permissionNotifyLabel, questionNotifyName } from './background'
import { isSessionActive } from './support'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import type { SessionEventScope } from './context'
import type { QuestionItem, QuestionRecord } from '@itphx/synth-shared/types'

// Вопросы и подтверждения (`question.*`, `permission.*`, `user_question.*`).
// Вынесено из `transportStore.ts` (ADR-095, шаг T4); тела обработчиков перенесены
// дословно (`break` → `return true`).
//
// Контракт группы: кадр своего семейства обработан → `true`; чужой кадр →
// `false` (диспетчер пробует следующую группу). Семейства не пересекаются,
// поэтому порядок групп в `dispatcher/index.ts` на поведение не влияет.

export function handleApprovalEvents(scope: SessionEventScope): boolean {
  const { type, payload, sid } = scope
  const { setQueueStalled, updateQueueCount } = scope.chat

  switch (type) {
      case 'question.asked': {
        const pendingCount = (payload.pending_count as number) || 0
        if (pendingCount > 0) {
          const hasStream = isTurnActive(sid)
          if (!hasStream) {
            setQueueStalled(sid, pendingCount)
          } else {
            updateQueueCount(sid, pendingCount)
          }
        }
        return true
      }

      case 'permission.asked': {
        const approvalId = payload.approval_id as string | undefined
        if (!approvalId) return true

        const toolName = (payload.tool as string) || (payload.tool_name as string) || 'tool'
        // ⚠️ `payload.params` — АРГУМЕНТЫ ТУЛА (уже занято). Параметры
        // «виновника» лежат в `payload.trigger.params` — не путать.
        const params = (payload.arguments as Record<string, unknown>)
          || (payload.params as Record<string, unknown>)
          || {}
        const reason = (payload.reason as string) || ''
        const timeoutMs = (payload.ask_timeout_ms as number | undefined) ?? PERMISSION_ASK_TIMEOUT_MS
        // Превью изменений (аддитивно): diff по файлам, которые тул изменит.
        const preview = parsePermissionPreview(payload.preview)
        // Shell-грант: паттерны, которые будут разрешены в сессии (аддитивно).
        const save = Array.isArray(payload.save)
          ? payload.save.filter((item): item is string => typeof item === 'string')
          : undefined
        // Точные исполняемые сегменты команды (аддитивно, ADR-029): человек
        // должен видеть, что именно выполнится.
        const commands = Array.isArray(payload.commands)
          ? payload.commands.filter((item): item is string => typeof item === 'string')
          : undefined
        // Каталоги гранта (аддитивно): ядро отдаёт `saveDirectories` (camelCase
        // — исключение из snake_case payload), snake_case принимаем для
        // устойчивости.
        const rawSaveDirectories = payload.saveDirectories ?? payload.save_directories
        const saveDirectories = Array.isArray(rawSaveDirectories)
          ? rawSaveDirectories.filter((item): item is string => typeof item === 'string')
          : undefined
        // Структурная причина ask'а («виновник») — аддитивно: без него UI
        // показывает прежний текст причины.
        const trigger = parsePermissionTrigger(payload.trigger)

        usePermissionStore.getState().addRequest(sid, {
          approvalId,
          toolName,
          params,
          reason,
          askedAt: new Date().toISOString(),
          timeoutMs,
          ...(preview ? { preview } : {}),
          ...(save ? { save } : {}),
          ...(commands ? { commands } : {}),
          ...(saveDirectories ? { saveDirectories } : {}),
          ...(trigger ? { trigger } : {}),
        })
        // Тост — только для **не** открытой сессии (в открытой карточка
        // подтверждения и так на экране) и не чаще одного за 10 с на сессию:
        // ядро публикует `permission.asked` пачкой на параллельные тулы, без
        // окна экран залило бы десятком тостов. `permission.replied` метку
        // дедупликации не трогает — окно истечёт само.
        if (!isSessionActive(sid) && claimActionToast(sid)) {
          notifyMessage({
            text: i18nText('notify.permission.asked', {
              name: permissionNotifyLabel(toolName, commands),
            }),
            type: 'info',
            category: 'system',
            sessionId: sid,
            // Человек обязан действовать: без ответа ход стоит.
            requiresAction: true,
          })
        }
        return true
      }

      // Ответ/снятие подтверждения (PROP-127 T5): сервер публикует
      // `permission.replied` и для запросов, которые пользователь не отвечал —
      // каскад отказа по пакету ожидающих и авто-одобрение соседнего запроса
      // грантом «Разрешить в сессии». Карточка снимается с очереди.
      case 'permission.replied': {
        const approvalId = payload.approval_id as string | undefined
        if (!approvalId) return true
        usePermissionStore.getState().removeRequest(sid, approvalId)
        // DTO-счётчик висящих подтверждений в сторе сессий — тоже протухает:
        // ответ снимает одно ожидание, а список сессий заново не запрашивается.
        // Уменьшаем счётчик локально (в минус не уходим). Если у сессии остались
        // другие ожидания — их видно по живому стору (`requestsBySession`).
        useSessionsStore.setState((s) => ({
          sessions: s.sessions.map((sess) => {
            if (sess.id !== sid) return sess
            const count = sess.pending_approvals ?? 0
            if (count <= 0) return sess
            return { ...sess, pending_approvals: count - 1 }
          }),
        }))
        return true
      }

      // Вопросы пользователю (`ask_user`, этап 1 roadmap 0.13 — блок 1.3).
      // ⚠️ Это НЕ `question.asked` — тот означает «очередь зависла» (см. выше).
      case 'user_question.asked': {
        const full = payload.question as QuestionRecord | undefined
        const questionId = (payload.question_id as string | undefined) || full?.id
        if (!questionId) return true

        const now = new Date().toISOString()
        const record: QuestionRecord = full && typeof full === 'object'
          ? { ...full, id: full.id || questionId, sessionId: full.sessionId || sid }
          : {
              id: questionId,
              sessionId: sid,
              status: 'pending',
              questions: (payload.questions as QuestionItem[]) ?? [],
              createdAt: now,
              updatedAt: now,
              // Срок ожидания из события (ISO-8601) — по нему UI рисует
              // обратный отсчёт; без таймаута поля нет.
              ...(payload.expires_at ? { expiresAt: String(payload.expires_at) } : {}),
              ...(payload.turn_id ? { turnId: String(payload.turn_id) } : {}),
              ...(payload.tool_call_id ? { toolCallId: String(payload.tool_call_id) } : {}),
              ...(payload.agent_role ? { agentRole: String(payload.agent_role) } : {}),
            }
        useQuestionStore.getState().add(sid, record)
        // Тост — только если сессия **не** открыта: в открытой сессии док
        // вопроса и так виден пользователю. Непрочитанный счётчик в дереве
        // инкрементит сам `notifyMessage` (то же правило, что в нём).
        if (!isSessionActive(sid)) {
          notifyMessage({
            text: i18nText('notify.question.asked', { name: questionNotifyName(record.questions) }),
            type: 'info',
            category: 'system',
            sessionId: sid,
            // Агент ждёт ответа человека — это и есть «требуется действие».
            requiresAction: true,
          })
        }
        return true
      }

      // Вопрос закрыт (ответили или отменили) — из pending он уходит.
      case 'user_question.answered':
      case 'user_question.cancelled': {
        const questionId = payload.question_id as string | undefined
        if (questionId) useQuestionStore.getState().remove(sid, questionId)
        return true
      }

  }

  return false
}
