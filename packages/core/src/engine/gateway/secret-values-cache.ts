/**
 * PROP-145 (шаг 4a): кэш значений vault для обфускации/деобфускации сессии.
 *
 * Зачем: обфускация стала ходить в vault на **каждый** LLM-вызов (значения,
 * доступные сессии, маскируются даже без совпадения паттерна), а деобфускация —
 * на каждый tool-result/аргумент с плейсхолдером. `reveal()` расшифровывает
 * материал мастер-ключом, поэтому без кэша это был бы лишний крипто-проход
 * на каждый шаг хода (ADR-148 уже отмечал `obfuscation-map-store` как горячую
 * точку).
 *
 * Устройство:
 * - **отбор** (`resolveForSession`) — значения секретов, доступных сессии:
 *   `project` (если сессия в проекте) + `instance`, отбор по шву `canUseSecret`
 *   (принципал — владелец сессии). Ключ кэша — `(scope, projectId)` + принципал:
 *   права у участников одного проекта разные, общий кэш отдал бы значения
 *   чужому (fail-closed);
 * - **значения** (`reveal`) — расшифрованное значение по конкретной ссылке
 *   (`scope`/`projectId`/`secretId`), TTL тот же;
 * - **инвалидация** — `invalidate(scope, projectId?)`: вызывается событиями
 *   `mcp.updated`/`credentials.updated` (HTTP) и мутациями секретов.
 *
 * Инвариант ADR-036/PROP-145: **значения не логируются, не возвращаются наружу
 * и не пишутся в историю**. Список значений нужен только для точного сравнения
 * при обфускации; в предупреждениях и ошибках — только id записи.
 *
 * Fail-closed: нет принципала, нет права (`canUseSecret`), удалённый/недоступный
 * секрет, `kind: 'hash'`, запись без значения (`pending`) или отозванная
 * (`revoked`, ADR-151) — значение **не** включается (и не подставляется).
 */

import type {
  ObfuscationSecretRef,
  Project,
  Session,
  VaultSecretMeta,
  VaultSecretScope,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import { parseVaultKvValue, parseVaultSecretToken } from '@itphx/synth-shared';

import {
  canUseSecret,
  type SecretPrincipal,
  type SecretUseAuthorityGate,
} from '../../security/can-use-secret.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { canEditProject } from '../tools/project-access.js';
import type { ObfuscationValueRef } from './obfuscator.js';
import { warning } from '../../logger.js';

/**
 * Ошибка порта «запись непригодна к подстановке» (ADR-151): значения нет
 * (`pending`) либо запись отозвана (`revoked`). Оба случая — ожидаемое состояние,
 * а не сбой: обфускация просто не видит значение и не шумит предупреждением
 * «секрет не расшифровался».
 */
function isUnusableStateError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === 'not_initialized' || code === 'revoked';
}

/** TTL кэша значений по умолчанию (секунды хода: значения меняются редко). */
export const SECRET_VALUES_CACHE_TTL_MS = 60_000;

/**
 * Итог разрешения v2-токена: значение либо **машинный код причины** отказа.
 *
 * Коды — из `SecretUseDenyCode` (права/состояние), порта (`not_found`,
 * `decrypt_failed`) и адреса (`invalid_token`, `scope_mismatch`,
 * `key_not_found`, `not_kv`). Значение в отказе отсутствует по конструкции.
 */
export type SecretTokenResolution =
  | { ok: true; value: string }
  | { ok: false; reason: string };

/**
 * Резолвер значения по ссылке vault — то, что нужно деобфускации
 * (`ObfuscationMapStore`). Реализуется кэшем; порт подходит через адаптер
 * (`createVaultSecretValueResolver`).
 */
export interface SecretValueResolver {
  reveal(ref: ObfuscationSecretRef): Promise<string | null>;
  /**
   * ADR-153 §3: значение по v2-токену — разбор адреса → `findByName` →
   * `canUseSecret` → `reveal` (ключ `kv` — из материала).
   *
   * Не реализован — токен разрешается только через `obfuscationRefs` сессии;
   * иначе точка потребления получает fail-closed (`SECRET_UNRESOLVED`).
   */
  resolveToken?(token: string, session: Session): Promise<SecretTokenResolution>;
}

