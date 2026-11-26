/**
 * PROP-145 (фаза 5c): **инстансные секреты, живущие в файлах, — через vault**.
 *
 * Историческая раскладка инстанса: секрет лежит файлом в `{dataDir}/secrets/*`
 * (ADR-094 — токен `/metrics`, ADR-099 — пароль прокси, ADR-090 — токен
 * плагинов). Причины были простые: значение нужно **синхронно** (резолвинг
 * конфига), а иногда — **до старта vault** (доверие TLS, пароль БД) или
 * **внешнему процессу** (дочерний процесс плагина читает файл).
 *
 * Фаза переводит те из них, у которых таких ограничений нет, на единый слой
 * секретов (vault, `VaultSecretRepository`):
 *
 * - **источник истины — vault**, файл остаётся **материализацией** (совместимость:
 *   синхронный резолвер, дочерние процессы, «прочитать глазами» оператором);
 * - **приоритет чтения: env > vault > файл** (`env` остаётся locked: он
 *   приоритетнее и не перезаписывается из UI — 409 `CONFLICT`);
 * - **запись**: API/CLI пишет в vault **и** материализует файл `0600`
 *   (write-only — значение наружу не отдаётся ни одним ответом);
 * - **bootstrap при старте**: файл есть, vault-записи нет — создаём запись из
 *   файла (значение не логируется); так существующие инсталляции переезжают без
 *   ручных действий, а `synth doctor` показывает раскладку (`secrets-inventory`).
 *
 * Осознанные **исключения** (остаются только файлами, PROP-145 фаза 5c):
 * TLS-материалы (`secrets/tls/*`), пароль PostgreSQL, `api-key`, `master.key`,
 * executor-токен — они нужны до старта vault (корень доверия/подключение к БД)
 * либо внешним процессам; инвентарь и причины — `synth doctor` (`secrets-inventory`).
 *
 * Общие кирпичи (ими пользуются все потребители фазы 5c и фасады
 * `ssh-key-vault`/`webhook-vault`): `upsertVaultSecretByName` — «создать запись
 * по имени либо обновить существующую» (`vault-record.ts`), и
 * `materializeSecretFile` — файл-материализация (`0600`, атомарно). Своих копий
 * этих правил у потребителей нет: иначе права/порядок записи расходятся.
 */
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { VaultSecretKind, VaultSecretMeta } from '@itphx/synth-shared';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import { upsertVaultSecretByName } from './vault-record.js';

/** Скоуп инстансных секретов (все потребители фазы 5c — инстансные). */
export const INSTANCE_SECRET_SCOPE = 'instance' as const;

/** Скоуп-ссылка порта секретов для инстансных записей. */
export const INSTANCE_SECRET_SCOPE_REF = { scope: INSTANCE_SECRET_SCOPE, projectId: null } as const;

/**
 * Автор записей, созданных фасадом `StorageContext` (не человек).
 * `system:<подсистема>` — та же форма, что у авто-секретов обфускации.
 */
export const INSTANCE_SECRET_CREATED_BY = 'system:instance';

/** Вид секрета по умолчанию для инстансных токенов/паролей. */
export const INSTANCE_SECRET_KIND: VaultSecretKind = 'token';

/** Описание инстансного секрета для раздела «Секреты» (без значения). */
export interface InstanceSecretDescriptor {
  /** Имя записи в vault (уникально в скоупе): `metrics-token`, `proxy-password`. */
  name: string;
  /** Путь файла-материализации (`{dataDir}/secrets/...`). */
  filePath: string;
  /** Подсказка человеку: что за секрет и кто им пользуется. */
  description: string;
  /** Вид секрета (по умолчанию `token`; пароли тоже `token`). */
  kind?: VaultSecretKind;
  /**
   * Env-переменная, которая приоритетнее vault и делает значение locked
   * (`SYNTH_METRICS_TOKEN`, `SYNTH_PROXY_PASSWORD`). Не задана — env не
   * участвует (у `plugin-token` её нет).
   */
  envKey?: string;
}

/** Итог чтения секрета: значение (только потребителю) и его источник. */
export interface InstanceSecretValue {
  value?: string;
  source: 'env' | 'vault' | 'file' | 'none';
}

/**
 * Прочитать секрет: **env > vault > файл**.
 *
 * Ошибки порта не пробрасываются наверх как фатальные: секрет мог быть удалён
 * вручную, а материализация — остаться рабочей. Но и «тихо пусто» не
 * возвращается: вызывающий видит `source: 'file'` (или `none`), а не «секрета
 * нет вовсе».
 */
