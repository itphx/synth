/**
 * ADR-106 Ф3: WS-контракт подтверждений (backend) + **перепись мест принятия
 * решений**.
 *
 * Что проверяет этот файл:
 *
 * 1) **Перепись мест принятия решений.** Ответ на `permission_reply` принимает
 *    **носитель покрывающего гранта** — единственная точка решения — реестр
 *    подтверждений (`ApprovalRegistry.claim`). Перепись: все места публикации
 *    `permission.replied` в `packages/core/src` и `packages/backend/src`
 *    перечислены явно (`DECISION_POINTS`); новый путь без реестра роняет тест.
 *    HTTP-ответ на подтверждение (`POST /api/v2/sessions/:id/permissions/:approvalId`,
 *    для SSE/не-WS клиентов) — тоже место решения и тоже в списке.
 *    (Инструментации «по смонтированному приложению» здесь нет: WS-обработчик
 *    не является Hono-роутом, поэтому перепись снимается по исходникам — так же,
 *    как инвариант 17 требует перечислять места, а не «чинить по списку».)
 *
 * 2) **Матрица подтверждений на транспорте.** `VIEWER` (участник проекта с
 *    правом чтения) получает кадр `error/APPROVAL_DENIED` и НЕ подтверждает
 *    мутирующий тул; владелец сессии подтверждает; повторный ответ — отказ
 *    (`already_consumed`); посторонний (сессия не видна) — ответа нет вовсе.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { readdir, readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { WebSocket } from 'ws';
import type { Server } from 'node:http';

import {
  ApprovalRegistry,
  EventBus,
  FileStore,
  ProjectStore,
  SessionManager,
  buildApprovalResponderProfile,
  createApprovalCoverageResolver,
  computeAuthorityApprovalDigest,
} from '@itphx/synth-core';
import type { AuthorityTarget, User } from '@itphx/synth-shared';
import { ProjectRole } from '@itphx/synth-shared';

import { EventHub } from '../events/hub.js';
import { createBackendListen } from './listen.js';
import { closeTestServer } from '../test-helpers/close-server.js';

// ---------------------------------------------------------------------------
// Фикстуры
// ---------------------------------------------------------------------------

const APPROVAL_ID = 'approval_1';
const TURN_ID = 'turn_1';
const TARGET: AuthorityTarget = { kind: 'path', ref: 'src/app.ts' };

type Actor = 'owner' | 'viewer' | 'editor' | 'admin' | 'stranger';

const USERS: Record<string, User> = {
  owner: { id: 'owner', username: 'owner', roles: ['USER'] } as User,
  viewer: { id: 'viewer', username: 'viewer', roles: ['USER'] } as User,
  editor: { id: 'editor', username: 'editor', roles: ['USER'] } as User,
  admin: { id: 'admin', username: 'admin', roles: ['ADMIN'] } as User,
  stranger: { id: 'stranger', username: 'stranger', roles: ['USER'] } as User,
};

function userFromHeader(header: string | undefined): User | null {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  return m ? USERS[m[1]!] ?? null : null;
}

/** Мок-AuthKit: пользователь по `Authorization`, роли — из фикстуры. */
const auth = {
  getCurrentUser: async (c: { req: { header(name: string): string | undefined } }) =>
    userFromHeader(c.req.header('Authorization')),
  hasRole: (c: { get(key: string): unknown }, ...roles: string[]) => {
    const user = c.get('user') as User | undefined;
    return roles.some((r) => (user?.roles ?? []).includes(r));
  },
} as unknown as Parameters<typeof createBackendListen>[0]['auth'];

interface Sandbox {
  port: number;
  server: Server;
  eventBus: EventBus;
  registry: ApprovalRegistry;
  sessionManager: SessionManager;
  sessionId: string;
  /** Оркестратор (стаб): `interrupt` — прерывание текущей генерации. */
  orchestrator: { interrupt: ReturnType<typeof vi.fn> };
  close: () => Promise<void>;
}

let tmpDir: string;
let sandbox: Sandbox;
/**
 * Id сессии с «живым ходом» — для стаба `queueManager.isRunning`.
 * `null` — активного хода нет (обычное состояние).
 */
