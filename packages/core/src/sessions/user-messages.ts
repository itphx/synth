/**
 * Классификация user-сообщений истории сессии.
 *
 * В историю попадают не только реплики пользователя: steer-инъекции (ADR-104),
 * уведомления фоновых прогонов (ADR-111/ADR-113), сообщения шедулера (ADR-051),
 * срабатывания таймеров (PROP-141), результат возобновления саб-агента
 * (ADR-149), инструкции продолжения после лимита вывода (ADR-041) и
 * синтетические/локальные (`ephemeral`) сообщения тоже имеют `role: 'user'`.
 * Для потребителей, которым нужен именно **диалог** (авто-тайтл, подсчёт
 * реплик в финализации хода), служебные сообщения не должны считаться второй
 * репликой пользователя — иначе, например, steer-инъекция, персистящаяся на
 * границе шага, блокировала авто-заголовок.
 *
 * **Список служебных типов живёт в `@itphx/synth-shared`**
 * (`types/service-messages.ts`: `SERVICE_USER_MESSAGE_TYPES` /
 * `isServiceUserMessage`), потому что он нужен и ядру, и UI: ядро считает по
 * нему диалог, UI — рисует служебную запись системным блоком, а не пузырём
 * человека. Копия списка в двух местах уже разъезжалась (тип, добавленный в
 * ядре, но не в UI, показывался пользователю как его собственная реплика с
 * машинным текстом движка). Новый тип служебной записи добавляется **только**
 * в shared.
 */
import { MessageRole } from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';
import { isServiceUserMessage as isServiceUserMessageShared } from '@itphx/synth-shared';

/** Поля сообщения, нужные для классификации (структурно совместимо с `Message`). */
export type ClassifiableUserMessage = Pick<Message, 'author' | 'ephemeral' | 'metadata'>;

/**
 * Служебное user-сообщение: не является репликой пользователя в диалоге.
 *
 * Признаки (любой): `ephemeral` (локальный ответ `/`-команды), `synthetic`
 * (системные state-сообщения), steer-инъекция (`metadata.steer`), тип из
 * `SERVICE_USER_MESSAGE_TYPES` (фоновый прогон, таймер, перенос сессии,
 * причина остановки хода, диагностика пустого ответа, инструкция продолжения
 * после лимита вывода, результат возобновления саб-агента, сообщение-
 * продолжение), сообщение шедулера (`metadata.scheduler` / `schedule_id` /
 * `author === 'Scheduler'`), вложение тула (`metadata.source ===
 * 'tool-attachment'`).
 *
 * Реализация — единый предикат shared (см. шапку файла).
 */
export function isServiceUserMessage(message: ClassifiableUserMessage): boolean {
  return isServiceUserMessageShared(message);
}

/**
 * Служебное user-сообщение, **не открывающее свой ход**: приходит в историю
 * внутри чужого хода (вложение тула, ADR-115) или вовсе без хода
 * (уведомление о переносе сессии, PROP-141 — ход не запускается; запись
 * причины остановки хода, ADR-150 — свой ход уже закрыт; результат
 * возобновления саб-агента, ADR-149 — запись итога, ход не открывает).
 *
 * Такое сообщение не сдвигает границу хода (`engine/context/disabled-turns.ts`)
 * и не становится границей автора в статистике (`sessions/stats.ts`).
 *
 * `resume_notice` (ADR-149) сюда **не** входит: это сообщение-продолжение,
 * которое ставится в очередь и открывает ход.
 */
export function isNonTurnServiceUserMessage(message: ClassifiableUserMessage): boolean {
  if (!isServiceUserMessage(message)) return false;
  const meta = message.metadata;
  return meta?.source === 'tool-attachment'
    || meta?.type === 'session_moved'
    || meta?.type === 'execution_stopped'
    // Диагностика повторного пустого ответа саб-агента приходит **внутри**
    // текущего хода ребёнка: свой ход она не открывает.
    || meta?.type === 'empty_response_notice'
    // Инструкция продолжения после обрезки лимитом вывода — внутри хода
    // (и основной сессии, и саб-агента): своего хода не открывает.
    || meta?.type === 'output_limit_notice'
    // ADR-149: итог возобновления саб-агента дописывался в родителя после
    // завершения прогона — это запись результата, а не реплика, открывающая ход.
    // legacy (ADR-155): ядро больше не пишет такие записи — resume возвращает
    // итог вызывающему (результатом тула/портом), а не в историю родителя.
    // Тип остаётся ради исторических данных.
    || meta?.type === 'subagent_resumed_result';
}

/** Реплика пользователя диалога: `role: 'user'` и не служебное сообщение. */
export function isUserDialogueMessage(
  message: ClassifiableUserMessage & Pick<Message, 'role'>,
): boolean {
  return message.role === MessageRole.USER && !isServiceUserMessage(message);
}
