/**
 * PG-реализация порта **секретов (vault)** — PROP-145 шаг 1b (ADR-096 — домен
 * работает только через порты; ADR-097 — драйвер слоя хранения).
 *
 * Таблица `vault_secrets` (миграция 041): одна строка на секрет, **скоуп входит
 * в ключ** — `(scope_kind, scope_id, id)`, имя уникально в скоупе
 * (`UNIQUE (scope_kind, scope_id, name)`), `'instance'`-скоуп имеет пустой
 * `scope_id`. Шардинга по таблицам нет: разделение строк бесплатно, а
 * retention/аудит — общие (прецедент — `external_credentials`).
 *
 * **Криптография не дублируется.** Драйвер не реализует шифрование:
 * `resolveMasterKey`, `encryptSecret`/`decryptSecret`, `crypto.decodeMasterKey`
 * грузятся ленивым `import('@itphx/synth-core')` (как у внешних доступов —
 * `ports/external-credentials.ts`). В БД лежит готовый материал `enc:v1:…` либо
 * необратимый `hash:sha256:…`; plaintext появляется только в памяти на момент
 * подстановки (`reveal`).
 *
 * **Правила модели — из общих хелперов core** (`storage/vault-secret-store.ts`),
 * чтобы файловая, in-memory и SQL-реализации не расходились:
 * `validateVaultMaterial` (согласованность `kind` и материала),
 * `validateVaultPlainValue` (правила plaintext-значения по виду — `text`/`kv`,
 * ADR-151),
 * `validateVaultDescription` (нормализация и лимит описания — PROP-145 шаг 2c),
 * `assertVaultPatchMutable` (`kind`/скоуп неизменяемы), `resolveVaultScopeRef`
 * (instance ⇒ без проекта, project ⇒ проект обязателен), `sortSecrets`/
 * `sortSecretsAcrossScopes`/`matchesVaultFilter` (порядок в скоупе и между
 * скоупами — `listRawAll` для ротации/doctor — и фильтр выборки), `cloneSecret`
 * (копия записи наружу), `planFieldRotation`/`constantTimeStringEqual`/`mapCryptoError`
 * (ротация мастер-ключа и `verify` без раскрытия значения).
 *
 * Семантика повторяет файловую реализацию: наружу — только `VaultSecretMeta`
 * (значения нет, есть маска), `hash_not_revealable` на `reveal`, `not_found` на
 * неизвестный id (в тексте только id), `duplicate_name` на занятое имя,
 * `project_required`/`scope_mismatch` на некорректный скоуп, `decrypt_failed`
 * на нерасшифровываемый материал (preflight ротации — **до** записи).
 */

