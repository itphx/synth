/**
 * ADR-095 (шаг O9f): ожидания подтверждения — живой реестр, durable-копия и
 * ответ на восстановленное ожидание.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичные члены фасада (`listPendingApprovals`, `listPendingApprovalCounts`,
 * `resolvePendingApproval`, `isOpenToolCall`, `clearPendingApproval`,
 * `answerRestoredApproval`, `holdPendingApproval`, `restorePendingApprovals`,
 * `grantSessionToolAllow`) остались тонкими делегатами с теми же сигнатурами —
 * публичная поверхность класса не меняется.
 *
 * Здесь:
 *  - чтение ожиданий сессии и счётчиков (DTO `pending_approvals`, ADR-029);
 *  - вид ожидания (`live`/`settled`/`restored`) и проверка открытости вызова
 *    в истории владельца (`isOpenCallForApproval`, ADR-155 аддендум B2);
 *  - ответ на восстановленное ожидание (`answerRestoredApproval`): durable
 *    решение, исполняемое резолвером начала хода ровно один раз;
 *  - журнал решения по восстановленному ожиданию
 *    (`auditRestoredApprovalDecision`, инвариант 34 — актор-запросивший);
 *  - пауза/снятие/восстановление ожиданий и «Разрешить в сессии» для
 *    восстановленного ожидания (`grantSessionToolAllow` — эффективные правила
 *    по цепочке `parentId`, ADR-029 chain-no-copy).
 *
 * Инварианты: ADR-029 (правила и гранты), ADR-155 (durable-решение и
 * доигрывание вызова), ADR-096 (хранилище ожиданий — отдельный порт),
 * ADR-144 (точечные мутации метаданных).
 */
import type { PermissionConfig, Session } from '@itphx/synth-shared';
import { warning } from '../../logger.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import {
  toRestoredPendingApproval,
  type PendingApproval,
  type PendingApprovalResolution,
} from '../permission/approval.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import { grantSessionToolAllow as grantSessionToolAllowFn } from './grants.js';
import { effectivePermission } from './misc.js';
import { findOpenToolCallsInHistory } from './turn-repair.js';
import type { PermissionGrantTrigger, RestoredApprovalOutcome } from './types.js';

/**
 * ADR-029: ожидающие ответа подтверждения сессии.
 *
 * Источник истины для восстановления полосы подтверждения после
 * перезагрузки страницы: HTTP-роут `GET /api/v2/sessions/:id/permissions`
 * отдаёт список ожиданий сессии (`PendingApproval`).
 *
 * Состояние — **в памяти процесса**: после рестарта инстанса живой реестр
 * пуст. Персистентная копия — в **отдельном хранилище ожиданий**
 * (`PendingApprovalRepository`, ADR-096); её читает `GET /:id/permissions`
 * и счётчик DTO (восстановленные ожидания помечены `restored: true`).
 */
export function listPendingApprovals(
  source: OrchestratorDepsSource,
  sessionId: string,
): PendingApproval[] {
  return source.approvalManager.listPending(sessionId);
}

/**
 * ADR-029: число ожидающих ответа подтверждений **по сессиям** (счётчик).
 *
 * Источник для DTO сессии (`pending_approvals`): дерево сессий должно знать
 * о висящем запросе и **после перезагрузки страницы** — живой стор клиента
 * (`usePermissionStore`) в этот момент пуст.
 *
 * Один проход по реестру ожиданий (`Map<sessionId, count>`), а не перебор
 * списков по каждой сессии.
 */
export function listPendingApprovalCounts(
  source: OrchestratorDepsSource,
): Map<string, number> {
  return source.approvalManager.listPendingCounts();
}

/**
 * ADR-029: найти ожидание подтверждения сессии — с указанием его вида.
 *
 * Виды:
 * - `live` — живое ожидание (реестр в памяти процесса): отвечающий
 *   waiter есть, ответ будит прежний вызов;
 * - `settled` — запрос был опубликован **этим** процессом и уже закрыт
 *   (ответ/таймаут/отмена): повторный ответ обязан быть отказом
 *   (`already_consumed`), грантом он быть не может;
 * - `restored` — ожидание **восстановлено после рестарта инстанса**
 *   (снимок из хранилища ожиданий, живого waiter'а нет). Ответ **фиксируется
 *   durable** (`record.decision`) и исполняется на ближайшем ходе
 *   (ADR-155 аддендум B2); `decided` говорит, зафиксировано ли решение уже.
 *
 * `undefined` — такого ожидания у сессии нет.
 */
