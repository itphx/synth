/**
 * «Файлы сессии» (`GET /api/v2/sessions/:id/files`): агрегация упоминаний и
 * файловых операций из истории сессии, дедупликация tool-вызовов, сортировка
 * и граница доступа (prefix-guard сессий).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MessageRole, generateId, makeTextPart, nowISO } from '@itphx/synth-shared';
import type { Message, SessionFilesResponse } from '@itphx/synth-shared';
import { createSessionRoutes } from './sessions.js';
import { MESSAGE_PAGE_SIZE, readAllMessages } from './sessions-files.js';
import { selectMessagePage } from '../../sessions/message-page.js';
import { SessionManager, EventBus, FileStore } from '../../index.js';
import type { QueueProcessorManager } from '../../index.js';
import type { ChatOrchestrator } from '../../engine/orchestrator.js';

interface RequestActor {
  userId: string;
  elevated: boolean;
}

function actorOf(c: Context): RequestActor {
  const role = c.req.header('x-role') ?? 'USER';
  return {
    userId: c.req.header('x-user') ?? 'local',
    elevated: role === 'ADMIN' || role === 'LEAD',
  };
}

function createMockAuth() {
  return {
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  };
}

function createMockQueueManager() {
  return {
    isRunning: vi.fn().mockReturnValue(false),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

interface TestWorld {
  app: Hono;
  sessionManager: SessionManager;
}

/** Песочница core-фабрики: доступ — владелец сессии, сквозной — ADMIN/LEAD. */
function createTestApp(dataDir: string): TestWorld {
  const app = new Hono();
  const sessionManager = new SessionManager(new FileStore({ dataDir }));
  const orchestrator = {
    agentRegistry: { get: () => undefined },
    createProcessMessage: () => vi.fn().mockResolvedValue({}),
    cancel: vi.fn(),
  };

  app.route('/api/v2/sessions', createSessionRoutes(
    createMockAuth(),
    {
      sessionManager,
      eventBus: new EventBus(),
      queueManager: createMockQueueManager() as unknown as QueueProcessorManager,
      processMessage: orchestrator.createProcessMessage(),
      orchestrator: orchestrator as unknown as ChatOrchestrator,
    },
    {
      resolveUserId: (c) => actorOf(c).userId,
      canAccess: (session, _c, userId) => {
        const owner = session.ownerId ?? session.userId;
        return !owner || owner === userId;
      },
      resolveElevated: (c) => actorOf(c).elevated,
    },
  ));
  return { app, sessionManager };
}

function headers(actor: RequestActor): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-user': actor.userId,
    ...(actor.elevated ? { 'x-role': 'ADMIN' } : {}),
  };
}