import type {
  CreateVaultSecretInput,
  RotateVaultSecretsKeyResult,
  StorageContext,
  UpdateVaultSecretInput,
  VaultSecretFilter,
  VaultSecretRepository,
} from '@itphx/synth-core';
import type {
  VaultSecret,
  VaultSecretKindSpec,
  VaultSecretMeta,
  VaultSecretScope,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import {
  buildVaultHashMaterial,
  cloneVaultKindSpec,
  generateId,
  hasVaultMaterial,
  isVaultHashMaterial,
  normalizeVaultDescription,
  nowISO,
  toVaultSecretMeta,
  VAULT_SECRET_ID_PREFIX,
  VAULT_SECRET_KINDS,
  verifyVaultHashMaterial,
} from '@itphx/synth-shared';
import { jsonbParam } from '../json-param.js';
import type { PostgresConnection, PostgresExecutor } from '../pool.js';
import type { PortDeps } from './deps.js';
import { isUniqueViolation, loadCore, toIso, toIsoRequired } from './events-core.js';

/** Ленивая загрузка core (крипто-хелперы, доменные ошибки, общие правила vault). */
type CoreModule = typeof import('@itphx/synth-core');

/**
 * Строка таблицы `vault_secrets` (миграция 041). Даты приходят как `Date`
 * (`timestamptz` через `pg`) либо строкой — маппер принимает обе формы.
 */
export interface VaultSecretRow {
  scope_kind: string;
  scope_id: string;
  id: string;
  name: string;
  /** PROP-145 (шаг 2c): необязательное описание (миграция 042). */
  description: string | null;
  kind: string;
  /**
   * Материал либо `NULL` — запись создана без значения (`pending`, ADR-151,
   * миграция 047 сняла `NOT NULL`).
   */
  material: string | null;
  refresh_enc: string | null;
  kind_spec: unknown;
  expires_at: Date | string | null;
  /** ADR-151: момент отзыва (миграция 047); `NULL` — записи не отзывали. */
  revoked_at: Date | string | null;
  rotated_at: Date | string | null;
  last_used_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/**
 * Колонки скоупа для записи (PROP-145): `instance` → **пустой** `scope_id`
 * (так ключ выглядит в БД), `project` → `projectId`.
 */
export function vaultScopeColumns(secret: Pick<VaultSecret, 'scope' | 'projectId'>): {
  scopeKind: VaultSecretScope;
  scopeId: string;
} {
  return {
    scopeKind: secret.scope,
    scopeId: secret.scope === 'instance' ? '' : (secret.projectId ?? '').trim(),
  };
}

/** `kind_spec` из `jsonb` — только известные поля (значения секрета в спеке нет). */
function toKindSpec(value: unknown): VaultSecretKindSpec | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  return cloneVaultKindSpec(value as VaultSecretKindSpec);
}

/**
 * Строка БД → доменная запись (полная форма, **с материалом**; наружу отдаётся
 * только `VaultSecretMeta`). Опциональные поля добавляются при наличии значения
 * (`undefined`, а не `null`) — паритет с файловой реализацией.
 */
export function rowToVaultSecret(row: VaultSecretRow): VaultSecret {
  const scope: VaultSecretScope = row.scope_kind === 'instance' ? 'instance' : 'project';
  const kindSpec = toKindSpec(row.kind_spec);
  const secret: VaultSecret = {
    id: row.id,
    name: row.name,
    scope,
    // `scope_id` — ключ хранения, а не `projectId`: у instance он пустой.
    projectId: scope === 'instance' ? null : row.scope_id,
    kind: row.kind as VaultSecret['kind'],
    createdBy: row.created_by,
    createdAt: toIsoRequired(row.created_at),
    updatedAt: toIsoRequired(row.updated_at),
  };
  // ADR-151: `NULL` в `material` — «значения ещё нет» (`pending`): поля нет, как
  // и у файловой/in-memory реализаций (паритет наружу: маска пуста, `mask:''`).
  if (row.material !== null && row.material !== undefined) {
    secret.material = row.material;
  }
  if (row.refresh_enc !== null && row.refresh_enc !== undefined) {
    secret.refreshEnc = row.refresh_enc;
  }
  // `NULL` → поля нет (паритет с файловой и in-memory реализациями, где
  // описание просто отсутствует; пустое описание не хранится — нормализация).
  const description = normalizeVaultDescription(row.description);
  if (description !== undefined) secret.description = description;
  if (kindSpec !== undefined) secret.kindSpec = kindSpec;
  const expiresAt = toIso(row.expires_at);
  if (expiresAt !== undefined) secret.expiresAt = expiresAt;
  const revokedAt = toIso(row.revoked_at);
  if (revokedAt !== undefined) secret.revokedAt = revokedAt;
  const rotatedAt = toIso(row.rotated_at);
  if (rotatedAt !== undefined) secret.rotatedAt = rotatedAt;
  const lastUsedAt = toIso(row.last_used_at);
  if (lastUsedAt !== undefined) secret.lastUsedAt = lastUsedAt;
  return secret;
}

/**
 * Доменная запись → строка БД (обратный маппер). Нужен и для записи, и для
 * проверки, что схема-маппинг не теряет поля (`vault-secrets.test.ts`).
 */
export function vaultSecretToRow(secret: VaultSecret): VaultSecretRow {
  const { scopeKind, scopeId } = vaultScopeColumns(secret);
  return {
    scope_kind: scopeKind,
    scope_id: scopeId,
    id: secret.id,
    name: secret.name,
    description: secret.description ?? null,
    kind: secret.kind,
    material: secret.material ?? null,
    refresh_enc: secret.refreshEnc ?? null,
    kind_spec: secret.kindSpec ?? null,
    expires_at: secret.expiresAt ?? null,
    revoked_at: secret.revokedAt ?? null,
    rotated_at: secret.rotatedAt ?? null,
    last_used_at: secret.lastUsedAt ?? null,
    created_by: secret.createdBy,
    created_at: secret.createdAt,
    updated_at: secret.updatedAt,
  };
}

/**
 * Строки **всех** скоупов → доменные записи (PROP-145 шаг 1c-1). Выделено в
 * чистую функцию, чтобы маппинг междоменной выдачи был покрыт без живой БД
 * (`vault-secrets.test.ts`); сортировка — общий хелпер core в `listRawAll`.
 */
export function rowsToVaultSecrets(rows: VaultSecretRow[]): VaultSecret[] {
  return rows.map((row) => rowToVaultSecret(row));
}

/** Колонки записи в порядке `INSERT` (единый список для всех запросов записи). */
const INSERT_COLUMNS = [
  'scope_kind',
  'scope_id',
  'id',
  'name',
  'description',
  'kind',
  'material',
  'refresh_enc',
  'kind_spec',
  'expires_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

/** Значение колонки для параметра запроса (`jsonb` сериализуется отдельно). */
function insertValue(row: VaultSecretRow, column: (typeof INSERT_COLUMNS)[number]): unknown {
  if (column === 'kind_spec') return jsonbParam(row.kind_spec);
  return row[column] ?? null;
}

/** Плейсхолдер параметра: `jsonb` требует явного приведения типа. */
function insertPlaceholder(column: (typeof INSERT_COLUMNS)[number], index: number): string {
  return column === 'kind_spec' ? `$${index}::jsonb` : `$${index}`;
}

/** Реализация порта `VaultSecretRepository` поверх таблицы `vault_secrets`. */
export class PostgresVaultSecretRepository implements VaultSecretRepository {
  private _masterKeyPromise?: Promise<{ core: CoreModule; key: Buffer }>;
  /** Поколение кэша мастер-ключа, при котором получен промис (PROP-145). */
  private _masterKeyGeneration = -1;

  constructor(private readonly _deps: PortDeps) {}

  private _db(): PostgresExecutor {
    return this._deps.connection;
  }

  private _conn(): PostgresConnection {
    return this._deps.connection;
  }

  /** Мастер-ключ core (ленивый импорт — криптография в драйвере не дублируется). */
  private async _masterKey(): Promise<{ core: CoreModule; key: Buffer }> {
    const core = await loadCore();
    // PROP-145: ротация мастер-ключа в этом же процессе сбрасывает
    // процесс-глобальный кэш — локальный кэш порта тогда устарел (иначе записи
    // после ротации шифровались бы старым ключом).
    const generation = core.masterKeyCacheGenerationValue();
    if (!this._masterKeyPromise || this._masterKeyGeneration !== generation) {
      this._masterKeyGeneration = generation;
      this._masterKeyPromise = core
        .resolveMasterKey({
          dataDir: this._deps.dataDir,
          secretKey: this._deps.secretKey,
          env: this._deps.env,
        })
        .then((result) => ({ core, key: result.key }))
        .catch((err: unknown) => {
          this._masterKeyPromise = undefined;
          throw core.mapCryptoError(err);
        });
    }
    return this._masterKeyPromise;
  }

  /** Скоуп записи в терминах колонок + модуль core (ошибки скоупа — коды порта). */
  private async _scope(ref: VaultSecretScopeRef): Promise<{
    core: CoreModule;
    scopeKind: VaultSecretScope;
    scopeId: string;
  }> {
    const core = await loadCore();
    const resolved = core.resolveVaultScopeRef(ref.scope, ref.projectId);
    const { scopeKind, scopeId } = vaultScopeColumns(resolved);
    return { core, scopeKind, scopeId };
  }

  // --- порт: чтение ---

  async list(ref: VaultSecretScopeRef, filter?: VaultSecretFilter): Promise<VaultSecretMeta[]> {
    const { core, scopeKind, scopeId } = await this._scope(ref);
    const rows = await this._db().query<VaultSecretRow>(
      `SELECT * FROM vault_secrets
        WHERE scope_kind = $1 AND scope_id = $2
        ORDER BY created_at ASC, id ASC`,
      [scopeKind, scopeId],
    );
    // Фильтр применяется общим хелпером (единый источник правил отбора для трёх
    // реализаций); SQL-условия не нужны — записей в скоупе немного.
    return core
      .sortSecrets(rows.map(rowToVaultSecret))
      .filter((secret) => core.matchesVaultFilter(secret, filter))
      .map((secret) => toVaultSecretMeta(secret));
  }

  async get(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const secret = await this._findRaw(ref, id);
    return secret ? toVaultSecretMeta(secret) : null;
  }

  async findByName(ref: VaultSecretScopeRef, name: string): Promise<VaultSecretMeta | null> {
    const wanted = name.trim();
    if (wanted === '') return null;
    const { scopeKind, scopeId } = await this._scope(ref);
    const rows = await this._db().query<VaultSecretRow>(
      'SELECT * FROM vault_secrets WHERE scope_kind = $1 AND scope_id = $2 AND name = $3',
      [scopeKind, scopeId, wanted],
    );
    const row = rows[0];
    return row ? toVaultSecretMeta(rowToVaultSecret(row)) : null;
  }

  async listRaw(ref: VaultSecretScopeRef): Promise<VaultSecret[]> {
    const { core, scopeKind, scopeId } = await this._scope(ref);
    const rows = await this._db().query<VaultSecretRow>(
      `SELECT * FROM vault_secrets
        WHERE scope_kind = $1 AND scope_id = $2
        ORDER BY created_at ASC, id ASC`,
      [scopeKind, scopeId],
    );
    return core.sortSecrets(rows.map(rowToVaultSecret)).map((secret) => core.cloneSecret(secret));
  }

  /**
   * Сырые записи **всех** скоупов (PROP-145 шаг 1c-1): preflight ротации ключа
   * и `synth doctor` (ADR-091). Один запрос без `WHERE` — разделение по скоупам
   * идёт в памяти (`sortSecretsAcrossScopes` — тот же порядок, что у файловой и
   * in-memory реализаций).
   */
  async listRawAll(): Promise<VaultSecret[]> {
    const core = await loadCore();
    const rows = await this._allRows();
    return core
      .sortSecretsAcrossScopes(rowsToVaultSecrets(rows))
      .map((secret) => core.cloneSecret(secret));
  }

  // --- порт: запись ---

  async create(input: CreateVaultSecretInput): Promise<VaultSecretMeta> {
    const { core, scopeKind, scopeId } = await this._scope({
      scope: input.scope,
      projectId: input.projectId ?? null,
    });
    const name = (input.name ?? '').trim();
    if (name === '') {
      throw new core.VaultSecretStoreError('invalid', 'Имя секрета обязательно');
    }
    if (!VAULT_SECRET_KINDS.includes(input.kind)) {
      throw new core.VaultSecretStoreError(
        'invalid',
        `Неизвестный вид секрета: ${String(input.kind)}`,
      );
    }

    const id = input.id?.trim() || `${VAULT_SECRET_ID_PREFIX}${generateId()}`;
    // Ключ нужен только для шифрования: hash-материал, перенос готового
    // материала и создание без значения (`pending`, ADR-151) не должны
    // создавать `master.key`.
    const material = await this._buildMaterial(core, input);
    const refreshEnc =
      input.refreshValue !== undefined && input.refreshValue !== ''
        ? core.encryptSecret(input.refreshValue, (await this._masterKey()).key)
        : null;
    const kindSpec = cloneVaultKindSpec(input.kindSpec);
    const now = nowISO();
    // PROP-145 (шаг 2c): описание — необязательные метаданные записи.
    const description = core.validateVaultDescription(input.description);
    const secret: VaultSecret = {
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      scope: scopeKind,
      projectId: scopeKind === 'instance' ? null : scopeId,
      kind: input.kind,
      // ADR-151: материала может не быть — тогда в строке `material IS NULL`
      // (`pending`, миграция 047).
      ...(material !== undefined ? { material } : {}),
      ...(refreshEnc !== null ? { refreshEnc } : {}),
      ...(kindSpec !== undefined ? { kindSpec } : {}),
      ...(input.expiresAt !== undefined && input.expiresAt !== ''
        ? { expiresAt: input.expiresAt }
        : {}),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };

    const row = vaultSecretToRow(secret);
    const placeholders = INSERT_COLUMNS.map((column, index) =>
      insertPlaceholder(column, index + 1),
    );
    try {
      await this._db().query(
        `INSERT INTO vault_secrets (${INSERT_COLUMNS.join(', ')})
         VALUES (${placeholders.join(', ')})`,
        INSERT_COLUMNS.map((column) => insertValue(row, column)),
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Два ограничения таблицы: имя в скоупе и id в скоупе — различаем
        // запросом (сообщения обязаны быть точными, PROP-145).
        const existing = await this._db().query<{ id: string }>(
          'SELECT id FROM vault_secrets WHERE scope_kind = $1 AND scope_id = $2 AND name = $3',
          [scopeKind, scopeId, name],
        );
        if (existing.length > 0) {
          throw new core.VaultSecretStoreError(
            'duplicate_name',
            `Секрет с именем ${name} уже есть в этом скоупе`,
          );
        }
        throw new core.VaultSecretStoreError('invalid', `Секрет с id ${id} уже существует`);
      }
      throw err;
    }
    return toVaultSecretMeta(secret);
  }

  async update(
    ref: VaultSecretScopeRef,
    id: string,
    patch: UpdateVaultSecretInput,
  ): Promise<VaultSecretMeta | null> {
    const { core, scopeKind, scopeId } = await this._scope(ref);
    core.assertVaultPatchMutable(patch);

    const rows = await this._db().query<VaultSecretRow>(
      'SELECT * FROM vault_secrets WHERE scope_kind = $1 AND scope_id = $2 AND id = $3',
      [scopeKind, scopeId, id],
    );
    const row = rows[0];
    if (!row) return null;
    const secret = rowToVaultSecret(row);

    // Параметры: $1..$3 — ключ записи, дальше — изменяемые колонки.
    const params: unknown[] = [scopeKind, scopeId, id];
    const sets: string[] = [];
    const set = (column: string, value: unknown, cast?: string): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}${cast ?? ''}`);
    };

    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') {
        throw new core.VaultSecretStoreError('invalid', 'Имя секрета не может быть пустым');
      }
      set('name', name);
    }

    if (patch.material !== undefined) {
      set('material', core.validateVaultMaterial(secret.kind, patch.material));
      set('rotated_at', nowISO());
    } else if (patch.value !== undefined) {
      // Пустое значение и правила вида `text`/`kv` — общая проверка core (ADR-151).
      core.validateVaultPlainValue(secret.kind, patch.value);
      const material =
        secret.kind === 'hash'
          ? buildVaultHashMaterial(patch.value)
          : core.encryptSecret(patch.value, (await this._masterKey()).key);
      set('material', material);
      set('rotated_at', nowISO());
    }

    if (patch.refreshValue !== undefined) {
      set(
        'refresh_enc',
        patch.refreshValue === ''
          ? null
          : core.encryptSecret(patch.refreshValue, (await this._masterKey()).key),
      );
    }
    if (patch.kindSpec !== undefined) {
      set('kind_spec', jsonbParam(cloneVaultKindSpec(patch.kindSpec)), '::jsonb');
    }
    if (patch.description !== undefined) {
      // Пустая строка — удалить описание (PROP-145, шаг 2c); длина — общим
      // хелпером core (то же сообщение/код, что у файловой и in-memory).
      set('description', core.validateVaultDescription(patch.description) ?? null);
    }
    if (patch.expiresAt !== undefined) {
      set('expires_at', patch.expiresAt === '' ? null : patch.expiresAt);
    }

    // Нечего менять — возвращаем текущее состояние (паритет с файловой: без
    // лишней записи и без сдвига `updatedAt`).
    if (sets.length === 0) return toVaultSecretMeta(secret);
    set('updated_at', nowISO());

    try {
      const updated = await this._db().query<VaultSecretRow>(
        `UPDATE vault_secrets SET ${sets.join(', ')}
          WHERE scope_kind = $1 AND scope_id = $2 AND id = $3
          RETURNING *`,
        params,
      );
      const next = updated[0];
      return next ? toVaultSecretMeta(rowToVaultSecret(next)) : null;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new core.VaultSecretStoreError(
          'duplicate_name',
          `Секрет с именем ${(patch.name ?? '').trim()} уже есть в этом скоупе`,
        );
      }
      throw err;
    }
  }

  async remove(ref: VaultSecretScopeRef, id: string): Promise<boolean> {
    const { scopeKind, scopeId } = await this._scope(ref);
    const rows = await this._db().query<{ id: string }>(
      'DELETE FROM vault_secrets WHERE scope_kind = $1 AND scope_id = $2 AND id = $3 RETURNING id',
      [scopeKind, scopeId, id],
    );
    return rows.length > 0;
  }

  /**
   * Отзыв записи (ADR-151): `COALESCE` сохраняет первый момент отзыва (повторный
   * вызов идемпотентен), материал не трогается — `restore` вернёт запись в строй.
   */
  async revoke(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const { scopeKind, scopeId } = await this._scope(ref);
    const now = nowISO();
    const updated = await this._db().query<VaultSecretRow>(
      `UPDATE vault_secrets SET revoked_at = COALESCE(revoked_at, $4), updated_at = $4
        WHERE scope_kind = $1 AND scope_id = $2 AND id = $3
        RETURNING *`,
      [scopeKind, scopeId, id, now],
    );
    const row = updated[0];
    return row ? toVaultSecretMeta(rowToVaultSecret(row)) : null;
  }

  /** Возврат отозванной записи в строй: `revoked_at = NULL`. */
  async restore(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const { scopeKind, scopeId } = await this._scope(ref);
    const updated = await this._db().query<VaultSecretRow>(
      `UPDATE vault_secrets SET revoked_at = NULL, updated_at = $4
        WHERE scope_kind = $1 AND scope_id = $2 AND id = $3
        RETURNING *`,
      [scopeKind, scopeId, id, nowISO()],
    );
    const row = updated[0];
    return row ? toVaultSecretMeta(rowToVaultSecret(row)) : null;
  }

  async touch(ref: VaultSecretScopeRef, id: string): Promise<void> {
    const { scopeKind, scopeId } = await this._scope(ref);
    await this._db().query(
      'UPDATE vault_secrets SET last_used_at = $4 WHERE scope_kind = $1 AND scope_id = $2 AND id = $3',
      [scopeKind, scopeId, id, nowISO()],
    );
  }

  // --- порт: значение (только потребителю) ---

  async reveal(ref: VaultSecretScopeRef, id: string): Promise<string> {
    const { core } = await this._scope(ref);
    const secret = await this._requireRaw(ref, id);
    // ADR-151: у `pending`-записи нечего раскрывать, у отозванной — запрещено.
    this._assertUsable(core, secret);
    const material = secret.material as string;
    if (secret.kind === 'hash' || isVaultHashMaterial(material)) {
      // PROP-145: у hash-материала нет обратного преобразования — только verify.
      throw new core.VaultSecretStoreError(
        'hash_not_revealable',
        `Секрет ${secret.name} неизвлекаем: kind=hash`,
      );
    }
    try {
      return core.isEncrypted(material)
        ? core.decryptSecret(material, (await this._masterKey()).key)
        : material;
    } catch (err) {
      throw core.mapCryptoError(err);
    }
  }

  async revealRefresh(ref: VaultSecretScopeRef, id: string): Promise<string | null> {
    const { core } = await this._scope(ref);
    const secret = await this._requireRaw(ref, id);
    if (secret.refreshEnc === undefined || secret.refreshEnc === '') return null;
    try {
      return core.isEncrypted(secret.refreshEnc)
        ? core.decryptSecret(secret.refreshEnc, (await this._masterKey()).key)
        : secret.refreshEnc;
    } catch (err) {
      throw core.mapCryptoError(err);
    }
  }

  async verify(ref: VaultSecretScopeRef, id: string, plaintext: string): Promise<boolean> {
    const { core } = await this._scope(ref);
    const secret = await this._findRaw(ref, id);
    // Fail-closed: неизвестный id и запись без материала (`pending`, ADR-151) —
    // «не подтверждено», без исключения.
    if (!secret) return false;
    if (!hasVaultMaterial(secret.material)) return false;
    const material = secret.material as string;
    if (secret.kind === 'hash' || isVaultHashMaterial(material)) {
      return verifyVaultHashMaterial(material, plaintext);
    }
    let value: string;
    try {
      value = core.isEncrypted(material)
        ? core.decryptSecret(material, (await this._masterKey()).key)
        : material;
    } catch {
      return false;
    }
    return core.constantTimeStringEqual(value, plaintext);
  }

  // --- порт: ротация мастер-ключа ---

  /**
   * Ротация мастер-ключа (one-shot, PROP-145): **preflight** по всем строкам
   * (каждый материал расшифровывается новым либо старым ключом; иначе
   * `decrypt_failed` и ничего не записывается), затем перешифровка
   * `material`/`refresh_enc` одной транзакцией. Записи `kind: 'hash'` не
   * ротируются (нужен перевыпуск) — `skipped`; уже перешифрованные — тоже
   * `skipped`. После успеха экземпляр работает новым ключом.
   *
   * Preflight — отдельным (read-only) запросом, а не внутри транзакции
   * обновления: `withTransaction` оборачивает ошибку callback'а в ошибку
   * драйвера, и типизированный код `decrypt_failed` потерялся бы. Откат в любом
   * случае эквивалентен «ни одной записи» — обновления начинаются только после
   * успешного preflight.
   */
  async rotateMasterKey(oldKey: string, newKey: string): Promise<RotateVaultSecretsKeyResult> {
    const core = await loadCore();
    const oldK = this._decodeKey(core, oldKey);
    const newK = this._decodeKey(core, newKey);

    const rows = await this._allRows();
    const plans: Array<{
      scopeKind: string;
      scopeId: string;
      id: string;
      material: string;
      refreshEnc: string | null;
    }> = [];
    const failures = new Set<string>();
    let rotated = 0;
    let skipped = 0;

    for (const row of rows) {
      const secret = rowToVaultSecret(row);
      // ADR-151: у `pending`-записи материала нет — перешифровывать нечего.
      if (!hasVaultMaterial(secret.material)) {
        skipped += 1;
        continue;
      }
      const currentMaterial = secret.material as string;
      if (secret.kind === 'hash' || isVaultHashMaterial(currentMaterial)) {
        skipped += 1;
        continue;
      }
      const material = core.planFieldRotation(currentMaterial, oldK, newK);
      if (material === null) {
        failures.add(secret.id);
        continue;
      }
      let nextMaterial = currentMaterial;
      let recordChanged = material.kind !== 'unchanged';
      if (recordChanged) nextMaterial = material.value;

      let nextRefresh = secret.refreshEnc ?? null;
      if (nextRefresh !== null && nextRefresh !== '') {
        const refresh = core.planFieldRotation(nextRefresh, oldK, newK);
        if (refresh === null) {
          failures.add(secret.id);
          continue;
        }
        if (refresh.kind !== 'unchanged') {
          nextRefresh = refresh.value;
          recordChanged = true;
        }
      }

      if (recordChanged) {
        rotated += 1;
        plans.push({
          scopeKind: row.scope_kind,
          scopeId: row.scope_id,
          id: row.id,
          material: nextMaterial,
          refreshEnc: nextRefresh,
        });
      } else {
        skipped += 1;
      }
    }

    // Preflight не прошёл — ни одной записи (до транзакции обновления).
    if (failures.size > 0) {
      throw new core.VaultSecretStoreError(
        'decrypt_failed',
        `Не удалось расшифровать секреты (ни старым, ни новым ключом): ${[...failures].sort().join(', ')}`,
      );
    }

    if (plans.length > 0) {
      await this._conn().withTransaction(async (tx) => {
        for (const plan of plans) {
          await tx.query(
            `UPDATE vault_secrets SET material = $4, refresh_enc = $5
              WHERE scope_kind = $1 AND scope_id = $2 AND id = $3`,
            [plan.scopeKind, plan.scopeId, plan.id, plan.material, plan.refreshEnc],
          );
        }
      });
    }

    // Эффективный ключ экземпляра — новый (rotate CLI перезапишет `master.key`,
    // здесь приводим к тому же состоянию кэш процесса). Поколение обновляем
    // вместе с промисом: иначе следующее обращение отбросило бы пришпиленный
    // ключ в пользу глобального кэша (PROP-145).
    this._masterKeyGeneration = core.masterKeyCacheGenerationValue();
    this._masterKeyPromise = Promise.resolve({ core, key: newK });
    return { rotated, skipped };
  }

  // --- внутреннее ---

  /** Все строки таблицы (`listRawAll`/ротация): единый запрос и порядок. */
  private async _allRows(): Promise<VaultSecretRow[]> {
    return this._db().query<VaultSecretRow>(
      'SELECT * FROM vault_secrets ORDER BY scope_kind ASC, scope_id ASC, created_at ASC, id ASC',
    );
  }

  /** Сырая запись скоупа либо `null` (чужой скоуп не виден — fail-closed). */
  private async _findRaw(ref: VaultSecretScopeRef, id: string): Promise<VaultSecret | null> {
    const { scopeKind, scopeId } = await this._scope(ref);
    const rows = await this._db().query<VaultSecretRow>(
      'SELECT * FROM vault_secrets WHERE scope_kind = $1 AND scope_id = $2 AND id = $3',
      [scopeKind, scopeId, id],
    );
    const row = rows[0];
    return row ? rowToVaultSecret(row) : null;
  }

  /** Сырая запись либо `not_found` (в тексте — только id, без значения). */
  private async _requireRaw(ref: VaultSecretScopeRef, id: string): Promise<VaultSecret> {
    const secret = await this._findRaw(ref, id);
    if (!secret) {
      const core = await loadCore();
      throw new core.VaultSecretStoreError('not_found', `Секрет ${id} не найден`);
    }
    return secret;
  }

  /**
   * Материал записи можно использовать (ADR-151): не `pending` и не `revoked`.
   * Проверка до криптослоя — паритет с файловой и in-memory реализациями.
   */
  private _assertUsable(core: CoreModule, secret: VaultSecret): void {
    if (!hasVaultMaterial(secret.material)) {
      throw new core.VaultSecretStoreError(
        'not_initialized',
        `Секрет ${secret.name} создан без значения: впишите его (rotate) и повторите`,
      );
    }
    if (typeof secret.revokedAt === 'string' && secret.revokedAt.trim() !== '') {
      throw new core.VaultSecretStoreError(
        'revoked',
        `Секрет ${secret.name} отозван: верните его в строй (restore) и повторите`,
      );
    }
  }

  /**
   * Материал при создании: готовый (`material`) либо значение (`value`).
   * Ни того, ни другого — `undefined`: в строке `material IS NULL` (`pending`,
   * ADR-151).
   */
  private async _buildMaterial(
    core: CoreModule,
    input: CreateVaultSecretInput,
  ): Promise<string | undefined> {
    const material = input.material ?? '';
    if (material !== '') return core.validateVaultMaterial(input.kind, material);
    const value = input.value;
    if (value === undefined) return undefined;
    // Пустое значение и правила вида `text`/`kv` — общая проверка core (ADR-151).
    core.validateVaultPlainValue(input.kind, value);
    if (input.kind === 'hash') return buildVaultHashMaterial(value);
    return core.encryptSecret(value, (await this._masterKey()).key);
  }

  /** Материал ключа (base64 32 Б / hex 64) → 32-байтовый ключ. */
  private _decodeKey(core: CoreModule, material: string): Buffer {
    try {
      return core.crypto.decodeMasterKey(material);
    } catch (err) {
      throw core.mapCryptoError(err);
    }
  }
}

/** Часть `StorageContext`, которой владеет модуль секретов (vault). */
export type VaultSecretPorts = Pick<StorageContext, 'secrets'>;

/** Собрать порт секретов (`StorageContext.secrets`) поверх PostgreSQL. */
export function buildVaultSecretPorts(deps: PortDeps): VaultSecretPorts {
  return {
    secrets: new PostgresVaultSecretRepository(deps),
  };
}
