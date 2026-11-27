/**
 * ADR-153 §1: разбор и сборка самодостаточной ссылки на секрет.
 *
 * Проверяется ровно правило формата (без vault и прав):
 * 1. все четыре формы адреса — инстансная короткая, инстансная полная
 *    (`instance/<имя>`), проектная (uuid), ключ `kv`;
 * 2. `format` ↔ `parse` — взаимно обратны (round-trip);
 * 3. невалидные адреса отвергаются: пустое имя, `:` без имени, `/` в имени,
 *    кириллица, слишком длинное имя, битый ключ;
 * 4. `findVaultSecretTokens` находит несколько токенов в тексте и **не**
 *    захватывает legacy-номерной вид `⟦SYNTH_SECRET_1⟧` (он читается бессрочно
 *    старым механизмом, адреса у него нет).
 *
 * Фикстуры собираются в рантайме (`formatVaultSecretToken`): в репозитории не
 * должно быть похожих на секреты литералов (гейт `scripts/secret-scan.mjs`).
 */

import { describe, expect, it } from 'vitest';

import {
  findVaultSecretTokens,
  formatVaultSecretToken,
  isVaultSecretToken,
  parseVaultSecretTarget,
  parseVaultSecretToken,
  VAULT_SECRET_TOKEN_INSTANCE,
  VAULT_SECRET_TOKEN_REGEX,
  isVaultSecretName,
  VAULT_SECRET_NAME_MAX,
} from './index.js';

/** UUID проекта: адрес проектного секрета — только по id (ADR-153 §1). */
const PROJECT_ID = '194f188b-9f6f-4491-9f52-47e1489e45b6';

/** Токен-литерал собирается кодом, а не пишется в файле (anti-leak гигиена). */
const token = (props: Parameters<typeof formatVaultSecretToken>[0]): string =>
  formatVaultSecretToken(props);

describe('parseVaultSecretToken: четыре формы адреса', () => {
  it('инстансная короткая форма (`<имя>`) — скоуп instance', () => {
    expect(parseVaultSecretToken(token({ name: 'gitverse-pat' }))).toEqual({
      projectId: null,
      name: 'gitverse-pat',
      key: null,
    });
  });

  it('инстансная полная форма (`instance/<имя>`) — тот же скоуп instance', () => {
    expect(parseVaultSecretToken(token({ projectId: null, name: 'gitverse-pat' }))).toEqual({
      projectId: null,
      name: 'gitverse-pat',
      key: null,
    });
  });

  it('проектная форма: проект адресуется id (uuid)', () => {
    expect(parseVaultSecretToken(token({ projectId: PROJECT_ID, name: 'corp-token' }))).toEqual({
      projectId: PROJECT_ID,
      name: 'corp-token',
      key: null,
    });
  });

  it('ключ kv-секрета (`:<ключ>`) — и для инстансного, и для проектного', () => {
    expect(parseVaultSecretToken(token({ name: 'corp-env', key: 'API_URL' }))).toEqual({
      projectId: null,
      name: 'corp-env',
      key: 'API_URL',
    });
    expect(
      parseVaultSecretToken(token({ projectId: PROJECT_ID, name: 'corp-env', key: 'API_URL' })),
    ).toEqual({ projectId: PROJECT_ID, name: 'corp-env', key: 'API_URL' });
  });

  it('имя с точками/дефисами/подчёркиваниями допустимо', () => {
    expect(parseVaultSecretToken(token({ name: 'prod.db-2_token' }))?.name).toBe('prod.db-2_token');
  });
});

