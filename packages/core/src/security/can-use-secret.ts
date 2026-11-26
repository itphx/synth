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
 *
 * ## Сужающий слой Authority (PROP-145 фаза 5d, ADR-106)
 *
 * Право использования секрета можно подкрепить Authority-слоем: после
 * **базового** решения спрашивается гейт `deps.authority` (если он задан и слой
 * включён). Authority **только сужает**: `deny` → `authority_denied`, `ask` →
 * `authority_approval_required` (маркер `requiresApproval`; фактический UI-ask
 * — отдельный шаг), `allow` ничего не добавляет. База-запрет Authority вообще не
 * спрашивает — иначе слой мог бы выглядеть «разрешающим» отказ, который база
 * уже наложила (тест: `allow` в Authority при базовом запрете — всё равно
 * запрет).
 *
 * В режиме наблюдения (`authority.shadow`) гейт пишет решение в журнал и
 * возвращает `enforced: false` — базовое решение не меняется (ADR-106
 * §«Совместимость и миграция»).
 */
import {
  AUTHORITY_SECRET_PURPOSES,
  type AuthoritySecretPurpose,
  type VaultSecretMeta,
} from '@itphx/synth-shared';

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
  /**
   * Сужающий слой Authority-слоя (ADR-106, PROP-145 фаза 5d).
   *
   * Задан — после **базового** решения шва спрашивается решение Authority:
   * он может только запретить (`deny`) или потребовать подтверждения (`ask`),
   * но **не расширить** (`allow` ничего не добавляет к базовому решению, а база
   * без права остаётся отказом — слой даже не спрашивается).
   *
   * Гейт сам знает про `authority.enabled`/`authority.shadow` и возвращает
   * `enforced: false` в режиме наблюдения: тогда решение пишется в журнал, но
   * базовое решение не меняется (см. `security/secret-authority.ts`).
   */
  authority?: SecretUseAuthorityGate;
}

/** Запрос к Authority-слою по цели `secret` (метаданные, без значения). */
export interface SecretAuthorityRequest {
  principal: SecretPrincipal;
  consumer: SecretConsumer;
  /** Метаданные записи vault: имя, скоуп, проект (`kind`/срок уже проверены базой). */
  secret: VaultSecretMeta;
  purpose: SecretPurpose;
}

/** Итог Authority-слоя для использования секрета. */
export interface SecretAuthorityOutcome {
  /** Решение слоя (`allow`/`ask`/`deny`). */
  effect: 'allow' | 'ask' | 'deny';
  /** `false` — режим наблюдения: решение посчитано/записано, но не применяется. */
  enforced: boolean;
}

/**
 * Гейт Authority-слоя для `canUseSecret`. `undefined` — слой выключен/ошибка:
 * решение базового правила остаётся в силе (тот же контракт, что у
 * `AuthorityGateHook`).
 */
export type SecretUseAuthorityGate = (
  request: SecretAuthorityRequest,
) => SecretAuthorityOutcome | undefined | Promise<SecretAuthorityOutcome | undefined>;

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
  | 'scope_mismatch'
  /** Authority-слой запретил использование секрета (ADR-106, PROP-145 5d). */
  | 'authority_denied'
  /** Authority-слой требует подтверждения (маркер `requires_approval`). */
  | 'authority_approval_required';

/** Решение шва: `allowed` либо отказ с машинным кодом. */
export interface SecretUseDecision {
  allowed: boolean;
  code?: SecretUseDenyCode;
  /**
   * Маркер `requires_approval` (PROP-145 фаза 5d): базовые правила разрешили,
   * но Authority-слой требует подтверждения. Фактический UI-ask вне объёма
   * шага — вызывающий обязан трактовать это как **отказ сейчас** с кодом
   * `authority_approval_required` (машинный код и текст — в `code`).
   */
  requiresApproval?: boolean;
}

/**
 * Назначение использования (PROP-145). Сейчас реализуется `mcp` и
 * `obfuscation`; остальные — заявка на будущие фазы (провайдеры, вебхуки,
 * прокси, TLS).
 *
 * Тип берётся из shared (`AuthoritySecretPurpose`): он же — constraint
 * `purposes` гранта Authority, и два списка обязаны совпадать, иначе грант
 * «разрешено для `mcp`» молча не применился бы.
 */
export type SecretPurpose = AuthoritySecretPurpose;

/** Список назначений (значение — для валидации/тестов, форма — в shared). */
export const SECRET_PURPOSES: readonly SecretPurpose[] = AUTHORITY_SECRET_PURPOSES;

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
 * Сужающее решение Authority-слоя (PROP-145 фаза 5d).
 *
 * Вызывается **только** после базового `allow`: у запрета базы расширения нет по
 * определению (Authority не расширяет права), а журнал не засоряется решениями
 * по непригодному материалу (`hash`/истёк/чужой скоуп).
 *
 * Ошибка гейта не меняет базовое решение: слой — надстройка, а не замена.
 */
async function narrowByAuthority(
  gate: SecretUseAuthorityGate | undefined,
  request: SecretAuthorityRequest,
): Promise<SecretUseDecision | undefined> {
  if (!gate) return undefined;
  let outcome: SecretAuthorityOutcome | undefined;
  try {
    outcome = await gate(request);
  } catch {
    return undefined;
  }
  if (!outcome) return undefined;
  // Режим наблюдения: решение пишется гейтом в журнал, права не меняются.
  if (!outcome.enforced) return undefined;
  if (outcome.effect === 'deny') return deny('authority_denied');
  if (outcome.effect === 'ask') {
    return { allowed: false, code: 'authority_approval_required', requiresApproval: true };
  }
  return undefined;
}

/**
 * Решение «можно ли использовать секрет» (PROP-145 §canUseSecret).
 *
 * Побочных эффектов нет — только чтение права через `deps` (и, если слой
 * Authority включён, — запись решения в его журнал через гейт `deps.authority`).
 *
 * Порядок: **база → Authority**. База решает «можно ли вообще»; Authority
 * может только сузить (ADR-106 §«Инварианты модели», п. 3).
 */
export async function canUseSecret(
  input: CanUseSecretInput,
  deps: SecretAccessDeps,
): Promise<SecretUseDecision> {
  const { principal, consumer, secret, purpose } = input;

  /**
   * Базовое «да» + сужение Authority-слоя (если он задан).
   *
   * Один хелпер на оба пути базового allow (сквозной доступ и право проекта):
   * две копии вызова гейта разошлись бы по составу запроса.
   */
  const withAuthority = async (): Promise<SecretUseDecision> =>
    (await narrowByAuthority(deps.authority, { principal, consumer, secret, purpose })) ??
    allow();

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

  // 4. Права: сквозной доступ инстанса — сразу базовый allow.
  if (INSTANCE_WIDE_ROLES.some((role) => hasRole(principal, role))) return withAuthority();

  // 5. Instance-секрет: только сквозной доступ (проверен выше) — иначе no_grant.
  if (secret.scope === 'instance') return deny('no_grant');

  // 6. Проектный секрет: право **изменения** содержимого своего проекта.
  const projectId = (secret.projectId ?? '').trim();
  if (projectId === '') return deny('no_grant');
  const userId = (principal.userId ?? '').trim();
  if (userId === '') return deny('no_grant');
  const allowed = await deps.canEditProject(projectId, userId);
  return allowed ? withAuthority() : deny('no_grant');
}
