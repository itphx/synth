import { randomUUID } from 'node:crypto';
import type {
  SSHKey,
  SSHKeyMeta,
  SSHKeyCreateRequest,
  SSHKeyUpdateRequest,
  SshKeySecretRef,
} from '@itphx/synth-shared';
import {
  AsyncLock,
  nowISO,
  normalizeSshKeyAllowHosts,
  normalizeSshKeyAllowPorts,
  normalizeSshKeyUsages,
  validateSshKeyPolicy,
} from '@itphx/synth-shared';
import { JsonStore } from './json-store.js';
import {
  CryptoError,
  MASTER_KEY_LENGTH,
  decryptSecret,
  encryptSecret,
  isEncrypted,
  masterKeyCacheGenerationValue,
  resolveMasterKey,
} from '../security/crypto.js';
import type { VaultSecretRepository } from './ports/vault-secret-repository.js';
import {
  createSshKeyVaultSecret,
  hasLegacySshKeyMaterial,
  readSshKeyVaultMaterial,
  removeSshKeyVaultSecret,
  updateSshKeyVaultMaterial,
  warnLegacySshKey,
  type SshKeyMaterial,
} from '../security/ssh-key-vault.js';

/** Подкаталог хранилища SSH-ключей внутри `dataDir`. */
const SSH_KEY_SUBDIR = 'secrets/ssh-keys';

export interface SSHKeyStoreConfig {
  dataDir: string;
  /** Явный мастер-ключ (base64 32 Б / hex 64); пусто — env/файл. */
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * PROP-145 (фаза 5a): порт секретов (vault) — материал ключа живёт там, запись
   * ключа несёт только `secretRef`. Не задан — прежнее поведение (материал
   * зашифрован в самой записи); так работают one-shot утилиты и тесты, которым
   * нужен именно legacy-путь.
   */
  secrets?: VaultSecretRepository;
}

export type SSHKeyStoreErrorCode =
  | 'not_found'
  | 'name_exists'
  | 'decrypt_failed'
  | 'encryption_unavailable'
  | 'invalid'
  | 'preflight_failed';

/** Результат `rotateMasterKey`: счётчики записей и id изменённых. */
export interface RotateMasterKeyResult {
  /** Всего записей в хранилище. */
  total: number;
  /** Записей, где хотя бы одно поле перешифровано старым→новым ключом. */
  rotated: number;
  /** Записей, где plaintext-поле зашифровано новым ключом («апгрейд»). */
  upgraded: number;
  /** Записей, уже зашифрованных новым ключом (ничего не изменено). */
  skipped: number;
  /** id записей, которые были бы/были изменены (rotated + upgraded). */
  ids: string[];
}

/** Опции `rotateMasterKey`. */
export interface RotateMasterKeyOptions {
  /** Предпросмотр: счётчики считаются, записи не сохраняются. */
  dryRun?: boolean;
}

/**
 * Типизированная ошибка store, которую роуты маппят в i18n-ключи:
 * `sshkey.not_found`, `sshkey.name_exists`, `sshkey.decrypt_failed`,
 * `sshkey.encryption_unavailable` (ADR-076 §T2).
 */
export class SSHKeyStoreError extends Error {
  constructor(
    readonly code: SSHKeyStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SSHKeyStoreError';
  }
}

/**
 * ADR-076 §T2: хранилище SSH-ключей агентов.
 *
 * Внутренняя persisted-форма — `SSHKey`. **PROP-145 (фаза 5a):** материал ключа
 * (`privateKey` + опциональная `passphrase`) живёт в едином слое секретов
 * (vault, `VaultSecretRepository`), а в записи остаётся только ссылка
 * `secretRef`. Legacy-раскладка (`privateKey`/`passphrase` зашифрованы в самой
 * записи, `enc:v1:…`) сохранена для записей, которые ещё не переехали, и для
 * стора, собранного без порта секретов: чтение идёт прежним путём с предупреждением
 * «legacy, перенесите» один раз на ключ.
 *
 * Файлы — `<dataDir>/secrets/ssh-keys/<id>.json`
 * (ADR-005, атомарная запись tmp→rename через `JsonStore`).
 *
 * Публичные методы НИКОГДА не возвращают секреты; расшифровка — только `reveal()`
 * для подстановки в git (при переехавшем ключе — чтение материала из vault).
 */
