/**
 * п.13: новые проектные умолчания `project.llm.defaultReasoningLevel`/
 * `defaultMode` — применение к сессиям (решение владельца по объёму).
 *
 * - Явная пользовательская сессия (`RequestSessionService.request`) получает
 *   `settings.reasoningLevel` и `session.mode` из проекта.
 * - Явный непустой `settings.reasoningLevel` в запросе приоритетнее.
 * - Дочерние сессии саб-агента (`parentId` / `sessionOrigin === 'subagent'`),
 *   форки (`sessionOrigin === 'fork'`) и материализация внешних событий
 *   (`handleEvent` → ephemeral/bind) новые умолчания **не** получают.
 * - Проект без новых полей — прежнее поведение: `reasoningLevel` отсутствует,
 *   `mode` — дефолт `'act'` через сериализацию.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectLlmSettings, SynthEvent } from '@itphx/synth-shared';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { EventBindingStore } from '../../storage/event-binding-store.js';
import { EventJournalStore } from '../../storage/event-journal-store.js';
import { HookBus } from '../hooks/hook-bus.js';
import { EventRouter } from './event-router.js';
import { RequestSessionService } from './request-session.js';
import type { EventDelivery } from './types.js';
import { serializeSession } from '../../server/serialize.js';

const event = (overrides: Partial<SynthEvent> = {}): SynthEvent => ({
  id: 'evt_1',
  source: 'telegram',
  type: 'message',
  payload: { text: 'hi' },
  identity: {},
  dedupKey: 'dedup-1',
  ts: new Date().toISOString(),
  ...overrides,
});

describe('RequestSessionService: проектные умолчания defaultReasoningLevel/defaultMode', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let bindingStore: EventBindingStore;
  let journal: EventJournalStore;
  let hooks: HookBus;
  let deliver: Mock<EventDelivery>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-request-session-defaults-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    bindingStore = new EventBindingStore({ dataDir: tmpDir });
    journal = new EventJournalStore({ dataDir: tmpDir });
    hooks = new HookBus();
    deliver = vi.fn<EventDelivery>(async () => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  const service = (
    projectLlm?: ProjectLlmSettings,
    router?: EventRouter,
  ) => new RequestSessionService({
    sessionManager,
    eventRouter: router ?? new EventRouter({ bindingStore, journal, hooks, config: { defaultEphemeralTtl: '24h' } }),
    bindingStore,
    hooks,
    config: { defaultEphemeralTtl: '24h' },
    deliver,
    resolveProjectLlm: () => projectLlm,
  });

  const projectDefaults: ProjectLlmSettings = {
    defaultReasoningLevel: 'high',
    defaultMode: 'yolo',
  };

  it('явная сессия проекта получает reasoningLevel и mode из project.llm', async () => {
    const created = await service(projectDefaults).request({
      initiator: 'user',
      intent: 'explicit',
      projectId: 'p1',
    });
    expect(created?.settings.reasoningLevel).toBe('high');
    expect(created?.mode).toBe('yolo');
    expect(serializeSession(created!).mode).toBe('yolo');
  });

  it('явный settings.reasoningLevel в запросе приоритетнее проектного', async () => {
    const created = await service(projectDefaults).request({
      initiator: 'user',
      intent: 'explicit',
      projectId: 'p1',
      settings: { reasoningLevel: 'low' },
    });
    expect(created?.settings.reasoningLevel).toBe('low');
    // режим по-прежнему из проекта — поля независимы
    expect(created?.mode).toBe('yolo');
  });

  it('проект без новых полей — прежнее поведение (reasoningLevel нет, mode = дефолт act)', async () => {
    const created = await service(undefined).request({
      initiator: 'user',
      intent: 'explicit',
      projectId: 'p1',
    });
    expect(created?.settings.reasoningLevel).toBeUndefined();
    expect(created?.mode).toBeUndefined();
    expect(serializeSession(created!).mode).toBe('act');
  });

  it('дочерняя сессия (parentId) не получает новые умолчания проекта', async () => {
    const created = await service(projectDefaults).request({
      initiator: 'agent',
      intent: 'explicit',
      projectId: 'p1',
      parentId: 'parent-1',
    });
    expect(created?.settings.reasoningLevel).toBeUndefined();
    expect(created?.mode).toBeUndefined();
    expect(serializeSession(created!).mode).toBe('act');
  });

  it('сессия с sessionOrigin=subagent не получает новые умолчания проекта', async () => {
    const created = await service(projectDefaults).request({
      initiator: 'agent',
      intent: 'explicit',
      projectId: 'p1',
      sessionOrigin: 'subagent',
    });
    expect(created?.settings.reasoningLevel).toBeUndefined();
    expect(created?.mode).toBeUndefined();
  });

  it('форк (sessionOrigin=fork) не получает новые умолчания проекта', async () => {
    const created = await service(projectDefaults).request({
      initiator: 'user',
      intent: 'explicit',
      projectId: 'p1',
      sessionOrigin: 'fork',
    });
    expect(created?.settings.reasoningLevel).toBeUndefined();
    expect(created?.mode).toBeUndefined();
  });

  it('материализация события ephemeral не получает новые умолчания проекта', async () => {
    const router = new EventRouter({ bindingStore, journal, hooks, config: { defaultEphemeralTtl: '24h' } });
    router.registerRuleProvider({
      name: 'ephemeral-project',
      resolve: () => ({ kind: 'ephemeral', agentTemplate: '', ttl: '1h', project: 'p1' }),
    });
    const { session } = await service(projectDefaults, router).handleEvent(event({ dedupKey: 'k-ephemeral' }));
    expect(session?.projectId).toBe('p1');
    expect(session?.settings.reasoningLevel).toBeUndefined();
    expect(session?.mode).toBeUndefined();
    expect(serializeSession(session!).mode).toBe('act');
  });

  it('материализация события bind не получает новые умолчания проекта', async () => {
    const router = new EventRouter({
      bindingStore,
      journal,
      hooks,
      config: { defaultEphemeralTtl: '24h', autoBind: true },
    });
    router.registerRuleProvider({
      name: 'bind-project',
      resolve: () => ({ kind: 'bind', agentTemplate: '', project: 'p1' }),
    });
    const { session } = await service(projectDefaults, router).handleEvent(
      event({ identity: { chatKey: 'chat:telegram:1' }, dedupKey: 'k-bind' }),
    );
    expect(session?.projectId).toBe('p1');
    expect(session?.settings.reasoningLevel).toBeUndefined();
    expect(session?.mode).toBeUndefined();
  });
});
