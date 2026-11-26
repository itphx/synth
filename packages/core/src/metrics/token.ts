/**
 * ADR-094: разрешение bearer-токена `/metrics`.
 *
 * Источники (инвариант 13 — секреты не в config.yaml):
 * 1) env `SYNTH_METRICS_TOKEN` (trim, пустое — «не задано»);
 * 2) **vault** (PROP-145 фаза 5c): запись `instance/metrics-token`
 *    (`kind: 'token'`) — источник истины;
 * 3) файл `{dataDir}/secrets/metrics-token` (trim) — **материализация** vault
 *    (совместимость: синхронное чтение, операции без порта секретов).
 *
 * Приоритет: **env > vault > файл**. Env остаётся locked: он приоритетнее и не
 * перезаписывается из UI (409 `CONFLICT`), как и раньше.
 *
 * Запись (`PUT /api/v2/settings/metrics/token`, CLI) идёт в vault **и**
 * материализует файл `0600` (write-only — значение наружу не отдаётся).
 * Содержимое **не логируется**. Токен читается на каждый запрос `/metrics` —
 * правка из UI применяется без рестарта.
 */
import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import {
  bootstrapInstanceSecret,
  inspectInstanceSecret,
  materializeSecretFile,
  readInstanceSecret,
  removeInstanceSecret,
  writeInstanceSecret,
  type InstanceSecretBootstrapResult,
  type InstanceSecretDescriptor,
} from '../security/instance-secrets.js';

/** Минимальная длина токена `/metrics` (после trim). */
export const MIN_METRICS_TOKEN_LENGTH = 16;

/** Источник действующего токена (PROP-145 фаза 5c: добавлен `vault`). */
export type MetricsTokenSource = 'env' | 'vault' | 'file' | 'none';

/** Статус токена без раскрытия значения. */
export interface MetricsTokenStatus {
  configured: boolean;
  source: MetricsTokenSource;
}

/** Путь к файлу токена: `{dataDir}/secrets/metrics-token`. */
export function metricsTokenPath(dataDir: string): string {
  return join(dataDir, 'secrets', 'metrics-token');
}

/**
 * PROP-145 (фаза 5c): описание инстансного секрета токена `/metrics` —
 * единая форма для vault-записи и файла-материализации.
 */
export function metricsTokenDescriptor(dataDir: string): InstanceSecretDescriptor {
  return {
    name: 'metrics-token',
    filePath: metricsTokenPath(dataDir),
    // Пользовательская строка: без внутренних номеров решений (ADR-094).
    description: 'Bearer-токен доступа к GET /metrics',
    kind: 'token',
    envKey: 'SYNTH_METRICS_TOKEN',
  };
}

/**
 * Прочитать токен из файла (trim). `undefined` — файла нет/пустой.
 * Ошибки чтения (кроме отсутствия) не пробрасываются: `/metrics` в этом случае
 * работает как без токена (fail-open по доступности, но не раскрывает секрет).
 */
export function readMetricsTokenFile(path: string): string | undefined {
  try {
    const fromFile = readFileSync(path, 'utf-8').trim();
    return fromFile || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Эффективный токен с учётом vault: **env > vault > файл**.
 *
 * Приоритеты — общие для инстансных секретов (`readInstanceSecret`,
 * `security/instance-secrets.ts`): отдельной копии каскада здесь нет.
 * Асинхронная форма — потому что vault это порт хранения: `/metrics` вызывает её
 * на каждый скрейп (`getToken` в роуте понимает промис), поэтому правка из UI
 * применяется без рестарта.
 */
export async function resolveMetricsTokenAsync(
  dataDir: string,
  secrets?: VaultSecretRepository,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const resolved = await readInstanceSecret(secrets, metricsTokenDescriptor(dataDir), {
    env,
    readFile: readMetricsTokenFile,
  });
  return resolved.value;
}

/** Источник и наличие токена (значение не возвращается). */
export async function getMetricsTokenStatusAsync(
  dataDir: string,
  secrets?: VaultSecretRepository,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MetricsTokenStatus> {
  const status = await inspectInstanceSecret(secrets, metricsTokenDescriptor(dataDir), {
    env,
    readFile: readMetricsTokenFile,
  });
  return { configured: status.set, source: status.source };
}

/**
 * Записать токен: **vault** (источник истины, PROP-145 фаза 5c) + материализация
 * файла `{dataDir}/secrets/metrics-token` (атомарно, `0600`; каталог `0700`).
 * Значение не логируется и не возвращается вызывающему.
 */
export async function writeMetricsToken(
  dataDir: string,
  token: string,
  secrets?: VaultSecretRepository,
): Promise<void> {
  const value = token.trim();
  if (value.length < MIN_METRICS_TOKEN_LENGTH) {
    throw new Error(`metrics: токен должен быть не короче ${MIN_METRICS_TOKEN_LENGTH} символов`);
  }
  // Vault — источник истины; файл — материализация для синхронного чтения.
  await writeInstanceSecret(secrets, metricsTokenDescriptor(dataDir), value);
  await materializeMetricsTokenFile(dataDir, value);
}

/** Материализация файла токена (без vault): атомарно, `0600`, каталог `0700`. */
export async function materializeMetricsTokenFile(dataDir: string, token: string): Promise<void> {
  await materializeSecretFile({ filePath: metricsTokenPath(dataDir), value: token });
}

/**
 * Удалить токен: запись vault и файл-материализацию (идемпотентно).
 * Возвращает `true`, если было хоть что-то удалено.
 */
export async function removeMetricsToken(
  dataDir: string,
  secrets?: VaultSecretRepository,
): Promise<boolean> {
  const fromVault = await removeInstanceSecret(secrets, metricsTokenDescriptor(dataDir));
  const fromFile = await removeMetricsTokenFile(dataDir);
  return fromVault || fromFile;
}

/** Удалить файл токена (идемпотентно). Возвращает `true`, если файл был. */
export async function removeMetricsTokenFile(dataDir: string): Promise<boolean> {
  try {
    await rm(metricsTokenPath(dataDir), { force: false });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * PROP-145 (фаза 5c): bootstrap при старте — файл есть, vault-записи нет,
 * значит создаём запись из файла (значение не логируется).
 */
export async function bootstrapMetricsToken(
  dataDir: string,
  secrets?: VaultSecretRepository,
  log?: (message: string) => void,
): Promise<InstanceSecretBootstrapResult> {
  return bootstrapInstanceSecret(secrets, metricsTokenDescriptor(dataDir), {
    readFile: (path) => readMetricsTokenFile(path),
    ...(log !== undefined ? { log } : {}),
  });
}
