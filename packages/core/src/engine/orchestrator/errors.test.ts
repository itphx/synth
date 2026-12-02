/**
 * ADR-095 (шаг 6a): собственные тесты обработки ошибок LLM-стрима.
 *
 * Контракты:
 *  - `formatLlmError`/`errorTypeI18n` — таксономия ADR-041 (i18n-ключ больше не
 *    пишется в metadata: сообщения нет);
 *  - `handleLlmFailure` **не создаёт assistant-сообщение** об ошибке (решение
 *    владельца 2026-11-06): в истории/ленте после reload ничего не остаётся;
 *  - расход неудавшегося вызова учитывается как aux `llm-error` **только**
 *    когда повтора не будет (`!canRetry || attempt === undefined || attempt > MAX`),
 *    иначе на каждый ретрай счётчики получали бы дубль (ADR-102);
 *  - `last_error` пишется в user-сообщение по `metadata.stream_id`;
 *  - ошибки учёта/персистентности не выносят ход.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, TokenUsage } from '@itphx/synth-shared';
import type { AuxUsageRecorder } from '../usage-accounting.js';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import {
  ContextLengthExceededError,
  ProviderError,
  RateLimitError,
  RemoteAuthExpiredError,
} from '../../providers/exceptions.js';
import { LLM_MAX_ATTEMPTS } from '../llm-error.js';
import { STOP_MESSAGE_TYPE } from '../stop-reason.js';
import { RemoteError } from '../../remote/types.js';
import { t as sm } from '../system-messages.js';
import { formatLlmError, errorTypeI18n, handleLlmFailure, type LlmFailureContext } from './errors.js';

const USAGE: TokenUsage = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };

describe('formatLlmError / errorTypeI18n (ADR-041)', () => {
  it('abort/timeout → router.timeout, network → router.network_error, прочее — исходный текст', () => {
    for (const raw of ['AbortError: operation was aborted', 'request timed out', 'TIMEOUT']) {
      expect(formatLlmError(new Error(raw))).toEqual({
        text: sm('router.timeout'),
        i18n: { key: 'router.timeout' },
      });
    }
    for (const raw of ['fetch failed', 'network error', 'connect ECONNREFUSED', 'getaddrinfo ENOTFOUND', 'EAI_AGAIN']) {
      expect(formatLlmError(new Error(raw))).toEqual({
        text: sm('router.network_error'),
        i18n: { key: 'router.network_error' },
      });
    }
    expect(formatLlmError(new Error('401 Unauthorized'))).toEqual({ text: '401 Unauthorized' });
    expect(formatLlmError('строка-ошибка')).toEqual({ text: 'строка-ошибка' });
  });

  it('RemoteAuthExpiredError → ключ router.remote_auth_expired; прочие auth-ошибки — без i18n', () => {
    expect(formatLlmError(new RemoteAuthExpiredError('p'))).toEqual({
      text: sm('router.remote_auth_expired'),
      i18n: { key: 'router.remote_auth_expired' },
    });
    // Истёкший API-ключ провайдера (не гибрид) не должен выдавать «сессия истекла».
    expect(formatLlmError(new ProviderError('invalid api key'))).toEqual({
      text: 'invalid api key',
    });
  });

  it('гибрид: RemoteError(OFFLINE) → router.network_error (не русский текст авторизации)', () => {
    expect(formatLlmError(new RemoteError('Сервер авторизации недоступен: fetch failed', 'OFFLINE'))).toEqual({
      text: sm('router.network_error'),
      i18n: { key: 'router.network_error' },
    });
  });

  it('errorTypeI18n: ключ только для известных типов', () => {
    expect(errorTypeI18n('timeout')).toEqual({ key: 'router.timeout' });
    expect(errorTypeI18n('network_error')).toEqual({ key: 'router.network_error' });
    expect(errorTypeI18n('rate_limit')).toEqual({ key: 'router.rate_limit_exceeded' });
    // Аддендум ADR-041 (2026-12-02): 403 — не ошибка ключа, а отказ в доступе
    // к модели; у ключа свой текст («проверьте доступ или смените модель»).
    expect(errorTypeI18n('access_denied')).toEqual({ key: 'router.access_denied' });
    // R10: обрезка лимитом вывода (в т.ч. ответа сжатия) — своя i18n-мета,
    // а не общий текст провайдера.
    expect(errorTypeI18n('output_limit')).toEqual({ key: 'router.output_limit' });
    expect(errorTypeI18n('context_length')).toEqual({ key: 'router.context_length_exceeded' });
    expect(errorTypeI18n('no_user_query')).toEqual({ key: 'router.no_user_query' });
    expect(errorTypeI18n('provider_not_found')).toEqual({ key: 'router.provider_not_found' });
    expect(errorTypeI18n('remote_auth_expired')).toEqual({ key: 'router.remote_auth_expired' });
    expect(errorTypeI18n('unknown')).toBeUndefined();
    expect(errorTypeI18n('auth_error')).toBeUndefined();
  });
});

describe('handleLlmFailure', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let recordUsage: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-errors-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    recordUsage = vi.fn(async () => undefined);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function deps() {
    return {
      sessionManager,
      recordUsage: recordUsage as unknown as AuxUsageRecorder,
    };
  }

  function context(overrides: Partial<LlmFailureContext> = {}): LlmFailureContext {
    return { durationMs: 123, ...overrides };
  }

  async function sessionWithUserMessage(streamId: string): Promise<string> {
    const session = await sessionManager.createSession({ title: 'E' });
    const userMessage: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('вопрос')],
      content: 'вопрос',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
      metadata: { stream_id: streamId },
    };
    await sessionManager.addMessage(session.id, userMessage);
    return session.id;
  }

  it('recoverable + не последняя попытка: расход не пишется, сообщения нет', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new Error('fetch failed'), 1, context(), deps(),
    );

    expect(result).toEqual({
      error: sm('router.network_error'),
      errorType: 'network_error',
      canRetry: true,
    });
    expect(recordUsage).not.toHaveBeenCalled();
    expect((await sessionManager.getSession(sessionId))!.messages).toHaveLength(1);
  });

  it('429 с Retry-After: результат несёт retryAfterMs (мс) для паузы повтора', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    // Провайдер положил в `RateLimitError.retryAfter` секунды (`providers/retry-after.ts`);
    // `QueueProcessor` считает паузу по этому значению (`retryDelayMs`).
    const result = await handleLlmFailure(
      sessionId, 'stream1', new RateLimitError(undefined, 30), 1, context(), deps(),
    );

    expect(result.errorType).toBe('rate_limit');
    expect(result.canRetry).toBe(true);
    expect(result.retryAfterMs).toBe(30_000);
  });

  it('429 без заголовка: поля retryAfterMs в результате нет (пауза — по эскалации)', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new RateLimitError(), 1, context(), deps(),
    );

    expect(result.errorType).toBe('rate_limit');
    expect(result).not.toHaveProperty('retryAfterMs');
  });

  it('попытки исчерпаны (attempt > LLM_MAX_ATTEMPTS): расход — aux llm-error, сообщения нет', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new Error('fetch failed'), LLM_MAX_ATTEMPTS + 1,
      context({ model: 'm', providerName: 'p', agentRole: 'fixer', promptChars: 40, content: 'частично' }),
      deps(),
    );

    expect(result.canRetry).toBe(true);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    const input = recordUsage.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({
      sessionId,
      model: 'm',
      provider: 'p',
      agent: 'fixer',
      durationMs: 123,
      source: 'llm-error',
    });
    // best-effort оценка usage: promptChars/4 и content.length/4
    expect(input.usage).toMatchObject({ inputTokens: 10, outputTokens: 2, totalTokens: 12 });
    // Assistant-сообщения об ошибке нет — только user-реплика и служебная
    // запись причины остановки (ADR-150: причина стала durable).
    const messages = (await sessionManager.getSession(sessionId))!.messages;
    expect(messages.filter((m) => m.role === MessageRole.ASSISTANT)).toHaveLength(0);
    expect(messages).toHaveLength(2);
    const stopRecord = messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE)!;
    expect(stopRecord.metadata?.reason).toBe('provider_error');
    expect(stopRecord.metadata?.error_type).toBe('network_error');
    expect(stopRecord.metadata?.attempts).toBe(LLM_MAX_ATTEMPTS + 1);
  });

  it('attempt === undefined (прямой вызов без QueueProcessor) — терминальный путь', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    await handleLlmFailure(sessionId, 'stream1', new Error('fetch failed'), undefined, context(), deps());

    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  /**
   * ADR-150 × ADR-155: **последняя** попытка (`attempt === LLM_MAX_ATTEMPTS`) —
   * уже терминальна. Регресс `mx6acwg8-5p4-y0qbntx7`: при сравнении `>` третья
   * попытка считалась не-терминальной → `execution_stopped` не писался, а
   * процессор ход всё равно закрывал — «тихая остановка» без следа в истории.
   */
  it('recoverable-ошибка на последней попытке (attempt === LLM_MAX_ATTEMPTS) терминальна и пишет запись', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new RateLimitError('Request rate limit exceeded'), LLM_MAX_ATTEMPTS,
      context({ model: 'm', providerName: 'p' }),
      deps(),
    );

    expect(result.canRetry).toBe(true);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    const messages = (await sessionManager.getSession(sessionId))!.messages;
    expect(messages.filter((m) => m.role === MessageRole.ASSISTANT)).toHaveLength(0);
    const stopRecord = messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE)!;
    expect(stopRecord.metadata?.reason).toBe('provider_error');
    expect(stopRecord.metadata?.error_type).toBe('rate_limit');
    expect(stopRecord.metadata?.attempts).toBe(LLM_MAX_ATTEMPTS);
    // Причина восстановимая — человеку «Продолжить» доступно.
    expect(stopRecord.metadata?.retryable).toBe(true);
  });

  /**
   * Ход, принятый вопреки превышению контекстного окна (`allowOverContext`):
   * авторетраи для него отключены (`QueueProcessor`), и durable-запись причины
   * несёт `retry_suppressed` — по нему UI не предлагает «Повторить».
   */
  it('ход с context_override: запись причины несёт retry_suppressed', async () => {
    const session = await sessionManager.createSession({ title: 'E-override' });
    const overrideMessage: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('вопрос')],
      content: 'вопрос',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
      metadata: { stream_id: 'stream-override', context_override: true },
    };
    await sessionManager.addMessage(session.id, overrideMessage);

    await handleLlmFailure(
      session.id, 'stream-override', new Error('401 Unauthorized'), 1, context({ model: 'm' }), deps(),
    );

    const messages = (await sessionManager.getSession(session.id))!.messages;
    const stopRecord = messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE)!;
    expect(stopRecord).toBeDefined();
    expect(stopRecord.metadata?.retry_suppressed).toBe(true);
    expect(stopRecord.metadata?.reason).toBe('provider_error');
  });

  it('обычный ход (без context_override): retry_suppressed не пишется', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    await handleLlmFailure(
      sessionId, 'stream1', new Error('401 Unauthorized'), 1, context({ model: 'm' }), deps(),
    );

    const messages = (await sessionManager.getSession(sessionId))!.messages;
    const stopRecord = messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE)!;
    expect(stopRecord).toBeDefined();
    // Поле аддитивное: у прежних записей его нет — формат не меняется.
    expect('retry_suppressed' in (stopRecord.metadata ?? {})).toBe(false);
  });

  it('невосполнимая ошибка (401) терминальна даже на первой попытке', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new Error('401 Unauthorized'), 1, context(), deps(),
    );

    expect(result).toMatchObject({ errorType: 'auth_error', canRetry: false });
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it('usage = turnUsage (предыдущие шаги) + оценка текущего вызова', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    await handleLlmFailure(
      sessionId, 'stream1', new Error('401 Unauthorized'), 1,
      context({
        usage: USAGE,
        turnUsage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      }),
      deps(),
    );

    const input = recordUsage.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.usage).toEqual({ inputTokens: 6, outputTokens: 7, totalTokens: 13 });
  });

  it('гибрид: RemoteError(OFFLINE) → network_error, recoverable; расхода нет', async () => {
    const sessionId = await sessionWithUserMessage('stream1');
    const err = new RemoteError('Сервер авторизации недоступен: fetch failed', 'OFFLINE');

    const result = await handleLlmFailure(sessionId, 'stream1', err, 1, context(), deps());

    expect(result).toEqual({
      error: sm('router.network_error'),
      errorType: 'network_error',
      canRetry: true,
    });
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it('гибрид: RemoteError(AUTH) → remote_auth_expired, терминально (просьба войти заново)', async () => {
    const sessionId = await sessionWithUserMessage('stream1');
    const err = new RemoteError('Не удалось обновить токен: refresh token недействителен или истёк', 'AUTH');

    const result = await handleLlmFailure(sessionId, 'stream1', err, 1, context(), deps());

    expect(result).toMatchObject({ errorType: 'remote_auth_expired', canRetry: false });
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage.mock.calls[0]![0]).toMatchObject({ source: 'llm-error' });
  });

  it('ContextLengthExceededError определяется по классу (русский текст не классифицируется)', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new ContextLengthExceededError(), 1, context(), deps(),
    );

    expect(result).toMatchObject({ errorType: 'context_length', canRetry: false });
    expect(recordUsage).toHaveBeenCalledTimes(1);
  });

  it('ctx.errorType приоритетнее классификации по тексту', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new Error('Provider my-provider not found or not configured'), 1,
      context({ errorType: 'provider_not_found' }),
      deps(),
    );

    expect(result).toMatchObject({ errorType: 'provider_not_found', canRetry: false });
  });

  it('last_error пишется в user-сообщение по stream_id, чужие сообщения не трогаются', async () => {
    const sessionId = await sessionWithUserMessage('stream1');
    // user-сообщение другого стрима
    await sessionManager.addMessage(sessionId, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('другой ход')],
      content: 'другой ход',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      metadata: { stream_id: 'other-stream', last_error: 'старое' },
    });

    await handleLlmFailure(sessionId, 'stream1', new Error('fetch failed'), 1, context(), deps());

    const messages = (await sessionManager.getSession(sessionId))!.messages;
    expect(messages[0]!.metadata!.last_error).toBe(sm('router.network_error'));
    expect(messages[1]!.metadata!.last_error).toBe('старое');
  });

  it('нет user-сообщения со stream_id — без ошибок и без записи', async () => {
    const session = await sessionManager.createSession({ title: 'Empty' });

    await expect(
      handleLlmFailure(session.id, 'nope', new Error('fetch failed'), 1, context(), deps()),
    ).resolves.toMatchObject({ errorType: 'network_error' });
    expect((await sessionManager.getSession(session.id))!.messages).toHaveLength(0);
  });

  it('ошибка учёта расхода не выносит обработку', async () => {
    const sessionId = await sessionWithUserMessage('stream1');
    recordUsage.mockRejectedValueOnce(new Error('analytics down'));

    const result = await handleLlmFailure(
      sessionId, 'stream1', new Error('401 Unauthorized'), 1, context({ usage: USAGE }), deps(),
    );

    expect(result).toMatchObject({ errorType: 'auth_error', canRetry: false });
    // last_error всё равно записан
    expect((await sessionManager.getSession(sessionId))!.messages[0]!.metadata!.last_error).toBe('401 Unauthorized');
  });

  it('без ctx расхода нет, но исход ошибки возвращается', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(sessionId, 'stream1', new Error('401 Unauthorized'), 1, undefined, deps());

    expect(result).toMatchObject({ errorType: 'auth_error', canRetry: false });
    expect(recordUsage).not.toHaveBeenCalled();
  });

  it('без recordUsage (необязательный dep) терминальный путь не падает', async () => {
    const sessionId = await sessionWithUserMessage('stream1');

    const result = await handleLlmFailure(
      sessionId, 'stream1', new Error('401 Unauthorized'), 1, context(),
      { sessionManager },
    );

    expect(result).toMatchObject({ errorType: 'auth_error', canRetry: false });
    // Assistant-сообщения нет; служебная запись причины остановки — есть
    // (ADR-150) и не зависит от необязательных deps.
    const messages = (await sessionManager.getSession(sessionId))!.messages;
    expect(messages.filter((m) => m.role === MessageRole.ASSISTANT)).toHaveLength(0);
    expect(messages.find((m) => m.metadata?.type === STOP_MESSAGE_TYPE)?.metadata?.reason)
      .toBe('provider_error');
  });

  /**
   * Durable-исход последнего хода (`status.lastTurn`) — для левого дерева UI
   * (списки без истории). Пишется **только** при терминальном исходе: на
   * recoverable-попытке ход ещё идёт, отметка «ошибка» была бы ложной.
   */
  describe('исход хода (status.lastTurn)', () => {
    it('терминальная ошибка → error + provider_error', async () => {
      const sessionId = await sessionWithUserMessage('stream1');

      await handleLlmFailure(
        sessionId, 'stream1', new Error('401 Unauthorized'), 1, context(),
        { sessionManager },
      );

      const lastTurn = (await sessionManager.getSession(sessionId))!.status.lastTurn;
      expect(lastTurn).toMatchObject({ outcome: 'error', reason: 'provider_error' });
      expect(lastTurn!.at).toEqual(expect.any(String));
    });

    it('исчерпаны попытки (attempt > LLM_MAX_ATTEMPTS) → error (последняя попытка терминальна)', async () => {
      const sessionId = await sessionWithUserMessage('stream1');

      await handleLlmFailure(
        sessionId, 'stream1', new Error('fetch failed'), LLM_MAX_ATTEMPTS + 1,
        context(), { sessionManager },
      );

      expect((await sessionManager.getSession(sessionId))!.status.lastTurn)
        .toMatchObject({ outcome: 'error', reason: 'provider_error' });
    });

    it('recoverable-попытка (повтор ещё будет) → отметки НЕТ', async () => {
      const sessionId = await sessionWithUserMessage('stream1');

      const result = await handleLlmFailure(
        sessionId, 'stream1', new Error('fetch failed'), 1, context(),
        { sessionManager },
      );

      expect(result.canRetry).toBe(true);
      expect((await sessionManager.getSession(sessionId))!.status.lastTurn).toBeUndefined();
    });

    it('отметка пишется без touchUpdatedAt (служебное поле не «оживляет» сессию)', async () => {
      const sessionId = await sessionWithUserMessage('stream1');
      const spy = vi.spyOn(sessionManager, 'mutateMeta');
      // Читаем опции до `mockRestore` (restore очищает записи вызовов).
      let touchOpts: boolean | undefined;

      try {
        await handleLlmFailure(
          sessionId, 'stream1', new Error('401 Unauthorized'), 1, context(),
          { sessionManager },
        );
        // В этом пути `mutateMeta` вызывается только для исхода хода
        // (`last_error` пишется точечно в сообщение, stop-record — `addMessage`).
        touchOpts = (spy.mock.calls[0]?.[2] as { touchUpdatedAt?: boolean } | undefined)
          ?.touchUpdatedAt;
      } finally {
        spy.mockRestore();
      }

      expect(touchOpts).toBe(false);
    });
  });
});
