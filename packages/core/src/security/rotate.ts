import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWrite, hasVaultMaterial, isVaultHashMaterial } from '@itphx/synth-shared';
import type { VaultSecret, VaultSecretKind, VaultSecretScope } from '@itphx/synth-shared';
import {
  MASTER_KEY_LENGTH,
  clearMasterKeyCache,
  decodeMasterKey,
  masterKeyFilePath,
  readMasterKeyFile,
} from './crypto.js';
import { SSHKeyStore, type RotateMasterKeyResult } from '../storage/ssh-key-store.js';
import { ExternalCredentialStore } from '../storage/external-credential-store.js';
import type { RotateExternalCredentialKeyResult } from '../storage/ports/external-credential-repository.js';
import { WebhookStore, type RotateWebhookKeyResult } from '../storage/webhook-store.js';
import { VaultSecretStore, planFieldRotation } from '../storage/vault-secret-store.js';
import {
  VaultSecretStoreError,
  type RotateVaultSecretsKeyResult,
} from '../storage/ports/vault-secret-repository.js';
import type { StorageContext } from '../storage/storage-context.js';

/**
 * ADR-076/ADR-105/ADR-052/PROP-145: one-shot ротация мастер-ключа шифрования секретов.
 *
 * Хелпер не читает `$SYNTH_DATA_DIR` в обход стора: перешифровка идёт
 * через `store.rotateMasterKey` (атомарные записи), а файл
 * `{dataDir}/secrets/master.key` перезаписывается тем же форматом, что и
 * `resolveMasterKey` (0600, каталог 0700, tmp→rename).
 *
 * Перешифровываются **четыре** точки: SSH-ключи агентов (ADR-076), внешние
 * доступы к коннекторам (ADR-105 Ф4: `secretEnc`/`refreshEnc`), signing-секреты
 * подписок исходящих webhooks (ADR-052 этап II: `secret`) и единый слой секретов —
 * vault (PROP-145 шаг 1c-1, шардинг `vault/instance.json` +
 * `vault/project/<id>.json`). Записи `kind: 'hash'` vault не ротируются: у них
 * нет шифротекста (нужен перевыпуск значения).
 */

export type MasterKeyRotationErrorCode =
  | 'master_key_missing'
  | 'key_conflict'
  | 'key_file_read_failed'
  | 'invalid_key';

/** Типизированная ошибка ротации мастер-ключа (сообщения без утечки материала ключа). */
export class MasterKeyRotationError extends Error {
  constructor(
    readonly code: MasterKeyRotationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MasterKeyRotationError';
  }
}

export interface RotateSecretsMasterKeyOptions {
  dataDir: string;
  /** Явный старый мастер-ключ (base64 32 Б / hex 64); приоритетнее env/config/файла. */
  oldKey?: string;
  /** Файл со старым мастер-ключом (альтернатива `oldKey`). */
  oldKeyFile?: string;
  /** Явный новый мастер-ключ; пусто — сгенерировать случайные 32 байта. */
  newKey?: string;
  /** Файл с новым мастер-ключом (альтернатива `newKey`). */
  newKeyFile?: string;
  /** Эффективный ключ из env/config (`resolveSecretKey`); пусто — файл `master.key`. */
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
  /** Предпросмотр: счётчики считаются, ничего не пишется. */
  dryRun?: boolean;
}

export type MasterKeySource = 'explicit' | 'env' | 'config' | 'file';

/**
 * Элемент плана ротации vault (PROP-145 шаг 1c-1): адрес записи **без значения** —
 * ровно то, что можно показать пользователю в предпросмотре.
 */
export interface VaultRotationPlanEntry {
  scope: VaultSecretScope;
  projectId: string | null;
  name: string;
  kind: VaultSecretKind;
  /**
   * `rotate` — материал будет перешифрован; `skip` — менять нечего (`kind: 'hash'`
   * необратим — нужен перевыпуск — или запись уже под новым ключом).
   */
  action: 'rotate' | 'skip';
}

/** Сводка по vault: счётчики (как у остальных точек) + план без значений. */
export interface RotateVaultSecretsSummary extends RotateVaultSecretsKeyResult {
  plan: VaultRotationPlanEntry[];
}

