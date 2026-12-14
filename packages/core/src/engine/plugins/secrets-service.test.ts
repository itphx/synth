/**
 * ADR-160 Ф7 (S13 п1): `facade.secrets` — обфускация/деобфускация секретов
 * сессии для плагинов.
 *
 * Проверяется контракт сервиса:
 * - `obfuscate` маскирует известное значение из карты и добавляет новое в
 *   карту; повторный вызов переиспользует плейсхолдер;
 * - `deobfuscate` возвращает значение; неразрешённый v2-токен — бросает
 *   (fail-closed, не глотается);
 * - `containsSecrets` — паттерн есть/нет;
 * - аудит `scope:'vault'`/`action:'use'` пишется без значения и текста;
 * - сессия-ребёнок пишет/читает карту родителя (`parentId`).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { formatVaultSecretToken } from '@itphx/synth-shared';

import { FileStore } from '../../storage/file-store.js';
import { MemorySecurityAuditRepository } from '../../storage/memory/security-audit.js';
import { SessionManager } from '../../sessions/manager.js';
import { createPluginSecretsService } from './secrets-service.js';

/** Маркеры собираются в рантайме (secret-scan не должен видеть литералов). */
const KNOWN_VALUE = ['Sup3r', 'Fixture', 'Value'].join('');
const PATTERN_VALUE = ['sk-', 'abcdefghijklmnopqrst'].join('');
const PLACEHOLDER_1 = '⟦SYNTH_SECRET_1⟧';

