/**
 * Тесты фасада `task.ts` (ADR-095, шаг 5) и определения тула `task/tool.ts`:
 * публичный API фасада и делегирование в вынесенные модули.
 *
 * Изолированно: фейковый провайдер, tmp-каталог для промптов; без сети и LLM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { MessageRole, ToolCapability, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, Session, SessionSettings, ToolContext, RouterConfig, ToolForLLM, ToolDefinition } from '@itphx/synth-shared';
import type { BaseProvider } from '../../../providers/base.js';
import { ProviderFactory } from '../../../providers/base.js';
import type { AgentRegistry } from '../../agents/registry.js';
import type { ModelRouter } from '../../router/router.js';
import { FileStore } from '../../../storage/file-store.js';
import { ProjectStore } from '../../../storage/project-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { MemoryBackgroundRunRepository } from '../../../storage/memory/background-runs.js';
import { EventBus } from '../../../events/bus.js';
import { BackgroundRunService } from '../../background/service.js';
import type { BackgroundRunLimits } from '../../background/types.js';
import { deriveSubagentPermission } from '../../permission/derive.js';
import { PermissionEvaluator } from '../../permission/evaluator.js';
import * as facade from '../task.js';
import { taskTool } from './tool.js';
import { runSubagent, SUBAGENT_MAX_ATTEMPTS, SUBAGENT_RETRY_DELAYS_MS } from './run-cycle.js';
import {
  buildSubagentUnavailableToolsSection,
  messageToLLMMessage,
  resolveSubagentPrompt,
} from './prompt.js';
// ADR-155 п. 5: обратный поиск ребёнка по id своего tool-вызова.
import { findChildSessionByCallId, publishMessageAdded } from './child-session.js';
import { ToolRegistry } from '../registry.js';
import { stubContextFiles } from '../../../test-helpers/storage-stubs.js';
import { LLM_MAX_ATTEMPTS, LLM_RETRY_DELAYS_MS } from '../../llm-error.js';
import type { TaskExtra } from './types.js';

// ─── Dummy-креды для проверок маскирования (F-1 аудита 0.13.11) ──────────────
// Значения собираются в **рантайме** из частей: цельного литерала ключа/пароля в
// исходнике нет, поэтому secret-scan не находит здесь «секрет». Проверяемое
// поведение то же — в тексте отказа (`providerErrorText`) этих значений быть не
// должно; форма предъявленного (`key=…`, `secret …`, `api_key: …`, URL/DSN с
// паролем) в отказе сохраняется и закрывается эвристиками `redactAuditCommand`.

/** Ключ в форме `<prefix>-live-<тело>`; тело задаёт вызывающий. */
const dummyApiKey = (body: string): string => ['sk', 'live', body].join('-');
/** `scheme://user:password@rest` — URL/DSN с кредами. */
const dummyCredsUrl = (scheme: string, user: string, password: string, rest: string): string =>
  [scheme, ':', '//', user, ':', password, '@', rest].join('');

/** Пароль в URL (dummy-фикстура). */
const DUMMY_URL_PASSWORD = ['p4ss', 'w0rd'].join('');
/** Пароль DSN (dummy-фикстура). */
const DUMMY_DSN_PASSWORD = ['s3cr3t', 'pg'].join('-');
/** `https://user:<dummy>@registry.invalid/v1` — URL с кредами. */
const CREDS_URL = dummyCredsUrl('https', 'user', DUMMY_URL_PASSWORD, 'registry.invalid/v1');
/** `postgres://synth:<dummy>@db.invalid:5432/synth` — DSN с паролем. */
const CREDS_DSN = dummyCredsUrl('postgres', 'synth', DUMMY_DSN_PASSWORD, 'db.invalid:5432/synth');

/** Ключ провайдера родителя — маскируется явным списком секретов. */
const PARENT_API_KEY = dummyApiKey('PARENT-KEY');
/** Значение после `key=` в тексте исключения — закрывается эвристикой. */
const ASSIGNED_KEY_SECRET = dummyApiKey('X');
/** Значение после слова `secret` — тоже только эвристикой. */
const WORD_SECRET = dummyApiKey('Y');
/** Ключ из конфига реестра (известен тулу — маскируется явно). */
const REGISTRY_API_KEY = dummyApiKey('SECRET123');
/** Ключ из конфига реестра на пути продолжения ребёнка. */
const KNOWN_REGISTRY_API_KEY = dummyApiKey('KNOWN');
/** Неизвестное тулу значение после `api_key:` в тексте исключения. */
const UNKNOWN_API_KEY = dummyApiKey('AAA');

function makeAgentRegistry(
  subagents: string[] = ['explore'],
  agentTemperature?: number,
  agentOverrides: Record<string, unknown> = {},
): AgentRegistry {
  return {
    get: (id: string) => (subagents.includes(id)
      ? {
          id,
          agentMode: ['subagent'],
          maxSteps: 2,
          ...(agentTemperature !== undefined ? { temperature: agentTemperature } : {}),
          ...agentOverrides,
        }
      : undefined),
    getSubagents: () => subagents.map((id) => ({ id })),
    getToolsForAgent: () => [],
  } as unknown as AgentRegistry;
}

