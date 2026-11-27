/**
 * ADR-153 §2 / ADR-126 §6: резолвер **ссылок на секреты** (`&имя`, `&имя:ключ`)
 * на приёме промпта.
 *
 * Лексер (`input-surface/parser.ts`) отдаёт только форму токена
 * (`ParsedInput.secrets`), здесь токен превращается в **адрес** записи vault:
 *
 * ```text
 * &gitverse-pat        →  ⟦SYNTH_SECRET:instance/gitverse-pat⟧
 * &corp-env:API_URL    →  ⟦SYNTH_SECRET:<projectId>/corp-env:API_URL⟧
 * ```
 *
 * Правила (ADR-153 §2–§3):
 *
 * 1. **Поиск записи.** Сессия живёт в контексте проекта: если у неё есть
 *    `projectId`, сначала ищется **проектная** запись этого проекта, затем —
 *    инстансная. Сессия без проекта видит только `instance`. Имя не найдено ни
 *    там, ни там → отказ (`SECRET_REFERENCE_NOT_FOUND`). «Похожего» поиска нет:
 *    проектный секрет адресуется только из сессии своего проекта (fail-closed).
 * 2. **Право и состояние** — шов `canUseSecret` (`purpose: 'prompt-ref'`), ровно
 *    как у MCP-пути и кэша значений обфускации: состояние записи (`revoked` →
 *    `pending`), вид материала, срок, скоуп и права. Значение **не читается**:
 *    резолвер работает только с метаданными (`VaultSecretMeta`), `reveal` здесь
 *    не вызывается вовсе — подстановка происходит позже и в точке потребления
 *    (ADR-153 §3).
 * 3. **Ключ `kv`** (`&имя:ключ`): допустим только у `kind: 'kv'` и только если
 *    ключ есть в `kindSpec.keys` (имена ключей — метаданные, ADR-151).
 * 4. **Ссылка пишется всегда** (ADR-153 §5): ключ-токен → `{ scope, projectId,
 *    secretId }` в `Session.obfuscationRefs`. Это индекс для переименования, GC
 *    и чипов в истории; без него токен, вставленный вручную, остался бы вне
 *    индекса. Запись — точечная мутация метаданных (инвариант 2, ADR-144),
 *    повторный тот же токен ничего не меняет и не падает (идемпотентно).
 * 5. **Аудит** — на каждую разрешённую ссылку `scope: 'vault'`, `action: 'use'`,
 *    `purpose: 'prompt-ref'`, актор — автор сообщения. В записи только имя/id
 *    записи (значения нет и быть не может).
 *
 * Anti-leak (ADR-151/ADR-153): ни в ошибках, ни в журнале, ни в логах нет
 * значения секрета и его фрагментов — только имя, ключ, id и машинный код.
 */

import {
  formatVaultSecretToken,
  generateId,
  nowISO,
  type InputSecretRef,
  type ObfuscationSecretRef,
  type VaultSecretMeta,
  type VaultSecretScope,
  type VaultSecretScopeRef,
} from '@itphx/synth-shared';

import { warning } from '../../logger.js';
import {
  canUseSecret,
  type SecretPrincipal,
  type SecretUseAuthorityGate,
  type SecretUseDenyCode,
} from '../../security/can-use-secret.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';

/**
 * Машинные коды отказа резолвера (ADR-153 §2, `docs/SECRETS.md` §4.2).
 *
 * Коды — публичный контракт HTTP-границы (`400` + `details.code`); текст
 * сообщения их только поясняет. Значения секрета в коде/тексте нет.
 */
export const SECRET_REFERENCE_CODES = [
  /** Записи с таким именем нет ни в проекте сессии, ни в инстансе. */
  'SECRET_REFERENCE_NOT_FOUND',
  /** Права/скоуп не дают использовать запись (в т.ч. `hash`, чужой проект). */
  'SECRET_REFERENCE_FORBIDDEN',
  /** Запись создана без значения (`pending`, ADR-151) — подставлять нечего. */
  'SECRET_REFERENCE_NOT_INITIALIZED',
  /** Запись отозвана (`revoked`, ADR-151). */
  'SECRET_REFERENCE_REVOKED',
  /** Срок действия материала истёк (`expiresAt` в прошлом). */
  'SECRET_REFERENCE_EXPIRED',
  /** Ключ `&имя:ключ` не найден в `kindSpec.keys` записи. */
  'SECRET_REFERENCE_KEY_NOT_FOUND',
  /** `:ключ` указан у записи, которая не является `kv`-секретом. */
  'SECRET_REFERENCE_NOT_KV',
  /** Порт секретов недоступен/вернул ошибку — fail-closed без деталей. */
  'SECRET_REFERENCE_UNAVAILABLE',
] as const;