export interface RotateSecretsMasterKeyResult extends RotateMasterKeyResult {
  dryRun: boolean;
  oldKeySource: MasterKeySource;
  newKeySource: 'explicit' | 'generated';
  /** Предупреждения для показа пользователю (ключ из env/config и т.п.). */
  warnings: string[];
  /** Сводка по внешним доступам (ADR-105 Ф4): те же счётчики, что и по SSH-ключам. */
  credentials: RotateExternalCredentialKeyResult;
  /** Сводка по signing-секретам webhooks (ADR-052 этап II): те же счётчики. */
  webhooks: RotateWebhookKeyResult;
  /** Сводка по единому слою секретов (PROP-145 шаг 1c-1): счётчики и план. */
  vault: RotateVaultSecretsSummary;
}

/**
 * Ротация мастер-ключа секретов (SSH-ключи + внешние доступы + вебхуки + vault).
 *
 * Старый ключ: явный материал (`oldKey`/`oldKeyFile`) → env `SYNTH_SECRET_KEY`/
 * `secretKey` (env/config) → файл `{dataDir}/secrets/master.key`. Отсутствие
 * файла — явная ошибка (`master_key_missing`), НЕ генерация нового ключа.
 * Новый ключ: явный материал либо `randomBytes(32)`.
 *
 * Порядок: сначала **preflight всех четырёх точек** (сухой прогон — план без
 * записи): запись, которая не расшифровывается ни старым, ни новым ключом,
 * прерывает операцию ДО первой записи. Затем перешифровка SSH-ключей, внешних
 * доступов, signing-секретов webhooks и секретов vault, и только потом — перезапись
 * файла `master.key` (0600) и сброс кэша мастер-ключа. Если эффективный ключ задан
 * через env/config, файл всё равно пишется, но добавляется предупреждение: при
 * старте он будет проигнорирован — ключ нужно обновить в env/config.
 */
export async function rotateSecretsMasterKey(
  opts: RotateSecretsMasterKeyOptions,
): Promise<RotateSecretsMasterKeyResult> {
  const env = opts.env ?? process.env;
  const dryRun = !!opts.dryRun;

  const { material: oldMaterial, source: oldKeySource } = await resolveOldKeyMaterial(opts, env);
  const oldKey = decodeKey(oldMaterial, 'старого');

  const newMaterial = await resolveMaterial(opts.newKey, opts.newKeyFile, 'нового');
  const newKey = newMaterial ? decodeKey(newMaterial, 'нового') : randomBytes(MASTER_KEY_LENGTH);
  const newKeySource: 'explicit' | 'generated' = newMaterial ? 'explicit' : 'generated';

  const warnings: string[] = [];
  if (oldKeySource === 'env' || oldKeySource === 'config') {
    const where = oldKeySource === 'env' ? 'env SYNTH_SECRET_KEY' : 'config.security.secretKey';
    warnings.push(
      `Эффективный мастер-ключ задан через ${where}; файл ${masterKeyFilePath(opts.dataDir)} будет записан, но при старте проигнорирован — обновите ключ в ${where}.`,
    );
  }
  if (oldKey.equals(newKey)) {
    warnings.push('Новый ключ совпадает со старым — ротация не требуется.');
  }

  // ADR-096 (W2.4): конструирование намеренно — one-shot утилита ротации
  // работает по явному `--data-dir` вне жизненного цикла инстанса (нет
  // собранного `StorageContext`, ротация запускается из CLI/скрипта).
  const sshStore = new SSHKeyStore({ dataDir: opts.dataDir });
  const credentialStore = new ExternalCredentialStore({ dataDir: opts.dataDir });
  const webhookStore = new WebhookStore({ dataDir: opts.dataDir });
  // PROP-145 (шаг 1c-1): единый слой секретов — та же one-shot сборка по явному
  // `--data-dir` (шардинг `vault/instance.json` + `vault/project/<id>.json`).
  const vaultStore = new VaultSecretStore({
    dataDir: opts.dataDir,
    ...(opts.secretKey !== undefined ? { secretKey: opts.secretKey } : {}),
    env,
  });

  // Preflight всех четырёх точек ДО первой записи: сухой прогон считает план и
  // проверяет, что каждая запись расшифровывается новым либо старым ключом.
  // Иначе частичная ротация оставила бы данные нечитаемыми (в `master.key`
  // ещё старый ключ).
  const sshPlan = await sshStore.rotateMasterKey(oldKey, newKey, { dryRun: true });
  const credentialPlan = await credentialStore.rotateMasterKey(oldKey, newKey, { dryRun: true });
  const webhookPlan = await webhookStore.rotateMasterKey(oldKey, newKey, { dryRun: true });
  // vault идёт по всем шардам (instance + все существующие проектные) — без
  // отдельного `dryRun` в порте: план строится из сырых записей и никаких
  // записей не делает.
  const vaultPlan = await planVaultRotation(vaultStore, oldKey, newKey);

  if (dryRun) {
    return {
      ...sshPlan,
      credentials: credentialPlan,
      webhooks: webhookPlan,
      vault: vaultPlan,
      dryRun: true,
      oldKeySource,
      newKeySource,
      warnings,
    };
  }

  const summary = await sshStore.rotateMasterKey(oldKey, newKey);
  const credentialSummary = await credentialStore.rotateMasterKey(oldKey, newKey);
  const webhookSummary = await webhookStore.rotateMasterKey(oldKey, newKey);
  // Материалы ключей — в той же форме, что пришли (порт валидирует их сам).
  const vaultSummary = await vaultStore.rotateMasterKey(oldMaterial, newKey.toString('base64'));

  await writeMasterKeyFile(opts.dataDir, newKey);
  clearMasterKeyCache();

  return {
    ...summary,
    credentials: credentialSummary,
    webhooks: webhookSummary,
    vault: { ...vaultSummary, plan: vaultPlan.plan },
    dryRun,
    oldKeySource,
    newKeySource,
    warnings,
  };
}

