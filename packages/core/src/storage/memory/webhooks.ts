/**
 * In-memory реализации портов исходящих webhooks (ADR-096, шаг W2.2).
 *
 * Чистая реализация без модулей ФС (`fs`/`path`). Семантика повторяет файловую
 * (`WebhookStore`/`WebhookDeliveryStore`): уникальность `label`
 * (регистронезависимо) → `WebhookConflictError`, signing-секрет `whsec_…`
 * отдаётся единожды при `create`/`regenerateSecret`, append-журнал доставок в
 * порядке добавления с `slice(-N)` и retention-prune по `createdAt`.
 *
 * PROP-145 (фаза 5b): при переданном порте секретов signing-значение живёт в
 * vault (как у файлового и SQL-бэкендов: `kind: 'token'`, имя `webhook-<id>`,
 * в записи — `secretRef`). Без порта секретов сохраняется прежнее поведение:
 * секрет лежит в памяти процесса как есть (шифровать нечего — состояние живёт в
 * процессе), `getSecret` возвращает его напрямую. Имя доменного конфликта
 * (`WebhookConflictError`) совпадает — импортируется из файлового стора.
 */

import { randomBytes } from 'node:crypto';
import type {
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionPatch,
  WebhookDelivery,
  WebhookSecretRef,
  WebhookSubscription,
  WebhookSubscriptionCreated,
} from '@itphx/synth-shared';
import { WEBHOOK_SECRET_PREFIX, generateId, nowISO } from '@itphx/synth-shared';
import type {
  VaultSecretRepository,
  WebhookDeliveryRepository,
  WebhookRepository,
  WebhookSecretPlacement,
  WebhookSecretRefWriter,
} from '../ports/index.js';
import { WebhookConflictError } from '../webhook-store.js';
import {
  createWebhookVaultSecret,
  isWebhookSecretRef,
  readWebhookVaultSecret,
  removeWebhookVaultSecret,
  updateWebhookVaultSecret,
  warnLegacyWebhook,
} from '../../security/webhook-vault.js';

const SECRET_PREFIX_VISIBLE = 12;

/**
 * Внутренняя запись подписки: публичные поля + секрет.
 *
 * PROP-145 (фаза 5b): `secretRef` — ссылка на vault; `secret` — legacy-значение
 * (plaintext в памяти: шифровать нечего, а совместимость с прежним тестом/путём
 * сохраняется).
 */
interface MemoryWebhookRecord extends WebhookSubscription {
  secret?: string;
  secretRef?: WebhookSecretRef;
}

/** Порт реестра подписок webhooks поверх `Map` (семантика `WebhookStore`). */
export class MemoryWebhookRepository implements WebhookRepository, WebhookSecretRefWriter {
  private readonly _subscriptions = new Map<string, MemoryWebhookRecord>();

  constructor(private readonly _secrets?: VaultSecretRepository) {}

  private _toPublic(record: MemoryWebhookRecord): WebhookSubscription {
    const { secret, secretRef, ...pub } = record;
    void secret;
    void secretRef;
    return structuredClone(pub);
  }

  private _assertLabelUnique(label: string, excludeId?: string): void {
    const target = label.trim().toLowerCase();
    for (const record of this._subscriptions.values()) {
      if (record.id !== excludeId && (record.label ?? '').trim().toLowerCase() === target) {
        throw new WebhookConflictError(label);
      }
    }
  }

  private _applyEnabled(record: MemoryWebhookRecord, enabled: boolean): void {
    record.enabled = enabled;
    if (enabled) delete record.disabledAt;
    else record.disabledAt = nowISO();
  }

  private _newSecretValue(): string {
    return `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('base64url')}`;
  }

  async list(): Promise<WebhookSubscription[]> {
    return [...this._subscriptions.values()].map((s) => this._toPublic(s));
  }

  async get(id: string): Promise<WebhookSubscription | null> {
    const record = this._subscriptions.get(id);
    return record ? this._toPublic(record) : null;
  }

  async create(input: CreateWebhookSubscriptionInput, createdBy: string): Promise<WebhookSubscriptionCreated> {
    const label = (input.label ?? '').trim();
    if (!label) throw new Error('label обязателен');
    const id = `whk_${generateId()}`;
    const secret = this._newSecretValue();
    // PROP-145 (фаза 5b): с портом секретов материал — в vault, в записи — ссылка.
    const secretRef = this._secrets
      ? await createWebhookVaultSecret({
        secrets: this._secrets,
        subscriptionId: id,
        label,
        secret,
        createdBy: createdBy || 'system',
      })
      : undefined;
    const record: MemoryWebhookRecord = {
      id,
      label,
      ...(input.description !== undefined ? { description: input.description } : {}),
      url: input.url,
      events: [...(input.events ?? [])],
      enabled: input.enabled ?? true,
      secretPrefix: `${secret.slice(0, SECRET_PREFIX_VISIBLE)}…`,
      createdBy,
      createdAt: nowISO(),
      ...(secretRef !== undefined ? { secretRef } : { secret }),
    };
    try {
      this._assertLabelUnique(label);
    } catch (err) {
      if (secretRef && this._secrets) await removeWebhookVaultSecret(this._secrets, secretRef);
      throw err;
    }
    this._subscriptions.set(record.id, record);
    return { ...this._toPublic(record), secret };
  }

