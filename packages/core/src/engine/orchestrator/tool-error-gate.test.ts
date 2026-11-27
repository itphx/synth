/**
 * Мягкий гейт «утверждает действие без tool-вызовов»: если в пачке инструментов
 * был результат с `isError`, следующий запрос получает **одноразовую**
 * engine-ремарку (`turn.tool_error_remark`) — модель не должна отвечать «я всё
 * сделал», не исправив вызов. Пометка `turn.warning`
 * (`kind: 'no-action-after-error'`) публикуется только в том случае, когда ход
 * действительно закрылся **текстом без tool-вызовов**, а провал инструмента в
 * ходе был.
 *
 * Эвристик по тексту нет: решение принимается по фактам хода (`isError` в
 * результатах пачки, наличие tool-вызовов в финальном шаге).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ChatOrchestrator } from '../orchestrator.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { ProjectStore } from '../../storage/project-store.js';
import { EventBus } from '../../events/bus.js';
import { createToolRegistry } from '../tools/index.js';
import { ContextConfig } from '../context/config.js';
import { ProviderFactory, BaseProvider } from '../../providers/base.js';
import type { LLMMessage, CancellationToken } from '../../providers/base.js';
import type { ContextBuilder } from '../context/builder.js';
import type { LLMChunk, LLMResponse, Message, PermissionConfig, ProviderConfig, ToolDefinition } from '@itphx/synth-shared';
import { generateId, MessageRole, ToolCapability, makeTextPart, nowISO } from '@itphx/synth-shared';
import { t as sm } from '../system-messages.js';

const REMARK = sm('turn.tool_error_remark');

function makeCtxBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: async () => 'system prompt',
    buildBaseBlocks: async () => [
      { key: 'role', tier: 'stable', order: 10, content: 'system prompt' },
    ],
  } as unknown as ContextBuilder;
}

function makeUserMessage(): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart('сделай задачу')],
    content: 'сделай задачу',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'user',
    metadata: { stream_id: generateId() },
  };
}

/** Тул-заглушка, который падает (`isError`) либо отвечает успешно. */
function makeTool(name: string, fail: boolean): ToolDefinition {
  return {
    name,
    description: 'тестовый тул',
    parameters: z.object({}),
    capabilities: [ToolCapability.RUNTIME],
    async execute() {
      if (fail) return { content: `Error: ${name} failed`, isError: true };
      return { content: `${name}: ок` };
    },
  } as unknown as ToolDefinition;
}

/**
 * Провайдер из двух шагов: первый — вызов тула, второй — текст без вызовов.
 * Запросы второго шага запоминаются (`requests`), чтобы проверить наличие
 * ремарки (или её отсутствие).
 */
class TwoStepProvider extends BaseProvider {
  static toolName = 'fail_tool';
  static finalText = 'Готово, всё сделано';
  static requests: LLMMessage[][] = [];

