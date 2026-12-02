/**
 * Unit-тесты отображения сессии ↔ строка PostgreSQL (ADR-114): привязка к
 * worktree.
 *
 * Живая БД не нужна: проверяется маппинг `serializeSession`/`deserializeSession`
 * (тот же код, что в драйвере) и список колонок/типов (`SESSION_FIELDS`/
 * `SESSION_JSON_FIELDS`), чтобы колонка `worktree` (миграция `023`) реально
 * писалась и читалась.
 */

import { describe, expect, it } from 'vitest';
import type { Message, Session } from '@itphx/synth-shared';
import {
  deserializeMessage,
  deserializeSession,
  deserializeSessionLight,
  deserializeSessionMeta,
  deserializeSessionRetry,
  deserializeSessionWorktree,
  emptySessionChildren,
  messageRow,
  serializeMessage,
  serializeSession,
  type MessageRow,
  type SessionRow,
} from './sessions-mapping.js';
import {
  MESSAGE_FIELDS,
  MESSAGE_JSON_FIELDS,
  MESSAGE_MUTABLE_FIELDS,
  resolveOrd,
  rowValues,
  SESSION_FIELDS,
  SESSION_JSON_FIELDS,
} from './sessions.js';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    title: 'S',
    sessionOrigin: 'user',
    userId: 'u1',
    projectId: 'proj-1',
    messages: [],
    pendingMessages: [],
    status: {},
    settings: {},
    checkpoints: [],
    stickyNotes: [],
    references: [],
    summarizationPending: false,
    canSummarize: false,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  } as Session;
}

/** Строка `sessions` из произвольного объекта (минимальный набор полей). */
function makeRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'sess-1',
    title: 'S',
    icon: null,
    color: null,
    session_origin: 'user',
    parent_id: null,
    branch_point: null,
    plan_approved: null,
    mode: null,
    mode_by_principal: null,
    user_id: 'u1',
    owner_id: null,
    project_id: 'proj-1',
    todos: null,
    prompt_states: null,
    obfuscation_map: null,
    obfuscation_refs: null,
    status: {},
    settings: {},
    mcp_servers: null,
    pending_messages: [],
    steer_inbox: [],
    current_stream: null,
    summarization_pending: false,
    can_summarize: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    expires_at: null,
    archived_at: null,
    archived_by_project: false,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
    input_cost: 0,
    output_cost: 0,
    cache_read_cost: 0,
    cache_write_cost: 0,
    cache_hit_rate: null,
    ...overrides,
  } as SessionRow;
}

