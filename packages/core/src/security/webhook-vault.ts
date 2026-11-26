/**
 * PROP-145 (фаза 5b): **фасад vault для signing-секретов webhooks** — значение
 * подписи живёт в едином слое секретов (`VaultSecretRepository`), а запись
 * подписки несёт только ссылку `secretRef` и `secretPrefix` (префикс для UI).
 *
 * Зачем отдельный модуль (а не логика внутри файлового/PG стора): правила «как
 * выглядит запись vault для подписки» обязаны быть **одни** для файловой,
 * in-memory и SQL-реализаций — иначе имена/виды/ошибки разъедутся, а миграция
 * (фаза 5b) создаст записи, которые прочитает не каждый backend. Модуль
 * сознательно не знает ни ФС, ни SQL: он работает через порт секретов.
 *
 * ## Модель записи в vault
 *
 * | Поле | Значение |
 * |------|----------|
 * | `scope` | `instance` (подписка принадлежит инстансу) |
 * | `name` | `webhook-<id подписки>` — стабильно при переименовании метки |
 * | `kind` | `token` (значение извлекаемо: HMAC-подпись требует исходник) |
 * | материал | `whsec_<base64url>`, шифруется мастер-ключом |
 * | `description` | `Webhook <метка>` — подсказка человеку в разделе «Секреты» |
 * | `createdBy` | актор создания/ротации, миграция — `system:migration` |
 *
 * ## Инварианты
 *
 * - **значение не логируется и не отдаётся наружу**: публичный DTO подписки
 *   (`WebhookSubscription`) секрета не содержит, текст ошибок — только метка/id;
 * - **legacy-совместимость**: запись без `secretRef` читается прежним путём
 *   (`secret` = `enc:v1:…` в файле, `secret_enc` в БД) с предупреждением
 *   «legacy, перенесите» один раз на подписку;
 * - **fail-closed**: битая ссылка (секрет удалён) — ошибка хранилища
 *   (`decrypt_failed`), а не «подписка без подписи»: доставка не должна уйти
 *   без HMAC-заголовка.
 */
import type { VaultSecretMeta, WebhookSecretRef, WebhookSubscription } from '@itphx/synth-shared';
import { warning } from '../logger.js';
import type {
  CreateVaultSecretInput,
  VaultSecretRepository,
} from '../storage/ports/vault-secret-repository.js';
import { VaultSecretStoreError } from '../storage/ports/vault-secret-repository.js';
import { WebhookStoreError } from '../storage/webhook-store.js';

/** Группа логирования (совпадает с группой подсистемы webhooks). */
const LOG_GROUP = 'WEBHOOKS';

/** Скоуп секретов webhooks: только инстанс. */
export const WEBHOOK_SECRET_SCOPE = 'instance' as const;

/** Скоуп-ссылка порта секретов для записей подписок. */
export const WEBHOOK_SECRET_SCOPE_REF = { scope: WEBHOOK_SECRET_SCOPE, projectId: null } as const;

/** Вид секрета с signing-значением подписки (извлекаемое значение — нужен HMAC). */
export const WEBHOOK_SECRET_KIND = 'token' as const;

/** Автор записей, созданных фасадом хранилища подписок. */
export const WEBHOOK_SECRET_CREATED_BY = 'system:webhooks';

/** Автор записей, созданных миграцией (`migrateWebhookSecretsToVault`). */
export const WEBHOOK_MIGRATION_CREATED_BY = 'system:migration';

/** Имя записи vault для подписки: `webhook-<id>` (стабильно при смене метки). */
export function webhookSecretName(subscriptionId: string): string {
  return `webhook-${subscriptionId}`;
}

/** Описание записи vault — видно оператору в разделе «Секреты». */
export function webhookSecretDescription(label: string): string {
  return `Webhook ${label}`;
}

/**
 * Проверка формы ссылки (данные приходят из файла/БД и могут быть любого вида):
 * испорченная ссылка — это «секрета нет», а не «читаем что попало».
 */
export function isWebhookSecretRef(value: unknown): value is WebhookSecretRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as { scope?: unknown; secretId?: unknown };
  return ref.scope === WEBHOOK_SECRET_SCOPE
    && typeof ref.secretId === 'string'
    && ref.secretId.trim() !== '';
}

/** Ссылка на vault-секрет для записи подписки. */
export function webhookSecretRef(secretId: string): WebhookSecretRef {
  return { scope: WEBHOOK_SECRET_SCOPE, secretId };
}

/** Маппинг ошибки порта секретов в доменную ошибку хранилища подписок. */
function mapVaultError(err: unknown, label: string): WebhookStoreError {
  if (err instanceof WebhookStoreError) return err;
  if (err instanceof VaultSecretStoreError) {
    if (err.code === 'decrypt_failed' || err.code === 'encryption_unavailable') {
      return new WebhookStoreError(err.code, err.message);
    }
    // `not_found`/`invalid`/`duplicate_name`/… — секрет недоступен; значение в
    // текст не попадает (порт его и не содержит).
    return new WebhookStoreError(
      'decrypt_failed',
      `Signing-секрет подписки «${label}» недоступен в vault (${err.code})`,
    );
  }
  return new WebhookStoreError(
    'decrypt_failed',
    `Не удалось прочитать signing-секрет подписки «${label}» из vault`,
  );
}

/** Параметры создания записи vault со signing-секретом. */
export interface CreateWebhookVaultSecretOptions {
  secrets: VaultSecretRepository;
  /** id подписки — из него строится имя записи (`webhook-<id>`). */
  subscriptionId: string;
  /** Метка подписки — для описания и текстов ошибок (значение не попадает). */
  label: string;
  /** Plaintext signing-секрет `whsec_…`. */
  secret: string;
  /** Автор записи (актор создания; миграция — `system:migration`). */
  createdBy?: string;
}

