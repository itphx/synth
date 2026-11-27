/**
 * ObfuscationMapStore (ADR-036, ADR-153) — доступ к карте обфускации сессии
 * через SessionManager. Карта живёт в `Session.obfuscationMap`, ссылки — в
 * `Session.obfuscationRefs` (PROP-145 шаг 4a); запись — точечная мутация
 * метаданных (`mutateMeta`, только строка сессии, без истории).
 *
 * Три носителя (по возрастанию «самодостаточности»):
 * - `obfuscationMap` — **legacy**: плейсхолдер `⟦SYNTH_SECRET_N⟧` → реальное
 *   значение (только паттерн-детекты, которых нет в vault);
 * - `obfuscationRefs` — плейсхолдер (**номер либо v2-токен**) → ссылка на запись
 *   vault: значения в документе сессии нет, оно подставляется на границе
 *   (`secrets.reveal` через `SecretValuesCache`);
 * - **v2-токен в тексте** (ADR-153 §1) — самодостаточный адрес: разрешается, даже
 *   если сессия про него ничего не знает (текст перенесли из другой сессии).
 *
 * Деобфускация (ADR-153 §3–4):
 * 1. значения по ссылкам сессии (`obfuscationRefs[key].secretId`) — авторитетно;
 * 2. v2-токены, которых в ссылках нет: разбор адреса → `findByName` →
 *    `canUseSecret` → `reveal` (резолвер);
 * 3. если v2-токен так и не разрешился — **fail-closed**: инструмент не
 *    исполняется, вызывающий получает `SecretUnresolvedError` (`SECRET_UNRESOLVED`).
 *    Legacy-номера без значения остаются в тексте как прежде: у них значение
 *    есть всегда.
 */

import type { ObfuscationSecretRef } from '@itphx/synth-shared';
import { parseVaultSecretToken } from '@itphx/synth-shared';

import type { SessionManager } from '../../sessions/manager.js';
import { collectSecretTokens, deobfuscateSecretTokens, restoreSecretTokens } from './obfuscator.js';
import { SecretUnresolvedError } from './secret-unresolved.js';
import type { SecretValueResolver } from './secret-values-cache.js';

export type { ObfuscationValueRef } from './obfuscator.js';

export class ObfuscationMapStore {
  constructor(
    private _sessionManager: SessionManager,
    /**
     * Резолвер значений по ссылкам vault (PROP-145 шаг 4a). Не задан —
     * деобфусцируются только legacy-значения карты: плейсхолдер ссылки
     * остаётся как есть, а v2-токен даёт fail-closed (`SECRET_UNRESOLVED`).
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

  /** PROP-145 шаг 4a: ссылки сессии (плейсхолдер/токен → запись vault). */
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

  /**
   * Деобфускация строки перед внешним I/O (shell, файл, веб, git, grep, MCP).
   *
   * Бросает `SecretUnresolvedError` (`SECRET_UNRESOLVED`), если в тексте остался
   * неразрешённый **v2-токен**: подставлять нечего, а исполнять команду с
   * литералом ссылки нельзя (ADR-153 §4).
   */
  async restoreForText(sessionId: string, text: string): Promise<string> {
    const { map, refValues, reasons } = await this._resolve(sessionId, collectSecretTokens(text));
    const restored = deobfuscateSecretTokens(text, map, refValues);
    this._assertResolved(restored.unresolvedTokens, reasons);
    return restored.text;
  }

  /** То же для аргументов инструмента (рекурсивно по строкам). */
  async restoreForArgs(sessionId: string, args: unknown): Promise<unknown> {
    const { map, refValues, reasons } = await this._resolve(sessionId, collectSecretTokens(args));
    const restored = restoreSecretTokens(args, map, refValues);
    this._assertResolved(restored.unresolvedTokens, reasons);
    return restored.value;
  }

  /**
   * Неразрешённый v2-токен → отказ. Первый по порядку появления в тексте: он и
   * попадёт в текст ошибки (модель увидит, какой ссылки не хватает).
   */
  private _assertResolved(unresolvedTokens: readonly string[], reasons: ReadonlyMap<string, string>): void {
    const token = unresolvedTokens[0];
    if (!token) return;
    // В тексте ошибки — адрес (имя/id), но никогда значение: имя берём из
    // разбора токена, а `reason` — машинный код.
    const secret = _tokenLabel(token);
    throw new SecretUnresolvedError(secret, reasons.get(token) ?? 'unresolved');
  }

  /**
   * Значения по ссылкам сессии и по v2-токенам текста: `плейсхолдер → значение`.
   *
   * Удалённый/недоступный legacy-секрет **не** попадает в результат —
   * плейсхолдер остаётся как есть (без падения деобфускации). Для v2-токена
   * причина отказа сохраняется (`reasons`) и превращается в `SECRET_UNRESOLVED`.
   * Значение в предупреждение не пишется: только id/имя записи.
   */
  private async _resolve(
    sessionId: string,
    tokens: readonly string[],
  ): Promise<{
    map: Record<string, string>;
    refValues: Map<string, string>;
    reasons: Map<string, string>;
  }> {
    const meta = await this._sessionManager.getSessionMeta(sessionId);
    const map = meta?.obfuscationMap ?? {};
    const refs = meta?.obfuscationRefs ?? {};
    const refValues = new Map<string, string>();
    const reasons = new Map<string, string>();
    if (!meta) {
      // Сессии нет — разрешать нечего: любой v2-токен fail-closed.
      for (const token of tokens) reasons.set(token, 'session_not_found');
      return { map, refValues, reasons };
    }
    if (!this._secretValues) {
      for (const token of tokens) reasons.set(token, 'resolver_unavailable');
      return { map, refValues, reasons };
    }

    // 1. Ссылки сессии — авторитетно (по `secretId`), включая legacy-номера.
    for (const [placeholder, ref] of Object.entries(refs)) {
      const value = await this._secretValues.reveal(ref);
      if (value !== null) refValues.set(placeholder, value);
    }

    // 2. v2-токены текста, которых нет среди ссылок: адрес → права → reveal.
    for (const token of tokens) {
      if (refValues.has(token) || reasons.has(token)) continue;
      const resolveToken = this._secretValues.resolveToken?.bind(this._secretValues);
      if (!resolveToken) {
        reasons.set(token, 'resolver_unavailable');
        continue;
      }
      const resolution = await resolveToken(token, meta);
      if (resolution.ok) refValues.set(token, resolution.value);
      else reasons.set(token, resolution.reason);
    }

    return { map, refValues, reasons };
  }
}

/**
 * Подпись токена для текста ошибки: имя записи (метаданные, ADR-153 §4).
 * Значения здесь нет и быть не может: разбор адреса даёт только имя/проект.
 */
function _tokenLabel(token: string): string {
  const address = parseVaultSecretToken(token);
  if (!address) return token;
  return address.projectId === null ? address.name : `${address.projectId}/${address.name}`;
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
