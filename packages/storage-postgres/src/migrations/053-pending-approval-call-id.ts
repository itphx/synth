/**
 * Миграция 053_pending_approval_call_id — durable-связки ожидания
 * подтверждения: с `tool`-вызовом и с привязкой Authority-слоя
 * (ADR-155, аддендум B2, `PendingApprovalRecord.callId/action/target`).
 *
 * ## Зачем `call_id`
 *
 * Гейт прав стоит **до** исполнения инструмента, поэтому после рестарта
 * инстанса незакрытый `tool_call` можно безопасно доиграть — но только если
 * известно, к какому вызову относится durable-запись ожидания. До этой колонки
 * связка жила лишь в памяти процесса (`ApprovalRequest.callId`) и умирала вместе
 * с waiter'ом: открытый вызов закрывался tombstone'ом, а подтверждённый
 * человеком инструмент не исполнялся вовсе.
 *
 * ## Зачем `action`/`target`
 *
 * ADR-106 Ф3: в enforced-режиме ответ принимает только носитель покрывающего
 * гранта — `ApprovalRegistry.claim` ищет привязку «ход × действие × цель».
 * Привязка жила в памяти процесса; перевзведённое ожидание без этих полей
 * заводило бы новый реестр без привязки, и корректный ответ человека получал бы
 * 403 `unknown_approval`. Поля пишутся только у привязанных запросов.
 *
 * ## Свойства
 *
 * Все три колонки nullable: у записей до появления полей (legacy) связок нет —
 * такой открытый вызов закрывается по стратегии восстановления тула, а ответ
 * идёт прежним путём (грант в сессии). Индексы не нужны: выборка идёт по
 * `session_id` (индекс `pending_approvals_session_idx`), а `call_id`
 * сравнивается уже в памяти на нескольких записях сессии.
 *
 * Миграция идемпотентна (`IF NOT EXISTS`) — повторное применение безопасно.
 */

export const MIGRATION_053_PENDING_APPROVAL_CALL_ID = `
-- ADR-155 (аддендум B2): id tool-вызова, который ждёт этого подтверждения.
ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS call_id text;
COMMENT ON COLUMN pending_approvals.call_id IS 'ADR-155 (B2): tool_call_id вызова, ждущего подтверждения (доигрывание открытого вызова после рестарта)';
-- ADR-106 Ф3 × ADR-155 (B2): привязка Authority-слоя переживает рестарт —
-- иначе ответ носителя гранта после перевзвода отклонялся бы как unknown_approval.
ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS action text;
ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS target jsonb;
COMMENT ON COLUMN pending_approvals.action IS 'ADR-106 Ф3: действие Authority-слоя, к которому привязано подтверждение (перевзвод после рестарта)';
COMMENT ON COLUMN pending_approvals.target IS 'ADR-106 Ф3: цель Authority-слоя в привязке подтверждения';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_053_NAME = '053_pending_approval_call_id';