/** Итог отбора значений для сессии: значения + соответствие «значение → ссылка». */
export interface SessionSecretValues {
  /** Значения доступных секретов (только для точного сравнения при обфускации). */
  values: string[];
  /**
   * Значение → адрес записи vault (по нему пишется `obfuscationRefs`).
   *
   * ADR-153 §2: карта несёт **имя** записи — из него собирается v2-токен
   * (`⟦SYNTH_SECRET:<проект>/<имя>⟧`), поэтому значение маскируется адресом, а
   * не номером.
   */
  refsByValue: Map<string, ObfuscationValueRef>;
}

export interface SecretValuesCacheOptions {
  /** Порт секретов (PROP-145 шаг 1a). Не задан — кэш пуст (fail-closed). */
  secrets: VaultSecretRepository;
  /** Загрузка проекта — для `canEditProject` проектных секретов. */
  loadProject?: (projectId: string) => Promise<Project | null>;
  /**
   * Принципал сессии (идентичность + роли). Не задан — выводится из сессии:
   * `userId`/`ownerId`, роль `ADMIN` — только для локального владельца
   * standalone-инстанса (инвариант 19). Не определился — значений нет
   * (fail-closed).
   */
  resolvePrincipal?: (session: Session) => SecretPrincipal | null;
  /** Режим инстанса — нужен только дефолтному принципалу (standalone → ADMIN). */
  instanceMode?: 'standalone' | 'managed' | 'hybrid';
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority (ADR-106) — решение по цели
   * `secret` может запретить/потребовать подтверждение поверх базового права.
   * Не задан — решение остаётся базовым.
   */
  authority?: SecretUseAuthorityGate;
  /** TTL кэша, мс. */
  ttlMs?: number;
  /** Часы (тесты). */
  now?: () => number;
  /** Канал предупреждений (тесты). По умолчанию — логгер `GATEWAY`. */
  onWarn?: (message: string) => void;
}

/** Пользователь локального инстанса (инвариант 19: он же владелец/ADMIN). */
const LOCAL_USER_ID = 'local';

/** Ключ скоупа в кэше: `instance` либо `project:<id>`. */
function scopeKeyOf(ref: VaultSecretScopeRef): string {
  return ref.scope === 'instance' ? 'instance' : `project:${(ref.projectId ?? '').trim()}`;
}

/** Ключ значения в кэше: скоуп + id записи. */
function valueKeyOf(ref: ObfuscationSecretRef): string {
  return `${scopeKeyOf(ref)}|${ref.secretId}`;
}

/** Валидная ссылка (скоуп и id на месте) — иначе запись кэша не строится. */
function isValidRef(ref: ObfuscationSecretRef | undefined | null): ref is ObfuscationSecretRef {
  if (!ref) return false;
  if (typeof ref.secretId !== 'string' || ref.secretId.trim() === '') return false;
  if (ref.scope !== 'instance' && ref.scope !== 'project') return false;
  if (ref.scope === 'project' && !(ref.projectId ?? '').trim()) return false;
  return true;
}

interface SelectionEntry {
  expiresAt: number;
  values: SessionSecretValues;
}

interface ValueEntry {
  expiresAt: number;
  value: string;
}

export class SecretValuesCache implements SecretValueResolver {
  private readonly _secrets: VaultSecretRepository;
  private readonly _loadProject?: (projectId: string) => Promise<Project | null>;
  private readonly _resolvePrincipal?: (session: Session) => SecretPrincipal | null;
  private readonly _instanceMode?: 'standalone' | 'managed' | 'hybrid';
  private readonly _authority?: SecretUseAuthorityGate;
  private readonly _ttlMs: number;
  private readonly _now: () => number;
  private readonly _warn: (message: string) => void;
  private readonly _selections = new Map<string, SelectionEntry>();
  private readonly _values = new Map<string, ValueEntry>();

