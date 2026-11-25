/**
 * PROP-145 (фаза 5a): **фасад vault для SSH-ключей** — материал ключа живёт в
 * едином слое секретов (`VaultSecretRepository`), а запись ключа несёт только
 * ссылку `secretRef`.
 *
 * Зачем отдельный модуль (а не логика внутри файлового/PG стора): правила
 * «как выглядит запись vault для SSH-ключа» обязаны быть **одни** для файловой,
 * in-memory и SQL-реализаций — иначе имена/виды/ошибки разъедутся, а миграция
 * (фаза 5a) создаст записи, которые прочитает не каждый backend. Модуль
 * сознательно не знает ни ФС, ни SQL: он работает через порт секретов, поэтому
 * им пользуются все реализации (PG грузит его ленивым `loadCore()`).
 *
 * ## Модель записи в vault
 *
 * | Поле | Значение |
 * |------|----------|
 * | `scope` | `instance` (SSH-ключи инстансные, ADR-076; проектного скоупа нет) |
 * | `name` | `ssh-<id ключа>` — стабильное: переименование ключа запись не плодит |
 * | `kind` | `keypair` |
 * | материал | приватный ключ (PEM/OpenSSH как пришёл), шифруется мастер-ключом |
 * | `refreshEnc` | passphrase (второй секрет пары; порт отдаёт `revealRefresh`) |
 * | `kindSpec.publicKey` | публичный ключ, если выводится из приватного (`node:crypto`, без внешних утилит) |
 * | `description` | `SSH-ключ <имя>` — подсказка человеку в разделе «Секреты» |
 * | `createdBy` | `system:ssh-keys` (создание фасадом), `system:migration` (перенос) |
 *
 * ## Инварианты
 *
 * - **значение не логируется и не отдаётся наружу**: публичный DTO ключа
 *   (`SSHKeyMeta`) материал не содержит, текст ошибок — только имя/id записи;
 * - **legacy-совместимость**: запись без `secretRef` читается прежним путём
 *   (расшифровка из файла/БД) с предупреждением «legacy, перенесите» один раз на
 *   ключ (см. `warnLegacySshKey`);
 * - **fail-closed**: битая ссылка (секрет удалён) — ошибка порта-key
 *   (`decrypt_failed`), а не «пустой ключ»: git-операция не должна молча
 *   выполняться без ключа.
 */
import { createPublicKey } from 'node:crypto';
import type { SshKeySecretRef, SSHKey, VaultSecretMeta } from '@itphx/synth-shared';
import { warning } from '../logger.js';
import type {
  CreateVaultSecretInput,
  VaultSecretRepository,
} from '../storage/ports/vault-secret-repository.js';
import { VaultSecretStoreError } from '../storage/ports/vault-secret-repository.js';
import { SSHKeyStoreError } from '../storage/ssh-key-store.js';

/** Группа логирования (совпадает с группой SSH-инструментов). */
const LOG_GROUP = 'SSH';

/** Скоуп секретов SSH-ключей: только инстанс (ADR-076). */
export const SSH_KEY_SECRET_SCOPE = 'instance' as const;

/** Скоуп-ссылка порта секретов для записей SSH-ключей. */
export const SSH_KEY_SECRET_SCOPE_REF = { scope: SSH_KEY_SECRET_SCOPE, projectId: null } as const;

/** Вид секрета с материалом SSH-ключа (пара ключей). */
export const SSH_KEY_SECRET_KIND = 'keypair' as const;

/** Автор записей, созданных фасадом (`StorageContext.sshKeys`). */
export const SSH_KEY_SECRET_CREATED_BY = 'system:ssh-keys';

/** Автор записей, созданных миграцией (`migrateSshKeysToVault`). */
export const SSH_KEY_MIGRATION_CREATED_BY = 'system:migration';

/** Имя записи vault для ключа: `ssh-<id ключа>` (стабильно при переименовании). */
export function sshKeySecretName(keyId: string): string {
  return `ssh-${keyId}`;
}

/** Описание записи vault — видно оператору в разделе «Секреты». */
export function sshKeySecretDescription(keyName: string): string {
  return `SSH-ключ ${keyName}`;
}

/** Минимум сведений о записи ключа, нужный материалу vault. */
export interface SshKeyMaterialTarget {
  id: string;
  name: string;
}

/** Материал ключа в открытом виде — только на время записи/раскрытия. */
export interface SshKeyMaterial {
  privateKey: string;
  passphrase?: string;
}

/**
 * Проверка формы ссылки (данные приходят из файла/БД и могут быть любого вида):
 * испорченная ссылка — это «материала нет», а не «читаем что попало».
 */
export function isSshKeySecretRef(value: unknown): value is SshKeySecretRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as { scope?: unknown; secretId?: unknown };
  return ref.scope === SSH_KEY_SECRET_SCOPE
    && typeof ref.secretId === 'string'
    && ref.secretId.trim() !== '';
}