export type SecretReferenceErrorCode = (typeof SECRET_REFERENCE_CODES)[number];

/**
 * Отказ резолва ссылки. Несёт машинный код и адрес **имени** (имя/ключ/id
 * записи), но никогда — значение секрета: текст ошибки уходит клиенту как есть.
 */
export class SecretReferenceError extends Error {
  constructor(
    readonly code: SecretReferenceErrorCode,
    /** Имя записи, как его набрал пользователь (без значения). */
    readonly secretName: string,
    /** Ключ `kv`-секрета; `null` — весь секрет. */
    readonly key: string | null = null,
    /** Машинный код базового решателя (`no_grant`/`revoked`/…) — для диагностики. */
    readonly reason?: string,
  ) {
    super(
      `Ссылка на секрет «${secretName}${key === null ? '' : `:${key}`}» не разрешена: ${code}`,
    );
    this.name = 'SecretReferenceError';
  }
}

/** Разрешённая ссылка: имя записи и её адрес в vault (значения нет). */
export interface ResolvedSecretReference {
  /** Имя записи в скоупе (как в записи vault). */
  name: string;
  /** Скоуп найденной записи (`instance` — инстансная, `project` — проектная). */
  scope: VaultSecretScope;
  /** Проект записи (`null` — инстансная). */
  projectId: string | null;
  /** id записи vault. */
  secretId: string;
  /** Ключ `kv`-секрета; `null` — весь секрет. */
  key: string | null;
  /** Собранный адрес-токен `⟦SYNTH_SECRET:…⟧`, которым заменён `&имя`. */
  token: string;
}

/** Итог резолва: текст с адресами, ссылки для метаданных сессии и отчёт. */
export interface SecretReferencesResult {
  /** Исходный текст, в котором ссылки `&имя` заменены адресами. */
  text: string;
  /** Токен → ссылка на запись vault (то, что пишется в `obfuscationRefs`). */
  refs: Record<string, ObfuscationSecretRef>;
  /** Разрешённые ссылки в порядке появления (для `metadata.secretRefs`). */
  resolved: ResolvedSecretReference[];
}

/** Журнал `scope:'vault'`: `action:'use'`, актор — автор сообщения. */
export interface SecretReferenceAuditSink {
  repository: SecurityAuditRepository;
  /** Автор сообщения (id пользователя инстанса; standalone — `local`). */
  actor: string;
}

export interface ResolveSecretReferencesOptions {
  /** Исходный текст (агентская часть сообщения) — для замены по span'ам. */
  text: string;
  /** Ссылки из лексера (`ParsedInput.secrets`), в порядке появления. */
  secrets: readonly InputSecretRef[];
  /** Проект сессии; `null`/пусто — только инстансный скоуп (ADR-040). */
  projectId?: string | null;
  /** Принципал приёма: идентичность + роли (шов `canUseSecret`). */
  principal: SecretPrincipal;
  /** Порт секретов — единственный путь чтения метаданных (ADR-096). */
  repository: VaultSecretRepository;
  /**
   * Право **изменения** содержимого проекта (шов `canUseSecret` для проектных
   * секретов). Не задан — проектный секрет считается недоступным (fail-closed).
   */
  canEditProject?: (projectId: string, userId: string) => Promise<boolean>;
  /** PROP-145 фаза 5d: сужающий слой Authority (ADR-106). */
  authority?: SecretUseAuthorityGate;
  /** Журнал `scope:'vault'`. Не задан — использования не журналируются. */
  audit?: SecretReferenceAuditSink;
  /**
   * Запись ссылок в метаданные сессии (точечная мутация, ADR-144). Реализация
   * обязана **слить** присланные ссылки с существующими: повторный тот же токен
   * ничего не меняет (идемпотентно). Не задан — результат отдаётся вызывающему
   * без записи (тесты/пути без сессии).
   */
  writeRefs?: (refs: Record<string, ObfuscationSecretRef>) => Promise<void>;
  /** Канал предупреждений (тесты). По умолчанию — логгер `SECRETS`. */
  onWarn?: (message: string) => void;
}

