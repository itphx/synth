/**
 * PG-реализация портов исходящих webhooks (ADR-097, волна 3b):
 * `webhooks`/`webhookDeliveries`.
 *
 * Семантика повторяет файловые реализации core (`WebhookStore`,
 * `WebhookDeliveryStore`): `label` уникальна глобально (регистронезависимо) →
 * доменная `WebhookConflictError`; журнал доставок — append-only, `list(limit)` →
 * последние N.
 *
 * PROP-145 (фаза 5b): signing-секрет `whsec_…` живёт в едином слое секретов
 * (vault, `kind: 'token'`, имя `webhook-<id>`), а в строке остаются ссылка
 * `secret_ref jsonb` (`{scope:'instance', secretId}`) и `secret_prefix` (префикс
 * для UI, секретом не является). Plaintext отдаётся только при
 * `create`/`regenerateSecret` (и расшифрованным — через `getSecret` для доставки).
 *
 * Legacy-колонка `secret_enc bytea` сохранена (стала nullable, миграция 045):
 * непереехавшие подписки читаются прежним путём с однократным предупреждением, а
 * перенос идёт идемпотентным шагом `migrateWebhookSecretsToVault`.
 */

import { randomBytes } from 'node:crypto';
import {
  type CreateWebhookSubscriptionInput,
  type UpdateWebhookSubscriptionPatch,
  type WebhookDelivery,
  type WebhookSecretRef,
  type WebhookSubscription,
  type WebhookSubscriptionCreated,
  WEBHOOK_SECRET_PREFIX,
  generateId,
} from '@itphx/synth-shared';
import type { StorageContext, VaultSecretRepository } from '@itphx/synth-core';
import type { PortDeps } from './deps.js';
import { jsonbParam } from '../json-param.js';
import {
  compact,
  isUniqueViolation,
  loadCore,
  SECRET_PREFIX_VISIBLE,
  toInt,
  toIso,
  toIsoRequired,
} from './events-core.js';

/** Часть `StorageContext`, которой владеет под-группа webhooks. */
export type EventWebhookPorts = Pick<StorageContext, 'webhooks' | 'webhookDeliveries'>;

/**
 * Опции сборки под-группы webhooks.
 *
 * PROP-145 (фаза 5b): порт **секретов** (vault) передаётся сюда, а не создаётся
 * внутри — signing-секрет подписки живёт в vault, и это должен быть тот же
 * экземпляр, что у `secrets` (паритет с файловым и memory-бэкендами).
 */
export interface BuildEventWebhookPortsOptions {
  /**
   * Порт секретов (vault). Не задан — legacy-раскладка (`secret_enc` в строке),
   * как до фазы 5b.
   */
  secrets?: VaultSecretRepository;
}

// ── webhooks ─────────────────────────────────────────────────────────────────

type WebhookRow = {
  id: string;
  label: string;
  description: string | null;
  url: string;
  events: unknown;
  enabled: boolean;
  /** Legacy (PROP-145): зашифрованный signing-секрет; NULL у переехавших в vault. */
  secret_enc: Buffer | Uint8Array | null;
  /** PROP-145 (фаза 5b): ссылка на запись vault `{scope, secretId}`. */
  secret_ref: unknown;
  secret_prefix: string;
  created_by: string;
  created_at: Date | string;
  last_delivery_at: Date | string | null;
  last_status: string | null;
  disabled_at: Date | string | null;
};

function toPublicWebhook(row: WebhookRow): WebhookSubscription {
  return compact({
    id: row.id,
    label: row.label,
    description: row.description ?? undefined,
    url: row.url,
    events: (row.events ?? []) as string[],
    enabled: row.enabled,
    secretPrefix: row.secret_prefix,
    createdBy: row.created_by,
    createdAt: toIsoRequired(row.created_at),
    lastDeliveryAt: toIso(row.last_delivery_at),
    lastStatus: (row.last_status ?? undefined) as WebhookSubscription['lastStatus'],
    disabledAt: toIso(row.disabled_at),
  });
}