describe('PG-маппинг сообщения: модель хода и шага (ADR-118)', () => {
  function makeMessage(overrides: Partial<Message> = {}): Message {
    return {
      id: 'msg-1',
      role: 'assistant',
      seq: 1,
      origin: 'local',
      parts: [],
      content: 'answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabled: false,
      pinned: false,
      hidden: false,
      ...overrides,
    } as Message;
  }

  it('serializeMessage кладёт ord/turn_id/step_index/status (snake_case)', () => {
    const row = serializeMessage(makeMessage({
      ord: 7,
      turnId: 'turn-1',
      stepIndex: 2,
      status: 'completed',
    }));

    expect(row.ord).toBe(7);
    expect(row.turn_id).toBe('turn-1');
    expect(row.step_index).toBe(2);
    expect(row.status).toBe('completed');
  });

  it('round-trip: порядок/ход/шаг/статус переживают запись/чтение', () => {
    const message = makeMessage({
      ord: 7,
      turnId: 'turn-1',
      stepIndex: 2,
      status: 'streaming',
    });
    const row = messageRow(message, 'sess-1');
    const loaded = deserializeMessage({
      ...(row as unknown as MessageRow),
      parts: serializeMessage(message).parts,
    });

    expect(loaded.ord).toBe(7);
    expect(loaded.turnId).toBe('turn-1');
    expect(loaded.stepIndex).toBe(2);
    expect(loaded.status).toBe('streaming');
  });

  it('ADR-126: mentions переживают запись/чтение (jsonb)', () => {
    const mentions = [{ kind: 'user' as const, id: 'alice', label: 'alice', span: { start: 0, end: 6 } }];
    const message = makeMessage({ mentions });
    const row = messageRow(message, 'sess-1');
    const loaded = deserializeMessage({
      ...(row as unknown as MessageRow),
      parts: serializeMessage(message).parts,
    });

    expect(serializeMessage(message).mentions).toEqual(mentions);
    expect(loaded.mentions).toEqual(mentions);
    expect(MESSAGE_FIELDS).toContain('mentions');
    expect(MESSAGE_JSON_FIELDS.has('mentions')).toBe(true);
  });

  it('legacy-строка без колонок читается как undefined (без дефолтов)', () => {
    const loaded = deserializeMessage({
      id: 'msg-legacy',
      seq: 1,
      role: 'assistant',
      origin: 'local',
      content: 'старый',
      parts: [],
      created_at: '2026-01-01T00:00:00.000Z',
    });
    expect(loaded.ord).toBeUndefined();
    expect(loaded.turnId).toBeUndefined();
    expect(loaded.stepIndex).toBeUndefined();
    expect(loaded.status).toBeUndefined();
  });

  it('неизвестный статус читается как undefined (fail-soft)', () => {
    const loaded = deserializeMessage({
      id: 'msg-1',
      seq: 1,
      role: 'assistant',
      origin: 'local',
      content: 'x',
      parts: [],
      status: 'мусор',
      created_at: '2026-01-01T00:00:00.000Z',
    });
    expect(loaded.status).toBeUndefined();
  });

  it('колонки есть в списке и не в jsonb-наборе', () => {
    for (const field of ['ord', 'turn_id', 'step_index', 'status']) {
      expect(MESSAGE_FIELDS).toContain(field);
      expect(MESSAGE_JSON_FIELDS.has(field)).toBe(false);
    }
  });

  it('ord не перенумеровывается обновлением: в изменяемых колонках его нет', () => {
    // `updateMessage` пишет `ord` отдельной фразой `COALESCE(messages.ord, …)` —
    // уже выданное значение не перетирается (ADR-118 §2).
    expect(MESSAGE_MUTABLE_FIELDS).not.toContain('ord');
    expect(MESSAGE_MUTABLE_FIELDS).toContain('turn_id');
    expect(MESSAGE_MUTABLE_FIELDS).toContain('step_index');
    expect(MESSAGE_MUTABLE_FIELDS).toContain('status');
  });
});

describe('resolveOrd: монотонный счётчик порядка записи (ADR-118 §2)', () => {
  it('запрошенный ord меньше последнего выданного → выдаётся max+1 (назад не идёт)', () => {
    // Материализация записи бывает позже приёма: реплика ждала в очереди, пока
    // шаги хода получили свои `ord`. Сохранить запрошенный номер — значит
    // поставить её выше записи, созданной раньше.
    expect(resolveOrd(5, 9)).toBe(9);
    expect(resolveOrd(0, 1)).toBe(1);
    expect(resolveOrd(-3, 1)).toBe(1);
  });

  it('запрошенный ord равен/больше max+1 → сохраняется (импорт, перенос)', () => {
    expect(resolveOrd(9, 9)).toBe(9);
    expect(resolveOrd(42, 9)).toBe(42);
  });

  it('ord без значения берётся из max(ord)+1 по сессии', () => {
    expect(resolveOrd(undefined, 9)).toBe(9);
    expect(resolveOrd(null, 9)).toBe(9);
    expect(resolveOrd(Number.NaN, 9)).toBe(9);
  });
});

