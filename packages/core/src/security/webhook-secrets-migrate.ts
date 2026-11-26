/**
 * PROP-145 (фаза 5b): **идемпотентная миграция signing-секретов webhooks в vault**.
 *
 * До этой фазы значение подписи лежало в записи самой подписки
 * (`{dataDir}/webhooks/subscriptions.json` — `secret: 'enc:v1:…'`; PG —
 * `webhooks.secret_enc`). Фаза переносит его в единый слой секретов: запись
 * подписки получает `secretRef`, материал уходит в vault (`kind: 'token'`, имя
 * `webhook-<id>`). Публичный контракт порта (`WebhookRepository`) при этом не
 * меняется — доставка и роуты работают как раньше.
 *
 * ## Правила
 *
 * - **идемпотентно**: подписка с `secretRef` — `skipped`; повторный запуск даёт
 *   `migrated: 0` (имя записи в vault детерминировано — `webhook-<id>`);
 * - **legacy-значение не удаляется** на этом шаге: оно остаётся резервом, пока
 *   человек не проверит перенос. Удаление — отдельным флагом (`purgeLegacy`,
 *   CLI `synth doctor --fix --purge-legacy`), и только после успешной сверки:
 *   значение читается из vault и сравнивается с legacy;
 * - **значения не попадают в отчёт**: наружу — id/метка подписки и машинный код
 *   причины (`code`), без материала и ciphertext;
 * - ошибка одной подписки не прерывает перенос остальных (отчёт собирается
 *   целиком), но и не глотается: она в `errors`.
 *
 * Точки вызова: `synth doctor` (проверка `webhooks-vault`, флаг `--fix`) и старт
 * инстанса (best-effort, с логом — см. `applyStartupWebhookSecretsMigration`).
 */
import type { WebhookSecretRef } from '@itphx/synth-shared';
import type {
  WebhookRepository,
  WebhookSecretRefWriter,
} from '../storage/ports/webhook-repository.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import {
  WEBHOOK_MIGRATION_CREATED_BY,
  createWebhookVaultSecret,
  readWebhookVaultSecret,
} from './webhook-vault.js';

/**
 * Хранилище подписок, способное принять ссылку на vault-секрет.
 *
 * Домен довольствуется `WebhookRepository`; запись ссылки — **внутренняя
 * операция обслуживания** (как `listRaw`/`rotateMasterKey` у других портов),
 * поэтому она объявлена отдельным узким интерфейсом, а не расширением доменного
 * порта.
 */
export type WebhookRepositoryWithSecretRef = WebhookRepository & WebhookSecretRefWriter;

/**
 * Проверка, что порт умеет писать ссылку на vault-секрет.
 *
 * Зачем guard, а не приведение типа: `StorageContext.webhooks` объявлен доменным
 * портом (`WebhookRepository`), а `assignSecretRef` в нём нет — расширять
 * контракт порта ради миграции нельзя (им пользуются доставка и роуты). Guard
 * делает отказ явным: порт без этой операции миграцию просто пропускает.
 */
export function isWebhookSecretRefWriter(
  port: WebhookRepository,
): port is WebhookRepositoryWithSecretRef {
  return typeof (port as Partial<WebhookSecretRefWriter>).assignSecretRef === 'function'
    && typeof (port as Partial<WebhookSecretRefWriter>).listSecretPlacements === 'function';
}

/** Ошибка переноса одной подписки: id/метка и машинный код (без значений). */
export interface WebhookSecretsMigrationError {
  subscriptionId: string;
  label: string;
  /** Машинный код: `no_secret`, `decrypt_failed`, `encryption_unavailable`, `vault_error`, `subscription_removed`. */
  code: string;
}

/** Отчёт миграции: счётчики и ошибки **без значений**. */
export interface WebhookSecretsMigrationReport {
  /** Всего подписок. */
  total: number;
  /** Подписок без `secretRef` на начало прогона (то, что требует переноса). */
  legacy: number;
  /** Перенесено в этом прогоне (для `dryRun` — «будет перенесено»). */
  migrated: number;
  /** Уже переехавших (есть `secretRef`) — ничего не делали. */
  skipped: number;
  /** Legacy-значение удалено после сверки (`purgeLegacy`); для `dryRun` — 0. */
  purged: number;
  errors: WebhookSecretsMigrationError[];
  dryRun: boolean;
}

/** Опции миграции. */
export interface MigrateWebhookSecretsToVaultOptions {
  /** Порт подписок (с внутренними операциями ссылки/раскладки). */
  webhooks: WebhookRepositoryWithSecretRef;
  /** Порт секретов: материал подписей переезжает сюда. */
  secrets: VaultSecretRepository;
  /** Только отчёт: записи не меняются (ни подписка, ни vault). */
  dryRun?: boolean;
  /**
   * Удалить legacy-значение после успешной сверки (значение из vault совпало с
   * legacy). По умолчанию **не** удаляется — резерв остаётся до проверки человеком.
   */
  purgeLegacy?: boolean;
  /** Канал лога (по умолчанию — молчит: отчёт возвращается вызывающему). */
  log?: (message: string) => void;
}

/** Сколько подписок ещё не переехало (для проверки `synth doctor`). */
export function countLegacyWebhooks(
  placements: readonly { hasSecretRef: boolean }[],
): number {
  return placements.filter((placement) => !placement.hasSecretRef).length;
}

