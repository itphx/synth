/**
 * ADR-153 §4: **fail-closed** для ссылок на секреты — исключение точки
 * потребления и его машинный код.
 *
 * Правило: если в аргументах/команде инструмента встретился v2-токен
 * (`⟦SYNTH_SECRET:<проект>/<имя>[:<ключ>]⟧`), а значение не разрешилось (записи
 * нет, `pending`, `revoked`, `expired`, `hash`, нет права, проектный секрет не
 * из сессии этого проекта), инструмент **не исполняется**: ни команда, ни
 * запись файла. Вместо этого возвращается ошибка с кодом `SECRET_UNRESOLVED`.
 *
 * Почему исключение, а не «оставить токен как есть»: литерал в команде
 * (`curl -H "Authorization: Bearer ⟦SYNTH_SECRET:…⟧"`) выглядит для модели как
 * успешная подстановка, и она считает, что секрет применён. Явный отказ — это
 * единственный сигнал, который модель не может проигнорировать.
 *
 * Anti-leak (ADR-151/ADR-153): текст исключения несёт **только имя/id записи и
 * код причины** — никогда значение секрета и никогда его фрагмент. Тот же
 * принцип у `metadata` результата: `code`/`secret`/`reason`.
 */

/** Машинный код отказа «ссылка на секрет не разрешилась». */
export const SECRET_UNRESOLVED_CODE = 'SECRET_UNRESOLVED';

/**
 * Токен ссылки не разрешился в значение (ADR-153 §4).
 *
 * `secret` — имя записи (или id, если имя неизвестно), `reason` — машинный код
 * причины (`not_found`, `revoked`, `not_initialized`, `no_grant`,
 * `scope_mismatch`, `expired`, `hash_not_usable`, `key_not_found`, …). Значения
 * в исключении нет по конструкции: конструктор принимает только адрес и код.
 */
export class SecretUnresolvedError extends Error {
  /** Машинный код для `ToolResult.metadata.code` (совпадает с `code` ошибки). */
  readonly code = SECRET_UNRESOLVED_CODE;

  constructor(
    /** Имя (или id) записи — метаданные, не значение. */
    readonly secret: string,
    /** Код причины отказа (машинный, без значения). */
    readonly reason: string,
  ) {
    super(`секрет ${secret} недоступен: ${reason}`);
    this.name = 'SecretUnresolvedError';
  }
}

/** Брошенное значение — отказ «ссылка на секрет не разрешилась». */
export function isSecretUnresolvedError(err: unknown): err is SecretUnresolvedError {
  if (err instanceof SecretUnresolvedError) return true;
  // Структурная проверка: исключение могло пройти через сериализацию/обёртку
  // (например, порт исполнителя), но код сохраняется.
  return !!err
    && typeof err === 'object'
    && (err as { code?: unknown }).code === SECRET_UNRESOLVED_CODE;
}
