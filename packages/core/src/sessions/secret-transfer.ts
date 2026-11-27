/**
 * ADR-153 §6: **проектные секреты переезжают вместе с сессией**.
 *
 * Перенос сессии в другой проект ([ADR-142](./adr-142-session-move-effects.md))
 * меняет «дом» сессии. Проектный секрет адресуется из сессии **своего** проекта
 * (ADR-153 §3), поэтому после переноса прежние ссылки указывали бы на чужой
 * скоуп и давали fail-closed. Значит, использованные сессией (и её поддеревом)
 * проектные записи должны существовать в целевом проекте.
 *
 * ## Правила (ADR-153 §6)
 *
 * | Случай в целевом проекте | Действие | Эффект |
 * |---|---|---|
 * | записи с таким именем нет | создать копию (материал через `reveal`) | `copied` |
 * | запись есть, отпечаток совпал | переиспользовать её | `reused` |
 * | запись есть, отпечаток другой | создать копию с именем `<имя>-<n>` | `renamed` |
 *
 * - **Отпечаток** — `sha256` от `reveal(...)`; у `kind:'hash'` материала для
 *   `reveal` нет (необратим), поэтому сравнивается материал целиком
 *   (`hash:sha256:…`) — он и есть отпечаток. Разные `kind` заведомо не «тот же
 *   секрет»: копия создаётся с суффиксом.
 * - **`instance`-секреты не копируются** — они доступны из любой сессии
 *   (и адрес у них не проектный).
 * - **Права проверяются ДО изменений**: `use` на исходную запись и `create` в
 *   целевом проекте; иначе `SECRET_TRANSFER_FORBIDDEN` и ни одной записи, ни
 *   одного сообщения.
 * - **Ссылки переписываются** вместе с записями: ключ `obfuscationRefs` — сам
 *   токен, его адрес содержит id проекта, поэтому после переноса токен получает
 *   адрес целевого проекта (имя — с учётом суффикса), а значение ссылки —
 *   `projectId`/`secretId` целевой записи. Токены в тексте сообщений
 *   переписываются теми же точечными мутациями (`mutateMessage`, ADR-144) с
 *   событием `message.updated` (инвариант 27).
 * - **Осознанное ограничение** (зафиксировано здесь, а не забыто): токен в
 *   тексте **без ссылки** в `obfuscationRefs` не переносится — индекс ссылок
 *   единственный источник «кто чем пользуется» (ADR-153 §5, «известное
 *   ограничение»). Такой литерал после переноса даст fail-closed.
 * - **Значений нет** ни в ответе, ни в журнале: только имена/id и действия.
 *
 * Модуль сознательно не знает ни `SessionManager`, ни `SessionMoveService`
 * (структурный источник сессий — тот же приём, что у `security/vault-refs.ts`),
 * поэтому его вызывают и перенос (ADR-142), и любая будущая точка копирования.
 */
