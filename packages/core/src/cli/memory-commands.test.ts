/**
 * ADR-107: тесты CLI `synth memory …`.
 *
 * Команды вызываются **программно** (`program.parseAsync`) на отдельном
 * `Command`, транспорт — подменённый `fetchImpl` (сети нет): проверяются
 * URL/метод/тело запроса, заголовок `Authorization`, разбор ответа, вывод в
 * `stdout`/`stderr` и код выхода (`process.exitCode`).
 *
 * Ожидание `--wait` детерминировано: `now` и `sleep` инъектированы, поэтому
 * тест не ждёт реального времени (таймаут «вечного building» срабатывает за
 * один опрос).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Command } from 'commander';

import { createMemoryCommand } from './memory-commands.js';

/** Зафиксированный запрос к API. */
interface FetchCall {
  url: string;
  method: string;
  authorization?: string;
  body?: unknown;
}

/** Ответчик на запрос (очередь — по порядку вызовов). */
type Responder = (call: FetchCall) => Response;

/** Прежний `process.exitCode` — восстанавливается после каждого теста. */
const originalExitCode = process.exitCode;

beforeEach(() => {
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = originalExitCode;
});

/** JSON-ответ сервера. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Подменённый `fetch`: пишет вызовы и отвечает по очереди ответчиков. */
function makeFetch(responders: Responder[]): { impl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const impl = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const headers = new Headers(init?.headers);
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    const call: FetchCall = {
      url,
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization') ?? undefined,
      body: raw ? JSON.parse(raw) : undefined,
    };
    calls.push(call);
    const responder = responders.shift();
    if (!responder) throw new Error(`Неожиданный запрос: ${call.method} ${call.url}`);
    return responder(call);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** Параметры прогона CLI. */
interface RunOptions {
  /** Очередь ответов сервера. */
  responders: Responder[];
  /** Токен подключения (пустой — «не задан API-ключ»). */
  token?: string;
  /** Базовый URL инстанса. */
  baseUrl?: string;
  /** Инъекция времени (дедлайн `--wait`). */
  now?: () => number;
  /** Инъекция паузы между опросами. */
  sleep?: (ms: number) => Promise<void>;
  /** Интервал опроса, мс. */
  pollIntervalMs?: number;
}

/** Итог прогона CLI. */
interface RunResult {
  code: number;
  out: string;
  err: string;
  calls: FetchCall[];
}

/** Выполнить `synth memory …` программно на стенде. */
async function runMemory(args: string[], opts: RunOptions): Promise<RunResult> {
  const { impl, calls } = makeFetch(opts.responders);
  const outLines: string[] = [];
  const errLines: string[] = [];

  const program = new Command().name('synth');
  program.exitOverride();
  program.addCommand(
    createMemoryCommand({
      resolveConnection: async () => ({
        baseUrl: opts.baseUrl ?? 'http://127.0.0.1:5000',
        token: opts.token ?? 'test-token',
      }),
      fetchImpl: impl,
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
    }),
  );

  await program.parseAsync(['node', 'synth', 'memory', ...args]);

  return {
    code: typeof process.exitCode === 'number' ? process.exitCode : 0,
    out: outLines.join('\n'),
    err: errLines.join('\n'),
    calls,
  };
}

/** Снимок статуса портала памяти (ответ `GET /memory/status`). */
const STATUS_BODY = {
  provider: { id: 'plugin:synth-plugin-memory', mode: 'inline', active: true },
  readiness: 'ready',
  namespace: 'plugin:synth-plugin-memory',
  facts: { total: 12, active: 8 },
  indexes: { total: 2, ready: 1, stale: 1, failed: 0, building: 0 },
};

describe('synth memory status', () => {
  it('--json → запрос к /api/v2/memory/status с Bearer и печать JSON', async () => {
    const result = await runMemory(['status', '--json'], {
      responders: [() => json(200, STATUS_BODY)],
    });

    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.url).toBe('http://127.0.0.1:5000/api/v2/memory/status');
    expect(result.calls[0]?.method).toBe('GET');
    expect(result.calls[0]?.authorization).toBe('Bearer test-token');
    expect(JSON.parse(result.out)).toEqual(STATUS_BODY);
  });

  it('человекочитаемый вывод: готовность, провайдер, счётчики', async () => {
    const result = await runMemory(['status'], {
      responders: [() => json(200, STATUS_BODY)],
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain('Готовность: ready');
    expect(result.out).toContain('активен');
    expect(result.out).toContain('Факты: всего 12, активных 8');
    expect(result.out).toContain('Индексы: всего 2');
  });
});

describe('synth memory list', () => {
  it('фильтры проекта и состояния уходят в query, печатается таблица', async () => {
    const result = await runMemory(['list', '--project', 'p1', '--state', 'ready'], {
      responders: [
        () =>
          json(200, {
            items: [
              {
                id: 'idx_1',
                name: 'docs',
                projectId: 'p1',
                source: { kind: 'files', filter: '**/*.md' },
                state: 'ready',
                generation: 3,
                stats: { chunks: 7 },
                updatedAt: '2026-10-25T10:00:00.000Z',
              },
            ],
            total: 1,
          }),
      ],
    });

    expect(result.code).toBe(0);
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/indexes?projectId=p1&state=ready',
    );
    expect(result.out).toContain('idx_1');
    expect(result.out).toContain('docs');
    expect(result.out).toContain('Всего: 1');
  });

  it('--scope instance → фильтр области уходит в query, в таблице видна scope', async () => {
    const result = await runMemory(['list', '--scope', 'instance'], {
      responders: [
        () =>
          json(200, {
            items: [
              {
                id: 'idx_2',
                name: 'facts',
                scope: 'instance',
                source: { kind: 'facts' },
                state: 'ready',
                generation: 1,
                stats: { chunks: 3 },
              },
            ],
            total: 1,
          }),
      ],
    });

    expect(result.code).toBe(0);
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/indexes?scope=instance',
    );
    // Колонка области видна и в шапке, и в строке индекса.
    expect(result.out).toMatch(/SCOPE/i);
    expect(result.out).toContain('instance');
  });

  it('недопустимый --scope → код 1 (VALIDATION_ERROR), запрос не отправляется', async () => {
    const result = await runMemory(['list', '--scope', 'global'], { responders: [] });

    expect(result.code).toBe(1);
    expect(result.err).toContain('VALIDATION_ERROR');
    expect(result.err).toContain('project | instance');
    expect(result.calls).toHaveLength(0);
  });
});