let runningSessionId: string | null = null;

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-approval-ws-'));

  const sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const projectStore = new ProjectStore({ dataDir: tmpDir });
  const eventBus = new EventBus();
  const eventHub = new EventHub(eventBus, sessionManager);

  // Проект: владелец `owner`, участник `viewer` (VIEWER) и `editor` (EDITOR).
  const project = projectStore.create('Shared', 'owner');
  project.members['viewer'] = ProjectRole.VIEWER;
  project.members['editor'] = ProjectRole.EDITOR;
  await projectStore.save(project);

  const session = await sessionManager.createSession({
    title: 'S',
    userId: 'owner',
    ownerId: 'owner',
    projectId: project.id,
  });
  expect(session.id).toBeTruthy();

  // Реестр подтверждений: покрытие — как в проде (`app/deps.ts`).
  const registry = new ApprovalRegistry({
    coverage: createApprovalCoverageResolver({
      policy: null,
      profile: async (sessionId, principal) => {
        const s = await sessionManager.getSession(sessionId);
        const p = s?.projectId ? await projectStore.load(s.projectId) : null;
        return buildApprovalResponderProfile({ principal, sources: { session: s, project: p } });
      },
    }),
  });

  const app = new Hono();
  app.get('/health', (c: Context) => c.json({ status: 'healthy' }));
  app.use('*', async (_c: Context, next: Next) => {
    await next();
  });

  // Сессия с «живым ходом» — её id задаёт тест (см. `runningSessionId`).
  const queueManager = {
    isRunning: (sid: string) => sid === runningSessionId,
    stop: () => {},
    createProcessor: () => {},
    requestStop: () => false,
    retryNow: () => true,
    cancelRetry: async () => true,
  };

  const orchestrator = {
    // Обфускация LLM Gateway (ADR-036) сохраняет сообщение, подменяя только
    // секреты в содержимом — текст в тесте не искажается.
    obfuscateUserMessageForHistory: async (_sid: string, m: { content: string }) => ({ ...m }),
    // Прерывание текущей генерации (ADR-104, режим `interrupt`).
    interrupt: vi.fn(() => false),
  };

  const listen = createBackendListen({
    app,
    auth,
    eventHub,
    sessionManager,
    projectStore,
    eventBus,
    queueManager: queueManager as never,
    processMessage: (async () => ({})) as never,
    orchestrator: orchestrator as never,
    defaultPort: 0,
    approvalRegistry: registry,
  });

  const started = await listen(0, '127.0.0.1');
  sandbox = {
    port: started.port,
    server: started.server,
    eventBus,
    registry,
    sessionManager,
    sessionId: session.id,
    orchestrator,
    close: async () => {
      await closeTestServer(started.server);
    },
  };
});

afterAll(async () => {
  await sandbox?.close();
  await rm(tmpDir, { recursive: true, force: true });
});

/** Открыть привязку подтверждения (как это делает оркестратор при `ask`). */
function openBinding(approvalId = APPROVAL_ID): string {
  const digest = computeAuthorityApprovalDigest({ turnId: TURN_ID, action: 'write', target: TARGET });
  sandbox.registry.open(approvalId, {
    principal: { kind: 'user', id: 'owner', roles: [] },
    turnId: TURN_ID,
    action: 'write',
    target: TARGET,
    digest,
  });
  return digest;
}

interface WsFrame {
  type?: string;
  data?: { code?: string; error?: string } & Record<string, unknown>;
}

/** Клиент `/ws/events`: кадры собираются в массив. */
function connect(actor: Actor): { ws: WebSocket; frames: WsFrame[]; ready: Promise<void> } {
  // ADR-118 §8: клиент обязан заявить модель сообщений (`messageModel=2`).
  const ws = new WebSocket(`ws://127.0.0.1:${sandbox.port}/ws/events?messageModel=2`, {
    headers: { Authorization: `Bearer ${actor}` },
  });
  const frames: WsFrame[] = [];
  ws.on('message', (raw: Buffer) => {
    try {
      frames.push(JSON.parse(raw.toString()) as WsFrame);
    } catch {
      // ignore
    }
  });
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', reject);
  });
  return { ws, frames, ready };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Ждать кадр по условию (с таймаутом). */
async function waitForFrame(
  frames: WsFrame[],
  predicate: (f: WsFrame) => boolean,
  timeoutMs = 3000,
): Promise<WsFrame | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = frames.find(predicate);
    if (found) return found;
    await sleep(20);
  }
  return undefined;
}

/** Ответ на запрос подтверждения (`permission_reply`). */
function replyFrame(actor: Actor, approvalId: string, digest?: string): string {
  return JSON.stringify({
    type: 'permission_reply',
    session_id: sandbox.sessionId,
    approval_id: approvalId,
    action: 'allow',
    ...(digest ? { digest } : {}),
  });
}

// ---------------------------------------------------------------------------
// 1. Перепись мест принятия решений
// ---------------------------------------------------------------------------

