import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type {
  WebhookSecretRef,
  WebhookSubscription,
  WebhookSubscriptionCreated,
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionPatch,
} from '@itphx/synth-shared';
import { WEBHOOK_SECRET_PREFIX } from '@itphx/synth-shared';
import { generateId, AsyncLock, atomicWrite, safeJsonParse, nowISO } from '@itphx/synth-shared';
import {
  MASTER_KEY_LENGTH,
  decryptSecret,
  encryptSecret,
  isEncrypted,
  masterKeyCacheGenerationValue,
  resolveMasterKey,
} from '../security/crypto.js';
import type {
  WebhookRepository,
  WebhookSecretPlacement,
  WebhookSecretRefWriter,
} from './ports/webhook-repository.js';
import type { VaultSecretRepository } from './ports/vault-secret-repository.js';
import {
  createWebhookVaultSecret,
  isWebhookSecretRef,
  readWebhookVaultSecret,
  removeWebhookVaultSecret,
  updateWebhookVaultSecret,
  warnLegacyWebhook,
} from '../security/webhook-vault.js';

/** ADR-052 (этап II): версия схемы файла подписок webhooks (для будущей миграции ADR-096). */
export const WEBHOOKS_SCHEMA_VERSION = 1;

const SECRET_PREFIX_VISIBLE = 12;

export interface WebhookStoreConfig {
  dataDir: string;
  /** Явный мастер-ключ (base64 32 Б / hex 64); пусто — env/файл. */
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * PROP-145 (фаза 5b): порт секретов (vault) — signing-секрет подписки живёт
   * там, запись несёт только `secretRef` + `secretPrefix`. Не задан — прежнее
   * поведение (секрет зашифрован в самой записи); так работают one-shot утилиты
   * и тесты, которым нужен именно legacy-путь.
   */
  secrets?: VaultSecretRepository;
}

/**
 * ADR-052 (этап II): конфликт метки подписки — метка неуникальна
 * (регистронезависимо) в пределах инстанса. Роуты маппят в 409 CONFLICT.
 */
export class WebhookConflictError extends Error {
  constructor(readonly label: string) {
    super(`Метка webhook уже используется: ${label}`);
    this.name = 'WebhookConflictError';
  }
}

/** Коды ошибок хранилища подписок webhooks. */
export type WebhookStoreErrorCode =
  /** Некорректный вход/ключ (например, мастер-ключ не 32 байта). */
  | 'invalid'
  /** Не удалось расшифровать signing-секрет (смена мастер-ключа, повреждение данных). */
  | 'decrypt_failed'
  /** Мастер-ключ недоступен/некорректен — запись секрета невозможна. */
  | 'encryption_unavailable'
  /**
   * Preflight ротации не пройден: подписка не расшифровывается ни старым, ни
   * новым мастер-ключом — операция прервана ДО записи.
   */
  | 'preflight_failed';

/** Типизированная ошибка хранилища подписок (секрет в тексте ошибки не фигурирует). */
export class WebhookStoreError extends Error {
  constructor(
    readonly code: WebhookStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WebhookStoreError';
  }
}

/** Опции ротации мастер-ключа подписок webhooks. */
export interface RotateWebhookKeyOptions {
  /** Предпросмотр: счётчики считаются, записи не сохраняются. */
  dryRun?: boolean;
}

/** Результат ротации мастер-ключа: счётчики подписок и id изменённых. */
export interface RotateWebhookKeyResult {
  /** Всего подписок в хранилище. */
  total: number;
  /** Подписок, где signing-секрет перешифрован старым→новым ключом. */
  rotated: number;
  /** Подписок, где plaintext-секрет зашифрован новым ключом («апгрейд»). */
  upgraded: number;
  /** Подписок, уже зашифрованных новым ключом (ничего не изменено). */
  skipped: number;
  /**
   * PROP-145 (фаза 5b): подписок, чей секрет живёт в vault — их материал
   * перешифровывает порт секретов (`VaultSecretRepository.rotateMasterKey`),
   * в файле подписок менять нечего.
   */
  vaultBacked: number;
  /** id подписок, которые были бы/были изменены (rotated + upgraded). */
  ids: string[];
}

