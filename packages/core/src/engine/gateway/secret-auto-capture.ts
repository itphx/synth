/**
 * PROP-145 (фаза 4b): **авто-захват** задетектированных значений в vault.
 *
 * Что делает слой: на каждом LLM-вызове обфускация находит в запросе значения
 * по паттернам (`detectSecrets`). Если такого значения нет среди секретов,
 * доступных сессии, и настройка `security.obfuscation.autoCapture` разрешает
 * скоуп, значение **создаётся записью vault** — дальше оно маскируется ссылкой
 * (`obfuscationRefs`), а не реальным значением в legacy-карте сессии.
 *
 * Почему выключено по умолчанию (`autoCapture: 'off'`, решение владельца):
 * запись в vault — это создание сущности без действия человека. Пока владелец не
 * разрешил скоуп, поведение прежнее: значение остаётся в `obfuscationMap`.
 *
 * Правила (PROP-145 фаза 4b):
 * - **скоуп**: `off` — не создавать; `project` — только проектный скоуп сессии
 *   (сессия без проекта не создаёт ничего, ADR-040); `instance` — instance;
 * - **дедуп**: сначала поиск существующей авто-записи по
 *   `kindSpec.fingerprint = sha256(значение)` в том же скоупе — найдена,
 *   переиспользуется её ссылка (новая запись не создаётся);
 * - **лимит**: `autoCaptureLimitPerScope` авто-записей
 *   (`createdBy === 'system:obfuscation'`) на скоуп; исчерпан — не создаём и
 *   пишем `warn` **без значения** (значение маскируется legacy-картой);
 * - **ошибки не ломают ход**: сбой порта/лимит хранилища — `warn` без значения,
 *   значение остаётся в legacy-карте (fail-safe: секрет всё равно замаскирован);
 * - **журнал** `scope:'vault'`, `action:'create'`, `actor:'system:obfuscation'`:
 *   `after` — id/имя/скоуп записи, значения нет (ADR-036/PROP-145).
 *
 * Инвариант ADR-036/PROP-145: **значение не попадает ни в журнал, ни в текст
 * предупреждений, ни в имя записи** — имя `auto-<8 hex sha256>`, отчёт — адрес
 * записи.
 */

import { createHash } from 'node:crypto';

import {
  generateId,
  nowISO,
  resolveObfuscationConfig,
  VAULT_AUTO_CAPTURE_CREATED_BY,
  VAULT_AUTO_CAPTURE_DESCRIPTION,
  VAULT_AUTO_CAPTURE_NAME_PREFIX,
  type ObfuscationConfig,
  type ObfuscationSecretRef,
  type SecurityAuditEntry,
  type Session,
  type VaultSecretMeta,
  type VaultSecretScopeRef,
} from '@itphx/synth-shared';

import { warning } from '../../logger.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  VaultSecretStoreError,
  type VaultSecretRepository,
} from '../../storage/ports/vault-secret-repository.js';

/** Вид авто-секрета: значение — произвольная строка (PROP-145 фаза 4b). */
const AUTO_CAPTURE_KIND = 'token' as const;

/** sha256 значения в hex (ключ дедупликации авто-захвата). */
export function secretFingerprint(value: string): string {
  return createHash('sha256').update(value, 'utf-8').digest('hex');
}

/** Имя авто-секрета: `auto-<8 hex от sha256(значение)>` (значения в имени нет). */
export function autoSecretName(fingerprint: string): string {
  return `${VAULT_AUTO_CAPTURE_NAME_PREFIX}${fingerprint.slice(0, 8)}`;
}

/** Запись создана слоем обфускации (а не человеком) — признак авто-секрета. */
export function isAutoCapturedSecret(meta: { createdBy: string | null }): boolean {
  return meta.createdBy === VAULT_AUTO_CAPTURE_CREATED_BY;
}

/**
 * Скоуп записи как адрес порта (`{ scope: 'instance' }` / `{ scope: 'project', projectId }`).
 *
 * Общий шов для обслуживания (TTL-чистка `security/vault-gc.ts`): метаданные
 * записи → адрес `VaultSecretRepository`. `null` — проектная запись без проекта
 * (данные невалидны: адресовать нечего).
 */
