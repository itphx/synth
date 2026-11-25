/**
 * F-P4 (REPORT.md): удаление сессии-родителя не должно молча снимать
 * унаследованную политику с живых детей.
 *
 * Проверяется связка «хук `SessionManager.deleteSession` → материализация
 * предковых правил в детей» на настоящем менеджере с in-memory хранилищем:
 * тест падает, если эффективные правила ребёнка до и после удаления родителя
 * разойдутся (fail-open резолвера), если собственное правило ребёнка будет
 * перетёрто предковым, если появится «пустая» запись без изменений и если
 * сбой одного ребёнка заблокирует остальных или само удаление.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { SessionSettings } from '@itphx/synth-shared';

import { MemorySessionRepository } from '../storage/memory/sessions.js';
import { resolveEffectivePermission } from '../engine/permission/effective.js';
import { SessionManager } from './manager.js';
import {
  materializeInheritedPolicyForChildren,
  type SessionManagerLike,
} from './parent-policy.js';

/** Эффективные правила сессии (как их видит permission-слой). */
async function effectiveRules(
  manager: SessionManager,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const session = await manager.getSession(sessionId);
  if (!session) throw new Error(`session ${sessionId} not found`);
  const resolved = await resolveEffectivePermission({
    session,
    getSession: (id) => manager.getSession(id),
  });
  return resolved.rules as Record<string, unknown>;
}