/**
 * Внутренняя persisted-запись: публичные поля `WebhookSubscription` + секрет.
 *
 * PROP-145 (фаза 5b): signing-секрет живёт в vault, здесь — только
 * `secretRef` + `secretPrefix`. Legacy-поле `secret` (`enc:v1:…`) сохранено для
 * записей, которые ещё не переехали, и для стора, собранного без порта секретов.
 * Наружу ни то, ни другое не отдаётся.
 */
export interface WebhookRecord extends WebhookSubscription {
  /** Legacy: signing-секрет, зашифрованный at-rest (`enc:v1:…`). */
  secret?: string;
  /** PROP-145 (фаза 5b): ссылка на запись vault со signing-секретом. */
  secretRef?: WebhookSecretRef;
}

interface WebhooksFile {
  schemaVersion: number;
  subscriptions: WebhookRecord[];
}

/** Запись валидна, если у неё есть id/url и **хоть один** источник секрета. */
function isWebhookRecord(value: unknown): value is WebhookRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<WebhookRecord>;
  if (typeof record.id !== 'string' || typeof record.url !== 'string') return false;
  return typeof record.secret === 'string' || isWebhookSecretRef(record.secretRef);
}

/**
 * ADR-052 (этап II): реестр подписок на исходящие события.
 *
 * Хранится одним JSON-файлом `{dataDir}/webhooks/subscriptions.json` (ADR-005,
 * атомарная запись tmp→rename). В отличие от API-ключей (ADR-089/ADR-052), здесь
 * нельзя хранить sha256-хеш: HMAC-подпись доставки требует исходный секрет.
 *
 * **PROP-145 (фаза 5b):** секрет живёт в едином слое секретов (vault,
 * `VaultSecretRepository`, `kind: 'token'`, имя `webhook-<id>`), а в записи
 * остаются ссылка `secretRef` и `secretPrefix` (префикс для UI, секретом не
 * является). Legacy-раскладка (`secret` = `enc:v1:…` в самой записи) сохранена
 * для записей, которые ещё не переехали, и для стора без порта секретов:
 * чтение идёт прежним путём с предупреждением один раз на подписку. Модель
 * PG-ready (ADR-097): плоские записи со стабильным `id` и `schemaVersion`.
 */
export class WebhookStore implements WebhookRepository, WebhookSecretRefWriter {
  private _lock = new AsyncLock();
  private _masterKeyPromise?: Promise<Buffer>;
  /** Поколение кэша мастер-ключа, при котором получен `_masterKeyPromise` (PROP-145). */
  private _masterKeyGeneration = -1;

  constructor(private _config: WebhookStoreConfig) {}

  private _filePath(): string {
    return join(this._config.dataDir, 'webhooks', 'subscriptions.json');
  }

  /** Защита от path traversal в id. */
  private _validateId(id: string): void {
    if (!id || id.includes('..') || id.includes('/') || id.includes('\\')) {
      throw new Error(`Недопустимый id: ${id}`);
    }
  }

  private async _load(): Promise<WebhooksFile> {
    try {
      const raw = await readFile(this._filePath(), 'utf-8');
      const parsed = safeJsonParse<WebhooksFile | null>(raw, null);
      if (!parsed || !Array.isArray(parsed.subscriptions)) {
        return { schemaVersion: WEBHOOKS_SCHEMA_VERSION, subscriptions: [] };
      }
      return {
        schemaVersion: parsed.schemaVersion ?? WEBHOOKS_SCHEMA_VERSION,
        subscriptions: parsed.subscriptions.filter(isWebhookRecord),
      };
    } catch {
      return { schemaVersion: WEBHOOKS_SCHEMA_VERSION, subscriptions: [] };
    }
  }

  private async _save(file: WebhooksFile): Promise<void> {
    const path = this._filePath();
    await mkdir(dirname(path), { recursive: true });
    const data = JSON.stringify(
      { schemaVersion: WEBHOOKS_SCHEMA_VERSION, subscriptions: file.subscriptions },
      null,
      2,
    );
    await atomicWrite(
      (p, d) => writeFile(p, d, 'utf-8'),
      (o, n) => rename(o, n),
      path,
      data,
    );
  }

  /** Убирает секрет/ссылки из внутренней записи — публичное представление. */
  private _toPublic(record: WebhookRecord): WebhookSubscription {
    const { secret, secretRef, ...pub } = record;
    void secret;
    void secretRef;
    return pub;
  }

  /** Нормализованный ключ метки: trim + lower-case (регистронезависимая уникальность). */
  private _labelKey(label: string): string {
    return label.trim().toLowerCase();
  }