/**
 * Создаёт запись vault со signing-секретом и возвращает ссылку на неё.
 *
 * Идемпотентность: имя `webhook-<id>` уникально в скоупе, поэтому повторный
 * вызов (частичный сбой миграции) не падает `duplicate_name`, а
 * **переиспользует** запись и выравнивает материал по переданному.
 */
export async function createWebhookVaultSecret(
  opts: CreateWebhookVaultSecretOptions,
): Promise<WebhookSecretRef> {
  const name = webhookSecretName(opts.subscriptionId);
  const input: CreateVaultSecretInput = {
    name,
    description: webhookSecretDescription(opts.label),
    scope: WEBHOOK_SECRET_SCOPE,
    kind: WEBHOOK_SECRET_KIND,
    value: opts.secret,
    createdBy: opts.createdBy ?? WEBHOOK_SECRET_CREATED_BY,
  };

  try {
    const created = await opts.secrets.create(input);
    return webhookSecretRef(created.id);
  } catch (err) {
    if (!(err instanceof VaultSecretStoreError) || err.code !== 'duplicate_name') {
      throw mapVaultError(err, opts.label);
    }
    const existing = await opts.secrets.findByName(WEBHOOK_SECRET_SCOPE_REF, name);
    if (!existing) throw mapVaultError(err, opts.label);
    await updateWebhookVaultSecret(opts.secrets, webhookSecretRef(existing.id), {
      label: opts.label,
      secret: opts.secret,
    });
    return webhookSecretRef(existing.id);
  }
}

/**
 * Расшифрованный signing-секрет из vault (значение не логируется).
 *
 * Пустое значение — дефект данных: подписка без секрета не может подписывать
 * доставки, поэтому это ошибка (`decrypt_failed`), а не «подпишите без HMAC».
 */
export async function readWebhookVaultSecret(
  secrets: VaultSecretRepository,
  ref: WebhookSecretRef,
  label = ref.secretId,
): Promise<string> {
  let secret: string;
  try {
    secret = await secrets.reveal(WEBHOOK_SECRET_SCOPE_REF, ref.secretId);
  } catch (err) {
    throw mapVaultError(err, label);
  }
  if (secret.trim() === '') {
    throw new WebhookStoreError(
      'decrypt_failed',
      `Signing-секрет подписки «${label}» пуст в vault`,
    );
  }
  return secret;
}

/** Параметры замены signing-секрета в vault (ротация/выравнивание материала). */
export interface UpdateWebhookVaultSecretOptions {
  /** Метка подписки — для текстов ошибок (значение не попадает). */
  label: string;
  secret: string;
}

/**
 * Заменяет значение записи vault (`regenerateSecret`): значение
 * перешифровывается портом, ссылка (`secretRef`) не меняется — потребителю
 * (сохранённой записи подписки) нечего обновлять.
 */
export async function updateWebhookVaultSecret(
  secrets: VaultSecretRepository,
  ref: WebhookSecretRef,
  opts: UpdateWebhookVaultSecretOptions,
): Promise<void> {
  try {
    const updated = await secrets.update(WEBHOOK_SECRET_SCOPE_REF, ref.secretId, {
      value: opts.secret,
    });
    if (!updated) {
      throw new WebhookStoreError(
        'decrypt_failed',
        `Signing-секрет подписки «${opts.label}» не найден в vault`,
      );
    }
  } catch (err) {
    throw mapVaultError(err, opts.label);
  }
}

/**
 * Удаляет запись vault со signing-секретом (идемпотентно: нет записи — не ошибка).
 *
 * Вызывается при удалении подписки **после** проверки, что ссылка одна
 * (реализация хранилища сверяет `secretRef` по всем записям).
 */
export async function removeWebhookVaultSecret(
  secrets: VaultSecretRepository,
  ref: WebhookSecretRef,
): Promise<void> {
  try {
    await secrets.remove(WEBHOOK_SECRET_SCOPE_REF, ref.secretId);
  } catch {
    // Best-effort: удаление подписки уже состоялось, «мусор» в vault не должен
    // отменять операцию (его подберёт `synth doctor`, отчёт — без значений).
  }
}

/** Метаданные записи по ссылке — для сверки/диагностики (без значения). */
export async function findWebhookVaultSecret(
  secrets: VaultSecretRepository,
  subscriptionId: string,
): Promise<VaultSecretMeta | null> {
  return secrets.findByName(WEBHOOK_SECRET_SCOPE_REF, webhookSecretName(subscriptionId));
}

/** Уже предупреждённые подписки: `warn` про legacy-секрет — один раз за процесс. */
const legacyWarned = new Set<string>();

/**
 * Предупреждение о legacy-записи (секрет ещё в файле/БД, не в vault):
 * **один раз на подписку** за жизнь процесса — `getSecret` вызывается на каждую
 * доставку, иначе лог залился бы повторами.
 */
export function warnLegacyWebhook(record: Pick<WebhookSubscription, 'id' | 'label'>): void {
  if (legacyWarned.has(record.id)) return;
  legacyWarned.add(record.id);
  warning(
    LOG_GROUP,
    `Webhook «${record.label}» хранит signing-секрет в legacy-месте (не в vault): `
      + 'перенесите его — synth doctor --fix (или migrateWebhookSecretsToVault)',
  );
}

/** Сброс памяти предупреждений (тесты: «один раз» проверяется изолированно). */
export function resetLegacyWebhookWarnings(): void {
  legacyWarned.clear();
}
