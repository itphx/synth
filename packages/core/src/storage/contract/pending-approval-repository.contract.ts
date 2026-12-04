import { describe, expect, it } from 'vitest';
import type {
  PendingApprovalRecord,
  PendingApprovalRepository,
} from '../ports/index.js';

/**
 * Паспорт порта `PendingApprovalRepository` (ADR-029, ADR-096).
 *
 * Проверяется общий для всех backend'ов контракт:
 * - upsert по `approvalId` (полная перезапись записи), чтение по списку;
 * - фильтр по сессии (`list(sessionId)`) и общий список (`list()`);
 * - `delete` — идемпотентно (удаление отсутствующей записи — не ошибка);
 * - `clear` — число снятых записей, чужие сессии не трогаются;
 * - «редкая» запись (без необязательных полей) читается без потерь;
 * - `callId` (ADR-155 B2) — durable-связка с tool-вызовом: сохраняется и
 *   необязательна (legacy-записи читаются);
 * - `callSessionId` (миграция 056) — сессия, в чьей истории лежит вызов:
 *   сохраняется (иначе ответ на восстановленное подтверждение снова обходил бы
 *   дерево сессий) и необязательна (legacy-записи читаются);
 * - `action`/`target` (ADR-106 Ф3 × ADR-155 B2) — привязка Authority-слоя
 *   переживает запись/чтение во всех backend'ах (JSON-формат цели одинаков);
 * - `decision`/`decidedAt`/`decidedBy` (ADR-155 B2) — **durable-решение
 *   человека** по восстановленному ожиданию переживает рестарт инстанса
 *   (исполнение/отказ делает резолвер начала хода, а не HTTP-ответ);
 * - `held`/`once` (ADR-155 B2) — durable-пауза таймера и durable-намерение
 *   «Разрешить в сессии»: перевзвод после рестарта не взводит снятый таймер и
 *   выдаёт правило после исполнения;
 * - запись ожидания **не зависит** от документа сессии (отдельный стор).
 */