/** Ссылка на vault-секрет для записи ключа. */
export function sshKeySecretRef(secretId: string): SshKeySecretRef {
  return { scope: SSH_KEY_SECRET_SCOPE, secretId };
}

/**
 * Публичный ключ пары — **best-effort** (секретом не является, живёт в
 * `kindSpec`): выводится из приватного `node:crypto` только для форматов, которые
 * он понимает (PEM PKCS#1/PKCS#8, EC). OpenSSH-ключи
 * (`-----BEGIN OPENSSH PRIVATE KEY-----`) `node:crypto` не разбирает — для них
 * публичного материала нет (поле не задаётся, запись остаётся валидной: в
 * `SSHKeyMeta` публичного ключа нет, он нужен лишь как подсказка в vault).
 */
export function deriveSshKeyPublicKey(privateKey: string): string | undefined {
  try {
    return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    return undefined;
  }
}

/** Маппинг ошибки порта секретов в доменную ошибку хранилища SSH-ключей. */
function mapVaultError(err: unknown, keyName: string): SSHKeyStoreError {
  if (err instanceof SSHKeyStoreError) return err;
  if (err instanceof VaultSecretStoreError) {
    if (err.code === 'decrypt_failed' || err.code === 'encryption_unavailable') {
      return new SSHKeyStoreError(err.code, err.message);
    }
    // `not_found`/`invalid`/`duplicate_name`/… — материал недоступен; значение в
    // текст не попадает (порт его и не содержит).
    return new SSHKeyStoreError(
      'decrypt_failed',
      `Секрет SSH-ключа «${keyName}» недоступен в vault (${err.code})`,
    );
  }
  return new SSHKeyStoreError(
    'decrypt_failed',
    `Не удалось прочитать материал SSH-ключа «${keyName}» из vault`,
  );
}

/** Параметры создания записи vault с материалом ключа. */
export interface CreateSshKeyVaultSecretOptions extends SshKeyMaterialTarget {
  secrets: VaultSecretRepository;
  material: SshKeyMaterial;
  /** Автор записи (`system:ssh-keys` — фасад, `system:migration` — миграция). */
  createdBy?: string;
}

/**
 * Создаёт запись vault с материалом ключа и возвращает ссылку на неё.
 *
 * Идемпотентность: имя `ssh-<id>` уникально в скоупе, поэтому повторный вызов
 * для того же ключа не падает `duplicate_name`, а **переиспользует** запись —
 * материал при этом сверяется с переданным и обновляется при расхождении (так
 * повторный прогон миграции после частичного сбоя сходится к одному состоянию).
 */
export async function createSshKeyVaultSecret(
  opts: CreateSshKeyVaultSecretOptions,
): Promise<SshKeySecretRef> {
  const name = sshKeySecretName(opts.id);
  const description = sshKeySecretDescription(opts.name);
  const publicKey = deriveSshKeyPublicKey(opts.material.privateKey);
  const input: CreateVaultSecretInput = {
    name,
    description,
    scope: SSH_KEY_SECRET_SCOPE,
    kind: SSH_KEY_SECRET_KIND,
    value: opts.material.privateKey,
    ...(opts.material.passphrase !== undefined && opts.material.passphrase !== ''
      ? { refreshValue: opts.material.passphrase }
      : {}),
    ...(publicKey !== undefined ? { kindSpec: { publicKey } } : {}),
    createdBy: opts.createdBy ?? SSH_KEY_SECRET_CREATED_BY,
  };

  try {
    const created = await opts.secrets.create(input);
    return sshKeySecretRef(created.id);
  } catch (err) {
    if (!(err instanceof VaultSecretStoreError) || err.code !== 'duplicate_name') {
      throw mapVaultError(err, opts.name);
    }
    // Запись уже существует (повторный вызов/частичный сбой миграции) — берём её
    // и приводим материал к переданному.
    const existing = await opts.secrets.findByName(SSH_KEY_SECRET_SCOPE_REF, name);
    if (!existing) throw mapVaultError(err, opts.name);
    await syncSshKeyVaultMaterial(opts.secrets, existing, opts.name, opts.material);
    return sshKeySecretRef(existing.id);
  }
}

/**
 * Приводит материал существующей записи vault к переданному (только при
 * расхождении: лишняя перезапись — это лишний `rotatedAt` и лишняя работа).
 */
async function syncSshKeyVaultMaterial(
  secrets: VaultSecretRepository,
  secret: VaultSecretMeta,
  keyName: string,
  material: SshKeyMaterial,
): Promise<void> {
  let current: SshKeyMaterial | null = null;
  try {
    current = await readSshKeyVaultMaterial(secrets, { scope: 'instance', secretId: secret.id });
  } catch {
    // Не читается (чужой мастер-ключ/повреждение) — перезаписываем материалом.
  }
  const sameMaterial =
    current !== null
    && current.privateKey === material.privateKey
    && (current.passphrase ?? '') === (material.passphrase ?? '');
  if (sameMaterial) return;
  await updateSshKeyVaultMaterial(secrets, { scope: 'instance', secretId: secret.id }, {
    keyName,
    material,
  });
}