describe('PG-маппинг сессии: привязка к worktree (ADR-114)', () => {
  it('serializeSession кладёт привязку в snake_case-объект', () => {
    const row = serializeSession(
      makeSession({
        worktree: {
          worktreeId: 'wkt_1',
          projectId: 'proj-1',
          repoPath: 'repo',
          directory: '/ws/.worktrees/proj-1/feature-x',
          branch: 'feature/x',
        },
      }),
    );

    expect(row.worktree).toEqual({
      worktree_id: 'wkt_1',
      project_id: 'proj-1',
      repo_path: 'repo',
      directory: '/ws/.worktrees/proj-1/feature-x',
      branch: 'feature/x',
    });
  });

  it('round-trip: привязка переживает запись/чтение', () => {
    const worktree = {
      worktreeId: 'wkt_1',
      projectId: 'proj-1',
      repoPath: 'repo',
      directory: '/ws/.worktrees/proj-1/feature-x',
      branch: 'feature/x',
    };
    const row = serializeSession(makeSession({ worktree }));
    const loaded = deserializeSession(makeRow({ worktree: row.worktree }), emptySessionChildren());
    expect(loaded.worktree).toEqual(worktree);
  });

  it('колонка `worktree` есть в списке колонок и она jsonb', () => {
    expect(SESSION_FIELDS).toContain('worktree');
    expect(SESSION_JSON_FIELDS.has('worktree')).toBe(true);

    // Значение уходит в БД jsonb-строкой, а не «undefined».
    const row = serializeSession(
      makeSession({
        worktree: {
          worktreeId: 'wkt_1',
          projectId: 'proj-1',
          directory: '/ws/.worktrees/proj-1/x',
          branch: 'main',
        },
      }),
    );
    const [value] = rowValues(row, ['worktree'], SESSION_JSON_FIELDS);
    expect(typeof value).toBe('string');
    expect(JSON.parse(value as string).worktree_id).toBe('wkt_1');
  });

  it('запись без привязки → NULL, чтение → undefined (прежнее поведение)', () => {
    const row = serializeSession(makeSession());
    expect(row.worktree).toBeNull();

    const [value] = rowValues(row, ['worktree'], SESSION_JSON_FIELDS);
    expect(value).toBeNull();

    const loaded = deserializeSession(makeRow({ worktree: null }), emptySessionChildren());
    expect(loaded.worktree).toBeUndefined();
  });

  it('частичные значения терпятся: без worktree_id/directory привязка игнорируется', () => {
    expect(deserializeSessionWorktree({ project_id: 'p', branch: 'main' })).toBeUndefined();
    expect(deserializeSessionWorktree({ worktree_id: 'wkt_1' })).toBeUndefined();
    expect(deserializeSessionWorktree(null)).toBeUndefined();
    expect(deserializeSessionWorktree('строка')).toBeUndefined();

    // Недостающие project_id/branch — пустая строка (поле необязательное).
    expect(deserializeSessionWorktree({ worktree_id: 'wkt_1', directory: '/d' })).toEqual({
      worktreeId: 'wkt_1',
      projectId: '',
      directory: '/d',
      branch: '',
    });
  });
});

