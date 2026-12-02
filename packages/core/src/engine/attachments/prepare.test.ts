/**
 * ADR-115: единственный шов доставки медиа перед вызовом провайдера.
 *
 * Проверяется сквозная цепочка симптома: сообщение «в разрыв» хода (steering,
 * ADR-104) принимается в историю с медиа-частями, маппинг истории кладёт
 * ссылки (`mediaRefs`), а байты появляются ровно на шве — и на следующем шаге
 * повторная подготовка ничего не дублирует. Те же утверждения для пересборки
 * контекста (overflow / mid-turn compression) и для дочерней сессии саб-агента.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateId,
  makeTextPart,
  MessageRole,
  nowISO,
  type MediaPartData,
  type Message,
  type Part,
} from '@itphx/synth-shared';
import type { LLMMessage } from '../../providers/base.js';
import { SessionManager } from '../../sessions/manager.js';
import { FileStore } from '../../storage/file-store.js';
import { applySteerInjections } from '../steering/apply.js';
import { sessionMessagesToLlm } from '../orchestrator/prompt-info.js';
import { buildOverflowRetryMessages } from '../orchestrator/overflow.js';
import { messageToLLMMessage } from '../tools/task/prompt.js';
import type { HydrateDeps } from './hydrate.js';
import { prepareRequestMessages } from './prepare.js';
import { messageMediaRefs } from './media-refs.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const IMAGE_PATH = 'attachments/ab/image';
/** Имена в sidecar-метаданных объектов (порт `resolve` их и возвращает). */
const BLOB_NAMES = { [IMAGE_PATH]: 'plan.png' };
/** Блок-пометка о недоставленном: шаблон подставляется как есть (плейсхолдер `{items}`). */
const NOTICE = '[ATTACHMENTS NOT DELIVERED]\n{items}';

function mediaPart(data: Partial<MediaPartData> = {}): Part {
  return {
    id: `p-${generateId()}`,
    type: 'image',
    data: {
      blobPath: IMAGE_PATH,
      sha256: 'a'.repeat(64),
      mime: 'image/png',
      size: PNG_BYTES.length,
      name: 'plan.png',
      ...data,
    } as MediaPartData,
  };
}

function userMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 1,
    origin: 'local',
    parts: [makeTextPart('[image: plan.png]'), mediaPart()],
    content: '[image: plan.png]',
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    ...overrides,
  };
}

function llmText(content = 'вопрос'): LLMMessage {
  return {
    id: '',
    role: 'user',
    content,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    disabled: false,
    pinned: false,
    branchId: '',
  };
}

/** Порты чтения blob-объектов поверх памяти (sidecar-метаданные — как у сервиса). */
function makeDeps(
  blobs: Record<string, Buffer>,
  names: Record<string, string> = {},
): HydrateDeps & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    resolve: async (blobPath) => {
      const bytes = blobs[blobPath];
      if (!bytes) return null;
      const name = names[blobPath] ?? blobPath.split('/').pop();
      return {
        mime: blobPath.endsWith('.pdf') ? 'application/pdf' : 'image/png',
        size: bytes.length,
        sha256: 'a'.repeat(64),
        ...(name ? { name } : {}),
      };
    },
    read: async (blobPath) => {
      reads.push(blobPath);
      return blobs[blobPath] ?? null;
    },
  };
}

