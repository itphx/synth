import { useAuthStore } from '../../authStore'
import { useChatStore } from '../../chatStore'
import { extractDroppedMessageIds, extractQueueItems, loadDeliveredMessage, messageFromSnapshot, notifySteerDropped, reconcileQueueFromApi, removeSteerPendingMessages } from '../queue'
import { isSessionActive, messageIdByIndex } from './support'
import { notifyMessage } from '@/hooks/useNotification'
import { i18nText } from '@/lib/i18n/text'
import type { MessageData } from '../../chatStore'
import type { SessionEventScope } from './context'

// События сообщений и очереди: приём/материализация реплики, вклинивание,
// правка и удаление сообщения, проверка качества. Вынесено из `transportStore.ts`
// (ADR-095, шаг T4); тела обработчиков перенесены дословно (`break` → `return true`).
//
// Контракт группы: кадр своего семейства обработан → `true`; чужой кадр →
// `false` (диспетчер пробует следующую группу). Семейства не пересекаются,
// поэтому порядок групп в `dispatcher/index.ts` на поведение не влияет.

export function handleMessagesEvents(scope: SessionEventScope): boolean {
  const { type, payload, sid } = scope
  const { upsertMessage, updateMessageById, setQueueCounts, setQueueItems, upsertPendingMessage } = scope.chat

  switch (type) {
      // ADR-118 §4: `message.accepted` — **адресное** подтверждение приёма
      // (доходит только отправителю). Несёт `messageId`, `mode`, `position`.
      // Содержания сообщения в событии нет — саму реплику добавляет
      // `message.delivered`; здесь ведём только строку очереди и её позицию.
      case 'message.accepted': {
        const messageId = (payload.messageId as string) || ''
        if (!messageId) return true
        const mode = (payload.mode as string) || ''
        // `steer`/`interrupt`: реплика ушла **в ход** и уже показана в ленте
        // (оптимистичная вставка `sendMessage`) — строка очереди была бы
        // дублем в панели очереди. Состав очереди уточняем у сервера.
        if (mode && mode !== 'queue') {
          reconcileQueueFromApi(sid)
          return true
        }
        // Реплика уже в ленте (отправлена из этого клиента в idle-сессии и
        // показана оптимистично): строка очереди для неё не нужна — иначе
        // `message.accepted` (ядро всегда шлёт `mode: 'queue'`) заводил бы
        // строку панели поверх активного хода. Если сервер всё же поставил её
        // в очередь, состав принесёт `queue.state`.
        if (useChatStore.getState().messagesBySession[sid]?.some((m) => m.id === messageId)) {
          return true
        }
        // Строка очереди: id известен; текст берём из уже показанной
        // оптимистичной строки (сервер его в событии не присылает — утечка снята).
        // Неизвестной строки нет — заполнится из истории при доставке.
        const knownPending = useChatStore.getState().pendingBySession[sid]
          ?.find((item) => item.id === messageId)
        upsertPendingMessage(sid, {
          id: messageId,
          content: knownPending?.content ?? '',
          agentRole: knownPending?.agentRole ?? null,
        })
        // Состав очереди уточняем у сервера (тексты и авторы — там).
        reconcileQueueFromApi(sid)
        return true
      }

      // ADR-118 §4: `message.enqueued` — **адресное** событие «сообщение принято
      // и ждёт материализации». В отличие от `message.accepted` оно несёт
      // **снимок сообщения`.
      //
      // Показываем в ленте только `delivery: 'steer'` — сообщение **вклинивается
      // в текущий ход**, поэтому оно должно быть видно сразу, до материализации.
      // `delivery: 'queue'` — обычная очередь: она живёт только в панели очереди
      // (`QueuePanel`), в ленте её нет.
      case 'message.enqueued': {
        const messageId = (payload.messageId as string) || ''
        if (!messageId) return true
        const delivery = (payload.delivery as string) === 'steer' ? 'steer' : 'queue'
        if (delivery !== 'steer') return true
        const raw = payload.message
        const snapshot = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
        const existing = useChatStore.getState().messagesBySession[sid]?.find((m) => m.id === messageId)
        const msgs = useChatStore.getState().messagesBySession[sid] || []
        const indexes = msgs
          .map((m) => m.index)
          .filter((i): i is number => typeof i === 'number' && Number.isFinite(i))
        const index = indexes.length > 0 ? Math.max(...indexes) + 1 : 0
        const message = messageFromSnapshot(messageId, snapshot, index, { steerPending: true })
        // Материализованное сообщение (у него `ord`) вклинивающимся быть не
        // может: позднее событие маркер ожидания не возвращает.
        if (existing?.ord != null) message.steerPending = false
        // Дедуп по `id`: повторное событие (догон/реконнект) — патч, не дубль.
        upsertMessage(sid, message)
        return true
      }

      // ADR-118 §4: `queue.state` — состояние очереди: счётчики и, аддитивно,
      // статусы элементов (`items: [{id, streamId?, status}]`; без текста и автора).
      case 'queue.state': {
        const pendingCount = (payload.pendingCount as number) || 0
        const steerCount = (payload.steerCount as number) || 0
        // `items` — **обязательное** поле кадра: состав очереди (`id` элемента —
        // `Message.id`, `streamId` — поток, `synthetic` — живой стрим без
        // сообщения). Клиент применяет состав сам (добавить/убрать/сменить
        // статус), поэтому переход `queued → starting` больше не требует сверки
        // по DTO: счётчики его не меняют, а состав приходит событием.
        const items = extractQueueItems(payload.items)
        setQueueCounts(sid, pendingCount, steerCount)
        const compositionChanged = setQueueItems(sid, items)
        // DTO нужен только за **текстами** новых строк (в событии их нет по
        // контракту — утечка). Один запрос на изменение состава; single-flight
        // внутри `reconcileQueueFromApi` не даёт шторма на повторных кадрах.
        if (compositionChanged) reconcileQueueFromApi(sid)
        return true
      }

      // ADR-118 §4: `message.delivered` — сообщение материализовано в истории.
      // Несёт `messageId`, `ord`, роль и автора; **содержания нет** — если
      // сообщения ещё нет в сторе, догружаем историю и дедупим по `id`/`ord`.
      case 'message.delivered': {
        const messageId = (payload.messageId as string) || ''
        if (!messageId) return true
        // Сообщение материализовано в истории — байты вложения теперь доступны
        // на раздаче. Превью, провалившие запрос до этого момента (`404` из
        // очереди), перезапрашивают их по смене ревизии доставки.
        useChatStore.getState().bumpDeliveryRevision(sid)
        const ord = typeof payload.ord === 'number' ? payload.ord : null
        const role = (payload.role as string) || undefined
        const author = (payload.author as string) || undefined
        // ADR-118 §4 (аддитивно): ход сообщения — по нему UI привязывает
        // сообщение к ходу (группировка по `turn_id`).
        const turnId = (payload.turnId as string) || undefined
        const known = useChatStore.getState().messagesBySession[sid]?.find((m) => m.id === messageId)
        // Маркер ожидания снимается: сообщение записано в историю.
        const patch: Partial<MessageData> = { steerPending: false }
        if (ord != null) patch.ord = ord
        if (role) patch.role = role
        if (author) patch.author = author
        if (turnId) patch.turn_id = turnId
        if (known) {
          updateMessageById(sid, messageId, patch)
          return true
        }
        // Сообщения в сторе нет — тянем **одно** сообщение по id (точечно),
        // а не всю историю; ошибка/404 → фоллбек на `mergeHistory`.
        void loadDeliveredMessage(sid, messageId, patch)
        return true
      }

      // ADR-118 §1/§4: начало хода.

      case 'message_added':
      case 'message.added': {
        // События родителя — плоские поля; события дочерней сессии
        // (`publishMessageAdded` в task.ts) несут сериализованное сообщение во
        // вложенном `message` (+ top-level `index`). Без разворачивания вложенный
        // payload давал фантомное пустое сообщение с index: undefined.
        const nested = payload.message && typeof payload.message === 'object'
          ? payload.message as Record<string, unknown>
          : undefined
        const src = nested ?? payload
        const usage = (src.usage as MessageData['usage']) ?? undefined
        // ADR-118 §4/§5: `message.added` — legacy-событие совместимости
        // (усечённый контент). Сообщение шага уже пришло `step.started` /
        // `part.*` и живёт в ленте; событие обязано адресоваться **тем же**
        // `id` (ядро кладёт его в payload, старое ядро — нет, тогда берём id
        // живого сообщения хода). Без адреса создавался второй пузырь того же
        // ответа («правильный» + задвоенный).
        const addedRole = (src.role as string) || 'assistant'
        const addedId = (src.id as string) || (src.message_id as string)
          || (addedRole === 'assistant' ? useChatStore.getState().turnBySession[sid]?.messageId : undefined)
          || undefined
        if (addedId && useChatStore.getState().messagesBySession[sid]?.some((m) => m.id === addedId)) {
          // Сообщение уже в ленте (живое) — дополнять нечем: пропускаем.
          return true
        }
        const msg: MessageData = {
          index: (src.index as number) ?? (src.message_index as number) ?? (payload.index as number),
          id: addedId,
          role: addedRole,
          content: (src.content as string) || '',
          // ADR-118: порядок и принадлежность ходу — из DTO.
          ord: (src.ord as number | null) ?? null,
          turn_id: (src.turn_id as string | null) ?? null,
          step_index: (src.step_index as number | null) ?? null,
          status: (src.status as MessageData['status']) ?? null,
          agent_role: (src.agent_role as string) || undefined,
          author: (src.author as string) || undefined,
          model: (src.model as string) || undefined,
          provider: (src.provider as string) || undefined,
          reasoning: (src.reasoning as string) || undefined,
          intermediate_text_blocks: src.intermediate_text_blocks as Array<{ text: string; iteration: number }> | undefined,
          tool_calls: (src.tool_calls as MessageData['tool_calls']) ?? null,
          // ADR-115: части сообщения — медиа-вложения в живой ленте (до
          // перезагрузки), иначе остаётся только текстовый плейсхолдер.
          parts: (src.parts as MessageData['parts']) ?? undefined,
          usage,
          metadata: src.metadata as Record<string, unknown> | undefined,
          disabled: false,
          pinned: false,
          hidden: false,
          created_at: typeof src.timestamp === 'string' && src.timestamp
            ? src.timestamp
            : new Date().toISOString(),
          // Время события с `timestamp` — серверное; без него (старое ядро)
          // остаётся клиентское — сравнивать его с серверным нельзя.
          time_origin: typeof src.timestamp === 'string' && src.timestamp ? 'server' : 'client',
        }
        upsertMessage(sid, msg)
        return true
      }

      // ADR-118 §4/§7: сообщение удалено в другом клиенте (`DELETE /messages/...`
      // или batch `action:'delete'`). Убираем его из ленты и вместе с live-частями.
      case 'message.deleted': {
        const messageId = (payload.message_id as string) || (payload.messageId as string) || ''
        if (!messageId) return true
        const chatState = useChatStore.getState()
        const known = chatState.messagesBySession[sid]?.some((m) => m.id === messageId) ?? false
        const hasParts = Boolean(chatState.partsBySession[sid]?.[messageId])
        // Неизвестный id — no-op (удаление могло прийти раньше загрузки истории).
        if (!known && !hasParts) return true
        if (known) chatState.removeMessageById(sid, messageId)
        if (hasParts) {
          useChatStore.setState((s) => {
            const sessionParts = s.partsBySession[sid]
            if (!sessionParts?.[messageId]) return s
            const nextSession = { ...sessionParts }
            delete nextSession[messageId]
            return { partsBySession: { ...s.partsBySession, [sid]: nextSession } }
          })
        }
        return true
      }

      // ADR-118 §4/§7: состояние сообщения изменилось в другом клиенте (pin /
      // toggle / batch / retry). Патчим только пришедшие поля — остальное
      // (в т.ч. live-части `streaming`-сообщения) не трогаем. Неизвестный id —
      // no-op: событие могло прийти раньше загрузки истории.
      case 'message.updated': {
        const messageId = (payload.message_id as string) || (payload.messageId as string) || ''
        if (!messageId) return true
        const patch: Partial<MessageData> = {}
        if (typeof payload.pinned === 'boolean') patch.pinned = payload.pinned
        if (typeof payload.disabled === 'boolean') patch.disabled = payload.disabled
        // ADR-155: обслуживание может менять роль (понижение до `info` при
        // ремонте tool-пар) — событие несёт полный DTO, лента обновляется без
        // перечитывания истории.
        const full = payload.message as MessageData | undefined
        if (full && typeof full === 'object' && full.id) {
          if (typeof full.role === 'string') patch.role = full.role
          if (typeof full.content === 'string') patch.content = full.content
          if (full.metadata && typeof full.metadata === 'object') patch.metadata = full.metadata
        }
        if (Object.keys(patch).length === 0) return true
        updateMessageById(sid, messageId, patch)
        return true
      }

      // ADR-126 §2: сообщение адресовано пользователю (`@user`) — тост и
      // непрочитанный бейдж сессии. Только получателю; self-mention сервер уже
      // исключил из `user_ids`. Событие хода не создаёт.
      case 'message.mentioned': {
        const userIds = Array.isArray(payload.user_ids) ? payload.user_ids : []
        const me = useAuthStore.getState().user?.id
        if (!me || !userIds.includes(me)) return true
        if (!isSessionActive(sid)) {
          notifyMessage({
            text: i18nText('notify.message.mentioned'),
            type: 'info',
            category: 'system',
            sessionId: sid,
            // Обращение к человеку (`@user`) — ждём его реакции.
            requiresAction: true,
          })
        }
        return true
      }

      // ADR-104 (решение 2026-10-28): сообщение не применено — лимит на ход,
      // остановка хода («Стоп») или ход уже закончился. Предупреждаем, иначе
      // отправленное «в ход» сообщение просто исчезало бы из виду.
      case 'steer.dropped': {
        notifySteerDropped(sid, payload)
        // Сообщение не применено — в ленте его больше нет: по id, если событие
        // их несёт, иначе — все неразрешённые вклинивания сессии
        // (`delivery: 'steer'`).
        const droppedIds = extractDroppedMessageIds(payload)
        removeSteerPendingMessages(sid, droppedIds.length > 0 ? droppedIds : undefined)
        return true
      }

      case 'message.quality_check': {
        const msgIndex = payload.message_index as number | undefined
        if (msgIndex != null) {
          // ADR-118 §7: правка — по `id` сообщения (индекс сервера — только
          // способ найти его в сторе).
          const id = messageIdByIndex(sid, msgIndex)
          if (id) {
            useChatStore.getState().updateMessageById(sid, id, {
              qa_pass: payload.qa_pass as boolean | undefined,
              qa_reason: payload.qa_reason as string | undefined,
            })
          }
        }
        return true
      }
  }

  return false
}