describe('PG-маппинг сессии: ссылки обфускации (PROP-145 шаг 4a)', () => {
  /** Ссылки «плейсхолдер → запись vault»: значений в них нет по построению. */
  const REFS = {
    '⟦SYNTH_SECRET_1⟧': { scope: 'instance' as const, projectId: null, secretId: 'sec_inst_1' },
    '⟦SYNTH_SECRET_2⟧': { scope: 'project' as const, projectId: 'proj-1', secretId: 'sec_proj_1' },
  };

  it('serializeSession кладёт ссылки в колонку obfuscation_refs', () => {
    const row = serializeSession(makeSession({ obfuscationRefs: REFS }));

    expect(row.obfuscation_refs).toEqual(REFS);
    // Карта обфускации — отдельный носитель (legacy), не смешивается.
    expect(row.obfuscation_map).toBeNull();
  });

  it('round-trip: ссылки переживают запись/чтение (mutateMeta → load)', () => {
    const row = serializeSession(makeSession({ obfuscationRefs: REFS }));
    const loaded = deserializeSession(
      makeRow({ obfuscation_refs: row.obfuscation_refs }),
      emptySessionChildren(),
    );

    expect(loaded.obfuscationRefs).toEqual(REFS);
    expect(loaded.obfuscationMap).toBeUndefined();
  });

  it('ссылки и legacy-карта живут вместе и не перетирают друг друга', () => {
    const map = { '⟦SYNTH_SECRET_3⟧': 'sk-legacy-value' };
    const row = serializeSession(makeSession({ obfuscationMap: map, obfuscationRefs: REFS }));
    const loaded = deserializeSession(
      makeRow({ obfuscation_map: row.obfuscation_map, obfuscation_refs: row.obfuscation_refs }),
      emptySessionChildren(),
    );

    expect(loaded.obfuscationMap).toEqual(map);
    expect(loaded.obfuscationRefs).toEqual(REFS);
  });

  it('колонка `obfuscation_refs` есть в списке колонок и она jsonb (миграция 043)', () => {
    expect(SESSION_FIELDS).toContain('obfuscation_refs');
    expect(SESSION_JSON_FIELDS.has('obfuscation_refs')).toBe(true);

    // Значение уходит в БД jsonb-строкой, а не «undefined» (иначе молча NULL).
    const row = serializeSession(makeSession({ obfuscationRefs: REFS }));
    const [value] = rowValues(row, ['obfuscation_refs'], SESSION_JSON_FIELDS);
    expect(typeof value).toBe('string');
    expect(JSON.parse(value as string)).toEqual(REFS);
  });

  it('сессия без ссылок → NULL, чтение → undefined (legacy-записи и новые без секретов)', () => {
    const row = serializeSession(makeSession());
    expect(row.obfuscation_refs).toBeNull();

    const [value] = rowValues(row, ['obfuscation_refs'], SESSION_JSON_FIELDS);
    expect(value).toBeNull();

    const loaded = deserializeSession(makeRow({ obfuscation_refs: null }), emptySessionChildren());
    expect(loaded.obfuscationRefs).toBeUndefined();
  });

  it('строка без колонки (до миграции 043) читается как undefined', () => {
    const row = makeRow();
    delete (row as { obfuscation_refs?: unknown }).obfuscation_refs;

    expect(deserializeSession(row, emptySessionChildren()).obfuscationRefs).toBeUndefined();
  });
});

describe('PG-маппинг сессии: живой ход и состояние ретрая (ADR-118)', () => {
  it('current_stream без хода пишется как turn_id: null, читается как turnId === undefined', () => {
    const row = serializeSession(makeSession({
      currentStream: {
        streamId: 'stream-1',
        message: 'в работе',
        startedAt: '2026-01-01T00:00:00.000Z',
        cancelled: false,
      },
    }));

    const currentStream = row.current_stream as Record<string, unknown>;
    expect(currentStream.turn_id).toBeNull();

    const loaded = deserializeSession(
      makeRow({ current_stream: currentStream }),
      emptySessionChildren(),
    );
    expect(loaded.currentStream!.streamId).toBe('stream-1');
    expect(loaded.currentStream!.turnId).toBeUndefined();
  });

  it('serializeSession кладёт состояние ретрая в snake_case-объект', () => {
    const row = serializeSession(makeSession({
      retry: {
        streamId: 'stream-9',
        attempt: 2,
        maxRetries: 3,
        retryAt: '2026-01-01T00:00:05.000Z',
        error: 'timeout',
      },
    }));

    expect(row.retry).toEqual({
      stream_id: 'stream-9',
      attempt: 2,
      max_retries: 3,
      retry_at: '2026-01-01T00:00:05.000Z',
      error: 'timeout',
    });
  });

  it('round-trip: состояние ретрая переживает запись/чтение', () => {
    const retry = {
      streamId: 'stream-9',
      attempt: 1,
      maxRetries: 3,
      retryAt: '2026-01-01T00:00:05.000Z',
    };
    const row = serializeSession(makeSession({ retry }));
    const loaded = deserializeSession(makeRow({ retry: row.retry }), emptySessionChildren());
    expect(loaded.retry).toEqual(retry);
  });

  it('колонка `retry` есть в списке колонок и она jsonb', () => {
    expect(SESSION_FIELDS).toContain('retry');
    expect(SESSION_JSON_FIELDS.has('retry')).toBe(true);

    const row = serializeSession(makeSession({
      retry: {
        streamId: 'stream-9',
        attempt: 1,
        maxRetries: 3,
        retryAt: '2026-01-01T00:00:05.000Z',
      },
    }));
    const [value] = rowValues(row, ['retry'], SESSION_JSON_FIELDS);
    expect(typeof value).toBe('string');
    expect(JSON.parse(value as string).stream_id).toBe('stream-9');
  });

  it('запись без ретрая → NULL, чтение → undefined (прежнее поведение)', () => {
    const row = serializeSession(makeSession());
    expect(row.retry).toBeNull();

    const [value] = rowValues(row, ['retry'], SESSION_JSON_FIELDS);
    expect(value).toBeNull();

    const loaded = deserializeSession(makeRow({ retry: null }), emptySessionChildren());
    expect(loaded.retry).toBeUndefined();
  });

  it('битое значение ретрая игнорируется (fail-soft)', () => {
    expect(deserializeSessionRetry({ attempt: 1 })).toBeUndefined();
    expect(deserializeSessionRetry(null)).toBeUndefined();
    expect(deserializeSessionRetry('строка')).toBeUndefined();
  });
});

