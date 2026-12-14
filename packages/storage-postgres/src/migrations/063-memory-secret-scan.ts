/**
 * Миграция 063_memory_secret_scan — **отчёт**, не удаление (ADR-160, S13 п.5):
 * скан существующих фактов памяти на явные признаки секретов.
 *
 * Ничего не меняет: `DO`-блок только считает подходящие строки и выводит число
 * через `RAISE NOTICE` (ни текстов, ни значений секретов — инвариант 13).
 * Паттерны — самые явные из `detectSecrets`/`DEFAULT_PATTERNS`
 * (`engine/gateway/secret-detector.ts`): `sk-…`, `sk_live_…`, `Bearer …`,
 * DSN с паролем (`scheme://user:pass@host`). Полная чистка — через портал
 * памяти / `synth doctor` (`memory-secrets`).
 *
 * Идемпотентна: побочных эффектов нет, повторный прогон просто печатает тот же
 * отчёт.
 */

export const MIGRATION_063_MEMORY_SECRET_SCAN = `
DO $memory_secret_scan$
DECLARE
  suspicious integer;
BEGIN
  SELECT count(*) INTO suspicious
    FROM memory_facts
   WHERE text ~* '(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}'
      OR text ~* 'sk_live_[0-9A-Za-z]{24,}'
      OR text ~* 'Bearer[[:space:]]+[A-Za-z0-9._~+/=-]{20,}'
      OR text ~* '[a-z][a-z0-9+.-]*://[^[:space:]/:@]+:[^[:space:]@]+@';
  RAISE NOTICE 'memory-secrets: фактов с признаками секретов: % (только отчёт, данные не изменялись)', suspicious;
END
$memory_secret_scan$;
`;

/** Имя миграции в журнале схемы (`synth_schema_migrations`). */
export const MIGRATION_063_NAME = '063_memory_secret_scan';
