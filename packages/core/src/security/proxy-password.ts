/**
 * ADR-099: пароли Basic-аутентификации прокси.
 *
 * **PROP-145 (фаза 5c):** источник истины — единый слой секретов (vault,
 * запись `instance/proxy-password` либо `instance/proxy-<name>-password`,
 * `kind: 'token'`), а файл остаётся **материализацией**: пароль нужен
 * синхронно при резолвинге конфига и инициализации прокси на старте
 * (`shared/config/proxy.ts` читает файл синхронно, `makeProfilePasswordResolver`).
 *
 * Приоритет при чтении — **env > vault > файл**: env профиля
 * (`SYNTH_PROXY_PASSWORD` для `default`, `SYNTH_PROXY_<NAME>_PASSWORD` для
 * остальных) остаётся locked — при env запись из UI даёт 409, значения в env не
 * перезаписываются.
 *
 * Пути материализации (ADR-099, профили):
 * - `default` (legacy) — `{dataDir}/secrets/proxy-password`;
 * - остальные — `{dataDir}/secrets/proxy/<name>.password`.
 *
 * Значение **никогда** не отдаётся через API и не пишется в аудит/логи:
 * наружу — лишь `ProxyPasswordStatus` (`source`/`set`/`removable`).
 * Права `0600`, каталоги — `0700`; запись атомарная (tmp → rename), как
 * `FileStore` (ADR-005).
 */
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PROXY_PASSWORD_ENV,
  proxyProfilePasswordEnv,
  proxyProfilePasswordPath,
  type ProxyPasswordStatus,
} from '@itphx/synth-shared';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import {
  INSTANCE_SECRET_SCOPE_REF,
  bootstrapInstanceSecret,
  findInstanceSecretMeta,
  materializeSecretFile,
  removeInstanceSecret,
  writeInstanceSecret,
  type InstanceSecretBootstrapResult,
  type InstanceSecretDescriptor,
} from './instance-secrets.js';

/** Ошибка файла пароля прокси (код для API/логов). */
export class ProxyPasswordFileError extends Error {
  readonly code = 'EGRESS_PROXY_PASSWORD_FILE_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'ProxyPasswordFileError';
  }
}

/** Каталог секретов инстанса (`0700`). */
export function proxySecretsDir(dataDir: string): string {
  return join(dataDir, 'secrets');
}

/** Путь к файлу пароля legacy-default (`{dataDir}/secrets/proxy-password`). */
export function proxyPasswordPath(dataDir: string): string {
  return join(proxySecretsDir(dataDir), 'proxy-password');
}

/**
 * PROP-145 (фаза 5c): имя записи vault для пароля профиля.
 *
 * `default` — `proxy-password` (историческое имя файла), остальные —
 * `proxy-<name>-password`. Имя стабильно: переименование профиля в конфиге
 * создаёт новую запись осознанно (другой прокси — другой пароль).
 */
export function proxyPasswordSecretName(name: string): string {
  return name === 'default' ? 'proxy-password' : `proxy-${name}-password`;
}

/**
 * Обратное к {@link proxyPasswordSecretName}: имя профиля по имени записи vault.
 *
 * Нужно там, где известна только запись секрета (раздел «Секреты», `refs`), а
 * человеку показывается имя **профиля** прокси. `null` — запись не пароль прокси
 * (конвенция имён живёт здесь, а не у потребителей).
 */
export function proxyProfileNameFromSecretName(secretName: string): string | null {
  if (secretName === 'proxy-password') return 'default';
  const match = /^proxy-(.+)-password$/.exec(secretName);
  return match?.[1] ? match[1] : null;
}

/** Описание инстансного секрета пароля прокси (для раздела «Секреты»). */
export function proxyPasswordDescriptor(
  dataDir: string,
  name: string,
): InstanceSecretDescriptor {
  return {
    name: proxyPasswordSecretName(name),
    filePath: proxyProfilePasswordPath(dataDir, name),
    // Пользовательская строка: без внутренних номеров решений (ADR-099).
    description: name === 'default'
      ? 'Пароль Basic-аутентификации прокси (профиль default)'
      : `Пароль Basic-аутентификации прокси (профиль ${name})`,
    kind: 'token',
    envKey: proxyProfilePasswordEnv(name),
  };
}

/** Непустое env-значение (пустая строка — «не задано», как у резолвера). */
function envPassword(env: NodeJS.ProcessEnv, key = PROXY_PASSWORD_ENV): string | undefined {
  const value = env[key];
  return value !== undefined && value !== '' ? value : undefined;
}

/** Прочитать материализованный файл пароля (trim; `undefined` — нет/пусто). */
async function readProxyPasswordFile(path: string): Promise<string | undefined> {
  try {
    const raw = await readFile(path, 'utf-8');
    return raw.trim() === '' ? undefined : raw.trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    const reason = err instanceof Error ? err.message : String(err);
    throw new ProxyPasswordFileError(`proxy: не удалось прочитать пароль: ${reason}`);
  }
}

