/**
 * PROP-145 (шаг 4a): обфускация «значение → ссылка на запись vault».
 *
 * Проверяется разделение двух носителей:
 * - `obfuscationRefs` — `плейсхолдер → { scope, projectId, secretId }`: так
 *   маскируется **значение из vault** (оно маскируется даже без совпадения
 *   паттерна — `knownSecrets`), значения в документе сессии нет;
 * - `obfuscationMap` — **legacy**: `плейсхолдер → значение` для паттерн-детектов,
 *   которых в vault нет (другой записи для них не существует).
 *
 * Деобфускация ссылок идёт через резолвер (`SecretValueResolver`): удалённый или
 * недоступный секрет не ломает восстановление — плейсхолдер остаётся как есть,
 * а в предупреждение попадает только id записи (инвариант ADR-036: значения не
 * логируются и наружу не отдаются).
 */

import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ObfuscationSecretRef, Session } from '@itphx/synth-shared';

import { deobfuscateSecrets, obfuscateSecrets, restoreSecrets } from './obfuscator.js';
import { ObfuscationMapStore, stripSessionSecrets } from './obfuscation-map-store.js';
import {
  createVaultSecretValueResolver,
  type SecretValueResolver,
} from './secret-values-cache.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { FileStore } from '../../storage/file-store.js';
import { SessionManager } from '../../sessions/manager.js';

/**
 * Значение из vault **без узнаваемого префикса**: встроенные паттерны детектора
 * (`secret-detector`) его не находят — маскируется исключительно как
 * `knownSecrets`. Проверка «маскируется без паттерна» опирается на это.
 */
const VAULT_VALUE = 'CorrectHorseBatteryStaple';
/** Второе значение vault — для проверки нумерации и «чужого» секрета. */
const OTHER_VAULT_VALUE = 'PurpleMonkeyDishwasher42';
/** Паттерн-детект (openai): в vault его нет — остаётся legacy-значением карты. */
const PATTERN_VALUE = 'sk-abcdefghijklmnopqrst';

/** Ссылка на instance-запись vault. */
const REF: ObfuscationSecretRef = { scope: 'instance', projectId: null, secretId: 'sec_inst_1' };
/** Ссылка на проектную запись vault. */
const PROJECT_REF: ObfuscationSecretRef = {
  scope: 'project',
  projectId: 'proj-1',
  secretId: 'sec_proj_1',
};

/** Резолвер по карте «secretId → значение»: `null` = секрет недоступен. */
class FakeSecretResolver implements SecretValueResolver {
  readonly asked: ObfuscationSecretRef[] = [];

  constructor(private readonly _values: ReadonlyMap<string, string>) {}

  async reveal(ref: ObfuscationSecretRef): Promise<string | null> {
    this.asked.push(ref);
    return this._values.get(ref.secretId) ?? null;
  }
}

describe('obfuscateSecrets: значение из vault → ссылка (PROP-145 шаг 4a)', () => {
  it('значение маскируется без паттерна; в refs — ссылка, значения в map нет', () => {
    const result = obfuscateSecrets(`пароль от базы: ${VAULT_VALUE}`, {}, {
      knownSecrets: [VAULT_VALUE],
      refsByValue: new Map([[VAULT_VALUE, REF]]),
    });

    expect(result.text).toBe('пароль от базы: ⟦SYNTH_SECRET_1⟧');
    expect(result.text).not.toContain(VAULT_VALUE);
    // Ссылка записана целиком: скоуп, проект и id записи.
    expect(result.refs).toEqual({ '⟦SYNTH_SECRET_1⟧': REF });
    // Legacy-карта пуста: значение в документ сессии не попадает вовсе.
    expect(result.map).toEqual({});
    expect(JSON.stringify(result.refs)).not.toContain(VAULT_VALUE);
    expect(result.found).toEqual([VAULT_VALUE]);
  });

  it('повторное значение переиспользует плейсхолдер — ссылка не дублируется', () => {
    const options = {
      knownSecrets: [VAULT_VALUE, OTHER_VAULT_VALUE],
      refsByValue: new Map<string, ObfuscationSecretRef>([
        [VAULT_VALUE, REF],
        [OTHER_VAULT_VALUE, PROJECT_REF],
      ]),
    };

    const first = obfuscateSecrets(`первый ход: ${VAULT_VALUE}`, {}, options);
    expect(Object.keys(first.refs)).toEqual(['⟦SYNTH_SECRET_1⟧']);

    // Тот же секрет во втором фрагменте — тот же плейсхолдер; новый получает следующий номер.
    const second = obfuscateSecrets(
      `снова ${VAULT_VALUE}, плюс ${OTHER_VAULT_VALUE}`,
      first.map,
      { ...options, refs: first.refs },
    );

    expect(second.text).toBe('снова ⟦SYNTH_SECRET_1⟧, плюс ⟦SYNTH_SECRET_2⟧');
    expect(Object.keys(second.refs)).toEqual(['⟦SYNTH_SECRET_1⟧', '⟦SYNTH_SECRET_2⟧']);
    expect(second.refs['⟦SYNTH_SECRET_1⟧']).toEqual(REF);
    expect(second.refs['⟦SYNTH_SECRET_2⟧']).toEqual(PROJECT_REF);
    // Значение не попало в карту и на втором проходе.
    expect(second.map).toEqual({});
  });

  it('vault-значение и паттерн-детект в одном тексте: ссылка + legacy-карта, номера не сталкиваются', () => {
    const result = obfuscateSecrets(`${VAULT_VALUE} и ключ ${PATTERN_VALUE}`, {}, {
      knownSecrets: [VAULT_VALUE],
      refsByValue: new Map([[VAULT_VALUE, REF]]),
    });

    // Порядок замены — по убыванию длины, поэтому vault-значение (20 симв.) первое.
    expect(result.refs['⟦SYNTH_SECRET_1⟧']).toEqual(REF);
    expect(result.map['⟦SYNTH_SECRET_2⟧']).toBe(PATTERN_VALUE);
    expect(result.text).toBe('⟦SYNTH_SECRET_1⟧ и ключ ⟦SYNTH_SECRET_2⟧');
  });
});

