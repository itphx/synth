/**
 * PROP-145 (шаг 1a): тесты модели vault — маппер «запись → метаданные»,
 * необратимость hash-материала и правила ссылки на скоуп.
 */
import { describe, expect, it } from 'vitest';

import {
  buildVaultHashMaterial,
  cloneVaultKindSpec,
  hasVaultMaterial,
  isVaultHashMaterial,
  assertVaultScopeRef,
  kvKeysOf,
  parseVaultKvValue,
  resolveTokenHeader,
  resolveVaultSecretState,
  toVaultSecretMeta,
  vaultScopeId,
  verifyVaultHashMaterial,
  VAULT_HASH_PREFIX,
  VAULT_KV_KEY_PATTERN,
  VAULT_KV_MAX_KEYS,
  VAULT_SECRET_ID_PREFIX,
  VAULT_SECRET_KINDS,
  VAULT_SECRET_STATES,
  VAULT_SECRET_VALUE_MAX,
  VaultSecretScopeError,
  type VaultSecret,
} from './vault-secrets.js';

/** Тестовое значение секрета: не должно появляться ни в одной форме метаданных. */
const PLAINTEXT = 'ghp_super-secret-token-do-not-leak';

/** Полная запись для маппера (материал — «шифротекст» как в сторе). */
function secret(over: Partial<VaultSecret> = {}): VaultSecret {
  return {
    id: `${VAULT_SECRET_ID_PREFIX}abc`,
    name: 'gitverse-pat',
    scope: 'project',
    projectId: 'prj_1',
    kind: 'token',
    material: `enc:v1:${'IV'.repeat(6)}:${'TAG'.repeat(6)}:${'CT'.repeat(6)}`,
    kindSpec: { header: 'Authorization', prefix: 'Bearer ' },
    createdBy: 'user-1',
    createdAt: '2026-11-25T10:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    ...over,
  };
}

describe('toVaultSecretMeta (PROP-145)', () => {
  it('не отдаёт материал, добавляет маску и признаки', () => {
    const meta = toVaultSecretMeta(secret({ refreshEnc: 'enc:v1:refresh' }));

    expect(meta.id).toBe(`${VAULT_SECRET_ID_PREFIX}abc`);
    expect(meta.name).toBe('gitverse-pat');
    expect(meta.scope).toBe('project');
    expect(meta.projectId).toBe('prj_1');
    expect(meta.kind).toBe('token');
    expect(meta.hasRefresh).toBe(true);
    expect(meta.revealable).toBe(true);

    // Полей с материалом в метаданных нет вовсе.
    expect(Object.keys(meta)).not.toContain('material');
    expect(Object.keys(meta)).not.toContain('refreshEnc');
    // Сериализация метаданных — без значения и без шифротекста.
    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain(PLAINTEXT);
    expect(serialized).not.toContain('enc:v1:');
    // Маска — необратимая сводка (`mask:…`), а не само значение.
    expect(meta.mask.startsWith('mask:')).toBe(true);
    expect(meta.mask).not.toContain(PLAINTEXT);
  });

  it('маска стабильна: одинаковый материал → одинаковая маска, разный → разная', () => {
    const material = secret().material;
    expect(toVaultSecretMeta(secret()).mask).toBe(toVaultSecretMeta(secret()).mask);
    expect(toVaultSecretMeta(secret({ material: `${material}x` })).mask).not.toBe(
      toVaultSecretMeta(secret()).mask,
    );
  });

  it('hash не revealable и не раскрывает материал через hasRefresh', () => {
    const meta = toVaultSecretMeta(
      secret({ kind: 'hash', material: buildVaultHashMaterial(PLAINTEXT) }),
    );
    expect(meta.revealable).toBe(false);
    expect(meta.hasRefresh).toBe(false);
    expect(JSON.stringify(meta)).not.toContain(PLAINTEXT);
  });

  it('kindSpec копируется (мутация метаданных не меняет запись)', () => {
    const source = secret();
    const meta = toVaultSecretMeta(source);
    meta.kindSpec!.scopes = ['x'];
    meta.kindSpec!.header = 'X-Api-Key';
    expect(source.kindSpec?.header).toBe('Authorization');
    expect(source.kindSpec?.scopes).toBeUndefined();
  });

  it('instance-скоуп: projectId остаётся null', () => {
    const meta = toVaultSecretMeta(secret({ scope: 'instance', projectId: null }));
    expect(meta.scope).toBe('instance');
    expect(meta.projectId).toBeNull();
  });
});

