/**
 * A2 «Живой обрыв связи с БД»: `app.onError` как шов детекта обрыва.
 *
 * Проверяется:
 * - ошибка «связь» → `503 STORAGE_UNAVAILABLE` с `{error:{code,message}}` и
 *   состояние хранилища `disconnected` (детект + реакция в одном месте);
 * - прочие ошибки — прежнее поведение по существу: 500 (но с машинным кодом
 *   `INTERNAL_ERROR`, чтобы UI не выдавал внутренний сбой за сетевой);
 * - локализованные тексты (managed backend) подставляются из опции;
 * - до A2 `onError` не было вовсе — проверяем, что Hono-приложение с этим
 *   обработчиком отвечает ожидаемым кодом/телом.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  INTERNAL_ERROR_CODE,
  STORAGE_UNAVAILABLE_ERROR_CODE,
  STORAGE_UNAVAILABLE_MESSAGE,
  createStorageErrorHandler,
} from './storage-error-handler.js';
import {
  getStorageRuntimeState,
  resetStorageRuntimeStateForTests,
} from '../storage/storage-runtime-state.js';

/** Ошибка в форме драйвера/Node с кодом. */
function errorWithCode(code: string, message = 'boom'): Error {
  return Object.assign(new Error(message), { code });
}

/** Доменная ошибка драйвера PostgreSQL в его форме. */
class PostgresConnectionError extends Error {
  readonly code = 'STORAGE_POSTGRES_CONNECTION';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PostgresConnectionError';
  }
}

/** Приложение с единственным маршрутом, который бросает заданную ошибку. */
function appThatThrows(err: unknown, handler = createStorageErrorHandler({ log: () => {} })): Hono {
  const app = new Hono();
  app.onError(handler);
  app.get('/boom', () => {
    throw err;
  });
  return app;
}

beforeEach(() => {
  resetStorageRuntimeStateForTests();
  // Шум состояний (переход логирует одна строка) в этом файле не проверяется —
  // глушим, чтобы вывод тестов оставался читаемым.
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('createStorageErrorHandler: потеря связи', () => {
  it('PostgresConnectionError → 503 STORAGE_UNAVAILABLE и состояние disconnected', async () => {
    const app = appThatThrows(new PostgresConnectionError('Connection terminated unexpectedly'));
    const res = await app.request('/boom');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(STORAGE_UNAVAILABLE_ERROR_CODE);
    expect(body.error.message).toBe(STORAGE_UNAVAILABLE_MESSAGE);

    const state = getStorageRuntimeState();
    expect(state.state).toBe('disconnected');
    expect(state.since).toBeTruthy();
    expect(state.reason).toContain('Connection terminated unexpectedly');
  });

  it('сырая ошибка pg (SQLSTATE 57P01 в cause) → 503 и причина с кодом', async () => {
    const wrapped = new Error('query failed', {
      cause: errorWithCode('57P01', 'terminating connection due to administrator command'),
    });
    const res = await appThatThrows(wrapped).request('/boom');
    expect(res.status).toBe(503);
    expect(getStorageRuntimeState().state).toBe('disconnected');
    expect(getStorageRuntimeState().reason).toContain('57P01');
  });

  it('errno ECONNRESET → 503 (сеть), а не 500', async () => {
    const res = await appThatThrows(errorWithCode('ECONNRESET', 'read ECONNRESET')).request('/boom');
    expect(res.status).toBe(503);
    expect(getStorageRuntimeState().state).toBe('disconnected');
  });

  it('локализованные тексты (managed) подставляются из опции', async () => {
    const handler = createStorageErrorHandler({
      log: () => {},
      messages: {
        storageUnavailable: () => 'Хранилище недоступно (i18n)',
        internal: () => 'Ошибка сервера (i18n)',
      },
    });
    const res = await appThatThrows(new PostgresConnectionError('gone'), handler).request('/boom');
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('Хранилище недоступно (i18n)');
  });

  it('повторные отказы во время той же аварии не сдвигают since', async () => {
    const app = appThatThrows(new PostgresConnectionError('gone'));
    await app.request('/boom');
    const since = getStorageRuntimeState().since;
    await app.request('/boom');
    expect(getStorageRuntimeState().since).toBe(since);
  });
});

describe('createStorageErrorHandler: прочие ошибки', () => {
  it('логическая ошибка → 500 INTERNAL_ERROR, состояние остаётся ok', async () => {
    const app = appThatThrows(errorWithCode('23505', 'duplicate key value'));
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(INTERNAL_ERROR_CODE);
    expect(getStorageRuntimeState().state).toBe('ok');
  });

  it('ошибка с неизвестным кодом → 500, состояние ok', async () => {
    const res = await appThatThrows(errorWithCode('XX000', 'internal error')).request('/boom');
    expect(res.status).toBe(500);
    expect(getStorageRuntimeState().state).toBe('ok');
  });

  it('локализованный текст внутренней ошибки', async () => {
    const handler = createStorageErrorHandler({
      log: () => {},
      messages: { internal: () => 'Внутренняя ошибка (i18n)' },
    });
    const res = await appThatThrows(new Error('что-то'), handler).request('/boom');
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe('Внутренняя ошибка (i18n)');
  });

  it('диагностика пишется в переданный лог, а не в консоль', async () => {
    const lines: string[] = [];
    const handler = createStorageErrorHandler({ log: (line) => lines.push(line) });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await appThatThrows(new Error('бум'), handler).request('/boom');
    consoleError.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('INTERNAL_ERROR');
    expect(lines[0]).toContain('/boom');
  });
});