/**
 * Места, где решение принимает **пользователь** (ответ на подтверждение).
 * Новый путь (например, второй WS-канал или HTTP-эндпоинт ответа) обязан
 * попасть в список **и** проходить через реестр (`claim`).
 */
const DECISION_POINTS = [
  'packages/backend/src/app/listen.ts',
  'packages/core/src/server/app/ws-events.ts',
  // HTTP-ответ на подтверждение (SSE/не-WS клиенты) — тот же реестр.
  // ADR-095 шаг S6: HTTP-контур подтверждений вынесен в под-фабрику
  // (`createSessionPermissionsRoutes`) — сменился только файл, решение
  // по-прежнему принимает `ApprovalRegistry.claim`.
  'packages/core/src/server/routes/sessions-permissions.ts',
];

/**
 * Места, где `permission.replied` публикует **сервер** (PROP-127 T5):
 *
 * - каскад отказа по пакету ожидающих подтверждений (opencode-паритет);
 * - авто-одобрение соседнего запроса грантом «Разрешить в сессии».
 *
 * Это **не** ответы пользователя: реестр по ним не проходится (решение по
 * подтверждению уже принято — иначе «Разрешить в сессии» был бы обходом
 * `claim`). Одноразовость при этом сохраняется: привязка списывается, поздний
 * ответ на погашенное подтверждение — отказ (`already_consumed`, ADR-106 Ф3).
 *
 * Публикация помечена (`auto_approved`/`cascaded`) — клиент отличает её от
 * ответа пользователя и убирает карточку подтверждения.
 */
const SERVER_PUBLICATION_POINTS = [
  // Каскад отказа (менеджер подтверждений).
  'packages/core/src/engine/permission/approval.ts',
  // Авто-одобрение соседнего запроса грантом (основной ход). ADR-095 шаг O5a:
  // батч тулов разложен по фазам — публикация переехала вместе с коммитом
  // результатов и сверкой сегмента (`orchestrator/phases/tool-loop-commit.ts`);
  // сменился файл, решение то же.
  'packages/core/src/engine/orchestrator/phases/tool-loop-commit.ts',
  // Авто-одобрение соседнего запроса грантом (ход саб-агента). ADR-095 шаг K3b:
  // батч тулов разложен по шагам — публикация переехала вместе с коммитом
  // результатов (`task/phases/tools/run.ts`); сменился файл, решение то же.
  'packages/core/src/engine/tools/task/phases/tools/run.ts',
];

/** Корень монорепозитория (по расположению этого файла). */
const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

/** Все `.ts`-файлы пакета (без тестов). */
async function sourceFiles(pkg: string): Promise<string[]> {
  const root = join(REPO_ROOT, 'packages', pkg, 'src');
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      out.push(relative(REPO_ROOT, full).split(sep).join('/'));
    }
  };
  await walk(root);
  return out;
}