/**
 * ADR-151: состояние записи — четыре значения и жёсткий приоритет
 * (`revoked` > `pending` > `expired` > `active`). Правило живёт в одном хелпере,
 * поэтому проверяется отдельно от хранилищ/HTTP.
 */
describe('resolveVaultSecretState (ADR-151 — состояние записи)', () => {
  /** Фиксированное «сейчас» для проверки срока. */
  const NOW = Date.parse('2026-06-01T00:00:00.000Z');

  it('набор состояний — ровно четыре и в объявленном порядке', () => {
    expect(VAULT_SECRET_STATES).toEqual(['pending', 'active', 'expired', 'revoked']);
  });

  it('материал есть, срок не истёк — active', () => {
    expect(
      resolveVaultSecretState({ material: 'enc:v1:x', expiresAt: '2027-01-01' }, NOW),
    ).toBe('active');
    // Без срока — тоже active (срок необязателен).
    expect(resolveVaultSecretState({ material: 'enc:v1:x' }, NOW)).toBe('active');
  });

  it('материала нет (undefined/null/пусто) — pending', () => {
    expect(resolveVaultSecretState({}, NOW)).toBe('pending');
    expect(resolveVaultSecretState({ material: null }, NOW)).toBe('pending');
    expect(resolveVaultSecretState({ material: '' }, NOW)).toBe('pending');
    // Метаданные несут признак `initialized` — он источник правды без материала.
    expect(resolveVaultSecretState({ initialized: false }, NOW)).toBe('pending');
    expect(resolveVaultSecretState({ initialized: true }, NOW)).toBe('active');
  });

  it('срок в прошлом (и битая дата) — expired', () => {
    expect(
      resolveVaultSecretState({ material: 'enc:v1:x', expiresAt: '2026-05-31T23:59:59.000Z' }, NOW),
    ).toBe('expired');
    // Срок «сейчас» — уже истёк (сомнение не в пользу использования секрета).
    expect(
      resolveVaultSecretState({ material: 'enc:v1:x', expiresAt: '2026-06-01T00:00:00.000Z' }, NOW),
    ).toBe('expired');
    expect(resolveVaultSecretState({ material: 'enc:v1:x', expiresAt: 'не-дата' }, NOW)).toBe(
      'expired',
    );
  });

  it('revokedAt задан — revoked', () => {
    expect(
      resolveVaultSecretState({ material: 'enc:v1:x', revokedAt: '2026-05-01T00:00:00.000Z' }, NOW),
    ).toBe('revoked');
  });

  it('приоритет: revoked > pending > expired', () => {
    // revoked поверх всего — даже без материала и с истёкшим сроком.
    expect(
      resolveVaultSecretState(
        { material: null, expiresAt: '2000-01-01', revokedAt: '2026-05-01T00:00:00.000Z' },
        NOW,
      ),
    ).toBe('revoked');
    // pending важнее срока: использовать всё равно нечего.
    expect(resolveVaultSecretState({ material: null, expiresAt: '2000-01-01' }, NOW)).toBe(
      'pending',
    );
  });
});