/** Ссылка на vault-секрет из `secret_ref jsonb` (испорченная — «ссылки нет»). */
function asWebhookSecretRef(value: unknown): WebhookSecretRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const ref = value as { scope?: unknown; secretId?: unknown };
  if (ref.scope !== 'instance') return undefined;
  return typeof ref.secretId === 'string' && ref.secretId.trim() !== ''
    ? { scope: 'instance', secretId: ref.secretId }
    : undefined;
}

/** Параметр `jsonb` для `secret_ref` (нет ссылки — `NULL`, а не `'null'::jsonb`). */
function secretRefParam(ref: WebhookSecretRef | undefined): string | null {
  return ref === undefined ? null : jsonbParam(ref);
}

/** Раскладка секрета строкой — тот же контракт, что у файлового порта. */
type WebhookPlacementRow = {
  id: string;
  label: string;
  secret_ref: unknown;
  secret_enc: Buffer | Uint8Array | null;
};

/**
 * ADR-052 (этап II): реестр подписок на исходящие события поверх `webhooks`.
 *
 * PROP-145 (фаза 5b): при переданном порте секретов signing-значение лежит в
 * vault (шифрует порт), в строке — `secret_ref`; без порта сохраняется прежняя
 * раскладка (`secret_enc`, шифрование мастер-ключом через core-хелперы).
 * Конфликт метки (`lower(label)`) → доменная `WebhookConflictError`.
 */
export class PgWebhookRepository {
  private _masterKeyPromise?: Promise<Buffer>;
  /** Поколение кэша мастер-ключа, при котором получен промис (PROP-145). */
  private _masterKeyGeneration = -1;

  constructor(
    private readonly _deps: PortDeps,
    /**
     * PROP-145 (фаза 5b): порт секретов — signing-секрет живёт в vault, в строке
     * остаётся `secret_ref`. Не задан — legacy-раскладка (`secret_enc`).
     */
    private readonly _secrets?: VaultSecretRepository,
  ) {}

  async list(): Promise<WebhookSubscription[]> {
    const rows = await this._deps.connection.query<WebhookRow>(
      'SELECT * FROM webhooks ORDER BY created_at, id',
    );
    return rows.map(toPublicWebhook);
  }

  async get(id: string): Promise<WebhookSubscription | null> {
    const rows = await this._deps.connection.query<WebhookRow>(
      'SELECT * FROM webhooks WHERE id = $1 LIMIT 1',
      [id],
    );
    return rows[0] ? toPublicWebhook(rows[0]) : null;
  }