describe('PG-маппинг сообщения: подпись thinking (Anthropic)', () => {
  function makeMessage(overrides: Partial<Message> = {}): Message {
    return {
      id: 'msg-1',
      role: 'assistant',
      seq: 1,
      origin: 'local',
      parts: [],
      content: 'answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabled: false,
      pinned: false,
      hidden: false,
      ...overrides,
    } as Message;
  }

  it('serializeMessage кладёт подпись и redacted-блоки (snake_case)', () => {
    const row = serializeMessage(makeMessage({
      reasoning: 'размышление',
      reasoningSignature: 'sig-1',
      reasoningRedacted: ['opaque-1', 'opaque-2'],
    }));

    expect(row.reasoning).toBe('размышление');
    expect(row.reasoning_signature).toBe('sig-1');
    expect(row.reasoning_redacted).toEqual(['opaque-1', 'opaque-2']);
  });

  it('round-trip: подпись (в т.ч. пустая) и redacted-блоки переживают запись/чтение', () => {
    const serialized = serializeMessage(makeMessage({
      reasoning: 'r',
      reasoningSignature: 'sig-1',
      reasoningRedacted: ['opaque-1'],
    }));
    const row = messageRow(makeMessage({
      reasoning: 'r',
      reasoningSignature: 'sig-1',
      reasoningRedacted: ['opaque-1'],
    }), 'sess-1');

    const loaded = deserializeMessage({
      ...(row as unknown as MessageRow),
      parts: serialized.parts,
    });
    expect(loaded.reasoning).toBe('r');
    expect(loaded.reasoningSignature).toBe('sig-1');
    expect(loaded.reasoningRedacted).toEqual(['opaque-1']);

    // Пустая подпись — валидное значение, не «нет подписи».
    const empty = deserializeMessage({
      ...(row as unknown as MessageRow),
      parts: serialized.parts,
      reasoning_signature: '',
      reasoning_redacted: null,
    });
    expect(empty.reasoningSignature).toBe('');
    expect(empty.reasoningRedacted).toBeUndefined();
  });

  it('legacy-строка без колонок читается как undefined (без дефолтов)', () => {
    const loaded = deserializeMessage({
      id: 'msg-legacy',
      seq: 1,
      role: 'assistant',
      origin: 'local',
      content: 'старый',
      parts: [],
      reasoning: 'старое размышление',
      created_at: '2026-01-01T00:00:00.000Z',
    });
    expect(loaded.reasoning).toBe('старое размышление');
    expect(loaded.reasoningSignature).toBeUndefined();
    expect(loaded.reasoningRedacted).toBeUndefined();
    // reasoning-часть восстанавливается из `reasoning` (legacy-ветка без parts).
    expect(loaded.parts).toEqual([
      expect.objectContaining({ type: 'text', data: 'старый' }),
      expect.objectContaining({ type: 'reasoning', data: 'старое размышление' }),
    ]);
  });

  it('колонки есть в списке и jsonb-наборе: `reasoning_redacted` уходит в БД jsonb', () => {
    expect(MESSAGE_FIELDS).toContain('reasoning_signature');
    expect(MESSAGE_FIELDS).toContain('reasoning_redacted');
    expect(MESSAGE_JSON_FIELDS.has('reasoning_redacted')).toBe(true);
    expect(MESSAGE_JSON_FIELDS.has('reasoning_signature')).toBe(false);

    const row = serializeMessage(makeMessage({ reasoningRedacted: ['opaque-1'] })) as
      unknown as Record<string, unknown>;
    const [signature, redacted] = rowValues(
      row,
      ['reasoning_signature', 'reasoning_redacted'],
      MESSAGE_JSON_FIELDS,
    );
    expect(signature).toBeNull();
    expect(typeof redacted).toBe('string');
    expect(JSON.parse(redacted as string)).toEqual(['opaque-1']);
  });
});