describe('prepareRequestMessages (ADR-115): инъекция «в разрыв» хода', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let sessionId: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-prepare-steer-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    const session = await sessionManager.createSession({ title: 'PrepareSteer' });
    sessionId = session.id;
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('steering-инъекция с изображением доезжает до провайдера, повторный шаг не дублирует', async () => {
    const steer: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('посмотри скриншот'), mediaPart()],
      content: 'посмотри скриншот',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
      metadata: { stream_id: 'st1' },
    };
    await sessionManager.enqueueSteerMessage(sessionId, steer);

    const deps = makeDeps({ [IMAGE_PATH]: PNG_BYTES }, BLOB_NAMES);
    const currentMessages: LLMMessage[] = [llmText('первый шаг хода')];

    await applySteerInjections({
      sessionManager,
      sessionId,
      llmMessages: currentMessages,
      // Тот же маппинг, что у оркестратора: ссылки на вложения, без байтов.
      toLlmMessages: (message) => sessionMessagesToLlm([message]),
      persist: async (message) => {
        const stored = await sessionManager.appendMessage(sessionId, message);
        return { index: (stored.seq ?? 1) - 1 };
      },
      publishInjected: () => {},
      publishDropped: () => {},
      streamId: 'st1',
    });

    // 1. На границе шага сообщение пришло ссылками, байтов ещё нет.
    expect(currentMessages).toHaveLength(2);
    expect(currentMessages[1]!.mediaRefs).toEqual([
      { blobPath: IMAGE_PATH, mime: 'image/png', name: 'plan.png' },
    ]);
    expect(currentMessages[1]!.attachments).toBeUndefined();
    expect(deps.reads).toEqual([]);

    // 2. Шов подготовки запроса доставляет байты.
    const prepared = await prepareRequestMessages(currentMessages, deps, {
      modalities: ['text', 'image'],
    });
    expect(prepared[1]!.attachments).toEqual([
      { mime: 'image/png', name: 'plan.png', base64: PNG_BYTES.toString('base64') },
    ]);
    // Ссылки сняты — сообщение считается доставленным.
    expect(prepared[1]!.mediaRefs).toBeUndefined();
    expect(deps.reads).toEqual([IMAGE_PATH]);

    // 3. Следующий шаг того же хода: подготовки нечего делать — второй блок
    //    «не доставлено» не дописывается, blob не перечитывается.
    const contentBefore = prepared[1]!.content;
    const again = await prepareRequestMessages(prepared, deps, { modalities: ['text', 'image'] });
    expect(again).toBe(prepared);
    expect(again[1]!.content).toBe(contentBefore);
    expect(again[1]!.attachments).toHaveLength(1);
    expect(deps.reads).toEqual([IMAGE_PATH]);
  });

  it('steering-инъекция с PDF доезжает как вложение file (модальность pdf)', async () => {
    // Другой тип вложения — доказательство, что шов модально-нейтрален:
    // image/audio/video/file идут одним конвейером.
    const pdfPath = 'attachments/cd/doc.pdf';
    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n');
    const pdfPart: Part = {
      id: `p-${generateId()}`,
      type: 'file',
      data: {
        blobPath: pdfPath,
        sha256: 'b'.repeat(64),
        mime: 'application/pdf',
        size: pdfBytes.length,
        name: 'doc.pdf',
      } as MediaPartData,
    };
    const steer: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('вот договор'), pdfPart],
      content: 'вот договор',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
      metadata: { stream_id: 'st-pdf' },
    };
    await sessionManager.enqueueSteerMessage(sessionId, steer);

    const deps = makeDeps({ [pdfPath]: pdfBytes }, { [pdfPath]: 'doc.pdf' });
    const currentMessages: LLMMessage[] = [llmText('первый шаг хода')];
    await applySteerInjections({
      sessionManager,
      sessionId,
      llmMessages: currentMessages,
      toLlmMessages: (message) => sessionMessagesToLlm([message]),
      persist: async (message) => {
        const stored = await sessionManager.appendMessage(sessionId, message);
        return { index: (stored.seq ?? 1) - 1 };
      },
      publishInjected: () => {},
      publishDropped: () => {},
      streamId: 'st-pdf',
    });

    expect(currentMessages[1]!.mediaRefs).toEqual([
      { blobPath: pdfPath, mime: 'application/pdf', name: 'doc.pdf' },
    ]);

    const prepared = await prepareRequestMessages(currentMessages, deps, {
      modalities: ['text', 'pdf'],
    });
    expect(prepared[1]!.attachments).toEqual([
      { mime: 'application/pdf', name: 'doc.pdf', base64: pdfBytes.toString('base64') },
    ]);
    expect(deps.reads).toEqual([pdfPath]);
  });

  it('steering-инъекция с аудио при выключенной модальности: байты не читаются, одна пометка', async () => {
    const audioPath = 'attachments/ef/voice';
    const audioPart: Part = {
      id: `p-${generateId()}`,
      type: 'audio',
      data: {
        blobPath: audioPath,
        sha256: 'c'.repeat(64),
        mime: 'audio/ogg',
        size: 128,
        name: 'voice.ogg',
      } as MediaPartData,
    };
    const steer: Message = {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('голосовое'), audioPart],
      content: 'голосовое',
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'user',
      metadata: { stream_id: 'st-audio' },
    };
    await sessionManager.enqueueSteerMessage(sessionId, steer);

    const deps = makeDeps({ [audioPath]: Buffer.from('OggS') });
    const currentMessages: LLMMessage[] = [llmText('первый шаг хода')];
    await applySteerInjections({
      sessionManager,
      sessionId,
      llmMessages: currentMessages,
      toLlmMessages: (message) => sessionMessagesToLlm([message]),
      persist: async (message) => {
        const stored = await sessionManager.appendMessage(sessionId, message);
        return { index: (stored.seq ?? 1) - 1 };
      },
      publishInjected: () => {},
      publishDropped: () => {},
      streamId: 'st-audio',
    });

    const prepared = await prepareRequestMessages(currentMessages, deps, {
      // Модель принимает только текст и картинки — аудио отбрасывается.
      modalities: ['text', 'image'],
      noticeTemplate: NOTICE,
      materialize: async () => null,
    });

    expect(prepared[1]!.attachments).toBeUndefined();
    // Байты отброшенного по модальности не читаются вовсе.
    expect(deps.reads).toEqual([]);
    expect(prepared[1]!.content.split('[ATTACHMENTS NOT DELIVERED]')).toHaveLength(2);
    expect(prepared[1]!.debug?.attachmentsDropped).toEqual([
      { mime: 'audio/ogg', name: 'voice.ogg', sizeBytes: 0, reason: 'modality' },
    ]);
  });

  it('отброшенное по модальности вложение: один блок-пометка и debug, без дублей', async () => {
    const message = userMessage();
    const withRefs = sessionMessagesToLlm([message]);
    const deps = makeDeps({ [IMAGE_PATH]: PNG_BYTES });

    const prepared = await prepareRequestMessages(withRefs, deps, {
      // Модель принимает только текст.
      modalities: ['text'],
      noticeTemplate: NOTICE,
      materialize: async () => null,
    });

    expect(prepared[0]!.attachments).toBeUndefined();
    expect(prepared[0]!.content.split('[ATTACHMENTS NOT DELIVERED]')).toHaveLength(2);
    expect(prepared[0]!.debug?.attachmentsDropped).toEqual([
      { mime: 'image/png', name: 'plan.png', sizeBytes: 0, reason: 'modality' },
    ]);

    // Повторный шаг: ссылок нет — блок не задваивается.
    const again = await prepareRequestMessages(prepared, deps, {
      modalities: ['text'],
      noticeTemplate: NOTICE,
    });
    expect(again).toBe(prepared);
    expect(again[0]!.content.split('[ATTACHMENTS NOT DELIVERED]')).toHaveLength(2);
  });

  it('недоступный объект: ход не падает, модель видит одну пометку unavailable', async () => {
    const withRefs = sessionMessagesToLlm([userMessage()]);
    // Объекта нет в хранилище — порт вернёт null.
    const deps = makeDeps({});

    const prepared = await prepareRequestMessages(withRefs, deps, {
      modalities: ['image'],
      noticeTemplate: NOTICE,
    });

    expect(prepared[0]!.attachments).toBeUndefined();
    expect(prepared[0]!.content.split('[ATTACHMENTS NOT DELIVERED]')).toHaveLength(2);
    expect(prepared[0]!.debug?.attachmentsDropped).toEqual([
      { mime: 'image/png', name: 'plan.png', sizeBytes: 0, reason: 'unavailable' },
    ]);
  });
});

