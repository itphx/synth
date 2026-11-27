/**
 * PROP-145 (фаза 5d): Authority-слой как **сужающее** подкрепление шва
 * `canUseSecret` (ADR-106).
 *
 * Слой по умолчанию выключен (`authority.enabled: false`); включается через
 * `shadow` (решение только в журнал) → `enforced` (решение применяется).
 * Здесь — единственная точка, где шов `canUseSecret` встречается с моделью
 * «действие × цель»:
 *
 * | Что | Значение |
 * |---|---|
 * | вид цели | `secret` (`AUTHORITY_CORE_TARGET_KINDS`) |
 * | ссылка цели | `instance/<имя>` · `project/<projectId>/<имя>` (по **имени** записи, не по id) |
 * | действие | `use` (`AUTHORITY_CORE_ACTIONS`) |
 * | назначение | `purpose` шва (`mcp`/`provider`/`webhook`/`proxy`/`tls`/`obfuscation`/`prompt-ref`) → constraint `purposes` гранта |
 * | журнал | запись `AuthorityDecisionEntry` с `secret: { purpose, scope, projectId? }` — **без значения** секрета |
 *
 * Почему гейт живёт в `security/`, а не в `engine/authority/`: зависимость
 * идёт от шва секретов к Authority, а не наоборот (`engine/authority` не знает
 * про vault). Guard приходит снаружи уже собранным (`server/app/deps.ts`,
 * `backend/app/deps.ts`) — второго экземпляра слоя не появляется.
 *
 * ## Что с `ask` и `shadow`
 *
 * - `shadow` — guard пишет запись с `mode: 'shadow'`, гейт возвращает
 *   `enforced: false`; `canUseSecret` базовое решение **не меняет**.
 * - `enforced` + `deny` → шов отказывает с кодом `authority_denied`.
 * - `enforced` + `ask` → шов отказывает с кодом `authority_approval_required`
 *   (маркер `requiresApproval`): «сейчас нельзя, нужно подтверждение».
 *   Фактический UI-ask (карточка подтверждения с ожиданием ответа) — вне
 *   объёма шага: шов синхронный и вызывается на границе запроса.
 *
 * ## Constraints
 *
 * `purposes` — учтён (грант с `purposes` не применяется к другому назначению,
 * см. `grantMatchesContext` в `engine/authority/resolve.ts`). `ttlMs`/`maxCount`
 * — **не** учтены: счётчика применений гранта в ядре нет (constraints объявлены
 * в модели, но применяется сейчас только `requireConfirm`; подтверждения ведут
 * свой счётчик одноразовости). Второй, «секретный» счётчик не заводим: он
 * разошёлся бы с моделью — когда общий появится, он встанет в резолвер и сразу
 * покроет все цели.
 *
 * ## Потолок сессии не применяется
 *
 * У использования секрета нет тула: решение приходит готовой целью
 * (`AuthorityGuard.decideTarget`), а потолок сессии строится из режима хода
 * (`plan`/`viewer` → только чтение). Применять его здесь нельзя — MCP-коннектору
 * нужен секрет и при подключении в `plan`-режиме, и для обфускации хода
 * (значение не материализуется в контекст, а маскируется). Поэтому база —
 * «разрешено всё», а сужение даёт **явная** политика инстанса (`deny`/`ask`).
 */
import { type AuthorityPrincipal, type VaultSecretMeta } from '@itphx/synth-shared';

import type { AuthorityTargetDecisionInput } from '../engine/authority/guard.js';
import { deriveSecretAuthorityTarget } from '../engine/authority/target.js';
import type {
  SecretAuthorityOutcome,
  SecretAuthorityRequest,
  SecretUseAuthorityGate,
} from './can-use-secret.js';

/** Действие, под которым секрет входит в модель Authority. */
export const SECRET_USE_ACTION = 'use';

/**
 * Минимальная поверхность guard'а, нужная гейту.
 *
 * Интерфейс, а не класс: в тестах гейта не нужен ни журнал, ни политика —
 * достаточно зафиксировать «какой вход ушёл в решение».
 */
export interface SecretAuthorityGuardLike {
  /** Слой активен (пишет решения). */
  readonly active: boolean;
  /** Слой применяет решения (`enabled` и не `shadow`). */
  readonly enforced: boolean;
  /** Решение по готовой цели (пишет запись в журнал). */
  decideTarget(input: AuthorityTargetDecisionInput): AuthorityOutcomeLike | undefined;
}

/** Часть `AuthorityGateResult`, которую использует гейт секретов. */
export interface AuthorityOutcomeLike {
  effect: 'allow' | 'ask' | 'deny';
  enforced: boolean;
}

/** Опции гейта. */
export interface SecretAuthorityGateOptions {
  /** Собранный guard Authority-слоя (или его совместимый двойник в тестах). */
  guard: SecretAuthorityGuardLike;
}

/**
 * Принципал Authority из принципала шва.
 *
 * Роли шва — те же роли IdP/конфига, что видит `requireAuth`; они и есть роли
 * принципала. `groups` (ADR-140) шов секретов не получает — не выдумываем.
 */
function toAuthorityPrincipal(principal: { userId: string; roles?: string[] }): AuthorityPrincipal {
  const id = (principal.userId ?? '').trim();
  return { kind: 'user', id: id === '' ? 'local' : id, roles: [...(principal.roles ?? [])] };
}

/**
 * Собрать гейт Authority-слоя для `canUseSecret`.
 *
 * Гейт **не бросает** (ошибка guard'а → `undefined` → базовое решение в силе):
 * шов секретов вызывается на границе запроса и в транспортном рантайме, и
 * падение надстройки не должно ломать подключение коннектора.
 */
export function createSecretAuthorityGate(
  options: SecretAuthorityGateOptions,
): SecretUseAuthorityGate {
  const { guard } = options;

  return (request: SecretAuthorityRequest): SecretAuthorityOutcome | undefined => {
    if (!guard.active) return undefined;

    const secret: VaultSecretMeta = request.secret;
    const derived = deriveSecretAuthorityTarget({
      scope: secret.scope,
      projectId: secret.projectId,
      name: secret.name,
    });

    const projectId = (secret.projectId ?? '').trim();
    let result: AuthorityOutcomeLike | undefined;
    try {
      result = guard.decideTarget({
        action: SECRET_USE_ACTION,
        // Неразрешённая цель (пустое имя/проект) — `unknown`: резолвер ответит
        // `deny('unknown')` (fail-closed), как у цели, не выведенной из тула.
        target: derived.target ?? { kind: 'unknown', ref: secret.id },
        altRefs: derived.altRefs,
        purpose: request.purpose,
        principal: toAuthorityPrincipal(request.principal),
        secret: {
          purpose: request.purpose,
          scope: secret.scope,
          ...(secret.scope === 'project' && projectId !== '' ? { projectId } : {}),
        },
        // База уже разрешила (Authority спрашивается только после её allow).
        baseEffect: 'allow',
      });
    } catch {
      return undefined;
    }
    if (!result) return undefined;
    return { effect: result.effect, enforced: result.enforced };
  };
}