  async chat(): Promise<LLMResponse> {
    return {
      content: TwoStepProvider.finalText,
      model: this.model,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }

  async *chatAsync(
    messages: LLMMessage[],
    _systemPrompt?: string,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    _cancellationToken?: CancellationToken,
  ): AsyncGenerator<LLMChunk> {
    TwoStepProvider.requests.push(messages.map((m) => ({ ...m })));
    const hasToolResult = messages.some((m) => m.role === 'tool');
    if (!hasToolResult) {
      yield {
        content: 'Выполняю',
        isFinal: false,
        toolCalls: [{
          id: 'call_1',
          type: 'function',
          function: { name: TwoStepProvider.toolName, arguments: '{}' },
        }],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: this.model,
      };
      return;
    }
    yield {
      content: TwoStepProvider.finalText,
      isFinal: false,
      usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
      model: this.model,
    };
  }

  getProviderName(): string {
    return 'mocktoolerror';
  }
}

interface Harness {
  orchestrator: ChatOrchestrator;
  sessionManager: SessionManager;
  tmpDir: string;
  sessionId: string;
}
async function makeHarness(tool: ToolDefinition): Promise<Harness> {
  const tmpDir = await mkdtemp(join(tmpdir(), 'synth-tool-error-gate-'));
  const store = new FileStore({ dataDir: tmpDir });
  const sessionManager = new SessionManager(store);
  const eventBus = new EventBus();
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const project = projectStore.create('ToolErrorGate', 'u1', { workspace: tmpDir });
  await projectStore.save(project);
  const toolRegistry = createToolRegistry();
  toolRegistry.register(tool);
  const orchestrator = new ChatOrchestrator({
    sessionManager,
    eventBus,
    contextBuilder: makeCtxBuilder(),
    providerLoader: (name: string) => ({
      name,
      type: 'mocktoolerror',
      baseUrl: '',
      apiKey: '',
      defaultModel: 'm',
    } as unknown as ProviderConfig),
    toolRegistry,
    permissionConfig: { rules: {}, askTimeoutMs: 1000 } as PermissionConfig,
    projectStore,
    defaultWorkingDir: tmpDir,
    contextConfig: new ContextConfig({ userDataDir: join(tmpDir, 'context') }),
  });
  const session = await sessionManager.createSession({
    title: 'ToolErrorGate',
    projectId: project.id,
    settings: { provider: 'mocktoolerror', model: 'm', systemPrompt: 'test', agentRole: 'fixer' },
  });
  await sessionManager.addMessage(session.id, makeUserMessage());
  return { orchestrator, sessionManager, tmpDir, sessionId: session.id };
}

async function run(
  h: Harness,
  publishChunk: (event: string, data: Record<string, unknown>) => void = () => {},
) {
  const processMessage = h.orchestrator.createProcessMessage();
  const fresh = (await h.sessionManager.getSession(h.sessionId))!;
  const userMsg = fresh.messages.find((m) => m.role === MessageRole.USER)!;
  return processMessage(fresh, userMsg, new AbortController().signal, publishChunk);
}

describe('Мягкий гейт «утверждает действие без tool-вызовов»', () => {
  beforeEach(() => {
    ProviderFactory.register('mocktoolerror', TwoStepProvider);
    TwoStepProvider.requests = [];
    TwoStepProvider.toolName = 'fail_tool';
    TwoStepProvider.finalText = 'Готово, всё сделано';
  });

  afterEach(() => {
    ProviderFactory['_providers'].delete('mocktoolerror');
  });

  it('ошибка инструмента → ремарка в следующем запросе + turn.warning в финале', async () => {
    const h = await makeHarness(makeTool('fail_tool', true));
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const result = await run(h, (event, data) => events.push({ event, data }));

    expect(result.error).toBeUndefined();
    // Оба шага сделаны: второй запрос содержит ремарку, первый — нет.
    expect(TwoStepProvider.requests).toHaveLength(2);
    const secondRequest = TwoStepProvider.requests[1]!;
    expect(secondRequest.some((m) => m.content === REMARK)).toBe(true);
    expect(TwoStepProvider.requests[0]!.some((m) => m.content === REMARK)).toBe(false);

    // Ремарка — отдельное сообщение пользователя (не в истории сессии).
    const session = (await h.sessionManager.getSession(h.sessionId))!;
    expect(session.messages.some((m) => m.content === REMARK)).toBe(false);

    // Ход закрылся текстом без вызовов при провале инструмента — ровно одна пометка.
    const warnings = events.filter((e) => e.event === 'turn.warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.data.kind).toBe('no-action-after-error');

    await rm(h.tmpDir, { recursive: true, force: true });
  });

  it('успешный инструмент → ремарки нет и turn.warning не публикуется', async () => {
    const h = await makeHarness(makeTool('ok_tool', false));
    TwoStepProvider.toolName = 'ok_tool';
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const result = await run(h, (event, data) => events.push({ event, data }));

    expect(result.error).toBeUndefined();
    expect(TwoStepProvider.requests).toHaveLength(2);
    for (const request of TwoStepProvider.requests) {
      expect(request.some((m) => m.content === REMARK)).toBe(false);
    }
    expect(events.filter((e) => e.event === 'turn.warning')).toHaveLength(0);

    await rm(h.tmpDir, { recursive: true, force: true });
  });
});

/**
 * Провайдер для **негативных** путей гейта: первый шаг — вызов падающего
 * инструмента (значит `toolErrorInTurn` уже взведён), второй шаг закрывает ход
 * не «текстом без вызовов», а одним из отказных исходов:
 *
 *  - `cancel` — пришёл «Стоп» (отмена по ходу стрима);
 *  - `error` — провайдер бросил (ошибка хода);
 *  - `output_limit` — ответ обрезан лимитом вывода и весь ушёл в размышления.
 *
 * Во всех трёх случаях пометка `turn.warning` публиковаться не должна: ход не
 * «закрылся текстом», он закрылся отказом.
 */
class RefusalPathProvider extends BaseProvider {
  static mode: 'cancel' | 'error' | 'output_limit' = 'cancel';
  static finalText = 'Готово, всё сделано';
  static onSecondIteration: (() => void) | null = null;

  async chat(): Promise<LLMResponse> {
    return {
      content: RefusalPathProvider.finalText,
      model: this.model,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }

  async *chatAsync(
    messages: LLMMessage[],
    _systemPrompt?: string,
    _tools?: Record<string, unknown>[],
    _debugCollector?: unknown,
    cancellationToken?: CancellationToken,
  ): AsyncGenerator<LLMChunk> {
    const hasToolResult = messages.some((m) => m.role === 'tool');
    if (!hasToolResult) {
      yield {
        content: 'Выполняю',
        isFinal: false,
        toolCalls: [{
          id: 'call_1',
          type: 'function',
          function: { name: TwoStepProvider.toolName, arguments: '{}' },
        }],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: this.model,
      };
      return;
    }

    if (RefusalPathProvider.mode === 'error') {
      throw new Error('провайдер упал после провала инструмента');
    }

    if (RefusalPathProvider.mode === 'output_limit') {
      // Весь бюджет вывода ушёл в размышления, видимого текста нет,
      // `finish_reason: max_tokens` → терминальный исход `output_limit`.
      yield {
        content: '',
        reasoning: 'долгие размышления без ответа',
        isFinal: false,
        finishReason: 'max_tokens',
        usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28, reasoningTokens: 8 },
        model: this.model,
      } as LLMChunk;
      return;
    }

    yield {
      content: RefusalPathProvider.finalText,
      isFinal: false,
      usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
      model: this.model,
    };
    // Отмена приходит по факту (без гонки с таймером): реальный провайдер
    // увидел бы AbortSignal и прекратил стрим.
    RefusalPathProvider.onSecondIteration?.();
    while (!cancellationToken?.cancelled) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  getProviderName(): string {
    return 'mocktoolerror';
  }
}

/** Записи durable-причины остановки хода (`execution_stopped`). */
async function stopRecords(
  h: Harness,
): Promise<Array<{ metadata?: Record<string, unknown> }>> {
  const session = (await h.sessionManager.getSession(h.sessionId))!;
  return session.messages.filter(
    (m) => (m.metadata as Record<string, unknown> | undefined)?.type === 'execution_stopped',
  ) as Array<{ metadata?: Record<string, unknown> }>;
}

describe('Мягкий гейт «утверждает действие без tool-вызовов» — негативные пути', () => {
  beforeEach(() => {
    ProviderFactory.register('mocktoolerror', RefusalPathProvider);
    RefusalPathProvider.finalText = 'Готово, всё сделано';
    RefusalPathProvider.onSecondIteration = null;
  });

  afterEach(() => {
    RefusalPathProvider.onSecondIteration = null;
    ProviderFactory['_providers'].delete('mocktoolerror');
  });

  it('отмена хода («Стоп») → turn.warning не публикуется', async () => {
    RefusalPathProvider.mode = 'cancel';
    const h = await makeHarness(makeTool('fail_tool', true));
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const controller = new AbortController();
    RefusalPathProvider.onSecondIteration = () => controller.abort();

    const processMessage = h.orchestrator.createProcessMessage();
    const fresh = (await h.sessionManager.getSession(h.sessionId))!;
    const userMsg = fresh.messages.find((m) => m.role === MessageRole.USER)!;
    await processMessage(fresh, userMsg, controller.signal, (event, data) => events.push({ event, data }));

    // Отказная ветка действительно отработала: ход отменён, запись причины —
    // `stopped_by_user`.
    expect(events.some((e) => e.event === 'stream.cancelled')).toBe(true);
    // Терминальный статус хода — `cancelled`, а не обычное завершение
    // (durable-запись причины `stopped_by_user` пишет branch финализации;
    // путь отмены внутри итерации её не дублирует).
    const lastMessage = (await h.sessionManager.getSession(h.sessionId))!.messages.at(-1)!;
    expect(lastMessage.metadata?.status).toBe('cancelled');
    // Пометки «модель утверждает действие» на пути отмены нет.
    expect(events.filter((e) => e.event === 'turn.warning')).toHaveLength(0);

    await rm(h.tmpDir, { recursive: true, force: true });
  });

  it('ошибка хода (провайдер упал) → turn.warning не публикуется', async () => {
    RefusalPathProvider.mode = 'error';
    const h = await makeHarness(makeTool('fail_tool', true));
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const result = await run(h, (event, data) => events.push({ event, data }));

    // Ход закрылся ошибкой — это не «текст без вызовов».
    expect(result.error).toBeTruthy();
    expect(events.filter((e) => e.event === 'turn.warning')).toHaveLength(0);

    await rm(h.tmpDir, { recursive: true, force: true });
  });

  it('output_limit (ответ обрезан и весь в размышления) → turn.warning не публикуется', async () => {
    RefusalPathProvider.mode = 'output_limit';
    const h = await makeHarness(makeTool('fail_tool', true));
    const events: Array<{ event: string; data: Record<string, unknown> }> = [];
    const result = await run(h, (event, data) => events.push({ event, data }));

    expect(result.error).toBeUndefined();
    // Исход действительно `output_limit` (durable-причина записана).
    const records = await stopRecords(h);
    expect(records.map((r) => r.metadata?.reason)).toContain('output_limit');
    expect(records.map((r) => r.metadata?.reasoning_only)).toContain(true);
    // Обрезанный ответ — не «утверждение действия текстом»: пометки нет.
    expect(events.filter((e) => e.event === 'turn.warning')).toHaveLength(0);

    await rm(h.tmpDir, { recursive: true, force: true });
  });
});
