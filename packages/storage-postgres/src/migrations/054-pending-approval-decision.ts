/**
 * Миграция 054_pending_approval_decision — **durable-решение человека** по
 * ожиданию подтверждения (ADR-155, аддендум B2,
 * `PendingApprovalRecord.decision/decidedAt/decidedBy`).
 *
 * ## Зачем
 *
 * Ответ на восстановленное после рестарта ожидание нельзя превращать в грант в
 * сессии: грант покрывает **любые** будущие вызовы этого инструмента, а человек
 * одобрил конкретный вызов. Раньше HTTP-роут `POST /:id/permissions/:approvalId`
 * именно так и поступал (грант + снятие записи), из-за чего открытый
 * `tool_call` закрывался tombstone'ом, а одобренный инструмент не исполнялся
 * вовсе — исход зависел от того, успел ли человек ответить до старта хода.
 *
 * Теперь ответ **фиксирует решение** в записи ожидания, и его исполняет резолвер
 * начала хода (исполнение ровно один раз). Решение должно пережить рестарт —
 * иначе ответ человека снова терялся бы вместе с памятью процесса.
 *
 * ## Почему отдельные колонки, а не jsonb-поле
 *
 * `decision`/`decided_by` — скаляры с фиксированным словарём значений, по ним
 * пишется журнал и читается диагностика; `decided_at` — момент времени (та же
 * природа, что у `asked_at`). Прятать их в `trigger` (причина ask'а) или
 * `arguments` (аргументы вызова) значило бы смешать разные сущности в одном
 * поле: `trigger` — «что спросили», решение — «что ответили».
 *
 * ## Свойства
 *
 * Все три колонки nullable: у записей до B2 и у ожиданий, которые ещё ждут
 * ответа, решения нет — строка остаётся валидной (без NOT NULL/DEFAULT).
 * Миграция идемпотентна (`IF NOT EXISTS`) и аддитивна.
 */

export const MIGRATION_054_PENDING_APPROVAL_DECISION = `
-- ADR-155 (аддендум B2): durable-решение человека по восстановленному ожиданию.
ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS decision text;
COMMENT ON COLUMN pending_approvals.decision IS 'ADR-155 (B2): durable-решение человека по восстановленному ожиданию (allow|deny) — исполняется резолвером начала хода';
ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS decided_at timestamptz;
COMMENT ON COLUMN pending_approvals.decided_at IS 'ADR-155 (B2): момент фиксации решения (первое решение в силе)';
ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS decided_by text;
COMMENT ON COLUMN pending_approvals.decided_by IS 'ADR-155 (B2): id принципала отвечающего — атрибуция решения, без секретов';
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_054_NAME = '054_pending_approval_decision';
