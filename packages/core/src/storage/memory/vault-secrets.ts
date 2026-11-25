/**
 * PROP-145 (шаг 1a): in-memory реализация порта секретов (vault).
 *
 * Герметичная реализация без модулей ФС — для тестов и режима
 * `storage.backend: 'memory'`. Семантика повторяет файловую
 * (`VaultSecretStore`): те же правила (уникальность имени в скоупе, неизменяемые
 * `kind`/`scope`, `hash` без `reveal`) и тот же маппер метаданных — контрактный
 * suite один на оба backend'а.
 *
 * Отличия от файловой реализации:
 * - раскладка — одна карта с ключом `(scope, scopeId, id)` (PROP-145 «Физическое
 *   хранение»), а не шард-файл на скоуп;
 * - ключ шифрования **эфемерный** (`randomBytes(32)`, на время жизни экземпляра,
 *   at-rest нет), поэтому `rotateMasterKey` перешифровывает материал с текущего
 *   ключа экземпляра на переданный новый (валидность материала ключей проверяется).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  VaultSecret,
  VaultSecretMeta,
  VaultSecretScope,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import {
  buildVaultHashMaterial,
  cloneVaultKindSpec,
  generateId,
  isVaultHashMaterial,
  nowISO,
  toVaultSecretMeta,
  VAULT_SECRET_ID_PREFIX,
  VAULT_SECRET_KINDS,
  verifyVaultHashMaterial,
} from '@itphx/synth-shared';
import {
  CryptoError,
  decodeMasterKey,
  decryptSecret,
  encryptSecret,
  isEncrypted,
} from '../../security/crypto.js';
import {
  VaultSecretStoreError,
  type CreateVaultSecretInput,
  type RotateVaultSecretsKeyResult,
  type UpdateVaultSecretInput,
  type VaultSecretFilter,
  type VaultSecretRepository,
} from '../ports/vault-secret-repository.js';
import {
  assertVaultPatchMutable,
  cloneSecret,
  matchesVaultFilter,
  resolveVaultScopeId,
  resolveVaultScopeRef,
  sortSecrets,
  sortSecretsAcrossScopes,
  validateVaultDescription,
  validateVaultMaterial,
} from '../vault-secret-store.js';

/** Ключ карты: `scope\u0000scopeId\u0000id` — ровно ключ порта (PROP-145). */
function mapKey(scope: VaultSecretScope, scopeId: string, id: string): string {
  return `${scope}\u0000${scopeId}\u0000${id}`;
}

/** Порт секретов поверх `Map` (семантика `VaultSecretStore`). */
export class MemoryVaultSecretRepository implements VaultSecretRepository {
  /** Эфемерный ключ шифрования: секрет живёт только в памяти процесса. */
  private _key: Buffer = randomBytes(32);
  private readonly _secrets = new Map<string, VaultSecret>();

  async list(ref: VaultSecretScopeRef, filter?: VaultSecretFilter): Promise<VaultSecretMeta[]> {
    return sortSecrets(this._scopeRecords(ref))
      .filter((secret) => matchesVaultFilter(secret, filter))
      .map((secret) => toVaultSecretMeta(secret));
  }

  async get(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const secret = this._findRaw(ref, id);
    return secret ? toVaultSecretMeta(secret) : null;
  }

  async findByName(ref: VaultSecretScopeRef, name: string): Promise<VaultSecretMeta | null> {
    const wanted = name.trim();
    if (wanted === '') return null;
    const secret = this._scopeRecords(ref).find((item) => item.name === wanted);
    return secret ? toVaultSecretMeta(secret) : null;
  }

