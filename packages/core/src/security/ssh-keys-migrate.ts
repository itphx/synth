/**
 * PROP-145 (фаза 5a): **идемпотентная миграция SSH-ключей в vault**.
 *
 * Материал ключей до этой фазы лежал в записи самого ключа
 * (`{dataDir}/secrets/ssh-keys/<id>.json`, `enc:v1:…`; PG — `ssh_keys.private_enc`).
 * Фаза переносит его в единый слой секретов: запись ключа получает
 * `secretRef`, материал уходит в vault (`kind: 'keypair'`, passphrase — второй
 * секрет записи). Публичный контракт порта (`SSHKeyRepository`) при этом не
 * меняется — для git-операций и связей с агентами переезд незаметен.
 *
 * ## Правила
 *
 * - **идемпотентно**: ключ с `secretRef` — `skipped`; повторный запуск даёт
 *   `migrated: 0` (имя записи в vault детерминировано — `ssh-<id>`);
 * - **legacy-значение не удаляется** на этом шаге: оно остаётся резервом, пока
 *   человек не проверит перенос. Удаление — отдельным флагом
 *   (`purgeLegacy`, CLI `synth doctor --fix --purge-legacy`), и только после
 *   успешной сверки: значение читается из vault и сравнивается с legacy;
 * - **значения не попадают в отчёт**: наружу — id/имя ключа и машинный код
 *   причины (`code`), без материала, passphrase и ciphertext;
 * - ошибка одного ключа не прерывает перенос остальных (отчёт собирается
 *   целиком), но и не глотается: она в `errors`.
 *
 * Точки вызова: `synth doctor` (проверка `ssh-keys-vault`, флаг `--fix`) и старт
 * инстанса (best-effort, с логом — см. `applyStartupSshKeysMigration`).
 */
import type { SshKeySecretRef, SSHKey } from '@itphx/synth-shared';
import type { SSHKeyRepository, SshKeySecretRefWriter } from '../storage/ports/ssh-key-repository.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import {
  SSH_KEY_MIGRATION_CREATED_BY,
  createSshKeyVaultSecret,
  hasLegacySshKeyMaterial,
  readSshKeyVaultMaterial,
} from './ssh-key-vault.js';

/**
 * Хранилище SSH-ключей, способное принять ссылку на vault-секрет.
 *
 * Домен довольствуется `SSHKeyRepository`; запись ссылки — **внутренняя операция
 * обслуживания** (как `listRaw`/`rotateMasterKey`), поэтому она объявлена
 * отдельным узким интерфейсом, а не расширением доменного порта.
 */
export type SSHKeyRepositoryWithSecretRef = SSHKeyRepository & SshKeySecretRefWriter;

/**
 * Проверка, что порт умеет писать ссылку на vault-секрет.
 *
 * Зачем guard, а не приведение типа: `StorageContext.sshKeys` объявлен доменным
 * портом (`SSHKeyRepository`), а `assignSecretRef` в нём нет — расширять контракт
 * порта ради миграции нельзя (им пользуются git-операции и роуты). Guard делает
 * отказ явным: порт без этой операции миграцию просто пропускает (а не падает
 * в рантайме на вызове несуществующего метода).
 */
export function isSshKeySecretRefWriter(
  port: SSHKeyRepository,
): port is SSHKeyRepositoryWithSecretRef {
  return typeof (port as Partial<SshKeySecretRefWriter>).assignSecretRef === 'function';
}

/** Ошибка переноса одного ключа: id/имя и машинный код (без значений). */
export interface SshKeysMigrationError {
  keyId: string;
  keyName: string;
  /** Машинный код: `no_material`, `decrypt_failed`, `encryption_unavailable`, `vault_error`. */
  code: string;
}

/** Отчёт миграции: счётчики и ошибки **без значений**. */
export interface SshKeysMigrationReport {
  /** Всего записей ключей. */
  total: number;
  /** Записей без `secretRef` на начало прогона (то, что требует переноса). */
  legacy: number;
  /** Перенесено в этом прогоне (для `dryRun` — «будет перенесено»). */
  migrated: number;
  /** Уже переехавших (есть `secretRef`) — ничего не делали. */
  skipped: number;
  /** Legacy-материал удалён после сверки (`purgeLegacy`); для `dryRun` — 0. */
  purged: number;
  errors: SshKeysMigrationError[];
  dryRun: boolean;
}

/** Опции миграции. */
export interface MigrateSshKeysToVaultOptions {
  /** Порт SSH-ключей (с внутренней операцией записи ссылки). */
  sshKeys: SSHKeyRepositoryWithSecretRef;
  /** Порт секретов: материал ключей переезжает сюда. */
  secrets: VaultSecretRepository;
  /** Только отчёт: записи не меняются (ни ключ, ни vault). */
  dryRun?: boolean;
  /**
   * Удалить legacy-материал после успешной сверки (значение из vault совпало с
   * legacy). По умолчанию **не** удаляется — резерв остаётся до проверки человеком.
   */
  purgeLegacy?: boolean;
  /** Канал лога (по умолчанию — молчит: отчёт возвращается вызывающему). */
  log?: (message: string) => void;
}

/** Сколько ключей ещё не переехало (для проверки `synth doctor`). */
export function countLegacySshKeys(records: readonly SSHKey[]): number {
  return records.filter((record) => !record.secretRef).length;
}