import { createHash } from 'node:crypto';
import type {
  Message,
  ObfuscationSecretRef,
  SessionMeta,
  VaultSecretMeta,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import { formatVaultSecretToken, parseVaultSecretToken } from '@itphx/synth-shared';
import { rewriteSecretTokens } from '../engine/gateway/obfuscator.js';
import type {
  MutateMessageOptions,
  MutateMessageResult,
  MutateMetaOptions,
  MutateMetaResult,
} from '../storage/ports/session-repository.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import { VaultSecretStoreError } from '../storage/ports/vault-secret-repository.js';
import type { SecurityAuditRepository } from '../storage/ports/security-audit-repository.js';
import { isObfuscationSecretRef } from '../security/vault-refs.js';
import { recordVaultAudit, vaultAuditSnapshot } from '../security/vault-audit.js';
import { warning } from '../logger.js';

/** Машинный код отказа «нет прав на перенос секретов». */
export const SECRET_TRANSFER_FORBIDDEN = 'SECRET_TRANSFER_FORBIDDEN' as const;

/** Сколько суффиксов `<имя>-<n>` перебираем, прежде чем сдаться. */
const MAX_NAME_SUFFIX = 200;

/** Вид эффекта переноса секрета (попадает в `effects[]` события `session.moved`). */
export interface SecretTransferEffect {
  kind: 'secret';
  /** `copied` — создана копия; `reused` — отпечаток совпал; `renamed` — копия с суффиксом. */
  action: 'copied' | 'reused' | 'renamed';
  /** id записи в **целевом** проекте. */
  id: string;
  /** Имя записи в целевом проекте (с суффиксом для `renamed`). */
  name: string;
}

/** Сессия-источник: метаданные и точечные мутации (структурно — `SessionManager`). */
export interface SecretTransferSessions {
  getSessionMeta(sessionId: string): Promise<{
    projectId?: string;
    obfuscationRefs?: Record<string, ObfuscationSecretRef>;
  } | null>;
  /** История нужна только для перезаписи токенов (по затронутым сессиям). */
  getSession(sessionId: string): Promise<{ messages?: readonly Message[] } | null>;
  mutateMessage<T>(
    sessionId: string,
    messageId: string,
    mutator: (message: Message) => T,
    opts?: MutateMessageOptions,
  ): Promise<MutateMessageResult<T>>;
  mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>>;
}

/**
 * Права инициатора. Не заданы — граница уже проверила доступ (HTTP-роут
 * переноса требует право редактирования целевого проекта, инвариант 32);
 * заданы — проверяются **до** первой мутации.
 */
export interface SecretTransferPermissions {
  /** Право `use` на исходную запись (метаданные, без значения). */
  canUse?: (secret: VaultSecretMeta) => Promise<boolean>;
  /** Право `create` в целевом проекте. */
  canCreateInProject?: (projectId: string) => Promise<boolean>;
}

/** Вход переноса секретов. */
export interface SecretTransferRequest {
  /** Сессии переносимого поддерева (корень + потомки) — только их ссылки. */
  sessionIds: readonly string[];
  /** Проект-источник (откуда ссылки). */
  fromProjectId: string;
  /** Целевой проект (куда копируем записи). */
  toProjectId: string;
  /** Инициатор переноса — `createdBy` копий и актор журнала. */
  actor?: string;
  /** Права инициатора (см. `SecretTransferPermissions`). */
  permissions?: SecretTransferPermissions;
}

/** Итог переноса: эффекты по записям + сессии, которые не удалось обновить. */
export interface SecretTransferResult {
  effects: SecretTransferEffect[];
  /** Сессии с неудачной перезаписью ссылок/токенов (без значений). */
  failed: { sessionId: string; reason: string }[];
}

/** Типизированный отказ переноса (граница маппит в 403). */
export class SecretTransferError extends Error {
  constructor(
    readonly code: typeof SECRET_TRANSFER_FORBIDDEN | 'SECRET_TRANSFER_FAILED',
    message: string,
    readonly status: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SecretTransferError';
  }
}

/** Зависимости сервиса (инъекция — тесты работают с in-memory портами). */
export interface SecretTransferServiceDeps {
  /** Порт vault: метаданные, `reveal` (только для копии), создание записи. */
  secrets: VaultSecretRepository;
  /** Источник сессий (структурно — `SessionManager`). */
  sessions: SecretTransferSessions;
  /** Шина событий: `message.updated` после перезаписи токенов (инвариант 27). */
  eventBus?: { publish(sessionId: string, type: string, data?: Record<string, unknown>): void };
  /** Журнал безопасности (`scope:'vault'`), только имена/id и действия. */
  audit?: SecurityAuditRepository;
}

/** План по одной исходной записи: что делать в целевом проекте. */
interface TransferTarget {
  /** id записи в целевом проекте. */
  secretId: string;
  /** Имя записи в целевом проекте. */
  name: string;
  action: SecretTransferEffect['action'];
}

/** Ссылка сессии на исходную запись (ключ `refs` — сам токен). */
interface SessionRef {
  sessionId: string;
  refs: [token: string, ref: ObfuscationSecretRef][];
}

function errorReason(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code !== '') return code;
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 200);
}

/** Токен адреса без падения на невалидном имени (импорт/ручная правка). */
function safeToken(projectId: string | null, name: string, key: string | null): string | null {
  try {
    return formatVaultSecretToken({ projectId, name, key });
  } catch {
    return null;
  }
}

/**
 * Сервис переноса проектных секретов в целевой проект (ADR-153 §6).
 *
 * Порядок: собрать ссылки поддерева → проверить права → спланировать записи
 * (создать/переиспользовать) → переписать ссылки и токены сессий. Правки
 * сообщений — точечные (`mutateMessage`), ссылки — одной `mutateMeta` на сессию.
 */
export class SecretTransferService {
  constructor(private readonly _deps: SecretTransferServiceDeps) {}