  async create(
    input: CreateWebhookSubscriptionInput,
    createdBy: string,
  ): Promise<WebhookSubscriptionCreated> {
    const label = (input.label ?? '').trim();
    if (!label) throw new Error('label обязателен');

    const id = `whk_${generateId()}`;
    const secret = `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('base64url')}`;
    const prefix = `${secret.slice(0, SECRET_PREFIX_VISIBLE)}…`;

    if (this._secrets) {
      // PROP-145 (фаза 5b): материал — в vault, в строке — только ссылка.
      const core = await loadCore();
      const ref = await core.createWebhookVaultSecret({
        secrets: this._secrets,
        subscriptionId: id,
        label,
        secret,
        createdBy: createdBy || 'system',
      });
      let rows: WebhookRow[];
      try {
        rows = await this._deps.connection.query<WebhookRow>(
          `INSERT INTO webhooks
             (id, label, description, url, events, enabled, secret_enc, secret_ref,
              secret_prefix, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, NULL, $7::jsonb, $8, $9, $10)
           RETURNING *`,
          [
            id,
            label,
            input.description ?? null,
            input.url,
            jsonbParam(input.events ?? []),
            input.enabled ?? true,
            secretRefParam(ref),
            prefix,
            createdBy,
            new Date().toISOString(),
          ],
        );
      } catch (err) {
        // Подписка не сохранилась — убираем сироту в vault (иначе секрет без владельца).
        await core.removeWebhookVaultSecret(this._secrets, ref);
        if (isUniqueViolation(err)) await this._throwConflict(label);
        throw err;
      }
      return { ...toPublicWebhook(rows[0]!), secret };
    }

    const enc = await this._encryptSecret(secret);
    let rows: WebhookRow[];
    try {
      rows = await this._deps.connection.query<WebhookRow>(
        `INSERT INTO webhooks
           (id, label, description, url, events, enabled, secret_enc, secret_prefix,
            created_by, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          id,
          label,
          input.description ?? null,
          input.url,
          jsonbParam(input.events ?? []),
          input.enabled ?? true,
          enc,
          prefix,
          createdBy,
          new Date().toISOString(),
        ],
      );
    } catch (err) {
      if (isUniqueViolation(err)) await this._throwConflict(label);
      throw err;
    }
    return { ...toPublicWebhook(rows[0]!), secret };
  }

  /** Патч: `undefined` — не трогать, `null` — сбросить (`description`). */
  async update(
    id: string,
    patch: UpdateWebhookSubscriptionPatch,
  ): Promise<WebhookSubscription | null> {
    const sets: string[] = [];
    const params: unknown[] = [];

    if (patch.label !== undefined) {
      const label = patch.label.trim();
      if (!label) throw new Error('label обязателен');
      params.push(label);
      sets.push(`label = $${params.length}`);
    }
    if (patch.description !== undefined) {
      params.push(patch.description);
      sets.push(`description = $${params.length}`);
    }
    if (patch.url !== undefined) {
      params.push(patch.url);
      sets.push(`url = $${params.length}`);
    }
    if (patch.events !== undefined) {
      params.push(jsonbParam(patch.events));
      sets.push(`events = $${params.length}::jsonb`);
    }
    if (patch.enabled !== undefined) {
      params.push(patch.enabled);
      const idx = params.length;
      sets.push(`enabled = $${idx}`);
      sets.push(`disabled_at = CASE WHEN $${idx} THEN NULL ELSE now() END`);
    }

    if (sets.length === 0) return this.get(id);

    params.push(id);
    try {
      const rows = await this._deps.connection.query<WebhookRow>(
        `UPDATE webhooks SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params,
      );
      return rows[0] ? toPublicWebhook(rows[0]) : null;
    } catch (err) {
      if (isUniqueViolation(err)) await this._throwConflict(patch.label ?? id);
      throw err;
    }
  }

  /** Мягкое включение/отключение (`disabledAt`). */
  async setEnabled(id: string, enabled: boolean): Promise<WebhookSubscription | null> {
    const rows = await this._deps.connection.query<WebhookRow>(
      `UPDATE webhooks
         SET enabled = $2,
             disabled_at = CASE WHEN $2 THEN NULL ELSE now() END
       WHERE id = $1
       RETURNING *`,
      [id, enabled],
    );
    return rows[0] ? toPublicWebhook(rows[0]) : null;
  }

  /**
   * Удаление подписки (с каскадом журнала доставок).
   *
   * PROP-145 (фаза 5b): вместе со строкой удаляется её vault-секрет — но только
   * если на него не ссылается другая строка (ссылка уникальна по построению,
   * проверка всё же есть: «мусор» в vault лучше оставить, чем сломать живую
   * подписку).
   */
  async remove(id: string): Promise<boolean> {
    // FK на `webhooks` нет — каскад чистим явно (паритет с файловой реализацией,
    // где `remove` снимает подписку из реестра).
    const removed = await this._deps.connection.withTransaction(async (tx) => {
      const rows = await tx.query<{ id: string; secret_ref: unknown }>(
        'DELETE FROM webhooks WHERE id = $1 RETURNING id, secret_ref',
        [id],
      );
      if (rows.length === 0) return null;
      await tx.query('DELETE FROM webhook_deliveries WHERE subscription_id = $1', [id]);
      return rows[0]!;
    });
    if (!removed) return false;

    const ref = asWebhookSecretRef(removed.secret_ref);
    if (ref && this._secrets) {
      const used = await this._deps.connection.query<{ id: string }>(
        `SELECT id FROM webhooks WHERE secret_ref->>'secretId' = $1 LIMIT 1`,
        [ref.secretId],
      );
      if (used.length === 0) {
        const core = await loadCore();
        await core.removeWebhookVaultSecret(this._secrets, ref);
      }
    }
    return true;
  }