export class SSHKeyStore {
  private readonly _store: JsonStore<SSHKey>;
  private readonly _dataDir: string;
  private readonly _secretKey?: string;
  private readonly _env?: NodeJS.ProcessEnv;
  /** PROP-145 (фаза 5a): порт секретов (нет — legacy-раскладка материала). */
  private readonly _secrets?: VaultSecretRepository;
  private readonly _writeLock = new AsyncLock();
  private _masterKeyPromise?: Promise<Buffer>;
  /** Поколение кэша мастер-ключа, при котором получен `_masterKeyPromise` (PROP-145). */
  private _masterKeyGeneration = -1;

  constructor(opts: SSHKeyStoreConfig) {
    this._dataDir = opts.dataDir;
    this._secretKey = opts.secretKey;
    this._env = opts.env;
    this._secrets = opts.secrets;
    this._store = new JsonStore<SSHKey>({ dataDir: opts.dataDir, subdir: SSH_KEY_SUBDIR });
  }

  /** Публичные метаданные всех ключей (без секретов). */
  async list(): Promise<SSHKeyMeta[]> {
    const records = await this._store.list();
    return records.map(toMeta).sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Сырые записи, ВКЛЮЧАЯ зашифрованные `privateKey`/`passphrase`.
   *
   * ТОЛЬКО для админских операций хранилища (например, ротация мастер-ключа).
   * НЕ отдавать через HTTP API и не использовать в обычных путях чтения —
   * для внешнего доступа предназначены `list()`/`get()`/`reveal()`.
   */
  async listRaw(): Promise<SSHKey[]> {
    return this._store.list();
  }

  /**
   * Ротация мастер-ключа (ADR-076, one-shot).
   *
   * Для каждой записи: preflight — каждое зашифрованное поле должно
   * расшифровываться НОВЫМ либо СТАРЫМ ключом; иначе операция прерывается
   * (`preflight_failed` со списком id) и ничего не записывается. Далее поля
   * перешифровываются старым→новым (идемпотентно: уже новые — `skipped`),
   * plaintext-поля «апгрейдятся» новым ключом. Запись — атомарно через
   * `JsonStore.save`. `dryRun` — без сохранения.
   *
   * PROP-145 (фаза 5a): материал переехавших ключей лежит в vault, поэтому при
   * подключённом порте секретов ротация делегируется ему (порт перешифровывает
   * материал всех шардов — это операция инстанса, а не одного ключа). Счётчики
   * vault в отчёт этого порта **не** попадают: там свои единицы (записи секретов,
   * в т.ч. проектные), их сводка — `vault` в `synth secrets rotate`. Записи с
   * `secretRef` в legacy-плане видны как `skipped` (шифротекста в записи нет).
   */
  async rotateMasterKey(
    oldKey: Buffer,
    newKey: Buffer,
    opts: RotateMasterKeyOptions = {},
  ): Promise<RotateMasterKeyResult> {
    if (oldKey.length !== MASTER_KEY_LENGTH || newKey.length !== MASTER_KEY_LENGTH) {
      throw new SSHKeyStoreError('invalid', 'Мастер-ключ должен быть 32 байта');
    }

    await this._writeLock.acquire();
    try {
      const records = await this._store.list();
      const failures = new Set<string>();
      const planned: Array<{
        record: SSHKey;
        changed: boolean;
        kind: 'rotated' | 'upgraded' | 'skipped';
      }> = [];

      // Preflight: планируем все изменения в памяти, ничего не записывая.
      for (const record of records) {
        const item = planRecordRotation(record, oldKey, newKey, failures);
        if (item) planned.push(item);
      }

      if (failures.size > 0) {
        throw new SSHKeyStoreError(
          'preflight_failed',
          `Не удалось расшифровать SSH-ключи (ни старым, ни новым ключом): ${[...failures].sort().join(', ')}`,
        );
      }

      let rotated = 0;
      let upgraded = 0;
      let skipped = 0;
      const ids: string[] = [];

      for (const item of planned) {
        if (item.kind === 'rotated') {
          rotated += 1;
          ids.push(item.record.id);
        } else if (item.kind === 'upgraded') {
          upgraded += 1;
          ids.push(item.record.id);
        } else {
          skipped += 1;
        }
        if (item.changed && !opts.dryRun) {
          await this._store.save(item.record.id, item.record);
        }
      }

      // Материал переехавших ключей — в vault: перешифровка там же, портом.
      if (!opts.dryRun && this._secrets) {
        await this._secrets.rotateMasterKey(
          oldKey.toString('base64'),
          newKey.toString('base64'),
        );
      }

      return { total: records.length, rotated, upgraded, skipped, ids };
    } finally {
      this._writeLock.release();
    }
  }

  /** Публичные метаданные ключей, привязанных к агенту. */
  async listForAgent(agentId: string): Promise<SSHKeyMeta[]> {
    const all = await this.list();
    return all.filter((key) => key.agentIds.includes(agentId));
  }

  /** Публичные метаданные ключа по id (null, если нет). */
  async get(id: string): Promise<SSHKeyMeta | null> {
    const record = await this._store.load(id);
    return record ? toMeta(record) : null;
  }

  /** Создаёт ключ: материал — в vault либо (без порта) шифруется в записи. */
  async create(input: SSHKeyCreateRequest): Promise<SSHKeyMeta> {
    assertNonEmptyPrivateKey(input.privateKey);
    assertValidPolicy(input);

    await this._writeLock.acquire();
    try {
      const existing = await this._store.list();
      if (existing.some((k) => k.name.toLowerCase() === input.name.toLowerCase())) {
        throw new SSHKeyStoreError('name_exists', `SSH-ключ "${input.name}" уже существует`);
      }

      const now = nowISO();
      const record: SSHKey = {
        id: randomUUID(),
        name: input.name,
        type: input.type ?? 'user',
        agentIds: input.agentIds ? [...input.agentIds] : [],
        // PROP-124: политика ключа (`usages` без значения → `['git']`).
        usages: normalizeSshKeyUsages(input.usages),
        allowHosts: normalizeSshKeyAllowHosts(input.allowHosts),
        allowPorts: normalizeSshKeyAllowPorts(input.allowPorts),
        createdAt: now,
        updatedAt: now,
      };

      const material = materialOf(input.privateKey, input.passphrase);
      if (this._secrets) {
        // PROP-145 (фаза 5a): материал ключа — только в vault, в записи — ссылка.
        // Секрет создаётся первым: если запись не сохранится, ссылку не теряем
        // молча — удаляем созданный секрет (он ещё никому не виден).
        const ref = await createSshKeyVaultSecret({
          secrets: this._secrets,
          id: record.id,
          name: record.name,
          material,
        });
        record.secretRef = ref;
        try {
          await this._store.save(record.id, record);
        } catch (err) {
          await removeSshKeyVaultSecret(this._secrets, ref);
          throw err;
        }
      } else {
        const key = await this._masterKey();
        record.privateKey = encryptSecret(material.privateKey, key);
        if (material.passphrase !== undefined) {
          record.passphrase = encryptSecret(material.passphrase, key);
        }
        await this._store.save(record.id, record);
      }
      return toMeta(record);
    } finally {
      this._writeLock.release();
    }
  }

  /**
   * Частично обновляет ключ.
   *
   * Смена материала при подключённом порте секретов идёт в vault: у переехавшего
   * ключа — замена значения (`rotateMaterial`), у legacy — создание записи и
   * ссылки (материал из записи удаляется: он уже в vault). Метаданные (имя, тип,
   * привязки, политика) vault не трогают.
   */
  async update(id: string, patch: SSHKeyUpdateRequest): Promise<SSHKeyMeta | null> {
    assertValidPolicy(patch);
    if (patch.privateKey !== undefined) assertNonEmptyPrivateKey(patch.privateKey);

    await this._writeLock.acquire();
    try {
      const record = await this._store.load(id);
      if (!record) return null;

      const nextName = patch.name;
      if (nextName !== undefined && nextName.toLowerCase() !== record.name.toLowerCase()) {
        const others = await this._store.list();
        if (others.some((k) => k.id !== id && k.name.toLowerCase() === nextName.toLowerCase())) {
          throw new SSHKeyStoreError('name_exists', `SSH-ключ "${nextName}" уже существует`);
        }
      }

      const materialChanged = patch.privateKey !== undefined || patch.passphrase !== undefined;
      if (materialChanged && this._secrets) {
        // Новый материал: берём текущий (vault либо legacy) и накладываем патч.
        const current = await this._readCurrentMaterial(record);
        const material = materialOf(
          patch.privateKey ?? current.privateKey,
          patch.passphrase !== undefined ? patch.passphrase : current.passphrase,
        );
        if (record.secretRef) {
          await updateSshKeyVaultMaterial(this._secrets, record.secretRef, {
            keyName: record.name,
            material,
          });
        } else {
          record.secretRef = await createSshKeyVaultSecret({
            secrets: this._secrets,
            id: record.id,
            name: record.name,
            material,
          });
        }
        // Материал теперь в vault — legacy-поля из записи убираем (дубля нет).
        delete record.privateKey;
        delete record.passphrase;
      } else if (materialChanged) {
        const key = await this._masterKey();
        if (patch.privateKey !== undefined) {
          record.privateKey = encryptSecret(patch.privateKey, key);
        }
        if (patch.passphrase !== undefined) {
          record.passphrase = encryptSecret(patch.passphrase, key);
        }
      }
      if (nextName !== undefined) record.name = nextName;
      if (patch.type !== undefined) record.type = patch.type;
      if (patch.agentIds !== undefined) record.agentIds = [...patch.agentIds];
      // PROP-124: политика ключа (пустое поле в patch = «не менять»).
      if (patch.usages !== undefined) record.usages = normalizeSshKeyUsages(patch.usages);
      if (patch.allowHosts !== undefined) {
        record.allowHosts = normalizeSshKeyAllowHosts(patch.allowHosts);
      }
      if (patch.allowPorts !== undefined) {
        record.allowPorts = normalizeSshKeyAllowPorts(patch.allowPorts);
      }
      record.updatedAt = nowISO();

      await this._store.save(id, record);
      return toMeta(record);
    } finally {
      this._writeLock.release();
    }
  }

  /** Удаляет ключ и (если на секрет никто не ссылается) его запись в vault. */
  async delete(id: string): Promise<boolean> {
    await this._writeLock.acquire();
    try {
      const record = await this._store.load(id);
      if (!record) return false;
      await this._store.delete(id);
      // PROP-145 (фаза 5a): секрет удаляется последним и только если на него не
      // ссылается другая запись (ссылка в модели одна на ключ, но проверяем факт).
      const ref = record.secretRef;
      if (ref && this._secrets) {
        const others = (await this._store.list()).filter(
          (item) => item.id !== id && item.secretRef?.secretId === ref.secretId,
        );
        if (others.length === 0) await removeSshKeyVaultSecret(this._secrets, ref);
      }
      return true;
    } finally {
      this._writeLock.release();
    }
  }

  /**
   * PROP-145 (фаза 5a): внутренняя операция хранилища — поставить ссылку на
   * vault-секрет (миграция) и, по флагу, удалить legacy-материал после сверки.
   */
  async assignSecretRef(
    id: string,
    ref: SshKeySecretRef,
    opts: { purgeMaterial?: boolean } = {},
  ): Promise<boolean> {
    await this._writeLock.acquire();
    try {
      const record = await this._store.load(id);
      if (!record) return false;
      record.secretRef = ref;
      if (opts.purgeMaterial === true) {
        delete record.privateKey;
        delete record.passphrase;
      }
      record.updatedAt = nowISO();
      await this._store.save(id, record);
      return true;
    } finally {
      this._writeLock.release();
    }
  }

  /** Привязывает агента к ключу (идемпотентно). */
  async linkAgent(id: string, agentId: string): Promise<SSHKeyMeta | null> {
    return this._mutateAgentIds(id, (ids) => (ids.includes(agentId) ? ids : [...ids, agentId]));
  }

  /** Отвязывает агента от ключа (идемпотентно). */
  async unlinkAgent(id: string, agentId: string): Promise<SSHKeyMeta | null> {
    return this._mutateAgentIds(id, (ids) => ids.filter((a) => a !== agentId));
  }

  /**
   * Расшифрованные секреты — ТОЛЬКО для подстановки в git.
   *
   * PROP-145 (фаза 5a): переехавший ключ читается из vault (`secretRef`);
   * legacy-запись — прежним путём (расшифровка из файла) с предупреждением
   * «перенесите». Ссылка без порта секретов — fail-closed (`decrypt_failed`):
   * расшифровать нечем, подставлять пустой ключ нельзя.
   */
  async reveal(id: string): Promise<{ privateKey: string; passphrase?: string } | null> {
    const record = await this._store.load(id);
    if (!record) return null;

    if (record.secretRef) {
      if (!this._secrets) {
        throw new SSHKeyStoreError(
          'decrypt_failed',
          `Материал SSH-ключа «${record.name}» лежит в vault, но порт секретов не подключён`,
        );
      }
      return readSshKeyVaultMaterial(this._secrets, record.secretRef, record.name);
    }

    warnLegacySshKey(record);
    const key = await this._masterKey();
    if (!hasLegacySshKeyMaterial(record)) {
      throw new SSHKeyStoreError(
        'decrypt_failed',
        `У SSH-ключа «${record.name}» нет материала (ни vault, ни legacy)`,
      );
    }
    try {
      const privateKey = decryptSecret(record.privateKey as string, key);
      const passphrase =
        record.passphrase === undefined ? undefined : decryptSecret(record.passphrase, key);
      return passphrase === undefined ? { privateKey } : { privateKey, passphrase };
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  /**
   * Текущий материал записи (для частичного обновления секретов): vault → legacy.
   * Legacy-путь — тот же, что у `reveal` (расшифровка в записи, warn один раз).
   */
  private async _readCurrentMaterial(record: SSHKey): Promise<SshKeyMaterial> {
    if (record.secretRef) {
      if (!this._secrets) {
        throw new SSHKeyStoreError(
          'decrypt_failed',
          `Материал SSH-ключа «${record.name}» лежит в vault, но порт секретов не подключён`,
        );
      }
      return readSshKeyVaultMaterial(this._secrets, record.secretRef, record.name);
    }
    warnLegacySshKey(record);
    const key = await this._masterKey();
    if (!hasLegacySshKeyMaterial(record)) {
      throw new SSHKeyStoreError(
        'decrypt_failed',
        `У SSH-ключа «${record.name}» нет материала (ни vault, ни legacy)`,
      );
    }
    try {
      const privateKey = decryptSecret(record.privateKey as string, key);
      const passphrase =
        record.passphrase === undefined ? undefined : decryptSecret(record.passphrase, key);
      return materialOf(privateKey, passphrase);
    } catch (err) {
      throw mapCryptoError(err);
    }
  }

  private async _mutateAgentIds(
    id: string,
    mutate: (ids: string[]) => string[],
  ): Promise<SSHKeyMeta | null> {
    await this._writeLock.acquire();
    try {
      const record = await this._store.load(id);
      if (!record) return null;
      record.agentIds = mutate([...record.agentIds]);
      record.updatedAt = nowISO();
      await this._store.save(id, record);
      return toMeta(record);
    } finally {
      this._writeLock.release();
    }
  }

  private _masterKey(): Promise<Buffer> {
    // PROP-145: ротация ключа в этом же процессе сбрасывает процесс-глобальный
    // кэш — локальный кэш стора тогда устарел (иначе шифровали бы старым).
    const generation = masterKeyCacheGenerationValue();
    if (!this._masterKeyPromise || this._masterKeyGeneration !== generation) {
      this._masterKeyGeneration = generation;
      this._masterKeyPromise = resolveMasterKey({
        dataDir: this._dataDir,
        secretKey: this._secretKey,
        env: this._env,
      })
        .then((result) => result.key)
        .catch((err: unknown) => {
          this._masterKeyPromise = undefined;
          throw mapCryptoError(err);
        });
    }
    return this._masterKeyPromise;
  }
}

function toMeta(record: SSHKey): SSHKeyMeta {
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    agentIds: [...record.agentIds],
    // PROP-124: нормализация при чтении — у ключей, созданных до Ф1, полей нет:
    // `usages` → `['git']` (fail-closed), `allowHosts`/`allowPorts` → `[]`.
    usages: normalizeSshKeyUsages(record.usages),
    allowHosts: normalizeSshKeyAllowHosts(record.allowHosts),
    allowPorts: normalizeSshKeyAllowPorts(record.allowPorts),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * PROP-124: проверка политики ключа (типы использования, правила хостов,
 * порты). Отказ — `SSHKeyStoreError('invalid')` → `400 VALIDATION_ERROR`.
 */
function assertValidPolicy(input: {
  usages?: SSHKeyCreateRequest['usages'];
  allowHosts?: SSHKeyCreateRequest['allowHosts'];
  allowPorts?: SSHKeyCreateRequest['allowPorts'];
}): void {
  const result = validateSshKeyPolicy(input);
  if (!result.ok) {
    throw new SSHKeyStoreError('invalid', result.message);
  }
}

function assertNonEmptyPrivateKey(privateKey: string): void {
  if (!privateKey || privateKey.trim() === '') {
    throw new SSHKeyStoreError('invalid', 'Приватный ключ не может быть пустым');
  }
}

/**
 * Материал ключа в канонической форме: пустая passphrase — «passphrase нет»
 * (в vault это отсутствие второго секрета, `refreshValue: ''`).
 */
function materialOf(privateKey: string, passphrase: string | undefined): SshKeyMaterial {
  return passphrase === undefined || passphrase === ''
    ? { privateKey }
    : { privateKey, passphrase };
}

function mapCryptoError(err: unknown): SSHKeyStoreError {
  if (err instanceof SSHKeyStoreError) return err;
  if (err instanceof CryptoError) {
    return new SSHKeyStoreError(
      err.code === 'encryption_unavailable' ? 'encryption_unavailable' : 'decrypt_failed',
      err.message,
    );
  }
  return new SSHKeyStoreError('decrypt_failed', 'Не удалось расшифровать секрет');
}

type FieldRotation =
  | { value: string; kind: 'rotated' | 'upgraded' | 'unchanged' }
  | { invalid: true };

/**
 * Перешифровывает одно поле: plaintext → шифр новым ключом (upgraded);
 * уже новый шифр → без изменений; старый шифр → расшифровать старым и
 * зашифровать новым (rotated); иначе — invalid (preflight-failure).
 */
function rotateToken(token: string, oldKey: Buffer, newKey: Buffer): FieldRotation {
  if (!isEncrypted(token)) {
    return { value: encryptSecret(token, newKey), kind: 'upgraded' };
  }
  try {
    decryptSecret(token, newKey);
    return { value: token, kind: 'unchanged' };
  } catch {
    // Не расшифровывается новым — пробуем старым.
  }
  try {
    const plaintext = decryptSecret(token, oldKey);
    return { value: encryptSecret(plaintext, newKey), kind: 'rotated' };
  } catch {
    return { invalid: true };
  }
}

/** Планирует ротацию одной записи; при нерасшифровываемом поле пишет id в `failures`. */
function planRecordRotation(
  record: SSHKey,
  oldKey: Buffer,
  newKey: Buffer,
  failures: Set<string>,
): { record: SSHKey; changed: boolean; kind: 'rotated' | 'upgraded' | 'skipped' } | null {
  const next: SSHKey = { ...record };
  let rotated = false;
  let upgraded = false;

  const fields: Array<'privateKey' | 'passphrase'> = ['privateKey', 'passphrase'];
  for (const field of fields) {
    const token = record[field];
    if (token === undefined) continue;
    const result = rotateToken(token, oldKey, newKey);
    if ('invalid' in result) {
      failures.add(record.id);
      return null;
    }
    if (result.kind === 'unchanged') continue;
    if (field === 'privateKey') next.privateKey = result.value;
    else next.passphrase = result.value;
    if (result.kind === 'rotated') rotated = true;
    else upgraded = true;
  }

  if (rotated) return { record: next, changed: true, kind: 'rotated' };
  if (upgraded) return { record: next, changed: true, kind: 'upgraded' };
  return { record: next, changed: false, kind: 'skipped' };
}