  async transfer(request: SecretTransferRequest): Promise<SecretTransferResult> {
    const { fromProjectId, toProjectId } = request;
    const empty: SecretTransferResult = { effects: [], failed: [] };
    // Перенос внутри одного проекта (и перенос «без проекта») копировать некуда:
    // проектный адрес не меняется, ссылки остаются валидными.
    if (!fromProjectId || !toProjectId || fromProjectId === toProjectId) return empty;

    const sourceRef: VaultSecretScopeRef = { scope: 'project', projectId: fromProjectId };
    const targetRef: VaultSecretScopeRef = { scope: 'project', projectId: toProjectId };

    // 1. Ссылки поддерева на записи исходного проекта (только метаданные сессий).
    const sessionRefs: SessionRef[] = [];
    const sourceIds = new Set<string>();
    for (const sessionId of request.sessionIds) {
      const meta = await this._deps.sessions.getSessionMeta(sessionId).catch(() => null);
      if (!meta) continue;
      const refs = meta.obfuscationRefs;
      if (!refs || typeof refs !== 'object') continue;
      const entries = Object.entries(refs).filter(
        (entry): entry is [string, ObfuscationSecretRef] =>
          isObfuscationSecretRef(entry[1])
          && entry[1].scope === 'project'
          && entry[1].projectId === fromProjectId,
      );
      if (entries.length === 0) continue;
      sessionRefs.push({ sessionId, refs: entries });
      for (const [, ref] of entries) sourceIds.add(ref.secretId);
    }
    if (sourceIds.size === 0) return empty;

    // 2. Метаданные исходных записей (значение не читается).
    const sources: VaultSecretMeta[] = [];
    for (const id of [...sourceIds].sort()) {
      const meta = await this._deps.secrets.get(sourceRef, id).catch(() => null);
      if (meta) sources.push(meta);
    }
    if (sources.length === 0) return empty;
    sources.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    // 3. Права — ДО первой мутации (отказ не оставляет следов).
    if (request.permissions?.canCreateInProject) {
      const allowed = await request.permissions.canCreateInProject(toProjectId);
      if (!allowed) {
        throw new SecretTransferError(
          SECRET_TRANSFER_FORBIDDEN,
          'SECRET_TRANSFER_FORBIDDEN: no rights to create secrets in the target project',
          403,
          { projectId: toProjectId },
        );
      }
    }
    if (request.permissions?.canUse) {
      for (const source of sources) {
        const allowed = await request.permissions.canUse(source);
        if (!allowed) {
          throw new SecretTransferError(
            SECRET_TRANSFER_FORBIDDEN,
            `SECRET_TRANSFER_FORBIDDEN: no rights to use secret ${source.name}`,
            403,
            { secretId: source.id, name: source.name },
          );
        }
      }
    }

    // 4. План: запись в целевом проекте на каждую исходную.
    const actor = request.actor ?? 'local';
    const plan = new Map<string, TransferTarget>();
    const effects: SecretTransferEffect[] = [];
    for (const source of sources) {
      const target = await this._planOne(sourceRef, source, targetRef, actor);
      if (!target) continue;
      plan.set(source.id, target);
      effects.push({ kind: 'secret', action: target.action, id: target.secretId, name: target.name });
      // Аудит чтения исходного материала: копия делается через `reveal`, значит
      // запись «использована» (значения в журнале нет).
      await recordVaultAudit(this._deps.audit, {
        actor,
        action: 'use',
        before: { ...(vaultAuditSnapshot(source) as object), reason: 'session_transfer' },
        after: null,
      });
    }

    // 5. Ссылки и токены сессий поддерева.
    const failed: SecretTransferResult['failed'] = [];
    for (const session of sessionRefs) {
      try {
        await this._rewriteSession(session.sessionId, session.refs, fromProjectId, toProjectId, plan);
      } catch (err) {
        failed.push({ sessionId: session.sessionId, reason: errorReason(err) });
        warning(
          'secret-transfer',
          `ссылки сессии ${session.sessionId} не переписаны: ${errorReason(err)}`,
        );
      }
    }

    return { effects, failed };
  }

  // ── Внутреннее ───────────────────────────────────────────────────────────

