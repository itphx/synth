import { sortMessagesByOrd, type MessageData } from '@/stores/chatStore'

/**
 * Группа сообщений ленты (ADR-118 §1): **сегменты одного визуального блока**
 * склеиваются в одну группу — заголовок (агент/модель) рисуется только у
 * первого сегмента, между сегментами нет вертикального зазора.
 *
 * Граница блока — **реплика человека**, а не `turn_id` (репорт владельца):
 * автоповтор и продолжение после сбоя открывают **новый** ход, и по прежнему
 * правилу («склеиваем только при равном `turn_id`») каждый ретрай разваливал
 * один ответ на отдельные блоки — своя шапка (агент·модель·время) и свой ряд
 * действий у каждого прогона.
 */
export interface MessageGroup {
  /** Стабильный ключ группы (для React/виртуализатора). */
  key: string
  /** **Первый** ход группы; `null` — сообщение вне хода (user/системное). */
  turnId: string | null
  /**
   * **Все** ходы группы, по порядку появления (без повторов).
   *
   * Цепь ответа пересекает границу хода: ретрай/продолжение после сбоя
   * начинают новый `turn_id`, оставаясь тем же ответом. Счётчики сводки
   * скрытых шагов агрегируются по этому списку (`serviceCountsByGroup`).
   */
  turnIds: string[]
  messages: MessageData[]
}

/** Счётчики «скрытых» шагов хода для сводки компактной плотности. */
export interface ServiceCounts {
  tools: number
  reasoning: number
}

/**
 * Служебная запись о продолжении хода после рестарта инстанса
 * (`metadata.type === 'restart_resumed'`, role `info`).
 *
 * Ядро пишет её в **хвост** истории (`appendMessage`), поэтому в одиночку она
 * вставала последней строкой ленты и висела там, пока ход не начинал писать.
 * Правильное место — строка внутри блока **своего** хода (часть E репорта).
 */
export function isRestartResumedNotice(msg: MessageData): boolean {
  return msg.role === 'info' && msg.metadata?.type === 'restart_resumed'
}

/**
 * Сообщение — **сегмент цепи ответа**?
 *
 * Цепь — соседние не-user сообщения одного визуального блока: сегменты ответа
 * агента и служебная строка хода (`restart_resumed`). Реплика с
 * `role: 'user'` любого вида (человек, уведомление фона, таймер, планировщик)
 * — граница цепи, через неё блоки не склеиваются (осознанный регресс-барьер).
 * Локальный ответ системной команды (`metadata.command === true`) — свой
 * компонент (`CommandMessage`), в цепь не входит.
 */
export function isChainSegment(msg: MessageData): boolean {
  if (isRestartResumedNotice(msg)) return true
  if (msg.metadata?.command === true) return false
  return msg.role === 'assistant'
}

/**
 * Сгруппировать сообщения в визуальные блоки ленты.
 *
 * - порядок — по `ord` (`sortMessagesByOrd`): при равном `ord` — тай-брейк по
 *   `id`; если `ord` есть только у одной стороны — незаписанная идёт после,
 *   когда её время клиентское (или его нет), иначе — по серверному
 *   `created_at` (позиционный `index` с `ord` не смешивается);
 * - граница блока — **реплика с `role: 'user'`** (человек, уведомление фона,
 *   таймер, планировщик) и локальный ответ системной команды; соседние
 *   сегменты цепи склеиваются **независимо от `turn_id`** — ретрай и
 *   продолжение после сбоя дают новый ход, но остаются тем же ответом
 *   (репорт владельца: каждый ретрай добавлял шапку и ряд действий);
 * - сообщения без `turn_id` (legacy-история, где ход ещё не писался) друг с
 *   другом не склеиваются — как и раньше.
 */
export function groupMessagesByTurn(messages: MessageData[]): MessageGroup[] {
  const groups: MessageGroup[] = []
  let current: MessageGroup | null = null

  for (const msg of sortMessagesByOrd(messages)) {
    const turnId = msg.turn_id ?? null
    const prev = current?.messages[current.messages.length - 1]
    // Цепь: оба соседа — сегменты ответа, и хотя бы у одного есть ход.
    const joinsChain =
      current !== null &&
      prev !== undefined &&
      isChainSegment(prev) &&
      isChainSegment(msg) &&
      (turnId !== null || (prev.turn_id ?? null) !== null)

    if (joinsChain && current) {
      current.messages.push(msg)
      if (turnId !== null && !current.turnIds.includes(turnId)) current.turnIds.push(turnId)
      continue
    }

    current = {
      key: `${turnId ? `turn:${turnId}` : 'msg'}:${msg.id ?? msg.index}`,
      turnId,
      turnIds: turnId ? [turnId] : [],
      messages: [msg],
    }
    groups.push(current)
  }

  return groups
}

/**
 * Реплика **человека** (не служебная).
 *
 * Плашка «обработка»/«повтор» должна быть у реплики пользователя. Но
 * служебные сообщения тоже приходят с `role: 'user'` и рисуются как
 * `Notice` (без плашки): уведомление о фоне
 * (`metadata.type === 'background_run_result'`), сообщения шедулера, вложение
 * тула (`metadata.source === 'tool-attachment'`) и системные команды. Если
 * такая реплика оказывалась последней, плашка уезжала на неё, а индикатор
 * работы хода пропадал.
 */
export function isHumanReply(msg: MessageData): boolean {
  const meta = msg.metadata
  if (!meta) return true
  if (meta.type === 'background_run_result') return false
  if (meta.state === true) return false
  if (meta.commandPrompt === true) return false
  if (meta.scheduler) return false
  // PROP-141 (Часть B): срабатывание таймера/будильника — системный блок,
  // а не реплика человека.
  if (meta.type === 'timer_fired') return false
  // PROP-141 (Часть D): уведомление о переносе сессии — системный блок,
  // а не реплика человека.
  if (meta.type === 'session_moved') return false
  if (msg.author === 'Scheduler') return false
  // ADR-115: вложение тула — не реплика человека (служебный блок).
  if (meta.source === 'tool-attachment') return false
  return true
}
