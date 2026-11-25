/**
 * PROP-145 (фаза 4b): **авто-захват** задетектированных значений в vault
 * (`engine/gateway/secret-auto-capture.ts`).
 *
 * Слой решает одну задачу: значение, найденное паттерном в запросе к модели и
 * отсутствующее в vault, — создать записью vault (по разрешённому настройкой
 * скоупу) либо оставить в legacy-карте `obfuscationMap`. Правила, которые здесь
 * проверяются:
 * - `off` (дефолт) — не создавать ничего;
 * - `project` — проектный скоуп сессии, сессия без проекта не создаёт (ADR-040);
 * - `instance` — instance-скоуп;
 * - дедуп по `kindSpec.fingerprint` = sha256(значение): повтор не создаёт запись;
 * - лимит `autoCaptureLimitPerScope` — сверх лимита записи нет, `warn` без значения;
 * - сбой порта не ломает ход (значение остаётся в legacy-карте);
 * - создание атрибутировано: журнал `scope:'vault'`/`action:'create'`,
 *   `actor:'system:obfuscation'`, значения в записи нет.
 *
 * Инвариант ADR-036/PROP-145: значение не попадает ни в журнал, ни в текст
 * предупреждений, ни в имя записи (`auto-<8 hex sha256>`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  VAULT_AUTO_CAPTURE_CREATED_BY,
  VAULT_AUTO_CAPTURE_NAME_PREFIX,
  type Session,
} from '@itphx/synth-shared';

import { MemorySecurityAuditRepository } from '../../storage/memory/security-audit.js';
import { MemoryVaultSecretRepository } from '../../storage/memory/vault-secrets.js';
import { VaultSecretStoreError } from '../../storage/ports/vault-secret-repository.js';
import {
  SecretAutoCapture,
  autoCaptureScopeLabel,
  autoSecretName,
  isAutoCapturedSecret,
  resolveAutoCaptureScopeRef,
  secretFingerprint,
} from './secret-auto-capture.js';

/** Значение, которое находит встроенный паттерн (openai) — как в gateway-тестах. */
const PATTERN_VALUE = 'sk-abcdefghijklmnopqrst';
/** Второе значение того же вида (для проверки лимита/нескольких записей). */
const SECOND_PATTERN_VALUE = 'sk-zyxwvutsrqponmlkjihg';
/** Проект сессии в тестах. */
const PROJECT_ID = 'prj_1';

/** Минимальный стаб сессии: слою нужен только `projectId`. */
function session(projectId: string | null): Session {
  return { id: 's1', projectId } as unknown as Session;
}

/** Хелпер: список предупреждений вместо логгера (значения в них попадать не должны). */
function warner(): { warns: string[]; onWarn: (message: string) => void } {
  const warns: string[] = [];
  return { warns, onWarn: (message: string) => warns.push(message) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SecretAutoCapture: режим off (дефолт)', () => {
  it('ничего не создаёт и не читает скоуп', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const list = vi.spyOn(secrets, 'list');
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'off' } });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(0);
    expect(await secrets.listRawAll()).toHaveLength(0);
    expect(list).not.toHaveBeenCalled();
    expect(capture.mode).toBe('off');
  });

  it('конфиг не задан — тоже off (безопасный дефолт)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets });

    expect(capture.mode).toBe('off');
    expect((await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE])).size).toBe(0);
    expect(await secrets.listRawAll()).toHaveLength(0);
  });

  it('пустой список значений — пустая карта без обращений к порту', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const create = vi.spyOn(secrets, 'create');
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'instance' } });

    expect((await capture.captureForSession(session(PROJECT_ID), [])).size).toBe(0);
    expect((await capture.captureForSession(session(PROJECT_ID), ['   '])).size).toBe(0);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('SecretAutoCapture: скоуп записи', () => {
  it('project — создаёт в проектном скоупе сессии', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    const ref = refs.get(PATTERN_VALUE);
    expect(ref).toEqual({ scope: 'project', projectId: PROJECT_ID, secretId: expect.any(String) });
    // Запись видна только проектному скоупу: instance пуст.
    expect(await secrets.list({ scope: 'instance', projectId: null })).toHaveLength(0);
    const metas = await secrets.list({ scope: 'project', projectId: PROJECT_ID });
    expect(metas).toHaveLength(1);
    expect(metas[0]?.id).toBe(ref?.secretId);
    expect(metas[0]?.createdBy).toBe(VAULT_AUTO_CAPTURE_CREATED_BY);
  });

  it('project у сессии без проекта — не создаёт ничего (ADR-040)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    expect((await capture.captureForSession(session(null), [PATTERN_VALUE])).size).toBe(0);
    expect(await secrets.listRawAll()).toHaveLength(0);
  });

  it('instance — создаёт в instance-скоупе даже у проектной сессии', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'instance' } });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.get(PATTERN_VALUE)).toEqual({
      scope: 'instance',
      projectId: null,
      secretId: expect.any(String),
    });
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(0);
    expect(await secrets.list({ scope: 'instance', projectId: null })).toHaveLength(1);
  });
});