/** Ключ дедупликации ссылок: имя + ключ (в имени `:` запрещён, ADR-153 §1). */
function refKeyOf(name: string, key: string | null): string {
  return `${name}\u0000${key ?? ''}`;
}

/** Код отказа решателя `canUseSecret` → машинный код резолвера. */
function mapDenyCode(code: SecretUseDenyCode | undefined): SecretReferenceErrorCode {
  switch (code) {
    case 'revoked':
      return 'SECRET_REFERENCE_REVOKED';
    case 'not_initialized':
      return 'SECRET_REFERENCE_NOT_INITIALIZED';
    case 'expired':
      return 'SECRET_REFERENCE_EXPIRED';
    default:
      // `no_grant`, `hash_not_usable`, `scope_mismatch` и решения Authority —
      // «использовать нельзя»; подробный код едет в `reason` (без значения).
      return 'SECRET_REFERENCE_FORBIDDEN';
  }
}

/** Скоуп-ссылка записи (пара `(scope, projectId)` — ключ порта). */
function scopeRefOf(meta: VaultSecretMeta): VaultSecretScopeRef {
  return meta.scope === 'instance'
    ? { scope: 'instance', projectId: null }
    : { scope: 'project', projectId: meta.projectId ?? '' };
}

/**
 * Разрешает ссылки `&имя` / `&имя:ключ` и заменяет их адресами
 * `⟦SYNTH_SECRET:…⟧` (ADR-153 §1–§3).
 *
 * Побочные эффекты — только заявленные: запись ссылок в метаданные сессии
 * (`writeRefs`) и запись журнала `scope:'vault'` (best-effort). Значение секрета
 * не читается вовсе.
 *
 * @throws {SecretReferenceError} первая неразрешённая ссылка (машинный код).
 */
