/**
 * PROP-145 (закрытие долга фазы 4b): обратный индекс «сессия → ссылки на vault»
 * (`security/vault-refs.ts`).
 *
 * Индекс собирается **только из метаданных** сессий (`obfuscationRefs`) и не
 * касается истории: источник — `SessionManager.listSessions` (лёгкий список) либо
 * порт `SessionRepository.listLight`. Значения секретов в ссылке отсутствуют по
 * определению, поэтому «утечки» здесь быть не может — проверяется форма ссылок и
 * устойчивость к мусору в документе сессии.
 */

import { describe, expect, it } from 'vitest';

import type { Session } from '@itphx/synth-shared';

import {
  collectSessionSecretRefs,
  isObfuscationSecretRef,
  type SessionSecretRefSource,
} from './vault-refs.js';

const REF = { scope: 'instance', projectId: null, secretId: 'vs_1' } as const;
const PROJECT_REF = { scope: 'project', projectId: 'prj_1', secretId: 'vs_2' } as const;

/** Сессия-метаданные: индексу нужны только `obfuscationRefs` (истории нет). */
function session(id: string, refs?: Session['obfuscationRefs']): Session {
  return { id, ...(refs ? { obfuscationRefs: refs } : {}) } as unknown as Session;
}

describe('collectSessionSecretRefs (PROP-145 фаза 4b)', () => {
  it('собирает secretId из obfuscationRefs всех сессий', async () => {
    const source: SessionSecretRefSource = {
      listSessions: async () => [
        session('s1', { '⟦SYNTH_SECRET_1⟧': REF }),
        session('s2', { '⟦SYNTH_SECRET_2⟧': PROJECT_REF, '⟦SYNTH_SECRET_3⟧': REF }),
        session('s3'),
      ],
    };

    expect(await collectSessionSecretRefs(source)).toEqual(new Set(['vs_1', 'vs_2']));
  });

  it('просит архивные сессии: их ссылки тоже живые (includeArchived)', async () => {
    const calls: Array<{ includeArchived?: boolean } | undefined> = [];
    const source: SessionSecretRefSource = {
      listSessions: async (_filter, options) => {
        calls.push(options);
        return [session('archived', { '⟦SYNTH_SECRET_1⟧': REF })];
      },
    };

    const refs = await collectSessionSecretRefs(source);

    expect(calls).toEqual([{ includeArchived: true }]);
    expect(refs.has('vs_1')).toBe(true);
  });

  it('порт хранения (listLight) — второй допустимый источник', async () => {
    let called = false;
    const source: SessionSecretRefSource = {
      listLight: async () => {
        called = true;
        return [session('s1', { '⟦SYNTH_SECRET_1⟧': PROJECT_REF })];
      },
    };

    expect(await collectSessionSecretRefs(source)).toEqual(new Set(['vs_2']));
    expect(called).toBe(true);
  });

  it('битые/чужие ссылки игнорируются (документ сессии — недоверенный вход)', async () => {
    const source: SessionSecretRefSource = {
      listLight: async () =>
        [
          {
            id: 'broken',
            obfuscationRefs: {
              '⟦SYNTH_SECRET_1⟧': { scope: 'instance', projectId: null, secretId: 'vs_ok' },
              // пустой id — материал не адресуем
              '⟦SYNTH_SECRET_2⟧': { scope: 'instance', projectId: null, secretId: '  ' },
              // неизвестный скоуп
              '⟦SYNTH_SECRET_3⟧': { scope: 'tenant', projectId: null, secretId: 'vs_x' },
              // вообще не объект
              '⟦SYNTH_SECRET_4⟧': null,
            },
          },
        ] as unknown as Session[],
    };

    expect(await collectSessionSecretRefs(source)).toEqual(new Set(['vs_ok']));
  });

  it('пустой список сессий — пустой индекс (а не ошибка)', async () => {
    expect(await collectSessionSecretRefs({ listLight: async () => [] })).toEqual(new Set());
  });

  it('источник без методов — ошибка (пустой индекс разрешил бы удалять живое)', async () => {
    await expect(collectSessionSecretRefs({} as SessionSecretRefSource)).rejects.toThrow(
      'listSessions',
    );
  });

  it('isObfuscationSecretRef: валидные скоупы instance/project', () => {
    expect(isObfuscationSecretRef(REF)).toBe(true);
    expect(isObfuscationSecretRef(PROJECT_REF)).toBe(true);
    expect(isObfuscationSecretRef({ scope: 'tenant', secretId: 'x' })).toBe(false);
    expect(isObfuscationSecretRef({ scope: 'instance', secretId: '' })).toBe(false);
    expect(isObfuscationSecretRef('vs_1')).toBe(false);
    expect(isObfuscationSecretRef(null)).toBe(false);
  });
});