  async update(id: string, patch: UpdateWebhookSubscriptionPatch): Promise<WebhookSubscription | null> {
    const record = this._subscriptions.get(id);
    if (!record) return null;

    if (patch.label !== undefined) {
      const label = patch.label.trim();
      if (!label) throw new Error('label обязателен');
      this._assertLabelUnique(label, id);
      record.label = label;
    }
    if (patch.description !== undefined) {
      if (patch.description === null) delete record.description;
      else record.description = patch.description;
    }
    if (patch.url !== undefined) record.url = patch.url;
    if (patch.events !== undefined) record.events = [...patch.events];
    if (patch.enabled !== undefined) this._applyEnabled(record, patch.enabled);
    return this._toPublic(record);
  }

  async setEnabled(id: string, enabled: boolean): Promise<WebhookSubscription | null> {
    const record = this._subscriptions.get(id);
    if (!record) return null;
    this._applyEnabled(record, enabled);
    return this._toPublic(record);
  }

  async remove(id: string): Promise<boolean> {
    const record = this._subscriptions.get(id);
    if (!record) return false;
    this._subscriptions.delete(id);
    // PROP-145 (фаза 5b): вместе с подпиской уходит её vault-секрет (если на
    // него не ссылается другая запись — ссылка уникальна по построению).
    if (record.secretRef && this._secrets && !this._isRefUsed(record.secretRef)) {
      await removeWebhookVaultSecret(this._secrets, record.secretRef);
    }
    return true;
  }

  private _isRefUsed(ref: WebhookSecretRef): boolean {
    for (const record of this._subscriptions.values()) {
      if (record.secretRef?.secretId === ref.secretId) return true;
    }
    return false;
  }

  async regenerateSecret(id: string): Promise<WebhookSubscriptionCreated | null> {
    const record = this._subscriptions.get(id);
    if (!record) return null;
    const secret = this._newSecretValue();
    if (record.secretRef && this._secrets) {
      await updateWebhookVaultSecret(this._secrets, record.secretRef, { label: record.label, secret });
    } else if (this._secrets) {
      // Legacy-запись при подключённом порте: при ротации переводим в vault.
      record.secretRef = await createWebhookVaultSecret({
        secrets: this._secrets,
        subscriptionId: record.id,
        label: record.label,
        secret,
        createdBy: record.createdBy || 'system',
      });
      delete record.secret;
    } else {
      record.secret = secret;
    }
    record.secretPrefix = `${secret.slice(0, SECRET_PREFIX_VISIBLE)}…`;
    return { ...this._toPublic(record), secret };
  }

  async getSecret(id: string): Promise<string | null> {
    const record = this._subscriptions.get(id);
    if (!record) return null;
    if (record.secretRef) {
      if (!this._secrets) {
        throw new Error(
          `Signing-секрет подписки «${record.label}» лежит в vault, но порт секретов не подключён`,
        );
      }
      return readWebhookVaultSecret(this._secrets, record.secretRef, record.label);
    }
    if (record.secret === undefined) {
      throw new Error(`У подписки «${record.label}» нет signing-секрета (ни vault, ни legacy)`);
    }
    warnLegacyWebhook(record);
    return record.secret;
  }

  async touchDelivery(id: string, status: 'ok' | 'failed'): Promise<void> {
    const record = this._subscriptions.get(id);
    if (!record) return;
    record.lastDeliveryAt = nowISO();
    record.lastStatus = status;
  }

  /** PROP-145 (фаза 5b): раскладка секретов (без значений) — вход миграции/doctor. */
  async listSecretPlacements(): Promise<WebhookSecretPlacement[]> {
    return [...this._subscriptions.values()].map((record) => ({
      id: record.id,
      label: record.label ?? '',
      hasSecretRef: isWebhookSecretRef(record.secretRef),
      // id записи vault (не секрет) — для обратного индекса ссылок.
      ...(isWebhookSecretRef(record.secretRef) ? { secretId: record.secretRef.secretId } : {}),
      hasLegacySecret: typeof record.secret === 'string' && record.secret.trim() !== '',
    }));
  }

  /** PROP-145 (фаза 5b): поставить ссылку на vault-секрет (`purgeLegacy` — снять legacy). */
  async assignSecretRef(
    id: string,
    ref: WebhookSecretRef,
    opts: { purgeLegacy?: boolean } = {},
  ): Promise<boolean> {
    const record = this._subscriptions.get(id);
    if (!record) return false;
    record.secretRef = ref;
    if (opts.purgeLegacy === true) delete record.secret;
    return true;
  }
}

/** Порт append-журнала доставок webhooks поверх массива (семантика `WebhookDeliveryStore`). */
export class MemoryWebhookDeliveryRepository implements WebhookDeliveryRepository {
  private _deliveries: WebhookDelivery[] = [];

  async record(delivery: WebhookDelivery): Promise<void> {
    this._deliveries.push(structuredClone(delivery));
  }

  async list(limit?: number): Promise<WebhookDelivery[]> {
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
      return this._deliveries.map((d) => structuredClone(d));
    }
    return this._deliveries.slice(-Math.floor(limit)).map((d) => structuredClone(d));
  }

  async listBySubscription(subscriptionId: string, limit?: number): Promise<WebhookDelivery[]> {
    const entries = this._deliveries.filter((d) => d.subscriptionId === subscriptionId);
    if (limit === undefined || !Number.isFinite(limit) || limit <= 0) {
      return entries.map((d) => structuredClone(d));
    }
    return entries.slice(-Math.floor(limit)).map((d) => structuredClone(d));
  }

  async prune(retentionDays: number): Promise<number> {
    if (this._deliveries.length === 0) return 0;
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;

    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const kept = this._deliveries.filter((d) => {
      const t = Date.parse(d.createdAt);
      return Number.isNaN(t) ? true : t >= cutoff;
    });
    const removed = this._deliveries.length - kept.length;
    if (removed === 0) return 0;
    this._deliveries = kept;
    return removed;
  }
}