function makeProvider(content = 'mock response') {
  const chatAsync = vi.fn(() => (async function* () {
    yield { isFinal: true, content, toolCalls: [] };
  })());
  return {
    provider: { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider,
    chatAsync,
  };
}

/**
 * Провайдер с пошаговым сценарием: `contents[i]` — ответ i-го вызова (последний
 * повторяется). Нужен, чтобы отличить первый проход прогона от прохода
 * дренажа очереди (ADR-149).
 */
function makeScriptedProvider(contents: string[]) {
  let calls = 0;
  const chatAsync = vi.fn(() => {
    const content = contents[Math.min(calls, contents.length - 1)] ?? '';
    calls += 1;
    return (async function* () {
      yield { isFinal: true, content, toolCalls: [] };
    })();
  });
  return {
    provider: { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider,
    chatAsync,
    calls: () => calls,
  };
}

function makeCtx(extra: Partial<TaskExtra>, sessionId = 'parent-1', projectId?: string): ToolContext {
  return {
    sessionId,
    messageId: 'm1',
    ...(projectId ? { projectId } : {}),
    abortSignal: new AbortController().signal,
    workingDir: '/tmp',
    extra: extra as unknown as Record<string, unknown>,
  };
}

describe('task.ts — фасад сохраняет публичный контракт (ADR-095, шаг 5)', () => {
  it('реэкспортирует те же функции/константы, что и модули (импортёры task-resume/index не ломаются)', () => {
    expect(facade.taskTool).toBe(taskTool);
    expect(facade.runSubagent).toBe(runSubagent);
    expect(facade.buildSubagentUnavailableToolsSection).toBe(buildSubagentUnavailableToolsSection);
    expect(facade.messageToLLMMessage).toBe(messageToLLMMessage);
    expect(facade.resolveSubagentPrompt).toBe(resolveSubagentPrompt);
    expect(facade.publishMessageAdded).toBe(publishMessageAdded);
  });

  it('SUBAGENT_MAX_ATTEMPTS / SUBAGENT_RETRY_DELAYS_MS остаются единой LLM-политикой', () => {
    expect(facade.SUBAGENT_MAX_ATTEMPTS).toBe(LLM_MAX_ATTEMPTS);
    expect(facade.SUBAGENT_RETRY_DELAYS_MS).toEqual(LLM_RETRY_DELAYS_MS);
    expect(SUBAGENT_MAX_ATTEMPTS).toBe(3);
    expect(SUBAGENT_RETRY_DELAYS_MS).toEqual([5000, 15000, 30000]);
  });
});

describe('task/tool.ts — определение и ранние отказы', () => {
  it('определение тула: имя, capability TASK, параметры-схема', () => {
    expect(taskTool.name).toBe('task');
    expect(taskTool.capabilities).toContain(ToolCapability.TASK);
    expect(taskTool.parameters.safeParse({ description: 'd', prompt: 'p', subagent_type: 'explore' }).success).toBe(true);
  });

  it('невалидные аргументы → isError с tool.args_error', async () => {
    const result = await taskTool.execute(
      { description: 'd', prompt: 'p', subagent_type: 'explore', context_mode: 'bad' },
      makeCtx({}),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('task');
    expect(result.metadata!.i18n).toBeDefined();
  });

  it('нет provider/agentRegistry → task.deps_unavailable', async () => {
    const result = await taskTool.execute(
      { description: 'd', prompt: 'p', subagent_type: 'explore' },
      makeCtx({}),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('provider or agent registry unavailable');
  });

  it('неизвестный subagent_type → task.subagent_not_found со списком доступных', async () => {
    const { provider } = makeProvider();
    const result = await taskTool.execute(
      { description: 'd', prompt: 'p', subagent_type: 'nope' },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(['explore']) }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('"nope"');
    expect(result.content).toContain('explore');
  });

  it('агент без класса subagent → task.subagent_not_allowed', async () => {
    const { provider } = makeProvider();
    const registry = {
      get: () => ({ id: 'main', agentMode: ['primary'] }),
      getSubagents: () => [],
      getToolsForAgent: () => [],
    } as unknown as AgentRegistry;
    const result = await taskTool.execute(
      { description: 'd', prompt: 'p', subagent_type: 'main' },
      makeCtx({ provider, agentRegistry: registry }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('cannot be used as a subagent');
  });
});

describe('task/tool.ts — делегирование в prompt.ts', () => {
  let promptsDir: string;

  beforeEach(async () => {
    promptsDir = await mkdtemp(join(tmpdir(), 'synth-task-tool-'));
    await mkdir(join(promptsDir, 'subagents'), { recursive: true });
    await writeFile(join(promptsDir, 'subagents', 'explore.ru.md'), 'SUBAGENT ROLE PROMPT');
  });

  afterEach(async () => {
    await rm(promptsDir, { recursive: true, force: true });
  });

  it('системный промпт резолвится через prompt.resolveSubagentPrompt и идёт 2-м аргументом chatAsync', async () => {
    const { provider, chatAsync } = makeProvider('ok');
    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', context_mode: 'none' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        contextConfig: stubContextFiles({ systemPromptsDir: promptsDir }),
      }),
    );

    expect(result.isError).toBeFalsy();
    expect(chatAsync).toHaveBeenCalledTimes(1);
    const [messages, systemPrompt] = chatAsync.mock.calls[0] as unknown as [Array<{ role: string }>, string];
    expect(systemPrompt).toContain('SUBAGENT ROLE PROMPT');
    // ADR-070 §1.5: system-сообщения в messages нет — только user-промпт.
    expect(messages.map((m) => m.role)).toEqual(['user']);
  });

  it('skip_context_files=true: проектные инструкции не добавляются в промпт', async () => {
    const { provider, chatAsync } = makeProvider('ok');
    await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', skip_context_files: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        projectInstructions: '[PROJECT INSTRUCTIONS]\nSECRET RULES',
      }),
    );

    const [, systemPrompt] = chatAsync.mock.calls[0] as unknown as [unknown, string | undefined];
    expect(systemPrompt ?? '').not.toContain('SECRET RULES');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Поведение как в opencode: стандартный префикс prompt нового саб-агента,
// отсутствие префикса у продолжений, режимы контекста (ADR-026).
// ─────────────────────────────────────────────────────────────────────────────

// ADR-026: служебный блок саб-агента — теперь **системный** (SUBAGENT.{ru,en}.md),
// а не префикс user-сообщения. В тестах — заглушка порта файлов контекста.
const SUBAGENT_NOTICE_RU = '[SUBAGENT]\n\nТы — сабагент, запущенный другой сессией.';
const SUBAGENT_NOTICE_EN = '[SUBAGENT]\n\nYou are a subagent spawned by another session.';
const LEGACY_PREFIX = 'You are a subagent spawned by another session.';

function makeSubagentContextConfig() {
  return stubContextFiles({
    getSubagentNotice: (language?: string) => (language === 'en' ? SUBAGENT_NOTICE_EN : SUBAGENT_NOTICE_RU),
  });
}

describe('task/tool.ts — системный блок саб-агента и режимы контекста (ADR-026)', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  function textMsg(content: string, role: MessageRole = MessageRole.USER): Message {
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

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-prefix-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    parent = await sessionManager.createSession({ title: 'P' });
    // 5 сообщений: `last_n` с границей 2 копирует историю до контрольной точки.
    for (let i = 0; i < 5; i++) {
      await sessionManager.addMessage(
        parent.id,
        textMsg(`msg ${i}`, i % 2 === 0 ? MessageRole.USER : MessageRole.ASSISTANT),
      );
    }
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('новый дочерний прогон: [SUBAGENT] в system prompt, user-сообщение — без префикса', async () => {
    const { provider, chatAsync } = makeProvider('ok');
    const result = await taskTool.execute(
      { description: 'd', prompt: 'do the work', subagent_type: 'explore', context_mode: 'none' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeSubagentContextConfig(),
        // Язык родителя → английский вариант системного блока.
        parentSessionSettings: { language: 'en' } as SessionSettings,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const [messages, systemPrompt] = chatAsync.mock.calls[0] as unknown as [
      Array<{ role: string; content: string }>,
      string,
    ];
    expect(messages).toHaveLength(1);
    // user-сообщение — исходный prompt, служебного блока в нём нет
    expect(messages[0]!.content).toBe('do the work');
    expect(messages[0]!.content).not.toContain(LEGACY_PREFIX);
    // системный блок — в system prompt (второй аргумент chatAsync)
    expect(systemPrompt).toContain('[SUBAGENT]');
    expect(systemPrompt).toContain('subagent spawned');

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    const userMessages = child.messages.filter((m) => m.role === MessageRole.USER);
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.content).toBe('do the work');
    // В сохранённой истории служебного блока нет вообще
    expect(child.messages.every((m) => !m.content.includes('[SUBAGENT]'))).toBe(true);
  });

  it('продолжение task_id: системный блок [SUBAGENT] не добавляется', async () => {
    const { provider, chatAsync } = makeProvider('resumed');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'continue', subagent_type: 'explore', task_id: child.id },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeSubagentContextConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const [messages, systemPrompt] = chatAsync.mock.calls[0] as unknown as [
      Array<{ content: string }>,
      string,
    ];
    expect(systemPrompt ?? '').not.toContain('[SUBAGENT]');
    expect(messages.every((m) => !m.content.startsWith(LEGACY_PREFIX))).toBe(true);

    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.messages.every((m) => !m.content.startsWith(LEGACY_PREFIX))).toBe(true);
  });

  it('summary: сжатие уходит в [PARENT SUMMARY], в истории ребёнка нет SUMMARY', async () => {
    const { provider, chatAsync } = makeProvider('ok');
    const summarize = vi.fn(async () => textMsg('compressed history', MessageRole.SUMMARY));

    const result = await taskTool.execute(
      { description: 'd', prompt: 'do the work', subagent_type: 'explore', context_mode: 'summary' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeSubagentContextConfig(),
        contextOptimizer: { summarize } as never,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(summarize).toHaveBeenCalledTimes(1);

    const [, systemPrompt] = chatAsync.mock.calls[0] as unknown as [Array<{ content: string }>, string];
    expect(systemPrompt).toContain('[PARENT SUMMARY]');
    expect(systemPrompt).toContain('compressed history');
    expect(systemPrompt).toContain('[SUBAGENT]');

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.messages.filter((m) => m.role === MessageRole.SUMMARY)).toHaveLength(0);
    // Унаследованные сообщения отключены, user-промпт нового прогона — без служебного блока.
    const own = child.messages.filter((m) => !m.disabled && m.role === MessageRole.USER);
    expect(own).toHaveLength(1);
    expect(own[0]!.content).toBe('do the work');
  });

  it.each(['inherit', 'last_n'] as const)(
    '%s: история родителя копируется (без отключённых), [SUBAGENT] — в system prompt',
    async (mode) => {
      const { provider, chatAsync } = makeProvider('ok');
      const result = await taskTool.execute(
        {
          description: 'd',
          prompt: 'do the work',
          subagent_type: 'explore',
          context_mode: mode,
          ...(mode === 'last_n' ? { context_count: 2 } : {}),
        },
        makeCtx({
          provider,
          agentRegistry: makeAgentRegistry(),
          sessionManager,
          sessionId: parent.id,
          contextConfig: makeSubagentContextConfig(),
        }, parent.id),
      );

      expect(result.isError).toBeFalsy();
      const [messages, systemPrompt] = chatAsync.mock.calls[0] as unknown as [
        Array<{ role: string; content: string }>,
        string,
      ];
      const history = messages.slice(0, -1).map((m) => m.content);
      // inherit — вся история (5), last_n(2) — до контрольной точки (4).
      expect(history).toEqual(
        mode === 'inherit'
          ? ['msg 0', 'msg 1', 'msg 2', 'msg 3', 'msg 4']
          : ['msg 0', 'msg 1', 'msg 2', 'msg 3'],
      );
      // Последнее user-сообщение — исходный prompt без префикса.
      expect(messages.at(-1)!.content).toBe('do the work');
      expect(systemPrompt).toContain('[SUBAGENT]');
    },
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Фоновые саб-агенты (PROP-096) — тул `task` с `background: true` и
// продолжение ребёнка через `task_id`.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Провайдер с «воротами»: LLM-вызов висит, пока тест не отпустит его.
 * Нужен, чтобы доказать, что фоновый запуск **не блокирует** родительский ход:
 * тул возвращается, пока прогон ещё идёт.
 */
function gatedProvider() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const chatAsync = vi.fn(() => (async function* () {
    await gate;
    yield { isFinal: true, content: 'background done', toolCalls: [] };
  })());
  const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;
  return { provider, chatAsync, release: () => release() };
}

/**
 * Провайдер, который первым вызовом просит тул, вторым — отвечает текстом.
 * Нужен, чтобы проверить permission-слой саб-агента (deny по правилам ребёнка).
 */
function toolCallingProvider(toolName: string, args: Record<string, unknown> = {}) {
  let calls = 0;
  const chatAsync = vi.fn(() => {
    const idx = calls++;
    return (async function* () {
      if (idx === 0) {
        yield {
          isFinal: true,
          content: '',
          toolCalls: [{ id: 'c1', function: { name: toolName, arguments: JSON.stringify(args) } }],
        };
        return;
      }
      yield { isFinal: true, content: 'done', toolCalls: [] };
    })();
  });
  const provider = { model: 'test-model', name: 'test-provider', chatAsync } as unknown as BaseProvider;
  return { provider, chatAsync };
}

/** Реестр тулов с одним счётчиком вызовов (для проверки «тул не исполнился»). */
function makeToolRegistry(toolName: string) {
  const registry = new ToolRegistry();
  const counters: Record<string, number> = {};
  registry.register({
    name: toolName,
    description: toolName,
    parameters: z.object({}).passthrough(),
    capabilities: [],
    execute: async () => {
      counters[toolName] = (counters[toolName] ?? 0) + 1;
      return { content: `${toolName} ok` };
    },
  } as unknown as ToolDefinition);
  return { registry, counters };
}

describe('task/tool.ts — фоновый саб-агент (PROP-096)', () => {
  let bgDir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  beforeEach(async () => {
    bgDir = await mkdtemp(join(tmpdir(), 'synth-task-background-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: bgDir }));
    parent = await sessionManager.createSession({ title: 'P' });
  });

  afterEach(async () => {
    // maxRetries: фоновый прогон может дописывать файлы сессии уже после
    // теста — удаляем каталог с повторами (ENOTEMPTY).
    await rm(bgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** Реальный сервис реестра фоновых прогонов на memory-порте. */
  function makeBackgroundService(limits?: Partial<BackgroundRunLimits>) {
    const repository = new MemoryBackgroundRunRepository();
    const eventBus = new EventBus();
    const notifications: Message[] = [];
    let counter = 0;
    const service = new BackgroundRunService({
      repository,
      eventBus,
      limits: {
        maxSubagentsPerSession: 0,
        maxProcessesPerSession: 0,
        maxRunsPerSession: 0,
        ...(limits ?? {}),
      },
      generateId: () => `id-${++counter}`,
      onNotifyParent: (_sessionId: string, message: Message) => {
        notifications.push(message);
      },
    });
    return { repository, eventBus, service, notifications };
  }

  it('background=true: тул возвращается сразу, прогон идёт в фоне (status=running)', async () => {
    const { provider, chatAsync, release } = gatedProvider();
    const { service, notifications } = makeBackgroundService();
    const registerCancelToken = vi.fn();
    const unregisterCancelToken = vi.fn();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: true,
        registerCancelToken,
        unregisterCancelToken,
      }, parent.id),
    );

    // Родительский ход не заблокирован: ответ есть, а LLM-вызов ещё висит.
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('running in the background');
    expect(result.metadata!.status).toBe('running');
    expect(result.metadata!.background_run_id).toMatch(/^bgr_/);
    expect(result.metadata!.child_session_id).toBeTruthy();

    // Фоновый прогон стартовал, но ещё не завершён (провайдер на «воротах»).
    await vi.waitFor(() => expect(chatAsync).toHaveBeenCalledTimes(1));

    // В реестре — запись `running`.
    const runs = await service.list({ sessionId: parent.id, status: 'running' });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.childSessionId).toBe(result.metadata!.child_session_id);

    // Cancel-токен фонового прогона зарегистрирован в оркестраторе.
    expect(registerCancelToken).toHaveBeenCalledTimes(1);

    // Отпускаем прогон — он завершается, родитель получает уведомление.
    release();
    await vi.waitFor(() => expect(notifications).toHaveLength(1));
    const record = await service.get(result.metadata!.background_run_id as string);
    expect(record?.status).toBe('completed');
    expect(record?.summary).toContain('background done');
    expect(notifications[0]!.metadata?.type).toBe('background_run_result');
    expect(unregisterCancelToken).toHaveBeenCalledTimes(1);
  });

  it('лимит шагов в фоне: статус прогона `limit`, а не `completed`', async () => {
    // `maxSteps: 2` из `makeAgentRegistry`: первый шаг — обычный (вызов тула),
    // второй — шаг-лимит с отчётом. Прогон закончен, но с ограничением:
    // отдельный терминальный статус `limit`.
    const { provider } = toolCallingProvider('noop');
    const { service, notifications } = makeBackgroundService();
    const { registry } = makeToolRegistry('noop');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        permissionConfig: { rules: { '*': 'allow' }, askTimeoutMs: 30_000 },
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    await vi.waitFor(() => expect(notifications).toHaveLength(1));

    const record = await service.get(result.metadata!.background_run_id as string);
    expect(record?.status).toBe('limit');
    // Лимит — терминальный статус: чистка реестра (`prune`) его видит.
    expect(record?.summary).toContain('done');
    // Родитель видит ограничение и в уведомлении (state конверта).
    expect(notifications[0]!.metadata?.state).toBe('limit');
  });

  it('background=false (по умолчанию) — прежний синхронный путь, реестр пуст', async () => {
    const { provider, chatAsync } = makeProvider('sync answer');
    const { service } = makeBackgroundService();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: false },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<task_result>');
    expect(result.content).toContain('sync answer');
    expect(chatAsync).toHaveBeenCalledTimes(1);
    // Фоновых прогонов не заводилось.
    expect(result.metadata!.status).toBeUndefined();
    expect(result.metadata!.background_run_id).toBeUndefined();
    expect(await service.list()).toHaveLength(0);
  });

  it('backgroundEnabled=false — отказ task.background_disabled, реестр пуст', async () => {
    const { provider } = makeProvider();
    const { service } = makeBackgroundService();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: false,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('Background subagents are disabled');
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.background_disabled' });
    expect(await service.list()).toHaveLength(0);
  });

  it('фон недоступен — дочерняя сессия не создаётся, session.created не публикуется', async () => {
    const { provider, chatAsync } = makeProvider();
    const { service } = makeBackgroundService();
    const eventBus = new EventBus();
    const created: string[] = [];
    eventBus.subscribe(parent.id, (e) => {
      if (e.type === 'session.created') created.push(e.type);
    });

    const sessionsBefore = await sessionManager.listSessions();

    // 1. Фон выключен инстансом (`backgroundEnabled: false`).
    const disabled = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        eventBus,
        backgroundService: service,
        backgroundEnabled: false,
      }, parent.id),
    );

    expect(disabled.isError).toBe(true);
    expect(disabled.content).toContain('Background subagents are disabled');
    expect(disabled.metadata!.i18n).toMatchObject({ key: 'task.background_disabled' });

    // 2. Сервиса фоновых прогонов нет вовсе.
    const noService = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        eventBus,
      }, parent.id),
    );

    expect(noService.isError).toBe(true);
    expect(noService.content).toContain('Background subagents are disabled');
    expect(noService.metadata!.i18n).toMatchObject({ key: 'task.background_disabled' });

    // Дочерней сессии не появилось — «пустого» ребёнка не осталось.
    const sessionsAfter = await sessionManager.listSessions();
    expect(sessionsAfter).toHaveLength(sessionsBefore.length);
    expect(sessionsAfter.map((s) => s.id)).toEqual(sessionsBefore.map((s) => s.id));
    expect(created).toHaveLength(0);
    // Прогон не запускался — LLM не звали.
    expect(chatAsync).not.toHaveBeenCalled();
    expect(await service.list()).toHaveLength(0);
  });

  it('background=true: итоговый список todo уходит в запись реестра (metadata.todos)', async () => {
    const { provider, release } = gatedProvider();
    const { service } = makeBackgroundService();

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        background: true,
        // Стартовый список ребёнка — он же попадает в результат прогона.
        todos: [{ content: 'фоновая задача', status: 'pending', priority: 'medium' }],
      },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const runId = String(result.metadata!.background_run_id);

    release();
    await vi.waitFor(async () => {
      expect((await service.get(runId))?.status).toBe('completed');
    });

    const record = await service.get(runId);
    expect(Array.isArray(record?.metadata?.todos)).toBe(true);
    expect((record!.metadata!.todos as Array<{ content: string }>)[0]!.content).toBe('фоновая задача');
  });

  it('background=true: пустой список todo — metadata.todos не передаётся', async () => {
    const { provider, release } = gatedProvider();
    const { service } = makeBackgroundService();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    const runId = String(result.metadata!.background_run_id);
    release();
    await vi.waitFor(async () => {
      expect((await service.get(runId))?.status).toBe('completed');
    });

    const record = await service.get(runId);
    expect(record?.metadata?.todos).toBeUndefined();
  });

  it('превышен лимит фоновых саб-агентов сессии — отказ task.background_limit', async () => {
    const { provider, release } = gatedProvider();
    const { service, notifications } = makeBackgroundService({ maxSubagentsPerSession: 1 });
    const extra = {
      provider,
      agentRegistry: makeAgentRegistry(),
      sessionManager,
      sessionId: parent.id,
      backgroundService: service,
      backgroundEnabled: true,
    };

    const first = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx(extra, parent.id),
    );
    expect(first.isError).toBeFalsy();

    const second = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx(extra, parent.id),
    );
    expect(second.isError).toBe(true);
    expect(second.content).toContain('limit for this session');
    expect(second.metadata!.background_run_limit).toBe('subagents');
    expect(second.metadata!.i18n).toMatchObject({ key: 'task.background_limit' });

    // В реестре — только первый (успешный) прогон.
    expect(await service.list({ sessionId: parent.id })).toHaveLength(1);

    // Дожидаемся завершения фонового прогона (иначе он пишет в каталог после теста).
    release();
    await vi.waitFor(() => expect(notifications).toHaveLength(1));
  });
});