  /**
   * Ротация signing-секрета: новый `whsec_…`, plaintext — один раз.
   *
   * PROP-145 (фаза 5b): vault-backed подписка обновляет материал записи
   * (ссылка не меняется); legacy-подписка при подключённом порте переводится в
   * vault сразу (значение всё равно меняется).
   */
  async regenerateSecret(id: string): Promise<WebhookSubscriptionCreated | null> {
    const secret = `${WEBHOOK_SECRET_PREFIX}${randomBytes(24).toString('base64url')}`;
    const prefix = `${secret.slice(0, SECRET_PREFIX_VISIBLE)}…`;

    const existing = await this._deps.connection.query<WebhookRow>(
      'SELECT * FROM webhooks WHERE id = $1 LIMIT 1',
      [id],
    );
    const row = existing[0];
    if (!row) return null;

    const currentRef = asWebhookSecretRef(row.secret_ref);
    if (this._secrets) {
      const core = await loadCore();
      let ref: WebhookSecretRef;
      if (currentRef) {
        // Ссылка не меняется: порт перешифровывает материал записи.
        await core.updateWebhookVaultSecret(this._secrets, currentRef, {
          label: row.label,
          secret,
        });
        ref = currentRef;
      } else {
        // Legacy-строка при подключённом порте: переводим в vault сразу
        // (значение всё равно меняется), legacy-колонку обнуляем.
        ref = await core.createWebhookVaultSecret({
          secrets: this._secrets,
          subscriptionId: id,
          label: row.label,
          secret,
          createdBy: row.created_by || 'system',
        });
      }
      const rows = await this._deps.connection.query<WebhookRow>(
        `UPDATE webhooks
            SET secret_ref = $2::jsonb, secret_enc = NULL, secret_prefix = $3
          WHERE id = $1
          RETURNING *`,
        [id, secretRefParam(ref), prefix],
      );
      return rows[0] ? { ...toPublicWebhook(rows[0]), secret } : null;
    }

    const enc = await this._encryptSecret(secret);
    const rows = await this._deps.connection.query<WebhookRow>(
      `UPDATE webhooks SET secret_enc = $2, secret_prefix = $3 WHERE id = $1 RETURNING *`,
      [id, enc, prefix],
    );
    return rows[0] ? { ...toPublicWebhook(rows[0]), secret } : null;
  }

  /**
   * Расшифрованный signing-секрет (только для доставки); неизвестный id — null.
   *
   * PROP-145 (фаза 5b): vault-backed строка — `reveal` через порт секретов;
   * legacy-строка (`secret_enc`) — прежним путём с однократным предупреждением.
   */
  async getSecret(id: string): Promise<string | null> {
    const rows = await this._deps.connection.query<WebhookRow>(
      'SELECT * FROM webhooks WHERE id = $1 LIMIT 1',
      [id],
    );
    const row = rows[0];
    if (!row) return null;

    const ref = asWebhookSecretRef(row.secret_ref);
    if (ref) {
      if (!this._secrets) {
        throw new Error(
          `Signing-секрет подписки «${row.label}» лежит в vault, но порт секретов не подключён`,
        );
      }
      const core = await loadCore();
      return core.readWebhookVaultSecret(this._secrets, ref, row.label);
    }

    const stored = row.secret_enc;
    if (stored === null || stored === undefined) {
      throw new Error(
        `У подписки «${row.label}» нет signing-секрета (ни vault, ни legacy)`,
      );
    }
    const core = await loadCore();
    core.warnLegacyWebhook({ id: row.id, label: row.label } as WebhookSubscription);
    const key = await this._masterKey();
    return core.decryptSecret(Buffer.from(stored).toString('utf8'), key);
  }

