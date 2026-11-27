/**
 * PROP-145 (шаг 1a): файловая реализация порта секретов (vault) —
 * **шардинг по скоупу**.
 *
 * Раскладка (PROP-145 «Физическое хранение», ADR-005 — атомарная запись):
 *
 * ```text
 * {dataDir}/vault/instance.json           { schemaVersion: 1, secrets: [...] }
 * {dataDir}/vault/project/<project>.json  { schemaVersion: 1, secrets: [...] }
 * ```
 *
 * Почему шардинг, а не один файл: «удаляется вместе с проектом», «уезжает с
 * проектом при экспорте», «не переписывать общий документ при удалении» —
 * иначе это тот же класс проблемы, что вылечен в ADR-144 (полная запись
 * документа затирает чужие точечные мутации). Каталог `vault/` — `0700`, файлы
 * `0600`: материал шифруется мастер-ключом (`enc:v1:…`, ADR-076), plaintext на
 * диске не появляется никогда.
 *
 * Один мастер-ключ на все скоупы (PROP-145): отдельные ключи per-scope —
 * сложность без выигрыша в границе доверия (это тот же инстанс).
 *
 * Имя файла проектного шарда — `safeSegment(projectId)`: `projectId` приходит
 * извне, а `vault/instance.json` лежит рядом, поэтому «сырой» id (`../instance`)
 * недопустим (тот же приём, что у чанков памяти `file-memory-index-store.ts`).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type {
  VaultSecret,
  VaultSecretKind,
  VaultSecretMeta,
  VaultSecretScope,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import {
  AsyncLock,
  atomicWrite,
  buildVaultHashMaterial,
  cloneVaultKindSpec,
  generateId,
  hasVaultMaterial,
  isVaultHashMaterial,
  isVaultSecretName,
  normalizeVaultDescription,
  nowISO,
  parseVaultKvValue,
  safeJsonParse,
  toVaultSecretMeta,
  VAULT_HASH_PREFIX,
  VAULT_KV_KEY_PATTERN,
  VAULT_SECRET_NAME_MAX,
  VAULT_SECRET_DESCRIPTION_MAX,
  VAULT_SECRET_ID_PREFIX,
  VAULT_SECRET_KINDS,
  VAULT_SECRET_SCHEMA_VERSION,
  VAULT_SECRET_VALUE_MAX,
  VaultSecretScopeError,
  assertVaultScopeRef,
  vaultScopeId,
  verifyVaultHashMaterial,
} from '@itphx/synth-shared';
import type { VaultKvParseFailureReason, VaultSecretKindSpec } from '@itphx/synth-shared';
import {
  CryptoError,
  decodeMasterKey,
  decryptSecret,
  encryptSecret,
  isEncrypted,
  masterKeyCacheGenerationValue,
  resolveMasterKey,
} from '../security/crypto.js';
import {
  VaultSecretStoreError,
  type CreateVaultSecretInput,
  type RotateVaultSecretsKeyResult,
  type UpdateVaultSecretInput,
  type VaultSecretFilter,
  type VaultSecretRepository,
} from './ports/vault-secret-repository.js';

/** Каталог vault внутри `dataDir`. */
export const VAULT_DIRNAME = 'vault';

/** Файл instance-скоупа. */
export const VAULT_INSTANCE_FILENAME = 'instance.json';

/** Подкаталог проектных шардов. */
export const VAULT_PROJECT_SUBDIR = 'project';

export interface VaultSecretStoreConfig {
  dataDir: string;
  /** Явный мастер-ключ (base64 32 Б / hex 64); пусто — env `SYNTH_SECRET_KEY`/файл. */
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
}

/** Формат файла шарда (ADR-096: версия схемы — для будущих миграций). */
interface VaultSecretsFile {
  schemaVersion: number;
  secrets: VaultSecret[];
}

/**
 * Хранилище секретов (PROP-145 шаг 1a): публичные методы отдают **только**
 * метаданные; расшифровка — исключительно `reveal()`/`revealRefresh()`
 * (подстановка в транспорт), проверка без раскрытия — `verify()`.
 */
export class VaultSecretStore implements VaultSecretRepository {
  private readonly _lock = new AsyncLock();
  private _masterKeyPromise?: Promise<Buffer>;
  /** Поколение кэша мастер-ключа, при котором получен `_masterKeyPromise` (PROP-145). */
  private _masterKeyGeneration = -1;

  constructor(private readonly _config: VaultSecretStoreConfig) {}

  /** Каталог шардов (`{dataDir}/vault`). */
  vaultDir(): string {
    return join(this._config.dataDir, VAULT_DIRNAME);
  }

  /** Путь к файлу instance-скоупа. */
  instanceFilePath(): string {
    return join(this.vaultDir(), VAULT_INSTANCE_FILENAME);
  }

