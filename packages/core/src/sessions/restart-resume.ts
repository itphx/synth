/**
 * ADR-149 × ADR-150 × ADR-155: **единый шов авто-возобновления** прерванного
 * хода после рестарта инстанса.
 *
 * Почему отдельный модуль: «ход продолжен после рестарта» — это не одно
 * сообщение, а **связка из трёх действий**, и она обязана быть одинаковой в
 * каждом контуре:
 *  1. попытка автовосстановления зафиксирована в durable-бюджете (ADR-149,
 *     `status.recovery` — иначе crash-loop не детектируется);
 *  2. в историю добавлен info-блок `restart_resumed` (роль INFO — в
 *     LLM-контекст не попадает; UI рисует компактной строкой внутри блока);
 *  3. последняя запись остановки помечена `superseded_by_resume` (ADR-150 ×
 *     ADR-149): ход действительно был прерван, но остановка **не финальная
 *     ошибка** — иначе рядом с «Работа восстановлена после рестарта» висела
 *     красная карточка «Остановлено: ошибка провайдера».
 *
 * Раньше шаги 2–3 были скопированы в двух boot-контурах (`server/app/deps.ts`
 * core и `app/deps.ts` backend), а внутри каждого — ещё и дважды (применение
 * плана boot-восстановления и автоскан очередей с in-flight репликой): три
 * копии на контур. Поведение расходилось молча — например, пометку
 * «остановка продолжена» добавили только в одну из копий. Теперь копий нет:
 * оба контура зовут {@link resumeInterruptedTurn}, а `deps.ts` передают только
 * зависимости своего окружения (менеджер сессий, шина, запуск процессора).
 *
 * Дисциплина записи (ADR-144): info-блок добавляется точечно
 * (`appendMessage`), метка ставится точечной мутацией сообщения
 * (`mutateMessage` внутри `markLastStopRecordSuperseded`) — полной перезаписи
 * документа сессии здесь нет и быть не должно.
 *
 * Идемпотентность (двойной boot, повторный resume):
 *  - info-блок дедуплицируется по `stream_id` прерванного хода: recovery и
 *    автоскан очередей могут указывать на одно и то же сообщение;
 *  - метка `superseded_by_resume` не переписывается, если уже стоит
 *    (`markLastStopRecordSuperseded` проверяет под локом сессии) — `resumed_at`
 *    не сдвигается, `resumed_message_id` не переезжает на вторую реплику.
 *
 * Публикация событий — существующая шина сессии (инвариант 27): `message.added`
 * по info-блоку, `message.updated` по помеченной записи. Новых каналов нет.
 */
import { MessageRole, generateId, makeTextPart, nowISO, type Message } from '@itphx/synth-shared';
import type { EventBus } from '../events/bus.js';
import { markLastStopRecordSuperseded } from '../engine/stop-record.js';
import { serializeMessage } from '../server/serialize.js';
import type { SessionManager } from './manager.js';
import { recordRecoveryAttempt } from './recovery.js';

/**
 * Fallback-текст info-блока: `content` — en-текст по контракту ADR-041
 * (в LLM-контекст запись не попадает, роль INFO исключена из промпта), UI
 * локализует по `metadata.i18n.key`.
 */
export const RESTART_RESUMED_TEXT = 'The turn was interrupted by an instance restart and continued automatically';

/**
 * Тип служебной записи «ход продолжен после рестарта» (`metadata.type`).
 *
 * Константа, а не литерал по месту: перепись (`restart-resume-census.test.ts`)
 * держит правило «маркер пишется только этим швом», а UI ищет тот же маркер в
 * истории (`role: 'info'` + `metadata.type`).
 */
export const RESTART_RESUMED_TYPE = 'restart_resumed';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Зависимости шва — то, что есть у любого boot-контура. */
export interface RestartResumeDeps {
  /** Менеджер сессий — точечные записи истории и метаданных (ADR-096/ADR-144). */
  sessionManager: SessionManager;
  /** Шина сессии — публикация `message.added`/`message.updated` (инвариант 27). */
  eventBus?: EventBus;
  /** Диагностика (у boot-контуров — `console.warn`). */
  warn?: (message: string) => void;
}

export interface RestartResumedNoticeParams extends RestartResumeDeps {
  /** Сессия, в историю которой пишется info-блок. */
  sessionId: string;
  /**
   * `stream_id` прерванного хода — ключ дедупликации info-блока. Не задан —
   * блок считается «записью без привязки к ходу» (повторный boot второй не
   * добавит: старый контракт, сохранён как есть).
   */
  streamId?: string;
}

/**
 * Добавить info-блок «ход продолжен после рестарта» (идемпотентно).
 *
 * Дубль для того же `stream_id` не пишется: `recoverInterruptedSessions` и
 * автоскан очередей могут указывать на одно и то же прерванное сообщение.
 * Сбой записи не роняет boot (info-блок — диагностика хода, а не его условие).
 */
