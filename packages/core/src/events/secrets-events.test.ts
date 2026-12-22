import { describe, it, expect, vi } from 'vitest';
import { publishSecretsUpdated, secretsChangedPublisher } from './secrets-events.js';

/** Минимальная шина: только `publishInstance` (то, что нужно шву). */
function makeBus() {
  const publishInstance = vi.fn();
  return { publishInstance };
}

describe('publishSecretsUpdated (событие `secrets.updated`)', () => {
  it('публикует в инстансный канал минимальный payload: только action', () => {
    const bus = makeBus();
    publishSecretsUpdated(bus, {
      action: 'rotate',
      scope: 'project',
      projectId: 'p1',
      secretId: 'sec_1',
    });

    expect(bus.publishInstance).toHaveBeenCalledTimes(1);
    expect(bus.publishInstance).toHaveBeenCalledWith('secrets.updated', { action: 'rotate' });
  });

  it('адресация объекта (scope/projectId/secretId) и значения секрета в payload не попадают', () => {
    const bus = makeBus();
    publishSecretsUpdated(bus, {
      action: 'create',
      scope: 'project',
      projectId: 'p1',
      secretId: 'sec_2',
    });

    const [, data] = bus.publishInstance.mock.calls[0] as [string, Record<string, unknown>];
    expect(data).toEqual({ action: 'create' });
    expect('scope' in data).toBe(false);
    expect('projectId' in data).toBe(false);
    expect('secretId' in data).toBe(false);
    expect(Object.keys(data)).toEqual(['action']);
  });

  it('без шины — no-op (хук необязателен)', () => {
    expect(() => publishSecretsUpdated(undefined, { action: 'delete', secretId: 'sec_3' })).not.toThrow();
    expect(() => publishSecretsUpdated(null, { action: 'delete' })).not.toThrow();
  });

  it('secretsChangedPublisher — готовый хук для фабрики роутов/тулов', () => {
    const bus = makeBus();
    const hook = secretsChangedPublisher(bus);
    hook({ action: 'revoke', scope: 'instance', secretId: 'sec_4' });

    expect(bus.publishInstance).toHaveBeenCalledWith('secrets.updated', { action: 'revoke' });
  });
});