  constructor(options: SecretValuesCacheOptions) {
    this._secrets = options.secrets;
    this._loadProject = options.loadProject;
    this._resolvePrincipal = options.resolvePrincipal;
    this._instanceMode = options.instanceMode;
    this._authority = options.authority;
    this._ttlMs = options.ttlMs ?? SECRET_VALUES_CACHE_TTL_MS;
    this._now = options.now ?? (() => Date.now());
    this._warn = options.onWarn ?? ((message: string) => warning('GATEWAY', message));
  }

  /**
   * Значения секретов, доступных сессии (project + instance).
   *
   * Ошибка порта/чтения проекта — пустой результат и `warn` без значений:
   * обфускация обязана продолжиться (худший случай — значение замаскирует
   * паттерн, а не молчание).
   */
  async resolveForSession(session: Session): Promise<SessionSecretValues> {
    const principal = this._principalOf(session);
    if (!principal) return { values: [], refsByValue: new Map() };

    const projectId = (session.projectId ?? '').trim();
    const scopes: VaultSecretScopeRef[] = projectId
      ? [{ scope: 'project', projectId }, { scope: 'instance', projectId: null }]
      : [{ scope: 'instance', projectId: null }];

    const values: string[] = [];
    const refsByValue = new Map<string, ObfuscationValueRef>();

    for (const scopeRef of scopes) {
      const cacheKey = `${scopeKeyOf(scopeRef)}|${principal.userId}`;
      const cached = this._selections.get(cacheKey);
      if (cached && cached.expiresAt > this._now()) {
        for (const value of cached.values.values) {
          if (!refsByValue.has(value)) {
            values.push(value);
            const ref = cached.values.refsByValue.get(value);
            if (ref) refsByValue.set(value, ref);
          }
        }
        continue;
      }

      const resolved = await this._resolveScope(scopeRef, principal);
      this._selections.set(cacheKey, { expiresAt: this._now() + this._ttlMs, values: resolved });
      for (const value of resolved.values) {
        if (refsByValue.has(value)) continue;
        values.push(value);
        const ref = resolved.refsByValue.get(value);
        if (ref) refsByValue.set(value, ref);
      }
    }

    return { values, refsByValue };
  }