describe('SecretAutoCapture: запись и метаданные', () => {
  it('имя — auto-<8 hex sha256(значение)>, вид token, fingerprint в kindSpec', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    const meta = (await secrets.list({ scope: 'project', projectId: PROJECT_ID }))[0];
    const fingerprint = secretFingerprint(PATTERN_VALUE);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(meta?.name).toBe(`${VAULT_AUTO_CAPTURE_NAME_PREFIX}${fingerprint.slice(0, 8)}`);
    expect(meta?.name).toBe(autoSecretName(fingerprint));
    expect(meta?.kind).toBe('token');
    expect(meta?.kindSpec?.fingerprint).toBe(fingerprint);
    expect(meta?.createdBy).toBe(VAULT_AUTO_CAPTURE_CREATED_BY);
    // Метаданные наружу значения не несут (маска — не значение).
    expect(JSON.stringify(meta)).not.toContain(PATTERN_VALUE);
  });

  it('дедуп по fingerprint: повтор того же значения не создаёт новую запись', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    const first = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);
    const second = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(second.get(PATTERN_VALUE)).toEqual(first.get(PATTERN_VALUE));
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(1);
  });

  it('дедуп по fingerprint: значение найдено в другой сессии того же проекта — переиспользуется', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);
    const other = { id: 's2', projectId: PROJECT_ID } as unknown as Session;
    const refs = await capture.captureForSession(other, [PATTERN_VALUE]);

    expect(refs.get(PATTERN_VALUE)?.scope).toBe('project');
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(1);
  });

  it('имя занято (duplicate_name), но fingerprint тот же — запись переиспользуется', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const fingerprint = secretFingerprint(PATTERN_VALUE);
    const seeded = await secrets.create({
      name: autoSecretName(fingerprint),
      scope: 'project',
      projectId: PROJECT_ID,
      kind: 'token',
      value: PATTERN_VALUE,
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
      kindSpec: { fingerprint },
    });
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'project' },
      onWarn: () => {},
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.get(PATTERN_VALUE)?.secretId).toBe(seeded.id);
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(1);
  });

  it('значения не смешиваются со «своими» секретами человека в том же скоупе', async () => {
    const secrets = new MemoryVaultSecretRepository();
    await secrets.create({
      name: 'manual-token',
      scope: 'project',
      projectId: PROJECT_ID,
      kind: 'token',
      value: PATTERN_VALUE,
      createdBy: 'local',
    });
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    // Человеческая запись не считается авто-записью: создаётся отдельная авто-запись.
    expect(refs.size).toBe(1);
    const metas = await secrets.list({ scope: 'project', projectId: PROJECT_ID });
    expect(metas).toHaveLength(2);
    expect(metas.filter((meta) => isAutoCapturedSecret(meta))).toHaveLength(1);
  });
});

