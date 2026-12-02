/**
 * ADR-095 (шаг 6a): собственные тесты персистентности сообщений оркестратора.
 *
 * Контракты:
 *  - `resolveAssistantStatus` — единая точка `metadata.status` (ADR-070 §2.6):
 *    ни один путь сохранения не пропускает поле;
 *  - `saveAssistantMessage` — счётчики сессии, стоимость, secrets (ADR-036),
 *    статистика сабагентов, `message.added` (кроме `skipEvent`), promptMeta;
 *  - `persistToolChain` — реальные пары «assistant(toolCalls) + tool-результаты»,
 *    совместимые с `sessionMessagesToLlm` (нет осиротевших tool);
 *  - `getAssistantSecrets`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRole, makeMediaPart, makeTextPart } from '@itphx/synth-shared';
import type { BusEvent, Message, TokenUsage } from '@itphx/synth-shared';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';
import { recordRecoveryAttempt } from '../../sessions/recovery.js';
import { EventBus } from '../../events/bus.js';
import { DebugCollector } from '../../debug.js';
import { ObfuscationMapStore } from '../gateway/obfuscation-map-store.js';
import {
  resolveAssistantStatus,
  isAssistantMessageStatus,
  getAssistantSecrets,
  saveAssistantMessage,
  persistToolChain,
  type AssistantMessageStatus,
  type SaveAssistantMessageDeps,
} from './persistence.js';
import { StreamMessageDraft } from './stream-persistence.js';
import { withDeterministicPartIds } from './turn-events.js';
import { sessionMessagesToLlm } from './prompt-info.js';
import { serializeMessage } from '../../server/serialize.js';

const USAGE: TokenUsage = {
  inputTokens: 100,
  outputTokens: 10,
  totalTokens: 110,
  cacheReadTokens: 40,
  cacheWriteTokens: 20,
  reasoningTokens: 5,
};

describe('resolveAssistantStatus / isAssistantMessageStatus', () => {
  it('отмена приоритетнее любого i18n-ключа', () => {
    expect(resolveAssistantStatus(true, { i18n: { key: 'session.empty_response' } })).toBe('cancelled');
    expect(resolveAssistantStatus(true)).toBe('cancelled');
  });

  it('i18n-ключ отображается в статус (stopped/limit/error), прочее — completed', () => {
    const cases: Array<[string, AssistantMessageStatus]> = [
      ['session.stopped', 'stopped'],
      ['session.denied_blocked', 'stopped'],
      ['session.role_tool_blocked', 'stopped'],
      ['session.max_iterations', 'limit'],
      ['session.empty_response', 'error'],
      ['router.timeout', 'error'],
      ['router.network_error', 'error'],
      ['router.rate_limit_exceeded', 'error'],
      ['router.access_denied', 'error'],
      ['router.context_length_exceeded', 'error'],
      ['router.no_user_query', 'error'],
      ['router.escalation', 'completed'],
    ];
    for (const [key, status] of cases) {
      expect(resolveAssistantStatus(false, { i18n: { key } })).toBe(status);
    }
    expect(resolveAssistantStatus(false)).toBe('completed');
    expect(resolveAssistantStatus(false, { i18n: 'строка' })).toBe('completed');
  });

  it('валидация значения статуса (защита от произвольного metadata.status)', () => {
    expect(isAssistantMessageStatus('error')).toBe(true);
    expect(isAssistantMessageStatus('cancelled')).toBe(true);
    expect(isAssistantMessageStatus('bogus')).toBe(false);
    expect(isAssistantMessageStatus(undefined)).toBe(false);
    expect(isAssistantMessageStatus(42)).toBe(false);
  });
});

describe('getAssistantSecrets (ADR-036)', () => {
  function store(impl: (sessionId: string) => Promise<Record<string, string>>): ObfuscationMapStore {
    return { get: impl } as unknown as ObfuscationMapStore;
  }

  it('возвращает только реально присутствующие в тексте плейсхолдеры', async () => {
    const secrets = await getAssistantSecrets(
      's1',
      'тут ⟦SYNTH_SECRET_1⟧ и снова ⟦SYNTH_SECRET_1⟧',
      store(async () => ({ '⟦SYNTH_SECRET_1⟧': 'sk-1', '⟦SYNTH_SECRET_2⟧': 'sk-2' })),
    );
    expect(secrets).toEqual({ '⟦SYNTH_SECRET_1⟧': 'sk-1' });
  });

  it('пустой текст, отсутствие store и пустая карта → {}', async () => {
    expect(await getAssistantSecrets('s1', '', store(async () => ({ '⟦SYNTH_SECRET_1⟧': 'x' })))).toEqual({});
    expect(await getAssistantSecrets('s1', '⟦SYNTH_SECRET_1⟧', null)).toEqual({});
    expect(await getAssistantSecrets('s1', '⟦SYNTH_SECRET_1⟧', store(async () => ({})))).toEqual({});
  });

  it('ошибка store не пробрасывается наружу', async () => {
    const failing = store(async () => {
      throw new Error('store unavailable');
    });
    await expect(getAssistantSecrets('s1', '⟦SYNTH_SECRET_1⟧', failing)).resolves.toEqual({});
  });
});

describe('saveAssistantMessage / persistToolChain', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;
  let eventBus: EventBus;
  let events: BusEvent[];
  let unsubscribe: () => void;
  let debugCollector: DebugCollector;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-persist-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
    eventBus = new EventBus();
    events = [];
    unsubscribe = eventBus.subscribeAll((e) => events.push(e));
    debugCollector = new DebugCollector(false);
  });

  afterEach(async () => {
    unsubscribe();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function deps(overrides: Partial<SaveAssistantMessageDeps> = {}): SaveAssistantMessageDeps {
    return {
      sessionManager,
      eventBus,
      obfMapStore: null,
      modelPriceLoader: null,
      ...overrides,
    };
  }

  async function newSession(settings: Record<string, unknown> = {}) {
    return sessionManager.createSession({ title: 'T', settings: settings as never });
  }

  it('пишет metadata.status, stream_id, события и накапливает счётчики сессии', async () => {
    const session = await newSession();

    const returned = await saveAssistantMessage(
      deps(), session.id, 'ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov',
    );

    const updated = (await sessionManager.getSession(session.id))!;
    const saved = updated.messages[0]!;
    // ADR-118 §1/§5: `saveAssistantMessage` возвращает id сохранённого
    // сообщения — по нему финальный шаг публикует `step.finished.messageId`.
    expect(returned).toBe(saved.id);
    expect(saved).toMatchObject({
      role: MessageRole.ASSISTANT,
      content: 'ответ',
      agentRole: 'fixer',
      provider: 'prov',
      model: 'm',
      metadata: { stream_id: 'stream1', status: 'completed' },
    });

    expect(updated.inputTokens).toBe(100);
    expect(updated.outputTokens).toBe(10);
    expect(updated.totalTokens).toBe(110);
    expect(updated.cacheReadTokens).toBe(40);
    expect(updated.cacheWriteTokens).toBe(20);
    expect(updated.reasoningTokens).toBe(5);
    expect(updated.cacheHitRate).toBeCloseTo(0.4, 12);

    const added = events.filter((e) => e.type === 'message.added');
    expect(added).toHaveLength(1);
    expect(added[0]!.data).toMatchObject({ message_index: 0, role: MessageRole.ASSISTANT, content: 'ответ' });
  });

  it('этап 2b-1: параллельные финализации суммируют счётчики, свидетель истории цел, updatedAt двигается', async () => {
    const session = await newSession();
    const oldUpdatedAt = '2020-01-01T00:00:00.000Z';
    await sessionManager.mutateMeta(session.id, (meta) => {
      meta.updatedAt = oldUpdatedAt;
    }, { touchUpdatedAt: false });
    const witness: Message = {
      id: 'witness-1',
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('свидетель')],
      content: 'свидетель',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabled: false,
      pinned: false,
      hidden: false,
    };

    // Два параллельных начисления счётчиков хода + параллельная дозапись
    // сообщения (как tool-результат во время шага).
    const [firstId, secondId] = await Promise.all([
      saveAssistantMessage(
        deps(), session.id, 'первый', 'stream1', 'fixer', USAGE, 'm', undefined,
        debugCollector, false, 'prov',
      ),
      saveAssistantMessage(
        deps(), session.id, 'второй', 'stream2', 'fixer', USAGE, 'm', undefined,
        debugCollector, false, 'prov',
      ),
      sessionManager.addMessage(session.id, witness),
    ]);

    const updated = (await sessionManager.getSession(session.id))!;
    // Lost update исключён: начисления суммируются.
    expect(updated.inputTokens).toBe(200);
    expect(updated.outputTokens).toBe(20);
    expect(updated.totalTokens).toBe(220);
    expect(updated.cacheReadTokens).toBe(80);
    expect(updated.cacheWriteTokens).toBe(40);
    expect(updated.reasoningTokens).toBe(10);
    // Ни одно сообщение не потеряно (и оба ответа, и свидетель).
    const ids = updated.messages.map((m) => m.id);
    expect(ids).toContain(firstId);
    expect(ids).toContain(secondId);
    expect(ids).toContain(witness.id);
    // Паритет: старый код явно выставлял `updatedAt` → флаг двигается.
    expect(new Date(updated.updatedAt).getTime()).toBeGreaterThan(new Date(oldUpdatedAt).getTime());
  });

  it('ADR-118 §1: части assistant-сообщения — с детерминированными id (`msg:text:N`, `msg:reasoning:N`)', async () => {
    const session = await newSession();

    await saveAssistantMessage(
      deps(), session.id, 'ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov',
      MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined,
      // Блоки reasoning (Anthropic, мульти-блок) — в `parts` с своими id.
      [{ text: 'думаю', signature: 'sig-1' }, { text: 'ещё думаю', signature: 'sig-2' }],
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.parts.map((p) => p.id)).toEqual(['msg:text:0', 'msg:reasoning:0', 'msg:reasoning:1']);
    expect(saved.parts.map((p) => p.type)).toEqual(['text', 'reasoning', 'reasoning']);
  });

  it('ADR-118 §1: медиа-части сохраняют свой id (своя адресация ADR-115)', async () => {
    const session = await newSession();
    const media = makeMediaPart('image', {
      blobPath: 'attachments/ab/deadbeef',
      sha256: 'deadbeef',
      mime: 'image/png',
      size: 8,
      name: 'shot.png',
    });

    await saveAssistantMessage(
      deps(), session.id, 'смотри', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov',
      MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, [media], undefined, undefined,
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.parts.map((p) => p.id)).toEqual(['msg:text:0', media.id]);
  });

  it('ADR-118 §1: финализация черновика (updateMessage) не плодит части — id стабильны', async () => {
    const session = await newSession();
    const draft = new StreamMessageDraft({
      sessionManager,
      sessionId: session.id,
      id: 'msg-draft-1',
      base: {
        role: MessageRole.ASSISTANT,
        origin: 'local',
        disabled: false,
        pinned: false,
        hidden: false,
        metadata: { stream_id: 'stream1' },
      },
    });
    draft.push('черновик', '');
    await draft.flush();
    const ref = draft.ref();
    expect(ref).not.toBeNull();

    // Части черновика — уже детерминированные (`msg:text:0`).
    const drafted = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(drafted.parts.map((p) => p.id)).toEqual(['msg:text:0']);

    await saveAssistantMessage(
      deps(), session.id, 'финальный ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov',
      MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      ref ?? undefined,
    );

    const messages = (await sessionManager.getSession(session.id))!.messages;
    // Дубликата сообщения нет — финал ЗАМЕНИЛ черновик.
    expect(messages).toHaveLength(1);
    expect(messages[0]!.id).toBe('msg-draft-1');
    // Набор частей заменён, id текста — тот же (`msg:text:0`): клиент, мержущий
    // части по id, не получит вторую текстовую часть.
    expect(messages[0]!.parts.map((p) => p.id)).toEqual(['msg:text:0']);
  });

  describe('ADR-148 этап 4: решение «свой id или id шага» — точечное, без документа сессии', () => {
    /** Вызов с `step` (длинная позиционная сигнатура — «дыры» заполняются). */
    async function saveWithStep(
      manager: SaveAssistantMessageDeps,
      sessionId: string,
      stepMessageId: string,
    ): Promise<string> {
      return saveAssistantMessage(
        manager, sessionId, 'финал', 'stream1', undefined, USAGE, 'm', undefined,
        debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined,
        { turnId: 'turn-1', stepIndex: 0, status: 'completed', messageId: stepMessageId },
      );
    }

    /** Сообщение истории с заданным id (без записи через оркестратор). */
    async function seedMessage(sessionId: string, id: string, content: string): Promise<void> {
      await sessionManager.addMessage(sessionId, {
        id,
        role: MessageRole.ASSISTANT,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(content)],
        content,
        createdAt: new Date().toISOString(),
        disabled: false,
        pinned: false,
        hidden: false,
      } as Message);
    }

    it('id шага занят записью истории → финальное сообщение получает свой id', async () => {
      const session = await newSession();
      await seedMessage(session.id, 'step-msg', 'шаг');

      const savedId = await saveWithStep(deps(), session.id, 'step-msg');

      expect(savedId).not.toBe('step-msg');
      const messages = (await sessionManager.getSession(session.id))!.messages;
      // Двух записей с одинаковым id нет: id шага остался у записи шага.
      expect(messages.filter((m) => m.id === 'step-msg')).toHaveLength(1);
      expect(messages).toHaveLength(2);
    });

    it('id шага свободен → переиспользуется', async () => {
      const session = await newSession();

      const savedId = await saveWithStep(deps(), session.id, 'step-msg');

      expect(savedId).toBe('step-msg');
      expect((await sessionManager.getSession(session.id))!.messages.map((m) => m.id)).toEqual([
        'step-msg',
      ]);
    });

    it('историю не прочитать (ошибка чтения) → id шага не переиспользуется', async () => {
      const session = await newSession();
      // Обрыв чтения при проверке id: «не прочитать» = «занят» (дубликат id
      // опаснее расхождения с событиями шага). Сохранение при этом не падает.
      const unreadable = new Proxy(sessionManager, {
        get(target, prop) {
          if (prop === 'getMessageById') {
            return async () => {
              throw new Error('storage unavailable');
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      }) as SessionManager;

      const savedId = await saveWithStep(deps({ sessionManager: unreadable }), session.id, 'step-msg');

      expect(savedId).not.toBe('step-msg');
      expect((await sessionManager.getSession(session.id))!.messages).toHaveLength(1);
    });

    it('финализация черновика: `message.added.message_index` — позиция по выданному `seq`', async () => {
      const session = await newSession();
      await seedMessage(session.id, 'user-1', 'вопрос');

      const draft = new StreamMessageDraft({
        sessionManager,
        sessionId: session.id,
        id: 'msg-draft-1',
        base: {
          role: MessageRole.ASSISTANT,
          origin: 'local',
          disabled: false,
          pinned: false,
          hidden: false,
          metadata: { stream_id: 'stream1' },
        },
      });
      draft.push('черновик', '');
      await draft.flush();

      await saveAssistantMessage(
        deps(), session.id, 'финальный ответ', 'stream1', undefined, USAGE, 'm', undefined,
        debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        draft.ref() ?? undefined,
      );

      // Черновик второй в истории → индекс 1 (позиция = `seq - 1`).
      const added = events.filter((e) => e.type === 'message.added');
      expect(added).toHaveLength(1);
      expect(added[0]!.data).toMatchObject({ id: 'msg-draft-1', message_index: 1 });
    });
  });

  it('ADR-115 (outbound): медиа-части (`extraParts`) — в `parts` после текста + ссылки blob', async () => {
    const session = await newSession();
    const blobPath = 'attachments/ab/deadbeef';
    const part = makeMediaPart('image', {
      blobPath,
      sha256: 'deadbeef',
      mime: 'image/png',
      size: 8,
      name: 'shot.png',
    });
    const addRef = vi.fn(async () => undefined);

    await saveAssistantMessage(
      deps({ blobRefs: { add: addRef } as never }),
      session.id, 'держи файл', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov',
      MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      // `existing` не задан — черновика нет
      undefined,
      // ADR-115: медиа-часть ответа
      [part],
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.parts).toHaveLength(2);
    expect(saved.parts[0]!.type).toBe('text');
    expect(saved.parts[1]).toMatchObject({ type: 'image', data: { blobPath } });
    // Ссылка — с id **сохранённого** сообщения, иначе GC удалит объект по TTL.
    expect(addRef).toHaveBeenCalledWith({ blobPath, ownerKind: 'message', ownerId: saved.id });
  });

  it('ADR-115 (outbound): без `extraParts` — только текст, ссылки не пишутся', async () => {
    const session = await newSession();
    const addRef = vi.fn(async () => undefined);

    await saveAssistantMessage(
      deps({ blobRefs: { add: addRef } as never }),
      session.id, 'просто текст', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov',
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.parts).toHaveLength(1);
    expect(saved.parts[0]!.type).toBe('text');
    expect(addRef).not.toHaveBeenCalled();
  });

  it('ADR-115 (outbound): ошибка учёта ссылки не отменяет сохранение (best-effort)', async () => {
    const session = await newSession();
    const addRef = vi.fn(async () => {
      throw new Error('blob_refs недоступен');
    });

    const savedId = await saveAssistantMessage(
      deps({ blobRefs: { add: addRef } as never }),
      session.id, 'ответ', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov',
      MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined,
      [makeMediaPart('file', { blobPath: 'attachments/cd/x', sha256: 'cd', mime: 'application/pdf', size: 1 })],
    );
    // ADR-118 §1/§5: возвращается id сохранённого сообщения (не текст).
    expect(savedId).toBe((await sessionManager.getSession(session.id))!.messages[0]!.id);
    expect((await sessionManager.getSession(session.id))!.messages[0]!.parts).toHaveLength(2);
  });

  it('явный metadataExtra.status приоритетнее вывода из i18n; невалидный — отбрасывается', async () => {
    const session = await newSession();

    await saveAssistantMessage(
      deps(), session.id, 'ошибка', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined,
      { status: 'error', i18n: { key: 'router.rate_limit_exceeded' } },
    );
    await saveAssistantMessage(
      deps(), session.id, 'мусор', 'stream2', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined,
      { status: 'bogus', i18n: { key: 'session.stopped' } },
    );

    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.messages[0]!.metadata!.status).toBe('error');
    expect(updated.messages[1]!.metadata!.status).toBe('stopped');
  });

  it('ADR-149: успешный финал хода сбрасывает счётчик автовосстановления', async () => {
    const session = await newSession();
    await recordRecoveryAttempt(sessionManager, session.id);
    expect((await sessionManager.getSession(session.id))!.status.recovery).toBeDefined();

    await saveAssistantMessage(
      deps(), session.id, 'ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined,
    );

    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.status.recovery).toBeUndefined();
  });

  it('ADR-149: неуспешный финал (отмена) счётчик восстановления сохраняет', async () => {
    const session = await newSession();
    await recordRecoveryAttempt(sessionManager, session.id);

    await saveAssistantMessage(
      deps(), session.id, 'частичный', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, true, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined,
    );

    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.status.recovery?.attempts).toBe(1);
  });

  it('отмена: status=cancelled, стоимость по цене модели, reasonings, длительность', async () => {
    const session = await newSession();
    const modelPriceLoader = vi.fn(() => ({ inputPrice: 1, outputPrice: 2 }));

    await saveAssistantMessage(
      deps({ modelPriceLoader }), session.id, 'частичный', 'stream1', 'fixer', USAGE, 'm', 'думал',
      debugCollector, true, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, { duration_ms: 42 },
    );

    const updated = (await sessionManager.getSession(session.id))!;
    const saved = updated.messages[0]!;
    expect(saved.metadata).toMatchObject({ status: 'cancelled', duration_ms: 42 });
    expect(saved.metadata!.cost_usd).toBeCloseTo((100 * 1 + 10 * 2) / 1_000_000, 12);
    expect(saved.reasoning).toBe('думал');
    expect(updated.inputCost).toBeCloseTo(100 / 1_000_000, 12);
    expect(updated.outputCost).toBeCloseTo(20 / 1_000_000, 12);
  });

  it('precomputedCost используется без пересчёта, cache-цены идут в счётчики сессии', async () => {
    const session = await newSession();
    const modelPriceLoader = vi.fn(() => ({ inputPrice: 1, cacheReadPrice: 0.5, cacheWritePrice: 1.5 }));

    await saveAssistantMessage(
      deps({ modelPriceLoader }), session.id, 'ответ', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined,
      { costUsd: 7, breakdown: { input: 1, output: 2, cacheRead: 3, cacheWrite: 1 }, currency: 'RUB' },
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.metadata).toMatchObject({ cost_usd: 7, cost_currency: 'RUB' });
    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.cacheReadCost).toBeCloseTo((40 * 0.5) / 1_000_000, 12);
    expect(updated.cacheWriteCost).toBeCloseTo((20 * 1.5) / 1_000_000, 12);
  });

  it('toolResults: metadata.tool_results + агрегат subagents; без task-результатов subagents нет', async () => {
    const session = await newSession();
    const taskResult = {
      name: 'task',
      result: {
        metadata: {
          child_session_id: 'child1',
          subagent_usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
          subagent_model: 'sub',
        },
      },
    };

    await saveAssistantMessage(
      deps({ modelPriceLoader: () => ({ inputPrice: 1 }) }), session.id, 'ответ', 'stream1', undefined,
      USAGE, 'm', undefined, debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      [taskResult, { name: 'read_file', result: {} }],
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.metadata!.tool_results).toHaveLength(2);
    expect(saved.metadata!.subagents).toMatchObject({ sessions: 1, input_tokens: 7, output_tokens: 3 });
    expect(events.find((e) => e.type === 'message.added')!.data.tool_calls).toHaveLength(2);
  });

  it('intermediateTextBlocks и promptMeta (cachedTokens/validated) попадают в сообщение', async () => {
    const session = await newSession();

    await saveAssistantMessage(
      deps(), session.id, 'ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, [{ text: 'промежуточный', iteration: 0 }], undefined, undefined, undefined,
      { agentRole: 'fixer', generation: 2, expected: 'hit', cachedTokens: 0, validated: false },
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.metadata!.intermediate_text_blocks).toEqual([{ text: 'промежуточный', iteration: 0 }]);
    expect(saved.promptMeta).toEqual({
      agentRole: 'fixer', generation: 2, expected: 'hit', cachedTokens: 40, validated: true,
    });
  });

  it('secrets: раскрытие плейсхолдеров только для role=ASSISTANT', async () => {
    const session = await newSession();
    const obfMapStore = new ObfuscationMapStore(sessionManager);
    await obfMapStore.set(session.id, { '⟦SYNTH_SECRET_1⟧': 'sk-secret' });

    await saveAssistantMessage(
      deps({ obfMapStore }), session.id, 'ключ ⟦SYNTH_SECRET_1⟧', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov',
    );
    await saveAssistantMessage(
      deps({ obfMapStore }), session.id, 'summary ⟦SYNTH_SECRET_1⟧', 'stream2', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.SUMMARY, [0], true,
    );

    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.messages[0]!.metadata!.secrets).toEqual({ '⟦SYNTH_SECRET_1⟧': 'sk-secret' });
    expect(updated.messages[1]!.metadata!.secrets).toBeUndefined();
    // skipEvent=true у summary — событие только одно (по assistant)
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(1);
  });

  it('skipEvent=true не публикует message.added', async () => {
    const session = await newSession();
    await saveAssistantMessage(
      deps(), session.id, 'ответ', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, true,
    );
    expect(events.filter((e) => e.type === 'message.added')).toHaveLength(0);
  });

  it('summaryOf/qa_pass/qa_reason/provided role сохраняются в сообщении (контракт модуля)', async () => {
    const session = await newSession();
    // Перехватываем ровно то сообщение, которое модуль передаёт в appendMessage:
    // контракт модуля проверяем независимо от сериализации хранилища.
    let captured: Message | undefined;
    const intercepting = {
      // ADR-148 (этап 1): точка записи assistant-сообщения — точечная дозапись
      // (`appendMessage` возвращает сохранённое сообщение, а не сессию).
      appendMessage: async (sessionId: string, message: Message) => {
        captured = message;
        return sessionManager.appendMessage(sessionId, message);
      },
      withLock: <T>(sessionId: string, fn: (s: never) => Promise<T>) => sessionManager.withLock(sessionId, fn as never),
      saveSession: (s: never) => sessionManager.saveSession(s as never),
      getSession: (sessionId: string) => sessionManager.getSession(sessionId),
      // Этап 2b-1: счётчики сессии пишутся точечной мутацией метаданных —
      // фейк проксирует порт реального менеджера.
      mutateMeta: (...args: Parameters<SessionManager['mutateMeta']>) =>
        sessionManager.mutateMeta(...args),
    } as unknown as SessionManager;

    await saveAssistantMessage(
      { sessionManager: intercepting, eventBus, obfMapStore: null, modelPriceLoader: null },
      session.id, 'итог', 'stream1', 'summary', USAGE, 'm', 'r',
      debugCollector, false, 'prov', MessageRole.SUMMARY, [1, 2], true,
      undefined, undefined, true, 'qc.all_passed',
    );

    expect(captured).toMatchObject({
      role: MessageRole.SUMMARY,
      summaryOf: [1, 2],
      qa_pass: true,
      qa_reason: 'qc.all_passed',
      reasoning: 'r',
    });

    // Round-trip через хранилище: персистятся role/summaryOf/reasoning и
    // QC-поля (qa_pass/qa_reason) — бейдж качества переживает перезагрузку.
    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.role).toBe(MessageRole.SUMMARY);
    expect(saved.summaryOf).toEqual([1, 2]);
    expect(saved.reasoning).toBe('r');
    expect(saved.qa_pass).toBe(true);
    expect(saved.qa_reason).toBe('qc.all_passed');
  });

  it('qa_pass/qa_reason персистятся в FileStore и отдаются serializeMessage (ADR-034)', async () => {
    const session = await newSession();
    await saveAssistantMessage(
      deps(), session.id, 'итог', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, true, 'qc.all_passed',
    );

    // FileStore: поля переживают save → load.
    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.qa_pass).toBe(true);
    expect(saved.qa_reason).toBe('qc.all_passed');

    // Ответ API (GET /sessions/:id/messages) — сериализация отдаёт те же поля.
    const out = serializeMessage(saved, 0) as Record<string, unknown>;
    expect(out.qa_pass).toBe(true);
    expect(out.qa_reason).toBe('qc.all_passed');
  });

  it('сообщение без QC не получает qa-полей (без дефолтов)', async () => {
    const session = await newSession();
    await saveAssistantMessage(
      deps(), session.id, 'без qc', 'stream1', undefined, USAGE, 'm', undefined,
      debugCollector, false, 'prov',
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.qa_pass).toBeUndefined();
    expect(saved.qa_reason).toBeUndefined();
    const out = serializeMessage(saved, 0) as Record<string, unknown>;
    expect('qa_pass' in out).toBe(false);
    expect('qa_reason' in out).toBe(false);
  });

  it('ADR-118: `step` пишет turnId/stepIndex/status и выбирает messageId шага', async () => {
    const session = await newSession();

    await saveAssistantMessage(
      deps(), session.id, 'ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined,
      { turnId: 'turn_1', stepIndex: 2, status: 'completed', messageId: 'msg-step-2' },
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.id).toBe('msg-step-2');
    expect(saved.turnId).toBe('turn_1');
    expect(saved.stepIndex).toBe(2);
    expect(saved.status).toBe('completed');
    // `metadata.status` (для бейджа UI) — тот же терминальный статус.
    expect(saved.metadata!.status).toBe('completed');
  });

  it('ADR-118: существующий черновик важнее messageId шага (id не меняется)', async () => {
    const session = await newSession();
    const draft: Message = {
      id: 'msg-draft', role: MessageRole.ASSISTANT, seq: 0, origin: 'local',
      parts: [makeTextPart('част')], content: 'част', createdAt: '2026-01-01T00:00:00.000Z',
      disabled: false, pinned: false, hidden: false,
      metadata: { stream_id: 'stream1', streaming: true }, status: 'streaming',
    };
    await sessionManager.appendMessage(session.id, draft);

    await saveAssistantMessage(
      deps(), session.id, 'полный ответ', 'stream1', 'fixer', USAGE, 'm', undefined,
      debugCollector, false, 'prov', MessageRole.ASSISTANT, undefined, false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { id: 'msg-draft', seq: draft.seq },
      undefined, undefined, undefined,
      { turnId: 'turn_1', stepIndex: 0, status: 'cancelled', messageId: 'msg-other' },
    );

    const messages = (await sessionManager.getSession(session.id))!.messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]!.id).toBe('msg-draft');
    expect(messages[0]!.content).toBe('полный ответ');
    expect(messages[0]!.status).toBe('cancelled');
    expect(messages[0]!.turnId).toBe('turn_1');
  });

  it('persistToolChain: пары assistant(toolCalls)+tool совместимы с sessionMessagesToLlm', async () => {
    const session = await newSession();

    await persistToolChain(
      sessionManager, session.id, 'stream1', 'prov', 'fixer', 'final-model',
      [
        { iteration: 0, calls: [{ id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { iteration: 1, calls: [{ id: 'call_b', type: 'function', function: { name: 'write_file', arguments: '{}' } }] },
      ],
      [
        { iteration: 0, id: 'call_a', name: 'read_file', args: { file_path: 'a.ts' }, result: { content: 'содержимое', metadata: { i18n: { key: 'fsread.empty_directory' } } } },
        { iteration: 1, id: 'call_b', name: 'write_file', args: { file_path: 'b.ts' }, result: { content: 'готово' } },
      ],
      [{ text: 'думаю №1', iteration: 0 }, { text: 'думаю №2', iteration: 1 }],
      [{ text: 'reasoning №1', iteration: 0 }],
    );

    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.messages).toHaveLength(4);

    const [assistant0, tool0, assistant1, tool1] = updated.messages;
    expect(assistant0).toMatchObject({
      role: MessageRole.ASSISTANT,
      content: 'думаю №1',
      provider: 'prov',
      model: 'final-model',
      agentRole: 'fixer',
      reasoning: 'reasoning №1',
      // У шага с текстом маркера `tool_chain` нет — иначе текст ответа
      // агента скрывается из транскрипта (после перезагрузки он «исчезает»).
      metadata: { stream_id: 'stream1' },
    });
    expect(assistant0!.metadata?.tool_chain).toBeUndefined();
    expect(assistant0!.toolCalls).toHaveLength(1);
    expect(tool0).toMatchObject({
      role: MessageRole.TOOL,
      content: 'содержимое',
      toolCallId: 'call_a',
      metadata: { stream_id: 'stream1', tool_chain: true, tool_name: 'read_file', args: { file_path: 'a.ts' } },
    });
    // metadata ToolResult (в т.ч. i18n) пробрасывается в metadata сообщения
    expect(tool0!.metadata!.i18n).toEqual({ key: 'fsread.empty_directory' });
    expect(assistant1!.reasoning).toBeUndefined();
    expect(tool1!.toolCallId).toBe('call_b');

    // Инвариант: сохранённая история даёт валидный OpenAI-совместимый диалог
    const llm = sessionMessagesToLlm(updated.messages, 'fixer', updated.userId);
    expect(llm.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant', 'tool']);
    expect(llm[0]!.toolUse).toHaveLength(1);
    expect(llm[1]!.toolCallId).toBe('call_a');
    expect(llm[3]!.toolCallId).toBe('call_b');
  });

  it('persistToolChain: итерация без tool-результатов сохраняет только assistant', async () => {
    const session = await newSession();
    await persistToolChain(
      sessionManager, session.id, 'stream1', 'prov', 'fixer', 'm',
      [{ iteration: 0, calls: [{ id: 'call_a', function: { name: 'read_file' } }] }],
      [],
      [],
      [],
    );

    const updated = (await sessionManager.getSession(session.id))!;
    expect(updated.messages).toHaveLength(1);
    expect(updated.messages[0]!.metadata!.tool_chain).toBe(true);
    expect(updated.messages[0]!.content).toBe('');
  });

  it('пустой tool-chain ничего не пишет', async () => {
    const session = await newSession();
    await persistToolChain(sessionManager, session.id, 's', 'p', undefined, undefined, [], [], [], []);
    expect((await sessionManager.getSession(session.id))!.messages).toHaveLength(0);
  });
});

describe('saveAssistantMessage — debug-коллектор', () => {
  let tmpDir: string;
  let sessionManager: SessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-orch-persist-dbg-'));
    sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('сырой ответ модели не попадает в debug при отмене', async () => {
    const collectRaw = vi.fn();
    const collector = { enabled: false, captureRawModelResponse: collectRaw, captureReasoning: vi.fn(), getDebugInfo: () => null } as unknown as DebugCollector;

    const cancelled = await sessionManager.createSession({ title: 'C' });
    await saveAssistantMessage(
      { sessionManager, eventBus: new EventBus(), obfMapStore: null, modelPriceLoader: null },
      cancelled.id, 'частичный', 's1', undefined, USAGE, 'm', undefined,
      collector, true, 'prov',
    );
    expect(collectRaw).not.toHaveBeenCalled();

    const normal = await sessionManager.createSession({ title: 'N' });
    await saveAssistantMessage(
      { sessionManager, eventBus: new EventBus(), obfMapStore: null, modelPriceLoader: null },
      normal.id, 'полный', 's2', undefined, USAGE, 'm', undefined,
      collector, false, 'prov',
    );
    expect(collectRaw).toHaveBeenCalledWith('полный');
  });

  it('debugData попадает в сообщение, если коллектор включён', async () => {
    const collector = new DebugCollector(true);
    collector.captureRawModelResponse('ответ');
    const session = await sessionManager.createSession({ title: 'N' });

    await saveAssistantMessage(
      { sessionManager, eventBus: new EventBus(), obfMapStore: null, modelPriceLoader: null },
      session.id, 'ответ', 's1', undefined, USAGE, 'm', undefined, collector, false, 'prov',
    );

    const saved = (await sessionManager.getSession(session.id))!.messages[0]!;
    expect(saved.debugData).toMatchObject({ raw_model_response: 'ответ' });
  });
});

describe('withDeterministicPartIds (ADR-118 §1)', () => {
  it('текст — `msg:text:<ordinal>` по порядку, рассуждения — `msg:reasoning:<ordinal>`', () => {
    const parts = withDeterministicPartIds([
      { id: 'uuid-1', type: 'text', data: 'первый' },
      { id: 'uuid-2', type: 'reasoning', data: 'думаю' },
      { id: 'uuid-3', type: 'text', data: 'второй' },
      { id: 'uuid-4', type: 'reasoning', data: 'ещё думаю' },
    ]);
    expect(parts.map((p) => p.id)).toEqual([
      'msg:text:0', 'msg:reasoning:0', 'msg:text:1', 'msg:reasoning:1',
    ]);
    // Данные частей не меняются — меняется только адресация.
    expect(parts.map((p) => p.data)).toEqual(['первый', 'думаю', 'второй', 'ещё думаю']);
  });

  it('вызов инструмента — `callId` провайдера', () => {
    const parts = withDeterministicPartIds([
      { id: 'uuid-1', type: 'tool_use', data: { id: 'call_abc', type: 'function', function: { name: 'read_file' } } },
    ]);
    expect(parts[0]!.id).toBe('call_abc');
  });

  it('медиа-части (ADR-115) и части без callId — без изменений', () => {
    const media = { id: 'media-1', type: 'image' as const, data: { blobPath: 'attachments/ab/x' } };
    const legacyTool = { id: 'uuid-legacy', type: 'tool_use' as const, data: { name: 'read_file', args: {} } };
    const parts = withDeterministicPartIds([media, legacyTool]);
    expect(parts[0]!.id).toBe('media-1');
    expect(parts[1]!.id).toBe('uuid-legacy');
  });

  it('идемпотентна: повторный вызов не меняет id', () => {
    const once = withDeterministicPartIds([
      { id: 'uuid-1', type: 'text', data: 'текст' },
      { id: 'uuid-2', type: 'reasoning', data: 'думаю' },
    ]);
    expect(withDeterministicPartIds(once).map((p) => p.id)).toEqual(once.map((p) => p.id));
  });
});