  /** Бросает `WebhookConflictError`, если `label` уже занята другой подпиской. */
  private _assertLabelUnique(file: WebhooksFile, label: string, excludeId?: string): void {
    const target = this._labelKey(label);
    const conflict = file.subscriptions.some(
      (s) => s.id !== excludeId && this._labelKey(s.label ?? '') === target,
    );
    if (conflict) throw new WebhookConflictError(label);
  }

  private _normalizeLabel(label: string | undefined): string {
    const normalized = label?.trim() ?? '';
    if (!normalized) throw new Error('label обязателен');
    return normalized;
  }

  private _masterKey(): Promise<Buffer> {
    // PROP-145: ротация ключа в этом же процессе сбрасывает процесс-глобальный
    // кэш — локальный кэш стора тогда устарел (иначе шифровали бы старым).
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
          throw err;
        });
    }
    return this._masterKeyPromise;
  }

  /** Новое signing-значение подписки (`whsec_<base64url>`). */
  private _newSecretValue(): string {
    return `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('base64url')}`;
  }

  /** Публичные метаданные всех подписок. */
  async list(): Promise<WebhookSubscription[]> {
    const file = await this._load();
    return file.subscriptions.map((s) => this._toPublic(s));
  }

  /** Публичные метаданные подписки либо `null`. */
  async get(id: string): Promise<WebhookSubscription | null> {
    const file = await this._load();
    const record = file.subscriptions.find((s) => s.id === id);
    return record ? this._toPublic(record) : null;
  }

  /**
   * Создаёт подписку: генерирует signing-секрет `whsec_<base64url>`, сохраняет
   * его в vault (PROP-145 фаза 5b; без порта секретов — зашифрованным в записи)
   * и возвращает публичные метаданные + plaintext (единственный раз). Метка
   * `label` обязательна и уникальна глобально по инстансу
   * (регистронезависимо) — иначе `WebhookConflictError`.
   */
  async create(
    input: CreateWebhookSubscriptionInput,
    createdBy: string,
  ): Promise<WebhookSubscriptionCreated> {
    const label = this._normalizeLabel(input.label);
    const secrets = this._config.secrets;
    // Мастер-ключ нужен только legacy-раскладке: с портом секретов шифрует он.
    const key = secrets ? undefined : await this._masterKey();
    const id = `whk_${generateId()}`;
    const secret = this._newSecretValue();
    const secretRef = secrets
      ? await createWebhookVaultSecret({
        secrets,
        subscriptionId: id,
        label,
        secret,
        createdBy: createdBy || 'system',
      })
      : undefined;

    await this._lock.acquire();
    try {
      const record: WebhookRecord = {
        id,
        label,
        ...(input.description !== undefined ? { description: input.description } : {}),
        url: input.url,
        events: [...(input.events ?? [])],
        enabled: input.enabled ?? true,
        secretPrefix: `${secret.slice(0, SECRET_PREFIX_VISIBLE)}…`,
        createdBy,
        createdAt: nowISO(),
        ...(secretRef !== undefined ? { secretRef } : {}),
        ...(key !== undefined ? { secret: encryptSecret(secret, key) } : {}),
      };

      const file = await this._load();
      this._assertLabelUnique(file, label);
      file.subscriptions.push(record);
      await this._save(file);

      return { ...this._toPublic(record), secret };
    } catch (err) {
      // Запись в vault уже создана, а подписка не сохранилась (конфликт метки) —
      // убираем сироту, чтобы не копить секреты без владельца.
      if (secretRef && secrets) await removeWebhookVaultSecret(secrets, secretRef);
      throw err;
    } finally {
      this._lock.release();
    }
  }

  /**
   * Обновляет поля подписки. `null` для `description` — сброс; `undefined` — не
   * трогать. Смена `label` проверяется на глобальную уникальность (исключая саму
   * запись). Возвращает обновлённые метаданные либо `null`, если подписки нет.
   */
  async update(id: string, patch: UpdateWebhookSubscriptionPatch): Promise<WebhookSubscription | null> {
    await this._lock.acquire();
    try {
      const file = await this._load();
      const record = file.subscriptions.find((s) => s.id === id);
      if (!record) return null;

      if (patch.label !== undefined) {
        const label = this._normalizeLabel(patch.label);
        this._assertLabelUnique(file, label, id);
        record.label = label;
      }
      if (patch.description !== undefined) {
        if (patch.description === null) delete record.description;
        else record.description = patch.description;
      }
      if (patch.url !== undefined) record.url = patch.url;
      if (patch.events !== undefined) record.events = [...patch.events];
      if (patch.enabled !== undefined) this._applyEnabled(record, patch.enabled);

      await this._save(file);
      return this._toPublic(record);
    } finally {
      this._lock.release();
    }
  }

  /** Мягкое включение/отключение подписки; `null`, если подписки нет. */
  async setEnabled(id: string, enabled: boolean): Promise<WebhookSubscription | null> {
    await this._lock.acquire();
    try {
      const file = await this._load();
      const record = file.subscriptions.find((s) => s.id === id);
      if (!record) return null;
      this._applyEnabled(record, enabled);
      await this._save(file);
      return this._toPublic(record);
    } finally {
      this._lock.release();
    }
  }

  /**
   * Удаление подписки; `true`, если существовала.
   *
   * PROP-145 (фаза 5b): вместе с записью удаляется её vault-секрет — но только
   * если на него не ссылается другая запись (ссылка уникальна по построению,
   * проверка всё же есть: «мусор» в vault лучше оставить, чем сломать живую
   * подписку).
   */
  async remove(id: string): Promise<boolean> {
    this._validateId(id);
    const secrets = this._config.secrets;
    let removedRef: WebhookSecretRef | undefined;
    await this._lock.acquire();
    try {
      const file = await this._load();
      const target = file.subscriptions.find((s) => s.id === id);
      const next = file.subscriptions.filter((s) => s.id !== id);
      if (next.length === file.subscriptions.length) return false;
      file.subscriptions = next;
      await this._save(file);
      if (target?.secretRef && secrets && !this._isRefUsed(next, target.secretRef)) {
        removedRef = target.secretRef;
      }
    } finally {
      this._lock.release();
    }
    if (removedRef && secrets) await removeWebhookVaultSecret(secrets, removedRef);
    return true;
  }

  /** Ссылается ли какая-то из записей на этот vault-секрет. */
  private _isRefUsed(records: readonly WebhookRecord[], ref: WebhookSecretRef): boolean {
    return records.some((record) => record.secretRef?.secretId === ref.secretId);
  }

  /**
   * Ротация signing-секрета: генерирует новый `whsec_…`, сохраняет его в vault
   * (PROP-145 фаза 5b; legacy — в записи) и возвращает публичные метаданные +
   * plaintext (единственный раз). `null`, если подписки нет.
   *
   * Старое значение: при vault-раскладке ссылка та же (материал перезаписан),
   * при legacy — перешифрован в записи. Прежний секрет после ротации не
   * используется ни одной подписью (значение принадлежит только этой подписке).
   */
  async regenerateSecret(id: string): Promise<WebhookSubscriptionCreated | null> {
    const secrets = this._config.secrets;
    await this._lock.acquire();
    try {
      const file = await this._load();
      const record = file.subscriptions.find((s) => s.id === id);
      if (!record) return null;
      const secret = this._newSecretValue();
      if (record.secretRef && secrets) {
        await updateWebhookVaultSecret(secrets, record.secretRef, { label: record.label, secret });
      } else if (secrets && !record.secretRef) {
        // Legacy-запись, а порт секретов уже есть: при ротации переводим её в
        // vault (значение всё равно меняется), legacy-секрет удаляем.
        record.secretRef = await createWebhookVaultSecret({
          secrets,
          subscriptionId: record.id,
          label: record.label,
          secret,
          createdBy: record.createdBy || 'system',
        });
        delete record.secret;
      } else {
        record.secret = encryptSecret(secret, await this._masterKey());
      }
      record.secretPrefix = `${secret.slice(0, SECRET_PREFIX_VISIBLE)}…`;
      await this._save(file);
      return { ...this._toPublic(record), secret };
    } finally {
      this._lock.release();
    }
  }

  /**
   * Расшифрованный signing-секрет подписки (только для доставки). Неизвестный
   * id — `null`; повреждённый/чужой ключ шифрования — исключение криптослоя.
   *
   * PROP-145 (фаза 5b): vault-backed подписка — `reveal` через порт секретов,
   * legacy — прежним путём (расшифровка из записи) с однократным предупреждением.
   */
  async getSecret(id: string): Promise<string | null> {
    const file = await this._load();
    const record = file.subscriptions.find((s) => s.id === id);
    if (!record) return null;
    if (record.secretRef) {
      const secrets = this._config.secrets;
      if (!secrets) {
        // Стор собран без порта секретов, а запись ссылается на vault: читать
        // нечего и подписывать «вслепую» нельзя — fail-closed.
        throw new WebhookStoreError(
          'decrypt_failed',
          `Signing-секрет подписки «${record.label}» лежит в vault, но порт секретов не подключён`,
        );
      }
      return readWebhookVaultSecret(secrets, record.secretRef, record.label);
    }
    const legacy = record.secret;
    if (legacy === undefined) {
      throw new WebhookStoreError(
        'decrypt_failed',
        `У подписки «${record.label}» нет signing-секрета (ни vault, ни legacy)`,
      );
    }
    warnLegacyWebhook(record);
    const key = await this._masterKey();
    return isEncrypted(legacy) ? decryptSecret(legacy, key) : legacy;
  }

  /** Best-effort отметка последней доставки (`lastDeliveryAt`/`lastStatus`). */
  async touchDelivery(id: string, status: 'ok' | 'failed'): Promise<void> {
    await this._lock.acquire();
    try {
      const file = await this._load();
      const record = file.subscriptions.find((s) => s.id === id);
      if (!record) return;
      record.lastDeliveryAt = nowISO();
      record.lastStatus = status;
      await this._save(file);
    } finally {
      this._lock.release();
    }
  }

  /**
   * PROP-145 (фаза 5b): раскладка секретов всех подписок (без значений) — вход
   * миграции `migrateWebhookSecretsToVault` и проверки `webhooks-vault`.
   */
  async listSecretPlacements(): Promise<WebhookSecretPlacement[]> {
    const file = await this._load();
    return file.subscriptions.map((record) => ({
      id: record.id,
      label: record.label ?? '',
      hasSecretRef: isWebhookSecretRef(record.secretRef),
      // id записи vault (не секрет) — для обратного индекса ссылок.
      ...(isWebhookSecretRef(record.secretRef) ? { secretId: record.secretRef.secretId } : {}),
      hasLegacySecret: typeof record.secret === 'string' && record.secret.trim() !== '',
    }));
  }

  /**
   * PROP-145 (фаза 5b): записать ссылку на vault-секрет; `purgeLegacy` —
   * удалить legacy-секрет из записи (вызывающий уже сверил материал).
   *
   * @returns `false`, если подписки нет (удалена параллельно).
   */
  async assignSecretRef(
    id: string,
    ref: WebhookSecretRef,
    opts: { purgeLegacy?: boolean } = {},
  ): Promise<boolean> {
    await this._lock.acquire();
    try {
      const file = await this._load();
      const record = file.subscriptions.find((s) => s.id === id);
      if (!record) return false;
      record.secretRef = ref;
      if (opts.purgeLegacy === true) delete record.secret;
      await this._save(file);
      return true;
    } finally {
      this._lock.release();
    }
  }

  /**
   * Ротация мастер-ключа (one-shot) — по образцу
   * `ExternalCredentialStore.rotateMasterKey`/`SSHKeyStore.rotateMasterKey`.
   *
   * PROP-145 (фаза 5b): владельцем материала signing-секретов теперь является
   * vault, поэтому ротация **делегируется** порту секретов
   * (`VaultSecretRepository.rotateMasterKey`), а сама подписка хранит только
   * ссылку — в файле подписок менять нечего (счётчик `vaultBacked`).
   *
   * Legacy-записи (секрет ещё в файле, `enc:v1:…`) перешифровываются прежним
   * путём: сначала **preflight по всем legacy-подпискам** (каждый секрет должен
   * расшифровываться новым либо старым ключом; иначе `preflight_failed` со
   * списком id и **ничего не записывается**), затем перешифровка старым→новым
   * (идемпотентно: уже новые — `skipped`). `dryRun` — без записи в файл и без
   * ротации vault.
   */
  async rotateMasterKey(
    oldKey: Buffer,
    newKey: Buffer,
    opts: RotateWebhookKeyOptions = {},
  ): Promise<RotateWebhookKeyResult> {
    if (oldKey.length !== MASTER_KEY_LENGTH || newKey.length !== MASTER_KEY_LENGTH) {
      throw new WebhookStoreError('invalid', 'Мастер-ключ должен быть 32 байта');
    }

    await this._lock.acquire();
    try {
      const file = await this._load();
      const failures = new Set<string>();
      const planned: Array<{
        record: WebhookRecord;
        changed: boolean;
        kind: 'rotated' | 'upgraded' | 'skipped';
      }> = [];
      const vaultBacked = file.subscriptions.filter((s) => isWebhookSecretRef(s.secretRef)).length;

      // Preflight по legacy-записям: планируем все изменения в памяти.
      for (const record of file.subscriptions) {
        if (isWebhookSecretRef(record.secretRef)) continue;
        const item = planSubscriptionRotation(record, oldKey, newKey, failures);
        if (item) planned.push(item);
      }

      if (failures.size > 0) {
        throw new WebhookStoreError(
          'preflight_failed',
          `Не удалось расшифровать signing-секреты webhooks (ни старым, ни новым ключом): ${[...failures].sort().join(', ')}`,
        );
      }

      let rotated = 0;
      let upgraded = 0;
      let skipped = vaultBacked;
      const ids: string[] = [];
      let dirty = false;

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
        if (!item.changed) continue;
        dirty = true;
        const index = file.subscriptions.findIndex((s) => s.id === item.record.id);
        if (index >= 0) file.subscriptions[index] = item.record;
      }

      // Vault-материал перешифровывает порт секретов (он владеет своими шардами).
      const secrets = this._config.secrets;
      if (!opts.dryRun && secrets && vaultBacked > 0) {
        try {
          await secrets.rotateMasterKey(oldKey.toString('base64'), newKey.toString('base64'));
        } catch (err) {
          throw new WebhookStoreError(
            'preflight_failed',
            `Ротация секретов vault не выполнена: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Запись файла подписок — одна атомарная перезапись (ADR-005, tmp→rename).
      if (dirty && !opts.dryRun) {
        await this._save(file);
      }

      return { total: file.subscriptions.length, rotated, upgraded, skipped, vaultBacked, ids };
    } finally {
      this._lock.release();
    }
  }

  private _applyEnabled(record: WebhookRecord, enabled: boolean): void {
    record.enabled = enabled;
    if (enabled) {
      delete record.disabledAt;
    } else {
      record.disabledAt = nowISO();
    }
  }
}

type WebhookSecretRotation =
  | { value: string; kind: 'rotated' | 'upgraded' | 'unchanged' }
  | { invalid: true };

/**
 * Перешифровывает signing-секрет подписки: plaintext → шифр новым ключом
 * (upgraded); уже новый шифр → без изменений; старый шифр → расшифровать
 * старым и зашифровать новым (rotated); иначе — invalid (preflight-отказ).
 */
function rotateWebhookSecret(
  secret: string,
  oldKey: Buffer,
  newKey: Buffer,
): WebhookSecretRotation {
  if (!isEncrypted(secret)) {
    return { value: encryptSecret(secret, newKey), kind: 'upgraded' };
  }
  try {
    decryptSecret(secret, newKey);
    return { value: secret, kind: 'unchanged' };
  } catch {
    // Не расшифровывается новым — пробуем старым.
  }
  try {
    const plaintext = decryptSecret(secret, oldKey);
    return { value: encryptSecret(plaintext, newKey), kind: 'rotated' };
  } catch {
    return { invalid: true };
  }
}

/**
 * Планирует ротацию одной legacy-подписки; при нерасшифровываемом секрете пишет
 * id в `failures` (preflight-отказ). Подписка без legacy-секрета (дефект данных)
 * — тоже отказ: доказать, что материал цел, нечем.
 */
function planSubscriptionRotation(
  record: WebhookRecord,
  oldKey: Buffer,
  newKey: Buffer,
  failures: Set<string>,
): { record: WebhookRecord; changed: boolean; kind: 'rotated' | 'upgraded' | 'skipped' } | null {
  if (record.secret === undefined) {
    failures.add(record.id);
    return null;
  }
  const result = rotateWebhookSecret(record.secret, oldKey, newKey);
  if ('invalid' in result) {
    failures.add(record.id);
    return null;
  }
  if (result.kind === 'unchanged') return { record, changed: false, kind: 'skipped' };
  // `secretPrefix` не меняется: plaintext-секрет при ротации тот же.
  const next: WebhookRecord = { ...record, secret: result.value };
  return { record: next, changed: true, kind: result.kind };
}