describe('PG-маппинг сообщения: части reasoning с metadata (Anthropic)', () => {
  function makeMessage(overrides: Partial<Message> = {}): Message {
    return {
      id: 'msg-1',
      role: 'assistant',
      seq: 1,
      origin: 'local',
      parts: [],
      content: 'answer',
      createdAt: '2026-01-01T00:00:00.000Z',
      disabled: false,
      pinned: false,
      hidden: false,
      ...overrides,
    } as Message;
  }

  const messageWithReasoningParts = (): Message => makeMessage({
    parts: [
      { id: 'p-text', type: 'text', data: 'ответ' },
      { id: 'p-a', type: 'reasoning', data: 'блок A', metadata: { signature: 'sig-a' } },
      { id: 'p-b', type: 'reasoning', data: 'блок B', metadata: { signature: 'sig-b' } },
      // redacted_thinking — часть без текста, только opaque-данные.
      { id: 'p-r', type: 'reasoning', data: '', metadata: { redacted: 'opaque-1' } },
    ],
    content: 'ответ',
  });

  it('serializeMessage кладёт metadata части в jsonb-форму', () => {
    const row = serializeMessage(messageWithReasoningParts());
    expect(row.parts).toEqual([
      { id: 'p-text', type: 'text', data: 'ответ' },
      { id: 'p-a', type: 'reasoning', data: 'блок A', metadata: { signature: 'sig-a' } },
      { id: 'p-b', type: 'reasoning', data: 'блок B', metadata: { signature: 'sig-b' } },
      { id: 'p-r', type: 'reasoning', data: '', metadata: { redacted: 'opaque-1' } },
    ]);
  });

  it('round-trip: подписи блоков переживают запись/чтение, content без reasoning', () => {
    const serialized = serializeMessage(messageWithReasoningParts());
    const row = messageRow(messageWithReasoningParts(), 'sess-1');
    const loaded = deserializeMessage({
      ...(row as unknown as MessageRow),
      parts: serialized.parts,
    });

    const reasoning = loaded.parts.filter((part) => part.type === 'reasoning');
    expect(reasoning.map((part) => part.data)).toEqual(['блок A', 'блок B', '']);
    // Подпись принадлежит своему блоку — порядок и значения сохранены.
    expect(reasoning.map((part) => part.metadata)).toEqual([
      { signature: 'sig-a' },
      { signature: 'sig-b' },
      { redacted: 'opaque-1' },
    ]);

    // `content` — только текст ответа: reasoning-части служебные и в строковую
    // производную не подмешиваются.
    expect(loaded.content).toBe('ответ');
    expect(loaded.content).not.toContain('<reasoning>');
  });

  it('часть reasoning без metadata (legacy) читается как undefined', () => {
    const legacy = makeMessage({
      parts: [
        { id: 'p-text', type: 'text', data: 'ответ' },
        { id: 'p-old', type: 'reasoning', data: 'старый блок' },
      ],
      content: 'ответ',
    });
    const serialized = serializeMessage(legacy);
    expect('metadata' in serialized.parts[1]!).toBe(false);

    const row = messageRow(legacy, 'sess-1');
    const loaded = deserializeMessage({
      ...(row as unknown as MessageRow),
      parts: serialized.parts,
    });
    const reasoning = loaded.parts.find((part) => part.type === 'reasoning')!;
    expect(reasoning.data).toBe('старый блок');
    expect(reasoning.metadata).toBeUndefined();
    expect(loaded.content).toBe('ответ');
  });
});