describe('task/tool.ts — продолжение ребёнка через task_id', () => {
  let bgDir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  beforeEach(async () => {
    bgDir = await mkdtemp(join(tmpdir(), 'synth-task-resume-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: bgDir }));
    parent = await sessionManager.createSession({ title: 'P' });
  });

  afterEach(async () => {
    await rm(bgDir, { recursive: true, force: true });
  });

  it('чужой ребёнок → task.resume_foreign_child', async () => {
    const { provider, chatAsync } = makeProvider();
    const foreign = await sessionManager.createSession({
      title: 'C',
      parentId: 'another-parent',
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: foreign.id },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('is not a subagent session of the current session');
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.resume_foreign_child' });
    expect(chatAsync).not.toHaveBeenCalled();
  });

  it('занятый ребёнок (currentStream) → сообщение доставляется (steer), прогон не запускается', async () => {
    const { provider, chatAsync } = makeProvider();
    const eventBus = new EventBus();
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    child.currentStream = {
      streamId: 'st-1',
      message: 'идёт',
      agentRole: 'explore',
      startedAt: new Date().toISOString(),
      cancelled: false,
    };
    await sessionManager.saveSession(child);

    const result = await taskTool.execute(
      { description: 'd', prompt: 'новое указание', task_id: child.id, delivery: 'steer' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        eventBus,
        sessionId: parent.id,
      }, parent.id),
    );

    // Доставка не блокирует ход родителя — тул возвращает статус.
    expect(result.isError).toBeFalsy();
    expect(result.metadata!.status).toBe('steered');
    expect(result.metadata!.child_session_id).toBe(child.id);
    expect(result.metadata!.pending_count).toBe(1);
    expect(JSON.parse(result.content)).toMatchObject({ status: 'steered', child_session_id: child.id });
    // Прогон ребёнка не запускался (родительский LLM не звали).
    expect(chatAsync).not.toHaveBeenCalled();

    // Сообщение — в очереди инъекций ребёнка с маркером `steer`.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.steerInbox).toHaveLength(1);
    expect(saved.steerInbox![0]!.content).toBe('новое указание');
    expect(saved.steerInbox![0]!.metadata?.steer).toBe(true);
  });

  it('занятый ребёнок без prompt → task.continuation_prompt_required', async () => {
    const { provider, chatAsync } = makeProvider();
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    child.currentStream = {
      streamId: 'st-1',
      message: 'идёт',
      agentRole: 'explore',
      startedAt: new Date().toISOString(),
      cancelled: false,
    };
    await sessionManager.saveSession(child);

    const result = await taskTool.execute(
      { description: 'd', task_id: child.id },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.continuation_prompt_required' });
    expect(chatAsync).not.toHaveBeenCalled();
  });

  it('свой свободный ребёнок — цикл саб-агента запускается (runSubagent)', async () => {
    const { provider, chatAsync } = makeProvider('resumed answer');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<task_result>');
    expect(result.content).toContain('resumed answer');
    expect(chatAsync).toHaveBeenCalledTimes(1);

    // В историю ребёнка добавлено продолжение с текстом (ADR-149) и ответ
    // саб-агента.
    const saved = (await sessionManager.getSession(child.id))!;
    const continuation = saved.messages.find((m) => m.metadata?.continuation === true);
    expect(continuation).toBeDefined();
    expect(continuation!.content).toBe('go');
    expect(saved.messages.some((m) => m.content.includes('resumed answer'))).toBe(true);
  });

  it('свободный ребёнок без prompt — служебный маркер resume (как раньше)', async () => {
    const { provider, chatAsync } = makeProvider('resumed answer');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', task_id: child.id },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(chatAsync).toHaveBeenCalledTimes(1);
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.messages.some((m) => m.metadata?.resume === true)).toBe(true);
    // Продолжения с текстом нет — текста не было.
    expect(saved.messages.some((m) => m.metadata?.continuation === true)).toBe(false);
  });

  it('продолжение через task_id: температура агента (клон провайдера родителя)', async () => {
    const parentProv = makeTempAwareProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', temperature: 0.6 },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], 0.15),
        sessionManager,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Прогон — на клоне с температурой агента, оригинал не мутирован.
    expect(parentProv.created.at(-1)!.temperature).toBe(0.15);
    expect(parentProv.created.at(-1)!.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.provider.temperature).toBeUndefined();
  });

  it('продолжение через task_id: у агента температуры нет → температура дочерней сессии', async () => {
    const parentProv = makeTempAwareProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', temperature: 0.6 },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(parentProv.created.at(-1)!.temperature).toBe(0.6);
    // Stored-сессия не перезаписана прогоном.
    const stored = (await sessionManager.getSession(child.id))!;
    expect(stored.settings.temperature).toBe(0.6);
  });

  it('несуществующий task_id → task.resume_session_not_found', async () => {
    const { provider } = makeProvider();
    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: 'no-such-session' },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.resume_session_not_found' });
  });

  it('task_id + todos — полная замена списка ребёнка; без todos — список сохраняется', async () => {
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    child.todos = [
      { id: 'old-1', content: 'Старая', status: 'in_progress', priority: 'high' },
    ];
    await sessionManager.saveSession(child);

    const first = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        task_id: child.id,
        todos: [
          { id: 'seed-1', content: 'Новая A' },
          { content: 'Новая B' },
        ],
      },
      makeCtx({ provider: makeProvider().provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );
    expect(first.isError).toBeFalsy();

    let saved = (await sessionManager.getSession(child.id))!;
    expect(saved.todos!.map((t) => t.content)).toEqual(['Новая A', 'Новая B']);
    expect(saved.todos![0]!.id).toBe('seed-1');
    // Дефолты — из схемы task (тот же контракт, что todo_add).
    expect(saved.todos![0]!.status).toBe('pending');
    expect(saved.todos![0]!.priority).toBe('medium');
    // Durable state-сообщение списка — в истории ребёнка.
    expect(
      saved.messages.some((m) => m.metadata?.state === true && m.metadata?.type === 'todos_updated'),
    ).toBe(true);

    // Без todos список не трогается.
    const second = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({ provider: makeProvider().provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );
    expect(second.isError).toBeFalsy();

    saved = (await sessionManager.getSession(child.id))!;
    expect(saved.todos!.map((t) => t.content)).toEqual(['Новая A', 'Новая B']);
    expect(saved.todos![0]!.id).toBe('seed-1');
  });

  it('task_id + todos: правка списка точечная (touchUpdatedAt:false), свидетель истории цел', async () => {
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    // Свидетель: реплика, добавленная до правки списка, обязана остаться.
    await sessionManager.addMessage(child.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('свидетель')],
      content: 'свидетель',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    });

    // Наблюдаем опции порта: ищем ровно ту запись, которая меняет `todos`.
    const todoWrites: Array<{ touchUpdatedAt?: boolean }> = [];
    const originalMutate = sessionManager.mutateMeta.bind(sessionManager);
    const mutateSpy = vi.spyOn(sessionManager, 'mutateMeta');
    mutateSpy.mockImplementation((async (
      sessionId: string,
      mutator: (meta: unknown) => unknown,
      opts?: { touchUpdatedAt?: boolean; shouldWrite?: (value: unknown) => boolean },
    ) => {
      const before = await sessionManager.getSession(sessionId);
      const beforeTodos = JSON.stringify(before?.todos ?? []);
      const result = await originalMutate(
        sessionId,
        mutator as never,
        opts as never,
      );
      const after = await sessionManager.getSession(sessionId);
      if (after && JSON.stringify(after.todos ?? []) !== beforeTodos) {
        todoWrites.push({ touchUpdatedAt: opts?.touchUpdatedAt });
      }
      return result;
    }) as unknown as typeof sessionManager.mutateMeta);

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        task_id: child.id,
        todos: [{ id: 'seed-1', content: 'Новая A' }],
      },
      makeCtx(
        { provider: makeProvider().provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id },
        parent.id,
      ),
    );
    mutateSpy.mockRestore();
    expect(result.isError).toBeFalsy();

    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.todos!.map((t) => t.content)).toEqual(['Новая A']);
    // Паритет: прежний `withLock`+`saveSession` время сессии ребёнка не двигал.
    expect(todoWrites).toHaveLength(1);
    expect(todoWrites[0]!.touchUpdatedAt).toBe(false);
    // Свидетель цел.
    expect(saved.messages.some((m) => m.content === 'свидетель')).toBe(true);
  });

  it('новый ребёнок: todos — стартовый список (id сохраняются, дефолты применяются)', async () => {
    const { provider } = makeProvider('done');
    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'p',
        subagent_type: 'explore',
        todos: [
          { id: 'seed-1', content: 'A' },
          { content: 'B' },
        ],
      },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    expect(child.todos!.map((t) => t.id)).toEqual(['seed-1', child.todos![1]!.id]);
    expect(child.todos![0]!.content).toBe('A');
    expect(child.todos![0]!.status).toBe('pending');
    expect(child.todos![0]!.priority).toBe('medium');
    expect(child.todos![1]!.content).toBe('B');
    expect(
      child.messages.some((m) => m.metadata?.state === true && m.metadata?.type === 'todos_updated'),
    ).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-149–§2: доставка сообщения **занятому** ребёнку (`delivery`) и
// продолжение с новыми указаниями (`prompt`, `model`/`provider`).
// ─────────────────────────────────────────────────────────────────────────────

describe('task/tool.ts — ADR-149: доставка занятому ребёнку и продолжение с указаниями', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-delivery-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    parent = await sessionManager.createSession({ title: 'P' });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** Ребёнок с идущим ходом (`currentStream`) — «занят». */
  async function makeBusyChild(): Promise<Session> {
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    child.currentStream = {
      streamId: 'st-1',
      message: 'идёт',
      agentRole: 'explore',
      startedAt: new Date().toISOString(),
      cancelled: false,
    };
    await sessionManager.saveSession(child);
    return child;
  }

  /** Реестр фоновых прогонов (memory-порт) — для проверки «занят по реестру». */
  function makeBackgroundService() {
    const repository = new MemoryBackgroundRunRepository();
    const eventBus = new EventBus();
    const service = new BackgroundRunService({
      repository,
      eventBus,
      limits: {
        maxSubagentsPerSession: 0,
        maxProcessesPerSession: 0,
        maxRunsPerSession: 0,
      },
      generateId: () => 'id-1',
      onNotifyParent: () => {},
    });
    return { service, eventBus };
  }

  it('новая задача без prompt/subagent_type → argError с указанием полей', async () => {
    const { provider, chatAsync } = makeProvider();
    const result = await taskTool.execute(
      { description: 'd' },
      makeCtx({ provider, agentRegistry: makeAgentRegistry(), sessionManager, sessionId: parent.id }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain('prompt');
    expect(result.content).toContain('subagent_type');
    expect(result.metadata!.i18n).toMatchObject({ key: 'tool.args_error' });
    expect(chatAsync).not.toHaveBeenCalled();
    // Дочерней сессии не создалось.
    expect((await sessionManager.listSessions()).filter((s) => s.parentId === parent.id)).toHaveLength(0);
  });

  it('delivery=queue: сообщение попадает в очередь ребёнка, статус queued', async () => {
    const { provider, chatAsync } = makeProvider();
    const eventBus = new EventBus();
    const child = await makeBusyChild();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'после текущего прогона', task_id: child.id, delivery: 'queue' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        eventBus,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.status).toBe('queued');
    expect(result.metadata!.child_session_id).toBe(child.id);
    expect(result.metadata!.pending_count).toBe(1);
    expect(JSON.parse(result.content)).toMatchObject({ status: 'queued', child_session_id: child.id });
    expect(chatAsync).not.toHaveBeenCalled();

    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.pendingMessages).toHaveLength(1);
    expect(saved.pendingMessages[0]!.content).toBe('после текущего прогона');
    // В очередь инъекций ничего не попало.
    expect(saved.steerInbox ?? []).toHaveLength(0);
  });

  it('delivery=steer по умолчанию: инъекция в идущий ход, статус steered', async () => {
    const { provider, chatAsync } = makeProvider();
    const eventBus = new EventBus();
    const child = await makeBusyChild();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'уточнение', task_id: child.id },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        eventBus,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.status).toBe('steered');
    expect(result.metadata!.pending_count).toBe(1);
    expect(chatAsync).not.toHaveBeenCalled();

    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.steerInbox).toHaveLength(1);
    expect(saved.steerInbox![0]!.content).toBe('уточнение');
    expect(saved.steerInbox![0]!.metadata?.steer).toBe(true);
    // В обычную очередь ничего не попало.
    expect(saved.pendingMessages ?? []).toHaveLength(0);
  });

  it('занятость по реестру фоновых прогонов (currentStream нет) — тоже доставка', async () => {
    const { provider, chatAsync } = makeProvider();
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    const { service, eventBus } = makeBackgroundService();
    await service.startSubagent({
      sessionId: parent.id,
      childSessionId: child.id,
      agentRole: 'explore',
      description: 'фоновый прогон',
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'подсказка', task_id: child.id, delivery: 'steer' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        eventBus,
        backgroundService: service,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.status).toBe('steered');
    expect(chatAsync).not.toHaveBeenCalled();
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.steerInbox).toHaveLength(1);
  });

  it('subagent_type не совпадает с агентом ребёнка → task.agent_switch_unsupported', async () => {
    const { provider, chatAsync } = makeProvider();
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, subagent_type: 'fixer' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore', 'fixer']),
        sessionManager,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.agent_switch_unsupported' });
    expect(result.content).toContain('explore');
    expect(result.content).toContain('fixer');
    expect(chatAsync).not.toHaveBeenCalled();
  });

  it('subagent_type совпадает с агентом ребёнка — продолжение идёт', async () => {
    const { provider, chatAsync } = makeProvider('ok');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, subagent_type: 'explore' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(chatAsync).toHaveBeenCalledTimes(1);
  });

  it('свободный ребёнок + model/provider: настройки обновлены, прогон на новой паре', async () => {
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const newProv = makeNamedProvider('new-prov', 'new-model');
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'new-prov' ? newProv.provider : null),
    });
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        task_id: child.id,
        provider: 'new-prov',
        model: 'new-model',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        modelRouter: router,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Настройки ребёнка переключены на новую пару.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.settings.provider).toBe('new-prov');
    expect(saved.settings.model).toBe('new-model');
    // Прогон идёт на новой паре, а не на родительской.
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'new-prov',
      modelName: 'new-model',
    }), undefined);
    expect(newProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('свободный ребёнок + delivery — доставка не применяется, идёт синхронный прогон', async () => {
    const { provider, chatAsync } = makeProvider('ok');
    const eventBus = new EventBus();
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, delivery: 'steer' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        eventBus,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.status).toBeUndefined();
    expect(chatAsync).toHaveBeenCalledTimes(1);
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.steerInbox ?? []).toHaveLength(0);
    expect(saved.pendingMessages ?? []).toHaveLength(0);
  });

  it('свободный ребёнок + prompt: сообщение из очереди уходит в историю, ребёнок делает второй проход (ADR-149)', async () => {
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    // Сообщение, доставленное занятому ребёнку (`delivery: 'queue'`), лежит в
    // его обычной очереди: после прогона ребёнок обязан его подхватить сам.
    await sessionManager.addPendingMessage(child.id, {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('уточнение из очереди')],
      content: 'уточнение из очереди',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
    });

    const { provider, chatAsync } = makeScriptedProvider(['первый проход', 'второй проход']);

    const result = await taskTool.execute(
      { description: 'd', prompt: 'продолжай', task_id: child.id },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Ровно два вызова LLM: прогон + один проход дренажа очереди.
    expect(chatAsync).toHaveBeenCalledTimes(2);
    // Итог tool_result — от второго прохода.
    expect(result.content).toContain('второй проход');
    expect(result.content).not.toContain('первый проход');

    // Доставленное сообщение перенесено в историю ребёнка, очередь пуста.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.pendingMessages ?? []).toHaveLength(0);
    const delivered = saved.messages.find(
      (m) => m.role === MessageRole.USER && m.content === 'уточнение из очереди',
    );
    expect(delivered).toBeDefined();
    expect(delivered!.seq).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-149: `background: true` вместе с `task_id` — «продолжить, но не
// ждать». Свободный ребёнок уходит в фоновый прогон: запись в реестре,
// `{status:'running'}`, родительский ход не блокируется, итог — уведомлением.
// ─────────────────────────────────────────────────────────────────────────────

describe('task/tool.ts — ADR-149: продолжение ребёнка в фоне (background + task_id)', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-bg-continue-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    parent = await sessionManager.createSession({ title: 'P' });
  });

  afterEach(async () => {
    // Фоновый прогон может дописывать файлы сессии уже после теста.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  /** Реестр фоновых прогонов (memory-порт) + сбор уведомлений родителю. */
  function makeBackgroundService() {
    const repository = new MemoryBackgroundRunRepository();
    const eventBus = new EventBus();
    const notifications: Message[] = [];
    let counter = 0;
    const service = new BackgroundRunService({
      repository,
      eventBus,
      limits: {
        maxSubagentsPerSession: 0,
        maxProcessesPerSession: 0,
        maxRunsPerSession: 0,
      },
      generateId: () => `id-${++counter}`,
      onNotifyParent: (_sessionId: string, message: Message) => {
        notifications.push(message);
      },
    });
    return { service, notifications };
  }

  /** Свободный ребёнок агента `explore`. */
  async function makeChild(settings: Partial<SessionSettings> = {}): Promise<Session> {
    return await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', ...settings },
    });
  }

  it('свободный ребёнок + background=true — фоновый прогон продолжения, родитель не ждёт', async () => {
    const { provider, chatAsync, release } = gatedProvider();
    const { service, notifications } = makeBackgroundService();
    const startSubagent = vi.spyOn(service, 'startSubagent');
    const child = await makeChild();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'продолжи в фоне', task_id: child.id, background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    // Родительский ход не заблокирован: ответ есть, а LLM-вызов ещё висит.
    expect(result.isError).toBeFalsy();
    expect(result.metadata!.status).toBe('running');
    expect(result.metadata!.background_run_id).toBeTruthy();
    expect(result.metadata!.child_session_id).toBe(child.id);

    // Реестр — фоновой прогон **ребёнка** с его агентом (агент не переключается).
    expect(startSubagent).toHaveBeenCalledTimes(1);
    expect(startSubagent.mock.calls[0]![0]).toMatchObject({
      sessionId: parent.id,
      childSessionId: child.id,
      agentRole: 'explore',
    });

    // Фоновый прогон пошёл, но ещё не завершён (провайдер на «воротах»).
    await vi.waitFor(() => expect(chatAsync).toHaveBeenCalledTimes(1));

    // Продолжение с текстом — обычное user-сообщение в истории ребёнка.
    const saved = (await sessionManager.getSession(child.id))!;
    const continuation = saved.messages.find((m) => m.metadata?.continuation === true);
    expect(continuation).toBeDefined();
    expect(continuation!.content).toBe('продолжи в фоне');

    // Отпускаем прогон — он завершается, родитель получает уведомление.
    release();
    await vi.waitFor(() => expect(notifications).toHaveLength(1));
    const record = await service.get(result.metadata!.background_run_id as string);
    expect(record?.status).toBe('completed');
  });

  it('фоновый прогон несёт projectId сессии-владельца (проектная выборка панели)', async () => {
    const { provider, release } = gatedProvider();
    const { service } = makeBackgroundService();
    const startSubagent = vi.spyOn(service, 'startSubagent');

    // Сессия в проекте: без `projectId` в записи реестра сервер не отдаёт её
    // в выборке проекта (`GET /processes?projectId=…`), и карточка в панели
    // «Процессы» висела бы до перезагрузки страницы.
    const projectStore = new ProjectStore({ dataDir: dir });
    const project = projectStore.create('P1', 'local');
    await projectStore.save(project);
    const projectParent = await sessionManager.createSession({
      title: 'PP',
      projectId: project.id,
    });
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: projectParent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });

    // Контекст вызова как у оркестратора: он кладёт проект сессии в каждый
    // контекст тула (`orchestrator.ts` — `...(session.projectId ? { projectId } : {})`),
    // а `makeCtx` этого поля не заполняет (хелпер общий для остальных тестов).
    const ctx = {
      ...makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: projectParent.id,
        backgroundService: service,
        backgroundEnabled: true,
      }, projectParent.id),
      projectId: project.id,
    };

    const result = await taskTool.execute(
      { description: 'd', prompt: 'в фоне', task_id: child.id, background: true },
      ctx,
    );
    expect(result.isError).toBeFalsy();

    expect(startSubagent).toHaveBeenCalledTimes(1);
    expect(startSubagent.mock.calls[0]![0]).toMatchObject({
      sessionId: projectParent.id,
      childSessionId: child.id,
      projectId: project.id,
    });
    const record = await service.get(result.metadata!.background_run_id as string);
    expect(record?.projectId).toBe(project.id);
    expect(await service.list({ projectId: project.id })).toHaveLength(1);

    release();
  });

  it('фон недоступен (выключен или сервиса нет) + task_id + background=true — task.background_disabled, прогон не запускается', async () => {
    const { provider, chatAsync } = makeProvider();
    const { service } = makeBackgroundService();
    const startSubagent = vi.spyOn(service, 'startSubagent');
    const child = await makeChild();

    // 1. Фон выключен инстансом (`backgroundEnabled: false`).
    const disabled = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        backgroundService: service,
        backgroundEnabled: false,
      }, parent.id),
    );

    expect(disabled.isError).toBe(true);
    expect(disabled.content).toContain('Background subagents are disabled');
    expect(disabled.metadata!.i18n).toMatchObject({ key: 'task.background_disabled' });

    // 2. Сервиса фоновых прогонов нет вовсе.
    const noService = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
      }, parent.id),
    );

    expect(noService.isError).toBe(true);
    expect(noService.content).toContain('Background subagents are disabled');
    expect(noService.metadata!.i18n).toMatchObject({ key: 'task.background_disabled' });

    // Прогон не запускался: ни записи в реестре, ни LLM-вызова.
    expect(startSubagent).not.toHaveBeenCalled();
    expect(chatAsync).not.toHaveBeenCalled();
    expect(await service.list()).toHaveLength(0);
  });

  it('фоновое продолжение: правила прав **ребёнка**, а не родителя', async () => {
    const { provider } = toolCallingProvider('noop');
    const { service, notifications } = makeBackgroundService();
    const { registry, counters } = makeToolRegistry('noop');
    // У ребёнка тул запрещён; у родителя (в extra) — разрешён.
    const child = await makeChild({ permission: { rules: { '*': 'allow', noop: 'deny' }, askTimeoutMs: 30_000 } });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        toolRegistry: registry,
        permissionConfig: { rules: { '*': 'allow' }, askTimeoutMs: 30_000 },
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    await vi.waitFor(() => expect(notifications).toHaveLength(1));

    // Тул ребёнка запрещён его правилами — вызов не исполнился.
    expect(counters.noop).toBeUndefined();
    const saved = (await sessionManager.getSession(child.id))!;
    const toolMsg = saved.messages.find((m) => m.role === MessageRole.TOOL);
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.content).toContain('Permission denied');
  });
});