/** Расшифрованный материал ключа из vault (значение не логируется). */
export async function readSshKeyVaultMaterial(
  secrets: VaultSecretRepository,
  ref: SshKeySecretRef,
  keyName = ref.secretId,
): Promise<SshKeyMaterial> {
  const scopeRef = { scope: SSH_KEY_SECRET_SCOPE, projectId: null };
  let privateKey: string;
  try {
    privateKey = await secrets.reveal(scopeRef, ref.secretId);
  } catch (err) {
    throw mapVaultError(err, keyName);
  }
  if (privateKey.trim() === '') {
    throw new SSHKeyStoreError('decrypt_failed', `Материал SSH-ключа «${keyName}» пуст в vault`);
  }
  let passphrase: string | null = null;
  try {
    passphrase = await secrets.revealRefresh(scopeRef, ref.secretId);
  } catch (err) {
    throw mapVaultError(err, keyName);
  }
  return passphrase === null || passphrase === ''
    ? { privateKey }
    : { privateKey, passphrase };
}

/** Параметры обновления материала в vault. */
export interface UpdateSshKeyVaultMaterialOptions {
  /** Имя ключа — для текстов ошибок (значение не попадает). */
  keyName: string;
  material: SshKeyMaterial;
}

/**
 * Заменяет материал записи vault (`rotateMaterial`): значение перешифровывается
 * портом, ссылка (`secretRef`) не меняется — потребителю нечего обновлять.
 *
 * `passphrase` приходит вместе с материалом: `undefined` — passphrase у ключа нет
 * (второй секрет записи удаляется), `''` — тоже удаление.
 */
export async function updateSshKeyVaultMaterial(
  secrets: VaultSecretRepository,
  ref: SshKeySecretRef,
  opts: UpdateSshKeyVaultMaterialOptions,
): Promise<void> {
  const scopeRef = { scope: SSH_KEY_SECRET_SCOPE, projectId: null };
  const publicKey = deriveSshKeyPublicKey(opts.material.privateKey);
  try {
    const updated = await secrets.update(scopeRef, ref.secretId, {
      value: opts.material.privateKey,
      refreshValue: opts.material.passphrase ?? '',
      ...(publicKey !== undefined ? { kindSpec: { publicKey } } : {}),
    });
    if (!updated) {
      throw new SSHKeyStoreError(
        'decrypt_failed',
        `Секрет SSH-ключа «${opts.keyName}» не найден в vault`,
      );
    }
  } catch (err) {
    throw mapVaultError(err, opts.keyName);
  }
}

/**
 * Удаляет запись vault с материалом ключа (идемпотентно: нет записи — не ошибка).
 *
 * Вызывается при удалении ключа **после** проверки, что на секрет больше никто не
 * ссылается: ссылка в модели одна на ключ, но проверку делает реализация
 * хранилища (у файлового стора это `listRaw`, у SQL — запрос по `secret_ref`).
 */
export async function removeSshKeyVaultSecret(
  secrets: VaultSecretRepository,
  ref: SshKeySecretRef,
): Promise<void> {
  try {
    await secrets.remove({ scope: SSH_KEY_SECRET_SCOPE, projectId: null }, ref.secretId);
  } catch {
    // Best-effort: удаление ключа уже состоялось, «мусор» в vault не должен
    // отменять операцию (его подберёт `synth doctor`, отчёт — без значений).
  }
}

/** Уже предупреждённые ключи: `warn` про legacy-материал — один раз за процесс. */
const legacyWarned = new Set<string>();

/**
 * Предупреждение о legacy-записи (материал ещё в файле/БД, не в vault):
 * **один раз на ключ** за жизнь процесса — `reveal` вызывается на каждый
 * git/ssh-вызов, иначе лог залился бы повторами.
 */
export function warnLegacySshKey(record: Pick<SSHKey, 'id' | 'name'>): void {
  if (legacyWarned.has(record.id)) return;
  legacyWarned.add(record.id);
  warning(
    LOG_GROUP,
    `SSH-ключ «${record.name}» хранит материал в legacy-месте (не в vault): `
      + 'перенесите его — synth doctor --fix (или migrateSshKeysToVault)',
  );
}

/** Сброс памяти предупреждений (тесты: «один раз» проверяется изолированно). */
export function resetLegacySshKeyWarnings(): void {
  legacyWarned.clear();
}

/** Признак «материал ключа ещё в legacy-месте» (зашифрованный токен в записи). */
export function hasLegacySshKeyMaterial(record: Pick<SSHKey, 'privateKey'>): boolean {
  return typeof record.privateKey === 'string' && record.privateKey.trim() !== '';
}