export async function readInstanceSecret(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
  opts: { env?: NodeJS.ProcessEnv; readFile?: (path: string) => string | undefined } = {},
): Promise<InstanceSecretValue> {
  const env = opts.env ?? process.env;
  const fromEnv = descriptor.envKey ? env[descriptor.envKey]?.trim() : undefined;
  if (fromEnv) return { value: fromEnv, source: 'env' };

  if (secrets) {
    try {
      const meta = await secrets.findByName(INSTANCE_SECRET_SCOPE_REF, descriptor.name);
      if (meta) {
        const value = (await secrets.reveal(INSTANCE_SECRET_SCOPE_REF, meta.id)).trim();
        if (value !== '') return { value, source: 'vault' };
      }
    } catch {
      // Материал не читается (чужой мастер-ключ/повреждение) — падать нельзя:
      // материализация в файле остаётся рабочим путём до `synth secrets rotate`.
    }
  }

  const fromFile = opts.readFile?.(descriptor.filePath)?.trim();
  if (fromFile) return { value: fromFile, source: 'file' };
  return { source: 'none' };
}

/** Статус секрета без значения (для API/UI: только наличие и источник). */
export interface InstanceSecretStatus {
  set: boolean;
  source: InstanceSecretValue['source'];
}

/** Статус секрета (значение не возвращается). */
export async function inspectInstanceSecret(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
  opts: { env?: NodeJS.ProcessEnv; readFile?: (path: string) => string | undefined } = {},
): Promise<InstanceSecretStatus> {
  const resolved = await readInstanceSecret(secrets, descriptor, opts);
  return { set: resolved.value !== undefined, source: resolved.source };
}

/**
 * Записать секрет: **vault** (источник истины) + **материализация файла**
 * (делает вызывающий — у каждого потребителя свой формат/права записи).
 *
 * Идемпотентно: запись по имени переиспользуется и обновляется
 * (`duplicate_name` не всплывает — гонка двух записей даёт одно состояние) —
 * дедуп имени общий для всех фасадов vault (`upsertVaultSecretByName`).
 * Значение не логируется и наружу не возвращается.
 */
export async function writeInstanceSecret(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
  value: string,
  createdBy = INSTANCE_SECRET_CREATED_BY,
): Promise<void> {
  if (!secrets) return;
  // `missing` (запись исчезла между `create` и `findByName` — гонка с удалением)
  // для потребителя то же, что успешная запись: писать некуда, ошибки нет.
  await upsertVaultSecretByName(secrets, {
    name: descriptor.name,
    description: descriptor.description,
    scope: INSTANCE_SECRET_SCOPE,
    kind: descriptor.kind ?? INSTANCE_SECRET_KIND,
    value,
    createdBy,
  }, {
    // Существующая запись: выравниваем только значение — описание/вид остаются
    // те, что уже видны оператору в разделе «Секреты».
    patch: () => ({ value }),
  });
}

/** Удалить запись vault (идемпотентно; файл-материализацию удаляет вызывающий). */
export async function removeInstanceSecret(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
): Promise<boolean> {
  if (!secrets) return false;
  try {
    const meta = await secrets.findByName(INSTANCE_SECRET_SCOPE_REF, descriptor.name);
    if (!meta) return false;
    return await secrets.remove(INSTANCE_SECRET_SCOPE_REF, meta.id);
  } catch {
    return false;
  }
}

/** Метаданные записи по имени (диагностика: есть ли запись, без значения). */
export async function findInstanceSecretMeta(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
): Promise<VaultSecretMeta | null> {
  if (!secrets) return null;
  try {
    return await secrets.findByName(INSTANCE_SECRET_SCOPE_REF, descriptor.name);
  } catch {
    return null;
  }
}

/** Параметры материализации файла-секрета (`{dataDir}/secrets/...`). */
export interface MaterializeSecretFileOptions {
  /** Путь файла-материализации. */
  filePath: string;
  /** Значение (обязательно непустое после trim; ведущие/хвостовые пробелы срезаются). */
  value: string;
  /**
   * Обёртка ошибки записи в доменную ошибку вызывающего
   * (`ProxyPasswordFileError`, `PluginLoadError`): у каждого потребителя свой
   * машинный код и текст. Не задана — ошибка уходит как есть.
   */
  wrapError?: (err: unknown) => Error;
}

/**
 * Материализует файл-секрет: каталог `0700`, файл `0600`, атомарная запись
 * tmp→rename (ADR-005). Одна реализация на все файловые материализации
 * PROP-145 (токен `/metrics`, пароль прокси, токен плагинов): права и порядок
 * записи не должны расходиться между подсистемами.
 *
 * Значение не логируется; текст ошибки значения не содержит.
 */
