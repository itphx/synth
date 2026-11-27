/**
 * PROP-145 (закрытие долга) + ADR-151 (аудит F-4): шов ответа
 * `GET /api/v2/sessions/:id/secrets` — **адрес без значения**.
 *
 * Проверяется ровно то, чем маршрут отличается от «плоского» ответа:
 *
 * 1) по умолчанию `secrets` содержит МАСКИ (`•••`) для legacy-значений и пусто
 *    для vault-ссылок — значение не появляется ни в одном поле, даже
 *    сериализованном;
 * 2) значения отдаются только при `withSecrets` (то есть когда право раскрытия
 *    уже проверено границей) — `with_secrets` сам по себе права не даёт
 *    (`decideSessionSecretsAccess`: `AUDITOR` — маски, значения только
 *    владелец/`ADMIN`);
 * 3) `placeholders[]` — адрес: плейсхолдер + источник (`legacy`/`vault`), для
 *    vault — `secretId`/`scope`/`projectId`, значений нет по конструкции;
 * 4) `wantsSessionSecretValues` читает намерение клиента (`1`/`true`), не право.
 */
import { describe, it, expect } from 'vitest';
import type { VaultSecretScope } from '@itphx/synth-shared';
import { formatVaultSecretToken } from '@itphx/synth-shared';
import {
  SESSION_SECRET_MASK,
  buildSessionSecretsPayload,
  decideSessionSecretsAccess,
  wantsSessionSecretValues,
} from './session-secrets.js';

/** Значение legacy-карты: не должно встречаться в ответе без раскрытия. */
const LEGACY_VALUE = 'sk-legacy-do-not-leak-0123456789';
const LEGACY_VALUE_2 = 'ghp-second-do-not-leak-9876543210';

/** id проекта в адресе ссылки (ADR-153 §1: проект адресуется id). */
const PROJECT_ID = '194f188b-9f6f-4491-9f52-47e1489e45b6';

/** Минимум сведений о сессии для сборки ответа (история не нужна). */
const sessionWith = (
  map: Record<string, string> | undefined,
  refs?: Record<string, { scope: VaultSecretScope; projectId: string | null; secretId: string }>,
) => ({
  id: 's1',
  ...(map !== undefined ? { obfuscationMap: map } : {}),
  ...(refs !== undefined ? { obfuscationRefs: refs } : {}),
});

describe('buildSessionSecretsPayload — маски по умолчанию (значений нет)', () => {
  it('legacy-значение → маска, плейсхолдер с источником legacy', () => {
    const payload = buildSessionSecretsPayload(sessionWith({ '⟦SYNTH_SECRET_1⟧': LEGACY_VALUE }));

    expect(payload.sessionId).toBe('s1');
    expect(payload.placeholders).toEqual([{ placeholder: '⟦SYNTH_SECRET_1⟧', source: 'legacy' }]);
    expect(payload.secrets).toEqual({ '⟦SYNTH_SECRET_1⟧': SESSION_SECRET_MASK });
    expect(JSON.stringify(payload)).not.toContain(LEGACY_VALUE);
  });

  it('vault-ссылка → адрес (secretId/scope/projectId) и НЕТ ключа в `secrets`', () => {
    const payload = buildSessionSecretsPayload(sessionWith(undefined, {
      '⟦SYNTH_SECRET_1⟧': { scope: 'project', projectId: 'p1', secretId: 'vs_7' },
    }));

    expect(payload.placeholders).toEqual([{
      placeholder: '⟦SYNTH_SECRET_1⟧',
      source: 'vault',
      secretId: 'vs_7',
      scope: 'project',
      projectId: 'p1',
    }]);
    // Значения маршрут не читает: ссылка значения не содержит.
    expect(payload.secrets).toEqual({});
  });

  it('смешанная сессия: legacy — маска, vault — только адрес; сортировка числовая', () => {
    const payload = buildSessionSecretsPayload(sessionWith(
      { '⟦SYNTH_SECRET_10⟧': LEGACY_VALUE, '⟦SYNTH_SECRET_2⟧': LEGACY_VALUE_2 },
      { '⟦SYNTH_SECRET_1⟧': { scope: 'instance', projectId: null, secretId: 'vs_1' } },
    ));

    // `⟦…_2⟧` раньше `⟦…_10⟧` (числовой хвост важнее лексикографики).
    expect(payload.placeholders.map((item) => item.placeholder)).toEqual([
      '⟦SYNTH_SECRET_1⟧',
      '⟦SYNTH_SECRET_2⟧',
      '⟦SYNTH_SECRET_10⟧',
    ]);
    expect(payload.secrets).toEqual({
      '⟦SYNTH_SECRET_2⟧': SESSION_SECRET_MASK,
      '⟦SYNTH_SECRET_10⟧': SESSION_SECRET_MASK,
    });
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain(LEGACY_VALUE);
    expect(raw).not.toContain(LEGACY_VALUE_2);
  });

  it('ссылка в vault побеждает legacy-значение того же плейсхолдера', () => {
    const payload = buildSessionSecretsPayload(sessionWith(
      { '⟦SYNTH_SECRET_1⟧': LEGACY_VALUE },
      { '⟦SYNTH_SECRET_1⟧': { scope: 'instance', projectId: null, secretId: 'vs_1' } },
    ));

    expect(payload.placeholders).toEqual([{
      placeholder: '⟦SYNTH_SECRET_1⟧',
      source: 'vault',
      secretId: 'vs_1',
      scope: 'instance',
      projectId: null,
    }]);
    expect(payload.secrets).toEqual({});
  });

  it('пустых входов достаточно: пустая сессия → пустой ответ без значений', () => {
    for (const session of [
      sessionWith(undefined),
      sessionWith({}),
      sessionWith({}, {}),
    ]) {
      const payload = buildSessionSecretsPayload(session);
      expect(payload).toEqual({ sessionId: 's1', placeholders: [], secrets: {} });
    }
  });

  it('ADR-153: v2-токен в ссылках → source vault (адрес, значения нет)', () => {
    const literal = formatVaultSecretToken({ projectId: PROJECT_ID, name: 'corp-env', key: 'API_URL' });
    const payload = buildSessionSecretsPayload(sessionWith(undefined, {
      [literal]: { scope: 'project', projectId: PROJECT_ID, secretId: 'vs_9' },
    }));

    expect(payload.placeholders).toEqual([{
      placeholder: literal,
      source: 'vault',
      secretId: 'vs_9',
      scope: 'project',
      projectId: PROJECT_ID,
    }]);
    expect(payload.secrets).toEqual({});
  });

  it('ADR-153: v2-токен без ссылки (текст из другой сессии) → тоже vault, scope из адреса', () => {
    const instanceToken = formatVaultSecretToken({ name: 'gitverse-pat' });
    const projectToken = formatVaultSecretToken({ projectId: PROJECT_ID, name: 'corp-token' });
    // Токен как ключ legacy-карты: значение не отдаётся ни при каком раскрытии —
    // адрес значения не несёт, а карту с таким ключом писать нечему.
    const payload = buildSessionSecretsPayload(sessionWith(
      { [instanceToken]: LEGACY_VALUE, [projectToken]: LEGACY_VALUE_2 },
    ), { withSecrets: true });

    expect(payload.placeholders).toEqual(expect.arrayContaining([
      { placeholder: instanceToken, source: 'vault', scope: 'instance', projectId: null },
      { placeholder: projectToken, source: 'vault', scope: 'project', projectId: PROJECT_ID },
    ]));
    expect(payload.secrets).toEqual({});
    expect(JSON.stringify(payload)).not.toContain(LEGACY_VALUE);
    expect(JSON.stringify(payload)).not.toContain(LEGACY_VALUE_2);
  });

  it('пустое значение → плейсхолдер есть, маски нет (маскировать нечего)', () => {
    const payload = buildSessionSecretsPayload(sessionWith({ '⟦SYNTH_SECRET_1⟧': '' }));
    expect(payload.placeholders).toEqual([{ placeholder: '⟦SYNTH_SECRET_1⟧', source: 'legacy' }]);
    expect(payload.secrets).toEqual({});
  });
});

