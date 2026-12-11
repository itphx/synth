/**
 * ADR-115: HTTP-контур вложений — загрузка (multipart), раздача (Range/ETag),
 * граничный guard и приём `attachments` в промпте.
 *
 * Доступ к `:id` решает единый prefix-guard роутера сессий (инвариант 16):
 * чужой пользователь получает 403, несуществующая сессия — 404.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentsConfig, Message, Part, Session } from '@itphx/synth-shared';
import { defaultConfig } from '@itphx/synth-shared';
import { createSessionRoutes } from './sessions.js';
import {
  attachmentKindOfMime,
  attachmentPresentationHeaders,
  isAttachmentInlineMime,
} from './attachments.js';
import { SessionManager } from '../../sessions/manager.js';
import { EventBus } from '../../events/bus.js';
import { FileStore } from '../../storage/file-store.js';
import { FileBlobStore } from '../../storage/file-blob-store.js';
import { FileBlobRefRepository } from '../../storage/file-blob-ref-repository.js';
import { MetricsRegistry } from '../../metrics/registry.js';
import {
  createAttachmentMetrics,
  setAttachmentMetricsHook,
} from '../../metrics/collectors/attachments.js';
import type { AuthKit } from '../../auth/local.js';

/** Мок auth: requireAuth — no-op (single-user режим core). */
function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

function createMockQueueManager(isRunning = false) {
  return {
    isRunning: vi.fn().mockReturnValue(isRunning),
    stop: vi.fn(),
    createProcessor: vi.fn(),
    stopAll: vi.fn(),
    getRingBuffer: vi.fn(),
    setContextOptimizer: vi.fn(),
    requestStop: vi.fn().mockReturnValue(false),
  };
}

function createMockOrchestrator() {
  const processMessage = vi.fn().mockResolvedValue({});
  return {
    agentRegistry: undefined,
    createProcessMessage: () => processMessage,
    cancel: vi.fn(),
    interrupt: vi.fn(),
    // Обфускация выключена — сообщение возвращается как есть (ADR-036).
    obfuscateUserMessageForHistory: async (_sessionId: string, message: Message) => message,
    getModelPricing: vi.fn().mockReturnValue(null),
  };
}

function attachmentsConfig(overrides: Partial<AttachmentsConfig> = {}): AttachmentsConfig {
  return {
    enabled: true,
    modalities: { image: true, pdf: true, audio: true, video: true },
    maxBytesPerFile: 1024 * 1024,
    maxFilesPerMessage: 10,
    maxBytesPerSession: 10 * 1024 * 1024,
    allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
    workspaceFallback: true,
    gcDays: 30,
    // ADR-115: сжатие/миниатюры/chunked-загрузка — дефолты схемы.
    compression: defaultConfig.attachments.compression,
    thumbnail: defaultConfig.attachments.thumbnail,
    maxChunkBytes: defaultConfig.attachments.maxChunkBytes,
    maxActiveUploadsPerSession: defaultConfig.attachments.maxActiveUploadsPerSession,
    maxActiveUploads: defaultConfig.attachments.maxActiveUploads,
    maxStagingBytesPerOwner: defaultConfig.attachments.maxStagingBytesPerOwner,
    maxStagingObjectsPerOwner: defaultConfig.attachments.maxStagingObjectsPerOwner,
    ...overrides,
  };
}

/** PNG-чанк (CRC-заглушка: парсер метаданных CRC не проверяет). */
function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}

function pngBytes(fill = 1): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13, fill)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

interface HarnessOptions {
  /** Правило доступа к содержимому сессии (по умолчанию — владелец `local`). */
  canAccess?: (session: Session) => boolean;
  /** Считать ход активным (нужно, чтобы промпт шёл режимом `steer` без SSE). */
  turnActive?: boolean;
  config?: Partial<AttachmentsConfig>;
  /** Резолвер настроек (ADR-115): меняется между запросами — runtime без рестарта. */
  configResolver?: () => AttachmentsConfig;
  /** ADR-094: поставить sink метрик вложений (иначе вызовы — no-op). */
  metrics?: boolean;
}

