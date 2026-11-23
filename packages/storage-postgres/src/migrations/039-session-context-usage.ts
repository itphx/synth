/**
 * Миграция 039_session_context_usage — кэш занятости контекста в записи сессии
 * (ADR-148 этап 5, значение — ADR-119; ADR-097 — драйвер слоя хранения).
 *
 * Зачем: `context_usage` в DTO `GET /sessions/:id` считался на каждом чтении и
 * проходил по всей истории (O(длины истории) CPU на «лёгкий» роут). Теперь
 * оценка пишется в запись сессии двумя точками хода (финализация хода и
 * успешная компактизация), а сводка читает её из строки `sessions`.
 *
 * Колонки:
 * - `context_tokens` — оценка объёма контекста «сейчас»
 *   (`ContextOptimizer.estimatePromptTokens`), тот же счётчик, что триггерит
 *   авто-сжатие;
 * - `context_window` — окно модели на момент оценки
 *   (`ContextOptimizer.getContextWindow`), `0`/`NULL` — неизвестно (DTO отдаёт
 *   фолбэк-оценку и `estimated: true`).
 *
 * Миграция идемпотентна (`IF NOT EXISTS`) и совместима со старыми записями:
 * у них обе колонки `NULL` — это «кэша нет», и `context_usage` считается
 * прежним путём (по истории). Восстановления данных не требуется: кэш
 * заполнится сам на следующем ходе.
 */

export const MIGRATION_039_SESSION_CONTEXT_USAGE = `
-- ADR-148 (этап 5): кэш занятости контекста (ADR-119) в записи сессии.
-- NULL — кэша нет (legacy-запись или сессия без хода): значение считается по истории.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_tokens integer;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_window integer;

COMMENT ON COLUMN sessions.context_tokens IS 'ADR-148: кэш оценки занятости контекста (estimatePromptTokens); NULL — кэша нет';
COMMENT ON COLUMN sessions.context_window IS 'ADR-148: окно модели для кэша занятости контекста; NULL/0 — неизвестно';
`;