describe('prepareRequestMessages (ADR-115): бюджет запроса', () => {
  it('превышение лимита — отбрасывается самое старое вложение', async () => {
    const older = Buffer.alloc(12, 1);
    const newer = Buffer.alloc(6, 2);
    const deps = makeDeps({
      'attachments/ab/older': older,
      'attachments/ab/newer': newer,
    }, {
      'attachments/ab/older': 'older.png',
      'attachments/ab/newer': 'newer.png',
    });
    const olderRefs = sessionMessagesToLlm([      userMessage({
        seq: 1,
        parts: [makeTextPart('[image: older]'), mediaPart({ blobPath: 'attachments/ab/older', name: 'older.png' })],
      }),
    ]);
    const newerRefs = sessionMessagesToLlm([
      userMessage({
        seq: 2,
        parts: [makeTextPart('[image: newer]'), mediaPart({ blobPath: 'attachments/ab/newer', name: 'newer.png' })],
      }),
    ]);

    const prepared = await prepareRequestMessages([...olderRefs, ...newerRefs], deps, {
      modalities: ['image'],
      noticeTemplate: NOTICE,
      // Влезает только новое вложение: 6 байт → ceil(6/3)*4 = 8.
      maxTotalBase64Bytes: 8,
    });

    expect(prepared[0]!.attachments).toBeUndefined();
    expect(prepared[0]!.debug?.attachmentsDropped).toEqual([
      { mime: 'image/png', name: 'older.png', sizeBytes: older.length, reason: 'limit' },
    ]);
    expect(prepared[1]!.attachments).toEqual([
      { mime: 'image/png', name: 'newer.png', base64: newer.toString('base64') },
    ]);
    // Старое вложение не читалось вовсе (фаза B — по метаданным).
    expect(deps.reads).toEqual(['attachments/ab/newer']);
  });

  it('уже доставленные вложения вычитаются из бюджета запроса', async () => {
    const deps = makeDeps({ [IMAGE_PATH]: PNG_BYTES }, BLOB_NAMES);
    const usedBase64 = Buffer.alloc(64, 7).toString('base64');
    const already: LLMMessage = {
      ...llmText('прошлый шаг'),
      attachments: [{ mime: 'image/png', name: 'old.png', base64: usedBase64 }],
    };
    const [pending] = sessionMessagesToLlm([userMessage()]);

    const prepared = await prepareRequestMessages([already, pending!], deps, {
      modalities: ['image'],
      noticeTemplate: NOTICE,
      // Вся квота занята уже доставленным вложением.
      maxTotalBase64Bytes: usedBase64.length,
    });

    expect(prepared[0]!.attachments).toHaveLength(1);
    expect(prepared[1]!.attachments).toBeUndefined();
    expect(prepared[1]!.debug?.attachmentsDropped).toEqual([
      { mime: 'image/png', name: 'plan.png', sizeBytes: PNG_BYTES.length, reason: 'limit' },
    ]);
    expect(deps.reads).toEqual([]);
  });
});