/**
 * Переносит материал SSH-ключей в vault (идемпотентно).
 *
 * Порядок для одного ключа:
 * 1. пропустить, если `secretRef` уже стоит (`skipped`);
 * 2. расшифровать материал legacy-путём через порт (`reveal`) — единственная
 *    точка раскрытия секрета остаётся одна (ADR-076/PROP-124 §3);
 * 3. создать (или переиспользовать/выровнять) запись vault
 *    (`kind: 'keypair'`, `description: 'SSH-ключ <имя>'`, `createdBy:
 *    'system:migration'`);
 * 4. записать `secretRef` в запись ключа (`assignSecretRef`); с `purgeLegacy` —
 *    дополнительно сверить материал и удалить legacy-поля.
 */
export async function migrateSshKeysToVault(
  opts: MigrateSshKeysToVaultOptions,
): Promise<SshKeysMigrationReport> {
  const dryRun = opts.dryRun === true;
  const purgeLegacy = opts.purgeLegacy === true;
  const log = opts.log;

  const records = await opts.sshKeys.listRaw();
  const report: SshKeysMigrationReport = {
    total: records.length,
    legacy: countLegacySshKeys(records),
    migrated: 0,
    skipped: 0,
    purged: 0,
    errors: [],
    dryRun,
  };

  for (const record of records) {
    if (record.secretRef) {
      report.skipped += 1;
      continue;
    }
    if (!hasLegacySshKeyMaterial(record)) {
      // Ни ссылки, ни материала: ключ нерабочий (повреждённая/недописанная
      // запись). Это ошибка данных, а не «нечего переносить».
      report.errors.push({ keyId: record.id, keyName: record.name, code: 'no_material' });
      continue;
    }
    if (dryRun) {
      report.migrated += 1;
      continue;
    }

    try {
      const material = await opts.sshKeys.reveal(record.id);
      if (!material) {
        report.errors.push({ keyId: record.id, keyName: record.name, code: 'no_material' });
        continue;
      }
      const ref = await createSshKeyVaultSecret({
        secrets: opts.secrets,
        id: record.id,
        name: record.name,
        material,
        createdBy: SSH_KEY_MIGRATION_CREATED_BY,
      });
      let purge = false;
      if (purgeLegacy) purge = await canPurgeLegacyMaterial(opts.secrets, ref, record, material);
      const written = await opts.sshKeys.assignSecretRef(record.id, ref, { purgeMaterial: purge });
      if (!written) {
        // Ключ удалили между чтением и записью — запись vault остаётся сиротой,
        // её подберёт обслуживание (не ошибка переноса данных ключа).
        report.errors.push({ keyId: record.id, keyName: record.name, code: 'key_removed' });
        continue;
      }
      report.migrated += 1;
      if (purge) report.purged += 1;
      log?.(`SSH-ключ «${record.name}»: материал перенесён в vault`);
    } catch (err) {
      report.errors.push({
        keyId: record.id,
        keyName: record.name,
        code: errorCode(err),
      });
    }
  }

  return report;
}

/**
 * Сверка перед удалением legacy-значения: материал из vault читается и
 * сравнивается с legacy. Не совпало/не прочиталось — **не** удаляем (резерв
 * важнее экономии места: без него ключ не восстановить).
 */
async function canPurgeLegacyMaterial(
  secrets: VaultSecretRepository,
  ref: SshKeySecretRef,
  record: SSHKey,
  legacy: { privateKey: string; passphrase?: string },
): Promise<boolean> {
  try {
    const fromVault = await readSshKeyVaultMaterial(secrets, ref, record.name);
    return fromVault.privateKey === legacy.privateKey
      && (fromVault.passphrase ?? '') === (legacy.passphrase ?? '');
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
export interface StartupSshKeysMigrationOptions {
  /**
   * Порт SSH-ключей (`StorageContext.sshKeys`). Нет либо не умеет писать ссылку
   * (`assignSecretRef`) — шаг не выполняется; доменный контракт порта не
   * расширяется (проверка — `isSshKeySecretRefWriter`).
   */
  sshKeys?: SSHKeyRepository;
  /** Порт секретов; нет — шаг не выполняется. */
  secrets?: VaultSecretRepository;
  /** Канал лога (по умолчанию `console.warn`). */
  log?: (message: string) => void;
}

/**
 * Перенос SSH-ключей в vault при старте инстанса (best-effort).
 *
 * Почему не блокирует старт: перенос **не** меняет поведение ключей (legacy
 * читается как раньше), поэтому его сбой не должен останавливать инстанс — он
 * попадает в лог одной строкой (`synth doctor` покажет фактическое состояние).
 * Лог без значений: только счётчики.
 */
export async function applyStartupSshKeysMigration(
  opts: StartupSshKeysMigrationOptions,
): Promise<SshKeysMigrationReport | null> {
  if (!opts.sshKeys || !opts.secrets) return null;
  if (!isSshKeySecretRefWriter(opts.sshKeys)) return null;
  const log = opts.log ?? ((message: string) => console.warn(message));
  try {
    const report = await migrateSshKeysToVault({ sshKeys: opts.sshKeys, secrets: opts.secrets });
    if (report.migrated > 0 || report.errors.length > 0) {
      log(
        `⚠️ SSH-ключи: перенесено в vault ${report.migrated} из ${report.legacy} legacy`
          + `${report.errors.length > 0 ? `, ошибок: ${report.errors.length}` : ''}`
          + ' (проверка: synth doctor)',
      );
    }
    return report;
  } catch (err) {
    log(
      `⚠️ Перенос SSH-ключей в vault не выполнен: ${err instanceof Error ? err.message : String(err)}`
        + ' (synth doctor покажет состояние; поведение ключей не изменилось)',
    );
    return null;
  }
}