export async function resolveSecretReferences(
  options: ResolveSecretReferencesOptions,
): Promise<SecretReferencesResult> {
  const { text, secrets, principal, repository } = options;
  const warn = options.onWarn ?? ((message: string) => warning('SECRETS', message));
  const empty: SecretReferencesResult = { text, refs: {}, resolved: [] };
  if (secrets.length === 0) return empty;

  const projectId = (options.projectId ?? '').trim();
  const projectScopeRef: VaultSecretScopeRef = { scope: 'project', projectId };
  const instanceScopeRef: VaultSecretScopeRef = { scope: 'instance', projectId: null };

  /** Разрешённые по ключу `имя+ключ` — дедуп повторов в одном сообщении. */
  const byRefKey = new Map<string, ResolvedSecretReference>();
  const order: string[] = [];

  for (const input of secrets) {
    const dedupeKey = refKeyOf(input.name, input.key);
    if (byRefKey.has(dedupeKey)) continue;

    // 1. Поиск записи: проектная (сессия живёт в контексте проекта) → инстансная.
    let meta: VaultSecretMeta | null = null;
    try {
      if (projectId) meta = await repository.findByName(projectScopeRef, input.name);
      if (!meta) meta = await repository.findByName(instanceScopeRef, input.name);
    } catch (err) {
      // Текст порта значения не содержит (ADR-151), но и его не пересказываем:
      // наружу — только код и имя.
      warn(
        `Не удалось прочитать секрет «${input.name}»: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new SecretReferenceError('SECRET_REFERENCE_UNAVAILABLE', input.name, input.key);
    }
    if (!meta) {
      throw new SecretReferenceError('SECRET_REFERENCE_NOT_FOUND', input.name, input.key);
    }

    // 2. Право и состояние — шов `canUseSecret` на метаданных (без значения).
    const decision = await canUseSecret(
      {
        principal,
        consumer: scopeRefOf(meta),
        secret: meta,
        purpose: 'prompt-ref',
      },
      {
        canEditProject: async (id, userId) => {
          if (!options.canEditProject) return false;
          try {
            return await options.canEditProject(id, userId);
          } catch {
            return false;
          }
        },
        ...(options.authority ? { authority: options.authority } : {}),
      },
    );
    if (!decision.allowed) {
      throw new SecretReferenceError(
        mapDenyCode(decision.code),
        input.name,
        input.key,
        decision.code,
      );
    }

    // 3. Ключ `kv`: только у `kind: 'kv'` и только из объявленных имён.
    if (input.key !== null) {
      if (meta.kind !== 'kv') {
        throw new SecretReferenceError('SECRET_REFERENCE_NOT_KV', input.name, input.key);
      }
      const keys = meta.kindSpec?.keys ?? [];
      if (!keys.includes(input.key)) {
        throw new SecretReferenceError('SECRET_REFERENCE_KEY_NOT_FOUND', input.name, input.key);
      }
    }

    // 4. Адрес: имя берётся из записи (каноничный регистр/материал адреса).
    const token = formatVaultSecretToken({
      projectId: meta.scope === 'project' ? (meta.projectId ?? null) : null,
      name: meta.name,
      key: input.key,
    });
    byRefKey.set(dedupeKey, {
      name: meta.name,
      scope: meta.scope,
      projectId: meta.scope === 'project' ? (meta.projectId ?? null) : null,
      secretId: meta.id,
      key: input.key,
      token,
    });
    order.push(dedupeKey);
  }

  const resolved = order
    .map((key) => byRefKey.get(key))
    .filter((entry): entry is ResolvedSecretReference => entry !== undefined);

  // 5. Текст: ссылки заменяются адресами по span'ам (индексы — исходного текста).
  const refs: Record<string, ObfuscationSecretRef> = {};
  const tokenByInput: string[] = [];
  for (const input of secrets) {
    const entry = byRefKey.get(refKeyOf(input.name, input.key));
    tokenByInput.push(entry?.token ?? '');
  }
  const newText = replaceSpans(text, secrets, tokenByInput);

  for (const entry of resolved) {
    refs[entry.token] = {
      scope: entry.scope,
      projectId: entry.projectId,
      secretId: entry.secretId,
    };
  }

  // 6. Ссылки — в метаданные сессии (индекс переименования/GC/чипов). Ошибка
  //    записи не глотается: без ссылки токен в истории был бы «сиротой»
  //    (ADR-153 §5 — ссылка пишется **всегда**), поэтому она фатальна для приёма.
  if (options.writeRefs && Object.keys(refs).length > 0) {
    await options.writeRefs(refs);
  }

  // 7. Журнал `scope:'vault'`: одно использование = одна запись (best-effort).
  if (options.audit) {
    for (const entry of resolved) {
      await recordUse(options.audit, entry);
    }
  }

  return { text: newText, refs, resolved };
}

/**
 * Замена ссылок адресами по span'ам. Span'ы приходят из лексера (0-based,
 * `end` — exclusive); невалидные/пересекающиеся пропускаются — текст не
 * портится (тот же принцип, что у `resolveUserMentionSplit`).
 */
function replaceSpans(
  text: string,
  secrets: readonly InputSecretRef[],
  tokens: readonly string[],
): string {
  const parts: Array<{ start: number; end: number; token: string }> = [];
  for (let index = 0; index < secrets.length; index++) {
    const span = secrets[index]?.span;
    const token = tokens[index] ?? '';
    if (!span || token === '') continue;
    if (span.start < 0 || span.end < span.start || span.end > text.length) continue;
    const previous = parts[parts.length - 1];
    if (previous && span.start < previous.end) continue;
    parts.push({ start: span.start, end: span.end, token });
  }
  if (parts.length === 0) return text;
  parts.sort((a, b) => a.start - b.start);

  let result = '';
  let cursor = 0;
  for (const part of parts) {
    result += text.slice(cursor, part.start) + part.token;
    cursor = part.end;
  }
  return result + text.slice(cursor);
}

/**
 * Запись журнала безопасности об использовании секрета (`scope:'vault'`,
 * `action:'use'`, `purpose:'prompt-ref'`).
 *
 * Best-effort, как и остальные журнальные записи слоя: ошибка журнала не
 * отменяет уже разрешённую ссылку, но и не глотается молча (уходит в `warn` без
 * значений). Значения секрета в записи нет — только имя/id/скоуп/ключ.
 */
async function recordUse(
  sink: SecretReferenceAuditSink,
  entry: ResolvedSecretReference,
): Promise<void> {
  try {
    await sink.repository.append({
      id: `sa_${generateId()}`,
      ts: nowISO(),
      actor: sink.actor,
      scope: 'vault',
      action: 'use',
      source: 'runtime',
      before: null,
      after: {
        op: 'use',
        purpose: 'prompt-ref',
        secretId: entry.secretId,
        name: entry.name,
        scope: entry.scope,
        ...(entry.key === null ? {} : { key: entry.key }),
      },
      version: 1,
    });
  } catch (err) {
    warning(
      'SECRETS',
      `аудит использования секрета «${entry.name}» не записан: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