describe('toVaultSecretMeta: state/initialized/mask (ADR-151)', () => {
  it('active-запись: initialized true, state active, маска непустая', () => {
    const meta = toVaultSecretMeta(secret({ expiresAt: '2099-01-01' }));
    expect(meta.initialized).toBe(true);
    expect(meta.state).toBe('active');
    expect(meta.mask.startsWith('mask:')).toBe(true);
    expect('revokedAt' in meta).toBe(false);
  });

  it('pending-запись: initialized false, state pending, маска пуста', () => {
    const pending = secret();
    delete pending.material;
    const meta = toVaultSecretMeta(pending);
    expect(meta.initialized).toBe(false);
    expect(meta.state).toBe('pending');
    // Скрывать нечего — маски нет (пустая строка), а не `mask:` от пустоты.
    expect(meta.mask).toBe('');
    // Поля материала в метаданных всё равно нет.
    expect(Object.keys(meta)).not.toContain('material');
  });

  it('истёкшая запись: state expired, но initialized true (материал есть)', () => {
    const meta = toVaultSecretMeta(secret({ expiresAt: '2000-01-01' }));
    expect(meta.state).toBe('expired');
    expect(meta.initialized).toBe(true);
  });

  it('отозванная запись: state revoked, revokedAt в метаданных, маска сохранена', () => {
    const meta = toVaultSecretMeta(secret({ revokedAt: '2026-05-01T00:00:00.000Z' }));
    expect(meta.state).toBe('revoked');
    expect(meta.revokedAt).toBe('2026-05-01T00:00:00.000Z');
    expect(meta.initialized).toBe(true);
    expect(meta.mask.startsWith('mask:')).toBe(true);
  });

  it('hasVaultMaterial: null/undefined/пустая строка — «материала нет»', () => {
    expect(hasVaultMaterial('enc:v1:x')).toBe(true);
    expect(hasVaultMaterial('')).toBe(false);
    expect(hasVaultMaterial(null)).toBe(false);
    expect(hasVaultMaterial(undefined)).toBe(false);
  });
});

describe('hash-материал (PROP-145)', () => {  it('строится как hash:sha256:<64 hex> и детерминирован', () => {
    const material = buildVaultHashMaterial(PLAINTEXT);
    expect(material.startsWith(VAULT_HASH_PREFIX)).toBe(true);
    expect(material.slice(VAULT_HASH_PREFIX.length)).toMatch(/^[0-9a-f]{64}$/);
    expect(buildVaultHashMaterial(PLAINTEXT)).toBe(material);
    expect(material).not.toContain(PLAINTEXT);
  });

  it('sha256 соответствует тест-векторам FIPS 180-4', () => {
    // Стандартные векторы: "" и "abc" — проверяют и паддинг, и раунды.
    expect(buildVaultHashMaterial('')).toBe(
      `${VAULT_HASH_PREFIX}e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`,
    );
    expect(buildVaultHashMaterial('abc')).toBe(
      `${VAULT_HASH_PREFIX}ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad`,
    );
    // Многоблочный вход (≥ 56 байт — граница паддинга).
    expect(buildVaultHashMaterial('a'.repeat(64))).toBe(
      `${VAULT_HASH_PREFIX}ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb`,
    );
    // UTF-8: многобайтные символы хешируются как байты.
    expect(buildVaultHashMaterial('привет')).toBe(
      `${VAULT_HASH_PREFIX}e58f1e8c55fa105bdd3f40e5037eb0b039b5998d52c05e6cd98878dd2da5cab2`,
    );
  });

  it('verify: положительный и отрицательный результат, не-hash материал → false', () => {
    const material = buildVaultHashMaterial(PLAINTEXT);
    expect(verifyVaultHashMaterial(material, PLAINTEXT)).toBe(true);
    expect(verifyVaultHashMaterial(material, 'wrong')).toBe(false);
    expect(verifyVaultHashMaterial(material, `${PLAINTEXT} `)).toBe(false);
    expect(verifyVaultHashMaterial('enc:v1:aaa:bbb:ccc', PLAINTEXT)).toBe(false);
    expect(verifyVaultHashMaterial(VAULT_HASH_PREFIX, '')).toBe(false);
  });

  it('isVaultHashMaterial распознаёт только hash-материал', () => {
    expect(isVaultHashMaterial(buildVaultHashMaterial(PLAINTEXT))).toBe(true);
    expect(isVaultHashMaterial('enc:v1:a:b:c')).toBe(false);
    expect(isVaultHashMaterial('plain-token')).toBe(false);
  });
});