/** Источник пароля и возможность удаления через API (без значения). */
export async function getProxyProfilePasswordStatus(
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
  name: string,
  secrets?: VaultSecretRepository,
): Promise<ProxyPasswordStatus> {
  if (envPassword(env, proxyProfilePasswordEnv(name)) !== undefined) {
    return { source: 'env', set: true, removable: false };
  }
  if (!dataDir) return { source: 'none', set: false, removable: false };
  // PROP-145 (фаза 5c): vault приоритетнее файла (файл — материализация).
  if (secrets) {
    try {
      const meta = await findInstanceSecretMeta(secrets, proxyPasswordDescriptor(dataDir, name));
      if (meta) {
        const value = (await secrets.reveal(INSTANCE_SECRET_SCOPE_REF, meta.id)).trim();
        if (value !== '') return { source: 'vault', set: true, removable: true };
      }
    } catch {
      // Материал не читается — проверяем материализацию ниже.
    }
  }
  const fromFile = await readProxyPasswordFile(proxyProfilePasswordPath(dataDir, name));
  if (fromFile !== undefined) return { source: 'file', set: true, removable: true };
  return { source: 'none', set: false, removable: false };
}

/** Источник пароля legacy-default (`SYNTH_PROXY_PASSWORD` / vault / файл). */
export async function getProxyPasswordStatus(
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
  secrets?: VaultSecretRepository,
): Promise<ProxyPasswordStatus> {
  return getProxyProfilePasswordStatus(env, dataDir, 'default', secrets);
}

/**
 * Записать пароль профиля: **vault** (источник истины) + материализация файла
 * (атомарно, `0600`; каталог `0700`). Значение не логируется и не возвращается.
 */
export async function writeProxyProfilePasswordFile(
  dataDir: string,
  name: string,
  password: string,
  secrets?: VaultSecretRepository,
): Promise<void> {
  const value = password.trim();
  if (!value) throw new ProxyPasswordFileError('proxy: пароль не может быть пустым');
  // Vault — источник истины; файл — материализация (прокси читает его на старте).
  try {
    await writeInstanceSecret(secrets, proxyPasswordDescriptor(dataDir, name), value);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ProxyPasswordFileError(`proxy: не удалось записать пароль в vault: ${reason}`);
  }
  await materializeProxyProfilePasswordFile(dataDir, name, value);
}

/** Материализация файла пароля (без vault): атомарно, `0600`, каталог `0700`. */
export async function materializeProxyProfilePasswordFile(
  dataDir: string,
  name: string,
  password: string,
): Promise<void> {
  const value = password.trim();
  if (!value) throw new ProxyPasswordFileError('proxy: пароль не может быть пустым');
  await materializeSecretFile({
    filePath: proxyProfilePasswordPath(dataDir, name),
    value,
    wrapError: (err) => new ProxyPasswordFileError(
      `proxy: не удалось записать пароль: ${err instanceof Error ? err.message : String(err)}`,
    ),
  });
}

/** Записать пароль legacy-default (`{dataDir}/secrets/proxy-password` + vault). */
export async function writeProxyPasswordFile(
  dataDir: string,
  password: string,
  secrets?: VaultSecretRepository,
): Promise<void> {
  return writeProxyProfilePasswordFile(dataDir, 'default', password, secrets);
}

/**
 * Удалить пароль профиля: запись vault и файл-материализация (идемпотентно).
 * Возвращает `true`, если было хоть что-то удалено.
 */
export async function removeProxyProfilePasswordFile(
  dataDir: string,
  name: string,
  secrets?: VaultSecretRepository,
): Promise<boolean> {
  const fromVault = await removeInstanceSecret(secrets, proxyPasswordDescriptor(dataDir, name));
  const fromFile = await removeProxyProfilePasswordFileOnly(dataDir, name);
  return fromVault || fromFile;
}

/** Удалить только файл пароля профиля (идемпотентно). `true`, если файл был. */
export async function removeProxyProfilePasswordFileOnly(
  dataDir: string,
  name: string,
): Promise<boolean> {
  const path = proxyProfilePasswordPath(dataDir, name);
  try {
    await rm(path, { force: false });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    const reason = err instanceof Error ? err.message : String(err);
    throw new ProxyPasswordFileError(`proxy: не удалось удалить пароль: ${reason}`);
  }
}

/** Удалить пароль legacy-default (идемпотентно). */
export async function removeProxyPasswordFile(
  dataDir: string,
  secrets?: VaultSecretRepository,
): Promise<boolean> {
  return removeProxyProfilePasswordFile(dataDir, 'default', secrets);
}

/**
 * PROP-145 (фаза 5c): bootstrap при старте — файл есть, vault-записи нет, значит
 * создаём запись из файла (значение не логируется).
 *
 * Профили берутся из явного списка (конфиг знает их имена), потому что вывести
 * имена из каталога файлов нельзя: `proxy-<name>-password` не восстанавливается
 * обратно в `<name>` для произвольных имён (дефисы/подчёркивания).
 */
export async function bootstrapProxyPasswords(
  dataDir: string,
  names: readonly string[],
  secrets?: VaultSecretRepository,
  log?: (message: string) => void,
): Promise<Record<string, InstanceSecretBootstrapResult>> {
  const results: Record<string, InstanceSecretBootstrapResult> = {};
  for (const name of names) {
    const descriptor = proxyPasswordDescriptor(dataDir, name);
    let fromFile: string | undefined;
    try {
      fromFile = await readProxyPasswordFile(descriptor.filePath);
    } catch {
      fromFile = undefined;
    }
    results[name] = await bootstrapInstanceSecret(secrets, descriptor, {
      readFile: () => fromFile,
      ...(log !== undefined ? { log: (message) => log(`proxy[${name}]: ${message}`) } : {}),
    });
  }
  return results;
}