describe('obfuscateSecrets: legacy-детект без vault (прежнее поведение)', () => {
  it('значение по паттерну пишется в map, ссылок не создаёт', () => {
    const result = obfuscateSecrets(`мой ключ ${PATTERN_VALUE}`, {});

    expect(result.text).toBe('мой ключ ⟦SYNTH_SECRET_1⟧');
    expect(result.map).toEqual({ '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE });
    expect(result.refs).toEqual({});
  });

  it('значение, найденное паттерном, но отсутствующее в vault, остаётся legacy', () => {
    // `knownSecrets` содержит **другое** значение: паттерн-детект не получает ссылки.
    const result = obfuscateSecrets(`ключ ${PATTERN_VALUE}`, {}, {
      knownSecrets: [VAULT_VALUE],
      refsByValue: new Map([[VAULT_VALUE, REF]]),
    });

    expect(result.map).toEqual({ '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE });
    expect(result.refs).toEqual({});
  });
});

describe('деобфускация по ссылке vault', () => {
  it('deobfuscateSecrets/restoreSecrets восстанавливают значение из refValues', () => {
    const refValues = new Map([['⟦SYNTH_SECRET_1⟧', VAULT_VALUE]]);

    expect(deobfuscateSecrets('токен: ⟦SYNTH_SECRET_1⟧', {}, refValues)).toBe(
      `токен: ${VAULT_VALUE}`,
    );
    expect(restoreSecrets({ a: ['x ⟦SYNTH_SECRET_1⟧'], n: 1 }, {}, refValues)).toEqual({
      a: [`x ${VAULT_VALUE}`],
      n: 1,
    });
  });

  it('неизвестная ссылка остаётся плейсхолдером (значения нет — подставлять нечего)', () => {
    expect(deobfuscateSecrets('⟦SYNTH_SECRET_1⟧', {}, new Map())).toBe('⟦SYNTH_SECRET_1⟧');
  });

  it('legacy-карта и ссылки работают вместе: значение карты приоритетнее', () => {
    const map = { '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE };
    const refValues = new Map([['⟦SYNTH_SECRET_1⟧', VAULT_VALUE], ['⟦SYNTH_SECRET_2⟧', OTHER_VAULT_VALUE]]);

    expect(deobfuscateSecrets('⟦SYNTH_SECRET_1⟧/⟦SYNTH_SECRET_2⟧', map, refValues)).toBe(
      `${PATTERN_VALUE}/${OTHER_VAULT_VALUE}`,
    );
  });
});

describe('ObfuscationMapStore: восстановление ссылок через резолвер', () => {
  /** Сессия в файловом хранилище + store поверх неё. */
  async function withStore(
    run: (ctx: { sessions: SessionManager; sessionId: string }) => Promise<void>,
  ): Promise<void> {
    const dataDir = await mkdtemp(join(tmpdir(), 'synth-obf-refs-'));
    try {
      const sessions = new SessionManager(new FileStore({ dataDir }));
      const session = await sessions.createSession({ title: 'PROP-145 refs' });
      await run({ sessions, sessionId: session.id });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }

  it('restoreForText/restoreForArgs подставляют значение по ссылке; ссылки читаются из сессии', async () => {
    await withStore(async ({ sessions, sessionId }) => {
      const resolver = new FakeSecretResolver(new Map([['sec_inst_1', VAULT_VALUE]]));
      const store = new ObfuscationMapStore(sessions, resolver);

      await store.setWithRefs(sessionId, {}, { '⟦SYNTH_SECRET_1⟧': REF });
      expect(await store.getRefs(sessionId)).toEqual({ '⟦SYNTH_SECRET_1⟧': REF });

      expect(await store.restoreForText(sessionId, 'curl -H "X-Token: ⟦SYNTH_SECRET_1⟧"')).toBe(
        `curl -H "X-Token: ${VAULT_VALUE}"`,
      );
      expect(await store.restoreForArgs(sessionId, { token: '⟦SYNTH_SECRET_1⟧', n: 1 })).toEqual({
        token: VAULT_VALUE,
        n: 1,
      });
      expect(resolver.asked).toEqual([REF, REF]);
    });
  });

  it('удалённый секрет (резолвер вернул null): плейсхолдер остаётся, падения нет', async () => {
    await withStore(async ({ sessions, sessionId }) => {
      const store = new ObfuscationMapStore(sessions, new FakeSecretResolver(new Map()));
      await store.setWithRefs(sessionId, {}, { '⟦SYNTH_SECRET_1⟧': REF });

      expect(await store.restoreForText(sessionId, 'токен ⟦SYNTH_SECRET_1⟧')).toBe(
        'токен ⟦SYNTH_SECRET_1⟧',
      );
      expect(await store.restoreForArgs(sessionId, { token: '⟦SYNTH_SECRET_1⟧' })).toEqual({
        token: '⟦SYNTH_SECRET_1⟧',
      });
    });
  });

  it('резолвера нет (порт не подключён): ссылка не расшифровывается, legacy-карта работает', async () => {
    await withStore(async ({ sessions, sessionId }) => {
      const store = new ObfuscationMapStore(sessions);
      await store.setWithRefs(
        sessionId,
        { '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE },
        { '⟦SYNTH_SECRET_2⟧': REF },
      );

      expect(await store.restoreForText(sessionId, '⟦SYNTH_SECRET_1⟧|⟦SYNTH_SECRET_2⟧')).toBe(
        `${PATTERN_VALUE}|⟦SYNTH_SECRET_2⟧`,
      );
    });
  });

  it('сбой порта: warn с id записи, значение в предупреждение не попадает', async () => {
    await withStore(async ({ sessions, sessionId }) => {
      const warns: string[] = [];
      const broken: VaultSecretRepository = {
        reveal: async () => {
          throw new Error('not_found');
        },
      } as unknown as VaultSecretRepository;
      const store = new ObfuscationMapStore(
        sessions,
        createVaultSecretValueResolver(broken, (message) => warns.push(message)),
      );
      await store.setWithRefs(sessionId, {}, { '⟦SYNTH_SECRET_1⟧': REF });

      expect(await store.restoreForText(sessionId, 'токен ⟦SYNTH_SECRET_1⟧')).toBe(
        'токен ⟦SYNTH_SECRET_1⟧',
      );
      expect(warns).toHaveLength(1);
      // В журнал — id записи и код ошибки порта, но не значение.
      expect(warns[0]).toContain('sec_inst_1');
      expect(warns[0]).toContain('not_found');
      expect(warns[0]).not.toContain(VAULT_VALUE);
    });
  });
});

describe('stripSessionSecrets: оба носителя вырезаются (экспорт без секретов)', () => {
  const dirty = (): Session => ({
    id: 'sess-export',
    sessionOrigin: 'user',
    obfuscationMap: { '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE },
    obfuscationRefs: { '⟦SYNTH_SECRET_2⟧': REF, '⟦SYNTH_SECRET_3⟧': PROJECT_REF },
    messages: [],
    pendingMessages: [],
    checkpoints: [],
    stickyNotes: [],
    references: [],
    todos: [],
    status: {},
    settings: {},
    summarizationPending: false,
    canSummarize: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    inputCost: 0,
    outputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
  } as unknown as Session);

  it('в экспортируемом payload нет ни карты, ни ссылок', () => {
    const stripped = stripSessionSecrets(dirty());

    expect('obfuscationMap' in stripped).toBe(false);
    expect('obfuscationRefs' in stripped).toBe(false);
    expect(JSON.stringify(stripped)).not.toContain(PATTERN_VALUE);
    expect(JSON.stringify(stripped)).not.toContain('sec_proj_1');
  });

  it('исходная сессия не мутируется (copy-on-write)', () => {
    const session = dirty();
    stripSessionSecrets(session);

    expect(session.obfuscationMap).toEqual({ '⟦SYNTH_SECRET_1⟧': PATTERN_VALUE });
    expect(session.obfuscationRefs).toEqual({
      '⟦SYNTH_SECRET_2⟧': REF,
      '⟦SYNTH_SECRET_3⟧': PROJECT_REF,
    });
  });
});
