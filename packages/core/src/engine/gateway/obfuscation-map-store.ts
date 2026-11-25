/**
 * ObfuscationMapStore (ADR-036) — доступ к карте обфускации сессии через
 * SessionManager. Карта живёт в `Session.obfuscationMap`, ссылки — в
 * `Session.obfuscationRefs` (PROP-145 шаг 4a); запись — точечная мутация
 * метаданных (`mutateMeta`, только строка сессии, без истории).
 *
 * Два носителя:
 * - `obfuscationMap` — **legacy**: плейсхолдер → реальное значение (только
 *   паттерн-детекты, которых нет в vault);
 * - `obfuscationRefs` — плейсхолдер → ссылка на запись vault: значения в
 *   документе сессии нет, оно подставляется на границе (`secrets.reveal` через
 *   `SecretValuesCache`).
 */

import type { ObfuscationSecretRef } from '@itphx/synth-shared';

import type { SessionManager } from '../../sessions/manager.js';
import { deobfuscateSecrets, restoreSecrets } from './obfuscator.js';
import type { SecretValueResolver } from './secret-values-cache.js';

export class ObfuscationMapStore {
  constructor(
    private _sessionManager: SessionManager,
    /**
     * Резолвер значений по ссылкам vault (PROP-145 шаг 4a). Не задан —
     * деобфусцируются только legacy-значения карты: плейсхолдер ссылки
     * остаётся как есть (fail-safe, без падения).
     */
    private _secretValues?: SecretValueResolver | null,
  ) {}

  async get(sessionId: string): Promise<Record<string, string>> {
    // ADR-148: нужна только карта (top-level `obfuscationMap`), история — нет.
    // `get` вызывается на каждый tool-result с обфускацией, поэтому полный
    // документ здесь — лишние O(длины истории).
    const session = await this._sessionManager.getSessionMeta(sessionId);
    return session?.obfuscationMap ?? {};
  }

  /** PROP-145 шаг 4a: ссылки сессии (плейсхолдер → запись vault). */
  async getRefs(sessionId: string): Promise<Record<string, ObfuscationSecretRef>> {
    const session = await this._sessionManager.getSessionMeta(sessionId);
    return session?.obfuscationRefs ?? {};
  }

  async set(sessionId: string, map: Record<string, string>): Promise<void> {
    // Этап 2b-1: пишутся только метаданные — история не читается и не
    // перезаписывается (карта сохраняется на **каждый** LLM-вызов).
    // Паритет: старый код `updatedAt` не менял → `touchUpdatedAt:false`;
    // писал всегда (ранних return нет). Отсутствие сессии — ошибка, как и
    // прежде (`withLock` бросал): путь сохранения карты не должен молча терять
    // секреты.
    const result = await this._sessionManager.mutateMeta(sessionId, (meta) => {
      meta.obfuscationMap = map;
    }, { touchUpdatedAt: false });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
  }

  /** PROP-145 шаг 4a: запись ссылок (точечная мутация метаданных). */
  async setRefs(sessionId: string, refs: Record<string, ObfuscationSecretRef>): Promise<void> {
    const result = await this._sessionManager.mutateMeta(sessionId, (meta) => {
      meta.obfuscationRefs = refs;
    }, { touchUpdatedAt: false });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
  }

  /**
   * Запись **обоих** носителей одной мутацией (карта + ссылки): ход не должен
   * платить двумя записями документа сессии.
   */
  async setWithRefs(
    sessionId: string,
    map: Record<string, string>,
    refs: Record<string, ObfuscationSecretRef>,
  ): Promise<void> {
    const result = await this._sessionManager.mutateMeta(sessionId, (meta) => {
      meta.obfuscationMap = map;
      meta.obfuscationRefs = refs;
    }, { touchUpdatedAt: false });
    if (!result.found) throw new Error(`Session ${sessionId} not found`);
  }

  async restoreForText(sessionId: string, text: string): Promise<string> {
    const { map, refValues } = await this._resolve(sessionId);
    return deobfuscateSecrets(text, map, refValues);
  }

  async restoreForArgs(sessionId: string, args: unknown): Promise<unknown> {
    const { map, refValues } = await this._resolve(sessionId);
    return restoreSecrets(args, map, refValues);
  }