describe('task/tool.ts — саб-агент не может запускать фоновых детей', () => {
  it('deriveSubagentPermission даёт rules.task=deny — вызов task (в т.ч. background) запрещён', () => {
    const derived = deriveSubagentPermission({ rules: { '*': 'allow' }, askTimeoutMs: 30_000 });
    expect(derived.rules.task).toBe('deny');

    const decision = new PermissionEvaluator(derived).check({
      toolName: 'task',
      params: { description: 'd', prompt: 'p', subagent_type: 'explore', background: true },
      workingDir: '/tmp',
      capabilities: [ToolCapability.TASK],
    });
    expect(decision.action).toBe('deny');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Выбор модели/провайдера саб-агента (ADR-034 Фаза 4).
//
// Явные `task({model, provider})` и дефолт `router.subagent.{model,provider}`
// должны определять провайдера **прогона**, а не только настройки дочерней
// сессии. Роутер (`modelRouter.route`) при явном выборе не зовётся.
// ─────────────────────────────────────────────────────────────────────────────

/** Провайдер с именем/моделью — чтобы отличить прогон по разным моделям. */
function makeNamedProvider(name: string, model: string, content = 'ok') {
  const chatAsync = vi.fn(() => (async function* () {
    yield { isFinal: true, content, toolCalls: [] };
  })());
  const provider = { model, name, chatAsync } as unknown as BaseProvider;
  return { provider, chatAsync };
}

/** Мок `ModelRouter`: `route()` + `getProvider()` (ADR-034). */
function makeModelRouterMock(over: {
  decision?: { providerName: string; modelName: string; strategy?: string; reason?: string };
  providerFor?: (decision: { providerName: string; modelName: string }) => BaseProvider | null;
}) {
  const route = vi.fn(async () => ({
    providerName: over.decision?.providerName ?? 'routed-prov',
    modelName: over.decision?.modelName ?? 'routed-model',
    reason: over.decision?.reason ?? 'routed',
    strategy: over.decision?.strategy ?? 'content',
  }));
  const getProvider = vi.fn((decision: { providerName: string; modelName: string }) =>
    (over.providerFor ? over.providerFor(decision) : null));
  return { route, getProvider, router: { route, getProvider } as unknown as ModelRouter };
}

/** RouterConfig-мок (секция `content` нужна для блока ROUTING в промпте). */
function makeRouterConfig(over: Partial<RouterConfig> = {}): RouterConfig {
  return {
    enabled: true,
    strategy: 'auto',
    content: {
      coding: { provider: '', model: '' },
      chat: { provider: '', model: '' },
      research: { provider: '', model: '' },
    },
    escalation: {
      enabled: false,
      fallbackProvider: '',
      fallbackModel: '',
      maxRetries: 1,
      checks: ['min_length'],
      minLength: 10,
    },
    cost: {
      enabled: false,
      cheapProvider: '',
      cheapModel: '',
      expensiveProvider: '',
      expensiveModel: '',
      maxCheapTokens: 500,
    },
    subagent: { enabled: true, model: '', provider: '' },
    ...over,
  } as RouterConfig;
}

describe('task/tool.ts — выбор модели/провайдера саб-агента (ADR-034 Фаза 4)', () => {
  let dir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-model-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const parentSettings = {
    provider: 'parent-prov',
    model: 'parent-model',
    routingEnabled: true,
  } as unknown as SessionSettings;

  it('явные model+provider: route() не вызывается, getProvider получает эту пару, прогон идёт на ней', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const explicitProv = makeNamedProvider('explicit-prov', 'explicit-model');
    const { route, getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'explicit-prov' ? explicitProv.provider : null),
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'explicit-model',
        provider: 'explicit-prov',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Роутер не звали — пара задана явно.
    expect(route).not.toHaveBeenCalled();
    // Второй аргумент — температура прогона (агента/сессии); у теста её нет.
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'explicit-prov',
      modelName: 'explicit-model',
    }), undefined);
    // Прогон идёт на явно выбранном провайдере, а не на родительском.
    expect(explicitProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(result.metadata!.routing_strategy).toBe('explicit');
    expect(result.metadata!.routing_provider).toBe('explicit-prov');
    expect(result.metadata!.routing_model).toBe('explicit-model');

    // Настройки дочерней сессии = фактическая модель прогона.
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('explicit-prov');
    expect(child.settings.model).toBe('explicit-model');
  });

  it('составной model без provider: provider/model разбирается в пару (имя модели может содержать /)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const routeraiProv = makeNamedProvider('routerai', 'google/gemini-3.1-flash-lite');
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'routerai' ? routeraiProv.provider : null),
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'routerai/google/gemini-3.1-flash-lite',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'routerai',
      modelName: 'google/gemini-3.1-flash-lite',
    }), undefined);
    expect(routeraiProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('routerai');
    expect(child.settings.model).toBe('google/gemini-3.1-flash-lite');
  });

  it('каталог моделей: неизвестная/отключённая пара → task.model_not_in_catalog со списком и list_models', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { route, getProvider, router } = makeModelRouterMock({ providerFor: () => null });
    const sessionsBefore = await sessionManager.listSessions();

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        // Составной id: провайдер + несуществующая модель.
        model: 'routerai/missing-model',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        listModels: async () => ([
          { id: 'm1', provider: 'routerai', name: 'known-model', enabled: true },
          { id: 'm2', provider: 'other', name: 'disabled-model', enabled: false },
        ]),
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.model_not_in_catalog' });
    expect(result.content).toContain('routerai/missing-model');
    // Перечень доступных пар (отключённая модель не предлагается).
    expect(result.content).toContain('routerai/known-model');
    expect(result.content).not.toContain('other/disabled-model');
    // Отсылка к каталогу.
    expect(result.content).toContain('list_models');
    // До пула провайдеров и до прогона дело не дошло.
    expect(getProvider).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    const sessionsAfter = await sessionManager.listSessions();
    expect(sessionsAfter).toHaveLength(sessionsBefore.length);
  });

  it('каталог моделей: валидная пара проходит, отключённая модель — отказ', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const routeraiProv = makeNamedProvider('routerai', 'google/gemini-3.1-flash-lite');
    const catalog = [
      { id: 'm1', provider: 'routerai', name: 'google/gemini-3.1-flash-lite', enabled: true },
      { id: 'm2', provider: 'routerai', name: 'off-model', enabled: false },
    ];
    const { router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'routerai' ? routeraiProv.provider : null),
    });

    const ok = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'routerai/google/gemini-3.1-flash-lite',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        listModels: async () => catalog,
      }, parent.id),
    );
    expect(ok.isError).toBeFalsy();
    expect(routeraiProv.chatAsync).toHaveBeenCalledTimes(1);

    const off = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'routerai/off-model',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        listModels: async () => catalog,
      }, parent.id),
    );
    expect(off.isError).toBe(true);
    expect(off.metadata!.i18n).toMatchObject({ key: 'task.model_not_in_catalog' });
    expect(off.content).toContain('routerai/off-model');
  });

  /**
   * ACL модели (`ModelConfig.access`) для пары саб-агента.
   *
   * `task` — обход ограничения, если не проверить пару до создания ребёнка:
   * ребёнок уже создан (`session.created`, строка в дереве, история), а ход
   * падает в движке. Поэтому отказ — тем же кодом (`MODEL_FORBIDDEN`) и той же
   * строкой (`router.model_forbidden`), что у HTTP-приёма и `process-setup`.
   */
  it('ACL модели: пара ребёнка недоступна → отказ MODEL_FORBIDDEN до создания ребёнка', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'routerai' ? makeNamedProvider('routerai', 'locked').provider : null),
    });
    const sessionsBefore = await sessionManager.listSessions();
    const canUseModel = vi.fn(() => ({ provider: 'routerai', model: 'locked' }));

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', model: 'routerai/locked' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        canUseModel,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.code).toBe('MODEL_FORBIDDEN');
    expect(result.metadata!.i18n).toMatchObject({ key: 'router.model_forbidden' });
    expect(result.content).toContain('routerai/locked');
    // Проверяется фактическая пара прогона (после резолва), а не сырые параметры.
    expect(canUseModel).toHaveBeenCalledWith({ provider: 'routerai', model: 'locked' });
    // До прогона и до создания ребёнка дело не дошло (провайдер пары уже
    // резолвнут — проверка стоит после резолва пары и до создания сессии).
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(await sessionManager.listSessions()).toHaveLength(sessionsBefore.length);
  });

  // ─── п.13: агент вне project.llm.allowedAgents (дефект аудита 0.14.0, F-4) ───
  // Список агентов проекта спрашивают ход (`orchestrator`) и HTTP-граница, но не
  // тул `task`: саб-агента можно было запустить агентом, исключённым из проекта.
  // Проверка стоит до создания ребёнка — иначе осталась бы «пустая» сессия.

  it('агент вне project.llm.allowedAgents → отказ AGENT_FORBIDDEN до создания ребёнка', async () => {
    const parent = await sessionManager.createSession({ title: 'P', projectId: 'proj-1' });
    const parentProv = makeProvider();
    const sessionsBefore = await sessionManager.listSessions();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        projectLlmConstraints: { allowedAgents: ['assistant'] },
      }, parent.id, 'proj-1'),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.code).toBe('AGENT_FORBIDDEN');
    // `details` отказа: какой агент и какой проект его исключили.
    expect(result.metadata!.projectId).toBe('proj-1');
    expect(result.metadata!.agent).toBe('explore');
    expect(result.metadata!.i18n).toMatchObject({ key: 'router.agent_forbidden' });
    expect(result.content).toContain('explore');
    // Ни прогона, ни ребёнка: проверка до резолва провайдера и до создания сессии.
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(await sessionManager.listSessions()).toHaveLength(sessionsBefore.length);
  });

  it('агент в списке проекта и без проекта → прогон идёт как раньше', async () => {
    // Список задан и агент в нём — проверка пропускает.
    const parent = await sessionManager.createSession({ title: 'P', projectId: 'proj-1' });
    const parentProv = makeProvider();
    const allowed = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        projectLlmConstraints: { allowedAgents: ['explore'] },
      }, parent.id),
    );
    expect(allowed.isError).toBeFalsy();

    // Ограничений нет (прогон без проекта/ограничения не заданы) — тоже пропускает.
    const parent2 = await sessionManager.createSession({ title: 'P2' });
    const noLimits = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: makeProvider().provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent2.id,
        parentSessionSettings: parentSettings,
      }, parent2.id),
    );
    expect(noLimits.isError).toBeFalsy();
  });

  it('ACL модели: пара доступна (undefined) → прогон идёт как раньше', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const routeraiProv = makeNamedProvider('routerai', 'allowed');
    const { router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'routerai' ? routeraiProv.provider : null),
    });
    const canUseModel = vi.fn(() => undefined);

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', model: 'routerai/allowed' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        canUseModel,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(canUseModel).toHaveBeenCalledWith({ provider: 'routerai', model: 'allowed' });
    expect(routeraiProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(result.metadata!.child_session_id).toBeTruthy();
  });

  it('только model (без provider): пара = провайдер родителя + заданная модель', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const explicitProv = makeNamedProvider('parent-prov', 'only-model');
    const { route, getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.modelName === 'only-model' ? explicitProv.provider : null),
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', model: 'only-model' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(route).not.toHaveBeenCalled();
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'parent-prov',
      modelName: 'only-model',
    }), undefined);
    expect(explicitProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(result.metadata!.routing_strategy).toBe('explicit');

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('parent-prov');
    expect(child.settings.model).toBe('only-model');
  });

  it('router.subagent.model/provider без явных параметров: используется конфиг-пара, route() не вызывается', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const cfgProv = makeNamedProvider('cfg-prov', 'cfg-model');
    const { route, getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'cfg-prov' ? cfgProv.provider : null),
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig({
          subagent: { enabled: true, model: 'cfg-model', provider: 'cfg-prov' },
        }),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(route).not.toHaveBeenCalled();
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'cfg-prov',
      modelName: 'cfg-model',
    }), undefined);
    expect(cfgProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(result.metadata!.routing_strategy).toBe('subagent-config');

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('cfg-prov');
    expect(child.settings.model).toBe('cfg-model');
  });

  it('router.subagent.enabled=false: конфиг-пара игнорируется, роутер ведёт себя как обычно', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { route, getProvider, router } = makeModelRouterMock({
      decision: { providerName: 'parent-prov', modelName: 'parent-model', strategy: 'default' },
      providerFor: () => parentProv.provider,
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig({
          subagent: { enabled: false, model: 'cfg-model', provider: 'cfg-prov' },
        }),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Конфиг-пара выключена — роутер решает, как и без неё.
    expect(route).toHaveBeenCalledTimes(1);
    expect(getProvider).not.toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'cfg-prov',
      modelName: 'cfg-model',
    }));
    expect(parentProv.chatAsync).toHaveBeenCalledTimes(1);
  });

  it('routing_strategy=none: route() не вызывается, провайдер — родительский', async () => {    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { route, getProvider, router } = makeModelRouterMock({
      providerFor: () => parentProv.provider,
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', routing_strategy: 'none' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(route).not.toHaveBeenCalled();
    expect(getProvider).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(result.metadata!.routing_strategy).toBeUndefined();

    // Роутинг у ребёнка выключен.
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.routingEnabled).toBe(false);
  });

  it('getProvider вернул null при явной паре → отказ task.model_unavailable (без тихого отката)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { route, getProvider, router } = makeModelRouterMock({ providerFor: () => null });

    const sessionsBefore = await sessionManager.listSessions();

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'missing-model',
        provider: 'missing-prov',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.model_unavailable' });
    expect(result.content).toContain('missing-prov');
    expect(result.content).toContain('missing-model');
    expect(route).not.toHaveBeenCalled();
    expect(getProvider).toHaveBeenCalled();
    // Прогон не пошёл на родительском провайдере.
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    // Дочерней сессии не создано.
    const sessionsAfter = await sessionManager.listSessions();
    expect(sessionsAfter).toHaveLength(sessionsBefore.length);
  });

  // ─── Резервный резолв явной пары (пул роутера → реестр провайдеров) ───
  // Живой дефект: пара с **работающей** моделью отвергалась как «провайдер не
  // настроен», потому что пул роутера отдавал `null` (роутер выключен /
  // провайдера нет в пуле) и резервного пути не было.
  it('резервный резолв: пул отдал null → провайдер собирается из реестра и прогон стартует', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const registryProv = makeNamedProvider('deepseek', 'deepseek-v4-pro');
    // Пул не знает пару — ровно как в инстансе с выключенным роутером.
    const { route, getProvider, router } = makeModelRouterMock({ providerFor: () => null });
    const providerLoader = vi.fn((name: string) => (name === 'deepseek'
      ? {
        name: 'deepseek',
        type: 'mocktaskregistry',
        baseUrl: 'https://registry.invalid/v1',
        apiKey: 'sk-registry-test',
        defaultModel: 'deepseek-flash',
      }
      : null));
    const compatibility = vi.fn((_providerName: string, _modelName: string) => ({ requireReasoning: false }));
    const create = vi.spyOn(ProviderFactory, 'create').mockReturnValue(registryProv.provider);
    const wrap = vi.fn((inner: BaseProvider) => inner);

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', provider: 'deepseek', model: 'deepseek-v4-pro' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
        resolveModelCompatibility: compatibility,
        wrapProviderWithGateway: wrap,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Пул спрошен первым (и не дал провайдера) — резервный путь второй.
    expect(getProvider).toHaveBeenCalled();
    expect(providerLoader).toHaveBeenCalledWith('deepseek');
    expect(compatibility).toHaveBeenCalledWith('deepseek', 'deepseek-v4-pro');
    expect(create).toHaveBeenCalledWith(
      'deepseek',
      expect.objectContaining({ model: 'deepseek-v4-pro', url: 'https://registry.invalid/v1' }),
      undefined,
      undefined,
      undefined,
    );
    // Инвариант 3: провайдер из реестра всё равно идёт через Gateway-обвязку.
    expect(wrap).toHaveBeenCalledWith(registryProv.provider);
    // Прогон пошёл на провайдере из реестра, а не на родительском.
    expect(registryProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
    // Фактическая пара попала и в настройки ребёнка, и в метаданные прогона.
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('deepseek');
    expect(child.settings.model).toBe('deepseek-v4-pro');
    expect(result.metadata!.routing_strategy).toBe('explicit');
  });

  it('явные provider + model с дублированным префиксом провайдера нормализуются', async () => {
    // Живой случай (2026-11-27): модель передала provider:'routerai' И
    // model:'routerai/qwen/…' → пара «routerai/routerai/qwen/…» уходила в отказ
    // task.model_not_in_catalog. Один префикс провайдера снимается при резолве.
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const registryProv = makeNamedProvider('deepseek', 'deepseek-v4-pro');
    const { getProvider, router } = makeModelRouterMock({ providerFor: () => null });
    const providerLoader = vi.fn((name: string) => (name === 'deepseek'
      ? {
        name: 'deepseek',
        type: 'mocktaskregistry',
        baseUrl: 'https://registry.invalid/v1',
        apiKey: 'sk-registry-test',
        defaultModel: 'deepseek-flash',
      }
      : null));
    const create = vi.spyOn(ProviderFactory, 'create').mockReturnValue(registryProv.provider);

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', provider: 'deepseek', model: 'deepseek/deepseek-v4-pro' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({ modelName: 'deepseek-v4-pro' }), undefined);
    expect(create).toHaveBeenCalledWith(
      'deepseek',
      expect.objectContaining({ model: 'deepseek-v4-pro' }),
      undefined,
      undefined,
      undefined,
    );
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.model).toBe('deepseek-v4-pro');
  });

  it('резервный резолв: провайдера нет в реестре → отказ task.provider_unavailable', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { router } = makeModelRouterMock({ providerFor: () => null });
    const providerLoader = vi.fn(() => null);
    const create = vi.spyOn(ProviderFactory, 'create');
    const sessionsBefore = await sessionManager.listSessions();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', provider: 'deepseek', model: 'deepseek-v4-pro' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_unavailable' });
    // Текст называет именно провайдера (реестр), а не «модель неизвестна».
    expect(result.content).toContain('deepseek');
    expect(result.content).toContain('registry');
    // Создавать нечего: провайдера в реестре нет.
    expect(create).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    const sessionsAfter = await sessionManager.listSessions();
    expect(sessionsAfter).toHaveLength(sessionsBefore.length);
  });

  it('резервный резолв: загрузчик провайдеров бросил → причина без секретов', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    // Ключ провайдера родителя — единственный известный тулу секрет на этом
    // пути (конфиг запрошенного провайдера прочитать не удалось).
    (parentProv.provider as unknown as { apiKey: string }).apiKey = PARENT_API_KEY;
    const { router } = makeModelRouterMock({ providerFor: () => null });
    const providerLoader = vi.fn(() => {
      throw new Error(
        // `key=…`/`secret …`/пароль в URL закрывают эвристики маскирования,
        // а «голое» значение ключа родителя — только явный список секретов.
        `registry read failed: key=${ASSIGNED_KEY_SECRET}; provider rejected ${PARENT_API_KEY}; `
        + `secret ${WORD_SECRET}; url ${CREDS_URL}`,
      );
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        provider: 'sber',
        model: 'GigaChat/GigaChat-2-Max',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_create_failed' });
    // Сбой чтения назван, а не выдан за «провайдера нет в реестре».
    expect(providerLoader).toHaveBeenCalledWith('sber');
    expect(result.content).toContain('registry read failed');
    // Ни известный секрет (ключ провайдера родителя), ни незнакомые значения
    // (`key=…`, `secret …`, пароль в URL) в контент отказа не попадают.
    expect(result.content).not.toContain(ASSIGNED_KEY_SECRET);
    expect(result.content).not.toContain(PARENT_API_KEY);
    expect(result.content).not.toContain(WORD_SECRET);
    expect(result.content).not.toContain(DUMMY_URL_PASSWORD);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('резервный резолв: ProviderFactory.create бросил → task.provider_create_failed с причиной без секретов', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { router } = makeModelRouterMock({ providerFor: () => null });
    const providerLoader = vi.fn((name: string) => (name === 'sber'
      ? {
        name: 'sber',
        type: 'sber',
        // URL с кредами и ключ — не должны попасть в текст отказа.
        baseUrl: CREDS_URL,
        apiKey: REGISTRY_API_KEY,
        defaultModel: '',
      }
      : null));
    vi.spyOn(ProviderFactory, 'create').mockImplementation(() => {
      throw new Error(
        `Неизвестный тип провайдера: sber; key=${REGISTRY_API_KEY}; url ${CREDS_URL}`,
      );
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        provider: 'sber',
        model: 'GigaChat/GigaChat-2-Max',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_create_failed' });
    // Причина создания названа.
    expect(result.content).toContain('Неизвестный тип провайдера');
    expect(result.content).toContain('sber');
    expect(result.content).toContain('GigaChat/GigaChat-2-Max');
    // Ключ и пароль в URL замаскированы.
    expect(result.content).not.toContain(REGISTRY_API_KEY);
    expect(result.content).not.toContain(DUMMY_URL_PASSWORD);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('резервный резолв: загрузчик бросил с `api_key: …` и DSN с паролем → в отказе только маска', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { router } = makeModelRouterMock({ providerFor: () => null });
    // Две формы, которые ловятся только эвристиками маскирования (значение
    // неизвестно тулу: конфиг запрошенного провайдера не прочитан).
    const providerLoader = vi.fn(() => {
      throw new Error(
        `registry read failed: api_key: ${UNKNOWN_API_KEY}; dsn ${CREDS_DSN}`,
      );
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', provider: 'sber', model: 'm' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_create_failed' });
    // Причина названа, форма сохранена (журнал/отказ отвечают «что было предъявлено»).
    expect(result.content).toContain('registry read failed');
    expect(result.content).toContain('api_key:');
    expect(result.content).toContain('postgres://synth:');
    // Ни ключа, ни пароля DSN в контенте отказа нет (он виден модели и в UI).
    expect(result.content).not.toContain(UNKNOWN_API_KEY);
    expect(result.content).not.toContain(DUMMY_DSN_PASSWORD);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('пул отдал провайдера → резервный резолв из реестра не вызывается', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const poolProv = makeNamedProvider('deepseek', 'deepseek-v4-pro');
    const { router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'deepseek' ? poolProv.provider : null),
    });
    // Задан и резервный путь: если бы он сработал, был бы отказ provider_unavailable.
    const providerLoader = vi.fn(() => null);
    const create = vi.spyOn(ProviderFactory, 'create');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', provider: 'deepseek', model: 'deepseek-v4-pro' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(providerLoader).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(poolProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  // ─── Резервный резолв при продолжении ребёнка (`task_id`) ──
  // Живой сценарий владельца: перевести ребёнка на другую пару. При выключенном
  // роутере пул не даёт ничего, поэтому без резервного пути смена пары
  // отвергалась, хотя провайдер есть в реестре.
  it('resume: смена пары при выключенном роутере → провайдер из реестра, настройки ребёнка и прогон — новые', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const newProv = makeNamedProvider('deepseek', 'deepseek-v4-pro');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });
    // Каталог знает пару (как в живом дефекте) — валидация пары пройдена,
    // ломается только резолв провайдера.
    const providerLoader = vi.fn((name: string) => (name === 'deepseek'
      ? {
        name: 'deepseek',
        type: 'mocktaskregistry',
        baseUrl: 'https://registry.invalid/v1',
        apiKey: 'sk-registry-test',
        defaultModel: 'deepseek-flash',
      }
      : null));
    const create = vi.spyOn(ProviderFactory, 'create').mockReturnValue(newProv.provider);
    const wrap = vi.fn((inner: BaseProvider) => inner);

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        task_id: child.id,
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        // Роутера нет — пул недоступен, работает только резервный путь.
        listModels: async () => [
          { id: 'm1', provider: 'deepseek', name: 'deepseek-v4-pro', enabled: true },
        ],
        providerLoader,
        wrapProviderWithGateway: wrap,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(providerLoader).toHaveBeenCalledWith('deepseek');
    expect(create).toHaveBeenCalledWith(
      'deepseek',
      expect.objectContaining({ model: 'deepseek-v4-pro', url: 'https://registry.invalid/v1' }),
      // Температуры/sampling нет ни у агента, ни у ребёнка — не задано.
      undefined,
      undefined,
      undefined,
    );
    // `maxTokens` ребёнка `0`/не задан → лимит вывода не проставляется
    // (`0` сломал бы запрос Anthropic: `max_tokens: 0`).
    const passedConfig = create.mock.calls[0]![1] as { maxTokens?: number };
    expect(passedConfig.maxTokens).toBeUndefined();
    // Инвариант 3: собранный в обход пула провайдер идёт через Gateway-обвязку.
    expect(wrap).toHaveBeenCalledWith(newProv.provider);
    // Смысл сценария: пара ребёнка реально переключена (settings), а не осталась прежней.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.settings.provider).toBe('deepseek');
    expect(saved.settings.model).toBe('deepseek-v4-pro');
    // И прогон идёт на новом провайдере, а не на родительском.
    expect(newProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('resume: провайдера нет в реестре → отказ task.provider_unavailable, настройки ребёнка не тронуты', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });
    const providerLoader = vi.fn(() => null);
    const create = vi.spyOn(ProviderFactory, 'create');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, provider: 'deepseek', model: 'deepseek-v4-pro' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_unavailable' });
    expect(result.content).toContain('deepseek');
    expect(create).not.toHaveBeenCalled();
    // Отказ — на границе: пара ребёнка осталась прежней, прогона не было.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.settings.provider).toBe('parent-prov');
    expect(saved.settings.model).toBe('parent-model');
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('resume: ProviderFactory.create бросил → task.provider_create_failed с причиной без секретов', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });
    const providerLoader = vi.fn((name: string) => (name === 'sber'
      ? {
        name: 'sber',
        type: 'sber',
        baseUrl: CREDS_URL,
        apiKey: REGISTRY_API_KEY,
        defaultModel: '',
      }
      : null));
    vi.spyOn(ProviderFactory, 'create').mockImplementation(() => {
      throw new Error(
        `Неизвестный тип провайдера: sber; key=${REGISTRY_API_KEY}; url ${CREDS_URL}`,
      );
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        task_id: child.id,
        provider: 'sber',
        model: 'GigaChat/GigaChat-2-Max',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_create_failed' });
    expect(result.content).toContain('Неизвестный тип провайдера');
    expect(result.content).toContain('GigaChat/GigaChat-2-Max');
    // Ключ и пароль в URL не попадают в текст отказа (он виден модели и в UI).
    expect(result.content).not.toContain(REGISTRY_API_KEY);
    expect(result.content).not.toContain(DUMMY_URL_PASSWORD);
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.settings.provider).toBe('parent-prov');
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('resume: create бросил с DSN и `api_key: …` → в отказе ни значения, ни пароля', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });
    const providerLoader = vi.fn((name: string) => (name === 'sber'
      ? {
        name: 'sber',
        type: 'sber',
        // Ключ в реестре — известен тулу и маскируется явным списком секретов, а
        // формы `api_key:`/DSN в тексте ошибки — только эвристиками.
        baseUrl: CREDS_DSN,
        apiKey: KNOWN_REGISTRY_API_KEY,
        defaultModel: '',
      }
      : null));
    vi.spyOn(ProviderFactory, 'create').mockImplementation(() => {
      throw new Error(
        `Неизвестный тип провайдера: sber; api_key: ${UNKNOWN_API_KEY}; dsn ${CREDS_DSN}`,
      );
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, provider: 'sber', model: 'm' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'task.provider_create_failed' });
    expect(result.content).toContain('Неизвестный тип провайдера');
    expect(result.content).not.toContain(UNKNOWN_API_KEY);
    expect(result.content).not.toContain(KNOWN_REGISTRY_API_KEY);
    expect(result.content).not.toContain(DUMMY_DSN_PASSWORD);
    // Отказ — на границе: настройки ребёнка остались прежними, прогона не было.
    const saved = (await sessionManager.getSession(child.id))!;
    expect(saved.settings.provider).toBe('parent-prov');
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('регресс: resume без смены пары (явная пара = пара ребёнка) не отвергается', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });
    const { getProvider, router } = makeModelRouterMock({ providerFor: () => null });
    const create = vi.spyOn(ProviderFactory, 'create');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id, provider: 'parent-prov', model: 'parent-model' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
      }, parent.id),
    );

    // Родительская пара — доступна всегда (провайдер уже в руках): ни против
    // пула, ни против реестра не проверяется.
    expect(result.isError).toBeFalsy();
    expect(getProvider).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).toHaveBeenCalledTimes(1);
  });

  it('регресс: resume без явной пары идёт на провайдере ребёнка (как раньше)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'parent-prov', model: 'parent-model' },
    });
    const providerLoader = vi.fn(() => null);
    const create = vi.spyOn(ProviderFactory, 'create');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', task_id: child.id },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Пары нет — ни пул, ни реестр не нужны.
    expect(providerLoader).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).toHaveBeenCalledTimes(1);
  });

  it('регрессия: блок ROUTING в промпте — только при своём выборе модели, не при родительской паре', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const prompts: string[] = [];
    const makeProv = (name: string, model: string) => ({
      model,
      name,
      chatAsync: vi.fn((_m: unknown, systemPrompt?: string) => (async function* () {
        prompts.push(systemPrompt || '');
        yield { isFinal: true, content: 'OK', toolCalls: [] };
      })()),
    });
    const explicitProv = makeProv('explicit-prov', 'explicit-model');
    const { router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'explicit-prov' ? explicitProv as unknown as BaseProvider : null),
    });

    const capture = async (params: Record<string, unknown>): Promise<string> => {
      prompts.length = 0;
      await taskTool.execute(
        { description: 'd', prompt: 'go', subagent_type: 'explore', ...params },
        makeCtx({
          provider: makeProv('parent-prov', 'parent-model') as unknown as BaseProvider,
          agentRegistry: makeAgentRegistry(),
          sessionManager,
          sessionId: parent.id,
          // Роутинг у родителя выключен (дефолт сессии).
          parentSessionSettings: {
            provider: 'parent-prov',
            model: 'parent-model',
            routingEnabled: false,
          } as unknown as SessionSettings,
          modelRouter: router,
          routerConfig: makeRouterConfig(),
        }, parent.id),
      );
      return prompts[0] ?? '';
    };

    // Родительская пара — блока роутинга в промпте нет (как и раньше).
    expect(await capture({})).not.toContain('[ROUTING]');
    // Свой выбор модели — блок роутинга объясняет доступные провайдеры.
    expect(await capture({ model: 'explicit-model', provider: 'explicit-prov' })).toContain('[ROUTING]');
  });

  it('регрессия: без явных параметров и без router.subagent — прежнее поведение (route() зовётся)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const routedProv = makeNamedProvider('routed-prov', 'routed-model');
    const { route, getProvider, router } = makeModelRouterMock({
      decision: { providerName: 'routed-prov', modelName: 'routed-model', strategy: 'content' },
      providerFor: (d) => (d.providerName === 'routed-prov' ? routedProv.provider : null),
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(route).toHaveBeenCalledTimes(1);
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'routed-prov',
      modelName: 'routed-model',
    }), undefined);
    expect(routedProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(result.metadata!.routing_strategy).toBe('content');

    // Настройки ребёнка совпадают с фактической моделью прогона.
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('routed-prov');
    expect(child.settings.model).toBe('routed-model');
  });

  /**
   * Провайдер с `withTemperature`/`withSampling` (как у `BaseProvider`):
   * клоны фиксируются по порядку, оригинал не мутируется.
   */
  function makeSamplingAwareProvider(name: string, model: string) {
    const created: Array<{
      temperature?: number;
      topP?: number;
      topK?: number;
      chatAsync: ReturnType<typeof vi.fn>;
    }> = [];
    const make = (temperature?: number, topP?: number, topK?: number): BaseProvider => {
      const chatAsync = vi.fn(() => (async function* () {
        yield { isFinal: true, content: 'ok', toolCalls: [] };
      })());
      const provider = {
        name,
        model,
        temperature,
        topP,
        topK,
        chatAsync,
        withTemperature: (next: number | undefined) => make(next, topP, topK),
        withSampling: (p: number | undefined, k: number | undefined) => make(temperature, p, k),
      } as unknown as BaseProvider;
      created.push({ temperature, topP, topK, chatAsync });
      return provider;
    };
    return { provider: make(), created };
  }

  it('provider/model агента: пара из AgentDefinition, sampling уходит в getProvider, ребёнок видит пару', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const agentProv = makeNamedProvider('agent-prov', 'agent-model');
    const { route, getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'agent-prov' ? agentProv.provider : null),
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, {
          provider: 'agent-prov',
          model: 'agent-model',
          topP: 0.8,
          topK: 40,
        }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        // Пара агента выше дефолта инстанса для саб-агентов.
        routerConfig: makeRouterConfig({
          subagent: { enabled: true, model: 'cfg-model', provider: 'cfg-prov' },
        }),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(route).not.toHaveBeenCalled();
    const call = getProvider.mock.calls[0] as unknown[];
    expect(call[0]).toMatchObject({ providerName: 'agent-prov', modelName: 'agent-model' });
    // topP/topK агента — 6-й и 7-й аргументы пула.
    expect(call[5]).toBe(0.8);
    expect(call[6]).toBe(40);
    expect(agentProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(result.metadata!.routing_strategy).toBe('agent');

    // Ребёнок видит фактическую пару прогона.
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('agent-prov');
    expect(child.settings.model).toBe('agent-model');
  });

  it('только model агента: провайдер берётся из каталога, а не от родителя', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const catalogProv = makeNamedProvider('catalog-prov', 'agent-model');
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'catalog-prov' && d.modelName === 'agent-model'
        ? catalogProv.provider
        : null),
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, { model: 'agent-model' }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        // Пара агента авторитетна: половина пары — по каталогу, не из родителя.
        listModels: async () => [
          { id: 'c1', provider: 'catalog-prov', name: 'agent-model', enabled: true },
          { id: 'c2', provider: 'parent-prov', name: 'parent-model', enabled: true },
        ],
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(getProvider.mock.calls[0]![0]).toMatchObject({
      providerName: 'catalog-prov',
      modelName: 'agent-model',
    });
    expect(catalogProv.chatAsync).toHaveBeenCalledTimes(1);
    // Родительская модель не подмешалась (её даже не спрашивали).
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(result.metadata!.routing_strategy).toBe('agent');

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('catalog-prov');
    expect(child.settings.model).toBe('agent-model');
  });

  it('только model агента без каталога → отказ router.agent_model_unknown (чужой моделью не идём)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { getProvider, router } = makeModelRouterMock({ providerFor: () => null });
    const sessionsBefore = await sessionManager.listSessions();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, { model: 'agent-model' }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    // Каталога нет — провайдер не угадывается: явный отказ, а не запуск на модели родителя.
    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'router.agent_model_unknown' });
    expect(result.content).toContain('agent-model');
    expect(getProvider).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    const sessionsAfter = await sessionManager.listSessions();
    expect(sessionsAfter).toHaveLength(sessionsBefore.length);
  });

  it('только provider агента → модель из provider.defaultModel (не из родителя)', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const agentProv = makeNamedProvider('agent-config-prov', 'agent-default');
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'agent-config-prov' ? agentProv.provider : null),
    });
    const providerLoader = vi.fn((name: string) => (name === 'agent-config-prov'
      ? {
        name: 'agent-config-prov',
        type: 'mocktaskregistry',
        baseUrl: 'https://registry.invalid/v1',
        apiKey: '',
        defaultModel: 'agent-default',
      }
      : null));

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, { provider: 'agent-config-prov' }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(getProvider.mock.calls[0]![0]).toMatchObject({
      providerName: 'agent-config-prov',
      modelName: 'agent-default',
    });
    expect(agentProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('agent-config-prov');
    expect(child.settings.model).toBe('agent-default');
  });

  it('провайдер агента не найден → отказ router.agent_provider_unknown, родительская модель не подставляется', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { getProvider, router } = makeModelRouterMock({ providerFor: () => null });
    const sessionsBefore = await sessionManager.listSessions();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, { provider: 'ghost-prov' }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        providerLoader: () => null,
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'router.agent_provider_unknown' });
    expect(result.content).toContain('ghost-prov');
    expect(getProvider).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    expect(await sessionManager.listSessions()).toHaveLength(sessionsBefore.length);
  });

  it('модель агента у нескольких провайдеров → отказ router.agent_model_ambiguous с кандидатами', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const { getProvider, router } = makeModelRouterMock({ providerFor: () => null });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, { model: 'shared-model' }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
        listModels: async () => [
          { id: 'c1', provider: 'openai', name: 'shared-model', enabled: true },
          { id: 'c2', provider: 'anthropic', name: 'shared-model', enabled: true },
        ],
      }, parent.id),
    );

    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'router.agent_model_ambiguous' });
    expect(result.content).toContain('openai, anthropic');
    expect(getProvider).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
  });

  it('явные params.model/provider приоритетнее пары агента', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const explicitProv = makeNamedProvider('explicit-prov', 'explicit-model');
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'explicit-prov' ? explicitProv.provider : null),
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'explicit-model',
        provider: 'explicit-prov',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, {
          provider: 'agent-prov',
          model: 'agent-model',
        }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(getProvider.mock.calls[0]![0]).toMatchObject({
      providerName: 'explicit-prov',
      modelName: 'explicit-model',
    });
    expect(explicitProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(result.metadata!.routing_strategy).toBe('explicit');
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.provider).toBe('explicit-prov');
    expect(child.settings.model).toBe('explicit-model');
  });

  it('пара агента совпадает с родительской: базовый провайдер (температура/sampling), пул не зовём', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeSamplingAwareProvider('parent-prov', 'parent-model');
    const { route, getProvider, router } = makeModelRouterMock({
      providerFor: () => { throw new Error('пул не должен вызываться для родительской пары'); },
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], 0.15, {
          provider: 'parent-prov',
          model: 'parent-model',
          topP: 0.8,
          topK: 40,
        }),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings,
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(getProvider).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
    const runProvider = parentProv.created.at(-1)!;
    expect(runProvider.temperature).toBe(0.15);
    expect(runProvider.topP).toBe(0.8);
    expect(runProvider.topK).toBe(40);
    expect(runProvider.chatAsync).toHaveBeenCalledTimes(1);
    // Оригинал не мутирован.
    expect(parentProv.created[0]!.temperature).toBeUndefined();
    expect(parentProv.created[0]!.topP).toBeUndefined();
  });

  it('task_id: продолжение идёт на паре агента (settings ребёнка) через пул', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const agentProv = makeNamedProvider('agent-prov', 'agent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'agent-prov', model: 'agent-model' },
    });
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'agent-prov' ? agentProv.provider : null),
    });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], undefined, { topP: 0.8, topK: 40 }),
        sessionManager,
        sessionId: parent.id,
        modelRouter: router,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const call = getProvider.mock.calls[0] as unknown[];
    expect(call[0]).toMatchObject({ providerName: 'agent-prov', modelName: 'agent-model' });
    expect(call[5]).toBe(0.8);
    expect(call[6]).toBe(40);
    expect(agentProv.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    // Stored-сессия ребёнка не переписана прогоном.
    const storedBefore = (await sessionManager.getSession(child.id))!;
    expect(storedBefore.settings.provider).toBe('agent-prov');
    expect(storedBefore.settings.model).toBe('agent-model');
  });

  it('task_id: неразрешимая пара агента → отказ router.agent_model_unknown, настройки ребёнка целы', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeNamedProvider('parent-prov', 'parent-model');
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore', provider: 'agent-prov', model: 'agent-model' },
    });
    const { getProvider, router } = makeModelRouterMock({ providerFor: () => null });

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({
        provider: parentProv.provider,
        // Пара агента — только модель, каталога нет: половина не резолвится.
        agentRegistry: makeAgentRegistry(['explore'], undefined, { model: 'ghost-model' }),
        sessionManager,
        sessionId: parent.id,
        modelRouter: router,
      }, parent.id),
    );

    // Продолжение — не повод тихо сменить модель на сохранённую у ребёнка.
    expect(result.isError).toBe(true);
    expect(result.metadata!.i18n).toMatchObject({ key: 'router.agent_model_unknown' });
    expect(getProvider).not.toHaveBeenCalled();
    expect(parentProv.chatAsync).not.toHaveBeenCalled();
    const stored = (await sessionManager.getSession(child.id))!;
    expect(stored.settings.provider).toBe('agent-prov');
    expect(stored.settings.model).toBe('agent-model');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Температура саб-агента: `agent.temperature` → `session.settings.temperature`