export async function materializeSecretFile(options: MaterializeSecretFileOptions): Promise<void> {
  const value = options.value.trim();
  const path = options.filePath;
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Каталог мог существовать с более широкими правами — сужаем (best-effort).
  await chmod(dir, 0o700).catch(() => {});
  const tmp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${value}\n`, { encoding: 'utf-8', mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, path);
    await chmod(path, 0o600).catch(() => {});
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw options.wrapError ? options.wrapError(err) : err;
  }
}

/**
 * Признак внутренней разметки в описании: ссылка на номер решения (`ADR-123`).
 *
 * Такая разметка уместна в комментариях кода, а `description` записи vault —
 * **пользовательская строка** (раздел «Секреты»), поэтому её убираем.
 */
const DECISION_REF_PATTERN = /ADR-\d+/i;

/** Запись создана кодом инстанса (`system:instance`, `system:migration`, …). */
export function isSystemCreatedSecret(meta: Pick<VaultSecretMeta, 'createdBy'>): boolean {
  return (meta.createdBy ?? '').trim().startsWith('system:');
}

/**
 * Нормализация описания **системной** записи: убрать из него номер решения.
 *
 * Зачем: до этого изменения описания инстансных секретов содержали ссылки на
 * решения («Bearer-токен GET /metrics (ADR-094)») и попадали в UI. Менять файл
 * хранилища вручную нельзя, а перезаписывать пользовательские описания нельзя
 * тем более — поэтому правится только то, что создала **сама система**
 * (`createdBy: 'system:*'`) и только если в описании есть `ADR-…`.
 *
 * Идемпотентно: после первого прохода `ADR-…` в описании нет — `update` больше
 * не вызывается (в т.ч. когда оператор потом правит описание руками).
 * Значение секрета не читается и не перезаписывается.
 */
export async function normalizeInstanceSecretDescription(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
  meta: VaultSecretMeta,
): Promise<boolean> {
  if (!secrets) return false;
  if (!isSystemCreatedSecret(meta)) return false;
  const current = (meta.description ?? '').trim();
  if (current === '' || !DECISION_REF_PATTERN.test(current)) return false;
  const next = descriptor.description.trim();
  if (next === '' || next === current) return false;
  const updated = await secrets.update(INSTANCE_SECRET_SCOPE_REF, meta.id, { description: next });
  return updated !== null;
}

/** Итог bootstrap-переноса файла в vault. */
export type InstanceSecretBootstrapResult =
  /** Запись создана из файла. */
  | 'created'
  /** Запись уже была (vault — источник истины, файл не тронут). */
  | 'exists'
  /** Файла нет — переносить нечего. */
  | 'absent'
  /** Значение не прочиталось (нет порта/ошибка порта); файл остаётся рабочим. */
  | 'skipped';

/**
 * Bootstrap: файл есть, а vault-записи нет — создать запись из файла.
 *
 * Зачем при старте: до фазы 5c единственным носителем значения был файл. Без
 * bootstrap «источник истины — vault» был бы ложью для существующих инсталляций
 * (значение живёт в файле, vault пуст, а `rotate`/UI работают с vault).
 * Идемпотентно: наличие записи в vault `created` не повторяет, значение в файле
 * не перезаписывается (файл — материализация, а не наоборот).
 *
 * Тот же вызов — точка **нормализации описания** существующей записи
 * ({@link normalizeInstanceSecretDescription}): описание созданных системой
 * записей выравнивается на актуальную пользовательскую формулировку (без
 * «ADR-…»); значения это не касается.
 */
export async function bootstrapInstanceSecret(
  secrets: VaultSecretRepository | undefined,
  descriptor: InstanceSecretDescriptor,
  opts: { readFile?: (path: string) => string | undefined; log?: (message: string) => void } = {},
): Promise<InstanceSecretBootstrapResult> {
  if (!secrets) return 'skipped';
  const existing = await findInstanceSecretMeta(secrets, descriptor);
  if (existing) {
    // Запись уже есть: значение не трогаем, но описание системной записи
    // приводим к актуальной формулировке (без номеров решений) — идемпотентно.
    try {
      await normalizeInstanceSecretDescription(secrets, descriptor, existing);
    } catch {
      // Best-effort, как и сам bootstrap: описание — подсказка человеку.
    }
    return 'exists';
  }
  const fromFile = opts.readFile?.(descriptor.filePath)?.trim();
  if (!fromFile) return 'absent';
  try {
    await writeInstanceSecret(secrets, descriptor, fromFile);
    // Лог без значения: только имя записи (значений в логах быть не должно).
    opts.log?.(`секрет «${descriptor.name}»: файл перенесён в vault (bootstrap)`);
    return 'created';
  } catch {
    return 'skipped';
  }
}