  /**
   * План по одной записи: переиспользовать существующую (совпал отпечаток) либо
   * создать копию (имя с суффиксом, если имя занято). `null` — переносить нечего
   * (запись без значения/отозвана: `reveal` невозможен, состояние и так
   * fail-closed).
   */
  private async _planOne(
    sourceRef: VaultSecretScopeRef,
    source: VaultSecretMeta,
    targetRef: VaultSecretScopeRef,
    actor: string,
  ): Promise<TransferTarget | null> {
    const existing = await this._deps.secrets.findByName(targetRef, source.name);
    if (existing) {
      const same = await this._sameMaterial(sourceRef, source, targetRef, existing);
      if (same) return { secretId: existing.id, name: existing.name, action: 'reused' };
      const name = await this._freeName(targetRef, source.name);
      const created = await this._copy(sourceRef, source, targetRef, name, actor);
      return created
        ? { secretId: created.id, name: created.name, action: 'renamed' }
        : null;
    }
    const created = await this._copy(sourceRef, source, targetRef, source.name, actor);
    return created ? { secretId: created.id, name: created.name, action: 'copied' } : null;
  }

  /** Копия записи в целевом проекте (материал — через `reveal`, ADR-153 §6). */
  private async _copy(
    sourceRef: VaultSecretScopeRef,
    source: VaultSecretMeta,
    targetRef: VaultSecretScopeRef,
    name: string,
    actor: string,
  ): Promise<VaultSecretMeta | null> {
    const material = await this._materialOf(sourceRef, source);
    if (!material) return null;
    // `hash` необратим: `reveal` для него невозможен, копируется материал.
    const payload = material.hashMaterial
      ? { material: material.hashMaterial }
      : { value: material.value as string };
    const created = await this._deps.secrets.create({
      name,
      scope: 'project',
      projectId: targetRef.projectId,
      kind: source.kind,
      ...payload,
      // ADR-153 §6: `kind`/`kindSpec`/`description`/`expiresAt` копируются,
      // `createdBy` — инициатор переноса.
      ...(source.kindSpec !== undefined ? { kindSpec: source.kindSpec } : {}),
      ...(source.description !== undefined ? { description: source.description } : {}),
      ...(source.expiresAt !== undefined ? { expiresAt: source.expiresAt } : {}),
      ...(material.refreshValue !== undefined ? { refreshValue: material.refreshValue } : {}),
      createdBy: actor,
    });
    await recordVaultAudit(this._deps.audit, {
      actor,
      action: 'create',
      before: null,
      after: { ...(vaultAuditSnapshot(created) as object), reason: 'session_transfer' },
    });
    return created;
  }

  /**
   * Материал исходной записи для копии: значение (`reveal`) либо, для
   * необратимого `hash`, сам материал (`hash:sha256:…`). `null` — переносить
   * нечего (нет значения, отозвана, не расшифровывается).
   */
  private async _materialOf(
    sourceRef: VaultSecretScopeRef,
    source: VaultSecretMeta,
  ): Promise<{ value?: string; hashMaterial?: string; refreshValue?: string } | null> {
    if (source.state === 'pending' || source.state === 'revoked') return null;
    if (source.kind === 'hash') {
      const raw = await this._deps.secrets.listRaw(sourceRef);
      const record = raw.find((item) => item.id === source.id);
      const hashMaterial = record?.material ?? null;
      return hashMaterial ? { hashMaterial } : null;
    }
    let value: string;
    try {
      value = await this._deps.secrets.reveal(sourceRef, source.id);
    } catch (err) {
      if (err instanceof VaultSecretStoreError) return null;
      throw err;
    }
    const refreshValue = source.hasRefresh
      ? (await this._deps.secrets.revealRefresh(sourceRef, source.id).catch(() => null)) ?? undefined
      : undefined;
    return { value, ...(refreshValue !== undefined ? { refreshValue } : {}) };
  }

  /** Один и тот же материал (отпечаток) и вид — значит, «тот же секрет». */
  private async _sameMaterial(
    sourceRef: VaultSecretScopeRef,
    source: VaultSecretMeta,
    targetRef: VaultSecretScopeRef,
    target: VaultSecretMeta,
  ): Promise<boolean> {
    if (source.kind !== target.kind) return false;
    const [a, b] = await Promise.all([
      this._fingerprintOf(sourceRef, source),
      this._fingerprintOf(targetRef, target),
    ]);
    if (!a || !b) return false;
    return a === b;
  }

  /**
   * Отпечаток материала: `sha256` от значения; у `kind:'hash'` — материал
   * целиком (он и есть `sha256`, `reveal` для него невозможен).
   */
  private async _fingerprintOf(
    ref: VaultSecretScopeRef,
    meta: VaultSecretMeta,
  ): Promise<string | null> {
    if (meta.kind === 'hash') {
      const raw = await this._deps.secrets.listRaw(ref);
      const record = raw.find((item) => item.id === meta.id);
      return record?.material ? `hash:${record.material}` : null;
    }
    const material = await this._materialOf(ref, meta);
    if (!material?.value) return null;
    return `sha256:${createHash('sha256').update(material.value).digest('hex')}`;
  }

