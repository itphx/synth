import { describe, it, expect, vi } from 'vitest';
import { publishSecretsUpdated, secretsChangedPublisher } from './secrets-events.js';

/** Минимальная шина: только `publishInstance` (то, что нужно шву). */
function makeBus() {
  const publishInstance = vi.fn();
  return { publishInstance };
}

describe('publishSecretsUpdated (событие `secrets.updated`)', () => {
  it('публикует в инстансный канал минимальный payload: action/scope/projectId/secretId', () => {
    const bus = makeBus();
    publishSecretsUpdated(bus, {
      action: 'rotate',
      scope: 'project',
      projectId: 'p1',
      secretId: 'sec_1',
    });

    expect(bus.publishInstance).toHaveBeenCalledTimes(1);
    expect(bus.publishInstance).toHaveBeenCalledWith('secrets.updated', {
      action: 'rotate',
      scope: 'project',
      projectId: 'p1',
      secretId: 'sec_1',
    });
  });

  it('instance-запись: пустой projectId не попадает в payload', () => {
    const bus = makeBus();
    publishSecretsUpdated(bus, { action: 'create', scope: 'instance', projectId: null, secretId: 'sec_2' });

    const [, data] = bus.publishInstance.mock.calls[0] as [string, Record<string, unknown>];
    expect(data).toEqual({ action: 'create', scope: 'instance', secretId: 'sec_2' });
    expect('projectId' in data).toBe(false);
  });

  it('без шины — no-op (хук необязателен)', () => {
    expect(() => publishSecretsUpdated(undefined, { action: 'delete', secretId: 'sec_3' })).not.toThrow();
    expect(() => publishSecretsUpdated(null, { action: 'delete' })).not.toThrow();
  });

  it('secretsChangedPublisher — готовый хук для фабрики роутов/тулов', () => {
    const bus = makeBus();
    const hook = secretsChangedPublisher(bus);
    hook({ action: 'revoke', scope: 'instance', secretId: 'sec_4' });

    expect(bus.publishInstance).toHaveBeenCalledWith('secrets.updated', {
      action: 'revoke',
      scope: 'instance',
      secretId: 'sec_4',
    });
  });
});
