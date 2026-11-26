/**
 * PROP-145 (фаза 4b): обслуживание **авто-секретов** обфускации — TTL-чистка.
 *
 * Авто-захват (`engine/gateway/secret-auto-capture.ts`) создаёт записи vault без
 * действия человека, поэтому у них есть срок жизни: значение, которое больше не
 * встречается в запросах, не должно оставаться в хранилище навсегда.
 *
 * Правила удаления (все три одновременно):
 * 1. запись создана слоем обфускации (`createdBy === 'system:obfuscation'`) —
 *    человеческие секреты TTL не касается никогда;
 * 2. возраст (`lastUsedAt ?? createdAt`) больше `ttlDays` суток; `ttlDays <= 0`
 *    — чистка выключена (`expired: 0`), запись владельца «не чистить»;
 * 3. на запись **никто не ссылается**: реестр MCP (`auth.kind: 'secret'`,
 *    `config.envSecrets`) и сессии (`Session.obfuscationRefs`, обратный индекс —
 *    `security/vault-refs.ts`).
 *
 * Ссылки из сессий учитываются с PROP-145 (закрытие долга фазы 4b): индекс
 * «secretId → ссылки» собирается из метаданных сессий (`collectSessionSecretRefs`)
 * и передаётся готовым `Set`-ом в `sessionRefs` — функция не тянет зависимости
 * слоя сессий. Если индекс не передан (вызывающий не дал источник), ссылки
 * сессий не проверяются — это видно вызывающему по отсутствию параметра.
 *
 * Значения секретов не читаются и не логируются: работаем только с
 * метаданными (`listRawAll` — единственный порт-путь «все шарды»; материал не
 * используется).
 */

import { generateId, nowISO, resolveMcpVaultSecretRef, type SecurityAuditEntry, type VaultSecret } from '@itphx/synth-shared';

import { warning } from '../logger.js';
import { isAutoCapturedSecret, resolveAutoCaptureScopeRef } from '../engine/gateway/secret-auto-capture.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';
import type { SecurityAuditRepository } from '../storage/ports/security-audit-repository.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';

/** Автор записей журнала, созданных сборщиком мусора (`scope: 'vault'`). */
export const VAULT_GC_ACTOR = 'system:gc';

/** Сколько суток живёт авто-секрет по умолчанию (совпадает с дефолтом конфига). */
export const DEFAULT_VAULT_AUTO_CAPTURE_TTL_DAYS = 30;

/** Итог чистки авто-секретов (счётчики для doctor/CLI; значений нет). */
export interface PruneAutoCapturedSecretsResult {
  /** Всего авто-записей в хранилище (все скоупы). */
  total: number;
  /** Подлежат удалению: просрочены и на них нет ссылок. */
  expired: number;
  /** Реально удалено (`0` при `dryRun`). */
  removed: number;
  /** Отчёт без удаления (`synth doctor --dry-run`). */
  dryRun: boolean;
}

export interface PruneAutoCapturedSecretsOptions {
  /** Порт секретов vault (PROP-145 шаг 1a). */
  secrets: VaultSecretRepository;
  /**
   * Реестр MCP — источник ссылок на секреты (`auth.kind: 'secret'` и
   * `config.envSecrets`). Обязателен: без него нельзя доказать, что запись не
   * используется, а удалять «на всякий случай» нельзя.
   */
  mcpRegistry: McpRegistryRepository;
  /** Журнал `scope: 'vault'` (`action: 'remove'`). Не задан — без записи. */
  audit?: SecurityAuditRepository | null;
  /** TTL авто-секрета, суток; `0` — не чистить. */
  ttlDays: number;
  /**
   * PROP-145 (закрытие долга фазы 4b): ссылки из сессий (`obfuscationRefs`) —
   * `secretId`, на которые ссылается хотя бы одна сессия. Собирается
   * вызывающим через `collectSessionSecretRefs` (источник — метаданные сессий),
   * поэтому сюда приходит готовый `Set` и функция не зависит от слоя сессий.
   * Не задан — ссылки сессий не проверяются (вызывающий не дал источник).
   */
  sessionRefs?: ReadonlySet<string>;
  /** Только отчёт: ничего не удалять. */
  dryRun?: boolean;
  /** Канал предупреждений (тесты). По умолчанию — логгер `VAULT`. */
  onWarn?: (message: string) => void;
}

/** Момент, от которого считается возраст записи (использование важнее создания). */
function _ageAnchor(secret: VaultSecret): string {
  const lastUsed = (secret.lastUsedAt ?? '').trim();
  return lastUsed !== '' ? lastUsed : secret.createdAt;
}

/** Возраст записи в сутках; невалидная/отсутствующая дата — `Infinity` (считать старой). */
function _ageDays(secret: VaultSecret, now: number): number {
  const ts = Date.parse(_ageAnchor(secret));
  if (!Number.isFinite(ts)) return Number.POSITIVE_INFINITY;
  return (now - ts) / 86_400_000;
}