describe('PG-маппинг сессии: лёгкие проекции loadLight/listLight (ADR-096/ADR-097)', () => {
  function messageFor(content: string): Message {
    return {
      id: `msg-${content}`,
      role: 'user',
      seq: 1,
      origin: 'local',
      parts: [],
      content,
      createdAt: '2026-01-01T00:00:00.000Z',
      disabled: false,
      pinned: false,
      hidden: false,
    } as Message;
  }

  it('deserializeSessionLight очищает историю, но не pendingMessages/steerInbox', () => {
    // Очередь — jsonb-колонки самой sessions: истории не тянут, recovery и
    // автозапуску нужны (иначе in-flight сообщение теряется).
    const row = makeRow({
      pending_messages: [serializeMessage(messageFor('в очереди'))],
      steer_inbox: [serializeMessage(messageFor('вклинивание'))],
    });

    const light = deserializeSessionLight(row);

    expect(light.messages).toEqual([]);
    expect(light.checkpoints).toEqual([]);
    expect(light.pendingMessages.map((m) => m.content)).toEqual(['в очереди']);
    expect(light.steerInbox?.map((m) => m.content)).toEqual(['вклинивание']);
  });

  it('пустая очередь читается как пустые массивы', () => {
    const light = deserializeSessionLight(makeRow());
    expect(light.pendingMessages).toEqual([]);
    expect(light.steerInbox).toEqual([]);
    expect(light.messages).toEqual([]);
  });

  it('deserializeSessionMeta (loadLight) очищает и историю, и очередь', () => {
    // Контракт `SessionRepository.loadLight`: сообщения/чекпоинты/очередь пусты —
    // очередь нужна только `listLight` (recovery/автозапуск).
    const row = makeRow({
      pending_messages: [serializeMessage(messageFor('в очереди'))],
      steer_inbox: [serializeMessage(messageFor('вклинивание'))],
    });

    const meta = deserializeSessionMeta(row);

    expect(meta.messages).toEqual([]);
    expect(meta.checkpoints).toEqual([]);
    expect(meta.pendingMessages).toEqual([]);
    expect(meta.steerInbox).toEqual([]);
    // Остальные метаданные — те же, что у лёгкой проекции.
    expect(meta.id).toBe('sess-1');
    expect(meta.title).toBe('S');
    expect(meta.projectId).toBe('proj-1');
  });

  it('deserializeSessionLight по-прежнему сохраняет очередь (listLight)', () => {
    // Страховка от «сужения» общей проекции: очередь остаётся только у listLight.
    const row = makeRow({
      pending_messages: [serializeMessage(messageFor('в очереди'))],
      steer_inbox: [serializeMessage(messageFor('вклинивание'))],
    });

    const light = deserializeSessionLight(row);
    expect(light.pendingMessages.map((m) => m.content)).toEqual(['в очереди']);
    expect(light.steerInbox?.map((m) => m.content)).toEqual(['вклинивание']);
  });
});