describe('SecretAutoCapture: лимит autoCaptureLimitPerScope', () => {
  it('сверх лимита запись не создаётся, warn без значения', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const { warns, onWarn } = warner();
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'project', autoCaptureLimitPerScope: 1 },
      onWarn,
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [
      PATTERN_VALUE,
      SECOND_PATTERN_VALUE,
    ]);

    expect(refs.size).toBe(1);
    expect(refs.has(PATTERN_VALUE)).toBe(true);
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(1);
    expect(warns).toHaveLength(1);
    // В предупреждении — скоуп и лимит, но не значение.
    expect(warns[0]).toContain(`project:${PROJECT_ID}`);
    expect(warns[0]).toContain('лимит');
    expect(warns[0]).not.toContain(PATTERN_VALUE);
    expect(warns[0]).not.toContain(SECOND_PATTERN_VALUE);
  });

  it('лимит 0 — авто-записи не создаются вовсе', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const { warns, onWarn } = warner();
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'instance', autoCaptureLimitPerScope: 0 },
      onWarn,
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(0);
    expect(await secrets.listRawAll()).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0]).not.toContain(PATTERN_VALUE);
  });

  it('дедуп не расходует лимит: повтор известного значения проходит при исчерпанном лимите', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'project', autoCaptureLimitPerScope: 1 },
      onWarn: () => {},
    });

    const first = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);
    // Лимит исчерпан, но значение уже есть — ссылка возвращается без нового warn.
    const second = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);
    const third = await capture.captureForSession(session(PROJECT_ID), [SECOND_PATTERN_VALUE]);

    expect(second.get(PATTERN_VALUE)).toEqual(first.get(PATTERN_VALUE));
    expect(third.size).toBe(0);
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(1);
  });
});

describe('SecretAutoCapture: сбой порта не ломает ход', () => {
  it('ошибка чтения скоупа — пустая карта и warn без значения', async () => {
    const secrets = new MemoryVaultSecretRepository();
    vi.spyOn(secrets, 'list').mockRejectedValue(new Error('нет соединения с БД'));
    const { warns, onWarn } = warner();
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'project' },
      onWarn,
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(0);
    expect(warns).toHaveLength(1);
    // В предупреждении — скоуп и класс ошибки: текст драйвера не проверен на
    // значения секретов, поэтому в лог не идёт (инвариант ADR-036).
    expect(warns[0]).toContain(`project:${PROJECT_ID}`);
    expect(warns[0]).toContain('Error');
    expect(warns[0]).not.toContain('нет соединения с БД');
    expect(warns[0]).not.toContain(PATTERN_VALUE);
  });

  it('ошибка создания записи — значение остаётся в legacy-карте (refs пусты), warn без значения', async () => {
    const secrets = new MemoryVaultSecretRepository();
    vi.spyOn(secrets, 'create').mockRejectedValue(
      new VaultSecretStoreError('encryption_unavailable', 'хранилище недоступно'),
    );
    const { warns, onWarn } = warner();
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'project' },
      onWarn,
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(0);
    expect(warns).toHaveLength(1);
    // Типизированная ошибка порта попадает кодом, значения в тексте нет.
    expect(warns[0]).toContain('encryption_unavailable');
    expect(warns[0]).not.toContain(PATTERN_VALUE);
  });

  it('нетипизированная ошибка порта — в warn только класс (текст не проверен на значения)', async () => {
    const secrets = new MemoryVaultSecretRepository();
    vi.spyOn(secrets, 'create').mockRejectedValue(new TypeError('внутренний сбой'));
    const { warns, onWarn } = warner();
    const capture = new SecretAutoCapture({
      secrets,
      config: { autoCapture: 'instance' },
      onWarn,
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(0);
    expect(warns[0]).toContain('TypeError');
    expect(warns[0]).not.toContain('внутренний сбой');
  });

  it('сбой журнала не отменяет уже созданную запись', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const audit = new MemorySecurityAuditRepository();
    vi.spyOn(audit, 'append').mockRejectedValue(new Error('журнал недоступен'));
    const { warns, onWarn } = warner();
    const capture = new SecretAutoCapture({
      secrets,
      audit,
      config: { autoCapture: 'project' },
      onWarn,
    });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(1);
    expect(await secrets.list({ scope: 'project', projectId: PROJECT_ID })).toHaveLength(1);
    expect(warns.some((message) => message.includes('журнал'))).toBe(true);
  });
});