  /** Свободное имя в целевом скоупе: `<имя>-<n>` (ADR-153 §6). */
  private async _freeName(targetRef: VaultSecretScopeRef, name: string): Promise<string> {
    for (let n = 1; n <= MAX_NAME_SUFFIX; n += 1) {
      const candidate = `${name}-${n}`;
      const taken = await this._deps.secrets.findByName(targetRef, candidate);
      if (!taken) return candidate;
    }
    throw new SecretTransferError(
      'SECRET_TRANSFER_FAILED',
      `SECRET_TRANSFER_FAILED: no free name for secret ${name}`,
      409,
      { name },
    );
  }

  /**
   * Переписать ссылки и токены одной сессии: адрес в токене получает id
   * целевого проекта (и имя с суффиксом, если была коллизия), значение ссылки —
   * `projectId`/`secretId` целевой записи.
   */
  private async _rewriteSession(
    sessionId: string,
    refs: readonly [string, ObfuscationSecretRef][],
    fromProjectId: string,
    toProjectId: string,
    plan: ReadonlyMap<string, TransferTarget>,
  ): Promise<void> {
    // Карта замен для текста сообщений: прежний токен → токен целевого адреса.
    // Ключ `kv` (`:KEY`) сохраняется — переименование касается только адреса.
    const replacements = new Map<string, string>();
    for (const [token, ref] of refs) {
      const target = plan.get(ref.secretId);
      if (!target) continue;
      const address = parseVaultSecretToken(token);
      if (!address) continue;
      const next = safeToken(toProjectId, target.name, address.key);
      if (next && next !== token) replacements.set(token, next);
    }

    const metaResult = await this._deps.sessions.mutateMeta(sessionId, (meta) => {
      const current = meta.obfuscationRefs;
      if (!current || typeof current !== 'object') return { changed: 0 };
      const next: Record<string, ObfuscationSecretRef> = {};
      let changed = 0;
      for (const [token, ref] of Object.entries(current)) {
        if (
          !isObfuscationSecretRef(ref)
          || ref.scope !== 'project'
          || ref.projectId !== fromProjectId
        ) {
          next[token] = ref;
          continue;
        }
        const target = plan.get(ref.secretId);
        if (!target) {
          next[token] = ref;
          continue;
        }
        const address = parseVaultSecretToken(token);
        const newToken = address
          ? (safeToken(toProjectId, target.name, address.key) ?? token)
          : token;
        next[newToken] = {
          scope: 'project',
          projectId: toProjectId,
          secretId: target.secretId,
        };
        changed += 1;
      }
      if (changed > 0) meta.obfuscationRefs = next;
      return { changed };
    }, { touchUpdatedAt: false, shouldWrite: (value) => value.changed > 0 });
    if (!metaResult.found) throw new Error('session_not_found');

    if (replacements.size === 0) return;

    const session = await this._deps.sessions.getSession(sessionId);
    for (const message of session?.messages ?? []) {
      const { replaced } = rewriteSecretTokens(message, replacements);
      if (replaced === 0) continue;
      const result = await this._deps.sessions.mutateMessage(sessionId, message.id, (live) => {
        const rewritten = rewriteSecretTokens(live, replacements);
        if (rewritten.replaced === 0) return { replaced: 0 };
        Object.assign(live, rewritten.value as Record<string, unknown>);
        return { replaced: rewritten.replaced };
      }, { touchUpdatedAt: false });
      if (!result.found) continue;
      if (result.value.replaced === 0) continue;
      this._publishUpdated(sessionId, result.message);
    }
  }

  /** `message.updated` в канал сессии (инвариант 27). */
  private _publishUpdated(sessionId: string, message: Message): void {
    const sink = this._deps.eventBus;
    if (!sink) return;
    try {
      sink.publish(sessionId, 'message.updated', {
        message_id: message.id,
        message,
        reason: 'secret_transferred',
      });
    } catch (err) {
      warning('secret-transfer', `событие message.updated не опубликовано: ${errorReason(err)}`);
    }
  }
}

/** Фабрика сервиса (точки сборки не создают класс напрямую). */
export function createSecretTransferService(
  deps: SecretTransferServiceDeps,
): SecretTransferService {
  return new SecretTransferService(deps);
}