  /** Best-effort отметка последней доставки (`lastDeliveryAt`/`lastStatus`). */
  async touchDelivery(id: string, status: 'ok' | 'failed'): Promise<void> {
    await this._deps.connection.query(
      'UPDATE webhooks SET last_delivery_at = now(), last_status = $2 WHERE id = $1',
      [id, status],
    );
  }

  /**
   * PROP-145 (фаза 5b): раскладка секретов (без значений) — вход миграции
   * `migrateWebhookSecretsToVault` и проверки `webhooks-vault` в `synth doctor`.
   *
   * Внутренняя операция обслуживания (объявлена в `WebhookSecretRefWriter`), а не
   * метод доменного порта: домену раскладка не нужна.
   */
  async listSecretPlacements(): Promise<
    { id: string; label: string; hasSecretRef: boolean; hasLegacySecret: boolean }[]
  > {
    const rows = await this._deps.connection.query<WebhookPlacementRow>(
      'SELECT id, label, secret_ref, secret_enc FROM webhooks ORDER BY created_at, id',
    );
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      hasSecretRef: asWebhookSecretRef(row.secret_ref) !== undefined,
      hasLegacySecret: row.secret_enc !== null && row.secret_enc !== undefined,
    }));
  }

  /**
   * PROP-145 (фаза 5b): записать ссылку на vault-секрет; `purgeLegacy` — удалить
   * legacy-колонку (вызывающий уже сверил материал).
   *
   * @returns `false`, если подписки нет (удалена параллельно).
   */
  async assignSecretRef(
    id: string,
    ref: WebhookSecretRef,
    opts: { purgeLegacy?: boolean } = {},
  ): Promise<boolean> {
    const rows = opts.purgeLegacy === true
      ? await this._deps.connection.query<{ id: string }>(
        `UPDATE webhooks
            SET secret_ref = $2::jsonb, secret_enc = NULL
          WHERE id = $1 RETURNING id`,
        [id, secretRefParam(ref)],
      )
      : await this._deps.connection.query<{ id: string }>(
        'UPDATE webhooks SET secret_ref = $2::jsonb WHERE id = $1 RETURNING id',
        [id, secretRefParam(ref)],
      );
    return rows.length > 0;
  }

  /** Новый signing-секрет, зашифрованный мастер-ключом (bytea) — legacy-путь. */
  private async _encryptSecret(secret: string): Promise<Buffer> {
    const key = await this._masterKey();
    const { encryptSecret } = await loadCore();
    return Buffer.from(encryptSecret(secret, key), 'utf8');
  }

  private async _throwConflict(label: string): Promise<never> {
    const { WebhookConflictError } = await loadCore();
    throw new WebhookConflictError(label);
  }

  /** Мастер-ключ секретов at-rest (env > `secretKey` > файл `{dataDir}/secrets`). */
  private async _masterKey(): Promise<Buffer> {
    const core = await loadCore();
    // PROP-145: ротация мастер-ключа в этом же процессе сбрасывает
    // процесс-глобальный кэш — локальный кэш порта тогда устарел (иначе новые
    // signing-секреты шифровались бы старым ключом).
    const generation = core.masterKeyCacheGenerationValue();
    if (!this._masterKeyPromise || this._masterKeyGeneration !== generation) {
      this._masterKeyGeneration = generation;
      this._masterKeyPromise = core
        .resolveMasterKey({
          dataDir: this._deps.dataDir,
          secretKey: this._deps.secretKey,
          env: this._deps.env,
        })
        .then((result) => result.key)
        .catch((err: unknown) => {
          this._masterKeyPromise = undefined;
          throw err;
        });
    }
    return this._masterKeyPromise;
  }
}