describe('materializeInheritedPolicyForChildren (F-P4)', () => {
  let repository: MemorySessionRepository;
  let manager: SessionManager;
  /** Пары «ребёнок → новые настройки», полученные хуком `onApplied`. */
  let applied: Array<{ childId: string; settings: SessionSettings }>;

  beforeEach(() => {
    repository = new MemorySessionRepository();
    applied = [];
    manager = new SessionManager(repository, {
      // Проводка как в сборке зависимостей: единственный шов — `deleteSession`
      // (хук вызывается до удаления записи).
      onSessionDeleting: async (sessionId: string) => {
        await materializeInheritedPolicyForChildren({
          sessionManager: manager,
          parentId: sessionId,
          onApplied: (childId, settings) => {
            applied.push({ childId, settings });
          },
        });
      },
    });
  });

  it('правила родителя материализуются в ребёнка; эффективные не меняются', async () => {
    const parent = await manager.createSession({
      title: 'parent',
      settings: { permission: { rules: { execute_shell: { 'rm -rf *': 'deny' } }, askTimeoutMs: 30_000 } },
    });
    const child = await manager.createSession({ title: 'child', parentId: parent.id });

    const before = await effectiveRules(manager, child.id);
    expect(before).toEqual({ execute_shell: { 'rm -rf *': 'deny' } });

    await manager.deleteSession(parent.id);

    // Родителя нет, ребёнок жив.
    expect(await manager.getSession(parent.id)).toBeNull();
    const stored = await manager.getSession(child.id);
    expect(stored?.settings.permission?.rules).toEqual({ execute_shell: { 'rm -rf *': 'deny' } });
    // `parentId` не трогаем: структура дерева та же.
    expect(stored?.parentId).toBe(parent.id);
    // Главное: эффективная политика детей не ослабла.
    expect(await effectiveRules(manager, child.id)).toEqual(before);
    // Хук отработал по ребёнку с его новыми настройками.
    expect(applied).toHaveLength(1);
    expect(applied[0]!.childId).toBe(child.id);
    expect(applied[0]!.settings.permission?.rules).toEqual({
      execute_shell: { 'rm -rf *': 'deny' },
    });
  });

  it('собственный allow ребёнка перекрывает предковый deny того же паттерна', async () => {
    const parent = await manager.createSession({
      title: 'parent',
      settings: {
        permission: {
          rules: {
            execute_shell: { 'rm -rf *': 'deny' },
            external_directory: { '/srv/*': 'deny' },
          },
          askTimeoutMs: 30_000,
        },
      },
    });
    const child = await manager.createSession({
      title: 'child',
      parentId: parent.id,
      // Свой allow на тот же ключ правила — приоритет ребёнка (слияние root→leaf).
      settings: { permission: { rules: { execute_shell: { 'rm -rf *': 'allow' } }, askTimeoutMs: 30_000 } },
    });

    const before = await effectiveRules(manager, child.id);
    expect(before).toEqual({
      execute_shell: { 'rm -rf *': 'allow' },
      external_directory: { '/srv/*': 'deny' },
    });

    await manager.deleteSession(parent.id);

    const stored = await manager.getSession(child.id);
    // Свой allow сохранён, ненаследованный ключ предка добавлен.
    expect(stored?.settings.permission?.rules).toEqual({
      execute_shell: { 'rm -rf *': 'allow' },
      external_directory: { '/srv/*': 'deny' },
    });
    expect(await effectiveRules(manager, child.id)).toEqual(before);
  });

  it('нет предковых правил — ни изменений, ни событий (0)', async () => {
    const parent = await manager.createSession({ title: 'parent' });
    const child = await manager.createSession({ title: 'child', parentId: parent.id });

    const changed = await materializeInheritedPolicyForChildren({
      sessionManager: manager,
      parentId: parent.id,
      onApplied: (childId, settings) => {
        applied.push({ childId, settings });
      },
    });

    expect(changed).toBe(0);
    expect(applied).toEqual([]);
    const stored = await manager.getSession(child.id);
    expect(stored?.settings.permission).toBeUndefined();
  });

  it('эквивалентный результат не пишется повторно (идемпотентность)', async () => {
    const parent = await manager.createSession({
      title: 'parent',
      settings: { permission: { rules: { execute_shell: { 'rm -rf *': 'deny' } }, askTimeoutMs: 30_000 } },
    });
    const child = await manager.createSession({ title: 'child', parentId: parent.id });

    const first = await materializeInheritedPolicyForChildren({
      sessionManager: manager,
      parentId: parent.id,
    });
    // Ребёнок существует и его `parentId` не переписывается (структуру дерева
    // материализация не меняет).
    expect((await manager.getSession(child.id))?.parentId).toBe(parent.id);
    const second = await materializeInheritedPolicyForChildren({
      sessionManager: manager,
      parentId: parent.id,
    });

    expect(first).toBe(1);
    // Второй проход видит те же правила — записи нет (иначе «пустые» события
    // и лишние строки в хранилище).
    expect(second).toBe(0);
  });

  it('onApplied вызывается по каждому изменённому ребёнку', async () => {
    const parent = await manager.createSession({
      title: 'parent',
      settings: { permission: { rules: { execute_shell: { 'rm -rf *': 'deny' } }, askTimeoutMs: 30_000 } },
    });
    const first = await manager.createSession({ title: 'c1', parentId: parent.id });
    const second = await manager.createSession({ title: 'c2', parentId: parent.id });

    const changed = await materializeInheritedPolicyForChildren({
      sessionManager: manager,
      parentId: parent.id,
      onApplied: (childId, settings) => {
        applied.push({ childId, settings });
      },
    });

    expect(changed).toBe(2);
    expect(applied.map((entry) => entry.childId).sort()).toEqual([first.id, second.id].sort());
  });

  it('сбой по одному ребёнку не мешает остальным и не роняет удаление', async () => {
    const parent = await manager.createSession({
      title: 'parent',
      settings: { permission: { rules: { execute_shell: { 'rm -rf *': 'deny' } }, askTimeoutMs: 30_000 } },
    });
    const broken = await manager.createSession({ title: 'broken', parentId: parent.id });
    const healthy = await manager.createSession({ title: 'healthy', parentId: parent.id });

    // Фейк поверх настоящего менеджера: `mutateMeta` падает на одном ребёнке.
    const failing: SessionManagerLike = {
      getSession: (id) => manager.getSession(id),
      getSessionMeta: (id) => manager.getSessionMeta(id),
      getChildren: (id, options) => manager.getChildren(id, options),
      mutateMeta: async (sessionId, mutator, options) => {
        if (sessionId === broken.id) throw new Error('mutateMeta boom');
        return manager.mutateMeta(sessionId, mutator, options);
      },
    };

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Хук менеджера материализует через «ломающий» фасад.
      const deletingManager = new SessionManager(repository, {
        onSessionDeleting: async (sessionId: string) => {
          await materializeInheritedPolicyForChildren({
            sessionManager: failing,
            parentId: sessionId,
          });
        },
      });

      await expect(deletingManager.deleteSession(parent.id)).resolves.toBeUndefined();
      // Удаление состоялось, несмотря на сбой материализации у одного ребёнка.
      expect(await manager.getSession(parent.id)).toBeNull();
      // Здоровый ребёнок получил правила предка.
      const healthyStored = await manager.getSession(healthy.id);
      expect(healthyStored?.settings.permission?.rules).toEqual({
        execute_shell: { 'rm -rf *': 'deny' },
      });
      // Сломанный — остался как был (политика не ослаблена удалением, а просто
      // не зафиксирована: тот же fail-open, что и до правки), но удаление живое.
      const brokenStored = await manager.getSession(broken.id);
      expect(brokenStored?.settings.permission).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('сбой самого хука не отменяет удаление сессии', async () => {
    const session = await manager.createSession({ title: 'doomed' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const throwing = new SessionManager(repository, {
        onSessionDeleting: async () => {
          throw new Error('hook boom');
        },
      });
      await expect(throwing.deleteSession(session.id)).resolves.toBeUndefined();
      expect(await manager.getSession(session.id)).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it('вложенность дед → родитель → ребёнок: удаление родителя фиксирует правила деда', async () => {
    const grandparent = await manager.createSession({
      title: 'grandparent',
      settings: {
        permission: {
          rules: { external_directory: { '/srv/*': 'deny' }, execute_shell: { 'rm -rf *': 'deny' } },
          askTimeoutMs: 30_000,
        },
      },
    });
    const parent = await manager.createSession({
      title: 'parent',
      parentId: grandparent.id,
      // Свой allow родителя по одному ключу — он должен победить деда.
      settings: { permission: { rules: { external_directory: { '/srv/*': 'allow' } }, askTimeoutMs: 30_000 } },
    });
    const child = await manager.createSession({ title: 'child', parentId: parent.id });

    const before = await effectiveRules(manager, child.id);
    expect(before).toEqual({
      external_directory: { '/srv/*': 'allow' },
      execute_shell: { 'rm -rf *': 'deny' },
    });

    await manager.deleteSession(parent.id);

    // У ребёнка — снимок предковой цепочки (дед + удаляемый родитель), без
    // самого удалённого родителя как звена наследования.
    const stored = await manager.getSession(child.id);
    expect(stored?.settings.permission?.rules).toEqual({
      external_directory: { '/srv/*': 'allow' },
      execute_shell: { 'rm -rf *': 'deny' },
    });
    expect(await effectiveRules(manager, child.id)).toEqual(before);
    // Дед жив и не тронут.
    const gp = await manager.getSession(grandparent.id);
    expect(gp?.settings.permission?.rules).toEqual({
      external_directory: { '/srv/*': 'deny' },
      execute_shell: { 'rm -rf *': 'deny' },
    });
  });

  it('удаление корневой сессии: её собственные правила фиксируются в детях', async () => {
    // Самый частый случай: у корня нет предков, но дети наследовали **его** deny.
    const root = await manager.createSession({
      title: 'root',
      settings: { permission: { rules: { execute_shell: 'deny' }, askTimeoutMs: 30_000 } },
    });
    const child = await manager.createSession({ title: 'child', parentId: root.id });

    const before = await effectiveRules(manager, child.id);
    expect(before).toEqual({ execute_shell: 'deny' });

    await manager.deleteSession(root.id);

    expect((await manager.getSession(child.id))?.settings.permission?.rules).toEqual({
      execute_shell: 'deny',
    });
    expect(await effectiveRules(manager, child.id)).toEqual(before);
  });

  it('нет детей — материализовать нечего (0)', async () => {
    const lonely = await manager.createSession({
      title: 'lonely',
      settings: { permission: { rules: { execute_shell: 'deny' }, askTimeoutMs: 30_000 } },
    });
    expect(
      await materializeInheritedPolicyForChildren({
        sessionManager: manager,
        parentId: lonely.id,
      }),
    ).toBe(0);
  });
});