describe('SecretAutoCapture: журнал созданий (scope vault)', () => {
  it('create/actor=system:obfuscation, значения в записи нет', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const audit = new MemorySecurityAuditRepository();
    const capture = new SecretAutoCapture({ secrets, audit, config: { autoCapture: 'project' } });

    await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    const journal = await audit.list({ scope: 'vault' });
    expect(journal).toHaveLength(1);
    expect(journal[0]?.action).toBe('create');
    expect(journal[0]?.actor).toBe(VAULT_AUTO_CAPTURE_CREATED_BY);
    expect(journal[0]?.after).toMatchObject({
      scope: 'project',
      projectId: PROJECT_ID,
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    expect(JSON.stringify(journal)).not.toContain(PATTERN_VALUE);
  });

  it('дедуп журнал не дублирует: на повтор значения записи нет', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const audit = new MemorySecurityAuditRepository();
    const capture = new SecretAutoCapture({ secrets, audit, config: { autoCapture: 'instance' } });

    await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);
    await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(await audit.list({ scope: 'vault' })).toHaveLength(1);
  });

  it('порт журнала не задан — запись создаётся без записи в журнал', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const capture = new SecretAutoCapture({ secrets, config: { autoCapture: 'project' } });

    const refs = await capture.captureForSession(session(PROJECT_ID), [PATTERN_VALUE]);

    expect(refs.size).toBe(1);
  });
});

describe('швы авто-захвата: fingerprint, имя, скоуп, признак авто', () => {
  it('secretFingerprint — sha256 значения в hex (детерминирован, значения не содержит)', () => {
    const fingerprint = secretFingerprint(PATTERN_VALUE);

    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprint).toBe(secretFingerprint(PATTERN_VALUE));
    expect(fingerprint).not.toBe(secretFingerprint(SECOND_PATTERN_VALUE));
    expect(fingerprint).not.toContain(PATTERN_VALUE);
  });

  it('autoSecretName — префикс auto- и 8 hex хеша', () => {
    const fingerprint = secretFingerprint(PATTERN_VALUE);
    expect(autoSecretName(fingerprint)).toBe(`${VAULT_AUTO_CAPTURE_NAME_PREFIX}${fingerprint.slice(0, 8)}`);
    expect(autoSecretName(fingerprint)).toMatch(/^auto-[0-9a-f]{8}$/);
  });

  it('isAutoCapturedSecret — только createdBy=system:obfuscation', () => {
    expect(isAutoCapturedSecret({ createdBy: VAULT_AUTO_CAPTURE_CREATED_BY })).toBe(true);
    expect(isAutoCapturedSecret({ createdBy: 'local' })).toBe(false);
    expect(isAutoCapturedSecret({ createdBy: null })).toBe(false);
  });

  it('resolveAutoCaptureScopeRef — адрес порта из метаданных записи', () => {
    expect(resolveAutoCaptureScopeRef({ scope: 'instance', projectId: null })).toEqual({
      scope: 'instance',
      projectId: null,
    });
    expect(resolveAutoCaptureScopeRef({ scope: 'project', projectId: 'prj_1' })).toEqual({
      scope: 'project',
      projectId: 'prj_1',
    });
    // Проектная запись без проекта неадресуема — `null` (данные невалидны).
    expect(resolveAutoCaptureScopeRef({ scope: 'project', projectId: null })).toBeNull();
    expect(resolveAutoCaptureScopeRef({ scope: 'project', projectId: '  ' })).toBeNull();
  });

  it('autoCaptureScopeLabel — метка скоупа для отчёта (без значения)', () => {
    expect(autoCaptureScopeLabel({ scope: 'instance', projectId: null })).toBe('instance');
    expect(autoCaptureScopeLabel({ scope: 'project', projectId: 'prj_1' })).toBe('project:prj_1');
  });
});
