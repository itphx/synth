/**
 * A2 «Живой обрыв связи с БД»: `app.onError` как шов детекта обрыва.
 *
 * ## Зачем
 *
 * До A2 у standalone-приложения и managed backend **не было** `app.onError`
 * вовсе: исключение из обработчика отдавало 500 без машинного кода, а потеря
 * связи с БД выглядела как «случайные 500» — клиент не мог отличить «сервер
 * сломался» от «БД пропала», тулы продолжали ретраить запись.
 *
 * ## Что делает
 *
 * - ошибка класса «связь» (`PostgresConnectionError`, errno `ECONNREFUSED/
 *   ECONNRESET/ETIMEDOUT/EPIPE/ENOTFOUND/…`, SQLSTATE `08*`, `57P01-03`) →
 *   `markDisconnected(reason)` + `503 STORAGE_UNAVAILABLE` с `{error:{code,
 *   message}}`: клиент (UI) видит машинный код и показывает плашку;
 * - прочие ошибки — прежнее поведение по существу (500), но с телом
 *   `{error:{code:'INTERNAL_ERROR', …}}` вместо голого текста Hono: код нужен
 *   UI, чтобы не выдавать внутренний сбой за сетевой;
 * - текст причины пишется в лог **один раз на аварию** (переход состояния
 *   логирует `storage/storage-runtime-state.ts`); здесь — только строка об
 *   ошибке запроса.
 *
 * Один и тот же обработчик подключают оба приложения (standalone — `server/
 * app.ts`, managed — `backend/src/app.ts`): расхождение правил между ними уже
 * приводило к разному поведению на одном и том же отказе БД.
 */
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  describeStorageError,
  isStorageConnectionError,
  markDisconnected,
} from '../storage/storage-runtime-state.js';

/** Машинный код «хранилище недоступно» (A2): связь с БД потеряна у живого инстанса. */
export const STORAGE_UNAVAILABLE_ERROR_CODE = 'STORAGE_UNAVAILABLE';

/** Машинный код прочих необработанных ошибок HTTP-слоя. */
export const INTERNAL_ERROR_CODE = 'INTERNAL_ERROR';

/**
 * Текст отказа для клиента. Хранилище — ресурс инстанса: подробности (DSN, креды,
 * стек) наружу не уходят (инвариант 13), только понятная причина и что делать.
 */
export const STORAGE_UNAVAILABLE_MESSAGE =
  'Хранилище недоступно: связь с БД потеряна. Инстанс ждёт восстановления связи ' +
  '(проверка каждые 15 с) и перезапустится, если она не вернётся; ' +
  'диагностика — synth doctor, журнал процесса.';

/** Текст отказа для прочих необработанных ошибок. */
export const INTERNAL_ERROR_MESSAGE = 'Внутренняя ошибка сервера';

export interface StorageErrorHandlerOptions {
  /**
   * Тексты ошибок (i18n): managed backend подставляет локализованные строки,
   * standalone — русские литералы по умолчанию.
   */
  messages?: {
    storageUnavailable?: (c: Context) => string;
    internal?: (c: Context) => string;
  };
  /** Куда писать диагностику (по умолчанию — `console`; тесты подменяют). */
  log?: (line: string) => void;
}

/** Ответ «связь с БД потеряна» + отметка состояния. */
function storageUnavailableResponse(
  err: unknown,
  c: Context,
  message: string,
): Response {
  const reason = describeStorageError(err);
  // Состояние — единый шов: логирует переход, публикует событие и запускает
  // фоновую пробу/таймер рестарта (подписчики создаются композицией).
  markDisconnected(reason);
  return c.json(
    { error: { code: STORAGE_UNAVAILABLE_ERROR_CODE, message } },
    503 as ContentfulStatusCode,
  );
}

/**
 * Создать обработчик `app.onError` для приложения (standalone и managed).
 *
 * Регистрируется один раз на приложение: `app.onError(createStorageErrorHandler())`.
 */
export function createStorageErrorHandler(
  options: StorageErrorHandlerOptions = {},
): (err: Error, c: Context) => Response {
  const log = options.log ?? ((line: string) => console.error(line));
  const storageMessage =
    options.messages?.storageUnavailable ?? (() => STORAGE_UNAVAILABLE_MESSAGE);
  const internalMessage = options.messages?.internal ?? (() => INTERNAL_ERROR_MESSAGE);

  return (err: Error, c: Context): Response => {
    if (isStorageConnectionError(err)) {
      // Одна строка на запрос: причина перехода уже залогирована состоянием.
      log(
        `[http] ${c.req.method} ${c.req.path} → 503 ${STORAGE_UNAVAILABLE_ERROR_CODE} ` +
          `(связь с БД потеряна)`,
      );
      return storageUnavailableResponse(err, c, storageMessage(c));
    }

    log(
      `[http] необработанная ошибка ${c.req.method} ${c.req.path} → 500 ${INTERNAL_ERROR_CODE}: ${
        err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      }`,
    );
    return c.json(
      { error: { code: INTERNAL_ERROR_CODE, message: internalMessage(c) } },
      500 as ContentfulStatusCode,
    );
  };
}
