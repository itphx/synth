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
 *   (`vault` — ссылка на запись единого слоя секретов, PROP-145 шаг 4a, либо
 *   самодостаточный v2-токен `⟦SYNTH_SECRET:<проект>/<имя>⟧` из ADR-153 §1;
 *   `legacy` — значение в `obfuscationMap` сессии);
 * - `secrets` — значения **только по явному запросу** (`?with_secrets=1`).
 *   По умолчанию это маски (`'•••'`) для legacy-записей и пусто для
 *   vault-ссылок: ссылка значения не содержит, а маршрут его не читает —
 *   значение раскрывается в разделе «Секреты» под своим правом.
 *
 * Право на маршрут — **две отдельные привилегии** (ADR-151, аудит F-4):
 *
 * - **маски** (что вообще есть в сессии: плейсхолдеры, источник) — владелец
 *   сессии, `ADMIN`, `AUDITOR` (аудит наблюдает, что секреты есть);
 * - **значения** (`?with_secrets=1`) — владелец сессии и `ADMIN`. `AUDITOR`
 *   значения НЕ раскрывает: наблюдение за политикой ≠ доступ к материалу.
 *
 * Правило живёт здесь ровно в одном месте (`decideSessionSecretsAccess`), чтобы
 * core-фабрика и backend не разошлись (инвариант 16). `with_secrets` — это
 * намерение клиента, а не право: без права раскрытия запрос отклоняется, а не
 * «тихо» отдаёт маски.
 */

import type { Session, VaultSecretScope } from '@itphx/synth-shared';
import { parseVaultSecretToken } from '@itphx/synth-shared';

import { isObfuscationSecretRef } from '../security/vault-refs.js';

/** Маска значения в ответе без явного раскрытия. */
export const SESSION_SECRET_MASK = '•••';

/** Источник значения плейсхолдера. */
export type SessionSecretSource = 'vault' | 'legacy';

/** Один плейсхолдер сессии: адрес, но не значение. */
export interface SessionSecretPlaceholder {
  /** Токен в тексте: v2 `⟦SYNTH_SECRET:<проект>/<имя>⟧` либо legacy `⟦SYNTH_SECRET_N⟧`. */
  placeholder: string;
  /** `vault` — ссылка на запись секретов; `legacy` — значение в карте сессии. */
  source: SessionSecretSource;
  /** id записи vault (только для `source: 'vault'`, когда адрес пришёл из ссылки). */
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
    // ADR-153 §1: самодостаточный токен `⟦SYNTH_SECRET:<проект>/<имя>⟧` — это
    // тоже адрес записи, даже если ссылки в `obfuscationRefs` нет (текст
    // пришёл из другой сессии). UI рисует по нему чип; значения не отдаём.
    const address = parseVaultSecretToken(placeholder);
    if (address) {
      placeholders.push({
        placeholder,
        source: 'vault',
        // `secretId` неизвестен: адрес его не несёт (в refs его нет).
        scope: address.projectId === null ? 'instance' : 'project',
        projectId: address.projectId,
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

/** Кто запрашивает карту обфускации — признаки, из которых выводится право. */
export interface SessionSecretsPrincipal {
  /** Владелец сессии (`ownerId ?? userId` === текущий пользователь). */
  isOwner: boolean;
  /** Роль `ADMIN` инстанса. */
  isAdmin: boolean;
  /** Роль `AUDITOR` инстанса (наблюдение без раскрытия значений). */
  isAuditor: boolean;
}

/** Право на карту обфускации: отдельно «видеть состав», отдельно «видеть значения». */
export interface SessionSecretsAccess {
  /** Можно читать плейсхолдеры и маски. */
  masks: boolean;
  /** Можно раскрывать значения legacy-карты (`?with_secrets=1`). */
  reveal: boolean;
}

/**
 * ADR-151 (аудит F-4): **одно** правило «кто видит карту и кто — значения».
 *
 * - `masks`: владелец сессии, `ADMIN`, `AUDITOR` — то есть все, кому доступен
 *   сам маршрут (аудит обязан видеть, что в сессии есть секреты, не получая
 *   материал);
 * - `reveal`: владелец сессии и `ADMIN`. `AUDITOR` значений не раскрывает, а
 *   `LEAD` (сквозной обзор/право мутации чужой сессии) — тем более: право
 *   редактировать сессию не даёт права на её секреты. `LEAD` в набор не входит
 *   осознанно (решение аудита F-4, как и прежде у backend-гейта).
 *
 * Fail-closed: неизвестный принципал (все признаки `false`) не получает ничего.
 */
export function decideSessionSecretsAccess(
  principal: SessionSecretsPrincipal,
): SessionSecretsAccess {
  const masks = principal.isOwner || principal.isAdmin || principal.isAuditor;
  const reveal = principal.isOwner || principal.isAdmin;
  return { masks, reveal };
}

/** Сортировка плейсхолдеров: числовой хвост важнее лексикографики. */
function _sortedPlaceholders(names: readonly string[]): string[] {
  const unique = [...new Set(names)];
  return unique.sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
}
