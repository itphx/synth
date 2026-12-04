/**
 * ADR-155 (аддендум B2): порт ожиданий подтверждения — **durable-привязка**
 * записи к вызову и к паре «действие × цель» Authority-слоя
 * (`pending_approvals.call_id`/`action`/`target`, миграция 053).
 *
 * Живая БД не нужна: подставное соединение ведёт себя как драйвер `pg` —
 * INSERT раскладывает параметры по колонкам **из самого SQL** (порядок и касты
 * берутся из текста запроса), `jsonb`-колонки возвращаются уже разобранным
 * объектом, `timestamptz` приходит как есть (нормализацию делает
 * `toIsoRequired`). Это даёт настоящий round-trip `save → list` без БД:
 * если порт потеряет поле, тест упадёт сравнением записи целиком.
 *
 * Что доказывается:
 * - `action`/`target` пишутся **парно с** `call_id` и в `INSERT`, и в `UPDATE`
 *   (иначе перевзведённое после рестарта ожидание не восстановит привязку, и
 *   ответ носителя гранта получит 403 `unknown_approval` — ADR-106 Ф3);
 * - `target` сериализуется как `jsonb` тем же хелпером, что `arguments`/
 *   `trigger`: формат совпадает с файловой реализацией (`FilePendingApprovalStore`
 *   пишет запись как JSON целиком);
 * - legacy-строка (колонки `NULL`) читается без полей — как в файловой и
 *   in-memory реализациях;
 * - перезапись записи без привязки обнуляет колонки (upsert — полная
 *   перезапись, семантика порта).
 */
import { describe, expect, it } from 'vitest';
import type { PendingApprovalRecord } from '@itphx/synth-core';
import type { PostgresConnection } from '../pool.js';
import type { PortDeps } from './deps.js';
import { PgPendingApprovalRepository } from './pending-approvals.js';

/** Вызов подставного соединения (текст запроса + параметры). */
interface QueryCall {
  text: string;
  params?: unknown[];
}

/** Колонка INSERT и её каст из `VALUES ($n[::cast], …)`. */
interface InsertColumn {
  name: string;
  /** 0-based индекс параметра. */
  paramIndex: number;
  /** Каст из SQL (`jsonb`, `timestamptz`, …) либо `null`. */
  cast: string | null;
}

/**
 * Разобрать `INSERT INTO pending_approvals (…) VALUES (…)`: подставная таблица
 * должна раскладывать параметры **по колонкам из SQL**, иначе round-trip
 * проверял бы знание теста о порядке параметров, а не поведение порта.
 */
function parseInsert(text: string): InsertColumn[] | null {
  const match = /INSERT INTO pending_approvals\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)/.exec(
    text,
  );
  if (!match) return null;
  const columns = match[1]!.split(',').map((column) => column.trim()).filter(Boolean);
  const values = match[2]!.split(',').map((value) => value.trim());
  expect(values).toHaveLength(columns.length);
  return columns.map((name, i) => {
    const [placeholder, cast] = values[i]!.split('::');
    return {
      name,
      paramIndex: Number.parseInt(placeholder!.replace('$', ''), 10) - 1,
      cast: cast ? cast.trim() : null,
    };
  });
}

/** Подставная таблица `pending_approvals` (одна на тест). */
function makeConnection(): {
  connection: PostgresConnection;
  calls: QueryCall[];
  rows: Map<string, Record<string, unknown>>;
} {
  const calls: QueryCall[] = [];
  const rows = new Map<string, Record<string, unknown>>();

  const query = async (text: string, params: unknown[] = []): Promise<unknown[]> => {
    calls.push({ text, params });

    const insertColumns = parseInsert(text);
    if (insertColumns) {
      const row: Record<string, unknown> = {};
      for (const column of insertColumns) {
        const raw = params[column.paramIndex];
        // `pg` отдаёт `jsonb` разобранным объектом — пароль сериализации порта
        // проверяется самим фактом того, что параметр был JSON-строкой.
        if (column.cast === 'jsonb' && typeof raw === 'string') {
          row[column.name] = JSON.parse(raw);
          continue;
        }
        row[column.name] = raw;
      }
      rows.set(String(row.approval_id), row);
      return [];
    }

    if (text.startsWith('SELECT')) {
      const sessionId = text.includes('WHERE session_id = $1') ? params[0] : undefined;
      return [...rows.values()].filter(
        (row) => sessionId === undefined || row.session_id === sessionId,
      );
    }
    return [];
  };

  const connection = {
    schema: 'public',
    query,
    async withTransaction<T>(fn: (tx: { query: typeof query }) => Promise<T>): Promise<T> {
      return fn({ query });
    },
  } as unknown as PostgresConnection;

  return { connection, calls, rows };
}