/**
 * Preflight vault (PROP-145 шаг 1c-1): перебирает **все** шарды (instance и все
 * существующие проектные) и проверяет, что каждый материал расшифровывается новым
 * либо старым ключом. Ничего не пишет: отказ (`decrypt_failed`) не оставляет
 * частичной ротации (файлы/строки не перезаписываются, `master.key` ещё старый).
 *
 * В план попадают только адреса записей (`scope`/`projectId`/`name`/`kind`) —
 * значения секретов не покидают слой хранения (PROP-145).
 */
async function planVaultRotation(
  store: { listRawAll(): Promise<VaultSecret[]> },
  oldKey: Buffer,
  newKey: Buffer,
): Promise<RotateVaultSecretsSummary> {
  const records = await store.listRawAll();
  const plan: VaultRotationPlanEntry[] = [];
  const failures: string[] = [];
  let rotated = 0;
  let skipped = 0;

  for (const secret of records) {
    const entry = {
      scope: secret.scope,
      projectId: secret.projectId,
      name: secret.name,
      kind: secret.kind,
    } satisfies Omit<VaultRotationPlanEntry, 'action'>;
    if (secret.kind === 'hash' || isVaultHashMaterial(secret.material as string)) {
      // PROP-145: `hash` необратим — ротация ключа его не касается (нужен
      // перевыпуск значения), поэтому в плане он `skip`, а не ошибка.
      skipped += 1;
      plan.push({ ...entry, action: 'skip' });
      continue;
    }

    // ADR-151: у `pending`-записи материала нет — перешифровывать нечего
    // (значение впишут позже, оно сразу будет зашифровано действующим ключом).
    if (!hasVaultMaterial(secret.material)) {
      skipped += 1;
      plan.push({ ...entry, action: 'skip' });
      continue;
    }

    // `planFieldRotation` — тот же хелпер, которым считает сама ротация
    // (`FieldRotation`): plaintext → шифр новым (`upgraded`), старый шифр →
    // перешифровка (`rotated`), уже новый → `unchanged`, иначе `null` (=отказ).
    const material = planFieldRotation(secret.material as string, oldKey, newKey);
    let failed = material === null;
    let changed = material !== null && material.kind !== 'unchanged';
    if (!failed && secret.refreshEnc !== undefined && secret.refreshEnc !== '') {
      const refresh = planFieldRotation(secret.refreshEnc, oldKey, newKey);
      if (refresh === null) failed = true;
      else if (refresh.kind !== 'unchanged') changed = true;
    }
    if (failed) {
      // В списке — адрес записи (скоуп/имя), значения секрета не печатаем.
      failures.push(vaultSecretAddress(secret));
      continue;
    }

    if (changed) rotated += 1;
    else skipped += 1;
    plan.push({ ...entry, action: changed ? 'rotate' : 'skip' });
  }

  if (failures.length > 0) {
    throw new VaultSecretStoreError(
      'decrypt_failed',
      `Не удалось расшифровать секреты vault (ни старым, ни новым ключом): ${[...failures].sort().join(', ')}`,
    );
  }

  return { rotated, skipped, plan };
}