describe('buildSessionSecretsPayload — значения только при праве (withSecrets)', () => {
  it('withSecrets: true (право проверено границей) → значение legacy', () => {
    const payload = buildSessionSecretsPayload(
      sessionWith({ '⟦SYNTH_SECRET_1⟧': LEGACY_VALUE }),
      { withSecrets: true },
    );
    expect(payload.secrets).toEqual({ '⟦SYNTH_SECRET_1⟧': LEGACY_VALUE });
  });

  it('withSecrets: false/не задан → маска (значение не утекает)', () => {
    for (const opts of [{}, { withSecrets: false }]) {
      const payload = buildSessionSecretsPayload(
        sessionWith({ '⟦SYNTH_SECRET_1⟧': LEGACY_VALUE }),
        opts,
      );
      expect(payload.secrets).toEqual({ '⟦SYNTH_SECRET_1⟧': SESSION_SECRET_MASK });
      expect(JSON.stringify(payload)).not.toContain(LEGACY_VALUE);
    }
  });

  it('значения vault не раскрываются даже при withSecrets (маршрут их не читает)', () => {
    const payload = buildSessionSecretsPayload(
      sessionWith(undefined, {
        '⟦SYNTH_SECRET_1⟧': { scope: 'instance', projectId: null, secretId: 'vs_1' },
      }),
      { withSecrets: true },
    );
    expect(payload.secrets).toEqual({});
  });
});

describe('decideSessionSecretsAccess — маски и значения это РАЗНЫЕ привилегии (F-4)', () => {
  const access = (isOwner: boolean, isAdmin: boolean, isAuditor: boolean) =>
    decideSessionSecretsAccess({ isOwner, isAdmin, isAuditor });

  it('владелец сессии: маски + значения', () => {
    expect(access(true, false, false)).toEqual({ masks: true, reveal: true });
  });

  it('ADMIN: маски + значения (сквозной доступ)', () => {
    expect(access(false, true, false)).toEqual({ masks: true, reveal: true });
  });

  it('AUDITOR: маски без значений — наблюдение не раскрывает материал', () => {
    expect(access(false, false, true)).toEqual({ masks: true, reveal: false });
  });

  it('AUDITOR, который владеет сессией: свои значения он видит', () => {
    expect(access(true, false, true)).toEqual({ masks: true, reveal: true });
  });

  it('никто из перечисленных (в т.ч. LEAD, участник проекта): ни масок, ни значений', () => {
    expect(access(false, false, false)).toEqual({ masks: false, reveal: false });
  });
});

describe('wantsSessionSecretValues — намерение клиента, а не право', () => {
  it('1 и true (в любом регистре и с пробелами) — просит значения', () => {
    for (const raw of ['1', 'true', 'TRUE', ' True ', '0 ']) {
      expect(wantsSessionSecretValues(raw), raw).toBe(raw.trim().toLowerCase() === '1' || raw.trim().toLowerCase() === 'true');
    }
  });

  it('пусто, мусор и 0 — значения не просят (маски)', () => {
    for (const raw of [undefined, '', '   ', '0', 'yes', 'on', '2']) {
      expect(wantsSessionSecretValues(raw), String(raw)).toBe(false);
    }
  });
});