describe('PG-маппинг: маркер каскадного архива (PROP-154, Ф4)', () => {
  it('колонка `archived_by_project` есть в списке колонок и она не jsonb', () => {
    expect(SESSION_FIELDS).toContain('archived_by_project');
    expect(SESSION_JSON_FIELDS.has('archived_by_project')).toBe(false);
  });

  it('serializeSession: маркер пишется как boolean (нет значения → false)', () => {
    // Паритет с DDL (`NOT NULL DEFAULT false`): `undefined` и `false` — одно и то же
    // («не каскадная»), поэтому и в файловом backend поля просто нет.
    expect(serializeSession(makeSession({ archivedByProject: true })).archived_by_project).toBe(true);
    expect(serializeSession(makeSession()).archived_by_project).toBe(false);
    expect(serializeSession(makeSession({ archivedByProject: false })).archived_by_project).toBe(false);
  });

  it('deserializeSession: `true` → archivedByProject, `false`/NULL/legacy → undefined', () => {
    const row = serializeSession(makeSession({ archivedByProject: true }));
    expect(deserializeSession(makeRow({ archived_by_project: true }), emptySessionChildren()).archivedByProject)
      .toBe(true);
    // `false` (default колонки), NULL (гипотетическая строка) и отсутствие
    // значения в legacy-записи читаются одинаково — «не каскадная».
    expect(deserializeSession(makeRow({ archived_by_project: false }), emptySessionChildren()).archivedByProject)
      .toBeUndefined();
    expect(deserializeSession(makeRow({ archived_by_project: null }), emptySessionChildren()).archivedByProject)
      .toBeUndefined();
    expect(deserializeSessionLight(makeRow()).archivedByProject).toBeUndefined();
    // Сериализованная строка реально содержит колонку — она не теряется в INSERT.
    expect(row.archived_by_project).toBe(true);
  });

  it('round-trip: write → read возвращает маркер (колонка не теряется в UPDATE)', () => {
    const row = serializeSession(makeSession({
      archivedAt: '2026-03-01T00:00:00.000Z',
      archivedByProject: true,
    }));
    const restored = deserializeSession(
      makeRow({ archived_at: '2026-03-01T00:00:00.000Z', archived_by_project: true }),
      emptySessionChildren(),
    );

    expect(Object.keys(row)).toContain('archived_by_project');
    expect(restored.archivedByProject).toBe(true);
    expect(restored.archivedAt).toBe('2026-03-01T00:00:00.000Z');
  });
});

describe('PG-маппинг: durable-связка «tool-вызов ↔ ребёнок» (ADR-155 п. 5)', () => {
  it('колонка `parent_call_id` есть в списке колонок и она не jsonb', () => {
    expect(SESSION_FIELDS).toContain('parent_call_id');
    expect(SESSION_JSON_FIELDS.has('parent_call_id')).toBe(false);
  });

  it('serializeSession: id вызова пишется как text (нет значения → NULL)', () => {
    expect(serializeSession(makeSession({ parentCallId: 'call_abc' })).parent_call_id).toBe('call_abc');
    expect(serializeSession(makeSession()).parent_call_id).toBeNull();
  });

  it('deserializeSession: значение → parentCallId, NULL/legacy → undefined', () => {
    expect(
      deserializeSession(makeRow({ parent_call_id: 'call_abc' }), emptySessionChildren()).parentCallId,
    ).toBe('call_abc');
    expect(deserializeSession(makeRow({ parent_call_id: null }), emptySessionChildren()).parentCallId)
      .toBeUndefined();
    // Legacy-строка без колонки читается так же — «связки нет».
    expect(deserializeSessionLight(makeRow()).parentCallId).toBeUndefined();
  });

  it('round-trip: write → read возвращает связку (колонка не теряется при записи)', () => {
    const row = serializeSession(makeSession({ parentId: 'parent-1', parentCallId: 'call_abc' }));
    expect(Object.keys(row)).toContain('parent_call_id');

    const restored = deserializeSession(
      makeRow({ parent_id: 'parent-1', parent_call_id: 'call_abc' }),
      emptySessionChildren(),
    );
    expect(restored.parentCallId).toBe('call_abc');
    expect(restored.parentId).toBe('parent-1'); // родитель — отдельное поле
  });
});