/** Адрес записи для отчёта (`instance/<имя>` либо `project/<id>/<имя>`) — без значения. */
function vaultSecretAddress(secret: { scope: VaultSecretScope; projectId: string | null; name: string }): string {
  return secret.scope === 'instance'
    ? `instance/${secret.name}`
    : `project/${secret.projectId ?? ''}/${secret.name}`;
}

async function resolveOldKeyMaterial(
  opts: RotateSecretsMasterKeyOptions,
  env: NodeJS.ProcessEnv,
): Promise<{ material: string; source: MasterKeySource }> {
  const explicit = await resolveMaterial(opts.oldKey, opts.oldKeyFile, 'старого');
  if (explicit) return { material: explicit, source: 'explicit' };

  const secretKey = opts.secretKey?.trim();
  if (secretKey) return { material: secretKey, source: 'config' };

  const envKey = env.SYNTH_SECRET_KEY?.trim();
  if (envKey) return { material: envKey, source: 'env' };

  const fileKey = await readMasterKeyFile(opts.dataDir);
  if (!fileKey) {
    throw new MasterKeyRotationError(
      'master_key_missing',
      `Мастер-ключ не найден: ${masterKeyFilePath(opts.dataDir)}. Ротация без исходного ключа невозможна (укажите --old-key/--old-key-file).`,
    );
  }
  return { material: fileKey.toString('base64'), source: 'file' };
}

/** Единый резолвинг материала ключа из пары «значение/файл» (обе заданы — конфликт). */
async function resolveMaterial(
  value: string | undefined,
  file: string | undefined,
  label: string,
): Promise<string | null> {
  const direct = value?.trim();
  const filePath = file?.trim();
  if (direct && filePath) {
    throw new MasterKeyRotationError(
      'key_conflict',
      `Для ${label} ключа укажите что-то одно: значение или файл.`,
    );
  }
  if (direct) return direct;
  if (!filePath) return null;
  const raw = await readFile(filePath, 'utf-8').catch(() => null);
  if (raw === null) {
    throw new MasterKeyRotationError(
      'key_file_read_failed',
      `Не удалось прочитать файл ${label} ключа: ${filePath}`,
    );
  }
  const material = raw.trim();
  if (!material) {
    throw new MasterKeyRotationError(
      'key_file_read_failed',
      `Файл ${label} ключа пуст: ${filePath}`,
    );
  }
  return material;
}

function decodeKey(material: string, label: string): Buffer {
  try {
    return decodeMasterKey(material);
  } catch {
    throw new MasterKeyRotationError(
      'invalid_key',
      `Неверный формат ${label} мастер-ключа (нужно 32 байта base64 или 64 hex-символа).`,
    );
  }
}

/** Атомарная запись `master.key` (0600, каталог 0700) — формат `resolveMasterKey`. */
async function writeMasterKeyFile(dataDir: string, key: Buffer): Promise<void> {
  const filePath = masterKeyFilePath(dataDir);
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  await atomicWrite(
    (p, d) => writeFile(p, d, { encoding: 'utf-8', mode: 0o600 }),
    (o, n) => rename(o, n),
    filePath,
    key.toString('base64'),
  );
  await chmod(filePath, 0o600);
}

// ---------------------------------------------------------------------------
// Storage-aware ротация (PROP-145: закрытие долга «ротация в БД-контуре»)
// ---------------------------------------------------------------------------

/**
 * Сводка ротации **одной точки** хранения (без значений и без id записей).
 *
 * `supported: false` — порт этого backend'а не предоставляет
 * `rotateMasterKey` (например, подписки webhooks в PG: legacy-колонки там нет,
 * signing-секрет живёт ссылкой на vault). Такая точка не ошибка: ротировать
 * нечего, потому что зашифрованных полей в записях нет.
 */