  /** Путь к файлу проектного скоупа (`safeSegment`, см. шапку модуля). */
  projectFilePath(projectId: string): string {
    return join(this.vaultDir(), VAULT_PROJECT_SUBDIR, `${safeSegment(projectId)}.json`);
  }

  /** Путь к файлу шарда для ссылки на скоуп. */
  scopeFilePath(ref: VaultSecretScopeRef): string {
    const scopeRef = resolveVaultScopeRef(ref.scope, ref.projectId);
    return scopeRef.scope === 'instance'
      ? this.instanceFilePath()
      : this.projectFilePath(scopeRef.projectId ?? '');
  }

  // --- чтение/запись шардов ---

  /**
   * Читает шард. Отсутствие каталога/файла — пустой скоуп (легаси-устойчивость:
   * vault создаётся при первой записи). Повреждённый JSON — **явная ошибка**, а
   * не тихий пустой список: иначе первая же запись «вымыла» бы все секреты
   * скоупа.
   */
  private async _load(path: string): Promise<VaultSecretsFile> {
    const empty: VaultSecretsFile = { schemaVersion: VAULT_SECRET_SCHEMA_VERSION, secrets: [] };
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch {
      return empty;
    }
    if (raw.trim() === '') return empty;
    const parsed = safeJsonParse<VaultSecretsFile | null>(raw, null);
    if (!parsed || !Array.isArray(parsed.secrets)) {
      throw new VaultSecretStoreError(
        'invalid',
        `Повреждён файл секретов: ${basename(path)} (ожидался JSON { schemaVersion, secrets })`,
      );
    }
    return {
      schemaVersion: parsed.schemaVersion ?? VAULT_SECRET_SCHEMA_VERSION,
      secrets: parsed.secrets.filter(isValidVaultSecret),
    };
  }