export function resolvePendingApproval(
  source: OrchestratorDepsSource,
  session: Session,
  approvalId: string,
): PendingApprovalResolution | undefined {
  // Живое ожидание — из реестра в памяти процесса (восстановленные
  // ожидания сюда не попадают: у них отвечающего waiter'а нет).
  const live = source.approvalManager.getLive(approvalId);
  if (live && live.sessionId === session.id) return { kind: 'live', pending: live };
  if (source.approvalManager.isPublished(approvalId)) return { kind: 'settled' };
  // Восстановленное ожидание — снимок из хранилища ожиданий (ADR-029).
  const restored = source.approvalManager.getRestored(approvalId);
  if (restored && restored.sessionId === session.id) {
    return { kind: 'restored', record: restored, decided: restored.decision !== undefined };
  }
  return undefined;
}

/**
 * Есть ли вызов в **открытом** хвосте истории сессии (ADR-155, аддендум B2).
 *
 * Нужно роуту ответа на восстановленное ожидание: если открытого вызова
 * нет (его закрыл другой терминальный путь), исполнить решение нечего —
 * и запись незачем оставлять «до следующего хода».
 */
export function isOpenToolCall(
  source: OrchestratorDepsSource,
  session: Session, callId: string,
): boolean {
  return findOpenToolCallsInHistory(session.messages).some((call) => call.id === callId);
}

/**
 * Открыт ли вызов durable-ожидания подтверждения (ADR-155, аддендум B2).
 *
 * Источник истины — **запись ожидания**: в ней есть `callId` (какой вызов
 * ждёт) и `callSessionId` (в чьей истории он записан, миграция 056). Поэтому
 * проверка точечная: одна сессия — та, что записана в ожидании, — и разбор её
 * незакрытых вызовов. `getSessionMeta` здесь не годится: открытость вызова
 * определяется историей, а не метаданными.
 *
 * Свою сессию повторно не читаем: вызывающий уже передал её загруженной.
 *
 * Запись без `callSessionId` (до миграции 056) считается **непроверяемой**:
 * обход дерева удалён (решение владельца 2026-12-05 — никаких legacy-fallback'ов).
 * Такое ожидание снимается резолвером как «исполнять нечем» — это честнее, чем
 * угадывать владельца истории по дереву (дорого, хрупко и могло закрыть не
 * свой вызов при совпадении `tool_call_id`).
 */
export async function isOpenCallForApproval(
  source: OrchestratorDepsSource,
  session: Session,
  record: PendingApprovalRecord,
): Promise<boolean> {
  // Вызывается только с заданным `callId` (иначе ожидание доигрывать нечем).
  const callId = record.callId;
  if (!callId) return false;
  const callSessionId = record.callSessionId?.trim() ?? '';
  // Владельца истории нет (запись до миграции 056) — проверить нечем.
  if (callSessionId === '') return false;
  if (callSessionId === session.id) return isOpenToolCall(source, session, callId);
  let owner: Session | null;
  try {
    owner = await source.sessionManager.getSession(callSessionId);
  } catch {
    // Недоступная сессия не может «подтвердить» открытость вызова (fail-closed:
    // запись снимается, история не остаётся с разрывом).
    return false;
  }
  return owner ? isOpenToolCall(source, owner, callId) : false;
}

/**
 * ADR-029: снять **восстановленное** ожидание подтверждения.
 *
 * Вызывается HTTP-роутом при ответе на восстановленное ожидание **без**
 * применимого решения (legacy-запись, вызов уже закрыт) и резолвером начала
 * хода после исполнения. Снимает запись и в реестре, и в **хранилище
 * ожиданий**. Идемпотентно.
 */
export async function clearPendingApproval(
  source: OrchestratorDepsSource,
  sessionId: string, approvalId: string,
): Promise<void> {
  await source.approvalManager.removeRestored(approvalId);
}