// родителя → дефолт модели. Одна и та же величина должна дойти и до провайдера
// прогона, и до настроек дочерней сессии (провайдеры кэшируются в пуле —
// мутировать их нельзя, только клонировать через `withTemperature`).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Провайдер с `withTemperature` (как у `BaseProvider`): клон получает новую
 * температуру, оригинал не мутируется. `created` — экземпляры по порядку:
 * последний — тот, на котором шёл прогон.
 */
function makeTempAwareProvider(name: string, model: string) {
  const created: Array<{ temperature?: number; chatAsync: ReturnType<typeof vi.fn> }> = [];
  const make = (temperature?: number): BaseProvider => {
    const chatAsync = vi.fn(() => (async function* () {
      yield { isFinal: true, content: 'ok', toolCalls: [] };
    })());
    const provider = {
      name,
      model,
      temperature,
      chatAsync,
      withTemperature: (next: number | undefined) => make(next),
    } as unknown as BaseProvider;
    created.push({ temperature, chatAsync });
    return provider;
  };
  return { provider: make(), created };
}

describe('task/tool.ts — температура саб-агента', () => {
  let dir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-temp-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const parentSettings = (temperature?: number) => ({
    provider: 'parent-prov',
    model: 'parent-model',
    routingEnabled: false,
    ...(temperature !== undefined ? { temperature } : {}),
  }) as unknown as SessionSettings;

  it('температура агента приоритетнее сессии: провайдер прогона — клон, настройки ребёнка совпадают', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeTempAwareProvider('parent-prov', 'parent-model');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], 0.2),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings(0.7),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Прогон идёт на клоне с температурой агента, оригинал не мутирован.
    expect(parentProv.created).toHaveLength(2);
    expect(parentProv.created.at(-1)!.temperature).toBe(0.2);
    expect(parentProv.created.at(-1)!.chatAsync).toHaveBeenCalledTimes(1);
    expect(parentProv.provider.temperature).toBeUndefined();

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.temperature).toBe(0.2);
  });

  it('у агента температуры нет → берётся температура родительской сессии', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeTempAwareProvider('parent-prov', 'parent-model');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings(0.45),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(parentProv.created.at(-1)!.temperature).toBe(0.45);

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.temperature).toBe(0.45);
  });

  it('ни у агента, ни у сессии температуры нет → провайдер не клонируется, в настройках ребёнка temperature нет', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeTempAwareProvider('parent-prov', 'parent-model');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore']),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Клона нет — используется родительский провайдер как есть.
    expect(parentProv.created).toHaveLength(1);
    expect(parentProv.provider.chatAsync).toHaveBeenCalledTimes(1);

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.temperature).toBeUndefined();
  });

  it('явная модель: температура агента уходит в пул провайдеров роутера', async () => {
    const parent = await sessionManager.createSession({ title: 'P' });
    const parentProv = makeTempAwareProvider('parent-prov', 'parent-model');
    const explicitProv = makeNamedProvider('explicit-prov', 'explicit-model');
    const { getProvider, router } = makeModelRouterMock({
      providerFor: (d) => (d.providerName === 'explicit-prov' ? explicitProv.provider : null),
    });

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        model: 'explicit-model',
        provider: 'explicit-prov',
      },
      makeCtx({
        provider: parentProv.provider,
        agentRegistry: makeAgentRegistry(['explore'], 0.35),
        sessionManager,
        sessionId: parent.id,
        parentSessionSettings: parentSettings(0.7),
        modelRouter: router,
        routerConfig: makeRouterConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    // Температура — второй аргумент `ModelRouter.getProvider` (её кладёт в
    // cacheKey пул, иначе агенты делили бы один экземпляр провайдера).
    expect(getProvider).toHaveBeenCalledWith(expect.objectContaining({
      providerName: 'explicit-prov',
      modelName: 'explicit-model',
    }), 0.35);
    expect(explicitProv.chatAsync).toHaveBeenCalledTimes(1);

    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.temperature).toBe(0.35);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-039: инструкция «приведи список todo в актуальное состояние» в system
// prompt саб-агента. Условие — доступный тул `todo_write` И непустой
// `session.todos` ребёнка на старте прогона.
// ─────────────────────────────────────────────────────────────────────────────

const TODO_WRITE_LLM_TOOL: ToolForLLM = {
  type: 'function',
  function: { name: 'todo_write', description: 'todo', parameters: {} },
};

const OTHER_LLM_TOOL: ToolForLLM = {
  type: 'function',
  function: { name: 'read_file', description: 'read', parameters: {} },
};

const TODO_FINALIZE_MARKER = '[TODO FINALIZE] обнови статусы и сохрани id';

function makeToolRegistryStub(tools: ToolForLLM[]): AgentRegistry {
  return {
    get: (id: string) => ({ id, agentMode: ['subagent'], maxSteps: 2 }),
    getSubagents: () => [],
    getToolsForAgent: () => tools,
  } as unknown as AgentRegistry;
}

describe('task/tool.ts — инструкция финализации todo в system prompt (ADR-039)', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-todo-finalize-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    parent = await sessionManager.createSession({ title: 'P' });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function makeFinalizeConfig() {
    return stubContextFiles({ getTodoFinalizePrompt: () => TODO_FINALIZE_MARKER });
  }

  it('новый прогон: непустой список + доступный todo_write → блок в system prompt', async () => {
    const { provider, chatAsync } = makeProvider('ok');

    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        todos: [{ id: 't1', content: 'пункт', status: 'pending', priority: 'high' }],
      },
      makeCtx({
        provider,
        agentRegistry: makeToolRegistryStub([TODO_WRITE_LLM_TOOL]),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeFinalizeConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const [, systemPrompt] = chatAsync.mock.calls[0] as unknown as [unknown, string];
    expect(systemPrompt).toContain(TODO_FINALIZE_MARKER);
    // Сам список в промпт не дублируется (он в state-сообщении).
    expect(systemPrompt).not.toContain('- [pending]');
  });

  it('пустой список — блока нет даже при доступном todo_write', async () => {
    const { provider, chatAsync } = makeProvider('ok');

    await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider,
        agentRegistry: makeToolRegistryStub([TODO_WRITE_LLM_TOOL]),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeFinalizeConfig(),
      }, parent.id),
    );

    const [, systemPrompt] = chatAsync.mock.calls[0] as unknown as [unknown, string | undefined];
    expect(systemPrompt ?? '').not.toContain(TODO_FINALIZE_MARKER);
  });

  it('нет тула todo_write — блока нет даже при непустом списке', async () => {
    const { provider, chatAsync } = makeProvider('ok');

    await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        todos: [{ id: 't1', content: 'пункт', status: 'pending', priority: 'high' }],
      },
      makeCtx({
        provider,
        agentRegistry: makeToolRegistryStub([OTHER_LLM_TOOL]),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeFinalizeConfig(),
      }, parent.id),
    );

    const [, systemPrompt] = chatAsync.mock.calls[0] as unknown as [unknown, string | undefined];
    expect(systemPrompt ?? '').not.toContain(TODO_FINALIZE_MARKER);
  });

  it('продолжение task_id: блок есть при непустом списке ребёнка и todo_write', async () => {
    const child = await sessionManager.createSession({
      title: 'C',
      parentId: parent.id,
      sessionOrigin: 'subagent',
      settings: { agentRole: 'explore' },
    });
    await sessionManager.withLock(child.id, async (s) => {
      s.todos = [{ id: 't1', content: 'продолжить', status: 'in_progress', priority: 'medium' }];
      await sessionManager.saveSession(s);
    });
    const { provider, chatAsync } = makeProvider('ok');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', task_id: child.id },
      makeCtx({
        provider,
        agentRegistry: makeToolRegistryStub([TODO_WRITE_LLM_TOOL]),
        sessionManager,
        sessionId: parent.id,
        contextConfig: makeFinalizeConfig(),
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const [, systemPrompt] = chatAsync.mock.calls[0] as unknown as [unknown, string];
    expect(systemPrompt).toContain(TODO_FINALIZE_MARKER);
  });
});