export function resolveAutoCaptureScopeRef(
  meta: { scope: VaultSecretScopeRef['scope']; projectId: string | null },
): VaultSecretScopeRef | null {
  if (meta.scope === 'instance') return { scope: 'instance', projectId: null };
  const projectId = (meta.projectId ?? '').trim();
  return projectId === '' ? null : { scope: 'project', projectId };
}

/** Адрес скоупа для отчёта/предупреждений (`instance` / `project:<id>`). */
export function autoCaptureScopeLabel(ref: VaultSecretScopeRef): string {
  return ref.scope === 'instance' ? 'instance' : `project:${(ref.projectId ?? '').trim()}`;
}

/**
 * Текст ошибки порта **без значения секрета**.
 *
 * Типизированные ошибки слоя секретов несут машинный код и текст только с
 * именем/id записи — их можно писать в лог. Прочие (ошибка драйвера БД, диска)
 * не проверены на отсутствие значения в тексте, поэтому в лог идёт только
 * класс ошибки.
 */
function _errorText(err: unknown): string {
  if (err instanceof VaultSecretStoreError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.name;
  return 'unknown';
}

/** Ссылка на запись vault (то, что пишется в `obfuscationRefs`). */
function _refOf(meta: VaultSecretMeta): ObfuscationSecretRef {
  return {
    scope: meta.scope,
    projectId: meta.scope === 'instance' ? null : (meta.projectId ?? ''),
    secretId: meta.id,
  };
}

export interface SecretAutoCaptureOptions {
  /** Порт секретов vault (PROP-145 шаг 1a). */
  secrets: VaultSecretRepository;
  /** Эффективная секция `security.obfuscation` (не задана — `off`). */
  config?: Partial<ObfuscationConfig> | null;
  /**
   * Журнал security-политик (`scope:'vault'`). Не задан — авто-секреты
   * создаются без записи в журнал (поведение слоя обфускации не меняется).
   */
  audit?: SecurityAuditRepository | null;
  /** Канал предупреждений (тесты). По умолчанию — логгер `GATEWAY`. */
  onWarn?: (message: string) => void;
}

/**
 * Авто-захват значений в vault (PROP-145 фаза 4b).
 *
 * Экземпляр живёт столько же, сколько оркестратор: настройка применяется при
 * старте (security-конфиг, инвариант 24 — runtime-тумблера нет).
 */
export class SecretAutoCapture {
  private readonly _secrets: VaultSecretRepository;
  private readonly _config: ObfuscationConfig;
  private readonly _audit: SecurityAuditRepository | null;
  private readonly _warn: (message: string) => void;

  constructor(options: SecretAutoCaptureOptions) {
    this._secrets = options.secrets;
    this._config = resolveObfuscationConfig(options.config);
    this._audit = options.audit ?? null;
    this._warn = options.onWarn ?? ((message: string) => warning('GATEWAY', message));
  }

  /** Режим авто-захвата (для отчёта doctor/диагностики). */
  get mode(): ObfuscationConfig['autoCapture'] {
    return this._config.autoCapture;
  }

  /**
   * Создать/переиспользовать авто-секреты для задетектированных значений.
   *
   * Возвращает соответствие «значение → ссылка» **только** для успешно
   * созданных/найденных записей: для остальных значение остаётся в legacy-карте
   * обфускации (вызывающий код ничего не меняет).
   */
  async captureForSession(
    session: Session,
    values: readonly string[],
  ): Promise<Map<string, ObfuscationSecretRef>> {
    const result = new Map<string, ObfuscationSecretRef>();
    if (values.length === 0) return result;

    const scopeRef = this._scopeForSession(session);
    if (!scopeRef) return result;
    const scopeLabel = autoCaptureScopeLabel(scopeRef);

    let metas: VaultSecretMeta[];
    try {
      metas = await this._secrets.list(scopeRef);
    } catch (err) {
      this._warn(`Авто-захват: не удалось прочитать секреты скоупа ${scopeLabel}: ${_errorText(err)}`);
      return result;
    }

    const autoMetas = metas.filter(isAutoCapturedSecret);
    const limit = this._config.autoCaptureLimitPerScope;
    let autoCount = autoMetas.length;

    for (const value of values) {
      if (typeof value !== 'string' || value.trim() === '') continue;
      const fingerprint = secretFingerprint(value);

      // Дедуп: та же запись по хешу значения (объём скоупа небольшой — PROP-145).
      const existing = autoMetas.find((meta) => meta.kindSpec?.fingerprint === fingerprint);
      if (existing) {
        result.set(value, _refOf(existing));
        continue;
      }

      if (autoCount >= limit) {
        // Значения в предупреждении нет — только скоуп и лимит.
        this._warn(
          `Авто-захват: лимит авто-секретов в скоупе ${scopeLabel} (${limit}) достигнут — `
            + 'значение остаётся в карте обфускации',
        );
        continue;
      }

      const created = await this._createAutoSecret(scopeRef, fingerprint, value);
      if (!created) continue;
      autoMetas.push(created);
      autoCount += 1;
      result.set(value, _refOf(created));
    }

    return result;
  }

  /**
   * Скоуп авто-захвата по режиму и сессии. `null` — создавать не разрешено
   * (`off`, либо `project` у сессии без проекта).
   */
  private _scopeForSession(session: Session): VaultSecretScopeRef | null {
    if (this._config.autoCapture === 'instance') {
      return { scope: 'instance', projectId: null };
    }
    if (this._config.autoCapture === 'project') {
      const projectId = (session.projectId ?? '').trim();
      return projectId === '' ? null : { scope: 'project', projectId };
    }
    return null;
  }

  /**
   * Создание записи. `null` — создать не удалось (ошибка порта/имя занято):
   * ход не ломается, значение остаётся в legacy-карте.
   */
  private async _createAutoSecret(
    scopeRef: VaultSecretScopeRef,
    fingerprint: string,
    value: string,
  ): Promise<VaultSecretMeta | null> {
    const scopeLabel = autoCaptureScopeLabel(scopeRef);
    const name = autoSecretName(fingerprint);
    try {
      const meta = await this._secrets.create({
        name,
        scope: scopeRef.scope,
        ...(scopeRef.scope === 'project' ? { projectId: scopeRef.projectId } : {}),
        kind: AUTO_CAPTURE_KIND,
        value,
        description: VAULT_AUTO_CAPTURE_DESCRIPTION,
        createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
        kindSpec: { fingerprint },
      });
      await this._recordCreate(meta);
      return meta;
    } catch (err) {
      // Имя занято: при совпадении хеша — переиспользуем найденную запись
      // (например, `fingerprint` потерян ручной правкой метаданных).
      if (err instanceof VaultSecretStoreError && err.code === 'duplicate_name') {
        const byName = await this._findByName(scopeRef, name);
        if (byName && byName.kindSpec?.fingerprint === fingerprint) return byName;
      }
      this._warn(`Авто-захват: не удалось создать авто-секрет в скоупе ${scopeLabel}: ${_errorText(err)}`);
      return null;
    }
  }

  /** Запись по имени в скоупе (best-effort, ошибка чтения — `null`). */
  private async _findByName(
    scopeRef: VaultSecretScopeRef,
    name: string,
  ): Promise<VaultSecretMeta | null> {
    try {
      return await this._secrets.findByName(scopeRef, name);
    } catch {
      return null;
    }
  }

  /**
   * Журнал `scope:'vault'`/`action:'create'` (ADR-036: создание секрета без
   * человека обязано быть атрибутировано). Значения в записи нет; ошибка
   * журнала не отменяет уже созданную запись.
   */
  private async _recordCreate(meta: VaultSecretMeta): Promise<void> {
    if (!this._audit) return;
    const entry: SecurityAuditEntry = {
      id: `sa_${generateId()}`,
      ts: nowISO(),
      actor: VAULT_AUTO_CAPTURE_CREATED_BY,
      scope: 'vault',
      action: 'create',
      source: 'runtime',
      before: null,
      after: {
        id: meta.id,
        name: meta.name,
        scope: meta.scope,
        projectId: meta.projectId,
        createdBy: meta.createdBy,
      },
      version: 1,
    };
    try {
      await this._audit.append(entry);
    } catch (err) {
      this._warn(`Авто-захват: запись в журнал не добавлена: ${_errorText(err)}`);
    }
  }
}