export interface StorageRotationPointSummary {
  supported: boolean;
  /** Записей в хранилище точки (`0`, если порт не сообщает). */
  total: number;
  /** Перешифровано старым ключом на новый. */
  rotated: number;
  /** Зашифровано новым ключом впервые (plaintext → шифр). */
  upgraded: number;
  /** Не изменено (уже новый ключ, либо менять нечего — `hash`/ссылка на vault). */
  skipped: number;
}

/** Точки ротации: ровно те порты `StorageContext`, у которых есть `rotateMasterKey`. */
export interface StorageRotationPoints {
  /** Единый слой секретов (`StorageContext.secrets`) — плюс план адресов записей. */
  vault: StorageRotationPointSummary & { plan: VaultRotationPlanEntry[] };
  /** SSH-ключи агентов (ADR-076, PROP-145 фаза 5a). */
  sshKeys: StorageRotationPointSummary;
  /** Внешние доступы/креды коннекторов (ADR-105). */
  externalCredentials: StorageRotationPointSummary;
  /** Signing-секреты подписок webhooks (ADR-052 этап II, PROP-145 фаза 5b). */
  webhooks: StorageRotationPointSummary;
}

export interface RotateStorageMasterKeyResult {
  dryRun: boolean;
  oldKeySource: MasterKeySource;
  newKeySource: 'explicit' | 'generated';
  /**
   * Новый ключ записан в `{dataDir}/secrets/master.key`. `false` — эффективный
   * ключ задан через env/config (файл при старте игнорируется): ключ нужно
   * обновить там, иначе данные под новым ключом не прочитаются.
   */
  masterKeyFileWritten: boolean;
  warnings: string[];
  points: StorageRotationPoints;
}

export interface RotateStorageMasterKeyOptions {
  /**
   * Собранный слой хранения (ADR-096): ротация идёт **через порты**, поэтому
   * работает в любом backend'е (`file`, `memory`, `postgres`) без ветвлений по
   * типу хранилища.
   */
  storage: Pick<StorageContext, 'secrets' | 'sshKeys' | 'externalCredentials' | 'webhooks'> & {
    /**
     * Тип backend'а (`memory` — эфемерное хранилище без at-rest шифрования:
     * материал там зашифрован ключом самого процесса, поэтому план по ключам
     * не строится и ротация — забота порта).
     */
    kind?: StorageContext['kind'];
  };
  /** Каталог данных: файл `secrets/master.key` и путь в предупреждениях. */
  dataDir: string;
  /** Явный старый мастер-ключ (base64 32 Б / hex 64); приоритетнее env/config/файла. */
  oldKey?: string;
  /** Файл со старым мастер-ключом (альтернатива `oldKey`). */
  oldKeyFile?: string;
  /** Явный новый мастер-ключ; пусто — сгенерировать случайные 32 байта. */
  newKey?: string;
  /** Файл с новым мастер-ключом (альтернатива `newKey`). */
  newKeyFile?: string;
  /** Эффективный ключ из env/config (`resolveSecretKey`); пусто — файл `master.key`. */
  secretKey?: string;
  env?: NodeJS.ProcessEnv;
  /** Предпросмотр: preflight и счётчики, ничего не пишется. */
  dryRun?: boolean;
}

/** Порт с бинарным материалом ключа (`sshKeys`/`externalCredentials`/`webhooks`). */
type BufferKeyRotator = (
  oldKey: Buffer,
  newKey: Buffer,
  opts?: { dryRun?: boolean },
) => Promise<unknown>;

/** Порт vault: материал ключа — строкой (base64/hex), без `dryRun` (preflight внутри). */
type StringKeyRotator = (oldKey: string, newKey: string) => Promise<unknown>;

/** Структурный признак «порт умеет ротацию» — без приведения к конкретному классу. */
function _rotatorOf<T>(port: unknown): T | null {
  if (!port || typeof port !== 'object') return null;
  const candidate = port as { rotateMasterKey?: unknown };
  if (typeof candidate.rotateMasterKey !== 'function') return null;
  return candidate.rotateMasterKey.bind(port) as unknown as T;
}