describe('GET /api/v2/sessions/:id/files — «файлы сессии»', () => {
  let dataDir: string;
  let workspace: string;
  let world: TestWorld;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-session-files-data-'));
    workspace = await mkdtemp(join(tmpdir(), 'synth-session-files-ws-'));
    world = createTestApp(dataDir);
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  });

  /** Создать файл в рабочем каталоге сессии. */
  async function touchWorkspaceFile(relPath: string): Promise<void> {
    const abs = join(workspace, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, 'содержимое', 'utf-8');
  }

  /** Сессия `owner` с привязанным рабочим каталогом `workspace`. */
  async function seedSession(owner = 'owner'): Promise<string> {
    const session = await world.sessionManager.createSession({
      title: `files-${owner}`,
      userId: owner,
      ownerId: owner,
    });
    session.worktree = { worktreeId: 'w1', projectId: 'p1', branch: 'main', directory: workspace };
    await world.sessionManager.saveSession(session);
    return session.id;
  }

  interface AddMessageOptions {
    createdAt?: string;
    metadata?: Record<string, unknown>;
    toolCallId?: string;
    hidden?: boolean;
  }

  async function addMessage(
    sessionId: string,
    role: MessageRole,
    content: string,
    opts: AddMessageOptions = {},
  ): Promise<void> {
    const message = {
      id: generateId(),
      role,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(content)],
      content,
      createdAt: opts.createdAt ?? nowISO(),
      disabled: false,
      pinned: false,
      hidden: opts.hidden ?? false,
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
      ...(opts.toolCallId ? { toolCallId: opts.toolCallId } : {}),
    } as Message;
    await world.sessionManager.addMessage(sessionId, message);
  }

  /** Добавить шаг ассистента с одним tool-вызовом в `metadata.tool_results`. */
  async function addToolResult(
    sessionId: string,
    entry: {
      id: string;
      name: string;
      args?: Record<string, unknown>;
      resultMetadata?: Record<string, unknown>;
      isError?: boolean;
    },
    createdAt?: string,
  ): Promise<void> {
    await addMessage(sessionId, MessageRole.ASSISTANT, '', {
      ...(createdAt ? { createdAt } : {}),
      metadata: {
        tool_results: [{
          id: entry.id,
          name: entry.name,
          args: entry.args ?? {},
          result: {
            content: 'ok',
            ...(entry.isError ? { isError: true } : {}),
            metadata: entry.resultMetadata ?? {},
          },
        }],
      },
    });
  }

  async function getFiles(
    sessionId: string,
    actor: RequestActor = { userId: 'owner', elevated: false },
  ): Promise<{ res: Response; body?: SessionFilesResponse }> {
    const res = await world.app.request(`/api/v2/sessions/${sessionId}/files`, {
      headers: headers(actor),
    });
    if (res.status !== 200) return { res };
    return { res, body: (await res.json()) as SessionFilesResponse };
  }

  /** Путь → запись агрегата (для проверок без учёта порядка). */
  function byPath(body: SessionFilesResponse): Map<string, SessionFilesResponse['files'][number]> {
    return new Map(body.files.map((entry) => [entry.path, entry]));
  }

  it('операции инструментов: read_file/write_file/edit_file/delete_file/patch; glob и list_directory игнорируются', async () => {
    const sessionId = await seedSession();
    await addToolResult(sessionId, {
      id: 'c-read',
      name: 'read_file',
      args: { file_path: 'src/a.ts' },
      resultMetadata: { path: join(workspace, 'src/a.ts') },
    });
    await addToolResult(sessionId, {
      id: 'c-write',
      name: 'write_file',
      args: { file_path: 'src/b.ts' },
      // Признака created/existed write_file не пишет → changed.
      resultMetadata: { path: join(workspace, 'src/b.ts') },
    });
    await addToolResult(sessionId, {
      id: 'c-write-created',
      name: 'write_file',
      args: { file_path: 'src/new.ts' },
      resultMetadata: { path: join(workspace, 'src/new.ts'), created: true },
    });
    await addToolResult(sessionId, {
      id: 'c-edit',
      name: 'edit_file',
      args: { file_path: 'src/c.ts' },
      resultMetadata: { path: join(workspace, 'src/c.ts') },
    });
    await addToolResult(sessionId, {
      id: 'c-delete',
      name: 'delete_file',
      args: { file_path: 'src/d.ts' },
      resultMetadata: { path: join(workspace, 'src/d.ts') },
    });
    await addToolResult(sessionId, {
      id: 'c-patch',
      name: 'patch',
      args: {},
      resultMetadata: {
        files: [
          { path: 'patch/add.ts', op: 'add' },
          { path: 'patch/update.ts', op: 'update' },
          { path: 'patch/delete.ts', op: 'delete' },
          { path: 'patch/new-name.ts', op: 'rename', from: 'patch/old-name.ts', to: 'patch/new-name.ts' },
        ],
      },
    });
    // Шумные тулы — молчат.
    await addToolResult(sessionId, { id: 'c-glob', name: 'glob', args: { pattern: '**/*.ts' } });
    await addToolResult(sessionId, { id: 'c-ls', name: 'list_directory', args: { path: 'src' } });
    await addToolResult(sessionId, { id: 'c-mkdir', name: 'create_directory', args: { path: 'src/new-dir' } });
    await addToolResult(sessionId, { id: 'c-shell', name: 'execute_shell', args: { command: 'ls' } });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    const map = byPath(body!);

    expect(map.get('src/a.ts')?.ops).toEqual(['read']);
    expect(map.get('src/b.ts')?.ops).toEqual(['changed']);
    expect(map.get('src/new.ts')?.ops).toEqual(['created']);
    expect(map.get('src/c.ts')?.ops).toEqual(['changed']);
    expect(map.get('src/d.ts')?.ops).toEqual(['deleted']);
    expect(map.get('patch/add.ts')?.ops).toEqual(['created']);
    expect(map.get('patch/update.ts')?.ops).toEqual(['changed']);
    expect(map.get('patch/delete.ts')?.ops).toEqual(['deleted']);
    // rename: старый путь удалён, новый изменён.
    expect(map.get('patch/old-name.ts')?.ops).toEqual(['deleted']);
    expect(map.get('patch/new-name.ts')?.ops).toEqual(['changed']);
    // Ни один шумный тул не породил записи.
    expect(map.size).toBe(10);
    for (const entry of body!.files) {
      expect(entry.actor).toBe('agent');
      expect(entry.count).toBe(1);
    }
  });

  it('упоминания: @file из metadata.fileMentions и существующий путь из текста; несуществующий путь отбрасывается', async () => {
    await touchWorkspaceFile('src/a.ts');
    const sessionId = await seedSession();

    await addMessage(sessionId, MessageRole.USER, 'Посмотри @note.md и src/ghost.ts', {
      createdAt: '2024-01-01T10:00:00.000Z',
      metadata: { fileMentions: ['note.md', './docs/guide.md'] },
    });
    await addMessage(sessionId, MessageRole.USER, 'Что в src/a.ts?', {
      createdAt: '2024-01-01T10:05:00.000Z',
    });
    await addMessage(sessionId, MessageRole.ASSISTANT, 'Поправил src/a.ts', {
      createdAt: '2024-01-01T10:10:00.000Z',
    });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    const map = byPath(body!);

    // fileMentions: пути нормализованы и не требуют проверки ФС.
    expect(map.get('note.md')?.ops).toEqual(['mentioned']);
    expect(map.get('note.md')?.actor).toBe('user');
    expect(map.get('docs/guide.md')?.ops).toEqual(['mentioned']);
    // Текст пользователя: существующий файл попал, несуществующий — нет.
    expect(map.get('src/a.ts')?.ops).toEqual(['mentioned']);
    expect(map.has('src/ghost.ts')).toBe(false);
    // src/a.ts: упомянут дважды (пользователь + ассистент), последний — агент.
    expect(map.get('src/a.ts')?.count).toBe(2);
    expect(map.get('src/a.ts')?.lastAt).toBe('2024-01-01T10:10:00.000Z');
    expect(map.get('src/a.ts')?.actor).toBe('agent');
  });

  it('одно @file не дублируется: metadata.fileMentions + текст без @ в одном сообщении → count: 1', async () => {
    await touchWorkspaceFile('note.md');
    const sessionId = await seedSession();

    // После нового поведения `@file` путь в тексте уже без `@` и существует
    // в workspace — раньше одно упоминание давало count: 2.
    await addMessage(sessionId, MessageRole.USER, 'Посмотри note.md', {
      createdAt: '2024-01-01T10:00:00.000Z',
      metadata: { fileMentions: ['note.md'] },
    });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    expect(body!.files).toEqual([{
      path: 'note.md',
      ops: ['mentioned'],
      count: 1,
      lastAt: '2024-01-01T10:00:00.000Z',
      actor: 'user',
    }]);
  });

  it('упоминание из текста без fileMentions по-прежнему даёт count: 1', async () => {
    await touchWorkspaceFile('note.md');
    const sessionId = await seedSession();

    await addMessage(sessionId, MessageRole.USER, 'Посмотри note.md', {
      createdAt: '2024-01-01T10:00:00.000Z',
    });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    expect(body!.files).toEqual([{
      path: 'note.md',
      ops: ['mentioned'],
      count: 1,
      lastAt: '2024-01-01T10:00:00.000Z',
      actor: 'user',
    }]);
  });

  it('дубли по одному op в одном assistant-сообщении схлопываются, разные op сохраняются', async () => {
    await touchWorkspaceFile('src/a.ts');
    const sessionId = await seedSession();

    // Текст упомянул src/a.ts, tool_results: read_file (read) и
    // save_attachment (mentioned) по тому же пути — mentioned не удваивается.
    await addMessage(sessionId, MessageRole.ASSISTANT, 'Проверил src/a.ts', {
      createdAt: '2024-01-01T10:00:00.000Z',
      metadata: {
        tool_results: [
          {
            id: 'c-read',
            name: 'read_file',
            args: { file_path: 'src/a.ts' },
            result: { content: 'ok', metadata: { path: join(workspace, 'src/a.ts') } },
          },
          {
            id: 'c-attach',
            name: 'attach_workspace_file',
            args: { path: 'src/a.ts' },
            result: { content: 'ok', metadata: {} },
          },
        ],
      },
    });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    const entry = byPath(body!).get('src/a.ts')!;
    expect(entry.ops).toEqual(['mentioned', 'read']);
    expect(entry.count).toBe(2);
    expect(entry.actor).toBe('agent');
  });

  it('дедупликация tool-вызова (tool_results + tool-сообщение), count/actor/lastAt последнего события', async () => {
    await touchWorkspaceFile('src/a.ts');
    const sessionId = await seedSession();

    // Упоминание только через `metadata.fileMentions` (текст пуст — без
    // дополнительного текстового упоминания).
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:00:00.000Z',
      metadata: { fileMentions: ['src/a.ts'] },
    });
    // Один и тот же вызов: сначала metadata.tool_results шага, затем tool-сообщение.
    await addToolResult(sessionId, {
      id: 'call_1',
      name: 'read_file',
      args: { file_path: 'src/a.ts' },
      resultMetadata: { path: join(workspace, 'src/a.ts') },
    }, '2024-01-01T10:01:00.000Z');
    await addMessage(sessionId, MessageRole.TOOL, 'ok', {
      createdAt: '2024-01-01T10:01:00.000Z',
      toolCallId: 'call_1',
      metadata: {
        tool_name: 'read_file',
        args: { file_path: 'src/a.ts' },
        path: join(workspace, 'src/a.ts'),
      },
    });
    await addMessage(sessionId, MessageRole.USER, 'Посмотри src/a.ts ещё раз', {
      createdAt: '2024-01-01T10:05:00.000Z',
    });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    const entry = byPath(body!).get('src/a.ts')!;
    // mentioned (fileMention) + read (одно событие, дедуп) + mentioned (текст).
    expect(entry.ops).toEqual(['mentioned', 'read']);
    expect(entry.count).toBe(3);
    expect(entry.lastAt).toBe('2024-01-01T10:05:00.000Z');
    expect(entry.actor).toBe('user');
  });

  it('сортировка: lastAt по убыванию, null — в конце, затем path asc', async () => {
    const sessionId = await seedSession();
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:00:00.000Z',
      metadata: { fileMentions: ['old.ts'] },
    });
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:10:00.000Z',
      metadata: { fileMentions: ['new-b.ts'] },
    });
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:10:00.000Z',
      metadata: { fileMentions: ['new-a.ts'] },
    });
    // Невалидное время сообщения → `lastAt: null` (в конце списка).
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: 'not-a-date',
      metadata: { fileMentions: ['no-time.ts'] },
    });

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    expect(body!.files.map((entry) => entry.path)).toEqual([
      'new-a.ts',
      'new-b.ts',
      'old.ts',
      'no-time.ts',
    ]);
    expect(body!.files.find((entry) => entry.path === 'no-time.ts')?.lastAt).toBeNull();
  });

  it('пустая сессия → {files: []}', async () => {
    const sessionId = await seedSession();
    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    expect(body).toEqual({ files: [] });
  });

  it('история читается страницами: lastAt/count учитывают все страницы, порядок сохраняется', async () => {
    const sessionId = await seedSession();
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:00:00.000Z',
      metadata: { fileMentions: ['f1.ts'] },
    });
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:01:00.000Z',
      metadata: { fileMentions: ['f2.ts'] },
    });
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:02:00.000Z',
      metadata: { fileMentions: ['f3.ts'] },
    });
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:03:00.000Z',
      metadata: { fileMentions: ['f4.ts'] },
    });
    await addMessage(sessionId, MessageRole.USER, '', {
      createdAt: '2024-01-01T10:04:00.000Z',
      metadata: { fileMentions: ['f1.ts'] },
    });

    const session = await world.sessionManager.getSession(sessionId);
    const full = session!.messages;
    const pageSpy = vi.spyOn(world.sessionManager, 'getMessagesPage').mockImplementation(
      async (id, opts) => (id === sessionId ? selectMessagePage(full, 2, opts.before) : null),
    );

    const { res, body } = await getFiles(sessionId);
    expect(res.status).toBe(200);
    // Три страницы по 2/2/1 сообщения — все прочитаны.
    expect(pageSpy).toHaveBeenCalledTimes(3);
    for (const call of pageSpy.mock.calls) {
      expect(call[1].limit).toBe(MESSAGE_PAGE_SIZE);
      expect(MESSAGE_PAGE_SIZE).toBe(500);
    }
    const map = byPath(body!);
    // f1.ts упомянут в первом и последнем сообщении (разные страницы).
    expect(map.get('f1.ts')?.count).toBe(2);
    expect(map.get('f1.ts')?.lastAt).toBe('2024-01-01T10:04:00.000Z');
    expect(body!.files.map((entry) => entry.path)).toEqual(['f1.ts', 'f4.ts', 'f3.ts', 'f2.ts']);
  });

  it('readAllMessages: склейка страниц по 2 сообщения из 5 в правильном порядке; отсутствие сессии → null', async () => {
    const make = (n: number): Message => ({
      id: `m-${n}`,
      role: MessageRole.USER,
      seq: n,
      origin: 'local',
      parts: [makeTextPart(`m${n}`)],
      content: `m${n}`,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    } as Message);
    const all = [make(1), make(2), make(3), make(4), make(5)];
    const calls: Array<{ limit: number; before?: number }> = [];
    const manager = {
      getMessagesPage: vi.fn(async (_id: string, opts: { limit: number; before?: number }) => {
        calls.push({ limit: opts.limit, ...(opts.before !== undefined ? { before: opts.before } : {}) });
        return selectMessagePage(all, 2, opts.before);
      }),
    };
    const result = await readAllMessages(manager, 'sess');
    expect(result?.map((message) => message.content)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(calls.map((call) => call.limit)).toEqual([
      MESSAGE_PAGE_SIZE,
      MESSAGE_PAGE_SIZE,
      MESSAGE_PAGE_SIZE,
    ]);
    expect(MESSAGE_PAGE_SIZE).toBe(500);

    const missing = { getMessagesPage: vi.fn(async () => null) };
    expect(await readAllMessages(missing, 'no-such')).toBeNull();
  });

  it('доступ: владелец 200, чужой 403, неизвестная сессия 404, архивная — 200', async () => {
    const sessionId = await seedSession('alice');
    await touchWorkspaceFile('src/a.ts');
    await addMessage(sessionId, MessageRole.USER, 'src/a.ts', {
      metadata: { fileMentions: ['src/a.ts'] },
    });

    const owner = await getFiles(sessionId, { userId: 'alice', elevated: false });
    expect(owner.res.status).toBe(200);
    expect(owner.body?.files.map((entry) => entry.path)).toEqual(['src/a.ts']);

    const stranger = await getFiles(sessionId, { userId: 'bob', elevated: false });
    expect(stranger.res.status).toBe(403);
    expect(((await stranger.res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN');

    const missing = await getFiles('no-such-session', { userId: 'alice', elevated: false });
    expect(missing.res.status).toBe(404);

    await world.sessionManager.archiveSession(sessionId);
    const archived = await getFiles(sessionId, { userId: 'alice', elevated: false });
    expect(archived.res.status).toBe(200);
    expect(archived.body?.files.map((entry) => entry.path)).toEqual(['src/a.ts']);
  });
});