/**
 * Идентификаторы записей, на которые ссылается реестр MCP.
 *
 * Ссылки — в двух местах коннектора (`auth.kind: 'secret'` и `config.envSecrets`),
 * форма одна (`resolveMcpVaultSecretRef`). Ключ — `secretId`: он генерируется
 * уникальным, а скоуп ссылки нужен лишь для адресации чтения, не для матчинга.
 */
function _referencedSecretIds(entries: readonly { config?: unknown }[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    const config = entry.config as
      | {
          auth?: { kind?: unknown; secretId?: unknown; scope?: unknown; projectId?: unknown };
          envSecrets?: Record<string, { secretId?: unknown; scope?: unknown; projectId?: unknown }>;
        }
      | null
      | undefined;
    if (!config) continue;

    const authRef = config.auth?.kind === 'secret' ? resolveMcpVaultSecretRef(config.auth) : null;
    if (authRef) ids.add(authRef.secretId);

    const envSecrets = config.envSecrets;
    if (envSecrets && typeof envSecrets === 'object') {
      for (const ref of Object.values(envSecrets)) {
        const resolved = resolveMcpVaultSecretRef(ref);
        if (resolved) ids.add(resolved.secretId);
      }
    }
  }
  return ids;
}

/**
 * Удалить просроченные авто-секреты, на которые не ссылаются ни реестр MCP, ни
 * сессии (PROP-145 фаза 4b; вызывается `synth doctor`, `dryRun` — только отчёт).
 *
 * Ошибки портов не пробрасываются как отказ операции: чтение хранилища/реестра
 * — исключение (возвращать «0 просроченных» при недоступном хранилище нельзя,
 * это ложный `ok`), удаление одной записи — `warn` и продолжение (остальные
 * записи чистятся, счётчик `removed` честный). Значения не читаются.
 */
export async function pruneAutoCapturedSecrets(
  options: PruneAutoCapturedSecretsOptions,
): Promise<PruneAutoCapturedSecretsResult> {
  const dryRun = options.dryRun === true;
  const warn = options.onWarn ?? ((message: string) => warning('VAULT', message));
  const ttlDays = Number.isFinite(options.ttlDays) && options.ttlDays > 0 ? options.ttlDays : 0;

  const records = await options.secrets.listRawAll();
  const autoRecords = records.filter((secret) => isAutoCapturedSecret(secret));
  const result: PruneAutoCapturedSecretsResult = {
    total: autoRecords.length,
    expired: 0,
    removed: 0,
    dryRun,
  };
  // `ttlDays <= 0` — чистка выключена владельцем («не чистить»).
  if (ttlDays === 0 || autoRecords.length === 0) return result;

  const referenced = _referencedSecretIds(await options.mcpRegistry.list());
  // PROP-145 (закрытие долга фазы 4b): сессия ссылается на запись — запись живая.
  const sessionRefs = options.sessionRefs;
  const now = Date.now();
  const expired = autoRecords.filter(
    (secret) =>
      !referenced.has(secret.id)
      && !(sessionRefs?.has(secret.id) ?? false)
      && _ageDays(secret, now) > ttlDays,
  );
  result.expired = expired.length;
  if (dryRun || expired.length === 0) return result;

  for (const secret of expired) {
    const scopeRef = resolveAutoCaptureScopeRef(secret);
    if (!scopeRef) continue;
    try {
      const removed = await options.secrets.remove(scopeRef, secret.id);
      if (!removed) continue;
      result.removed += 1;
      await _recordRemoval(options.audit ?? null, secret, ttlDays, warn);
    } catch (err) {
      // Текст ошибки порта может нести имя/id записи, но не значение.
      warn(
        `Чистка авто-секретов: не удалось удалить запись ${secret.name} `
          + `(${err instanceof Error ? err.name : 'unknown'})`,
      );
    }
  }

  return result;
}

/**
 * Запись журнала `scope: 'vault'` об удалении (`action: 'remove'`,
 * `actor: 'system:gc'`): атрибуция автоматического удаления обязательна
 * (инвариант 34 по духу — мутация security-настроек без пары в журнале дефект).
 * Ошибка журнала не отменяет уже выполненное удаление.
 */
async function _recordRemoval(
  audit: SecurityAuditRepository | null,
  secret: VaultSecret,
  ttlDays: number,
  warn: (message: string) => void,
): Promise<void> {
  if (!audit) return;
  const entry: SecurityAuditEntry = {
    id: `sa_${generateId()}`,
    ts: nowISO(),
    actor: VAULT_GC_ACTOR,
    scope: 'vault',
    action: 'remove',
    source: 'runtime',
    before: {
      id: secret.id,
      name: secret.name,
      scope: secret.scope,
      projectId: secret.projectId,
      createdBy: secret.createdBy,
      lastUsedAt: secret.lastUsedAt ?? null,
      createdAt: secret.createdAt,
    },
    after: { reason: 'auto_capture_ttl', ttlDays },
    version: 1,
  };
  try {
    await audit.append(entry);
  } catch (err) {
    warn(`Чистка авто-секретов: запись в журнал не добавлена (${err instanceof Error ? err.name : 'unknown'})`);
  }
}