// ── webhookDeliveries ────────────────────────────────────────────────────────

type DeliveryRow = {
  seq: string;
  id: string;
  subscription_id: string;
  event_type: string;
  status: string;
  attempts: number;
  response_status: number | null;
  error: string | null;
  created_at: Date | string;
  completed_at: Date | string | null;
};

function toDelivery(row: DeliveryRow): WebhookDelivery {
  return compact({
    id: row.id,
    subscriptionId: row.subscription_id,
    eventType: row.event_type,
    status: row.status as WebhookDelivery['status'],
    attempts: toInt(row.attempts) ?? 0,
    responseStatus: toInt(row.response_status),
    error: row.error ?? undefined,
    createdAt: toIsoRequired(row.created_at),
    completedAt: toIso(row.completed_at),
  });
}

/** ADR-052 (этап II): append-only журнал доставок поверх `webhook_deliveries`. */
export class PgWebhookDeliveryRepository {
  constructor(private readonly _deps: PortDeps) {}

  async record(delivery: WebhookDelivery): Promise<void> {
    await this._deps.connection.query(
      `INSERT INTO webhook_deliveries
         (id, subscription_id, event_type, status, attempts, response_status, error,
          created_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        delivery.id,
        delivery.subscriptionId,
        delivery.eventType,
        delivery.status,
        delivery.attempts,
        delivery.responseStatus ?? null,
        delivery.error ?? null,
        delivery.createdAt,
        delivery.completedAt ?? null,
      ],
    );
  }

  /** Все записи журнала (старые → новые), опционально последние `limit`. */
  async list(limit?: number): Promise<WebhookDelivery[]> {
    const rows = this._isLimited(limit)
      ? await this._deps.connection.query<DeliveryRow>(
          `SELECT * FROM (
             SELECT * FROM webhook_deliveries ORDER BY seq DESC LIMIT $1
           ) t ORDER BY seq ASC`,
          [Math.floor(limit as number)],
        )
      : await this._deps.connection.query<DeliveryRow>(
          'SELECT * FROM webhook_deliveries ORDER BY seq ASC',
        );
    return rows.map(toDelivery);
  }

  /** Последние записи конкретной подписки (`limit` — последние N). */
  async listBySubscription(subscriptionId: string, limit?: number): Promise<WebhookDelivery[]> {
    const rows = this._isLimited(limit)
      ? await this._deps.connection.query<DeliveryRow>(
          `SELECT * FROM (
             SELECT * FROM webhook_deliveries WHERE subscription_id = $1 ORDER BY seq DESC LIMIT $2
           ) t ORDER BY seq ASC`,
          [subscriptionId, Math.floor(limit as number)],
        )
      : await this._deps.connection.query<DeliveryRow>(
          'SELECT * FROM webhook_deliveries WHERE subscription_id = $1 ORDER BY seq ASC',
          [subscriptionId],
        );
    return rows.map(toDelivery);
  }

  /** Retention: удаляет старше `retentionDays` (по `createdAt`); `0`/≤0 — no-op. */
  async prune(retentionDays: number): Promise<number> {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const rows = await this._deps.connection.query<{ seq: string }>(
      `DELETE FROM webhook_deliveries
       WHERE created_at < now() - interval '1 day' * $1::double precision
       RETURNING seq`,
      [retentionDays],
    );
    return rows.length;
  }

  private _isLimited(limit?: number): boolean {
    return limit !== undefined && Number.isFinite(limit) && limit > 0;
  }
}

/** Собрать под-группу портов webhooks. */
export function buildEventWebhookPorts(
  deps: PortDeps,
  opts: BuildEventWebhookPortsOptions = {},
): EventWebhookPorts {
  return {
    webhooks: new PgWebhookRepository(deps, opts.secrets),
    webhookDeliveries: new PgWebhookDeliveryRepository(deps),
  };
}