describe('assertVaultScopeRef / vaultScopeId (PROP-145)', () => {
  it('instance без projectId — валидно', () => {
    expect(() => assertVaultScopeRef({ scope: 'instance', projectId: null })).not.toThrow();
    expect(() => assertVaultScopeRef({ scope: 'instance', projectId: '' })).not.toThrow();
    expect(vaultScopeId({ scope: 'instance', projectId: null })).toBe('instance');
  });

  it('instance с projectId — scope_mismatch', () => {
    try {
      assertVaultScopeRef({ scope: 'instance', projectId: 'prj_1' });
      throw new Error('ожидалась ошибка scope_mismatch');
    } catch (err) {
      expect(err).toBeInstanceOf(VaultSecretScopeError);
      expect((err as VaultSecretScopeError).code).toBe('scope_mismatch');
    }
  });

  it('project без projectId — project_required', () => {
    for (const projectId of [null, '', '   ']) {
      try {
        assertVaultScopeRef({ scope: 'project', projectId });
        throw new Error('ожидалась ошибка project_required');
      } catch (err) {
        expect(err).toBeInstanceOf(VaultSecretScopeError);
        expect((err as VaultSecretScopeError).code).toBe('project_required');
      }
    }
  });

  it('project с projectId — валидно, id скоупа = projectId', () => {
    expect(() => assertVaultScopeRef({ scope: 'project', projectId: 'prj_1' })).not.toThrow();
    expect(vaultScopeId({ scope: 'project', projectId: 'prj_1' })).toBe('prj_1');
  });

  it('неизвестный скоуп — invalid', () => {
    expect(() =>
      assertVaultScopeRef({ scope: 'user' as unknown as 'instance', projectId: null }),
    ).toThrow(/Неизвестный скоуп/);
  });
});

describe('resolveTokenHeader (PROP-145)', () => {
  it('дефолты для token — Authorization / Bearer', () => {
    expect(resolveTokenHeader()).toEqual({ header: 'Authorization', prefix: 'Bearer ' });
    expect(resolveTokenHeader({})).toEqual({ header: 'Authorization', prefix: 'Bearer ' });
  });

  it('явные значения из kindSpec переопределяют дефолты', () => {
    expect(resolveTokenHeader({ header: 'X-Api-Key', prefix: '' })).toEqual({
      header: 'X-Api-Key',
      prefix: '',
    });
  });

  it('пустой header откатывается к дефолту, пустой prefix — значимое значение', () => {
    expect(resolveTokenHeader({ header: '   ' }).header).toBe('Authorization');
    expect(resolveTokenHeader({ prefix: '' }).prefix).toBe('');
  });
});

/**
 * ADR-151 (обновление 2026-11-26): виды `text` и `kv`.
 *
 * `kv` хранится как JSON-объект со строковыми значениями; наружу отдаются
 * только **имена** ключей (`kindSpec.keys`). Разбор — browser-safe хелпер, общий
 * для слоя хранения, HTTP и UI.
 */