export function describePendingApprovalRepository(
  name: string,
  make: () => Promise<{ repo: PendingApprovalRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('пустой репозиторий: список пуст', async () => {
      const { repo } = await make();
      expect(await repo.list()).toEqual([]);
      expect(await repo.list('s1')).toEqual([]);
    });

    it('upsert: создание и перезапись записи по approvalId', async () => {
      const { repo } = await make();
      await repo.save(record('ap-1'));

      let stored = (await repo.list('s1'))[0];
      expect(stored?.approvalId).toBe('ap-1');
      expect(stored?.sessionId).toBe('s1');
      expect(stored?.toolName).toBe('execute_shell');
      expect(stored?.arguments).toEqual({ command: 'ls -la' });
      expect(stored?.reason).toBe('правило shell.* → ask');
      expect(stored?.timeoutMs).toBe(5000);
      expect(stored?.askedAt).toBe('2026-01-01T00:00:00.000Z');

      // Перезапись — полная: запись по-прежнему одна, поля обновились.
      await repo.save(record('ap-1', { toolName: 'read_file', arguments: { path: 'a.txt' } }));
      stored = (await repo.list('s1'))[0];
      expect(stored?.toolName).toBe('read_file');
      expect(stored?.arguments).toEqual({ path: 'a.txt' });
      expect((await repo.list()).filter((r) => r.approvalId === 'ap-1')).toHaveLength(1);
    });

    it('список: фильтр по сессии и общий список', async () => {
      const { repo } = await make();
      await repo.save(record('ap-1'));
      await repo.save(record('ap-2', { sessionId: 's2' }));

      expect((await repo.list('s1')).map((r) => r.approvalId)).toEqual(['ap-1']);
      expect((await repo.list('s2')).map((r) => r.approvalId)).toEqual(['ap-2']);
      expect((await repo.list()).map((r) => r.approvalId).sort()).toEqual(['ap-1', 'ap-2']);
    });

    it('delete: запись удаляется, повторный вызов — не ошибка', async () => {
      const { repo } = await make();
      await repo.save(record('ap-1'));

      await repo.delete('ap-1');
      expect(await repo.list()).toEqual([]);

      // Идемпотентность: удаление отсутствующей записи — не ошибка.
      await expect(repo.delete('ap-1')).resolves.toBeUndefined();
      await expect(repo.delete('ap-never-existed')).resolves.toBeUndefined();
    });

    it('clear: снимает записи сессии (или все), чужие не трогает', async () => {
      const { repo } = await make();
      await repo.save(record('ap-1'));
      await repo.save(record('ap-2'));
      await repo.save(record('ap-3', { sessionId: 's2' }));

      expect(await repo.clear('s1')).toBe(2);
      expect((await repo.list()).map((r) => r.approvalId)).toEqual(['ap-3']);

      // Повторный вызов — 0 (записей сессии уже нет).
      expect(await repo.clear('s1')).toBe(0);
      // Чужая сессия не тронута.
      expect(await repo.clear('s-none')).toBe(0);
      expect((await repo.list()).map((r) => r.approvalId)).toEqual(['ap-3']);

      // Без фильтра — снимаются все.
      expect(await repo.clear()).toBe(1);
      expect(await repo.list()).toEqual([]);
    });

    it('запись без необязательных полей читается без потерь', async () => {
      const { repo } = await make();
      const sparse: PendingApprovalRecord = {
        approvalId: 'ap-sparse',
        sessionId: 's1',
        toolName: 'execute_shell',
        arguments: {},
        reason: '',
        askedAt: '2026-01-01T00:00:00.000Z',
        timeoutMs: 0,
      };
      await repo.save(sparse);
      const loaded = (await repo.list('s1'))[0];
      expect(loaded).toEqual(sparse);
      expect(loaded?.ownerId).toBeUndefined();
      expect(loaded?.trigger).toBeUndefined();
      expect(loaded?.turnId).toBeUndefined();
      expect(loaded?.principal).toBeUndefined();
      // Legacy-запись (до B2): ни связки с вызовом, ни привязки Authority-слоя.
      expect(loaded?.callId).toBeUndefined();
      expect(loaded?.action).toBeUndefined();
      expect(loaded?.target).toBeUndefined();
    });

    it('структурная причина ask\'а («виновник») сохраняется', async () => {
      const { repo } = await make();
      await repo.save(record('ap-trigger', {
        trigger: {
          messageId: 'ask-protected-path',
          params: { path: '/etc/passwd' },
          matchedRule: 'protected_paths',
          askKind: 'protected',
        },
        turnId: 'turn-1',
        principal: 'user-1',
        ownerId: 'user-1',
      }));

      const loaded = (await repo.list('s1'))[0];
      expect(loaded?.trigger).toEqual({
        messageId: 'ask-protected-path',
        params: { path: '/etc/passwd' },
        matchedRule: 'protected_paths',
        askKind: 'protected',
      });
      expect(loaded?.turnId).toBe('turn-1');
      expect(loaded?.principal).toBe('user-1');
      expect(loaded?.ownerId).toBe('user-1');
    });

    /**
     * ADR-155 (аддендум B2): `callId` — durable-связка с tool-вызовом.
     *
     * Без неё после рестарта открытый вызов нельзя доиграть: запись ожидания
     * есть, а к какому вызову она относится — неизвестно. Поле необязательное:
     * записи до B2 (legacy) должны читаться без него и не превращаться в мусор.
     */
    it('callId (durable-связка с вызовом) сохраняется; legacy-запись без него читается', async () => {
      const { repo } = await make();
      await repo.save(record('ap-with-call', { callId: 'call_1' }));
      // Legacy: запись, опубликованная до появления поля.
      await repo.save(record('ap-legacy'));

      const withCall = (await repo.list('s1')).find((r) => r.approvalId === 'ap-with-call');
      expect(withCall?.callId).toBe('call_1');

      const legacy = (await repo.list('s1')).find((r) => r.approvalId === 'ap-legacy');
      expect(legacy).toBeDefined();
      expect(legacy?.callId).toBeUndefined();

      // Перезапись без `callId` — тоже полная (upsert не оставляет старую связку).
      await repo.save(record('ap-with-call'));
      const rewritten = (await repo.list('s1')).find((r) => r.approvalId === 'ap-with-call');
      expect(rewritten?.callId).toBeUndefined();
    });

    /**
     * `callSessionId` — **где** лежит вызов этого ожидания (миграция 056).
     *
     * `callId` говорит, *какой* вызов ждёт подтверждения, но не говорит, в чьей
     * истории он записан. У ожидания ребёнка ask публикуется в сессию родителя
     * (`sessionId`), а сам `assistant(tool_calls)` лежит в истории ребёнка —
     * поэтому ответ на восстановленное подтверждение без этого поля обходил
     * дерево сессий. Проверяем оба требования контракта: значение переживает
     * запись/чтение (durable) и legacy-запись без поля остаётся валидной.
     */
    it('callSessionId (сессия истории вызова) сохраняется; legacy-запись без него читается', async () => {
      const { repo } = await make();
      await repo.save(record('ap-child-call', {
        sessionId: 'parent',
        callId: 'call_1',
        callSessionId: 'child',
      }));
      // Legacy: запись, опубликованная до миграции 056 (поля ещё не было).
      await repo.save(record('ap-legacy-session', { sessionId: 'parent', callId: 'call_2' }));

      const records = await repo.list('parent');
      const childCall = records.find((r) => r.approvalId === 'ap-child-call');
      // Область ожидания (`sessionId`) и владелец истории (`callSessionId`) —
      // разные вещи: у ожидания ребёнка они различаются.
      expect(childCall?.sessionId).toBe('parent');
      expect(childCall?.callSessionId).toBe('child');
      expect(childCall?.callId).toBe('call_1');

      const legacy = records.find((r) => r.approvalId === 'ap-legacy-session');
      expect(legacy).toBeDefined();
      expect(legacy?.callSessionId).toBeUndefined();

      // Перезапись — полная: снятое поле не должно уцелеть (иначе ответ искал бы
      // вызов в чужой истории по устаревшей связке).
      await repo.save(record('ap-child-call', { sessionId: 'parent', callId: 'call_1' }));
      const rewritten = (await repo.list('parent'))
        .find((r) => r.approvalId === 'ap-child-call');
      expect(rewritten?.callSessionId).toBeUndefined();
    });

    /**
     * ADR-106 Ф3 × ADR-155 (аддендум B2): `action`/`target` — привязка
     * «действие × цель» Authority-слоя.
     *
     * В enforced-режиме ответ принимает только носитель покрывающего гранта
     * (`ApprovalRegistry.claim` по привязке), поэтому перевзведённое после
     * рестарта ожидание без этих полей давало бы человеку 403 на корректный
     * ответ. Пара необязательна: у непривязанных запросов и legacy-записей её
     * нет, и такая запись читается без полей.
     */
    it('action/target (привязка Authority-слоя) сохраняются; legacy-запись читается без них', async () => {
      const { repo } = await make();
      await repo.save(record('ap-bound', {
        callId: 'call_1',
        action: 'write',
        target: { kind: 'path', ref: 'src/app.ts', scope: 'proj-1' },
      }));
      // Legacy: запись, опубликованная до появления полей (и до B2 вообще).
      await repo.save(record('ap-unbound'));

      const records = await repo.list('s1');
      const bound = records.find((r) => r.approvalId === 'ap-bound');
      expect(bound?.callId).toBe('call_1');
      expect(bound?.action).toBe('write');
      // Цель читается целиком (включая необязательную область) — форма
      // совпадает с той, что пишется в запись (`AuthorityTarget`).
      expect(bound?.target).toEqual({ kind: 'path', ref: 'src/app.ts', scope: 'proj-1' });

      const unbound = records.find((r) => r.approvalId === 'ap-unbound');
      expect(unbound).toBeDefined();
      expect(unbound?.action).toBeUndefined();
      expect(unbound?.target).toBeUndefined();

      // Перезапись без привязки обнуляет её целиком (upsert — полная перезапись):
      // остаточная старая связка восстановила бы грант, которого уже нет.
      await repo.save(record('ap-bound'));
      const rewritten = (await repo.list('s1')).find((r) => r.approvalId === 'ap-bound');
      expect(rewritten?.action).toBeUndefined();
      expect(rewritten?.target).toBeUndefined();
      expect(rewritten?.callId).toBeUndefined();
    });

    /**
     * ADR-155 (аддендум B2): durable-решение человека.
     *
     * Ответ на восстановленное после рестарта ожидание фиксируется в записи
     * (а не превращается в грант в сессии) и **должен пережить следующий
     * рестарт**: иначе решение человека снова терялось бы вместе с памятью
     * процесса. До ответа решения нет — поле отсутствует.
     */
    it('decision/decidedAt/decidedBy (durable-решение) сохраняются; без ответа их нет', async () => {
      const { repo } = await make();
      await repo.save(record('ap-undecided', { callId: 'call_1' }));
      await repo.save(record('ap-decided', {
        callId: 'call_2',
        decision: 'allow',
        decidedAt: '2026-01-01T00:05:00.000Z',
        decidedBy: 'user-1',
      }));

      const records = await repo.list('s1');
      const undecided = records.find((r) => r.approvalId === 'ap-undecided');
      expect(undecided).toBeDefined();
      expect(undecided?.decision).toBeUndefined();
      expect(undecided?.decidedAt).toBeUndefined();
      expect(undecided?.decidedBy).toBeUndefined();

      const decided = records.find((r) => r.approvalId === 'ap-decided');
      expect(decided?.decision).toBe('allow');
      // Момент — ISO-8601 в обе стороны (у PG это timestamptz).
      expect(Date.parse(decided?.decidedAt ?? '')).toBe(
        Date.parse('2026-01-01T00:05:00.000Z'),
      );
      expect(decided?.decidedBy).toBe('user-1');

      // Перезапись — полная: отказ после одобрения не оставляет следов «allow»
      // (какое решение в силе, решает менеджер, а не смесь полей в записи).
      await repo.save(record('ap-decided', {
        callId: 'call_2',
        decision: 'deny',
        decidedAt: '2026-01-01T00:06:00.000Z',
      }));
      const flipped = (await repo.list('s1')).find((r) => r.approvalId === 'ap-decided');
      expect(flipped?.decision).toBe('deny');
      expect(flipped?.decidedBy).toBeUndefined();
    });

    /**
     * ADR-155 (аддендум B2): durable-пауза и durable-намерение «в сессии».
     *
     * `held` — человек нажал «Остановить таймер»: таймер перевзведённого после
     * рестарта ожидания не ставится (остаток срока не считается). `once: false` —
     * «Разрешить в сессии»: грант выдаёт резолвер начала хода после исполнения.
     * Оба поля живут в записи, а не в памяти процесса — иначе рестарт возвращал
     * бы снятый таймер и терял бы намерение выдать правило.
     */
    it('held/once (durable-пауза и «разрешить в сессии») сохраняются; legacy-запись читается без них', async () => {
      const { repo } = await make();
      await repo.save(record('ap-held', { held: true, timeoutMs: 0 }));
      await repo.save(record('ap-session-grant', {
        callId: 'call_1',
        decision: 'allow',
        decidedAt: '2026-01-01T00:05:00.000Z',
        decidedBy: 'user-1',
        once: false,
      }));
      // Legacy: запись, опубликованная до появления полей.
      await repo.save(record('ap-plain'));

      const records = await repo.list('s1');
      const held = records.find((r) => r.approvalId === 'ap-held');
      expect(held?.held).toBe(true);
      expect(held?.timeoutMs).toBe(0);
      expect(held?.once).toBeUndefined();

      const grant = records.find((r) => r.approvalId === 'ap-session-grant');
      expect(grant?.decision).toBe('allow');
      // Именно `false`, а не «нет поля»: по нему резолвер решает выдать грант.
      expect(grant?.once).toBe(false);

      const plain = records.find((r) => r.approvalId === 'ap-plain');
      expect(plain).toBeDefined();
      expect(plain?.held).toBeUndefined();
      expect(plain?.once).toBeUndefined();

      // Перезапись — полная: снятое намерение не должно уцелеть (иначе грант
      // выдавался бы по правилу, которое человек больше не подтверждал).
      await repo.save(record('ap-session-grant'));
      await repo.save(record('ap-held'));
      const rewritten = await repo.list('s1');
      expect(rewritten.find((r) => r.approvalId === 'ap-session-grant')?.once).toBeUndefined();
      expect(rewritten.find((r) => r.approvalId === 'ap-held')?.held).toBeUndefined();
    });
  });
}

/** Запись ожидания для контрактного прогона. */
function record(
  approvalId: string,
  overrides: Partial<PendingApprovalRecord> = {},
): PendingApprovalRecord {
  return {
    approvalId,
    sessionId: 's1',
    toolName: 'execute_shell',
    arguments: { command: 'ls -la' },
    reason: 'правило shell.* → ask',
    askedAt: '2026-01-01T00:00:00.000Z',
    timeoutMs: 5000,
    ...overrides,
  };
}
