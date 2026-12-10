/**
 * Планировщик обращений к провайдерам (п.9): **приоритет саб-агента**.
 *
 * Фоновый прогон — это прогон в сессии саб-агента (`task` создаёт ребёнка с
 * `sessionOrigin: 'subagent'`, `background: true` лишь возвращает управление
 * родителю сразу). Шов вызова (`wrapWithGateway`) выводит приоритет из сессии,
 * поэтому ребёнок `task` встаёт в **низкую** очередь, а ход человека — в
 * высокую: живой человек не ждёт за автоматикой.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMChunk, LLMResponse, Session } from '@itphx/synth-shared';

import { BaseProvider } from '../../../providers/base.js';
import { FileStore } from '../../../storage/file-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { AuditLogger } from '../../gateway/audit-logger.js';
import { RateLimiter } from '../../gateway/rate-limiter.js';
import { wrapWithGateway, type GatewayWrapDeps } from '../../orchestrator/routing.js';
import { ProviderLoadRegistry } from '../../llm/concurrency.js';

/** Мок-провайдер «локального раннера» (тип `ollama` → дефолтный лимит по типу). */
class LocalProvider extends BaseProvider {
  async chat(): Promise<LLMResponse> {
    return { content: 'ok', model: this.model, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
  }

  async *chatAsync(): AsyncGenerator<LLMChunk> {
    yield { content: 'ok', isFinal: true, model: this.model };
  }

  getProviderName(): string {
    return 'ollama';
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function gatewayDeps(registry: ProviderLoadRegistry): GatewayWrapDeps {
  return {
    gatewayConfig: {
      enabled: true,
      inputMode: 'obfuscate',
      logPayloads: false,
      payloadLogPath: '',
      rateLimit: { userPerMinute: 600, providerPerMinute: 600 },
      audit: { enabled: false, logPath: '' },
    },
    gatewayPatternStore: null,
    obfMapStore: { get: async () => ({}), set: async () => {} } as never,
    gatewayAudit: new AuditLogger('/dev/null'),
    gatewayRateLimiter: new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    gatewayPayloadLogPath: undefined,
    loadRegistry: registry,
  };
}

describe('task: приоритет обращений саб-агента (п.9)', () => {
  let dir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-prio-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('ребёнок `task` (sessionOrigin: subagent) идёт низкой очередью, родитель — высокой', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    // Так же, как это делает `task` (fork.ts / child-session.ts).
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    });
    expect(child.sessionOrigin).toBe('subagent');

    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const deps = gatewayDeps(registry);
    const providerKey = { provider: 'ollama', providerType: 'ollama', model: 'llama3' };
    // Слот занят (например, длинным вызовом самого родителя).
    const holder = await registry.acquire(providerKey);

    const childCall = wrapWithGateway(
      new LocalProvider({ url: 'http://local', apiKey: '', model: 'llama3', type: 'ollama' }),
      child,
      deps,
    ).chat([]);
    await sleep(5);
    expect(registry.snapshot()[0]?.low).toBe(1);
    expect(registry.snapshot()[0]?.high).toBe(0);

    const parentCall = wrapWithGateway(
      new LocalProvider({ url: 'http://local', apiKey: '', model: 'llama3', type: 'ollama' }),
      parent as Session,
      deps,
    ).chat([]);
    await sleep(5);
    expect(registry.snapshot()[0]?.high).toBe(1);

    holder.release();
    await Promise.all([childCall, parentCall]);
    expect(registry.snapshot()[0]?.inFlight).toBe(0);
  });

  it('фоновый (`background: true`) и синхронный саб-агент равно низкоприоритетны', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const syncChild = await sessionManager.createSession({
      title: 'C-sync',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    });
    const backgroundChild = await sessionManager.createSession({
      title: 'C-bg',
      parentId: parent.id,
      sessionOrigin: 'subagent',
    });

    const registry = new ProviderLoadRegistry({ defaultLimits: { ollama: 1 }, pollIntervalMs: 2 });
    const deps = gatewayDeps(registry);
    const providerKey = { provider: 'ollama', providerType: 'ollama', model: 'llama3' };
    const holder = await registry.acquire(providerKey);

    const make = (session: Session) => wrapWithGateway(
      new LocalProvider({ url: 'http://local', apiKey: '', model: 'llama3', type: 'ollama' }),
      session,
      deps,
    ).chat([]);

    const calls = [make(syncChild), make(backgroundChild)];
    await sleep(5);
    // Оба — в низкой очереди: блокирующий вызов ребёнка не вытесняет человека.
    expect(registry.snapshot()[0]?.low).toBe(2);
    expect(registry.snapshot()[0]?.high).toBe(0);

    holder.release();
    await Promise.all(calls);
  });
});
