/**
 * Уведомление родителя о завершении фонового прогона (ADR-111/ADR-113).
 *
 * Точка сборки (composition root) вынесена из `server/app/deps.ts` и
 * `backend/app/deps.ts` — оба контура собирают **один и тот же** нотификатор
 * (паритет core↔backend).
 *
 * Инвариант (ADR-155 п. 2): внешняя запись попадает в историю **только** через
 * канал доставки — очередь инъекций (`steerInbox`) либо очередь сообщений
 * (`pendingMessages`). Прямая дозапись в историю запрещена. Раньше колбэк
 * писал сообщение в историю (`sessionManager.addMessage`) **и** ставил его в
 * очередь (`enqueueUserMessage`) — процессор очереди добавлял то же сообщение
 * второй раз и публиковал второе `message.added` (в чате две копии и два
 * автохода).
 *
 * Путь зависит от состояния хода (ADR-111/ADR-113): при активном ходе
 * уведомление идёт в очередь инъекций и персистится оркестратором на границе
 * шага; при завершённом — в **начало** `pendingMessages` (приоритетная
 * доставка: результат уже выполненной работы не ждёт очередь реплик человека),
 * и процессор добавляет его в историю и публикует `message.delivered`. В каждом
 * пути копия ровно одна.
 *
 * Fallback-запись в историю **удалена** (ADR-155 п. 2): ставшее причиной
 * инцидента `mx5wxqhp` сообщение `subagent_resumed_result` попало в историю
 * между `assistant(tool_calls)` и его `tool`-результатами, и провайдер отвечал
 * терминальным `400` на каждом следующем ходе. Если ни инъекция, ни очередь не
 * приняли запись (сессия исчезла / исчерпан лимит pending), потеря фиксируется
 * `warning`-логом с `session_id` и видом записи — без содержимого.
 */
import type { Message } from '@itphx/synth-shared';
import { MAX_STEER_INJECTIONS_PER_TURN, STEER_METADATA_KEY } from '@itphx/synth-shared';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';
import {
  enqueueSteerMessage,
  enqueueUserMessage,
  type ProcessMessageFn,
  type QueueProcessorManager,
} from '../../queue/processor.js';
import { warning } from '../../logger.js';

/** Лог-группа нотификатора (доставка внешних записей, ADR-155 п. 2). */
const LOG_GROUP = 'NOTIFY';

/** Вид записи для лога — `metadata.type` (содержимое не печатается). */
function recordType(message: Message): string {
  const type = message.metadata?.type;
  return typeof type === 'string' && type !== '' ? type : 'message';
}

/** Зависимости нотификатора уведомления родителя. */
export interface BackgroundParentNotifierDeps {
  /** Менеджер сессий: очередь сообщений и `steerInbox` (историю пишут они). */
  sessionManager: SessionManager;
  /** Шина событий сессии (ADR-009) — события канала доставки. */
  eventBus: EventBus;
  /** Менеджер процессоров очереди — автозапуск обработки поставленного сообщения. */
  processorManager: QueueProcessorManager;
  /** Обработка хода (оркестратор) — автоход после уведомления. */
  processMessage: ProcessMessageFn;
  /**
   * ADR-111/ADR-113: идёт ли сейчас ход сессии. Активный ход → уведомление
   * вклинивается в него на границе шага (`steerInbox`); иначе — обычная очередь.
   * Не задан — поведение прежнее (только очередь).
   */
  isTurnActive?: (sessionId: string) => Promise<boolean>;
  /**
   * Обфускация user-сообщения перед записью в историю (ADR-036).
   *
   * Не задана — сообщение пишется как есть (уведомление системное: автор
   * `Process`/`Subagent`, а не пользовательский ввод; секреты в исходящих
   * LLM-запросах обфусцирует сам Gateway).
   */
  obfuscate?: (sessionId: string, message: Message) => Promise<Message>;
}

/**
 * Создать колбэк `onNotifyParent` для `BackgroundRunService`.
 *
 * Доставка (ADR-111/ADR-113, как inbox с delivery `steer`|`queue` в opencode):
 *   • ход идёт — уведомление в очередь инъекций (`enqueueSteerMessage`) и
 *     вклинивается в текущий ход на ближайшей границе шага (оркестратор
 *     персистит его — ровно одна копия в истории);
 *   • хода нет (или исчерпан лимит инъекций) — обычная очередь + автоход
 *     (`enqueueUserMessage` с `atFront: true`: уведомление ставится в начало
 *     `pendingMessages`, процессор персистит его — тоже одна копия).
 * Оба пути — канал доставки (ADR-155 п. 2). Прямой записи в историю нет: если
 * не приняли ни инъекция, ни очередь (сессия исчезла / исчерпан лимит pending),
 * потеря логируется `warning`-ом, а не пишется в обход канала.
 *
 * Причина ровно одной копии в каждом пути: историю пишет **или** оркестратор
 * (steer), **или** процессор очереди (queue), но не оба.
 */
export function createBackgroundParentNotifier(
  deps: BackgroundParentNotifierDeps,
): (sessionId: string, message: Message) => Promise<void> {
  return async (sessionId: string, message: Message): Promise<void> => {
    // 1. Активный ход — вклиниваемся в него (ADR-104), а не ждём конца.
    const active = deps.isTurnActive ? await deps.isTurnActive(sessionId) : false;
    if (active) {
      const steered = await enqueueSteerMessage(
        deps.sessionManager,
        deps.eventBus,
        sessionId,
        message,
        MAX_STEER_INJECTIONS_PER_TURN,
        deps.obfuscate,
      );
      if (steered.accepted) return;
      // Лимит инъекций на ход — не теряем результат: уходим в обычную очередь.
      // Маркер `steer` (его успел поставить `enqueueSteerMessage`) снимаем:
      // сообщение пойдёт как обычное сообщение очереди.
      if (message.metadata) delete message.metadata[STEER_METADATA_KEY];
    }

    // 2. Хода нет (или лимит инъекций) — обычная очередь + автоход. Уведомление
    // ставится в **начало** очереди (`atFront`): это результат уже выполненной
    // работы — он не должен ждать, пока разберут очередь реплик человека.
    // (Инцидент: 4 завершившихся процесса висели «В очереди» за репликами.)
    const queued = await enqueueUserMessage(
      deps.sessionManager,
      deps.eventBus,
      sessionId,
      message,
      deps.processorManager,
      deps.processMessage,
      deps.obfuscate,
      { atFront: true },
    );
    if (queued) return;

    // 3. Ни инъекция, ни очередь не приняли запись (сессия исчезла / исчерпан
    // лимит pending). В историю напрямую **не пишем** (ADR-155 п. 2): такая
    // запись вклинивается в открытый батч `assistant(tool_calls)` и ломает
    // историю как протокол. Потеря фиксируется в логе — без содержимого.
    warning(
      LOG_GROUP,
      `уведомление не доставлено: session_id=${sessionId} type=${recordType(message)} — `
        + 'не приняли ни steerInbox, ни очередь сообщений (прямой записи в историю нет, ADR-155)',
    );
  };
}