  /**
   * Значения по ссылкам сессии: `плейсхолдер → значение`.
   *
   * Удалённый/недоступный секрет **не** попадает в результат — плейсхолдер
   * остаётся как есть (без падения деобфускации). Значение в предупреждение не
   * пишется: только id записи.
   */
  private async _resolve(
    sessionId: string,
  ): Promise<{ map: Record<string, string>; refValues: Map<string, string> }> {
    const meta = await this._sessionManager.getSessionMeta(sessionId);
    const map = meta?.obfuscationMap ?? {};
    const refs = meta?.obfuscationRefs ?? {};
    const refValues = new Map<string, string>();
    if (!this._secretValues || Object.keys(refs).length === 0) return { map, refValues };

    for (const [placeholder, ref] of Object.entries(refs)) {
      const value = await this._secretValues.reveal(ref);
      if (value !== null) refValues.set(placeholder, value);
    }
    return { map, refValues };
  }
}

/**
 * security-фикс 0.11.3: копия сессии/переносимого payload **без секретов**.
 *
 * Убираются носители:
 * - `obfuscationMap` — карта обфускации LLM Gateway (плейсхолдер → РЕАЛЬНЫЙ
 *   секрет), ADR-036;
 * - `obfuscationRefs` — ссылки на записи vault (PROP-145 шаг 4a): сами по себе
 *   значения не несут, но адресуют секреты **исходного** инстанса, поэтому в
 *   переносимый payload не идут (без `--with-secrets` ссылок нет);
 * - `metadata.secrets` — реальные значения плейсхолдеров, которые оркестратор
 *   кладёт в metadata сообщения (ADR-036, «раскрытие секретов в UI»).
 *
 * `metadata.secrets` вырезается из **всех** коллекций сообщений сессии, а не
 * только из `messages[]`. Аудит типа `Session`
 * (`packages/shared/src/types/session.ts`) — носители сообщений:
 * - `messages[]` — история диалога;
 * - `pendingMessages[]` — runtime-очередь (те же `Message`);
 * - `checkpoints[].messages[]` — снимки истории (`Checkpoint.messages`).
 *
 * Проход РЕКУРСИВНЫЙ и не привязан к именам полей: `metadata.secrets` не
 * остаётся нигде в payload'е — так закрываются и будущие поля с сообщениями
 * (например, `Branch.messages` из shared-типов), и вложенные узлы сообщения
 * (`parts[].data`).
 *
 * Исходный объект НЕ мутируется: копируются только узлы, в которых что-то
 * изменилось (copy-on-write); неизменённые поддеревья остаются теми же
 * объектами. Форма payload'а не меняется — результат остаётся валидным
 * переносимым payload'ом (publish/fork).
 */

/** Предельная глубина обхода payload'а (страховка от циклических структур). */
const STRIP_MAX_DEPTH = 64;

/** `metadata` — обычный объект, у которого есть ключ `secrets`. */
function _hasSecrets(metadata: unknown): boolean {
  return !!metadata
    && typeof metadata === 'object'
    && !Array.isArray(metadata)
    && Object.hasOwn(metadata, 'secrets');
}

/**
 * Убирает `metadata.secrets` из узла и всех вложенных узлов (copy-on-write).
 * Возвращает исходный узел, если ничего не изменилось.
 */
function _stripSecretsDeep(value: unknown, depth: number): unknown {
  if (depth > STRIP_MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = _stripSecretsDeep(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (!value || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const current = obj[key];
    if (key === 'metadata' && _hasSecrets(current)) {
      const rest: Record<string, unknown> = { ...(current as Record<string, unknown>) };
      delete rest.secrets;
      out[key] = rest;
      changed = true;
      continue;
    }
    const next = _stripSecretsDeep(current, depth + 1);
    if (next !== current) changed = true;
    out[key] = next;
  }
  return changed ? out : value;
}

export function stripSessionSecrets<T>(session: T): T {
  const out = { ...(session as object) } as Record<string, unknown>;
  delete out.obfuscationMap;
  delete out.obfuscationRefs;
  return _stripSecretsDeep(out, 0) as T;
}
