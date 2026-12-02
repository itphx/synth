/**
 * Тесты `task/fork.ts` (ADR-095, шаг 5): создание дочерней сессии саб-агента —
 * режимы контекста (ADR-026), наследование permissions (ADR-029), заметки
 * родителя, funnel-создание (ADR-089), публикация `session.created` (ADR-030).
 *
 * Изолированно: реальные FileStore/SessionManager в tmp-каталоге, mock-заглушки
 * для ошибочных/функциональных веток; без сети и LLM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import type { Message, Session, SessionOrigin, SessionSettings } from '@itphx/synth-shared';
import { FileStore } from '../../../storage/file-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { EventBus } from '../../../events/bus.js';
import { HookBus } from '../../hooks/hook-bus.js';
import { prepareChildSession, type PreparedChildSession } from './fork.js';
import { taskParametersSchema } from './args.js';
import type { ContextMode, TaskExtra, TaskTodoSeed } from './types.js';

let tmpDir: string;
let store: FileStore;
let sessionManager: SessionManager;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-task-fork-'));
  store = new FileStore({ dataDir: tmpDir });
  sessionManager = new SessionManager(store);
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function makeMsg(content: string, role: MessageRole = MessageRole.USER): Message {
  return {
    id: generateId(),
    role,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

async function makeParent(messages = 5): Promise<Session> {
  const parent = await sessionManager.createSession({ title: 'Parent' });
  for (let i = 0; i < messages; i++) {
    await sessionManager.addMessage(
      parent.id,
      makeMsg(`msg ${i}`, i % 2 === 0 ? MessageRole.USER : MessageRole.ASSISTANT),
    );
  }
  return (await sessionManager.getSession(parent.id))!;
}

function opts(extra: Partial<TaskExtra>, over: {
  contextMode?: ContextMode;
  contextCount?: number;
  childRoutingOverrides?: Partial<SessionSettings>;
  todos?: TaskTodoSeed[];
} = {}) {
  return {
    extra: extra as TaskExtra,
    description: 'do the thing',
    subagentType: 'explore',
    contextMode: over.contextMode ?? 'none',
    contextCount: over.contextCount ?? 4,
    childRoutingOverrides: over.childRoutingOverrides ?? {},
    ...(over.todos !== undefined ? { todos: over.todos } : {}),
  };
}

describe('prepareChildSession — жизненный цикл / отсутствие зависимостей', () => {
  it('без sessionManager и sessionId — no-op (состояние не меняется)', async () => {
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
    await prepareChildSession(state, opts({}));
    expect(state.childSessionId).toBeUndefined();
    expect(state.childMessages).toEqual([]);
    expect(state.parentNotesText).toBe('');
  });

  it('родительская сессия не найдена — дочерняя не создаётся', async () => {
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
    const missing = {
      getSession: vi.fn(async () => null),
    };
    await prepareChildSession(state, opts({ sessionManager: missing as unknown as SessionManager, sessionId: 'nope' }));
    expect(state.childSessionId).toBeUndefined();
  });

  it('ошибка SessionManager проглатывается — саб-агент продолжает без дочерней сессии', async () => {
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
    const broken = {
      getSession: vi.fn(async () => { throw new Error('storage down'); }),
    };
    await expect(
      prepareChildSession(state, opts({ sessionManager: broken as unknown as SessionManager, sessionId: 'x' })),
    ).resolves.toBeUndefined();
    expect(state.childSessionId).toBeUndefined();
  });
});

describe('prepareChildSession — none mode (default)', () => {
  it('создаёт дочернюю сессию напрямую (createSession) с наследованием настроек и permissions', async () => {
    const parent = await makeParent();
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id },
      { childRoutingOverrides: { model: 'child-model', provider: 'child-provider' } },
    ));

    expect(state.childSessionId).toBeDefined();
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.parentId).toBe(parent.id);
    expect(child.sessionOrigin).toBe('subagent');
    expect(child.title).toBe('Subtask: do the thing');
    expect(child.userId).toBe(parent.userId);
    expect(child.ownerId).toBe(parent.ownerId);
    // None-режим не копирует историю.
    expect(child.messages).toEqual([]);
    expect(state.childMessages).toEqual([]);
    // Наследование permissions (ADR-029): deny-дополнения саб-агента.
    expect(child.settings.agentRole).toBe('explore');
    expect(child.settings.planMode).toBe('auto');
    expect(child.settings.model).toBe('child-model');
    expect(child.settings.provider).toBe('child-provider');
  });

  it('провайдер/модель фактической пары прогона попадают в настройки ребёнка', async () => {
    const parent = await makeParent();
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, {
      ...opts({ sessionManager, sessionId: parent.id }),
      provider: 'agent-prov',
      model: 'agent-model',
    });

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.provider).toBe('agent-prov');
    expect(child.settings.model).toBe('agent-model');
  });

  it('без provider/model пара ребёнка не перетирается (наследуется от родителя)', async () => {
    const parent = await makeParent();
    parent.settings = { ...parent.settings, provider: 'parent-prov', model: 'parent-model' };
    await sessionManager.updateSession(parent);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id }));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.provider).toBe('parent-prov');
    expect(child.settings.model).toBe('parent-model');
  });

  // Регрессия: none-режим передаёт `permission` в `SessionManager.createSession`,
  // который раньше собирал settings по whitelist и НЕ копировал `permission`.
  // В итоге `child.settings.permission` у none-ребёнка был undefined (в отличие
  // от fork-детей), а `task-resume.ts` (`child.settings.permission ??
  // deps.permissionConfig`) при resume терял наследуемые правила родителя.
  //
  // ADR-029 (chain-no-copy): теперь в `settings.permission` ребёнка только
  // `deny`-дополнения роли (и `askTimeoutMs`); правила родителя не копируются,
  // их даёт живой резолв по цепочке `parentId` (`resolveEffectivePermission`).
  it('none mode: child.settings.permission содержит только deny-дополнения роли', async () => {
    const parent = await makeParent();
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
    await prepareChildSession(state, opts({
      sessionManager,
      sessionId: parent.id,
      permissionConfig: { rules: { write_file: 'deny' }, askTimeoutMs: 1000 },
    }));
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.permission!.rules).toEqual({
      question: 'deny',
      plan_enter: 'deny',
      plan_exit: 'deny',
      task: 'deny',
    });
    expect(child.settings.permission!.askTimeoutMs).toBe(1000);
    // Наследование остаётся — но через цепочку `parentId`, а не копией.
    expect(child.parentId).toBe(parent.id);
  });

  it('none mode через funnel: deny-дополнения роли сохраняются (тот же инвариант)', async () => {
    const parent = await makeParent(0);
    const request = vi.fn(async (req: { settings?: Partial<SessionSettings> }) => sessionManager.createSession({
      settings: req.settings,
    }));
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
    await prepareChildSession(state, opts({
      sessionManager,
      sessionId: parent.id,
      getRequestSessionService: () => ({ request }) as never,
      permissionConfig: { rules: { execute_shell: 'deny' }, askTimeoutMs: 500 },
    }));
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.permission!.rules).toMatchObject({ question: 'deny', task: 'deny' });
    expect(child.settings.permission!.rules.execute_shell).toBeUndefined();
    expect(child.settings.permission!.askTimeoutMs).toBe(500);
  });

  it('ADR-089: при наличии funnel создаёт сессию через request(initiator=agent)', async () => {
    const parent = await makeParent(0);
    interface CreateReq {
      title?: string;
      projectId?: string;
      parentId?: string;
      sessionOrigin?: SessionOrigin;
      settings?: Partial<SessionSettings>;
    }
    const request = vi.fn(async (req: CreateReq, o?: { userId?: string; ownerId?: string }) => sessionManager.createSession({
      title: req.title,
      projectId: req.projectId,
      parentId: req.parentId,
      sessionOrigin: req.sessionOrigin,
      settings: req.settings,
      userId: o?.userId,
      ownerId: o?.ownerId,
    }));
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({
      sessionManager,
      sessionId: parent.id,
      getRequestSessionService: () => ({ request }) as never,
    }));

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toMatchObject({
      initiator: 'agent',
      intent: 'explicit',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      title: 'Subtask: do the thing',
    });
    expect(request.mock.calls[0]![1]).toEqual({ userId: parent.userId, ownerId: parent.ownerId });
    expect(state.childSessionId).toBeDefined();
  });

  it('funnel вернул null → ошибка проглатывается, дочерней сессии нет', async () => {
    const parent = await makeParent(0);
    const request = vi.fn(async () => null);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({
      sessionManager,
      sessionId: parent.id,
      getRequestSessionService: () => ({ request }) as never,
    }));

    expect(state.childSessionId).toBeUndefined();
  });
});

describe('prepareChildSession — durable-связка «вызов ↔ ребёнок» (ADR-155 п. 5)', () => {
  it('none mode: `parentCallId` = id вызова `task` (прямой `createSession`)', async () => {
    const parent = await makeParent(0);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id, callId: 'call_task_1' }));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.parentCallId).toBe('call_task_1');
    // Связка не подменяет родителя: `parentId` — по-прежнему сессия-родитель.
    expect(child.parentId).toBe(parent.id);
    // Переживает перечитывание с диска (файловое хранилище).
    const reloaded = (await store.load(state.childSessionId!))!;
    expect(reloaded.parentCallId).toBe('call_task_1');
  });

  it('none mode через funnel: `parentCallId` едет в `SessionRequest` и не теряется', async () => {
    const parent = await makeParent(0);
    interface CreateReq {
      parentId?: string;
      parentCallId?: string;
      sessionOrigin?: SessionOrigin;
      settings?: Partial<SessionSettings>;
      title?: string;
      projectId?: string;
    }
    const request = vi.fn(async (req: CreateReq, o?: { userId?: string; ownerId?: string }) =>
      sessionManager.createSession({
        title: req.title,
        projectId: req.projectId,
        parentId: req.parentId,
        ...(req.parentCallId ? { parentCallId: req.parentCallId } : {}),
        sessionOrigin: req.sessionOrigin,
        settings: req.settings,
        userId: o?.userId,
        ownerId: o?.ownerId,
      }));
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({
      sessionManager,
      sessionId: parent.id,
      callId: 'call_task_funnel',
      getRequestSessionService: () => ({ request }) as never,
    }));

    expect(request.mock.calls[0]![0]).toMatchObject({ parentCallId: 'call_task_funnel' });
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.parentCallId).toBe('call_task_funnel');
  });

  it('режим с контекстом (inherit): связка ставится и форку', async () => {
    const parent = await makeParent(2);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(
      state,
      opts({ sessionManager, sessionId: parent.id, callId: 'call_task_fork' }, { contextMode: 'inherit' }),
    );

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.parentCallId).toBe('call_task_fork');
    expect(child.sessionOrigin).toBe('subagent');
  });

  it('без `extra.callId` связки нет (прежнее поведение)', async () => {
    const parent = await makeParent(0);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id }));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.parentCallId).toBeUndefined();
  });
});

describe('prepareChildSession — режимы с контекстом', () => {
  it('inherit: форкает историю, копирует mode/userId/ownerId и не трогает сообщения напрямую', async () => {
    const parent = await makeParent();
    await sessionManager.updateSession({ ...parent, mode: 'plan' });
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id }, { contextMode: 'inherit' }));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.mode).toBe('plan');
    expect(child.messages.length).toBeGreaterThan(0);
    expect(child.messages.every((m) => m.origin === 'inherited')).toBe(true);
    expect(state.childMessages.map((m) => m.content)).toEqual(child.messages.map((m) => m.content));
  });

  it('fork-режимы сохраняют deny-дополнения роли в permission саб-агента', async () => {
    const parent = await makeParent();
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      {
        sessionManager,
        sessionId: parent.id,
        permissionConfig: { rules: { write_file: 'deny' }, askTimeoutMs: 1000 },
      },
      { contextMode: 'inherit' },
    ));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    // Правила родителя (write_file: deny) в ребёнке **не** лежат копией —
    // их даёт цепочка `parentId`; в сессии ребёнка только deny-дополнения роли.
    expect(child.settings.permission!.rules).toEqual({
      question: 'deny',
      plan_enter: 'deny',
      plan_exit: 'deny',
      task: 'deny',
    });
    expect(child.settings.permission!.askTimeoutMs).toBe(1000);
    expect(child.parentId).toBe(parent.id);
  });

  it.each(['inherit', 'last_n', 'summary'] as const)(
    '%s: permission ребёнка — только deny-дополнения роли, наследование — по parentId',
    async (mode) => {
      const parent = await makeParent(3);
      const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

      await prepareChildSession(state, opts(
        {
          sessionManager,
          sessionId: parent.id,
          permissionConfig: { rules: { write_file: 'deny' }, askTimeoutMs: 1000 },
          // summary без оптимизатора откатывается к none — даём заглушку.
          contextOptimizer: { summarize: async () => makeMsg('s', MessageRole.SUMMARY) } as never,
        },
        { contextMode: mode },
      ));

      const child = (await sessionManager.getSession(state.childSessionId!))!;
      expect(child.settings.permission!.rules).toEqual({
        question: 'deny',
        plan_enter: 'deny',
        plan_exit: 'deny',
        task: 'deny',
      });
      expect(child.settings.permission!.askTimeoutMs).toBe(1000);
      expect(child.parentId).toBe(parent.id);
    },
  );

  it('last_n: форк с messageIndex = max(0, messages.length - contextCount)', async () => {
    const parent = await makeParent(5);
    const forkSpy = vi.spyOn(sessionManager, 'forkSession');
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id },
      { contextMode: 'last_n', contextCount: 2 },
    ));

    expect(forkSpy).toHaveBeenCalledTimes(1);
    expect(forkSpy.mock.calls[0]![1]).toMatchObject({ messageIndex: 3 });
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.branchPoint).toBe(parent.messages[3]!.id);
    expect(state.childMessages.length).toBeGreaterThanOrEqual(2);
  });

  it('summary c contextOptimizer: сжатие уходит в состояние форка, SUMMARY в историю не пишется', async () => {
    const parent = await makeParent(3);
    const summaryMsg = makeMsg('compressed history', MessageRole.SUMMARY);
    summaryMsg.usage = { inputTokens: 40, outputTokens: 4, totalTokens: 44 };
    summaryMsg.model = 'sum-model';
    const summarize = vi.fn(async () => summaryMsg);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id, contextOptimizer: { summarize } as never },
      { contextMode: 'summary' },
    ));

    expect(summarize).toHaveBeenCalledTimes(1);
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    // ADR-102: usage суммаризации — aux под дочерней (fork) сессией.
    expect(child.inputTokens).toBe(40);
    expect(child.outputTokens).toBe(4);
    expect(child.totalTokens).toBe(44);
    // Видимой суммаризации в истории ребёнка нет (как в opencode).
    expect(child.messages.filter((m) => m.role === MessageRole.SUMMARY)).toHaveLength(0);
    // Сжатие — в состоянии форка: из него собирается `[PARENT SUMMARY]` системного промпта.
    expect(state.parentSummaryText).toBe('compressed history');
    // Все унаследованные сообщения отключены — контекст заменён сжатием.
    expect(child.messages.length).toBeGreaterThan(0);
    expect(child.messages.every((m) => m.disabled)).toBe(true);
    expect(state.childMessages.map((m) => m.content)).toEqual(child.messages.map((m) => m.content));
  });

  it.each(['none', 'inherit', 'last_n', 'summary'] as const)(
    '%s: ребёнок не наследует режим оптимизации/суммаризацию родителя',
    async (mode) => {
      const parent = await makeParent(3);
      const stored = (await sessionManager.getSession(parent.id))!;
      stored.settings = {
        ...stored.settings,
        contextOptimization: 'summarization',
        summarizationEnabled: true,
        summarizeAfterN: 1,
      };
      await sessionManager.updateSession(stored);

      const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
      await prepareChildSession(state, opts(
        {
          sessionManager,
          sessionId: parent.id,
          contextOptimizer: { summarize: async () => makeMsg('s', MessageRole.SUMMARY) } as never,
        },
        { contextMode: mode },
      ));

      const child = (await sessionManager.getSession(state.childSessionId!))!;
      // ADR-119: ребёнок получает собственную компактизацию (режим родителя
      // не наследуется) — иначе длинный прогон упирается в окно/бюджет.
      expect(child.settings.contextOptimization).toBe('compaction');
      expect(child.settings.summarizationEnabled).toBe(false);
      // Флаг «жду суммаризацию» не наследуется (createSession/fork создают false).
      expect(child.summarizationPending).toBe(false);
    },
  );

  it.each(['inherit', 'last_n', 'summary'] as const)(
    '%s: унаследованные runtime-флаги форка (summarizationPending/retry) сбрасываются',
    async (mode) => {
      const parent = await makeParent(3);
      // Форк отдаёт сессию с «чужими» runtime-флагами (как если бы они были
      // унаследованы) — `prepareChildSession` обязан их снять.
      vi.spyOn(sessionManager, 'forkSession').mockImplementation(async () => {
        const forked = await sessionManager.createSession({
          title: 'forked',
          parentId: parent.id,
          sessionOrigin: 'fork',
        });
        return {
          ...forked,
          summarizationPending: true,
          retry: {
            streamId: 'stream-1',
            attempt: 2,
            maxRetries: 3,
            retryAt: nowISO(),
          },
        } as unknown as Session;
      });

      const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
      await prepareChildSession(state, opts(
        {
          sessionManager,
          sessionId: parent.id,
          contextOptimizer: { summarize: async () => makeMsg('s', MessageRole.SUMMARY) } as never,
        },
        { contextMode: mode },
      ));

      const child = (await sessionManager.getSession(state.childSessionId!))!;
      expect(child.summarizationPending).toBe(false);
      expect(child.retry).toBeUndefined();
    },
  );

  it('summary без contextOptimizer → откат к none (форк НЕ делается)', async () => {
    const parent = await makeParent(3);
    const forkSpy = vi.spyOn(sessionManager, 'forkSession');
    const createSpy = vi.spyOn(sessionManager, 'createSession');
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id },
      { contextMode: 'summary' },
    ));

    expect(forkSpy).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledTimes(1);
    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.messages).toEqual([]);
  });
});

describe('prepareChildSession — заметки родителя / события / хуки', () => {
  it('parentNotesText собирает только активные sticky notes', async () => {
    const parent = await makeParent(0);
    await sessionManager.updateSession({
      ...parent,
      stickyNotes: [
        { id: 'n1', content: 'active note', createdAt: nowISO(), updatedAt: nowISO(), disabled: false },
        { id: 'n2', content: 'disabled note', createdAt: nowISO(), updatedAt: nowISO(), disabled: true },
      ],
    });
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id }));

    expect(state.parentNotesText).toBe('active note');
  });

  it('публикует session.created в канал родителя при наличии eventBus', async () => {
    const parent = await makeParent(0);
    const bus = new EventBus();
    const events: string[] = [];
    bus.subscribe(parent.id, (e) => events.push(e.type));
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id, eventBus: bus }));

    expect(events).toEqual(['session.created']);
  });

  it('эмитит agent_spawned (async) с agentId дочерней сессии (ADR-030)', async () => {
    const parent = await makeParent(0);
    const hooks = new HookBus();
    const spawned = vi.fn();
    hooks.on('agent_spawned', spawned, { mode: 'async' });
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts({ sessionManager, sessionId: parent.id, hooks }));

    await vi.waitFor(() => expect(spawned).toHaveBeenCalledTimes(1));
    expect(spawned.mock.calls[0]![0]).toMatchObject({
      agentId: state.childSessionId,
      agentType: 'explore',
      parentId: parent.id,
    });
  });
});

describe('prepareChildSession — температура саб-агента', () => {
  // Приоритет: `agent.temperature` → `session.settings.temperature` → дефолт
  // модели. Эффективную температуру считает вызывающий (`task/tool.ts`), здесь
  // она должна попасть в настройки ребёнка во всех режимах контекста.
  const modes: ContextMode[] = ['none', 'inherit', 'last_n'];

  it.each(modes)('%s: температура агента попадает в настройки дочерней сессии', async (mode) => {
    const parent = await makeParent(2);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, {
      ...opts({ sessionManager, sessionId: parent.id }, { contextMode: mode }),
      temperature: 0.25,
    });

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.temperature).toBe(0.25);
    // Остальные переопределения на месте (температура их не вытеснила).
    expect(child.settings.agentRole).toBe('explore');
    expect(child.settings.planMode).toBe('auto');
  });

  it('temperature не задана → сохраняется температура родителя (не перетирается)', async () => {
    const parent = await makeParent(1);
    const stored = (await sessionManager.getSession(parent.id))!;
    stored.settings = { ...stored.settings, temperature: 0.6 };
    await sessionManager.updateSession(stored);

    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id },
      { contextMode: 'inherit' },
    ));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.temperature).toBe(0.6);
  });

  it('0 — валидная температура (не «не задано»)', async () => {
    const parent = await makeParent(0);
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, {
      ...opts({ sessionManager, sessionId: parent.id }),
      temperature: 0,
    });

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.settings.temperature).toBe(0);
  });
});

describe('prepareChildSession — стартовый список задач ребёнка (ADR-039)', () => {
  it('none: todos пишутся в session.todos ребёнка, id сохраняются, дефолты — из схемы task', async () => {
    const parent = await makeParent(0);
    // Дефолты status/priority применяет схема `task` (тот же контракт, что todo_add).
    const parsed = taskParametersSchema.parse({
      description: 'd',
      prompt: 'p',
      subagent_type: 'explore',
      todos: [
        { id: 'fixed-1', content: 'Первая' },
        { content: 'Вторая' },
      ],
    });
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id },
      { todos: parsed.todos },
    ));

    const child = (await sessionManager.getSession(state.childSessionId!))!;
    expect(child.todos).toHaveLength(2);
    expect(child.todos![0]!.id).toBe('fixed-1');
    expect(child.todos![0]!.content).toBe('Первая');
    expect(child.todos![0]!.status).toBe('pending');
    expect(child.todos![0]!.priority).toBe('medium');
    expect(child.todos![1]!.id.length).toBeGreaterThan(0);
    expect(child.todos![1]!.status).toBe('pending');
    expect(child.todos![1]!.priority).toBe('medium');
    // Локальная копия истории отражает сохранённую сессию.
    expect(state.childMessages).toEqual(child.messages);
  });

  it('inherit/last_n: унаследованные todos_updated удаляются (derived state родителя)', async () => {
    const parent = await makeParent(3);
    // Родительский список задач виден в его истории state-сообщением.
    const todoMsg = makeMsg('[TODO]\n- [ ] родительская', MessageRole.SYSTEM);
    todoMsg.metadata = { type: 'todos_updated', state: true };
    await sessionManager.addMessage(parent.id, todoMsg);

    for (const mode of ['inherit', 'last_n'] as const) {
      const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };
      await prepareChildSession(state, opts(
        { sessionManager, sessionId: parent.id },
        { contextMode: mode },
      ));

      const child = (await sessionManager.getSession(state.childSessionId!))!;
      expect(
        child.messages.some((m) => m.metadata?.state === true && m.metadata?.type === 'todos_updated'),
        mode,
      ).toBe(false);
      expect(
        state.childMessages.some((m) => m.metadata?.state === true && m.metadata?.type === 'todos_updated'),
        mode,
      ).toBe(false);
      // Список ребёнка без явного `todos` остаётся пустым (авто-merge нет).
      expect(child.todos ?? [], mode).toHaveLength(0);
    }
  });

  it('session.created публикуется уже с seeded todos', async () => {
    const parent = await makeParent(0);
    const bus = new EventBus();
    const created: Array<Record<string, unknown>> = [];
    bus.subscribe(parent.id, (e) => {
      if (e.type === 'session.created') created.push(e.data as Record<string, unknown>);
    });
    const state: PreparedChildSession = { childMessages: [], parentNotesText: '' };

    await prepareChildSession(state, opts(
      { sessionManager, sessionId: parent.id, eventBus: bus },
      { todos: [{ id: 't1', content: 'A', status: 'pending', priority: 'medium' }] },
    ));

    expect(created).toHaveLength(1);
    const payload = created[0] as { todos?: Array<{ id: string }> };
    expect(payload.todos?.map((t) => t.id)).toEqual(['t1']);
  });
});