describe('ADR-106 Ф3: перепись мест принятия решений по подтверждениям', () => {
  it('все места публикации `permission.replied` перечислены (новый путь → тест падает)', async () => {
    const found: string[] = [];
    for (const pkg of ['core', 'backend']) {
      for (const file of await sourceFiles(pkg)) {
        const content = await readFile(join(REPO_ROOT, file), 'utf-8');
        // Шаблон ловит и обычный вызов (`bus.publish(...)`), и опциональную
        // цепочку (`bus?.publish(...)`), и не-идентификатор канала
        // (`bus.publish(session.id!, ...)`), и вызов через деструктурированный
        // хелпер (`const { publish } = …; publish(session.id, 'permission.replied', …)`
        // — ADR-095 шаг O5a, батч тулов) — иначе новый путь мог бы уйти мимо
        // переписи.
        if (/(?:\b|\.)publish\([\s\S]{0,120}?'permission\.replied'/.test(content)) found.push(file);
      }
    }
    expect(found.sort()).toEqual([...DECISION_POINTS, ...SERVER_PUBLICATION_POINTS].sort());
  });

  it('каждое место решения пользователя проходит через реестр подтверждений (claim)', async () => {
    for (const file of DECISION_POINTS) {
      const content = await readFile(join(REPO_ROOT, file), 'utf-8');
      expect(content, file).toMatch(/approvalRegistry/);
      expect(content, file).toMatch(/\.claim\(/);
      // Отказ должен быть виден клиенту машинным кодом.
      expect(content, file).toMatch(/APPROVAL_DENIED/);
    }
  });

  it('серверные публикации помечены (клиент отличает их от ответа пользователя)', async () => {
    for (const file of SERVER_PUBLICATION_POINTS) {
      const content = await readFile(join(REPO_ROOT, file), 'utf-8');
      // Метка «решение принято сервером» — карточка подтверждения снимается.
      expect(content, file).toMatch(/auto_approved|cascaded/);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Матрица подтверждений на транспорте
// ---------------------------------------------------------------------------

describe('ADR-106 Ф3: WS-ответ на подтверждение — только носитель покрывающего гранта', () => {
  beforeEach(() => {
    sandbox.registry.close(APPROVAL_ID);
  });

  it('владелец сессии подтверждает (ответ принят)', async () => {
    const digest = openBinding();
    const replied: Array<Record<string, unknown>> = [];
    sandbox.eventBus.subscribe(sandbox.sessionId, (e) => {
      if (e.type === 'permission.replied') replied.push(e.data as Record<string, unknown>);
    });

    const client = connect('owner');
    await client.ready;
    await waitForFrame(client.frames, (f) => f.type === 'connected');
    client.ws.send(replyFrame('owner', APPROVAL_ID, digest));

    const reply = await waitForFrame(client.frames, (f) => f.type === 'error');
    expect(reply, 'ошибки быть не должно').toBeUndefined();
    await sleep(50);
    expect(replied.length).toBe(1);
    expect(replied[0]?.approved).toBe(true);
    expect(replied[0]?.action).toBe('allow');
    // Привязка — из реестра (серверный источник истины).
    expect(replied[0]?.turn_id).toBe(TURN_ID);
    expect(replied[0]?.digest).toBe(digest);
    client.ws.close();
  });

  it('VIEWER (правом чтения) НЕ подтверждает мутирующий тул → APPROVAL_DENIED', async () => {
    const digest = openBinding();
    const replied: Array<Record<string, unknown>> = [];
    sandbox.eventBus.subscribe(sandbox.sessionId, (e) => {
      if (e.type === 'permission.replied') replied.push(e.data as Record<string, unknown>);
    });

    const client = connect('viewer');
    await client.ready;
    await waitForFrame(client.frames, (f) => f.type === 'connected');
    client.ws.send(replyFrame('viewer', APPROVAL_ID, digest));

    const err = await waitForFrame(client.frames, (f) => f.type === 'error');
    expect(err?.data?.code).toBe('APPROVAL_DENIED');
    await sleep(50);
    expect(replied.length).toBe(1);
    expect(replied[0]?.approved).toBe(false);
    expect(replied[0]?.action).toBe('deny');
    expect(replied[0]?.reason).toBe('no_grant');
    client.ws.close();
  });

  it('повторный ответ на тот же approval_id → deny (already_consumed)', async () => {
    const digest = openBinding();
    const client = connect('owner');
    await client.ready;
    await waitForFrame(client.frames, (f) => f.type === 'connected');
    client.ws.send(replyFrame('owner', APPROVAL_ID, digest));
    await sleep(100);

    client.ws.send(replyFrame('owner', APPROVAL_ID, digest));
    const err = await waitForFrame(client.frames, (f) => f.type === 'error');
    expect(err?.data?.code).toBe('APPROVAL_DENIED');
    client.ws.close();
  });

  it('чужой пользователь (сессия не видна) — ответа нет вовсе', async () => {
    const digest = openBinding();
    const replied: Array<Record<string, unknown>> = [];
    sandbox.eventBus.subscribe(sandbox.sessionId, (e) => {
      if (e.type === 'permission.replied') replied.push(e.data as Record<string, unknown>);
    });

    const client = connect('stranger');
    await client.ready;
    await waitForFrame(client.frames, (f) => f.type === 'connected');
    client.ws.send(replyFrame('stranger', APPROVAL_ID, digest));
    await sleep(200);

    expect(replied.length).toBe(0);
    client.ws.close();
  });
});

// ---------------------------------------------------------------------------
// 3. ADR-104: инъекция/interrupt не создаёт новый ход
// ---------------------------------------------------------------------------

describe('ADR-104: interrupt не создаёт новый ход', () => {
  it('без активного хода interrupt ведёт себя как queue: сообщение в очереди, новый ход не создан', async () => {
    // Подтверждение привязано к текущему ходу (`turn_id`) — interrupt нового
    // хода не открывает: привязка остаётся прежней.
    openBinding();

    const before = await sandbox.sessionManager.getSession(sandbox.sessionId);
    const pendingBefore = before?.pendingMessages?.length ?? 0;
    const messagesBefore = before?.messages.length ?? 0;

    const client = connect('owner');
    await client.ready;
    await waitForFrame(client.frames, (f) => f.type === 'connected');
    client.ws.send(
      JSON.stringify({
        type: 'send_message',
        session_id: sandbox.sessionId,
        content: 'перебить',
        mode: 'interrupt',
      }),
    );

    // Машинного кода отказа `STEERING_INTERRUPT_UNSUPPORTED` больше нет (удалён
    // вместе с этапом 2): `interrupt` реализован, отказа не бывает.
    // ADR-118 §4: приём сообщения подтверждает `message.accepted`; текста реплики
    // в событии нет (он живёт в очереди) — состав очереди проверяем ниже.
    const accepted = await waitForFrame(client.frames, (f) => f.type === 'message.accepted');
    expect(accepted, 'сообщение должно встать в очередь').toBeDefined();
    expect(accepted?.data?.mode, 'без активного хода режим — queue').toBe('queue');
    await sleep(100);
    expect(client.frames.filter((f) => f.type === 'error'), 'ошибки быть не должно').toHaveLength(0);

    // Сообщение легло в обычную очередь — как при `mode: 'queue'`.
    const session = await sandbox.sessionManager.getSession(sandbox.sessionId);
    expect(session?.pendingMessages?.length ?? 0).toBe(pendingBefore + 1);
    expect(session?.pendingMessages?.[pendingBefore]?.content).toBe('перебить');
    // В очередь инъекций не попало — активного хода нет.
    expect(session?.steerInbox ?? []).toHaveLength(0);
    // Прерывать нечего — оркестратор не дёргали.
    expect(sandbox.orchestrator.interrupt).not.toHaveBeenCalled();

    // Новый ход/стрим не созданы: поток не появился, история не изменилась.
    expect(session?.currentStream).toBeUndefined();
    expect(session?.messages.length ?? 0).toBe(messagesBefore);
    // Ход, к которому привязано подтверждение, не сменился.
    expect(sandbox.registry.get(APPROVAL_ID)?.turnId).toBe(TURN_ID);
    client.ws.close();
  });

  it('при живом стриме interrupt обрывает генерацию, но ход продолжается', async () => {
    const LIVE_STREAM_ID = 'stream-live-1';
    // Живой ход: очередь занята (`isRunning`) и у сессии есть текущий стрим.
    runningSessionId = sandbox.sessionId;
    await sandbox.sessionManager.withLock(sandbox.sessionId, async (s) => {
      s.currentStream = {
        streamId: LIVE_STREAM_ID,
        message: 'работа',
        agentRole: undefined,
        startedAt: new Date().toISOString(),
        cancelled: false,
      };
      await sandbox.sessionManager.saveSession(s);
    });
    sandbox.orchestrator.interrupt.mockClear();

    const pendingBefore = (await sandbox.sessionManager.getSession(sandbox.sessionId))?.pendingMessages
      ?.length ?? 0;

    try {
      const client = connect('owner');
      await client.ready;
      await waitForFrame(client.frames, (f) => f.type === 'connected');
      client.ws.send(
        JSON.stringify({
          type: 'send_message',
          session_id: sandbox.sessionId,
          content: 'перервать',
          mode: 'interrupt',
        }),
      );

      const queued = await waitForFrame(client.frames, (f) => f.type === 'queued');
      expect(queued, 'сообщение принято').toBeDefined();
      await sleep(100);
      expect(client.frames.filter((f) => f.type === 'error'), 'ошибки быть не должно').toHaveLength(0);

      const session = await sandbox.sessionManager.getSession(sandbox.sessionId);
      // Сообщение — в очередь инъекций (в ход), а не в общую очередь.
      expect(session?.steerInbox ?? []).toHaveLength(1);
      expect(session?.steerInbox?.[0]?.content).toBe('перервать');
      // Маркеры режима: `steer` — вмешательство, `interrupt` — прерывание хода.
      expect(session?.steerInbox?.[0]?.metadata?.steer).toBe(true);
      expect(session?.steerInbox?.[0]?.metadata?.interrupt).toBe(true);
      // В общую очередь не попало — сообщение вплетается в текущий ход.
      expect(session?.pendingMessages?.length ?? 0).toBe(pendingBefore);

      // Текущая генерация прервана — ход при этом НЕ завершается.
      expect(sandbox.orchestrator.interrupt).toHaveBeenCalledWith(LIVE_STREAM_ID);
      expect(session?.currentStream?.streamId).toBe(LIVE_STREAM_ID);
      client.ws.close();
    } finally {
      runningSessionId = null;
      sandbox.orchestrator.interrupt.mockClear();
      await sandbox.sessionManager.withLock(sandbox.sessionId, async (s) => {
        s.currentStream = undefined;
        s.steerInbox = [];
        await sandbox.sessionManager.saveSession(s);
      });
    }
  });
});
