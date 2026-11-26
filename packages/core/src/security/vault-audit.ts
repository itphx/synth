/**
 * ADR-151 / PROP-145: журнал безопасности для мутаций vault (`scope:'vault'`).
 *
 * Вынесен из HTTP-фабрики `createSecretsRoutes` по образцу
 * `security/vault-refs-collect.ts`: одна и та же запись нужна и HTTP-границе,
 * и агентским тулам (`synth_secret_create|update|rotate|delete`) — иначе
 * мутация из чата осталась бы без пары в журнале (инвариант 34 «журнал решений
 * полный и атрибутированный» распространяется на все точки записи).
 *
 * Инварианты:
 * - в `before`/`after` **нет значения** секрета и нет материала — только то,
 *   что видно в списке (`vaultAuditSnapshot`);
 * - запись best-effort: ошибка журнала не отменяет уже выполненную мутацию
 *   (как у роута), но и не глотается молча — уходит в `warn`-лог без значений.
 */
import { generateId, nowISO } from '@itphx/synth-shared';
import type { SecurityAuditAction, SecurityAuditEntry, VaultSecretMeta } from '@itphx/synth-shared';
import type { SecurityAuditRepository } from '../storage/ports/security-audit-repository.js';
import { warning } from '../logger.js';

/**
 * Снимок метаданных для журнала (`before`/`after`): **без значения** и без
 * материала — только адрес записи и описательные поля.
 */
export function vaultAuditSnapshot(meta: VaultSecretMeta | null | undefined): unknown {
  if (!meta) return null;
  return {
    id: meta.id,
    name: meta.name,
    scope: meta.scope,
    projectId: meta.projectId,
    kind: meta.kind,
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
  };
}

export interface VaultAuditInput {
  /** Актор операции: id пользователя инстанса либо `local` (standalone). */
  actor: string;
  /** Вид мутации: `create`/`update`/`rotate`/`remove`. */
  action: SecurityAuditAction;
  before: unknown;
  after: unknown;
}

/**
 * Записать мутацию vault в журнал безопасности (`scope:'vault'`).
 *
 * Синк не задан — не журналируется (например, деградированный режим хранения:
 * порт не передаётся, fail-closed). Ошибка записи не ломает операцию.
 */
export async function recordVaultAudit(
  sink: SecurityAuditRepository | undefined,
  input: VaultAuditInput,
): Promise<void> {
  if (!sink) return;
  const entry: SecurityAuditEntry = {
    id: `sa_${generateId()}`,
    ts: nowISO(),
    actor: input.actor,
    scope: 'vault',
    action: input.action,
    source: 'runtime',
    before: input.before,
    after: input.after,
    version: 1,
  };
  try {
    await sink.append(entry);
  } catch (err) {
    // Аудит — best-effort: ошибка журнала не отменяет уже выполненную мутацию.
    // Значений секрета в тексте ошибки нет (контракт порта/слоя хранения).
    warning(
      'SECRETS',
      `аудит не записан: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