describe('prepareRequestMessages (ADR-115): пересборка контекста посреди хода', () => {
  it('после сжатия/overflow история снова получает медиа', async () => {
    const deps = makeDeps({ [IMAGE_PATH]: PNG_BYTES }, BLOB_NAMES);
    // Живой хвост после сжатия — тот же маппинг истории, что и в начале хода.
    const tail = sessionMessagesToLlm([
      userMessage({ seq: 1 }),
      userMessage({ seq: 2, role: MessageRole.ASSISTANT, content: 'вижу картинку', parts: [makeTextPart('вижу картинку')] }),
    ]);
    const rebuilt = buildOverflowRetryMessages({
      summary: '[CONTEXT CHECKPOINT] сжатая история',
      tail,
      currentTurn: [],
    });
    expect(rebuilt).not.toBeNull();

    const prepared = await prepareRequestMessages(rebuilt!, deps, { modalities: ['image'] });

    // Чекпоинт — без вложений; user-реплика из хвоста — с байтами.
    expect(prepared[0]!.attachments).toBeUndefined();
    expect(prepared[1]!.attachments).toEqual([
      { mime: 'image/png', name: 'plan.png', base64: PNG_BYTES.toString('base64') },
    ]);
  });
});

describe('prepareRequestMessages (ADR-115): дочерняя сессия саб-агента', () => {
  it('mediaRefs заполняются для реплик пользователя и не заполняются для assistant', () => {
    const user = messageToLLMMessage(userMessage());
    expect(user.mediaRefs).toEqual([
      { blobPath: IMAGE_PATH, mime: 'image/png', name: 'plan.png' },
    ]);

    const assistant = messageToLLMMessage(userMessage({ role: MessageRole.ASSISTANT }));
    expect(assistant.mediaRefs).toBeUndefined();
    expect(assistant.attachments).toBeUndefined();
  });

  it('шов отдаёт байты по ссылкам ребёнка', async () => {
    const deps = makeDeps({ [IMAGE_PATH]: PNG_BYTES }, BLOB_NAMES);
    const messages = [messageToLLMMessage(userMessage())];

    const prepared = await prepareRequestMessages(messages, deps, { modalities: ['image'] });

    expect(prepared[0]!.attachments).toEqual([
      { mime: 'image/png', name: 'plan.png', base64: PNG_BYTES.toString('base64') },
    ]);
  });

  it('медиа-части без валидного blobPath/mime пропускаются', async () => {
    const broken = userMessage({
      parts: [
        makeTextPart('[image: ?]'),
        { id: 'p-broken', type: 'image', data: { blobPath: '', mime: '' } } as Part,
      ],
    });

    expect(messageMediaRefs(broken)).toEqual([]);
    const deps = makeDeps({});
    const prepared = await prepareRequestMessages(sessionMessagesToLlm([broken]), deps, {
      modalities: ['image'],
    });
    expect(prepared).toHaveLength(1);
    expect(prepared[0]!.attachments).toBeUndefined();
    expect(deps.reads).toEqual([]);
  });
});