describe('formatVaultSecretToken ↔ parseVaultSecretToken: round-trip', () => {
  const addresses = [
    { projectId: null, name: 'gitverse-pat', key: null },
    { projectId: PROJECT_ID, name: 'gitverse-pat', key: null },
    { projectId: null, name: 'corp-env', key: 'API_URL' },
    { projectId: PROJECT_ID, name: 'corp-env', key: 'API_URL' },
  ];

  it('parse(format(x)) === x для всех форм', () => {
    for (const address of addresses) {
      expect(parseVaultSecretToken(formatVaultSecretToken(address))).toEqual(address);
    }
  });

  it('format(parse(t)) === t: сериализация стабильна', () => {
    for (const address of addresses) {
      const literal = formatVaultSecretToken(address);
      const parsed = parseVaultSecretToken(literal);
      expect(parsed).not.toBeNull();
      expect(formatVaultSecretToken(parsed!)).toBe(literal);
    }
  });

  it('инстансный секрет форматируется полной формой `instance/<имя>`', () => {
    const literal = formatVaultSecretToken({ name: 'gitverse-pat' });
    expect(literal).toContain(`${VAULT_SECRET_TOKEN_INSTANCE}/gitverse-pat`);
    // Короткая форма читается тем же разбором.
    const short = `⟦SYNTH_SECRET:gitverse-pat⟧`;
    expect(parseVaultSecretToken(short)).toEqual({ projectId: null, name: 'gitverse-pat', key: null });
  });

  it('сборка невалидного адреса — ошибка программиста, а не молчаливый мусор', () => {
    expect(() => formatVaultSecretToken({ name: '' })).toThrow();
    expect(() => formatVaultSecretToken({ name: 'имя-по-русски' })).toThrow();
    expect(() => formatVaultSecretToken({ name: 'a/b' })).toThrow();
    expect(() => formatVaultSecretToken({ name: 'ok', key: '1BAD' })).toThrow();
    expect(() => formatVaultSecretToken({ projectId: 'проект', name: 'ok' })).toThrow();
  });
});

describe('parseVaultSecretToken: невалидные адреса', () => {
  const invalid = [
    '⟦SYNTH_SECRET:⟧', // пустое имя
    '⟦SYNTH_SECRET:instance/⟧', // скоуп без имени
    '⟦SYNTH_SECRET::KEY⟧', // `:` без имени
    '⟦SYNTH_SECRET:a/b/c⟧', // второй `/` (в имени `/` запрещён)
    '⟦SYNTH_SECRET:имя⟧', // кириллица
    '⟦SYNTH_SECRET:instance/имя⟧', // кириллица после скоупа
    '⟦SYNTH_SECRET:-dash-first⟧', // имя не может начинаться с `-`
    '⟦SYNTH_SECRET:instance/kv:1KEY⟧', // ключ не может начинаться с цифры
    '⟦SYNTH_SECRET:instance/kv:KEY-1⟧', // `-` в ключе недопустим
    '⟦SYNTH_SECRET:шорт/name⟧', // проект — не id
    '⟦SYNTH_SECRET_1⟧', // legacy-номерной вид: не v2
    '⟦SYNTH_SECRET:name', // нет закрывающей скобки
    'SYNTH_SECRET:name⟧', // нет открывающей скобки
    '', // пустая строка
  ];

  it('каждый невалидный литерал даёт null', () => {
    for (const literal of invalid) {
      expect(parseVaultSecretToken(literal), literal).toBeNull();
    }
  });

  it('слишком длинное имя (> 128) отвергается', () => {
    const longName = 'a'.repeat(VAULT_SECRET_NAME_MAX + 1);
    expect(parseVaultSecretToken(`⟦SYNTH_SECRET:${longName}⟧`)).toBeNull();
    expect(parseVaultSecretToken(`⟦SYNTH_SECRET:${'a'.repeat(VAULT_SECRET_NAME_MAX)}⟧`)).not.toBeNull();
  });

  it('не-строка — null, без исключения', () => {
    expect(parseVaultSecretToken(undefined as unknown as string)).toBeNull();
    expect(parseVaultSecretToken(42 as unknown as string)).toBeNull();
  });
});