  /** Атомарная запись шарда (tmp→rename, ADR-005) с правами `0600`/каталог `0700`. */
  private async _save(path: string, file: VaultSecretsFile): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700).catch(() => {});
    const data = JSON.stringify(
      { schemaVersion: VAULT_SECRET_SCHEMA_VERSION, secrets: file.secrets },
      null,
      2,
    );
    await atomicWrite(
      (p, d) => writeFile(p, d, { encoding: 'utf-8', mode: 0o600 }),
      (o, n) => rename(o, n),
      path,
      data,
    );
    // `mode` при создании учитывает umask — права выставляем явно (и для
    // существующего файла), как в `ExternalCredentialStore`.
    await chmod(path, 0o600).catch(() => {});
  }

  /** Пути всех существующих шардов (для `rotateMasterKey`/`listRawAll`). */
  private async _allShardPaths(): Promise<string[]> {
    const paths = [this.instanceFilePath()];
    const projectDir = join(this.vaultDir(), VAULT_PROJECT_SUBDIR);
    try {
      const entries = await readdir(projectDir);
      for (const entry of entries.sort()) {
        if (entry.endsWith('.json')) paths.push(join(projectDir, entry));
      }
    } catch {
      // Каталога нет — проектных секретов нет (легаси-устойчивость).
    }
    return paths;
  }

  // --- мастер-ключ ---

  private _masterKey(): Promise<Buffer> {
    // PROP-145: ротация мастер-ключа в этом же процессе (HTTP-роут/CLI рядом с
    // инстансом) сбрасывает процесс-глобальный кэш — локальный кэш стора тогда
    // устарел, иначе записи после ротации шифровались бы старым ключом.
    const generation = masterKeyCacheGenerationValue();
    if (!this._masterKeyPromise || this._masterKeyGeneration !== generation) {
      this._masterKeyGeneration = generation;
      this._masterKeyPromise = resolveMasterKey({
        dataDir: this._config.dataDir,
        secretKey: this._config.secretKey,
        env: this._config.env,
      })
        .then((result) => result.key)
        .catch((err: unknown) => {
          this._masterKeyPromise = undefined;
          throw mapCryptoError(err);
        });
    }
    return this._masterKeyPromise;
  }

  // --- порт ---

  async list(ref: VaultSecretScopeRef, filter?: VaultSecretFilter): Promise<VaultSecretMeta[]> {
    const file = await this._load(this.scopeFilePath(ref));
    return sortSecrets(file.secrets)
      .filter((secret) => matchesVaultFilter(secret, filter))
      .map((secret) => toVaultSecretMeta(secret));
  }

  async get(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const secret = await this._findRaw(ref, id);
    return secret ? toVaultSecretMeta(secret) : null;
  }

  async findByName(ref: VaultSecretScopeRef, name: string): Promise<VaultSecretMeta | null> {
    const wanted = name.trim();
    if (wanted === '') return null;
    const file = await this._load(this.scopeFilePath(ref));
    const secret = file.secrets.find((item) => item.name === wanted);
    return secret ? toVaultSecretMeta(secret) : null;
  }

  async create(input: CreateVaultSecretInput): Promise<VaultSecretMeta> {
    const scopeRef = resolveVaultScopeRef(input.scope, input.projectId);
    // ADR-153 §1: имя обязано разбираться как адрес ссылки (charset + длина).
    const name = validateVaultSecretName(input.name);
    if (!VAULT_SECRET_KINDS.includes(input.kind)) {
      throw new VaultSecretStoreError('invalid', `Неизвестный вид секрета: ${String(input.kind)}`);
    }

    const path = this.scopeFilePath(scopeRef);
    const id = input.id?.trim() || `${VAULT_SECRET_ID_PREFIX}${generateId()}`;
    // Ключ нужен только для шифрования: hash-материал, перенос готового
    // материала и создание без значения (`pending`, ADR-151) не должны
    // создавать `master.key`.
    const material = await this._buildMaterial(input);
    const refreshEnc =
      input.refreshValue !== undefined && input.refreshValue !== ''
        ? encryptSecret(input.refreshValue, await this._masterKey())
        : undefined;

    await this._lock.acquire();
    try {
      const file = await this._load(path);
      if (file.secrets.some((secret) => secret.name === name)) {
        throw new VaultSecretStoreError(
          'duplicate_name',
          `Секрет с именем ${name} уже есть в этом скоупе`,
        );
      }
      if (file.secrets.some((secret) => secret.id === id)) {
        throw new VaultSecretStoreError('invalid', `Секрет с id ${id} уже существует`);
      }
      const now = nowISO();
      const kindSpec = cloneVaultKindSpec(input.kindSpec);
      // PROP-145 (шаг 2c): описание — необязательные метаданные; длина проверяется
      // общим хелпером (тот же в файловой, in-memory и SQL-реализациях).
      const description = validateVaultDescription(input.description);
      const secret: VaultSecret = {
        id,
        name,
        ...(description !== undefined ? { description } : {}),
        scope: scopeRef.scope,
        projectId: scopeRef.projectId,
        kind: input.kind,
        // ADR-151: материал необязателен — без него запись `pending` (ждёт
        // значения от человека); поля в файле просто нет.
        ...(material !== undefined ? { material } : {}),
        ...(refreshEnc !== undefined ? { refreshEnc } : {}),
        ...(kindSpec !== undefined ? { kindSpec } : {}),
        ...(input.expiresAt !== undefined && input.expiresAt !== ''
          ? { expiresAt: input.expiresAt }
          : {}),
        createdBy: input.createdBy,
        createdAt: now,
        updatedAt: now,
      };
      file.secrets.push(secret);
      await this._save(path, file);
      return toVaultSecretMeta(secret);
    } finally {
      this._lock.release();
    }
  }

  async update(
    ref: VaultSecretScopeRef,
    id: string,
    patch: UpdateVaultSecretInput,
  ): Promise<VaultSecretMeta | null> {
    assertVaultPatchMutable(patch);
    const path = this.scopeFilePath(ref);

    await this._lock.acquire();
    try {
      const file = await this._load(path);
      const secret = file.secrets.find((item) => item.id === id);
      if (!secret) return null;

      let changed = false;
      if (patch.name !== undefined) {
        // ADR-153 §1: переименование подчиняется тому же шаблону адреса.
        const name = validateVaultSecretName(patch.name);
        if (file.secrets.some((item) => item.id !== id && item.name === name)) {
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
        // Пустое значение — ошибка формы; `text`/`kv` проверяются по виду общей
        // функцией (`validateVaultPlainValue`, ADR-151).
        validateVaultPlainValue(secret.kind, patch.value);
        secret.material =
          secret.kind === 'hash'
            ? buildVaultHashMaterial(patch.value)
            : encryptSecret(patch.value, await this._masterKey());
        secret.rotatedAt = nowISO();
        changed = true;
      }

      if (patch.refreshValue !== undefined) {
        if (patch.refreshValue === '') {
          delete secret.refreshEnc;
        } else {
          secret.refreshEnc = encryptSecret(patch.refreshValue, await this._masterKey());
        }
        changed = true;
      }

      if (patch.kindSpec !== undefined) {
        secret.kindSpec = cloneVaultKindSpec(patch.kindSpec);
        changed = true;
      }
      if (patch.description !== undefined) {
        // Пустая строка — удалить описание (как `expiresAt` для срока).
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
      await this._save(path, file);
      return toVaultSecretMeta(secret);
    } finally {
      this._lock.release();
    }
  }

  async remove(ref: VaultSecretScopeRef, id: string): Promise<boolean> {
    const path = this.scopeFilePath(ref);

    await this._lock.acquire();
    try {
      const file = await this._load(path);
      const index = file.secrets.findIndex((secret) => secret.id === id);
      if (index < 0) return false;
      file.secrets.splice(index, 1);
      await this._save(path, file);
      return true;
    } finally {
      this._lock.release();
    }
  }

  /**
   * Отзыв записи (ADR-151): ставит `revokedAt`, материал остаётся на месте —
   * `restore` возвращает запись в строй без перевыпуска значения.
   */
  async revoke(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const path = this.scopeFilePath(ref);

    await this._lock.acquire();
    try {
      const file = await this._load(path);
      const secret = file.secrets.find((item) => item.id === id);
      if (!secret) return null;
      const now = nowISO();
      // Идемпотентно: повторный отзыв не двигает момент отзыва.
      if (secret.revokedAt === undefined || secret.revokedAt === null || secret.revokedAt === '') {
        secret.revokedAt = now;
      }
      secret.updatedAt = now;
      await this._save(path, file);
      return toVaultSecretMeta(secret);
    } finally {
      this._lock.release();
    }
  }

  /** Возврат отозванной записи в строй: снимает `revokedAt`. */
  async restore(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null> {
    const path = this.scopeFilePath(ref);

    await this._lock.acquire();
    try {
      const file = await this._load(path);
      const secret = file.secrets.find((item) => item.id === id);
      if (!secret) return null;
      delete secret.revokedAt;
      secret.updatedAt = nowISO();
      await this._save(path, file);
      return toVaultSecretMeta(secret);
    } finally {
      this._lock.release();
    }
  }

  async reveal(ref: VaultSecretScopeRef, id: string): Promise<string> {
    const secret = await this._requireRaw(ref, id);
    // ADR-151: у `pending`-записи нечего раскрывать, у отозванной — запрещено
    // (материал есть, но использование остановлено). Проверки — до криптослоя.
    this._assertUsable(secret);
    const material = secret.material as string;
    if (secret.kind === 'hash' || isVaultHashMaterial(material)) {
      // PROP-145: у hash-материала нет обратного преобразования — только verify.
      throw new VaultSecretStoreError(
        'hash_not_revealable',
        `Секрет ${secret.name} неизвлекаем: kind=hash`,
      );
    }
    try {
      return isEncrypted(secret.material as string)
        ? decryptSecret(secret.material as string, await this._masterKey())
        : (secret.material as string);
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  async revealRefresh(ref: VaultSecretScopeRef, id: string): Promise<string | null> {
    const secret = await this._requireRaw(ref, id);
    if (secret.refreshEnc === undefined || secret.refreshEnc === '') return null;
    try {
      return isEncrypted(secret.refreshEnc)
        ? decryptSecret(secret.refreshEnc, await this._masterKey())
        : secret.refreshEnc;
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  async verify(ref: VaultSecretScopeRef, id: string, plaintext: string): Promise<boolean> {
    const secret = await this._findRaw(ref, id);
    // Fail-closed: неизвестный id и запись без материала — «не подтверждено»,
    // без исключения (ADR-151: `pending` проверять нечем).
    if (!secret) return false;
    if (!hasVaultMaterial(secret.material)) return false;
    const material = secret.material as string;
    if (secret.kind === 'hash' || isVaultHashMaterial(material)) {
      return verifyVaultHashMaterial(material, plaintext);
    }
    let value: string;
    try {
      value = isEncrypted(material) ? decryptSecret(material, await this._masterKey()) : material;
    } catch {
      return false;
    }
    return constantTimeStringEqual(value, plaintext);
  }

  async touch(ref: VaultSecretScopeRef, id: string): Promise<void> {
    const path = this.scopeFilePath(ref);

    await this._lock.acquire();
    try {
      const file = await this._load(path);
      const secret = file.secrets.find((item) => item.id === id);
      if (!secret) return;
      secret.lastUsedAt = nowISO();
      await this._save(path, file);
    } finally {
      this._lock.release();
    }
  }

  async listRaw(ref: VaultSecretScopeRef): Promise<VaultSecret[]> {
    const file = await this._load(this.scopeFilePath(ref));
    return sortSecrets(file.secrets).map((secret) => cloneSecret(secret));
  }

  /**
   * Сырые записи **всех** шардов (PROP-145 шаг 1c-1): preflight ротации
   * мастер-ключа и проверка `synth doctor` (ADR-091). Значения не покидают слой
   * хранения/обслуживания: наружу — только `VaultSecretMeta`.
   */
  async listRawAll(): Promise<VaultSecret[]> {
    const secrets: VaultSecret[] = [];
    for (const path of await this._allShardPaths()) {
      secrets.push(...(await this._load(path)).secrets);
    }
    return sortSecretsAcrossScopes(secrets).map((secret) => cloneSecret(secret));
  }

  /**
   * Ротация мастер-ключа (one-shot): preflight по **всем** шардам, затем
   * перешифровка `material`/`refreshEnc` старым ключом на новый.
   *
   * Порядок — как у `ExternalCredentialStore.rotateMasterKey`: если материал не
   * расшифровывается ни новым, ни старым ключом — `decrypt_failed` со списком
   * id и **ничего не записывается**. `kind: 'hash'` и уже перешифрованные
   * записи — `skipped` (hash — не ротируется, нужен перевыпуск). После
   * успешной ротации экземпляр работает новым ключом.
   */
  async rotateMasterKey(oldKey: string, newKey: string): Promise<RotateVaultSecretsKeyResult> {
    const oldK = this._decodeKey(oldKey);
    const newK = this._decodeKey(newKey);

    await this._lock.acquire();
    try {
      const plans: Array<{ path: string; file: VaultSecretsFile; changed: boolean }> = [];
      const failures: string[] = [];
      let rotated = 0;
      let skipped = 0;

      for (const path of await this._allShardPaths()) {
        const file = await this._load(path);
        let changed = false;

        for (const secret of file.secrets) {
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
          const material = planFieldRotation(currentMaterial, oldK, newK);
          if (material === null) {
            failures.push(secret.id);
            continue;
          }
          let recordChanged = false;
          if (material.kind !== 'unchanged') {
            secret.material = material.value;
            recordChanged = true;
          }
          if (secret.refreshEnc !== undefined && secret.refreshEnc !== '') {
            const refresh = planFieldRotation(secret.refreshEnc, oldK, newK);
            if (refresh === null) {
              failures.push(secret.id);
              continue;
            }
            if (refresh.kind !== 'unchanged') {
              secret.refreshEnc = refresh.value;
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

        plans.push({ path, file, changed });
      }

      if (failures.length > 0) {
        throw new VaultSecretStoreError(
          'decrypt_failed',
          `Не удалось расшифровать секреты (ни старым, ни новым ключом): ${[...new Set(failures)].sort().join(', ')}`,
        );
      }

      for (const plan of plans) {
        if (plan.changed) await this._save(plan.path, plan.file);
      }
      // Эффективный ключ экземпляра — новый (rotate CLI перезапишет master.key,
      // здесь же приводим к тому же состоянию кэш процесса). Поколение кэша
      // обновляем вместе с промисом: иначе следующее обращение отбросило бы
      // «пришпиленный» ключ в пользу прежнего значения глобального кэша.
      this._masterKeyGeneration = masterKeyCacheGenerationValue();
      this._masterKeyPromise = Promise.resolve(newK);

      return { rotated, skipped };
    } finally {
      this._lock.release();
    }
  }

  // --- внутреннее ---

  /** Сырая запись скоупа либо `null` (чужой скоуп не виден — fail-closed). */
  private async _findRaw(ref: VaultSecretScopeRef, id: string): Promise<VaultSecret | null> {
    const file = await this._load(this.scopeFilePath(ref));
    return file.secrets.find((secret) => secret.id === id) ?? null;
  }

  /** Сырая запись либо `not_found` (в тексте — только id, без значения). */
  private async _requireRaw(ref: VaultSecretScopeRef, id: string): Promise<VaultSecret> {
    const secret = await this._findRaw(ref, id);
    if (!secret) {
      throw new VaultSecretStoreError('not_found', `Секрет ${id} не найден`);
    }
    return secret;
  }

  /**
   * Материал записи можно использовать (ADR-151): не `pending` и не `revoked`.
   * Проверка до криптослоя — чтобы отказ не зависел от мастер-ключа.
   */
  private _assertUsable(secret: VaultSecret): void {
    if (!hasVaultMaterial(secret.material)) {
      throw new VaultSecretStoreError(
        'not_initialized',
        `Секрет ${secret.name} создан без значения: впишите его (rotate) и повторите`,
      );
    }
    if (typeof secret.revokedAt === 'string' && secret.revokedAt.trim() !== '') {
      throw new VaultSecretStoreError(
        'revoked',
        `Секрет ${secret.name} отозван: верните его в строй (restore) и повторите`,
      );
    }
  }

  /**
   * Материал при создании: готовый (`material`) либо значение (`value`).
   * Ни того, ни другого — `undefined`: запись создаётся `pending` (ADR-151).
   */
  private async _buildMaterial(input: CreateVaultSecretInput): Promise<string | undefined> {
    const material = input.material ?? '';
    if (material !== '') {
      return validateVaultMaterial(input.kind, material);
    }
    const value = input.value;
    // Отсутствие значения и пустая строка — разные вещи: первое — `pending`,
    // второе — ошибка формы (значение вписали пустым). Проверка значения по виду
    // (`text`/`kv`, ADR-151) — общая для файловой, in-memory и SQL-реализаций
    // (`validateVaultPlainValue`).
    if (value === undefined) return undefined;
    validateVaultPlainValue(input.kind, value);
    if (input.kind === 'hash') return buildVaultHashMaterial(value);
    return encryptSecret(value, await this._masterKey());
  }

  /** Материал ключа (base64/hex) → 32-байтовый ключ (`decodeMasterKey`). */
  private _decodeKey(material: string): Buffer {
    try {
      return decodeMasterKey(material);
    } catch (err) {
      throw mapCryptoError(err);
    }
  }
}

/**
 * Проверка **имени** записи секрета (ADR-153 §1): имя входит в адрес ссылки
 * (`⟦SYNTH_SECRET:<проект>/<имя>⟧`), поэтому его charset и длина общие для
 * файловой, in-memory и SQL-реализаций порта — иначе запись можно было бы
 * создать, но нельзя адресовать (ссылка не разберётся).
 *
 * Действующие прод-имена (`gitverse-pat`, `ssh-…`, `auto-<hex>`) шаблону
 * соответствуют: миграция не нужна. В тексте ошибки — только имя, значения там
 * нет по конструкции.
 */
export function validateVaultSecretName(name: string): string {
  const text = (name ?? '').trim();
  if (text === '') {
    throw new VaultSecretStoreError('invalid', 'Имя секрета обязательно');
  }
  if (!isVaultSecretName(text)) {
    throw new VaultSecretStoreError(
      'invalid',
      `Недопустимое имя секрета ${text}: латиница, цифры, «.», «_», «-», не длиннее ${VAULT_SECRET_NAME_MAX}`,
    );
  }
  return text;
}

/**
 * Согласованность описания записи и лимита длины (PROP-145, шаг 2c):
 * нормализуется (обрезка краёв, пустое → `undefined`) и проверяется по
 * `VAULT_SECRET_DESCRIPTION_MAX`. Общая проверка **всех** реализаций порта
 * (файловой, в-памяти, PostgreSQL) — правило не расходится между backend'ами.
 *
 * В тексте ошибки — только лимит (ни описания, ни значения в ней нет).
 */
export function validateVaultDescription(description?: string | null): string | undefined {
  const text = normalizeVaultDescription(description);
  if (text === undefined) return undefined;
  if (text.length > VAULT_SECRET_DESCRIPTION_MAX) {
    throw new VaultSecretStoreError(
      'invalid',
      `Описание секрета длиннее ${VAULT_SECRET_DESCRIPTION_MAX} символов`,
    );
  }
  return text;
}

/**
 * Согласованность материала и вида (общая проверка обеих реализаций порта):
 * `hash:sha256:…` допустим только для `kind: 'hash'`, и наоборот — иначе
 * `reveal`/`verify` вели бы себя неоднозначно.
 *
 * Plaintext-материал допускается осознанно: back-compat ADR-076 («значение без
 * префикса `enc:v1:` читается как есть») — нужен для переноса данных до
 * миграции (PROP-145 шаг 1b). При следующей замене значение шифруется.
 */
export function validateVaultMaterial(kind: VaultSecretKind, material: string): string {
  if (material === '') {
    throw new VaultSecretStoreError('invalid', 'Материал секрета не может быть пустым');
  }
  const hashMaterial = isVaultHashMaterial(material);
  if (kind === 'hash' && !hashMaterial) {
    throw new VaultSecretStoreError(
      'invalid',
      `kind=hash требует материал ${VAULT_HASH_PREFIX}… (обратимое значение недопустимо)`,
    );
  }
  if (kind !== 'hash' && hashMaterial) {
    throw new VaultSecretStoreError('invalid', 'Hash-материал допустим только для kind=hash');
  }
  return material;
}

/**
 * Тексты ошибок разбора `kv`-значения — **фиксированные**, по коду причины
 * (ADR-151).
 *
 * Почему не сообщение парсера: `JSON.parse` цитирует фрагмент входа, то есть
 * само значение секрета. Сюда можно добавлять только лимиты и шаблоны — ни
 * значение, ни его фрагмент, ни `err.message` шифрования в текст не попадают.
 */
const KV_VALUE_ERROR_TEXT: Record<VaultKvParseFailureReason, string> = {
  invalid_json: 'Значение kv-секрета не является валидным JSON',
  not_object: 'Значение kv-секрета должно быть JSON-объектом вида { "КЛЮЧ": "значение" }',
  invalid_key: `Ключ kv-секрета не соответствует шаблону ${VAULT_KV_KEY_PATTERN}`,
  non_string_value: 'Значение ключа kv-секрета должно быть строкой',
  too_large: `Значение kv-секрета длиннее ${VAULT_SECRET_VALUE_MAX} символов`,
};

/**
 * Проверка **plaintext-значения** до шифрования: согласованность значения и
 * вида (ADR-151, обновление 2026-11-26). Общая для **всех** реализаций порта
 * (файловой, in-memory, PostgreSQL), поэтому вынесена сюда, а не в каждую.
 *
 * - пустая строка — ошибка формы у любого вида (отсутствие значения и пустое
 *   значение — разные вещи: первое — `pending`);
 * - `text` — непусто и не длиннее `VAULT_SECRET_VALUE_MAX`; любые символы,
 *   многострочность разрешена;
 * - `kv` — разбор `parseVaultKvValue` (JSON-объект со строковыми значениями);
 * - прочие виды — без дополнительных ограничений (кроме общего лимита).
 *
 * Anti-leak: текст ошибки — только код причины и лимиты, **никогда** значение,
 * его фрагмент или `err.message` парсера.
 */
export function validateVaultPlainValue(kind: VaultSecretKind, value: string): string {
  if (value === '') {
    throw new VaultSecretStoreError('invalid', 'Значение секрета не может быть пустым');
  }
  if (value.length > VAULT_SECRET_VALUE_MAX) {
    throw new VaultSecretStoreError(
      'invalid',
      `Значение секрета длиннее ${VAULT_SECRET_VALUE_MAX} символов`,
    );
  }
  if (kind === 'kv') {
    const parsed = parseVaultKvValue(value);
    if (!parsed.ok) throw new VaultSecretStoreError('invalid', KV_VALUE_ERROR_TEXT[parsed.reason]);
  }
  return value;
}

/**
 * Дополнение `kindSpec` выведенными метаданными (ADR-151): для `kv` — имена
 * ключей из значения.
 *
 * Источник истины для `keys` — **значение**, а не клиент: UI рисует список
 * строк и может прислать спек без `keys` (или с устаревшими). Вызывается в
 * точках записи значения (HTTP `POST /secrets`, `POST /:id/rotate`, агентские
 * тулы) — после проверки значения.
 */
export function withVaultKvKeys(
  kind: VaultSecretKind,
  spec: VaultSecretKindSpec | undefined,
  value: string | undefined,
): VaultSecretKindSpec | undefined {
  if (kind !== 'kv' || value === undefined) return spec;
  const parsed = parseVaultKvValue(value);
  // Невалидное значение отказ даёт отдельно (`validateVaultPlainValue`): здесь
  // молча не трогаем спек, чтобы не «терять» присланные клиентом имена.
  if (!parsed.ok) return spec;
  return { ...(spec ?? {}), keys: parsed.keys };
}

/**
 * `kind`/`scope`/`projectId` записи **неизменяемы** (PROP-145): смена вида —
 * другой материал, смена скоупа — другой шард/ключ. Общая проверка обеих
 * реализаций (в типе патча этих полей нет, но runtime-защита нужна: патч
 * приходит из HTTP-тела).
 */
export function assertVaultPatchMutable(patch: UpdateVaultSecretInput): void {
  const raw = patch as UpdateVaultSecretInput & {
    kind?: unknown;
    scope?: unknown;
    projectId?: unknown;
  };
  if (raw.kind !== undefined) {
    throw new VaultSecretStoreError(
      'invalid',
      'Смена вида (kind) секрета запрещена: создайте новую запись',
    );
  }
  if (raw.scope !== undefined || raw.projectId !== undefined) {
    throw new VaultSecretStoreError(
      'scope_mismatch',
      'Скоуп записи неизменяем: создайте запись в нужном скоупе',
    );
  }
}

/**
 * Нормализует и проверяет ссылку на скоуп (общая проверка обеих реализаций).
 * `projectId` у `instance` **не «схлопывается» в null молча**: лишний проект —
 * ошибка вызывающего кода (`scope_mismatch`), иначе инстансный секрет тихо
 * привязался бы «в никуда».
 */
export function resolveVaultScopeRef(
  scope: VaultSecretScope,
  projectId?: string | null,
): VaultSecretScopeRef {
  const ref: VaultSecretScopeRef = { scope, projectId: projectId ?? null };
  try {
    assertVaultScopeRef(ref);
  } catch (err) {
    throw mapScopeError(err);
  }
  return ref;
}

/** Идентификатор скоупа (`instance` / `projectId`) в терминах ошибок порта. */
export function resolveVaultScopeId(ref: VaultSecretScopeRef): string {
  try {
    return vaultScopeId(ref);
  } catch (err) {
    throw mapScopeError(err);
  }
}

/** Запись считается валидной, если это запись секрета с обязательными полями. */
function isValidVaultSecret(value: unknown): value is VaultSecret {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<VaultSecret>;
  return (
    typeof record.id === 'string' &&
    record.id !== '' &&
    typeof record.name === 'string' &&
    record.name !== '' &&
    (record.scope === 'instance' || record.scope === 'project') &&
    (record.projectId === null || typeof record.projectId === 'string') &&
    typeof record.kind === 'string' &&
    // ADR-151: материала может не быть (`pending`) — это легальная запись, а не
    // повреждённая: иначе первая же запись «вымыла» бы такую запись из шарда.
    (record.material === undefined || record.material === null || typeof record.material === 'string') &&
    typeof record.createdAt === 'string'
  );
}

/** Детерминированный порядок — по времени создания, тай-брейк по id. */
export function sortSecrets(secrets: VaultSecret[]): VaultSecret[] {
  return [...secrets].sort((a, b) => {
    if (a.createdAt === b.createdAt) return a.id.localeCompare(b.id);
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/**
 * Детерминированный порядок записей из **разных** скоупов (PROP-145 шаг 1c-1,
 * `listRawAll` всех реализаций порта): `scope` (instance первым) → `projectId` →
 * `createdAt` → `id`. Нужен, чтобы план ротации и отчёт doctor не зависели от
 * порядка обхода шардов/строк БД.
 */
export function sortSecretsAcrossScopes(secrets: VaultSecret[]): VaultSecret[] {
  return [...secrets].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'instance' ? -1 : 1;
    const left = a.projectId ?? '';
    const right = b.projectId ?? '';
    if (left !== right) return left.localeCompare(right);
    if (a.createdAt === b.createdAt) return a.id.localeCompare(b.id);
    return a.createdAt.localeCompare(b.createdAt);
  });
}

/** Отбор по фильтру скоупа (вид/точное имя). */
export function matchesVaultFilter(secret: VaultSecret, filter?: VaultSecretFilter): boolean {
  if (!filter) return true;
  if (filter.kind !== undefined && secret.kind !== filter.kind) return false;
  if (filter.name !== undefined && secret.name !== filter.name.trim()) return false;
  return true;
}

/** Копия записи (наружу не отдаём ссылки на внутреннее состояние). */
export function cloneSecret(secret: VaultSecret): VaultSecret {
  const kindSpec = cloneVaultKindSpec(secret.kindSpec);
  return { ...secret, ...(kindSpec !== undefined ? { kindSpec } : {}) };
}

/**
 * Ошибка криптослоя → типизированная ошибка слоя секретов (общий хелпер
 * реализаций порта: файловой, в-памяти и PostgreSQL — PROP-145 шаг 1b).
 */
export function mapCryptoError(err: unknown): VaultSecretStoreError {
  if (err instanceof VaultSecretStoreError) return err;
  if (err instanceof CryptoError) {
    return new VaultSecretStoreError(
      err.code === 'encryption_unavailable' ? 'encryption_unavailable' : 'decrypt_failed',
      err.message,
    );
  }
  return new VaultSecretStoreError('decrypt_failed', 'Не удалось расшифровать секрет');
}

/** Ошибка проверки скоупа (`shared`) → ошибка слоя секретов. */
function mapScopeError(err: unknown): VaultSecretStoreError {
  if (err instanceof VaultSecretStoreError) return err;
  if (err instanceof VaultSecretScopeError) {
    return new VaultSecretStoreError(err.code, err.message);
  }
  return new VaultSecretStoreError('invalid', 'Некорректный скоуп секрета');
}

/**
 * Сравнение строк постоянного времени (значение секрета не утекает по времени).
 * Общий хелпер реализаций порта (`verify` не-hash секрета) — PROP-145 шаг 1b.
 */
export function constantTimeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf-8');
  const right = Buffer.from(b, 'utf-8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Тип результата перешифровки поля (`planFieldRotation`): значение + чем
 * закончилась попытка — перешифровано (`rotated`), было plaintext и зашифровано
 * (`upgraded`) либо менять нечего (`unchanged`).
 */
export type FieldRotation = { value: string; kind: 'rotated' | 'upgraded' | 'unchanged' };

/**
 * Планирует перешифровку одного поля: plaintext → шифр новым ключом
 * (`upgraded`); уже новый шифр → без изменений; старый шифр → расшифровать
 * старым и зашить новым (`rotated`); иначе `null` (preflight-отказ).
 *
 * Общий хелпер реализаций порта: по его результату считаются
 * `rotated`/`skipped` при ротации мастер-ключа (файловая, в-памяти,
 * PostgreSQL — PROP-145 шаг 1b).
 */
export function planFieldRotation(value: string, oldKey: Buffer, newKey: Buffer): FieldRotation | null {
  if (!isEncrypted(value)) {
    return { value: encryptSecret(value, newKey), kind: 'upgraded' };
  }
  try {
    decryptSecret(value, newKey);
    return { value, kind: 'unchanged' };
  } catch {
    // Не расшифровывается новым — пробуем старым.
  }
  try {
    return { value: encryptSecret(decryptSecret(value, oldKey), newKey), kind: 'rotated' };
  } catch {
    return null;
  }
}

/**
 * Безопасный сегмент пути для `projectId`: только `[A-Za-z0-9_-]`, длина
 * ограничена, к имени добавлен короткий sha256 исходного id (уникальность при
 * совпадении sanitized-форм). Тот же приём, что у чанков памяти
 * (`file-memory-index-store.ts`).
 */
function safeSegment(id: string): string {
  const sanitized = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return `${sanitized}-${digest}`;
}