/**
 * ADR-155 (аддендум B2): ответ на **восстановленное** ожидание.
 *
 * Решение человека становится **durable** (`record.decision`) и исполняется
 * резолвером начала хода (`_repairOpenCalls`) — исполнение ровно один раз и
 * с исходным `tool_call_id`. Гранта в сессии здесь **нет**: грант покрывает
 * любые будущие вызовы инструмента, а человек одобрил конкретный вызов —
 * раньше из-за этого открытый вызов закрывался tombstone'ом, а одобренный
 * инструмент не исполнялся вовсе (исход зависел от того, успел ли человек
 * ответить до старта хода).
 *
 * Почему не запускаем ход сами: ход — это запрос модели, его инициирует
 * человек или очередь (ADR-155 п. 2 — единственный канал доставки), а
 * «автоход» на ответ в карточке был бы фантомным прогоном без запроса. Пока
 * хода нет, запись и открытый вызов ждут: ближайший ход (`process-setup`)
 * исполнит решение, а UI уже убрал карточку по `permission.replied`.
 *
 * Исходы:
 * - `deferred` — решение зафиксировано, исполнит ближайший ход;
 * - `already_decided` — решение уже было (двойной клик/два клиента): первое в силе;
 * - `legacy` — запись **без** `callId` (опубликована до B2): доигрывать нечего →
 *   прежнее поведение (грант в сессии + снятие) решает вызывающий;
 * - `not_replayable` — связка есть, но вызова в истории уже нет: исполнить
 *   нечего, ответить человеку надо честно.
 *
 * `opts.once === false` («Разрешить в сессии») пишется в запись: грант выдаст
 * резолвер начала хода **после** исполнения — тем же швом, что живой путь
 * (`grantSessionToolAllow`). Намерение durable, иначе перевзведённое ожидание
 * исполняло инструмент, но правило не писало, и следующий такой же вызов
 * спрашивал заново (ADR-155, аддендум B2).
 *
 * Решение journal-ится здесь же (`scope:'permission'`, инвариант 34):
 * восстановленное ожидание не проходит через `finish` живого waiter'а, поэтому
 * без этой записи ответ человека исчезал бы из журнала решений. Актор —
 * **запросивший** (`decidedBy`), а не владелец сессии: журнал атрибутирует
 * действие тому, кто ответил.
 */
export async function answerRestoredApproval(
  source: OrchestratorDepsSource,
  session: Session,
  approvalId: string,
  decision: 'allow' | 'deny',
  opts: { decidedBy?: string; once?: boolean } = {},
): Promise<RestoredApprovalOutcome> {
  const record = source.approvalManager.getRestored(approvalId);
  if (!record) return { kind: 'not_replayable' };

  // Legacy-запись (до B2): связки «ожидание ↔ вызов» нет — доигрывать
  // нечего, поэтому остаётся прежняя семантика (грант в сессии).
  if (!record.callId) return { kind: 'legacy', record };

  // Вызов уже закрыт (терминальный путь, другой процесс): решение исполнять
  // не на чем — запись снимаем, чтобы карточка и счётчик не висели вечно.
  //
  // Смотрим не только «свою» сессию: ask саб-агента публикуется в сессию
  // **родителя** (там его видит человек), значит карточка адресует ответ
  // родительской сессии, а сам открытый вызов лежит в истории ребёнка
  // (ADR-155, аддендум B2 × ADR-029). Где именно — сказано в самой записи
  // (`callSessionId`, миграция 056): проверка точечная, по одной сессии.
  // Обход дерева остался только legacy-путём для записей без этого поля.
  if (!(await isOpenCallForApproval(source, session, record))) {
    await source.approvalManager.removeRestored(approvalId);
    return { kind: 'not_replayable' };
  }

  const result = await source.approvalManager.recordPendingDecision(approvalId, decision, {
    sessionId: session.id,
    ...(opts.decidedBy ? { decidedBy: opts.decidedBy } : {}),
    ...(opts.once !== undefined ? { once: opts.once } : {}),
  });
  // Сохранить не удалось (хранилище отказало) — отвечать «принято» нельзя:
  // после рестарта решение бы исчезло, а вызов закрылся бы tombstone'ом.
  if (!result) return { kind: 'not_recorded' };

  // Журнал решений: запись делается по **зафиксированному** решению (`result.record`),
  // поэтому повторный ответ (`already_decided`) её не дублирует.
  if (result.applied) auditRestoredApprovalDecision(source, result.record);

  return result.applied
    ? { kind: 'deferred', record: result.record }
    : { kind: 'already_decided', record: result.record };
}

/**
 * Записать решение по восстановленному ожиданию в журнал решений
 * (`scope:'permission'`, инвариант 34).
 *
 * Данные записи — из durable-записи ожидания (`PendingApprovalRecord`):
 * тул, «виновник» (`trigger`), выбранный режим (`once`), замаскированная
 * команда (`audit-redact.ts` — маскирование внутри снимка). Аргументы вызова
 * в журнал не попадают.
 *
 * Актор — **запросивший** (`decidedBy`): ответ мог дать ADMIN/LEAD или
 * участник проекта, и журнал должен атрибутировать решение ему, а не
 * владельцу сессии (дефолт шва).
 *
 * Fire-and-forget: ошибка журнала не ломает ответ (как у остальных решений).
 */