/**
 * Переносит signing-секреты подписок в vault (идемпотентно).
 *
 * Порядок для одной подписки:
 * 1. пропустить, если `secretRef` уже стоит (`skipped`);
 * 2. прочитать расшифрованное значение доменным путём (`getSecret`) —
 *    единственная точка раскрытия секрета остаётся одна;
 * 3. создать (или переиспользовать/выровнять) запись vault
 *    (`kind: 'token'`, `description: 'Webhook <метка>'`,
 *    `createdBy: 'system:migration'`);
 * 4. записать `secretRef` в запись подписки (`assignSecretRef`); с `purgeLegacy` —
 *    дополнительно сверить значение и удалить legacy-поле.
 */
export async function migrateWebhookSecretsToVault(
  opts: MigrateWebhookSecretsToVaultOptions,
): Promise<WebhookSecretsMigrationReport> {
  const dryRun = opts.dryRun === true;
  const purgeLegacy = opts.purgeLegacy === true;
  const log = opts.log;

  const placements = await opts.webhooks.listSecretPlacements();
  const report: WebhookSecretsMigrationReport = {
    total: placements.length,
    legacy: countLegacyWebhooks(placements),
    migrated: 0,
    skipped: 0,
    purged: 0,
    errors: [],
    dryRun,
  };

  for (const placement of placements) {
    if (placement.hasSecretRef) {
      report.skipped += 1;
      continue;
    }
    if (!placement.hasLegacySecret) {
      // Ни ссылки, ни значения: подписка нерабочая (повреждённая/недописанная
      // запись). Это ошибка данных, а не «нечего переносить».
      report.errors.push({
        subscriptionId: placement.id,
        label: placement.label,
        code: 'no_secret',
      });
      continue;
    }
    if (dryRun) {
      report.migrated += 1;
      continue;
    }

    try {
      const secret = await opts.webhooks.getSecret(placement.id);
      if (secret === null || secret.trim() === '') {
        report.errors.push({
          subscriptionId: placement.id,
          label: placement.label,
          code: 'no_secret',
        });
        continue;
      }
      const ref = await createWebhookVaultSecret({
        secrets: opts.secrets,
        subscriptionId: placement.id,
        label: placement.label,
        secret,
        createdBy: WEBHOOK_MIGRATION_CREATED_BY,
      });
      let purge = false;
      if (purgeLegacy) purge = await canPurgeLegacySecret(opts.secrets, ref, secret);
      const written = await opts.webhooks.assignSecretRef(placement.id, ref, {
        purgeLegacy: purge,
      });
      if (!written) {
        // Подписку удалили между чтением и записью — запись vault остаётся
        // сиротой, её подберёт обслуживание (не ошибка переноса данных).
        report.errors.push({
          subscriptionId: placement.id,
          label: placement.label,
          code: 'subscription_removed',
        });
        continue;
      }
      report.migrated += 1;
      if (purge) report.purged += 1;
      log?.(`Webhook «${placement.label}»: signing-секрет перенесён в vault`);
    } catch (err) {
      report.errors.push({
        subscriptionId: placement.id,
        label: placement.label,
        code: errorCode(err),
      });
    }
  }

  return report;
}

/**
 * Сверка перед удалением legacy-значения: материал из vault читается и
 * сравнивается с legacy. Не совпало/не прочиталось — **не** удаляем (резерв
 * важнее экономии места: без него подпись не восстановить).
 */
async function canPurgeLegacySecret(
  secrets: VaultSecretRepository,
  ref: WebhookSecretRef,
  legacy: string,
): Promise<boolean> {
  try {
    const fromVault = await readWebhookVaultSecret(secrets, ref);
    return fromVault === legacy;
  } catch {
    return false;
  }
}

/** Машинный код ошибки переноса (без текста и значений). */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : 'vault_error';
}

/** Опции best-effort миграции при старте инстанса. */
export interface StartupWebhookSecretsMigrationOptions {
  /**
   * Порт подписок (`StorageContext.webhooks`). Нет либо не умеет писать ссылку
   * (`assignSecretRef`) — шаг не выполняется; доменный контракт порта не
   * расширяется (проверка — `isWebhookSecretRefWriter`).
   */
  webhooks?: WebhookRepository;
  /** Порт секретов; нет — шаг не выполняется. */
  secrets?: VaultSecretRepository;
  /** Канал лога (по умолчанию `console.warn`). */
  log?: (message: string) => void;
}

/**
 * Перенос signing-секретов подписок в vault при старте инстанса (best-effort).
 *
 * Почему не блокирует старт: перенос **не** меняет поведение подписок
 * (legacy-значение читается как раньше), поэтому его сбой не должен
 * останавливать инстанс — он попадает в лог одной строкой (`synth doctor`
 * покажет фактическое состояние). Лог без значений: только счётчики.
 */
export async function applyStartupWebhookSecretsMigration(
  opts: StartupWebhookSecretsMigrationOptions,
): Promise<WebhookSecretsMigrationReport | null> {
  if (!opts.webhooks || !opts.secrets) return null;
  if (!isWebhookSecretRefWriter(opts.webhooks)) return null;
  const log = opts.log ?? ((message: string) => console.warn(message));
  try {
    const report = await migrateWebhookSecretsToVault({
      webhooks: opts.webhooks,
      secrets: opts.secrets,
    });
    if (report.migrated > 0 || report.errors.length > 0) {
      log(
        `⚠️ Webhooks: signing-секреты перенесены в vault ${report.migrated} из ${report.legacy} legacy`
          + `${report.errors.length > 0 ? `, ошибок: ${report.errors.length}` : ''}`
          + ' (проверка: synth doctor)',
      );
    }
    return report;
  } catch (err) {
    log(
      `⚠️ Перенос signing-секретов webhooks в vault не выполнен: ${err instanceof Error ? err.message : String(err)}`
        + ' (synth doctor покажет состояние; поведение подписок не изменилось)',
    );
    return null;
  }
}
