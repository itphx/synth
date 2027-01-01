import { describe, expect, it } from 'vitest';
// Статическая загрузка core до тестов (как в `client.test.ts`): иначе первый
// динамический `import('@itphx/synth-core')` внутри теста тянет трансформ всего
// графа пакета и под нагрузкой выходит за `testTimeout`.
import { ExecutionError } from '@itphx/synth-core';
import {
  ambiguousTransportCode,
  describeTransportCause,
  isConnectCause,
  isPoolUnavailableStatus,
  poolUnavailableError,
  transportAmbiguousError,
} from './transport-failure.js';

describe('transport-failure: классификация сбоев транспорта', () => {
  it('isPoolUnavailableStatus: 502/503/504 — недоступен, прочие — нет', () => {
    expect(isPoolUnavailableStatus(502)).toBe(true);
    expect(isPoolUnavailableStatus(503)).toBe(true);
    expect(isPoolUnavailableStatus(504)).toBe(true);
    expect(isPoolUnavailableStatus(404)).toBe(false);
    expect(isPoolUnavailableStatus(500)).toBe(false);
    expect(isPoolUnavailableStatus(200)).toBe(false);
  });

  it('isConnectCause: отказ соединения — true', () => {
    expect(isConnectCause(Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isConnectCause(new Error('ECONNREFUSED'))).toBe(true);
    expect(isConnectCause(new Error('getaddrinfo ENOTFOUND exec-a'))).toBe(true);
    expect(isConnectCause(new TypeError('fetch failed', { cause: { code: 'EHOSTUNREACH' } }))).toBe(true);
    expect(isConnectCause(new Error('EAI_AGAIN'))).toBe(true);
    expect(isConnectCause(new Error('ENETUNREACH'))).toBe(true);
  });

  it('isConnectCause: обрыв/таймаут — false (судьба запроса неизвестна)', () => {
    expect(isConnectCause(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isConnectCause(new Error('ECONNRESET'))).toBe(false);
    expect(isConnectCause(new Error('The operation was aborted'))).toBe(false);
    expect(isConnectCause(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }))).toBe(false);
  });

  it('isConnectCause: неизвестная причина — false', () => {
    expect(isConnectCause(new Error('boom'))).toBe(false);
    expect(isConnectCause(undefined)).toBe(false);
    expect(isConnectCause('что-то пошло не так')).toBe(false);
  });

  it('isConnectCause: обёртка `fetch failed` классифицируется по причине', () => {
    // Причина — connect-код → connect-класс.
    expect(isConnectCause(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe(
      true,
    );
    // Причина без признаков connect → не connect (верхняя обёртка безлика).
    expect(isConnectCause(new TypeError('fetch failed', { cause: new Error('other side closed') }))).toBe(
      false,
    );
  });

  it('ambiguousTransportCode: код из цепочки cause/errors, фолбэк — ETRANSPORT', () => {
    const undiciReset = new TypeError('fetch failed', {
      cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    });
    expect(ambiguousTransportCode(undiciReset)).toBe('ECONNRESET');
    expect(
      ambiguousTransportCode(
        new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET', message: 'x' } }),
      ),
    ).toBe('UND_ERR_SOCKET');
    // Неоднозначного кода в цепочке нет → ETRANSPORT.
    expect(
      ambiguousTransportCode(new TypeError('fetch failed', { cause: new Error('other side closed') })),
    ).toBe('ETRANSPORT');
    expect(ambiguousTransportCode(new Error('boom'))).toBe('ETRANSPORT');
    // Неизвестный код не подменяет класс — вс¸ равно ETRANSPORT.
    expect(ambiguousTransportCode(new Error('x'))).toBe('ETRANSPORT');
  });

  it('describeTransportCause: самая глубокая причина с кодом/сообщением', () => {
    expect(
      describeTransportCause(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        }),
      ),
    ).toBe('ECONNRESET (socket hang up)');
    expect(describeTransportCause(new TypeError('unexpected', { cause: new Error('inner') }))).toBe(
      'inner',
    );
    expect(describeTransportCause(new Error('boom'))).toBe('boom');
    expect(describeTransportCause(undefined)).toBe('причина неизвестна');
  });

  it('poolUnavailableError: EUNREACHABLE/spawn_failed и cause сохраняется', async () => {
    const cause = new Error('ECONNREFUSED');
    const err = await poolUnavailableError('browser execution is unavailable: ECONNREFUSED', cause);
    expect(err).toBeInstanceOf(ExecutionError);
    expect(err.name).toBe('ExecutionError');
    expect(err.code).toBe('EUNREACHABLE');
    expect(err.reason).toBe('spawn_failed');
    expect(err.message).toBe('browser execution is unavailable: ECONNREFUSED');
    expect((err as Error & { cause?: unknown }).cause).toBe(cause);
  });

  it('transportAmbiguousError: код из причины, ETIMEDOUT → reason timeout', async () => {
    const reset = await transportAmbiguousError('ECONNRESET', 'browser tool "x" failed: ECONNRESET');
    expect(reset).toBeInstanceOf(ExecutionError);
    expect(reset.code).toBe('ECONNRESET');
    expect(reset.reason).toBe('spawn_failed');

    const timeout = await transportAmbiguousError('ETIMEDOUT', 'browser tool "x" timed out after 60 ms');
    expect(timeout.code).toBe('ETIMEDOUT');
    expect(timeout.reason).toBe('timeout');
  });
});