export function auditRestoredApprovalDecision(
  source: OrchestratorDepsSource,
  record: PendingApprovalRecord,
): void {
  const auditor = source.permissionAudit;
  if (!auditor) return;
  try {
    const pending = toRestoredPendingApproval(record);
    auditor.decision({
      sessionId: record.sessionId,
      request: pending.request,
      decision: {
        approved: record.decision === 'allow',
        ...(record.decision ? { action: record.decision } : {}),
        ...(record.once !== undefined ? { once: record.once } : {}),
      },
      ...(record.decidedBy ? { actor: record.decidedBy } : {}),
    });
  } catch (err) {
    warning(
      'PERMISSION',
      `Аудит решения по восстановленному подтверждению ${record.approvalId} не записан: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * ADR-155 (аддендум B2): «остановить таймер» для восстановленного ожидания.
 *
 * У живого ожидания пауза снимает таймер в памяти, а у восстановленного
 * таймера нет — он вычисляется при перевзводе из `askedAt` + `timeoutMs`.
 * Поэтому пауза пишется durable (`timeoutMs: 0`), иначе `hold` был бы пустым
 * обещанием: ближайший ход снял бы ожидание отказом по истёкшему сроку.
 */
export async function holdPendingApproval(
  source: OrchestratorDepsSource,
  sessionId: string, approvalId: string,
): Promise<boolean> {
  return (await source.approvalManager.holdRestored(approvalId, { sessionId })) !== null;
}

/**
 * ADR-029: восстановить ожидания подтверждения из **хранилища ожиданий**.
 *
 * Вызывается один раз при старте инстанса (рядом с
 * `questionService.recoverOnStart()` — тот же паттерн «восстановление после
 * рестарта»): живой реестр ожиданий после рестарта пуст, а вопрос
 * пользователю ещё актуален.
 *
 * Ошибка чтения не роняет старт (ожидания просто не восстановятся).
 */
export async function restorePendingApprovals(
  source: OrchestratorDepsSource,
): Promise<number> {
  return source.approvalManager.restoreFromRepository();
}

/**
 * ADR-029: «Разрешить в сессии» для **восстановленного** ожидания.
 *
 * После рестарта инстанса живого ожидания нет (waiter мёртв) — разбудить
 * прежний вызов нечем. Поэтому ответ «Разрешить» на восстановленное
 * ожидание применяется как **allow-правило в правилах сессии** — ровно тем
 * же механизмом, что «Разрешить в сессии» у живого ожидания: продолженный
 * ход, который задаст тот же вопрос, будет одобрен без нового вопроса.
 *
 * Публичный метод — HTTP-роут `POST /:id/permissions/:approvalId` вызывает
 * его для ожидания, которого нет в живом реестре.
 *
 * `trigger` — структурная причина ask'а («виновник») из снимка ожидания:
 * без неё грант для `execute_shell` **не выдаётся** (fail-closed — паттерн
 * «на всю команду» шире одобренного, ADR-029); для остальных тулов грант по
 * путям прежний.
 */
export async function grantSessionToolAllow(
  source: OrchestratorDepsSource,
  session: Session,
  toolName: string,
  toolArgs: Record<string, unknown>,
  trigger?: PermissionGrantTrigger,
  actor?: string,
): Promise<PermissionConfig> {
  // Рабочий каталог нужен для вычисления абсолютных путей (file-тулы).
  // Каталог привязки недоступен — грант считаем от рабочего каталога по
  // умолчанию (для shell-тулов каталог не влияет на выдачу гранта).
  let workingDir = source.defaultWorkingDir;
  try {
    workingDir = await source.resolveWorkingDir(session);
  } catch (err) {
    warning(
      'PERMISSION',
      `Не удалось разрезолвить рабочий каталог сессии ${session.id} для гранта ${toolName}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const granted = await grantSessionToolAllowFn(source, session, toolName, toolArgs, workingDir, trigger, actor);
  // ADR-029 (chain-no-copy): наружу — **эффективные** правила (собственные,
  // с грантом, поверх унаследованных по цепочке `parentId`). Без резолва
  // вызывающий получил бы конфиг без правил родителя.
  return effectivePermission(source, {
    ...session,
    settings: { ...session.settings, permission: granted },
  });
}