  /**
   * Значение по ссылке vault (для деобфускации). `null` — секрет удалён,
   * недоступен или не расшифровывается: плейсхолдер остаётся как есть.
   */
  async reveal(ref: ObfuscationSecretRef): Promise<string | null> {
    if (!isValidRef(ref)) return null;
    const key = valueKeyOf(ref);
    const cached = this._values.get(key);
    if (cached && cached.expiresAt > this._now()) return cached.value;
    this._values.delete(key);

    try {
      const value = await this._secrets.reveal(
        { scope: ref.scope, projectId: ref.scope === 'instance' ? null : (ref.projectId ?? '') },
        ref.secretId,
      );
      if (typeof value !== 'string' || value === '') return null;
      this._values.set(key, { expiresAt: this._now() + this._ttlMs, value });
      return value;
    } catch (e) {
      // Значение не логируем — только id записи и текстовый код ошибки порта.
      this._warn(
        `Не удалось получить значение секрета ${ref.secretId}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    }
  }

  /**
   * ADR-153 §3: значение по **v2-токену** (`⟦SYNTH_SECRET:<проект>/<имя>:<ключ>⟧`).
   *
   * Порядок — как у точки потребления: разбор адреса → граница скоупа (проектный
   * секрет адресуется только из сессии **этого** проекта) → `findByName` →
   * `canUseSecret(purpose: 'obfuscation')` → `reveal`. Для `kv`-ключа значение
   * берётся из разобранного материала (`parseVaultKvValue`).
   *
   * Побочных эффектов, кроме чтения, нет. Отказ всегда приходит **кодом**, без
   * значения: точка потребления превращает его в `SECRET_UNRESOLVED` (§4).
   */
  async resolveToken(token: string, session: Session): Promise<SecretTokenResolution> {
    const address = parseVaultSecretToken(token);
    if (!address) return { ok: false, reason: 'invalid_token' };

    const principal = this._principalOf(session);
    if (!principal) return { ok: false, reason: 'no_grant' };

    const projectId = address.projectId;
    const sessionProjectId = (session.projectId ?? '').trim();
    if (projectId !== null && (sessionProjectId === '' || sessionProjectId !== projectId)) {
      // Чужой проект: «похожего» поиска нет — fail-closed (ADR-153 §3).
      return { ok: false, reason: 'scope_mismatch' };
    }

    const scopeRef: VaultSecretScopeRef = projectId === null
      ? { scope: 'instance', projectId: null }
      : { scope: 'project', projectId };

    let meta: VaultSecretMeta | null;
    try {
      meta = await this._secrets.findByName(scopeRef, address.name);
    } catch (e) {
      // Текст порта не содержит значения (ADR-151), но и его не пересказываем:
      // наружу идёт только код причины.
      this._warn(
        `Не удалось прочитать секрет ${address.name}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return { ok: false, reason: 'unavailable' };
    }
    if (!meta) return { ok: false, reason: 'not_found' };

    const decision = await canUseSecret(
      {
        principal,
        consumer: projectId === null
          ? { scope: 'instance', projectId: null }
          : { scope: 'project', projectId },
        secret: meta,
        purpose: 'obfuscation',
      },
      {
        canEditProject: (id, userId) => this._canEditProject(id, userId),
        ...(this._authority ? { authority: this._authority } : {}),
      },
    );
    if (!decision.allowed) return { ok: false, reason: decision.code ?? 'no_grant' };

    const ref: ObfuscationSecretRef = {
      scope: meta.scope,
      projectId: meta.scope === 'instance' ? null : (meta.projectId ?? ''),
      secretId: meta.id,
    };
    const material = await this.reveal(ref);
    if (material === null) return { ok: false, reason: 'unavailable' };

    if (address.key === null) return { ok: true, value: material };
    if (meta.kind !== 'kv') return { ok: false, reason: 'not_kv' };

    const parsed = parseVaultKvValue(material);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const value = parsed.entries[address.key];
    // `Object.fromEntries` даёт собственные свойства: обращение по ключу не
    // подхватит `__proto__`/`toString` из прототипа.
    if (typeof value !== 'string') return { ok: false, reason: 'key_not_found' };
    return { ok: true, value };
  }

  /**
   * Инвалидация кэша: скоуп целиком либо запись конкретного проекта.
   * `projectId` не задан для `instance` — чистится instance-скоуп. Вызывается
   * HTTP-событиями `mcp.updated`/`credentials.updated` и мутациями секретов.
   */
  invalidate(scope: VaultSecretScope, projectId?: string | null): void {    const prefix = scope === 'instance' ? 'instance' : `project:${(projectId ?? '').trim()}`;
    for (const map of [this._selections, this._values]) {
      for (const key of [...map.keys()]) {
        if (key === prefix || key.startsWith(`${prefix}|`)) map.delete(key);
      }
    }
  }

  /** Полная очистка (рестарт доверия: смена мастер-ключа, отзыв прав). */
  invalidateAll(): void {
    this._selections.clear();
    this._values.clear();
  }

  /** Текущий размер кэша (диагностика/тесты; значения не раскрываются). */
  size(): { selections: number; values: number } {
    return { selections: this._selections.size, values: this._values.size };
  }

  /** Принципал сессии (владелец); `null` — значений нет (fail-closed). */
  private _principalOf(session: Session): SecretPrincipal | null {
    if (this._resolvePrincipal) return this._resolvePrincipal(session);
    const userId = (session.userId || session.ownerId || '').trim();
    if (!userId) return null;
    // Инвариант 19: в standalone человек за консолью — владелец инстанса
    // (ADMIN). В managed роли приходят из IdP и здесь недоступны: instance-секрет
    // такому принципалу не достанется (fail-closed).
    const roles = this._instanceMode === 'standalone' && userId === LOCAL_USER_ID ? ['ADMIN'] : [];
    return { userId, roles };
  }

  /** Отбор значений одного скоупа: метаданные → `canUseSecret` → `reveal`. */
  private async _resolveScope(
    scopeRef: VaultSecretScopeRef,
    principal: SecretPrincipal,
  ): Promise<SessionSecretValues> {
    const empty: SessionSecretValues = { values: [], refsByValue: new Map() };
    let metas: VaultSecretMeta[];
    try {
      metas = await this._secrets.list(scopeRef);
    } catch (e) {
      this._warn(`Не удалось прочитать секреты скоупа ${scopeKeyOf(scopeRef)}: ${e instanceof Error ? e.message : String(e)}`);
      return empty;
    }

    const values: string[] = [];
    const refsByValue = new Map<string, ObfuscationValueRef>();
    for (const meta of metas) {
      const decision = await canUseSecret(
        {
          principal,
          consumer:
            scopeRef.scope === 'instance'
              ? { scope: 'instance', projectId: null }
              : { scope: 'project', projectId: scopeRef.projectId },
          secret: meta,
          purpose: 'obfuscation',
        },
        {
          canEditProject: (projectId, userId) => this._canEditProject(projectId, userId),
          ...(this._authority ? { authority: this._authority } : {}),
        },
      );
      if (!decision.allowed) continue;

      const ref: ObfuscationValueRef = {
        scope: meta.scope,
        projectId: meta.scope === 'instance' ? null : (meta.projectId ?? ''),
        secretId: meta.id,
        // ADR-153 §2: имя записи — адрес v2-токена (значение наружу не идёт).
        name: meta.name,
      };
      const value = await this.reveal(ref);
      if (value === null) continue;
      if (!refsByValue.has(value)) {
        values.push(value);
        refsByValue.set(value, ref);
      }
    }
    return { values, refsByValue };
  }

  /** Право изменения проекта (шов `canUseSecret`); нет загрузчика — deny. */
  private async _canEditProject(projectId: string, userId: string): Promise<boolean> {
    if (!this._loadProject) return false;
    try {
      const project = await this._loadProject(projectId);
      if (!project) return false;
      // Тот же резолвер доступа, что у тулов (`canEditProject` в project-access):
      // право изменения содержимого проекта, без глобальных ролей.
      return canEditProject({ userId } as Session, project);
    } catch {
      return false;
    }
  }
}

/**
 * Адаптер «порт → резолвер значения»: для путей, где кэша нет (тулы вне
 * оркестратора, тесты). Кэширования нет — прямое `reveal` порта.
 *
 * ADR-153 §3: разрешение **v2-токена по адресу** здесь fail-closed. Принципала
 * (идентичности и ролей) у адаптера нет, а `canUseSecret` без него не решает
 * «можно ли»: подставить значение по имени без проверки прав значило бы обойти
 * шов прав. Работают только ссылки из `obfuscationRefs` сессии (по `secretId`),
 * которые резолвит `reveal`.
 */
export function createVaultSecretValueResolver(
  secrets: VaultSecretRepository,
  onWarn?: (message: string) => void,
): SecretValueResolver {
  const warn = onWarn ?? ((message: string) => warning('GATEWAY', message));
  return {
    async reveal(ref: ObfuscationSecretRef): Promise<string | null> {
      if (!isValidRef(ref)) return null;
      try {
        const value = await secrets.reveal(
          { scope: ref.scope, projectId: ref.scope === 'instance' ? null : (ref.projectId ?? '') },
          ref.secretId,
        );
        return typeof value === 'string' && value !== '' ? value : null;
      } catch (e) {
        // ADR-151: `pending`/`revoked` — ожидаемое состояние (значения просто
        // нет), а не сбой: только предупреждение, без деталей ошибки.
        if (isUnusableStateError(e)) {
          warn(`Секрет ${ref.secretId} не используется: значения нет или запись отозвана`);
          return null;
        }
        warn(`Не удалось получить значение секрета ${ref.secretId}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    },
    async resolveToken(token: string, session: Session): Promise<SecretTokenResolution> {
      const address = parseVaultSecretToken(token);
      if (!address) return { ok: false, reason: 'invalid_token' };
      const projectId = address.projectId;
      const sessionProjectId = (session.projectId ?? '').trim();
      if (projectId !== null && (sessionProjectId === '' || sessionProjectId !== projectId)) {
        return { ok: false, reason: 'scope_mismatch' };
      }
      // Принципала нет — нет и права: отказ без обращения к порту (fail-closed).
      return { ok: false, reason: 'no_grant' };
    },
  };
}
