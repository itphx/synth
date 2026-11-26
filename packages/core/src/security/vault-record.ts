/**
 * PROP-145: **общие операции над записями vault по имени** — одна реализация на
 * все фасады слоя секретов (`instance-secrets`, `ssh-key-vault`,
 * `webhook-vault`) и на потребителей (`metrics/token`, токен плагинов).
 *
 * Зачем отдельный модуль: три фасада решали одну и ту же задачу «запись с таким
 * именем уже есть — обнови её, иначе создай» и делали это почти одинаково
 * (своими копиями). Копии расходятся: одна теряет часть патча, другая иначе
 * трактует гонку — и потребители одного слоя начинают видеть разное поведение.
 * Здесь правило одно, отличия вызывающего выражаются **патчем** и **текстами
 * ошибок**, а не ветвлением внутри операции.
 *
 * Инварианты (PROP-145 «Значения не логируются»):
 * - наружу отдаются только метаданные записи (`VaultSecretMeta`);
 * - значения не попадают ни в тексты ошибок, ни в результат;
 * - имя уникально **в скоупе** (`duplicate_name`), поэтому дедуп — по
 *   `(scope, projectId, name)`.
 */
import type { VaultSecretMeta } from '@itphx/synth-shared';

import {
  VaultSecretStoreError,
  type CreateVaultSecretInput,
  type UpdateVaultSecretInput,
  type VaultSecretRepository,
} from '../storage/ports/vault-secret-repository.js';

/**
 * Итог upsert-а: метаданные записи и что именно произошло.
 *
 * `unchanged` — запись существовала и патч не понадобился (например, материал
 * совпал с переданным: лишняя перезапись — лишний `rotatedAt`);
 * `missing` — `create` сообщил `duplicate_name`, но записи по имени уже нет
 * (её удалили между вызовами): вызывающий сам решает, ошибка это или «делать
 * нечего» (`error` — исходная ошибка `duplicate_name`, чтобы он мог отдать её в
 * своей доменной форме).
 */
export type VaultSecretUpsertResult =
  | { action: 'created' | 'updated' | 'unchanged'; meta: VaultSecretMeta }
  | { action: 'missing'; meta: null; error: VaultSecretStoreError };

export interface UpsertVaultSecretOptions {
  /**
   * Патч для существующей записи (имя уже занято в скоупе). `undefined` —
   * запись остаётся как есть (`unchanged`). Патч собирает вызывающий: только он
   * знает, какие поля его домена надо выровнять (значение, refresh-секрет,
   * `kindSpec`).
   */
  patch?: (
    existing: VaultSecretMeta,
  ) => UpdateVaultSecretInput | undefined | Promise<UpdateVaultSecretInput | undefined>;
}

/**
 * Создаёт запись vault либо обновляет существующую с тем же именем в скоупе.
 *
 * Идемпотентно по имени: повторный вызов (частичный сбой миграции, две
 * реплики, повторное сохранение формы) не падает `duplicate_name`, а сходится
 * к одному состоянию. Ошибки порта не глотаются — вызывающий маппит их в свою
 * доменную ошибку.
 */
export async function upsertVaultSecretByName(
  secrets: VaultSecretRepository,
  input: CreateVaultSecretInput,
  options: UpsertVaultSecretOptions = {},
): Promise<VaultSecretUpsertResult> {
  const scopeRef = { scope: input.scope, projectId: input.projectId ?? null };
  let duplicate: VaultSecretStoreError;
  try {
    return { action: 'created', meta: await secrets.create(input) };
  } catch (err) {
    // Дубль имени — единственная ожидаемая ошибка: остальные пробрасываем.
    if (!(err instanceof VaultSecretStoreError) || err.code !== 'duplicate_name') throw err;
    duplicate = err;
  }

  const existing = await secrets.findByName(scopeRef, input.name);
  if (!existing) return { action: 'missing', meta: null, error: duplicate };

  const patch = options.patch ? await options.patch(existing) : undefined;
  if (!patch) return { action: 'unchanged', meta: existing };

  const updated = await secrets.update(scopeRef, existing.id, patch);
  // Запись исчезла между `findByName` и `update` — гонимся с удалением:
  // `missing`, как и в первом случае (состояние «записи нет» одно и то же).
  if (!updated) return { action: 'missing', meta: null, error: duplicate };
  return { action: 'updated', meta: updated };
}

/**
 * Описание маппинга ошибки порта в доменную ошибку хранилища-потребителя.
 *
 * Фасады vault (`ssh-key-vault`, `webhook-vault`) отличаются только классом
 * ошибки и текстами — лестница проверок у них одна и живёт здесь.
 */
export interface VaultMaterialErrorMapper<E extends Error> {
  /** Ошибка уже доменная (её вернул сам фасад) — отдать как есть. */
  isOwn: (err: unknown) => err is E;
  /** Собрать доменную ошибку по машинному коду и тексту. */
  create: (code: 'decrypt_failed' | 'encryption_unavailable', message: string) => E;
  /** Текст «материал недоступен в vault» для прочих кодов порта (без значения). */
  unavailable: (code: string) => string;
  /** Текст «материал не прочитался» для неожиданной ошибки (без значения). */
  failed: string;
}

/**
 * Ошибка порта секретов → доменная ошибка потребителя.
 *
 * `decrypt_failed`/`encryption_unavailable` сохраняют код и текст порта (они уже
 * без значения); остальные коды порта (`not_found`/`invalid`/…) означают для
 * потребителя одно — материал недоступен (`decrypt_failed`), иначе git/доставка
 * молча пошли бы без ключа/подписи.
 */
export function mapVaultMaterialError<E extends Error>(
  err: unknown,
  mapper: VaultMaterialErrorMapper<E>,
): E {
  if (mapper.isOwn(err)) return err;
  if (err instanceof VaultSecretStoreError) {
    if (err.code === 'decrypt_failed' || err.code === 'encryption_unavailable') {
      return mapper.create(err.code, err.message);
    }
    return mapper.create('decrypt_failed', mapper.unavailable(err.code));
  }
  return mapper.create('decrypt_failed', mapper.failed);
}