describe('виды text/kv (ADR-151)', () => {
  it('состав видов: новые добавлены в конец, существующие не сдвинуты', () => {
    expect(VAULT_SECRET_KINDS).toEqual([
      'token',
      'oauth2',
      'basic',
      'keypair',
      'pem',
      'dsn',
      'hash',
      'text',
      'kv',
    ]);
  });

  it('лимит plaintext-значения и шаблон ключа — единые константы', () => {
    expect(VAULT_SECRET_VALUE_MAX).toBe(64 * 1024);
    expect(VAULT_KV_KEY_PATTERN).toBe('^[A-Za-z_][A-Za-z0-9_]{0,63}$');
    expect(VAULT_KV_MAX_KEYS).toBe(200);
  });

  describe('parseVaultKvValue', () => {
    it('happy path: пары «ключ → значение», многострочность и unicode', () => {
      const value = JSON.stringify({
        API_URL: 'https://api.example.com',
        PRIVATE_NOTE: 'первая строка\nвторая строка\n\tтретья — с тире и 🚀',
        _internal: 'ok',
      });
      const parsed = parseVaultKvValue(value);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.keys).toEqual(['API_URL', 'PRIVATE_NOTE', '_internal']);
      expect(parsed.entries.API_URL).toBe('https://api.example.com');
      // Многострочное значение переживает разбор без своего формата.
      expect(parsed.entries.PRIVATE_NOTE!.split('\n')).toHaveLength(3);
      expect(parsed.entries.PRIVATE_NOTE).toContain('🚀');
    });

    it('пустой объект — валидный kv без ключей', () => {
      const parsed = parseVaultKvValue('{}');
      expect(parsed).toEqual({ ok: true, entries: {}, keys: [] });
    });

    it('invalid_json: результат не содержит ни значения, ни его фрагмента', () => {
      const marker = 'marker-do-not-leak-0123456789';
      const parsed = parseVaultKvValue(`{"TOKEN": ${marker}}`);
      expect(parsed).toEqual({ ok: false, reason: 'invalid_json' });
      expect(JSON.stringify(parsed)).not.toContain(marker);
    });

    it('not_object: null, массив, число, строка, boolean', () => {
      for (const value of ['null', '[1,2]', '42', '"строка"', 'true']) {
        expect(parseVaultKvValue(value), value).toEqual({ ok: false, reason: 'not_object' });
      }
    });

    it('invalid_key: имя ключа вне шаблона', () => {
      for (const key of ['1KEY', 'bad-key', 'ключ', 'with space', 'a'.repeat(65)]) {
        const parsed = parseVaultKvValue(JSON.stringify({ [key]: 'x' }));
        expect(parsed, key).toEqual({ ok: false, reason: 'invalid_key' });
      }
    });

    it('non_string_value: значение ключа — не строка', () => {
      for (const value of [
        JSON.stringify({ A: 1 }),
        JSON.stringify({ A: null }),
        JSON.stringify({ A: { nested: 'x' } }),
        JSON.stringify({ A: ['x'] }),
      ]) {
        expect(parseVaultKvValue(value), value).toEqual({
          ok: false,
          reason: 'non_string_value',
        });
      }
    });

    it('too_large: длиннее VAULT_SECRET_VALUE_MAX проверяется до разбора', () => {
      const big = `{"A": "${'x'.repeat(VAULT_SECRET_VALUE_MAX)}"}`;
      expect(parseVaultKvValue(big)).toEqual({ ok: false, reason: 'too_large' });
      // Граница включительна: ровно в пределах лимита — ещё валидно.
      const exact = JSON.stringify({ A: 'x'.repeat(VAULT_SECRET_VALUE_MAX - 10) });
      expect(exact.length).toBeLessThanOrEqual(VAULT_SECRET_VALUE_MAX);
      expect(parseVaultKvValue(exact).ok).toBe(true);
    });
  });

  describe('kvKeysOf', () => {
    it('отдаёт имена ключей валидного значения', () => {
      expect(kvKeysOf(JSON.stringify({ B: '2', A: '1' }))).toEqual(['B', 'A']);
    });

    it('невалидное значение — пустой массив (без исключения и без текста ошибки)', () => {
      const marker = 'marker-do-not-leak-abcdef';
      for (const value of ['', 'не json', `{"A": ${marker}}`, '[]', '{"A": 1}']) {
        expect(kvKeysOf(value), value).toEqual([]);
      }
    });
  });

  it('cloneVaultKindSpec копирует keys (без общих ссылок)', () => {
    const spec = { keys: ['TOKEN', 'API_URL'] };
    const copy = cloneVaultKindSpec(spec)!;
    expect(copy.keys).toEqual(['TOKEN', 'API_URL']);
    copy.keys!.push('extra');
    expect(spec.keys).toEqual(['TOKEN', 'API_URL']);
  });

  it('метаданные kv несут имена ключей и не несут значения', () => {
    const meta = toVaultSecretMeta(
      secret({
        kind: 'kv',
        kindSpec: { keys: ['API_URL', 'TOKEN'] },
      }),
    );
    expect(meta.kind).toBe('kv');
    expect(meta.kindSpec?.keys).toEqual(['API_URL', 'TOKEN']);
    expect(meta.revealable).toBe(true);
    expect(JSON.stringify(meta)).not.toContain(PLAINTEXT);
  });
});