  async create(input: CreateVaultSecretInput): Promise<VaultSecretMeta> {
    const scope = resolveVaultScopeRef(input.scope, input.projectId);
    const name = (input.name ?? '').trim();
    if (name === '') {
      throw new VaultSecretStoreError('invalid', 'Имя секрета обязательно');
    }
    if (!VAULT_SECRET_KINDS.includes(input.kind)) {
      throw new VaultSecretStoreError('invalid', `Неизвестный вид секрета: ${String(input.kind)}`);
    }
    const id = input.id?.trim() || `${VAULT_SECRET_ID_PREFIX}${generateId()}`;
    const scopeId = resolveVaultScopeId(scope);
    if (this._scopeRecords(scope).some((secret) => secret.name === name)) {
      throw new VaultSecretStoreError(
        'duplicate_name',
        `Секрет с именем ${name} уже есть в этом скоупе`,
      );
    }
    if (this._secrets.has(mapKey(scope.scope, scopeId, id))) {
      throw new VaultSecretStoreError('invalid', `Секрет с id ${id} уже существует`);
    }

    const now = nowISO();
    const kindSpec = cloneVaultKindSpec(input.kindSpec);
    // PROP-145 (шаг 2c): описание — необязательные метаданные (та же проверка
    // длины, что у файловой и SQL-реализаций).
    const description = validateVaultDescription(input.description);
    const secret: VaultSecret = {
      id,
      name,
      ...(description !== undefined ? { description } : {}),
      scope: scope.scope,
      projectId: scope.projectId,
      kind: input.kind,
      material: this._buildMaterial(input),
      ...(input.refreshValue !== undefined && input.refreshValue !== ''
        ? { refreshEnc: encryptSecret(input.refreshValue, this._key) }
        : {}),
      ...(kindSpec !== undefined ? { kindSpec } : {}),
      ...(input.expiresAt !== undefined && input.expiresAt !== ''
        ? { expiresAt: input.expiresAt }
        : {}),
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    this._secrets.set(mapKey(scope.scope, scopeId, id), secret);
    return toVaultSecretMeta(secret);
  }

  async update(
    ref: VaultSecretScopeRef,
    id: string,
    patch: UpdateVaultSecretInput,
  ): Promise<VaultSecretMeta | null> {
    assertVaultPatchMutable(patch);
    const secret = this._findRaw(ref, id);
    if (!secret) return null;
    const scopeId = resolveVaultScopeId(ref);

    let changed = false;
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (name === '') {
        throw new VaultSecretStoreError('invalid', 'Имя секрета не может быть пустым');
      }
      if (this._scopeRecords(ref).some((item) => item.id !== id && item.name === name)) {
        throw new VaultSecretStoreError(
          'duplicate_name',
          `Секрет с именем ${name} уже есть в этом скоупе`,
        );
      }
      secret.name = name;
      changed = true;
    }

    if (patch.material !== undefined) {
      secret.material = validateVaultMaterial(secret.kind, patch.material);
      secret.rotatedAt = nowISO();
      changed = true;
    } else if (patch.value !== undefined) {
      if (patch.value === '') {
        throw new VaultSecretStoreError('invalid', 'Значение секрета не может быть пустым');
      }
      secret.material =
        secret.kind === 'hash'
          ? buildVaultHashMaterial(patch.value)
          : encryptSecret(patch.value, this._key);
      secret.rotatedAt = nowISO();
      changed = true;
    }

    if (patch.refreshValue !== undefined) {
      if (patch.refreshValue === '') delete secret.refreshEnc;
      else secret.refreshEnc = encryptSecret(patch.refreshValue, this._key);
      changed = true;
    }
    if (patch.kindSpec !== undefined) {
      secret.kindSpec = cloneVaultKindSpec(patch.kindSpec);
      changed = true;
    }
    if (patch.description !== undefined) {
      // Пустая строка — удалить описание (PROP-145, шаг 2c).
      const description = validateVaultDescription(patch.description);
      if (description === undefined) delete secret.description;
      else secret.description = description;
      changed = true;
    }
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === '') delete secret.expiresAt;
      else secret.expiresAt = patch.expiresAt;
      changed = true;
    }

    if (!changed) return toVaultSecretMeta(secret);
    secret.updatedAt = nowISO();
    this._secrets.set(mapKey(ref.scope, scopeId, id), secret);
    return toVaultSecretMeta(secret);
  }

  async remove(ref: VaultSecretScopeRef, id: string): Promise<boolean> {
    const scopeId = resolveVaultScopeId(ref);
    return this._secrets.delete(mapKey(ref.scope, scopeId, id));
  }

  async reveal(ref: VaultSecretScopeRef, id: string): Promise<string> {
    const secret = this._requireRaw(ref, id);
    if (secret.kind === 'hash' || isVaultHashMaterial(secret.material)) {
      throw new VaultSecretStoreError(
        'hash_not_revealable',
        `Секрет ${secret.name} неизвлекаем: kind=hash`,
      );
    }
    try {
      return isEncrypted(secret.material)
        ? decryptSecret(secret.material, this._key)
        : secret.material;
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  async revealRefresh(ref: VaultSecretScopeRef, id: string): Promise<string | null> {
    const secret = this._requireRaw(ref, id);
    if (secret.refreshEnc === undefined || secret.refreshEnc === '') return null;
    try {
      return isEncrypted(secret.refreshEnc)
        ? decryptSecret(secret.refreshEnc, this._key)
        : secret.refreshEnc;
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  async verify(ref: VaultSecretScopeRef, id: string, plaintext: string): Promise<boolean> {
    const secret = this._findRaw(ref, id);
    if (!secret) return false;
    if (secret.kind === 'hash' || isVaultHashMaterial(secret.material)) {
      return verifyVaultHashMaterial(secret.material, plaintext);
    }
    let value: string;
    try {
      value = isEncrypted(secret.material)
        ? decryptSecret(secret.material, this._key)
        : secret.material;
    } catch {
      return false;
    }
    const left = Buffer.from(value, 'utf-8');
    const right = Buffer.from(plaintext, 'utf-8');
    return left.length === right.length && timingSafeEqual(left, right);
  }

  async touch(ref: VaultSecretScopeRef, id: string): Promise<void> {
    const secret = this._findRaw(ref, id);
    if (!secret) return;
    secret.lastUsedAt = nowISO();
  }

  async listRaw(ref: VaultSecretScopeRef): Promise<VaultSecret[]> {
    return sortSecrets(this._scopeRecords(ref)).map((secret) => cloneSecret(secret));
  }

  /**
   * Сырые записи **всех** скоупов (PROP-145 шаг 1c-1): карта уже держит все
   * записи, скоуп — часть ключа. Зеркалит файловую реализацию (`listRawAll`):
   * тот же порядок (`sortSecretsAcrossScopes`) и такие же копии записей.
   */
  async listRawAll(): Promise<VaultSecret[]> {
    return sortSecretsAcrossScopes([...this._secrets.values()]).map((secret) =>
      cloneSecret(secret),
    );
  }

  /**
   * Ротация: материал перешифровывается с текущего (эфемерного) ключа экземпляра
   * на переданный новый — после вызова экземпляр работает новым ключом. Записи
   * `kind: 'hash'` и уже перешифрованные — `skipped` (PROP-145: hash нужен
   * перевыпуск, а не ротация).
   */
  async rotateMasterKey(oldKey: string, newKey: string): Promise<RotateVaultSecretsKeyResult> {
    // Материалы ключей валидируются так же, как у файловой реализации
    // (`resolveMasterKey`: base64 32 Б либо hex 64).
    this._decodeKey(oldKey);
    const newK = this._decodeKey(newKey);

    let rotated = 0;
    let skipped = 0;
    let changed = false;

    for (const secret of this._secrets.values()) {
      if (secret.kind === 'hash' || isVaultHashMaterial(secret.material)) {
        skipped += 1;
        continue;
      }
      let recordChanged = false;
      if (isEncrypted(secret.material)) {
        try {
          decryptSecret(secret.material, newK);
          // Уже перешифрован новым ключом — не трогаем.
        } catch {
          secret.material = encryptSecret(decryptSecret(secret.material, this._key), newK);
          recordChanged = true;
        }
      } else {
        secret.material = encryptSecret(secret.material, newK);
        recordChanged = true;
      }
      if (
        secret.refreshEnc !== undefined &&
        secret.refreshEnc !== '' &&
        isEncrypted(secret.refreshEnc)
      ) {
        try {
          decryptSecret(secret.refreshEnc, newK);
        } catch {
          secret.refreshEnc = encryptSecret(decryptSecret(secret.refreshEnc, this._key), newK);
          recordChanged = true;
        }
      }
      if (recordChanged) {
        rotated += 1;
        changed = true;
      } else {
        skipped += 1;
      }
    }

    if (changed) this._key = newK;
    return { rotated, skipped };
  }

  // --- внутреннее ---

  /** Материал ключа (base64/hex) → 32-байтовый ключ (`decodeMasterKey`). */
  private _decodeKey(material: string): Buffer {
    try {
      return decodeMasterKey(material);
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  /** Записи скоупа (ключ карты — `(scope, scopeId, id)`). */
  private _scopeRecords(ref: VaultSecretScopeRef): VaultSecret[] {
    const prefix = `${ref.scope}\u0000${resolveVaultScopeId(ref)}\u0000`;
    const result: VaultSecret[] = [];
    for (const [key, secret] of this._secrets) {
      if (key.startsWith(prefix)) result.push(secret);
    }
    return result;
  }

  private _findRaw(ref: VaultSecretScopeRef, id: string): VaultSecret | null {
    return this._secrets.get(mapKey(ref.scope, resolveVaultScopeId(ref), id)) ?? null;
  }

  private _requireRaw(ref: VaultSecretScopeRef, id: string): VaultSecret {
    const secret = this._findRaw(ref, id);
    if (!secret) {
      throw new VaultSecretStoreError('not_found', `Секрет ${id} не найден`);
    }
    return secret;
  }

  /** Материал при создании: готовый (`material`) либо значение (`value`). */
  private _buildMaterial(input: CreateVaultSecretInput): string {
    const material = input.material ?? '';
    if (material !== '') return validateVaultMaterial(input.kind, material);
    const value = input.value;
    if (value === undefined || value === '') {
      throw new VaultSecretStoreError(
        'invalid',
        'Значение секрета обязательно (value или готовый material)',
      );
    }
    if (input.kind === 'hash') return buildVaultHashMaterial(value);
    return encryptSecret(value, this._key);
  }
}

/** Ошибка криптослоя → типизированная ошибка слоя секретов. */
function mapCryptoError(err: unknown): VaultSecretStoreError {
  if (err instanceof VaultSecretStoreError) return err;
  if (err instanceof CryptoError) {
    return new VaultSecretStoreError(
      err.code === 'encryption_unavailable' ? 'encryption_unavailable' : 'decrypt_failed',
      err.message,
    );
  }
  return new VaultSecretStoreError('decrypt_failed', 'Не удалось расшифровать секрет');
}