describe('parseVaultSecretTarget: адрес без обёртки', () => {
  it('разбирает те же формы, что и полный токен', () => {
    expect(parseVaultSecretTarget('gitverse-pat')).toEqual({
      projectId: null,
      name: 'gitverse-pat',
      key: null,
    });
    expect(parseVaultSecretTarget(`${PROJECT_ID}/corp-env:API_URL`)).toEqual({
      projectId: PROJECT_ID,
      name: 'corp-env',
      key: 'API_URL',
    });
  });

  it('мусор — null', () => {
    expect(parseVaultSecretTarget('')).toBeNull();
    expect(parseVaultSecretTarget('/name')).toBeNull();
    expect(parseVaultSecretTarget('proj/')).toBeNull();
  });
});

describe('isVaultSecretToken', () => {
  it('true — только валидный v2-токен', () => {
    expect(isVaultSecretToken(token({ name: 'gitverse-pat' }))).toBe(true);
    expect(isVaultSecretToken(token({ projectId: PROJECT_ID, name: 'env', key: 'A' }))).toBe(true);
    expect(isVaultSecretToken('⟦SYNTH_SECRET_1⟧')).toBe(false);
    expect(isVaultSecretToken('обычный текст')).toBe(false);
    expect(isVaultSecretToken(null)).toBe(false);
  });
});

describe('findVaultSecretTokens: поиск в тексте', () => {
  it('несколько токенов в порядке появления, с разобранным адресом', () => {
    const first = token({ name: 'gitverse-pat' });
    const second = token({ projectId: PROJECT_ID, name: 'corp-env', key: 'API_URL' });
    const text = `сначала ${first}, потом ${second} и снова ${first}`;

    const found = findVaultSecretTokens(text);

    expect(found.map((match) => match.token)).toEqual([first, second, first]);
    expect(found[0]).toMatchObject({ projectId: null, name: 'gitverse-pat', key: null });
    expect(found[1]).toMatchObject({ projectId: PROJECT_ID, name: 'corp-env', key: 'API_URL' });
  });

  it('legacy-номерной вид не захватывается', () => {
    const legacy = '⟦SYNTH_SECRET_1⟧';
    const v2 = token({ name: 'gitverse-pat' });

    expect(findVaultSecretTokens(`A ${legacy} B ${v2}`).map((m) => m.token)).toEqual([v2]);
    expect(findVaultSecretTokens(legacy)).toEqual([]);
  });

  it('пустой/нестроковый вход — пустой список', () => {
    expect(findVaultSecretTokens('')).toEqual([]);
    expect(findVaultSecretTokens(undefined as unknown as string)).toEqual([]);
  });

  it('невалидный адрес в тексте пропускается', () => {
    expect(findVaultSecretTokens('⟦SYNTH_SECRET:имя⟧')).toEqual([]);
  });
});

describe('VAULT_SECRET_TOKEN_REGEX: глобальный шаблон', () => {
  it('ловит v2-токены и не ловит legacy', () => {
    const literal = token({ name: 'gitverse-pat' });
    const re = new RegExp(VAULT_SECRET_TOKEN_REGEX.source, 'g');

    expect([...`x ${literal} y`.matchAll(re)].map((m) => m[0])).toEqual([literal]);
    expect('⟦SYNTH_SECRET_1⟧'.match(new RegExp(VAULT_SECRET_TOKEN_REGEX.source))).toBeNull();
  });
});

describe('VAULT_SECRET_NAME_PATTERN: имя записи', () => {
  it('прод-имена валидны (миграция не нужна)', () => {
    for (const name of ['gitverse-pat', 'ssh-deploy', 'auto-1a2b3c4d', 'gitverse-pat_2']) {
      expect(isVaultSecretName(name), name).toBe(true);
    }
  });

  it('разделители адреса и юникод недопустимы', () => {
    for (const name of ['', ' ', 'a/b', 'a:b', 'имя', '-lead', '.dot']) {
      expect(isVaultSecretName(name), name).toBe(false);
    }
    expect(isVaultSecretName(undefined)).toBe(false);
  });

  it('длина ограничена VAULT_SECRET_NAME_MAX', () => {
    expect(isVaultSecretName('a'.repeat(VAULT_SECRET_NAME_MAX))).toBe(true);
    expect(isVaultSecretName('a'.repeat(VAULT_SECRET_NAME_MAX + 1))).toBe(false);
  });
});
