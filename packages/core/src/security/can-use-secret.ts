/**
 * PROP-145: шов **«вправе ли этот потребитель использовать этот секрет»**.
 *
 * Единая точка правила: рассуждение идёт по **метаданным** секрета
 * (`VaultSecretMeta`, значения в решении не участвуют) и по скоупу:
 *
 * - `instance`-секрет — `ADMIN`/`LEAD` (standalone — владелец инстанса,
 *   инвариант 19); прочим — `no_grant`;
 * - `project`-секрет — `ADMIN`/`LEAD` либо участник проекта с правом
 *   **изменения** содержимого (`canEditProject`, инвариант 21); прочим —
 *   `no_grant`;
 * - **fail-closed по скоупу**: инстансный потребитель проектный секрет не
 *   получает (`scope_mismatch`, PROP-145 решение 3), проектный потребитель —
 *   не получает секрет чужого проекта;
 * - `kind: 'hash'` необратим: подстановка значения невозможна
 *   (`hash_not_usable`) — такой материал проверяется только `verify()`;
 * - `expiresAt` в прошлом — `expired`.
 *
 * Порядок проверок: сначала «секрет вообще пригоден к использованию» (вид,
 * срок, скоуп), затем права. Иначе `ADMIN` «прошёл бы» по гранту и получил
 * deny-случай как allow (истёкший токен не становится валидным от роли).
 *
 * Шов сознательно **чистый** (никаких портов хранения, кроме резолверов права):
 * вызывающая граница сама читает метаданные из порта секретов
 * (`VaultSecretRepository.get`) — так правило остаётся одним, а чтение
 * остаётся за слоем хранения (ADR-096).
 *
 * Статуса «отзыв» в модели vault пока нет (PROP-145 шаг 1a): код `revoked`
 * зарезервирован и сейчас не возвращается — добавление статуса не должно
 * менять контракт решения.
 */
import type { VaultSecretMeta } from '@itphx/synth-shared';

/**
 * Принципал запроса: идентичность + роли (те же, что у `requireAuth`/
 * `ToolPrincipal`; standalone — локальный владелец с ролью `ADMIN`).
 */
export interface SecretPrincipal {
  userId: string;
  roles: string[];
}

/** Внешние резолверы права. Проектный резолвер обязателен (fail-closed). */
export interface SecretAccessDeps {
  /** Право **изменять** содержимое проекта (`OWNER`/`EDITOR`/`LEAD`/`ADMIN`). */
  canEditProject(projectId: string, userId: string): Promise<boolean>;
  /** Опционально: право чтения проекта (для будущих режимов использования). */
  canReadProject?(projectId: string, userId: string): Promise<boolean>;
}

/**
 * Скоуп **потребителя** (кто просит значение), а не секрета:
 * `instance` — общий коннектор/провайдер инстанса (`projectId: null`),
 * `project` — коннектор проекта (`projectId` обязателен по смыслу).
 */
export interface SecretConsumer {
  scope: 'instance' | 'project';
  projectId: string | null;
}

/** Машинные коды отказа (`canUseSecret`). */
export type SecretUseDenyCode =
  /** Нет права: роль/участие в проекте не даёт использования секрета. */
  | 'no_grant'
  /** Секрет отозван (резерв модели: статус появится позже). */
  | 'revoked'
  /** Срок действия материала истёк (`expiresAt` в прошлом). */
  | 'expired'
  /** Материал `kind: 'hash'` необратим — подставить его нельзя. */
  | 'hash_not_usable'
  /** Скоуп секрета не совпадает со скоупом потребителя (fail-closed). */
  | 'scope_mismatch';

/** Решение шва: `allowed` либо отказ с машинным кодом. */
export interface SecretUseDecision {
  allowed: boolean;
  code?: SecretUseDenyCode;
}

/**
 * Назначение использования (PROP-145). Сейчас реализуется `mcp`; остальные —
 * заявка на будущие фазы (провайдеры, вебхуки, прокси, TLS, обфускация).
 */
export type SecretPurpose = 'mcp' | 'provider' | 'webhook' | 'proxy' | 'tls' | 'obfuscation';

/** Вход решения: принципал, скоуп потребителя, метаданные секрета, назначение. */
export interface CanUseSecretInput {
  principal: SecretPrincipal;
  /** Скоуп потребителя (например, запись реестра MCP без проекта — `instance`). */
  consumer: SecretConsumer;
  /** Метаданные секрета — решитель не читает значение. */
  secret: VaultSecretMeta;
  purpose: SecretPurpose;
}

/** Роли сквозного доступа инстанса (ADR-089: `ADMIN`/`LEAD`). */
const INSTANCE_WIDE_ROLES = ['ADMIN', 'LEAD'] as const;

/** Роль есть у принципала (регистр не важен — роли приходят из IdP/конфига). */
function hasRole(principal: SecretPrincipal, role: string): boolean {
  const expected = role.toUpperCase();
  return (principal.roles ?? []).some((value) => value.toUpperCase() === expected);
}

/** Срок действия материала истёк (`expiresAt` в прошлом; битая дата — истёк). */
function isExpired(secret: VaultSecretMeta, now: number = Date.now()): boolean {
  if (!secret.expiresAt) return false;
  const ts = Date.parse(secret.expiresAt);
  if (Number.isNaN(ts)) return true;
  return ts <= now;
}

const deny = (code: SecretUseDenyCode): SecretUseDecision => ({ allowed: false, code });
const allow = (): SecretUseDecision => ({ allowed: true });

/**
 * Решение «можно ли использовать секрет» (PROP-145 §canUseSecret).
 *
 * Побочных эффектов нет — только чтение права через `deps`.
 */
export async function canUseSecret(
  input: CanUseSecretInput,
  deps: SecretAccessDeps,
): Promise<SecretUseDecision> {
  const { principal, consumer, secret } = input;

  // 1. Материал непригоден к подстановке: `hash` необратим (PROP-145).
  //    Назначения шва (`mcp`/`provider`/…) — все про **использование значения**,
  //    поэтому hash-запись отклоняется всегда.
  if (secret.kind === 'hash') return deny('hash_not_usable');

  // 2. Срок действия материала.
  if (isExpired(secret)) return deny('expired');

  // 3. Скоуп: инстансный потребитель не видит проектные секреты, проектный —
  //    секреты чужих проектов (fail-closed, PROP-145 решение 3).
  if (secret.scope === 'project') {
    if (consumer.scope !== 'project') return deny('scope_mismatch');
    const consumerProjectId = (consumer.projectId ?? '').trim();
    if (consumerProjectId === '' || consumerProjectId !== (secret.projectId ?? '')) {
      return deny('scope_mismatch');
    }
  }

  // 4. Права: сквозной доступ инстанса — сразу allow.
  if (INSTANCE_WIDE_ROLES.some((role) => hasRole(principal, role))) return allow();

  // 5. Instance-секрет: только сквозной доступ (проверен выше) — иначе no_grant.
  if (secret.scope === 'instance') return deny('no_grant');

  // 6. Проектный секрет: право **изменения** содержимого своего проекта.
  const projectId = (secret.projectId ?? '').trim();
  if (projectId === '') return deny('no_grant');
  const userId = (principal.userId ?? '').trim();
  if (userId === '') return deny('no_grant');
  const allowed = await deps.canEditProject(projectId, userId);
  return allowed ? allow() : deny('no_grant');
}
