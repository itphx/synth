/**
 * ADR-036 / PROP-145: DTO карты обфускации сессии для `GET /api/v2/sessions/:id/secrets`.
 *
 * Раньше ответ был «плоским»: `{ sessionId, secrets: Record<плейсхолдер, ЗНАЧЕНИЕ> }`,
 * то есть любой запрос этого маршрута возвращал реальные значения. Правило одно
 * для core (standalone/гибрид) и backend (managed), поэтому сборка ответа живёт
 * здесь, а не в двух обработчиках (иначе формы разъедутся).
 *
 * Новая форма разделяет **адрес** и **значение**:
 *
 * - `placeholders[]` — что вообще есть в сессии: плейсхолдер и его источник
 *   (`vault` — ссылка на запись единого слоя секретов, PROP-145 шаг 4a;
 *   `legacy` — значение в `obfuscationMap` сессии);
 * - `secrets` — значения **только по явному запросу** (`?with_secrets=1`).
 *   По умолчанию это маски (`'•••'`) для legacy-записей и пусто для
 *   vault-ссылок: ссылка значения не содержит, а маршрут его не читает —
 *   значение раскрывается в разделе «Секреты» под своим правом.
 *
 * Право на сам маршрут не меняется: его решает guard раскрытия
 * (`resolveCanRevealSecrets` в core, `ADMIN`/`AUDITOR` в backend) — маски лишь
 * убирают значения из «обычного» ответа.
 */

import type { Session, VaultSecretScope } from '@itphx/synth-shared';

import { isObfuscationSecretRef } from '../security/vault-refs.js';

/** Маска значения в ответе без явного раскрытия. */
export const SESSION_SECRET_MASK = '•••';

/** Источник значения плейсхолдера. */
export type SessionSecretSource = 'vault' | 'legacy';

/** Один плейсхолдер сессии: адрес, но не значение. */
export interface SessionSecretPlaceholder {
  /** Плейсхолдер в тексте (`⟦SYNTH_SECRET_N⟧`). */
  placeholder: string;
  /** `vault` — ссылка на запись секретов; `legacy` — значение в карте сессии. */
  source: SessionSecretSource;
  /** id записи vault (только для `source: 'vault'`). */
  secretId?: string;
  /** Скоуп записи vault (только для `source: 'vault'`). */
  scope?: VaultSecretScope;
  /** Проект записи vault (только для `source: 'vault'`, `scope: 'project'`). */
  projectId?: string | null;
}

/** Ответ `GET /api/v2/sessions/:id/secrets`. */
export interface SessionSecretsPayload {
  sessionId: string;
  placeholders: SessionSecretPlaceholder[];
  /**
   * Плейсхолдер → значение. Без `with_secrets` — маски для legacy и ничего для
   * vault-ссылок; с `with_secrets` — прежнее поведение (значения legacy-карты).
   */
  secrets: Record<string, string>;
}

export interface BuildSessionSecretsPayloadOptions {
  /** Явное раскрытие (`?with_secrets=1`): отдать значения legacy-карты. */
  withSecrets?: boolean;
}

/** Минимум сведений о сессии (карта значений + ссылки на vault). */
export type SessionSecretsSource = Pick<Session, 'id'> & {
  obfuscationMap?: Record<string, string> | undefined;
  obfuscationRefs?: Session['obfuscationRefs'];
};

/**
 * Собирает ответ маршрута: список плейсхолдеров с источником + значения по
 * запросу. Ключи отсортированы (`⟦SYNTH_SECRET_2⟧` раньше `⟦SYNTH_SECRET_10⟧`),
 * чтобы порядок в UI был стабильным и не зависел от порядка вставки в документ.
 */
export function buildSessionSecretsPayload(
  session: SessionSecretsSource,
  opts: BuildSessionSecretsPayloadOptions = {},
): SessionSecretsPayload {
  const map = session.obfuscationMap ?? {};
  const refs = session.obfuscationRefs ?? {};
  const placeholders: SessionSecretPlaceholder[] = [];
  const secrets: Record<string, string> = {};

  for (const placeholder of _sortedPlaceholders([...Object.keys(map), ...Object.keys(refs)])) {
    const ref = refs[placeholder];
    if (isObfuscationSecretRef(ref)) {
      // Ссылка на vault: значения в сессии нет — маршрут его и не читает.
      placeholders.push({
        placeholder,
        source: 'vault',
        secretId: ref.secretId,
        scope: ref.scope,
        projectId: ref.projectId ?? null,
      });
      continue;
    }
    if (!(placeholder in map)) continue;
    placeholders.push({ placeholder, source: 'legacy' });
    const value = map[placeholder];
    // Пустое значение — не значение: маску не рисуем, ключа в `secrets` нет.
    if (typeof value !== 'string' || value === '') continue;
    secrets[placeholder] = opts.withSecrets === true ? value : SESSION_SECRET_MASK;
  }

  return { sessionId: session.id, placeholders, secrets };
}

/**
 * Признак «клиент просит значения»: `with_secrets=1` (как в спецификации) либо
 * `with_secrets=true` — оба варианта читаются одинаково, остальное — маски.
 */
export function wantsSessionSecretValues(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

/** Сортировка плейсхолдеров: числовой хвост важнее лексикографики. */
function _sortedPlaceholders(names: readonly string[]): string[] {
  const unique = [...new Set(names)];
  return unique.sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
}