async function withSessions(
  run: (ctx: { sessions: SessionManager }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'synth-plugin-secrets-'));
  try {
    const store = new FileStore({ dataDir: dir });
    const sessions = new SessionManager(store);
    await run({ sessions });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Записать карту обфускации в метаданные сессии. */
async function setMap(
  sessions: SessionManager,
  sessionId: string,
  map: Record<string, string>,
): Promise<void> {
  await sessions.mutateMeta(sessionId, (meta) => {
    meta.obfuscationMap = map;
  });
}

describe('facade.secrets — сервис секретов плагина (ADR-160 Ф7)', () => {
  it('obfuscate маскирует известное значение из карты и добавляет новое', async () => {
    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 's', userId: 'root' });
      await setMap(sessions, session.id, { [PLACEHOLDER_1]: KNOWN_VALUE });
      const service = createPluginSecretsService('demo', { sessionManager: sessions });

      const text = `известный=${KNOWN_VALUE} новый=${PATTERN_VALUE}`;
      const masked = await service.obfuscate(session.id, text);

      expect(masked).not.toContain(KNOWN_VALUE);
      expect(masked).not.toContain(PATTERN_VALUE);
      expect(masked).toContain(PLACEHOLDER_1);
      expect(masked).toMatch(/⟦SYNTH_SECRET_2⟧/);

      const meta = await sessions.getSessionMeta(session.id);
      expect(meta?.obfuscationMap?.[PLACEHOLDER_1]).toBe(KNOWN_VALUE);
      const values = Object.values(meta?.obfuscationMap ?? {});
      expect(values).toContain(KNOWN_VALUE);
      expect(values).toContain(PATTERN_VALUE);
    });
  });

  it('повторный obfuscate переиспользует плейсхолдер и не раздувает карту', async () => {
    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 's', userId: 'root' });
      const service = createPluginSecretsService('demo', { sessionManager: sessions });

      const text = `ключ ${PATTERN_VALUE}`;
      const first = await service.obfuscate(session.id, text);
      const second = await service.obfuscate(session.id, text);

      expect(second).toBe(first);
      const meta = await sessions.getSessionMeta(session.id);
      expect(Object.keys(meta?.obfuscationMap ?? {})).toHaveLength(1);
    });
  });

  it('deobfuscate возвращает значения по плейсхолдерам сессии', async () => {
    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 's', userId: 'root' });
      await setMap(sessions, session.id, { [PLACEHOLDER_1]: KNOWN_VALUE });
      const service = createPluginSecretsService('demo', { sessionManager: sessions });

      const text = `значение: ${PLACEHOLDER_1}`;
      expect(await service.deobfuscate(session.id, text)).toBe(`значение: ${KNOWN_VALUE}`);
    });
  });

  it('deobfuscate неразрешённого v2-токена бросает (fail-closed)', async () => {
    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 's', userId: 'root' });
      const service = createPluginSecretsService('demo', { sessionManager: sessions });
      const token = formatVaultSecretToken({ projectId: null, name: 'missing-secret' });

      await expect(service.deobfuscate(session.id, `X: ${token}`)).rejects.toThrow();
    });
  });

  it('нет сессии → fail-closed (ошибка)', async () => {
    await withSessions(async ({ sessions }) => {
      const service = createPluginSecretsService('demo', { sessionManager: sessions });
      await expect(service.obfuscate('нет-такой', `ключ ${PATTERN_VALUE}`)).rejects.toThrow();
    });
  });

  it('containsSecrets: паттерн есть/нет', async () => {
    await withSessions(async ({ sessions }) => {
      const service = createPluginSecretsService('demo', { sessionManager: sessions });
      expect(service.containsSecrets(`токен ${PATTERN_VALUE}`)).toBe(true);
      expect(service.containsSecrets('обычный текст без секретов')).toBe(false);
      expect(service.containsSecrets('')).toBe(false);
    });
  });

  it('аудит: запись scope vault/action use без значения и текста', async () => {
    await withSessions(async ({ sessions }) => {
      const session = await sessions.createSession({ title: 's', userId: 'root' });
      const audit = new MemorySecurityAuditRepository();
      const service = createPluginSecretsService('demo', {
        sessionManager: sessions,
        audit,
        now: () => '2026-01-01T00:00:00.000Z',
      });

      const masked = await service.obfuscate(session.id, `ключ ${PATTERN_VALUE}`);
      await service.deobfuscate(session.id, masked);

      const entries = await audit.list({ scope: 'vault' });
      expect(entries).toHaveLength(2);
      const ops = entries.map((entry) => (entry.after as { op?: string })?.op).sort();
      expect(ops).toEqual(['deobfuscate', 'obfuscate']);
      for (const entry of entries) {
        expect(entry.action).toBe('use');
        expect(entry.source).toBe('runtime');
        expect(entry.actor).toBe('plugin:demo');
        const after = entry.after as { consumer?: string; count?: number };
        expect(after.consumer).toBe('plugin:demo');
        expect(after.count).toBeGreaterThan(0);
        const dumped = JSON.stringify(entry);
        expect(dumped).not.toContain(PATTERN_VALUE);
        expect(dumped).not.toContain(KNOWN_VALUE);
      }
    });
  });

  it('сессия-ребёнок без своей карты пишет/читает карту родителя', async () => {
    await withSessions(async ({ sessions }) => {
      const parent = await sessions.createSession({ title: 'parent', userId: 'root' });
      const child = await sessions.createSession({
        title: 'child',
        userId: 'root',
        parentId: parent.id,
      });
      const service = createPluginSecretsService('demo', { sessionManager: sessions });

      const masked = await service.obfuscate(child.id, `ключ ${PATTERN_VALUE}`);

      const parentMeta = await sessions.getSessionMeta(parent.id);
      const childMeta = await sessions.getSessionMeta(child.id);
      const parentEntries = Object.entries(parentMeta?.obfuscationMap ?? {});
      expect(parentEntries).toHaveLength(1);
      expect(parentEntries[0]?.[1]).toBe(PATTERN_VALUE);
      expect(masked).toContain(parentEntries[0]?.[0] ?? '<нет плейсхолдера>');
      // Карта ребёнка не тронута — плейсхолдеры живут у родителя.
      expect(childMeta?.obfuscationMap ?? {}).toEqual({});
      // Деобфускация по сессии-ребёнку читает карту родителя.
      expect(await service.deobfuscate(child.id, masked)).toBe(`ключ ${PATTERN_VALUE}`);
    });
  });
});