/** Счётчики из ответа порта (`total`/`rotated`/`upgraded`/`skipped`) — без id. */
function _pointCounters(result: unknown): Omit<StorageRotationPointSummary, 'supported'> {
  const record = (result ?? {}) as Record<string, unknown>;
  const num = (key: string): number => {
    const value = record[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  return { total: num('total'), rotated: num('rotated'), upgraded: num('upgraded'), skipped: num('skipped') };
}

/** Пустая сводка точки (`supported: true`, счётчики нулевые). */
function _emptyPoint(supported: boolean): StorageRotationPointSummary {
  return { supported, total: 0, rotated: 0, upgraded: 0, skipped: 0 };
}

/**
 * PROP-145: **storage-aware** ротация мастер-ключа — перешифровка идёт через
 * порты `StorageContext`, а не по файловому каталогу.
 *
 * Зачем отдельно от {@link rotateSecretsMasterKey}: тот собирает файловые стора
 * по `--data-dir` и перезаписывает `master.key`. При `storage.backend=postgres`
 * записи живут в БД, и такой путь оставил бы их под старым ключом (тихая потеря
 * данных) — поэтому раньше роут отвечал `409 ROTATION_UNSUPPORTED`. Здесь
 * перебираются **порты**, у которых есть `rotateMasterKey`
 * (`secrets`/`sshKeys`/`externalCredentials`/`webhooks`), поэтому backend
 * хранения не важен.
 *
 * Порядок и гарантии те же, что у файловой ротации:
 * 1. **preflight всех точек** до первой записи (сухой прогон каждого порта +
 *    план vault по `listRawAll`): запись, которая не расшифровывается ни старым,
 *    ни новым ключом, прерывает операцию, ничего не записав;
 * 2. перешифровка: vault — **первым** (порты SSH-ключей/вебхуков делегируют
 *    материал, живущий в vault: их повторный проход идемпотентен и даёт
 *    `skipped`), затем остальные точки;
 * 3. запись `{dataDir}/secrets/master.key` (0600) и сброс кэша мастер-ключа —
 *    только если файл и есть источник ключа (или ключи заданы явно). При
 *    env/config ключе файл не пишется (иначе он молча ничего не значит), а в
 *    `warnings` попадает требование обновить ключ в env/config.
 *
 * Значения секретов не читаются наружу и не попадают в отчёт: только адреса
 * записей vault (`plan`) и счётчики.
 */
export async function rotateStorageMasterKey(
  opts: RotateStorageMasterKeyOptions,
): Promise<RotateStorageMasterKeyResult> {
  const env = opts.env ?? process.env;
  const dryRun = !!opts.dryRun;

  const { material: oldMaterial, source: oldKeySource } = await resolveOldKeyMaterial(opts, env);
  const oldKey = decodeKey(oldMaterial, 'старого');
  const newMaterial = await resolveMaterial(opts.newKey, opts.newKeyFile, 'нового');
  const newKey = newMaterial ? decodeKey(newMaterial, 'нового') : randomBytes(MASTER_KEY_LENGTH);
  const newKeySource: 'explicit' | 'generated' = newMaterial ? 'explicit' : 'generated';

  const warnings: string[] = [];
  const keyFromEnvOrConfig = oldKeySource === 'env' || oldKeySource === 'config';
  if (keyFromEnvOrConfig) {
    const where = oldKeySource === 'env' ? 'env SYNTH_SECRET_KEY' : 'config.security.secretKey';
    warnings.push(
      `Эффективный мастер-ключ задан через ${where}; файл ${masterKeyFilePath(opts.dataDir)} не записан — `
        + `обновите ключ в ${where} до перезапуска, иначе данные под новым ключом не прочитаются.`,
    );
  }
  if (oldKey.equals(newKey)) {
    warnings.push('Новый ключ совпадает со старым — ротация не требуется.');
  }

  const vaultRotator = _rotatorOf<StringKeyRotator>(opts.storage.secrets);
  const sshRotator = _rotatorOf<BufferKeyRotator>(opts.storage.sshKeys);
  const credentialRotator = _rotatorOf<BufferKeyRotator>(opts.storage.externalCredentials);
  const webhookRotator = _rotatorOf<BufferKeyRotator>(opts.storage.webhooks);

  if (!vaultRotator) {
    throw new VaultSecretStoreError(
      'encryption_unavailable',
      'Порт секретов не предоставляет ротацию мастер-ключа: обновите слой хранения',
    );
  }

  // 1. Preflight всех точек ДО первой записи. Для ssh/credentials/webhooks это
  //    штатный `dryRun` порта (считает план и расшифровывает каждое поле), для
  //    vault — план по сырым записям всех шардов (`listRawAll`, без записи).
  //
  //    Исключение — эфемерный `memory`-backend: его материал зашифрован ключом
  //    самого процесса, а не мастер-ключом, поэтому план по паре ключей там не
  //    строится (любая запись «не расшифровывается») — счётчики берём из самого
  //    порта, а перешифровку делает он же.
  const ephemeral = opts.storage.kind === 'memory';
  const vaultPlan = ephemeral
    ? { rotated: 0, skipped: (await opts.storage.secrets.listRawAll()).length, plan: [] as VaultRotationPlanEntry[] }
    : await planVaultRotation(opts.storage.secrets, oldKey, newKey);
  const sshPlan = sshRotator ? _pointCounters(await sshRotator(oldKey, newKey, { dryRun: true })) : null;
  const credentialPlan = credentialRotator
    ? _pointCounters(await credentialRotator(oldKey, newKey, { dryRun: true }))
    : null;
  const webhookPlan = webhookRotator
    ? _pointCounters(await webhookRotator(oldKey, newKey, { dryRun: true }))
    : null;

  const plannedVault: StorageRotationPointSummary = {
    supported: true,
    total: vaultPlan.rotated + vaultPlan.skipped,
    rotated: vaultPlan.rotated,
    upgraded: 0,
    skipped: vaultPlan.skipped,
  };
  if (dryRun) {
    return {
      dryRun: true,
      oldKeySource,
      newKeySource,
      masterKeyFileWritten: false,
      warnings,
      points: {
        vault: { ...plannedVault, plan: vaultPlan.plan },
        sshKeys: sshPlan ? { ...sshPlan, supported: true } : _emptyPoint(false),
        externalCredentials: credentialPlan ? { ...credentialPlan, supported: true } : _emptyPoint(false),
        webhooks: webhookPlan ? { ...webhookPlan, supported: true } : _emptyPoint(false),
      },
    };
  }

  // 2. Перешифровка. vault — первым: SSH-ключи и подписки webhooks хранят
  //    материал ссылкой в vault, и их порты делегируют ротацию ему; повторный
  //    проход идемпотентен (уже новый ключ → `skipped`), поэтому двойной
  //    перешифровки не происходит.
  const vaultSummary = await vaultRotator(oldMaterial, newKey.toString('base64'));
  const sshSummary = sshRotator ? _pointCounters(await sshRotator(oldKey, newKey)) : null;
  const credentialSummary = credentialRotator
    ? _pointCounters(await credentialRotator(oldKey, newKey))
    : null;
  const webhookSummary = webhookRotator ? _pointCounters(await webhookRotator(oldKey, newKey)) : null;

  // 3. Файл ключа — только когда он и есть источник (или ключи заданы явно).
  const masterKeyFileWritten = !keyFromEnvOrConfig;
  if (masterKeyFileWritten) await writeMasterKeyFile(opts.dataDir, newKey);
  clearMasterKeyCache();

  return {
    dryRun: false,
    oldKeySource,
    newKeySource,
    masterKeyFileWritten,
    warnings,
    points: {
      // Счётчики vault — из ответа порта; `total` — из плана (порт его не отдаёт).
      vault: {
        supported: true,
        total: plannedVault.total,
        rotated: _pointCounters(vaultSummary).rotated,
        upgraded: 0,
        skipped: _pointCounters(vaultSummary).skipped,
        plan: vaultPlan.plan,
      },
      sshKeys: sshSummary ? { ...sshSummary, supported: true } : _emptyPoint(false),
      externalCredentials: credentialSummary
        ? { ...credentialSummary, supported: true }
        : _emptyPoint(false),
      webhooks: webhookSummary ? { ...webhookSummary, supported: true } : _emptyPoint(false),
    },
  };
}
