/**
 * ADR-153 §6 (исправление дефекта из «Контекста»): **форк наследует ссылки на
 * записи vault**.
 *
 * `forkSession` копировал сообщения и настройки, но не `obfuscationRefs`, поэтому
 * плейсхолдеры истории форка не разворачивались: адрес в токене самодостаточен,
 * однако значение подставляется по ссылке сессии (`refs` → `reveal`).
 *
 * Проверяется:
 * - ссылки копируются (глубокая копия, не общий объект с источником);
 * - без порта секретов форк не падает и **не копирует записи** (значения и так
 *   в vault — копировать нечего): ссылки наследуются как есть;
 * - с портом ссылки на уже удалённые записи отбрасываются;
 * - ошибка порта не отменяет форк (fail-safe: копируются все ссылки).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, ObfuscationSecretRef, VaultSecretMeta } from '@itphx/synth-shared';
import { formatVaultSecretToken, generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import { SessionManager } from './manager.js';
import { FileStore } from '../storage/file-store.js';

// Имя константы без слов token/secret/key: значения тут нет — это адрес ссылки,
// а сканер секретов реагирует на «присваивание длинного значения KEY=…».
const PLACEHOLDER = formatVaultSecretToken({ projectId: null, name: 'pat' });
const REFS: Record<string, ObfuscationSecretRef> = {
  [PLACEHOLDER]: { scope: 'instance', projectId: null, secretId: 'sec_pat' },
};

function message(content: string): Message {
  return {
    id: generateId(),
    role: MessageRole.USER,
    seq: 0,
    origin: 'local',
    parts: [makeTextPart(content)],
    content,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

describe('forkSession: ссылки на секреты наследуются (ADR-153 §6)', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-fork-refs-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  /** Сессия-источник с токеном в истории и ссылкой в метаданных. */
  async function makeSource(manager: SessionManager): Promise<string> {
    const session = await manager.createSession({ title: 'source', userId: 'u1' });
    await manager.addMessage(session.id, message(`код: ${PLACEHOLDER}`));
    await manager.mutateMeta(session.id, (meta) => {
      meta.obfuscationRefs = REFS;
    });
    return session.id;
  }

  it('форк получает копию ссылок (не общий объект с источником)', async () => {
    const manager = new SessionManager(new FileStore({ dataDir }));
    const sourceId = await makeSource(manager);

    const forked = await manager.forkSession(sourceId, {});

    expect(forked.obfuscationRefs).toEqual(REFS);
    // История форка содержит тот же токен — адрес самодостаточен, ссылка есть.
    expect(forked.messages[0]?.content).toBe(`код: ${PLACEHOLDER}`);

    // Глубокая копия: правка ссылок форка не меняет источник.
    await manager.mutateMeta(forked.id, (meta) => {
      meta.obfuscationRefs = { [PLACEHOLDER]: { scope: 'instance', projectId: null, secretId: 'sec_other' } };
    });
    const source = await manager.getSession(sourceId);
    expect(source?.obfuscationRefs).toEqual(REFS);
  });

  it('без порта секретов форк не падает и ничего не копирует в vault', async () => {
    const manager = new SessionManager(new FileStore({ dataDir }));
    const sourceId = await makeSource(manager);

    // `vaultSecrets` не задан — деградация «ссылки без проверки», а не отказ.
    const forked = await manager.forkSession(sourceId, {});

    expect(forked.obfuscationRefs).toEqual(REFS);
    expect(forked.id).not.toBe(sourceId);
  });

  it('с портом ссылки на удалённые записи отбрасываются', async () => {
    const alive: Record<string, VaultSecretMeta | null> = { sec_pat: null };
    const manager = new SessionManager(new FileStore({ dataDir }), {
      vaultSecrets: {
        get: async (_ref, id) => alive[id] ?? null,
      },
    });
    const sourceId = await makeSource(manager);

    const forked = await manager.forkSession(sourceId, {});

    // Запись `sec_pat` портом не найдена — мёртвый адрес не наследуется.
    expect(forked.obfuscationRefs).toBeUndefined();
  });

  it('запись найдена портом → ссылка наследуется', async () => {
    const manager = new SessionManager(new FileStore({ dataDir }), {
      vaultSecrets: {
        get: async () => ({ id: 'sec_pat', name: 'pat' } as VaultSecretMeta),
      },
    });
    const sourceId = await makeSource(manager);

    const forked = await manager.forkSession(sourceId, {});

    expect(forked.obfuscationRefs).toEqual(REFS);
  });

  it('ошибка порта не отменяет форк (fail-safe: ссылки копируются как есть)', async () => {
    const manager = new SessionManager(new FileStore({ dataDir }), {
      vaultSecrets: {
        get: async () => {
          throw new Error('vault_unavailable');
        },
      },
    });
    const sourceId = await makeSource(manager);

    const forked = await manager.forkSession(sourceId, {});

    expect(forked.obfuscationRefs).toEqual(REFS);
  });

  it('сессия без ссылок — форк без `obfuscationRefs`', async () => {
    const manager = new SessionManager(new FileStore({ dataDir }));
    const session = await manager.createSession({ title: 'empty', userId: 'u1' });
    await manager.addMessage(session.id, message('просто текст'));

    const forked = await manager.forkSession(session.id, {});

    expect(forked.obfuscationRefs).toBeUndefined();
  });
});