/** Зависимости порта: нужен только `connection` (остальное — заглушки). */
function makeDeps(connection: PostgresConnection): PortDeps {
  return {
    connection,
    dataDir: '/tmp/synth-pg-pending-approvals-test',
    coreSync: {} as PortDeps['coreSync'],
    trackBackground: () => undefined,
  } as PortDeps;
}

/** Запись ожидания с привязкой Authority-слоя (ADR-106 Ф3). */
function record(
  approvalId: string,
  overrides: Partial<PendingApprovalRecord> = {},
): PendingApprovalRecord {
  return {
    approvalId,
    sessionId: 's1',
    toolName: 'write_file',
    arguments: { path: 'a.txt' },
    reason: 'правило authority: write × path → ask',
    askedAt: '2026-01-01T00:00:00.000Z',
    timeoutMs: 5000,
    ...overrides,
  };
}

describe('PgPendingApprovalRepository — привязка B2 (ADR-155)', () => {
  it('call_id/action/target переживают запись и чтение (round-trip)', async () => {
    const { connection, calls, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    const full = record('ap-bound', {
      callId: 'call_1',
      action: 'write',
      target: { kind: 'path', ref: 'a.txt' },
    });
    await repo.save(full);

    // Колонки привязки идут одной группой (парно с `call_id`): разъехавшийся
    // порядок означал бы, что `action`/`target` пишутся мимо своей колонки.
    const columns = parseInsert(calls[0]!.text)!.map((column) => column.name);
    expect(columns.slice(columns.indexOf('call_id'), columns.indexOf('call_id') + 3)).toEqual([
      'call_id',
      'action',
      'target',
    ]);

    // `target` — jsonb: в параметр уходит JSON-строка (как `arguments`/`trigger`),
    // а в строку таблицы — разобранный объект.
    const targetColumn = parseInsert(calls[0]!.text)!.find((column) => column.name === 'target')!;
    expect(targetColumn.cast).toBe('jsonb');
    expect(typeof calls[0]!.params?.[targetColumn.paramIndex]).toBe('string');
    expect(JSON.parse(String(calls[0]!.params?.[targetColumn.paramIndex]))).toEqual({
      kind: 'path',
      ref: 'a.txt',
    });
    expect(rows.get('ap-bound')?.target).toEqual({ kind: 'path', ref: 'a.txt' });

    // Обратное чтение: без маппинга колонок в записи `action`/`target` пропали бы.
    expect(await repo.list('s1')).toEqual([full]);
  });

  it('UPDATE перезаписи сбрасывает привязку (upsert — полная перезапись)', async () => {
    const { connection, calls } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    await repo.save(
      record('ap-bound', { callId: 'call_1', action: 'write', target: { kind: 'path', ref: 'a.txt' } }),
    );
    await repo.save(record('ap-bound'));

    const overwrite = calls[1]!.text;
    // Обновление обязано трогать все три колонки: оставленное старое значение
    // восстановило бы привязку, которой у новой записи нет.
    expect(overwrite).toMatch(/action\s+= EXCLUDED\.action/);
    expect(overwrite).toMatch(/target\s+= EXCLUDED\.target/);
    expect(overwrite).toMatch(/call_id\s+= EXCLUDED\.call_id/);

    const [loaded] = await repo.list('s1');
    expect(loaded?.callId).toBeUndefined();
    expect(loaded?.action).toBeUndefined();
    expect(loaded?.target).toBeUndefined();
  });

  it('legacy-строка (колонки NULL) читается без привязки', async () => {
    const { connection, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    // Запись, опубликованная до миграции 053: колонок ещё не было.
    rows.set('ap-legacy', {
      approval_id: 'ap-legacy',
      session_id: 's1',
      owner_id: null,
      tool_name: 'execute_shell',
      arguments: { command: 'ls' },
      reason: '',
      trigger: null,
      call_id: null,
      action: null,
      target: null,
      asked_at: '2026-01-01T00:00:00.000Z',
      timeout_ms: 0,
      turn_id: null,
      principal: null,
    });

    const [loaded] = await repo.list('s1');
    expect(loaded).toMatchObject({ approvalId: 'ap-legacy', toolName: 'execute_shell' });
    expect(loaded?.callId).toBeUndefined();
    expect(loaded?.action).toBeUndefined();
    expect(loaded?.target).toBeUndefined();
  });

  it('`target` с областью (`scope`) сохраняется целиком', async () => {
    const { connection } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    const scoped = record('ap-scoped', {
      action: 'use',
      target: { kind: 'path', ref: 'src/app.ts', scope: 'proj-1' },
    });
    await repo.save(scoped);

    expect((await repo.list('s1'))[0]?.target).toEqual({
      kind: 'path',
      ref: 'src/app.ts',
      scope: 'proj-1',
    });
  });

  it('decision/decided_at/decided_by переживают запись и чтение (ADR-155 B2)', async () => {
    const { connection, calls } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    const decided = record('ap-decided', {
      callId: 'call_1',
      decision: 'allow',
      decidedAt: '2026-01-01T00:05:00.000Z',
      decidedBy: 'user-1',
    });
    await repo.save(decided);
    expect(await repo.list('s1')).toEqual([decided]);

    // Решение обязано сбрасываться перезаписью: оставленный старый `decision`
    // заставил бы резолвер начала хода исполнить вызов по уже отменённому ответу.
    await repo.save(record('ap-decided', { callId: 'call_1' }));
    // В журнале есть и чтения (`list` выше) — берём последний UPSERT по тексту
    // записи, а не по позиции: индекс «второй вызов» означал бы знание теста
    // о порядке обращений, а не проверку поведения порта.
    const overwrite = calls.filter((call) => call.text.startsWith('INSERT')).at(-1)!.text;
    expect(overwrite).toMatch(/decision\s+= EXCLUDED\.decision/);
    expect(overwrite).toMatch(/decided_at\s+= EXCLUDED\.decided_at/);
    expect(overwrite).toMatch(/decided_by\s+= EXCLUDED\.decided_by/);
    const [loaded] = await repo.list('s1');
    expect(loaded?.decision).toBeUndefined();
    expect(loaded?.decidedAt).toBeUndefined();
    expect(loaded?.decidedBy).toBeUndefined();
  });

  it('невалидное значение `decision` в строке трактуется как «решения нет»', async () => {
    const { connection, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    // Испорченная руками строка: словарь решения узкий (`allow`|`deny`), и
    // мусор в колонке не должен управлять исполнением инструмента.
    rows.set('ap-broken-decision', {
      approval_id: 'ap-broken-decision',
      session_id: 's1',
      tool_name: 'execute_shell',
      arguments: {},
      reason: '',
      trigger: null,
      call_id: 'call_1',
      action: null,
      target: null,
      decision: 'maybe',
      decided_at: null,
      decided_by: null,
      asked_at: '2026-01-01T00:00:00.000Z',
      timeout_ms: 0,
      turn_id: null,
      principal: null,
    });

    const [loaded] = await repo.list('s1');
    expect(loaded?.decision).toBeUndefined();
  });

  it('скаляр в `target` не образует привязку и не роняет чтение списка', async () => {
    const { connection, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    // Испорченная руками строка: `target` — не объект. Чтение списка ожиданий
    // не должно падать (тогда сессия потеряла бы все ожидания), а привязки нет.
    rows.set('ap-broken', {
      approval_id: 'ap-broken',
      session_id: 's1',
      tool_name: 'write_file',
      arguments: {},
      reason: '',
      trigger: null,
      call_id: 'call_1',
      action: 'write',
      target: 'мусор',
      asked_at: '2026-01-01T00:00:00.000Z',
      timeout_ms: 0,
      turn_id: null,
      principal: null,
    });

    const [loaded] = await repo.list('s1');
    // Связка с вызовом читается — вызов после рестарта доиграть всё равно можно.
    expect(loaded?.callId).toBe('call_1');
    expect(loaded?.target).toBeUndefined();
  });

  /**
   * ADR-155 (аддендум B2): durable-пауза и durable-намерение «в сессии».
   *
   * `held` держит снятый человеком таймер (перевзвод не взводит его заново), а
   * `once: false` — «Разрешить в сессии»: грант правила выдаёт резолвер начала
   * хода. Оба поля обязаны пережить `save → list` — иначе рестарт возвращал бы
   * таймер и терял правило, одобренное человеком.
   */
  it('held/once переживают запись и чтение (включая значимое `once: false`)', async () => {
    const { connection, calls } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    const held = record('ap-held', { held: true, timeoutMs: 0 });
    const sessionGrant = record('ap-grant', {
      callId: 'call_1',
      decision: 'allow',
      decidedAt: '2026-01-01T00:05:00.000Z',
      decidedBy: 'user-1',
      once: false,
    });
    await repo.save(held);
    await repo.save(sessionGrant);

    // Колонки в INSERT есть — иначе значения молча ушли бы в никуда.
    const columns = parseInsert(calls[0]!.text)!.map((column) => column.name);
    expect(columns).toContain('once');
    expect(columns).toContain('held');

    const loaded = await repo.list('s1');
    expect(loaded.find((r) => r.approvalId === 'ap-held')).toEqual(held);
    // `false` обязан доехать: проверка на truthy потеряла бы «Разрешить в сессии».
    expect(loaded.find((r) => r.approvalId === 'ap-grant')?.once).toBe(false);

    // Перезапись — полная: незаданные поля обнуляют колонки.
    await repo.save(record('ap-grant'));
    const overwrite = calls.filter((call) => call.text.startsWith('INSERT')).at(-1)!.text;
    expect(overwrite).toMatch(/once\s+= EXCLUDED\.once/);
    expect(overwrite).toMatch(/held\s+= EXCLUDED\.held/);
    expect((await repo.list('s1')).find((r) => r.approvalId === 'ap-grant')?.once).toBeUndefined();
  });

  it('legacy-строка без колонок held/once читается без полей', async () => {
    const { connection, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    // Строка, записанная до миграции 055: колонок ещё не было (`undefined` от
    // подставного соединения — тот же эффект, что `NULL` у живого `pg`).
    rows.set('ap-legacy-no-flags', {
      approval_id: 'ap-legacy-no-flags',
      session_id: 's1',
      tool_name: 'execute_shell',
      arguments: { command: 'ls' },
      reason: '',
      trigger: null,
      call_id: 'call_1',
      asked_at: '2026-01-01T00:00:00.000Z',
      timeout_ms: 0,
      turn_id: null,
      principal: null,
    });

    const [loaded] = await repo.list('s1');
    expect(loaded?.held).toBeUndefined();
    expect(loaded?.once).toBeUndefined();
  });
});

/**
 * Миграция 056: `call_session_id` — сессия, **в чьей истории** лежит вызов.
 *
 * `call_id` (миграция 053) отвечает только за «какой вызов ждёт подтверждения», а
 * у ask'а саб-агента вызов лежит в истории ребёнка, хотя ожидание адресовано
 * сессии родителя. Без колонки ответ на восстановленное подтверждение искал
 * открытый вызов обходом дерева сессий — дорого и хрупко. Проверяем полный
 * round-trip `save → list` (без маппинга колонки поле терялось бы) и legacy-строку.
 */
describe('PgPendingApprovalRepository — call_session_id (миграция 056)', () => {
  it('call_session_id переживает запись и чтение (round-trip, отдельно от session_id)', async () => {
    const { connection, calls, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    const childAsk = record('ap-child', {
      sessionId: 'parent',
      callId: 'call_1',
      callSessionId: 'child',
    });
    await repo.save(childAsk);

    // Колонка есть в INSERT и несёт значение; `session_id` (область ожидания) и
    // `call_session_id` (владелец истории) — разные колонки, их нельзя путать.
    const columns = parseInsert(calls[0]!.text)!;
    const callSessionColumn = columns.find((column) => column.name === 'call_session_id');
    expect(callSessionColumn).toBeDefined();
    expect(calls[0]!.params?.[callSessionColumn!.paramIndex]).toBe('child');
    expect(rows.get('ap-child')?.session_id).toBe('parent');
    expect(rows.get('ap-child')?.call_session_id).toBe('child');

    // Обратное чтение: без маппинга колонки поле пропало бы из записи.
    expect(await repo.list('parent')).toEqual([childAsk]);
  });

  it('перезапись без call_session_id обнуляет колонку (upsert — полная перезапись)', async () => {
    const { connection, calls } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    await repo.save(record('ap-child', { sessionId: 'parent', callId: 'call_1', callSessionId: 'child' }));
    await repo.save(record('ap-child', { sessionId: 'parent', callId: 'call_1' }));

    // Оставленное старое значение заставило бы искать вызов в чужой истории.
    expect(calls[1]!.text).toMatch(/call_session_id\s+= EXCLUDED\.call_session_id/);
    const [loaded] = await repo.list('parent');
    expect(loaded?.callSessionId).toBeUndefined();
  });

  it('legacy-строка без колонки call_session_id читается без поля', async () => {
    const { connection, rows } = makeConnection();
    const repo = new PgPendingApprovalRepository(makeDeps(connection));

    // Запись, опубликованная до миграции 056: колонки ещё не было.
    rows.set('ap-legacy-056', {
      approval_id: 'ap-legacy-056',
      session_id: 'parent',
      owner_id: null,
      tool_name: 'execute_shell',
      arguments: { command: 'ls' },
      reason: '',
      trigger: null,
      call_id: 'call_1',
      call_session_id: null,
      action: null,
      target: null,
      decision: null,
      decided_at: null,
      decided_by: null,
      once: null,
      held: null,
      asked_at: '2026-01-01T00:00:00.000Z',
      timeout_ms: 0,
      turn_id: null,
      principal: null,
    });

    const [loaded] = await repo.list('parent');
    expect(loaded?.callId).toBe('call_1');
    // Поля нет — для такой записи действует прежний путь (обход дерева сессий).
    expect(loaded?.callSessionId).toBeUndefined();
  });
});