describe('synth memory index', () => {
  it('создание индекса: тело {name, source:{kind,filter}, scope, projectId}, печать id', async () => {
    const result = await runMemory(
      ['index', 'p1', '--name', 'docs', '--source', 'files', '--filter', '**/*.md'],
      {
        responders: [
          () =>
            json(202, {
              index: { id: 'idx_1', state: 'building' },
              message: 'Индекс памяти создан',
            }),
        ],
      },
    );

    expect(result.code).toBe(0);
    expect(result.calls[0]?.method).toBe('POST');
    expect(result.calls[0]?.url).toBe('http://127.0.0.1:5000/api/v2/memory/indexes');
    expect(result.calls[0]?.body).toEqual({
      name: 'docs',
      source: { kind: 'files', filter: '**/*.md' },
      scope: 'project',
      projectId: 'p1',
    });
    expect(result.out).toContain('idx_1');
    expect(result.out).toContain('building');
  });

  it('--scope instance --source facts без projectId → тело без projectId', async () => {
    const result = await runMemory(
      ['index', '--scope', 'instance', '--source', 'facts', '--name', 'facts'],
      {
        responders: [() => json(202, { index: { id: 'idx_3', state: 'building' } })],
      },
    );

    expect(result.code).toBe(0);
    expect(result.calls[0]?.method).toBe('POST');
    expect(result.calls[0]?.body).toEqual({
      name: 'facts',
      source: { kind: 'facts' },
      scope: 'instance',
    });
    expect(result.calls[0]?.body).not.toHaveProperty('projectId');
  });

  it('--scope instance --source facts с projectId → projectId в тело не уходит', async () => {
    const result = await runMemory(['index', 'p1', '--scope', 'instance', '--source', 'facts'], {
      responders: [() => json(202, { index: { id: 'idx_3', state: 'building' } })],
    });

    expect(result.code).toBe(0);
    expect(result.calls[0]?.body).toEqual({
      source: { kind: 'facts' },
      scope: 'instance',
    });
  });

  it('--scope instance (files) → projectId обязателен и уходит в тело как источник корпуса', async () => {
    const result = await runMemory(['index', 'p1', '--scope', 'instance'], {
      responders: [() => json(202, { index: { id: 'idx_4', state: 'building' } })],
    });

    expect(result.code).toBe(0);
    expect(result.calls[0]?.body).toEqual({
      source: { kind: 'files' },
      scope: 'instance',
      projectId: 'p1',
    });
  });

  it('--scope project без projectId → код 1, запрос не отправляется', async () => {
    const result = await runMemory(['index', '--scope', 'project'], { responders: [] });

    expect(result.code).toBe(1);
    expect(result.err).toContain('VALIDATION_ERROR');
    expect(result.err).toContain('projectId');
    expect(result.calls).toHaveLength(0);
  });

  it('--scope instance без projectId (источник files) → код 1, запрос не отправляется', async () => {
    const result = await runMemory(['index', '--scope', 'instance'], { responders: [] });

    expect(result.code).toBe(1);
    expect(result.err).toContain('VALIDATION_ERROR');
    expect(result.err).toContain('projectId');
    expect(result.calls).toHaveLength(0);
  });

  it('недопустимый --scope → код 1 (VALIDATION_ERROR), запрос не отправляется', async () => {
    const result = await runMemory(['index', 'p1', '--scope', 'global'], { responders: [] });

    expect(result.code).toBe(1);
    expect(result.err).toContain('VALIDATION_ERROR');
    expect(result.err).toContain('project | instance');
    expect(result.calls).toHaveLength(0);
  });

  it('--wait: опрос состояния building → ready, не менее двух обращений', async () => {
    const result = await runMemory(['index', 'p1', '--wait'], {
      responders: [
        () => json(202, { index: { id: 'idx_1', state: 'building' } }),
        () => json(200, { items: [{ id: 'idx_1', state: 'building' }], total: 1 }),
        () =>
          json(200, {
            items: [{ id: 'idx_1', state: 'ready', generation: 2, stats: { chunks: 5 } }],
            total: 1,
          }),
      ],
      pollIntervalMs: 0,
      sleep: async () => {},
    });

    expect(result.code).toBe(0);
    const polls = result.calls.filter((call) => call.method === 'GET');
    expect(polls.length).toBeGreaterThanOrEqual(2);
    expect(result.out).toContain('Индекс готов');
  });

  it('--wait --timeout 1 при вечном building → код 1 и сообщение о таймауте', async () => {
    let clock = 0;
    const result = await runMemory(['index', 'p1', '--wait', '--timeout', '1'], {
      responders: [
        () => json(202, { index: { id: 'idx_1', state: 'building' } }),
        () => json(200, { items: [{ id: 'idx_1', state: 'building' }], total: 1 }),
        () => json(200, { items: [{ id: 'idx_1', state: 'building' }], total: 1 }),
      ],
      now: () => (clock += 1000),
      pollIntervalMs: 0,
      sleep: async () => {},
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('TIMEOUT');
    expect(result.err).toContain('таймаут');
  });

  it('неизвестный вид источника → код 1 и перечень допустимых значений', async () => {
    const result = await runMemory(['index', 'p1', '--source', 'wiki'], {
      responders: [],
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('VALIDATION_ERROR');
    expect(result.err).toContain('files | facts');
    expect(result.calls).toHaveLength(0);
  });
});

describe('synth memory rebuild', () => {
  it('пересборка: POST /memory/indexes/:id/rebuild', async () => {
    const result = await runMemory(['rebuild', 'idx_1'], {
      responders: [() => json(202, { index: { id: 'idx_1', state: 'building' } })],
    });

    expect(result.code).toBe(0);
    expect(result.calls[0]?.method).toBe('POST');
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/indexes/idx_1/rebuild',
    );
    expect(result.out).toContain('idx_1');
  });
});

describe('synth memory drop', () => {
  it('без --yes → отказ (код 1) и DELETE не отправляется', async () => {
    const result = await runMemory(['drop', 'idx_1'], { responders: [] });

    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(0);
    expect(result.err).toContain('--yes');
  });

  it('с --yes → DELETE /memory/indexes/:id (204)', async () => {
    const result = await runMemory(['drop', 'idx_1', '--yes'], {
      responders: [() => new Response(null, { status: 204 })],
    });

    expect(result.code).toBe(0);
    expect(result.calls[0]?.method).toBe('DELETE');
    expect(result.calls[0]?.url).toBe('http://127.0.0.1:5000/api/v2/memory/indexes/idx_1');
    expect(result.out).toContain('idx_1');
  });

  it('--json → печать JSON без украшений', async () => {
    const result = await runMemory(['drop', 'idx_1', '--yes', '--json'], {
      responders: [() => new Response(null, { status: 204 })],
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ id: 'idx_1', deleted: true });
  });
});

describe('synth memory providers', () => {
  const PROVIDERS_BODY = {
    providers: [
      {
        name: 'synth-memory',
        title: 'Память Synth',
        description: 'Факты с provenance',
        capabilities: ['search', 'write'],
        version: '1.0.0',
        trustLevel: 'verified',
      },
    ],
    missing: ['gone-memory'],
  };

  it('--json → GET /memory/providers и печать JSON', async () => {
    const result = await runMemory(['providers', '--json'], {
      responders: [() => json(200, PROVIDERS_BODY)],
    });

    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.url).toBe('http://127.0.0.1:5000/api/v2/memory/providers');
    expect(result.calls[0]?.method).toBe('GET');
    expect(JSON.parse(result.out)).toEqual(PROVIDERS_BODY);
  });

  it('человекочитаемый вывод: провайдеры, возможности и отсутствующие имена', async () => {
    const result = await runMemory(['providers'], {
      responders: [() => json(200, PROVIDERS_BODY)],
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain('Провайдеры памяти: 1');
    expect(result.out).toContain('synth-memory v1.0.0 — Память Synth');
    expect(result.out).toContain('capabilities: search, write');
    expect(result.out).toContain('Нет на инстансе (указаны в проектах): gone-memory');
  });

  it('пустой список → понятное сообщение', async () => {
    const result = await runMemory(['providers'], {
      responders: [() => json(200, { providers: [], missing: [] })],
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain('Провайдеры памяти не установлены');
  });
});

describe('synth memory stats', () => {
  const STATS_BODY = {
    provider: 'synth-memory',
    namespace: 'plugin:synth-memory',
    projectId: 'p-1',
    facts: {
      total: 5,
      byStatus: { candidate: 1, active: 4, superseded: 0, retracted: 0 },
      byAudience: { agent: 1, shared: 4 },
      byScope: { project: 2, projects: 1, instance: 2 },
    },
    indexes: { total: 2, byState: { building: 0, ready: 1, stale: 1, failed: 0 } },
  };

  it('--provider + --project → stats с projectId в query, человекочитаемый вывод', async () => {
    const result = await runMemory(
      ['stats', '--provider', 'synth-memory', '--project', 'p-1'],
      { responders: [() => json(200, STATS_BODY)] },
    );

    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-memory/stats?projectId=p-1',
    );
    expect(result.out).toContain('Провайдер: synth-memory');
    expect(result.out).toContain('Скоуп: проект p-1');
    expect(result.out).toContain('Факты: всего 5');
    expect(result.out).toContain('Аудитория: agent 1, shared 4');
    expect(result.out).toContain('Скоуп: project 2, projects 1, instance 2');
    expect(result.out).toContain('Индексы: всего 2');
  });

  it('--json → печать JSON-ответа', async () => {
    const result = await runMemory(['stats', '--provider', 'synth-memory', '--json'], {
      responders: [() => json(200, { ...STATS_BODY, projectId: null })],
    });
    expect(result.code).toBe(0);
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-memory/stats',
    );
    expect(JSON.parse(result.out)).toEqual({ ...STATS_BODY, projectId: null });
  });

  it('без --provider: провайдер берётся из проекта (GET /memory/status?projectId=)', async () => {
    const result = await runMemory(['stats', '--project', 'p-1'], {
      responders: [
        () => json(200, STATUS_BODY),
        () => json(200, STATS_BODY),
      ],
    });

    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(2);
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/status?projectId=p-1',
    );
    expect(result.calls[1]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-plugin-memory/stats?projectId=p-1',
    );
    expect(result.out).toContain('Провайдер: synth-memory');
  });

  it('без --provider и без --project: первый активный из GET /memory/providers', async () => {
    const result = await runMemory(['stats'], {
      responders: [
        () => json(200, { providers: [{ name: 'synth-memory' }], missing: [] }),
        () => json(200, { ...STATS_BODY, projectId: null }),
      ],
    });
    expect(result.code).toBe(0);
    expect(result.calls[1]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-memory/stats',
    );
  });

  it('нет активных провайдеров → код 1 PROVIDER_REQUIRED, stats не запрашивается', async () => {
    const result = await runMemory(['stats'], {
      responders: [() => json(200, { providers: [], missing: [] })],
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain('PROVIDER_REQUIRED');
    expect(result.calls).toHaveLength(1);
  });
});

describe('synth memory clear', () => {
  const CLEAR_BODY = {
    provider: 'synth-memory',
    projectId: 'p-1',
    deletedFacts: 4,
    deletedIndexes: 2,
  };

  it('без --yes → отказ (код 1) и DELETE не отправляется', async () => {
    const result = await runMemory(
      ['clear', '--provider', 'synth-memory', '--project', 'p-1'],
      { responders: [] },
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain('--yes');
    expect(result.calls).toHaveLength(0);
  });

  it('--project + --yes → DELETE /providers/:name/data?projectId=, печать счётчиков', async () => {
    const result = await runMemory(
      ['clear', '--provider', 'synth-memory', '--project', 'p-1', '--yes'],
      { responders: [() => json(200, CLEAR_BODY)] },
    );
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.method).toBe('DELETE');
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-memory/data?projectId=p-1',
    );
    expect(result.out).toContain('Очищено: провайдер synth-memory');
    expect(result.out).toContain('проект p-1');
    expect(result.out).toContain('фактов 4, индексов 2');
  });

  it('--scope instance + --yes → DELETE с scope=instance, --json печатает JSON', async () => {
    const result = await runMemory(
      ['clear', '--provider', 'synth-memory', '--scope', 'instance', '--yes', '--json'],
      { responders: [() => json(200, { ...CLEAR_BODY, projectId: null })] },
    );
    expect(result.code).toBe(0);
    expect(result.calls[0]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-memory/data?scope=instance',
    );
    expect(JSON.parse(result.out)).toEqual({ ...CLEAR_BODY, projectId: null });
  });

  it('без адреса / оба адреса / неверный scope → код 1 VALIDATION_ERROR, запросов нет', async () => {
    for (const args of [
      ['clear', '--provider', 'synth-memory', '--yes'],
      ['clear', '--provider', 'synth-memory', '--project', 'p-1', '--scope', 'instance', '--yes'],
      ['clear', '--provider', 'synth-memory', '--scope', 'project', '--yes'],
    ]) {
      const result = await runMemory(args, { responders: [] });
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.err, args.join(' ')).toContain('VALIDATION_ERROR');
      expect(result.calls, args.join(' ')).toHaveLength(0);
    }
  });

  it('без --provider провайдер резолвится как у stats (по проекту)', async () => {
    const result = await runMemory(['clear', '--project', 'p-1', '--yes'], {
      responders: [
        () => json(200, STATUS_BODY),
        () => json(200, CLEAR_BODY),
      ],
    });
    expect(result.code).toBe(0);
    expect(result.calls[1]?.method).toBe('DELETE');
    expect(result.calls[1]?.url).toBe(
      'http://127.0.0.1:5000/api/v2/memory/providers/synth-plugin-memory/data?projectId=p-1',
    );
  });
});

describe('synth memory: ошибки', () => {
  it('HTTP 409 → код и сообщение из тела в stderr, код выхода 1', async () => {
    const result = await runMemory(['status'], {
      responders: [
        () =>
          json(409, {
            error: {
              code: 'MEMORY_PROVIDER_UNAVAILABLE',
              message: 'Провайдер памяти недоступен: плагин памяти не активен',
            },
          }),
      ],
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('MEMORY_PROVIDER_UNAVAILABLE');
    expect(result.err).toContain('Провайдер памяти недоступен');
  });

  it('сетевая ошибка → сообщение в stderr, код выхода 1', async () => {
    const result = await runMemory(['status'], {
      responders: [
        () => {
          throw new Error('connection refused');
        },
      ],
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('NETWORK_ERROR');
    expect(result.err).toContain('connection refused');
  });

  it('без токена → понятная ошибка «не задан API-ключ», запросов нет', async () => {
    const result = await runMemory(['status'], { responders: [], token: '' });

    expect(result.code).toBe(1);
    expect(result.err).toContain('API-ключ');
    expect(result.calls).toHaveLength(0);
  });
});