/**
 * PROP-135 Ф6a: `task.executor_profile` — профиль исполнения дочерней сессии.
 *
 * Явный профиль проверяется ДО создания ребёнка (каталог инстанса + потолки
 * проекта и агента); нарушение — `tool.args_error`, дочерняя сессия не
 * создаётся. Валидный профиль уходит в `settings.executorProfile` ребёнка.
 */
describe('task/tool.ts — профиль исполнения дочерней сессии (PROP-135 Ф6a)', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let projectStore: ProjectStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-exec-profile-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    projectStore = new ProjectStore({ dataDir: dir });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const catalog = { profiles: ['default', 'devops', 'sandbox'], defaultProfile: 'default' };

  /** Родительская сессия в проекте с заданным потолком профилей. */
  async function makeParent(projectAllowed?: string[]): Promise<string> {
    const project = projectStore.create('P', 'local');
    if (projectAllowed) project.executor = { allowedProfiles: projectAllowed };
    await projectStore.save(project);
    const parent = await sessionManager.createSession({ title: 'P', projectId: project.id });
    return parent.id;
  }

  /** Число дочерних сессий родителя (сам родитель не считается). */
  async function childCount(parentId: string): Promise<number> {
    const sessions = await sessionManager.listSessions();
    return sessions.filter((s) => s.parentId === parentId).length;
  }

  async function runTask(opts: {
    executorProfile?: string;
    projectAllowed?: string[];
    agentAllowed?: string[];
    catalog?: { profiles: string[]; defaultProfile: string } | null;
  }) {
    const { provider } = makeProvider('done');
    const parentId = await makeParent(opts.projectAllowed);
    const registry = makeAgentRegistry(
      ['explore'],
      undefined,
      opts.agentAllowed ? { allowedProfiles: opts.agentAllowed } : {},
    );
    const result = await taskTool.execute(
      {
        description: 'd',
        prompt: 'go',
        subagent_type: 'explore',
        ...(opts.executorProfile !== undefined ? { executor_profile: opts.executorProfile } : {}),
      },
      makeCtx({
        provider,
        agentRegistry: registry,
        sessionManager,
        projectStore,
        sessionId: parentId,
        executionProfileCatalog: 'catalog' in opts
          ? (opts.catalog ?? undefined)
          : catalog,
      }, parentId),
    );
    return { result, parentId };
  }

  it('валидный executor_profile → дочерняя сессия с settings.executorProfile', async () => {
    const { result } = await runTask({ executorProfile: 'devops', projectAllowed: ['devops'] });
    expect(result.isError).toBeFalsy();
    const childId = result.metadata!.child_session_id as string;
    const child = (await sessionManager.getSession(childId))!;
    expect(child.settings.executorProfile).toBe('devops');
  });

  it('профиль не существует в каталоге → args_error, сессия не создана', async () => {
    const { result, parentId } = await runTask({ executorProfile: 'ghost' });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('does not exist');
    expect(result.metadata!.i18n).toBeDefined();
    expect(await childCount(parentId)).toBe(0);
  });

  it('профиль не разрешён агентом → args_error, сессия не создана', async () => {
    const { result, parentId } = await runTask({
      executorProfile: 'devops',
      agentAllowed: ['sandbox'],
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not allowed for agent');
    expect(await childCount(parentId)).toBe(0);
  });

  it('профиль не разрешён проектом → args_error, сессия не создана', async () => {
    const { result, parentId } = await runTask({
      executorProfile: 'devops',
      projectAllowed: ['sandbox'],
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('not allowed by the project');
    expect(await childCount(parentId)).toBe(0);
  });

  it('без аргумента профиль ребёнку не задаётся (наследование настроек родителя)', async () => {
    const { result } = await runTask({});
    expect(result.isError).toBeFalsy();
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.executorProfile).toBeUndefined();
  });

  it('каталог неизвестен (inline/instance) → существование не проверяется', async () => {
    const { result } = await runTask({ executorProfile: 'any-profile', catalog: null });
    expect(result.isError).toBeFalsy();
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.settings.executorProfile).toBe('any-profile');
  });

  it('пустой список разрешённых у агента → делегирование с профилем запрещено', async () => {
    const { result, parentId } = await runTask({
      executorProfile: 'devops',
      agentAllowed: [],
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('no allowed profiles');
    expect(await childCount(parentId)).toBe(0);
  });

  it('пустой список разрешённых у проекта → делегирование с профилем запрещено', async () => {
    const { result, parentId } = await runTask({
      executorProfile: 'devops',
      projectAllowed: [],
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('no allowed profiles');
    expect(await childCount(parentId)).toBe(0);
  });
});

/**
 * ADR-155 п. 5: durable-связка «tool_call_id ↔ дочерняя сессия».
 *
 * Проверяется именно путь **тула** (а не `prepareChildSession`): и блокирующий
 * прогон, и фоновый создают ребёнка одним и тем же вызовом, но фоновый уходит
 * в detached-контекст — связка не должна от этого теряться (без неё после
 * рестарта открытый вызов `task` нечем доиграть).
 */
describe('task/tool.ts — durable-связка parent_call_id (ADR-155 п. 5)', () => {
  let dir: string;
  let sessionManager: SessionManager;
  let parent: Session;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-task-parent-call-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: dir }));
    parent = await sessionManager.createSession({ title: 'P' });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function makeBackgroundService() {
    const repository = new MemoryBackgroundRunRepository();
    const eventBus = new EventBus();
    const service = new BackgroundRunService({
      repository,
      eventBus,
      limits: {
        maxSubagentsPerSession: 0,
        maxProcessesPerSession: 0,
        maxRunsPerSession: 0,
      },
      generateId: () => 'id-1',
      onNotifyParent: () => {},
    });
    return { service, eventBus };
  }

  it('inline: ребёнок создан с parentCallId = id вызова `task`', async () => {
    const { provider } = makeProvider('ok');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        callId: 'call_inline_1',
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const child = (await sessionManager.getSession(result.metadata!.child_session_id as string))!;
    expect(child.parentCallId).toBe('call_inline_1');
    expect(child.parentId).toBe(parent.id);
  });

  it('фон: ребёнок создан с parentCallId = id вызова `task` (detached-путь его не теряет)', async () => {
    const { provider, release } = gatedProvider();
    const { service } = makeBackgroundService();

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore', background: true },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        callId: 'call_background_1',
        backgroundService: service,
        backgroundEnabled: true,
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    expect(result.metadata!.background_run_id).toBeDefined();
    const childId = String(result.metadata!.child_session_id);
    const child = (await sessionManager.getSession(childId))!;
    expect(child.parentCallId).toBe('call_background_1');

    // Прогон ребёнка идёт в фоне — отпускаем его, чтобы не висеть на гейте.
    release();
    await vi.waitFor(async () => {
      expect((await sessionManager.getSession(childId))!.status.blocked).toBeFalsy();
    });
  });

  it('связка читается обратным поиском: findChildSessionByCallId находит этого ребёнка', async () => {
    const { provider } = makeProvider('ok');

    const result = await taskTool.execute(
      { description: 'd', prompt: 'go', subagent_type: 'explore' },
      makeCtx({
        provider,
        agentRegistry: makeAgentRegistry(),
        sessionManager,
        sessionId: parent.id,
        callId: 'call_lookup_1',
      }, parent.id),
    );

    expect(result.isError).toBeFalsy();
    const found = await findChildSessionByCallId(sessionManager, parent.id, 'call_lookup_1');
    expect(found?.id).toBe(result.metadata!.child_session_id);
    expect(await findChildSessionByCallId(sessionManager, parent.id, 'call_other')).toBeNull();
  });
});