export async function appendRestartResumedNotice(
  params: RestartResumedNoticeParams,
): Promise<void> {
  const { sessionManager, eventBus, sessionId, streamId } = params;
  const warn = params.warn ?? (() => {});

  const session = await sessionManager.getSession(sessionId);
  const alreadyNotified = session?.messages.some(
    (m) => m.metadata?.type === RESTART_RESUMED_TYPE
      && (m.metadata?.stream_id as string | undefined) === streamId,
  );
  if (alreadyNotified) return;

  const info: Message = {
    id: generateId(),
    role: MessageRole.INFO,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(RESTART_RESUMED_TEXT)],
    content: RESTART_RESUMED_TEXT,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    metadata: {
      type: RESTART_RESUMED_TYPE,
      ...(streamId ? { stream_id: streamId } : {}),
      i18n: { key: 'chat.notice.restartResumedText' },
    },
  };
  let index = 0;
  try {
    // Точечная запись (`appendMessage`, ADR-148): без полной перезагрузки
    // сессии после записи — `seq` нужен только для индекса события.
    const saved = await sessionManager.appendMessage(sessionId, info);
    index = Math.max(0, saved.seq - 1);
  } catch (err) {
    warn(`[sessions] info-блок восстановления не записан: ${errorText(err)}`);
    // Записи нет — публиковать нечего: `message.added` дал бы в ленте
    // фантомное сообщение, которого в истории нет.
    return;
  }
  if (eventBus) {
    try {
      eventBus.publish(sessionId, 'message.added', serializeMessage(info, index));
    } catch (err) {
      // Запись состоялась — сбой публикации её не отменяет и boot не ломает.
      warn(`[sessions] info-блок восстановления не опубликован: ${errorText(err)}`);
    }
  }
}

export interface ResumeInterruptedTurnParams extends RestartResumeDeps {
  /** Сессия, ход которой продолжается. */
  sessionId: string;
  /** Реплика, которой ход продолжается (in-flight сообщение прерванного хода). */
  resumeMessage: Message;
  /** `turn_id` прерванного хода — точный выбор записи остановки (ADR-150). */
  turnId?: string;
  /** `stream_id` прерванного хода — дедуп info-блока и выбор записи остановки. */
  streamId?: string;
  /**
   * Запуск продолжения хода — единственное, что зависит от контура
   * (процессор очереди core-сервера / backend-а). Вызывается **последним**:
   * к моменту старта прогона история уже содержит info-блок, а остановка —
   * метку «продолжена».
   */
  resumeMain: (sessionId: string, resumeMessage: Message) => void;
}

/**
 * Продолжить прерванный ход: бюджет → info-блок → метка остановки → прогон.
 *
 * Вызывать только при **принятом** решении о продолжении (boot-план
 * `resume-main` либо найденная in-flight реплика): шов не решает, продолжать
 * ли, — он делает продолжение одинаковым и идемпотентным.
 *
 * Сбой записи метки не отменяет продолжение: решение уже принято, а
 * `superseded_by_resume` — про показ в ленте, а не про ход.
 */
export async function resumeInterruptedTurn(
  params: ResumeInterruptedTurnParams,
): Promise<void> {
  const { sessionManager, eventBus, sessionId, resumeMessage } = params;
  const warn = params.warn ?? (() => {});
  const streamId = params.streamId ?? (resumeMessage.metadata?.stream_id as string | undefined);

  // 1. Попытка автовосстановления — до любых записей истории: отказ по бюджету
  //    (crash-loop, лимит попыток) решается **до** вызова шва, а счётчик
  //    обязан отражать фактически сделанное продолжение.
  await recordRecoveryAttempt(sessionManager, sessionId);

  // 2. Info-блок в истории (в LLM-контекст не попадает — роль INFO).
  await appendRestartResumedNotice({
    sessionManager,
    ...(eventBus ? { eventBus } : {}),
    sessionId,
    ...(streamId ? { streamId } : {}),
    warn,
  });

  // 3. Прежняя запись остановки перестаёт быть финальной ошибкой. Best-effort:
  //    пометка не должна отменять уже принятое решение о продолжении хода.
  try {
    await markLastStopRecordSuperseded({
      sessionManager,
      ...(eventBus ? { eventBus } : {}),
      sessionId,
      ...(params.turnId ? { turnId: params.turnId } : {}),
      ...(streamId ? { streamId } : {}),
      resumedMessageId: resumeMessage.id,
    });
  } catch (err) {
    warn(`[sessions] пометка продолженной остановки не поставлена: ${errorText(err)}`);
  }

  // 4. Сам прогон — последним шагом: к его старту лента и метка уже готовы.
  params.resumeMain(sessionId, resumeMessage);
}