describe('HTTP: вложения сообщений (ADR-115)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-attachment-routes-'));
  });

  afterEach(async () => {
    setAttachmentMetricsHook(null);
    await rm(tmpDir, { recursive: true, force: true });
  });

  function createHarness(options: HarnessOptions = {}) {
    const app = new Hono();
    const registry = new MetricsRegistry();
    if (options.metrics) setAttachmentMetricsHook(createAttachmentMetrics(registry));
    const fileStore = new FileStore({ dataDir: tmpDir });
    const sessionManager = new SessionManager(fileStore);
    const eventBus = new EventBus();
    const queueManager = createMockQueueManager(options.turnActive ?? true);
    const orchestrator = createMockOrchestrator();
    const blobs = new FileBlobStore({ root: join(tmpDir, 'blobs') });
    const blobRefs = new FileBlobRefRepository({ dataDir: tmpDir });

    app.route('/api/v2/sessions', createSessionRoutes(
      createMockAuth(),
      {
        sessionManager,
        eventBus,
        queueManager: queueManager as never,
        processMessage: orchestrator.createProcessMessage() as never,
        orchestrator: orchestrator as never,
        attachments: {
          blobs,
          blobRefs,
          // ADR-115: снимок или резолвер (runtime-настройки читаются на каждый запрос).
          config: options.configResolver ?? attachmentsConfig(options.config),
        },
      },
      options.canAccess
        ? { canAccess: (session) => options.canAccess!(session) }
        : {},
    ));

    return { app, sessionManager, blobs, blobRefs, registry };
  }

  /** Загрузить файл через HTTP (multipart, поле `file`). */
  async function upload(
    app: Hono,
    sessionId: string,
    bytes: Buffer,
    name = 'photo.png',
    type = 'image/png',
  ): Promise<Response> {
    const form = new FormData();
    form.set('file', new File([new Uint8Array(bytes)], name, { type }));
    form.set('name', name);
    return app.request(`/api/v2/sessions/${sessionId}/attachments`, { method: 'POST', body: form });
  }

  /** Загрузить файл raw-body: тело запроса — сам файл (не multipart). */
  async function uploadRaw(
    app: Hono,
    sessionId: string,
    bytes: Buffer,
    opts: { name?: string; mime?: string | null; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.mime !== null) headers['content-type'] = opts.mime ?? 'application/octet-stream';
    const query = opts.name ? `?name=${encodeURIComponent(opts.name)}` : '';
    return app.request(`/api/v2/sessions/${sessionId}/attachments${query}`, {
      method: 'POST',
      headers,
      body: new Uint8Array(bytes),
    });
  }

  describe('POST /:id/attachments', () => {
    it('201: возвращает метаданные вложения (id === blobPath)', async () => {
      const { app, sessionManager, blobs } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await upload(app, session.id, pngBytes());
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        id: string; blobPath: string; sha256: string; mime: string; size: number; name?: string;
      };
      expect(body.id).toBe(body.blobPath);
      expect(body.mime).toBe('image/png');
      expect(body.name).toBe('photo.png');
      expect(body.blobPath.startsWith('attachments/')).toBe(true);
      expect(await blobs.exists(body.blobPath)).toBe(true);
    });

    it('404: сессия не найдена (guard)', async () => {
      const { app } = createHarness();
      const res = await upload(app, 'missing', pngBytes());
      expect(res.status).toBe(404);
    });

    it('403: чужая сессия (guard на границе)', async () => {
      const { app, sessionManager } = createHarness({ canAccess: () => false });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await upload(app, session.id, pngBytes());
      expect(res.status).toBe(403);
    });

    it('413 PAYLOAD_TOO_LARGE: файл больше maxBytesPerFile', async () => {
      const { app, sessionManager } = createHarness({ config: { maxBytesPerFile: 20 } });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await upload(app, session.id, pngBytes());
      expect(res.status).toBe(413);
      const body = (await res.json()) as {
        error: { code: string; details?: { maxBytesPerFile?: number } };
      };
      expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
      // ADR-115: фактический предел инстанса — в error.details.
      expect(body.error.details?.maxBytesPerFile).toBe(20);
    });

    it('415 UNSUPPORTED_MEDIA_TYPE: MIME вне белого списка', async () => {
      const { app, sessionManager } = createHarness({ config: { allowedMimePrefixes: ['image/'] } });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await upload(app, session.id, Buffer.from('просто текст'), 'note.txt', 'text/plain');
      expect(res.status).toBe(415);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });

    it('415: SVG запрещён всегда', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      const res = await upload(app, session.id, svg, 'pic.svg', 'image/svg+xml');
      expect(res.status).toBe(415);
    });

    it('415 attachments_disabled: мастер-выключатель вложений', async () => {
      const { app, sessionManager } = createHarness({ config: { enabled: false } });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await upload(app, session.id, pngBytes());
      expect(res.status).toBe(415);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('attachments_disabled');
    });

    it('415 UNSUPPORTED_MEDIA_TYPE: семейство MIME выключено (modalities)', async () => {
      const { app, sessionManager } = createHarness({
        config: { modalities: { image: false, pdf: true, audio: true, video: true } },
      });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await upload(app, session.id, pngBytes());
      expect(res.status).toBe(415);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });
  });

  describe('POST /:id/attachments — raw-body (ADR-115 этап B1)', () => {
    it('201: метаданные вложения, MIME по сигнатуре, имя из ?name=', async () => {
      const { app, sessionManager, blobs } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await uploadRaw(app, session.id, pngBytes(), {
        name: 'фото с пробелом.png',
        mime: 'application/octet-stream',
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        id: string; blobPath: string; sha256: string; mime: string; size: number; name?: string;
      };
      expect(body.id).toBe(body.blobPath);
      expect(body.mime).toBe('image/png');
      expect(body.name).toBe('фото с пробелом.png');
      expect(await blobs.exists(body.blobPath)).toBe(true);
    });

    it('201: имя из x-file-name (percent-encoding), без content-type — MIME по сигнатуре', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await uploadRaw(app, session.id, pngBytes(2), {
        mime: null,
        headers: { 'x-file-name': encodeURIComponent('отчёт.png') },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { name?: string; mime: string };
      expect(body.name).toBe('отчёт.png');
      expect(body.mime).toBe('image/png');
    });

    it('400 VALIDATION_ERROR: тело отсутствует', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('400 VALIDATION_ERROR: content-length: 0', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await uploadRaw(app, session.id, Buffer.alloc(0), {
        headers: { 'content-length': '0' },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('400 VALIDATION_ERROR: пустой поток без content-length', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await uploadRaw(app, session.id, Buffer.alloc(0));
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
    });

    it('413: content-length больше предела — отказ до чтения тела', async () => {
      const { app, sessionManager } = createHarness({ config: { maxBytesPerFile: 32 } });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await uploadRaw(app, session.id, pngBytes(), {
        headers: { 'content-length': '1000' },
      });
      expect(res.status).toBe(413);
      const body = (await res.json()) as {
        error: { code: string; details?: { maxBytesPerFile?: number } };
      };
      expect(body.error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(body.error.details?.maxBytesPerFile).toBe(32);
    });

    it('413: поток больше предела обрывается по ходу', async () => {
      const { app, sessionManager, blobs } = createHarness({ config: { maxBytesPerFile: 32 } });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      const res = await uploadRaw(app, session.id, Buffer.concat([pngBytes(), Buffer.alloc(64, 1)]));
      expect(res.status).toBe(413);
      expect(await blobs.list('attachments')).toEqual([]);
    });

    it('обрыв клиента: объект не создан, временный не остался', async () => {
      const { app, sessionManager, blobs } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });

      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(pngBytes()));
            return;
          }
          controller.error(new Error('client aborted'));
        },
      });
      const res = await app.request(`/api/v2/sessions/${session.id}/attachments`, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      // Ход/сессия не падают: ответ — обычная ошибка, объект не записан.
      expect(res.status).toBe(500);

      expect(await blobs.list('attachments')).toEqual([]);
    });
  });

  describe('attachments в POST /:id/prompt', () => {
    it('создаёт сообщение [текст, вложение] и фиксирует ссылку blob_refs', async () => {
      const { app, sessionManager, blobRefs } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, pngBytes())).json()) as {
        blobPath: string;
      };

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'смотри', attachments: [uploaded.blobPath], mode: 'steer' }),
      });
      expect(res.status).toBe(202);

      const stored = await sessionManager.getSession(session.id);
      const message = stored!.steerInbox!.at(-1)!;
      expect(message.parts.map((p) => p.type)).toEqual(['text', 'image']);
      // Плейсхолдер вложения сохраняется в строковой производной.
      expect(message.content).toContain('[image: photo.png]');
      expect(message.content.startsWith('смотри')).toBe(true);

      const refs = await blobRefs.listByOwner('message', message.id);
      expect(refs).toEqual([uploaded.blobPath]);
    });

    it('маркер, пришедший из композера, не дублируется в content', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, pngBytes())).json()) as {
        blobPath: string;
      };

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'смотри [image: photo.png]',
          attachments: [uploaded.blobPath],
          mode: 'steer',
        }),
      });
      expect(res.status).toBe(202);

      const stored = await sessionManager.getSession(session.id);
      const message = stored!.steerInbox!.at(-1)!;
      expect(message.content.split('[image: photo.png]')).toHaveLength(2);
      expect(message.content).toBe('смотри [image: photo.png]');
    });

    it('без маркера в тексте — маркер дописывается в content', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, pngBytes())).json()) as {
        blobPath: string;
      };

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'смотри', attachments: [uploaded.blobPath], mode: 'steer' }),
      });
      expect(res.status).toBe(202);

      const stored = await sessionManager.getSession(session.id);
      const message = stored!.steerInbox!.at(-1)!;
      expect(message.content).toBe('смотри\n[image: photo.png]');
    });

    it('неизвестный путь вложения → 400 VALIDATION_ERROR с перечнем', async () => {
      const { app, sessionManager } = createHarness();
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const missing = 'attachments/00/' + 'f'.repeat(64);

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'смотри', attachments: [missing], mode: 'steer' }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.message).toContain(missing);
    });

    it('превышение maxFilesPerMessage → 400', async () => {
      const { app, sessionManager } = createHarness({ config: { maxFilesPerMessage: 1 } });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const first = (await (await upload(app, session.id, pngBytes(1))).json()) as { blobPath: string };
      const second = (await (await upload(app, session.id, pngBytes(2), 'b.png')).json()) as { blobPath: string };

      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'смотри',
          attachments: [first.blobPath, second.blobPath],
          mode: 'steer',
        }),
      });
      expect(res.status).toBe(400);
    });

    it('400 attachments_disabled: вложения выключили после загрузки', async () => {
      let live = attachmentsConfig();
      const { app, sessionManager } = createHarness({ configResolver: () => live });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, pngBytes())).json()) as {
        blobPath: string;
      };

      // Runtime-настройка из админки: мастер-выключатель (без рестарта).
      live = { ...live, enabled: false };
      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'смотри', attachments: [uploaded.blobPath], mode: 'steer' }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('attachments_disabled');
    });

    it('415 UNSUPPORTED_MEDIA_TYPE: семейство выключили после загрузки', async () => {
      let live = attachmentsConfig();
      const { app, sessionManager } = createHarness({ configResolver: () => live });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, pngBytes())).json()) as {
        blobPath: string;
      };

      live = { ...live, modalities: { ...live.modalities, image: false } };
      const res = await app.request(`/api/v2/sessions/${session.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'смотри', attachments: [uploaded.blobPath], mode: 'steer' }),
      });
      expect(res.status).toBe(415);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });
  });

  describe('GET /:id/attachments/:partId', () => {
    /** Загрузить вложение и вернуть часть сообщения (id части для раздачи). */
    async function seedMessagePart(
      app: Hono,
      sessionManager: SessionManager,
      bytes: Buffer,
      name = 'photo.png',
      mime = 'image/png',
      partType: Part['type'] = 'image',
    ): Promise<{ session: Session; partId: string; sha256: string; size: number }> {
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, bytes, name, mime)).json()) as {
        blobPath: string; sha256: string; mime: string; size: number;
      };
      await sessionManager.withLock(session.id, async (locked) => {
        locked.messages.push({
          id: 'msg-1',
          role: 'user',
          seq: 1,
          origin: 'local',
          parts: [
            { id: 'text-1', type: 'text', data: 'смотри' },
            {
              id: 'part-1',
              type: partType,
              data: {
                blobPath: uploaded.blobPath,
                sha256: uploaded.sha256,
                mime: uploaded.mime,
                size: uploaded.size,
                name,
              },
            },
          ],
          content: 'смотри [image: ' + name + ']',
          createdAt: new Date().toISOString(),
          disabled: false,
          pinned: false,
          hidden: false,
        } as Message);
        await sessionManager.updateSession(locked);
      });
      return { session, partId: 'part-1', sha256: uploaded.sha256, size: uploaded.size };
    }

    it('200: байты с Content-Type/ETag/Accept-Ranges/Disposition', async () => {
      const { app, sessionManager } = createHarness();
      const bytes = pngBytes(3);
      const { session, partId, sha256 } = await seedMessagePart(app, sessionManager, bytes);

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('etag')).toBe(`"${sha256}"`);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('cache-control')).toContain('private');
      expect(res.headers.get('content-disposition')).toContain('inline');
      expect(res.headers.get('content-disposition')).toContain('photo.png');
      // Inline — только по allowlist медиа-типов, но `nosniff` обязателен всегда.
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');

      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(bytes)).toBe(true);
    });

    // Находка аудита (stored XSS): клиентский `Content-Type: text/html` раньше
    // сохранялся в sidecar и уходил в ответ как есть с `inline` — HTML исполнялся
    // в origin приложения. Теперь раздача не доверяет заявленному типу: inline
    // только для `INLINE_PREVIEW_KINDS`, всё остальное — `application/octet-stream`
    // + `attachment` + `nosniff` (правило `/fs/raw`).
    it('XSS: HTML-вложение — attachment + octet-stream + nosniff (GET/HEAD/206/304)', async () => {
      const { app, sessionManager } = createHarness();
      const html = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');
      // Загрузка не менялась: `text/html` проходит белый список префиксов и
      // сохраняется как `file`-часть (сигнатуры у HTML нет).
      const { session, partId, sha256 } = await seedMessagePart(
        app,
        sessionManager,
        html,
        'evil.html',
        'text/html',
        'file',
      );

      const url = `/api/v2/sessions/${session.id}/attachments/${partId}`;
      const responses = [
        await app.request(url),
        await app.request(url, { method: 'HEAD' }),
        await app.request(url, { headers: { Range: 'bytes=0-3' } }),
        await app.request(url, { headers: { 'If-None-Match': `"${sha256}"` } }),
      ];
      expect(responses.map((res) => res.status)).toEqual([200, 200, 206, 304]);

      for (const res of responses) {
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(res.headers.get('content-disposition')?.startsWith('attachment;')).toBe(true);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      }
      // Оригинал не подменяется: скачивание отдаёт те же байты.
      expect(Buffer.from(await responses[0]!.arrayBuffer()).equals(html)).toBe(true);
    });

    it('XSS: text/plain тоже уходит как attachment (не inline)', async () => {
      const { app, sessionManager } = createHarness();
      const text = Buffer.from('просто текст');
      const { session, partId } = await seedMessagePart(
        app,
        sessionManager,
        text,
        'note.txt',
        'text/plain',
        'file',
      );

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/octet-stream');
      expect(res.headers.get('content-disposition')?.startsWith('attachment;')).toBe(true);
      expect(res.headers.get('content-disposition')).toContain('note.txt');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    });

    it('200: кириллическое имя — ASCII в filename, UTF-8 в filename* (GET и HEAD)', async () => {
      const { app, sessionManager } = createHarness();
      const name = 'Планировка квартиры.pdf';
      const bytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
      const { session, partId, size } = await seedMessagePart(
        app,
        sessionManager,
        bytes,
        name,
        'application/pdf',
        'file',
      );

      // Раньше не-ASCII имя попадало в `filename="…"` и сборка заголовков
      // падала (ByteString, 500). Теперь `filename=` — ASCII-fallback.
      for (const method of ['GET', 'HEAD'] as const) {
        const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`, {
          method,
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(res.headers.get('content-length')).toBe(String(size));
        expect(res.headers.get('etag')).toBeTruthy();

        const disposition = res.headers.get('content-disposition') ?? '';
        expect(disposition.startsWith('inline;')).toBe(true);
        const asciiName = /filename="([^"]*)"/.exec(disposition)?.[1];
        expect(asciiName).toBeTruthy();
        // В Latin-1-заголовке — только печатный ASCII.
        expect(/^[\x20-\x7E]+$/.test(asciiName!)).toBe(true);
        expect(asciiName).not.toContain('Планировка');
        // Настоящее имя — RFC 5987 (UTF-8, percent-encoding).
        expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(name)}`);
        expect(disposition).toContain("filename*=UTF-8''%D0%9F");
      }
    });

    it('206: диапазон байтов с Content-Range', async () => {
      const { app, sessionManager } = createHarness();
      const bytes = pngBytes(4);
      const { session, partId } = await seedMessagePart(app, sessionManager, bytes);

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`, {
        headers: { Range: 'bytes=2-5' },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes 2-5/${bytes.length}`);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes.subarray(2, 6))).toBe(true);
    });

    it('HEAD: заголовки без тела', async () => {
      const { app, sessionManager } = createHarness();
      const bytes = pngBytes(7);
      const { session, partId, size } = await seedMessagePart(app, sessionManager, bytes);

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`, {
        method: 'HEAD',
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-length')).toBe(String(size));
      expect(res.headers.get('content-type')).toBe('image/png');
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    });

    it('416: недостижимый диапазон', async () => {
      const { app, sessionManager } = createHarness();
      const bytes = pngBytes(8);
      const { session, partId, size } = await seedMessagePart(app, sessionManager, bytes);

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`, {
        headers: { Range: `bytes=${size + 10}-` },
      });
      expect(res.status).toBe(416);
      expect(res.headers.get('content-range')).toBe(`bytes */${size}`);
    });

    it('304: If-None-Match совпал с ETag', async () => {      const { app, sessionManager } = createHarness();
      const { session, partId, sha256 } = await seedMessagePart(app, sessionManager, pngBytes(5));

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`, {
        headers: { 'If-None-Match': `"${sha256}"` },
      });
      expect(res.status).toBe(304);
      // Заголовки безопасности есть и на 304 (переиспользование кэша не снимает
      // `nosniff` и не меняет тип).
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-type')).toBe('image/png');
    });

    it('404: неизвестная часть и неизвестный объект', async () => {
      const { app, sessionManager } = createHarness();
      const { session } = await seedMessagePart(app, sessionManager, pngBytes(6));

      const missingPart = await app.request(`/api/v2/sessions/${session.id}/attachments/nope`);
      expect(missingPart.status).toBe(404);

      const missingSession = await app.request(`/api/v2/sessions/missing/attachments/part-1`);
      expect(missingSession.status).toBe(404);
    });

    it('ADR-148 этап 4: часть старше окна хвоста — находится полным чтением', async () => {
      const { app, sessionManager } = createHarness();
      const bytes = pngBytes(4);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, bytes)).json()) as {
        blobPath: string; sha256: string; mime: string; size: number;
      };

      // Медиа-часть — в самом старом сообщении, а история длиннее окна поиска
      // (`MEDIA_PART_TAIL = 200`): хвост её не содержит, работает прежнее
      // полное чтение документа.
      const many: Message[] = [];
      for (let i = 0; i < 205; i += 1) {
        many.push({
          id: `msg-${i}`,
          role: 'user',
          seq: i + 1,
          origin: 'local',
          parts: i === 0
            ? [{
                id: 'part-old',
                type: 'image',
                data: {
                  blobPath: uploaded.blobPath,
                  sha256: uploaded.sha256,
                  mime: uploaded.mime,
                  size: uploaded.size,
                  name: 'old.png',
                },
              }]
            : [{ id: `text-${i}`, type: 'text', data: `сообщение ${i}` }],
          content: `сообщение ${i}`,
          createdAt: new Date().toISOString(),
          disabled: false,
          pinned: false,
          hidden: false,
        } as Message);
      }
      await sessionManager.withLock(session.id, async (locked) => {
        locked.messages.push(...many);
        await sessionManager.updateSession(locked);
      });

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/part-old`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    });

    it('403: чужая сессия', async () => {
      const { app, sessionManager } = createHarness({ canAccess: () => false });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/part-1`);
      expect(res.status).toBe(403);
    });
  });

  // ADR-115: сообщение принято, но ещё не материализовано в историю — часть
  // лежит в очереди сессии (`pendingMessages`/`steerInbox`). Раздача обязана её
  // находить: иначе превью свежей реплики — `404` до Phase 1/границы шага.
  describe('GET /:id/attachments/:partId — часть ещё в очереди (ADR-115)', () => {
    /** Сообщение с медиа-частью (в историю не пишется — только в очередь). */
    function queuedMessage(partId: string, uploaded: {
      blobPath: string; sha256: string; mime: string; size: number;
    }): Message {
      return {
        id: 'msg-queued',
        role: 'user',
        seq: 1,
        origin: 'local',
        parts: [
          { id: 'text-q', type: 'text', data: 'смотри' },
          {
            id: partId,
            type: 'image',
            data: {
              blobPath: uploaded.blobPath,
              sha256: uploaded.sha256,
              mime: uploaded.mime,
              size: uploaded.size,
              name: 'photo.png',
            },
          },
        ],
        content: 'смотри [image: photo.png]',
        createdAt: new Date().toISOString(),
        disabled: false,
        pinned: false,
        hidden: false,
      } as Message;
    }

    /** Загрузить вложение и положить сообщение в очередь (история пуста). */
    async function seedQueuedPart(
      app: Hono,
      sessionManager: SessionManager,
      queue: 'pending' | 'steer',
    ): Promise<{ session: Session; partId: string; bytes: Buffer }> {
      const bytes = pngBytes(9);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, bytes)).json()) as {
        blobPath: string; sha256: string; mime: string; size: number;
      };
      const partId = 'part-queued';
      const message = queuedMessage(partId, uploaded);
      await sessionManager.mutateMeta(session.id, (meta) => {
        if (queue === 'pending') meta.pendingMessages.push(message);
        else (meta.steerInbox ??= []).push(message);
      });
      return { session, partId, bytes };
    }

    it('200: часть только в pendingMessages — байты отдаются', async () => {
      const { app, sessionManager } = createHarness();
      const { session, partId, bytes } = await seedQueuedPart(app, sessionManager, 'pending');

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    });

    it('200: часть только в steerInbox — байты отдаются', async () => {
      const { app, sessionManager } = createHarness();
      const { session, partId, bytes } = await seedQueuedPart(app, sessionManager, 'steer');

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    });

    it('404: части нет ни в истории, ни в очередях — Cache-Control: no-store', async () => {
      const { app, sessionManager } = createHarness();
      const { session } = await seedQueuedPart(app, sessionManager, 'pending');

      for (const suffix of ['', '?variant=thumb']) {
        const res = await app.request(
          `/api/v2/sessions/${session.id}/attachments/nope${suffix}`,
        );
        expect(res.status).toBe(404);
        // Отсутствие части не кэшируется: после материализации сообщения
        // браузер обязан перезапросить превью.
        expect(res.headers.get('cache-control')).toBe('no-store');
      }
    });

    it('200: успешный ответ не помечен no-store (кэш остаётся)', async () => {
      const { app, sessionManager } = createHarness();
      const { session, partId } = await seedQueuedPart(app, sessionManager, 'pending');

      const res = await app.request(`/api/v2/sessions/${session.id}/attachments/${partId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).not.toContain('no-store');
      expect(res.headers.get('cache-control')).toContain('private');
    });

    it('регресс: часть из истории по-прежнему находится', async () => {
      const { app, sessionManager } = createHarness();
      const bytes = pngBytes(10);
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, bytes)).json()) as {
        blobPath: string; sha256: string; mime: string; size: number;
      };
      await sessionManager.appendMessage(session.id, queuedMessage('part-history', uploaded));

      const res = await app.request(
        `/api/v2/sessions/${session.id}/attachments/part-history`,
      );
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    });
  });

  // ADR-094: инкременты метрик вложений — загрузка (успех/ошибка) и раздача.
  describe('метрики вложений (ADR-094)', () => {
    it('upload ok → synth_attachment_uploads_total{outcome="ok",kind="image"}', async () => {
      const { app, sessionManager, registry } = createHarness({ metrics: true });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await upload(app, session.id, pngBytes());
      expect(res.status).toBe(201);

      const text = registry.render().text;
      expect(text).toContain('synth_attachment_uploads_total{outcome="ok",kind="image"} 1');
      expect(text).toContain('synth_attachment_upload_bytes_count{kind="image"} 1');
    });

    it('upload ошибки: too_large и unsupported попадают в счётчик', async () => {
      const tooLarge = createHarness({ metrics: true, config: { maxBytesPerFile: 20 } });
      const s1 = await tooLarge.sessionManager.createSession({ title: 'S', userId: 'local' });
      expect((await upload(tooLarge.app, s1.id, pngBytes())).status).toBe(413);
      expect(tooLarge.registry.render().text).toContain(
        'synth_attachment_uploads_total{outcome="too_large",kind="image"} 1',
      );

      setAttachmentMetricsHook(null);
      const unsupported = createHarness({ metrics: true });
      const s2 = await unsupported.sessionManager.createSession({ title: 'S', userId: 'local' });
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      expect((await upload(unsupported.app, s2.id, svg, 'pic.svg', 'image/svg+xml')).status).toBe(415);
      expect(unsupported.registry.render().text).toContain(
        'synth_attachment_uploads_total{outcome="unsupported",kind="image"} 1',
      );
    });

    it('raw ok → synth_attachment_uploads_total{outcome="ok",kind="image"}', async () => {
      const { app, sessionManager, registry } = createHarness({ metrics: true });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await uploadRaw(app, session.id, pngBytes());
      expect(res.status).toBe(201);

      const text = registry.render().text;
      expect(text).toContain('synth_attachment_uploads_total{outcome="ok",kind="image"} 1');
    });

    it('raw 413 по content-length → outcome="too_large" до чтения тела', async () => {
      const { app, sessionManager, registry } = createHarness({
        metrics: true,
        config: { maxBytesPerFile: 32 },
      });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const res = await uploadRaw(app, session.id, pngBytes(), {
        headers: { 'content-length': '1000' },
      });
      expect(res.status).toBe(413);
      expect(registry.render().text).toContain(
        'synth_attachment_uploads_total{outcome="too_large",kind="file"} 1',
      );
    });

    it('download: ok и not_found', async () => {
      const { app, sessionManager, registry } = createHarness({ metrics: true });
      const session = await sessionManager.createSession({ title: 'S', userId: 'local' });
      const uploaded = (await (await upload(app, session.id, pngBytes())).json()) as {
        blobPath: string; sha256: string; mime: string; size: number;
      };
      await sessionManager.withLock(session.id, async (locked) => {
        locked.messages.push({
          id: 'msg-1',
          role: 'user',
          seq: 1,
          origin: 'local',
          parts: [
            {
              id: 'part-1',
              type: 'image',
              data: {
                blobPath: uploaded.blobPath,
                sha256: uploaded.sha256,
                mime: uploaded.mime,
                size: uploaded.size,
                name: 'photo.png',
              },
            },
          ],
          content: 'см.',
          createdAt: new Date().toISOString(),
          disabled: false,
          pinned: false,
          hidden: false,
        } as Message);
        await sessionManager.updateSession(locked);
      });

      expect((await app.request(`/api/v2/sessions/${session.id}/attachments/part-1`)).status).toBe(200);
      expect((await app.request(`/api/v2/sessions/${session.id}/attachments/nope`)).status).toBe(404);

      const text = registry.render().text;
      expect(text).toContain('synth_attachment_downloads_total{outcome="ok"} 1');
      expect(text).toContain('synth_attachment_downloads_total{outcome="not_found"} 1');
    });
  });
});

// Правило раздачи вложений — зеркало inline-allowlist `GET /api/v2/fs/raw`
// (`INLINE_PREVIEW_KINDS`). Проверяется отдельно от HTTP: список типов,
// которые нельзя отдавать inline, должен быть виден целиком.
describe('attachmentPresentationHeaders: inline только для медиа', () => {
  it('media-семейства разрешены inline (точный MIME)', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'audio/mpeg', 'application/pdf']) {
      expect(isAttachmentInlineMime(mime), mime).toBe(true);
      expect(attachmentKindOfMime(mime), mime).not.toBeNull();
      const headers = attachmentPresentationHeaders(mime, 'file');
      expect(headers['Content-Type'], mime).toBe(mime);
      expect(headers['Content-Disposition']?.startsWith('inline;'), mime).toBe(true);
      expect(headers['X-Content-Type-Options'], mime).toBe('nosniff');
    }
  });

  it('активное содержимое и прочее — octet-stream + attachment', () => {
    const blocked = [
      'text/html',
      'text/plain',
      'text/css',
      'text/javascript',
      'text/xml',
      'application/json',
      'application/xhtml+xml',
      'application/javascript',
      'application/octet-stream',
      // SVG запрещён на загрузке, но fail-closed и на раздаче.
      'image/svg+xml',
      'image/svg',
    ];
    for (const mime of blocked) {
      expect(isAttachmentInlineMime(mime), mime).toBe(false);
      const headers = attachmentPresentationHeaders(mime, 'evil.html');
      expect(headers['Content-Type'], mime).toBe('application/octet-stream');
      expect(headers['Content-Disposition']?.startsWith('attachment;'), mime).toBe(true);
      expect(headers['X-Content-Type-Options'], mime).toBe('nosniff');
    }
  });

  it('пустой/битый MIME не даёт inline', () => {
    expect(isAttachmentInlineMime('')).toBe(false);
    expect(isAttachmentInlineMime('garbage')).toBe(false);
    expect(attachmentPresentationHeaders('', undefined)['Content-Type']).toBe(
      'application/octet-stream',
    );
  });
});
