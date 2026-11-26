/**
 * ADR-106 Ф1/Ф2: guard Authority-слоя — единственная точка решения.
 *
 * Guard считает решение по паре «действие × цель» (ADR-106
 * §«Резолвинг и решение») и пишет его в журнал решений
 * (`{dataDir}/audit/authority.jsonl` через порт `AuthorityDecisionJournal`).
 *
 * Два режима (ADR-106 §«Совместимость и миграция»):
 *
 * | `authority.enabled` | `authority.shadow` | Что происходит |
 * |---|---|---|
 * | `false` | любое | слой выключен — ни решения, ни записей |
 * | `true` | `true` | решение **считается** и пишется в журнал, но **не применяется** (решение прав не меняется) |
 * | `true` | `false` | решение **применяется**: `deny`/`ask` сужают решение permission-слоя (Ф2) |
 *
 * Применение может только **сужать** (ADR-106 §«Инварианты модели», п. 3):
 * `allow` в authority-решении не разрешает ничего сверх permission-слоя —
 * оси жёстких ограничений (защищённые пути, shell-policy, зависимости
 * окружения, потолок режима) живут в permission-слое и в резолвер не попадают.
 *
 * Потолок сессии (ось `session`) строится здесь:
 * - режим `plan` (или strict без утверждённого плана) — **только чтение**
 *   (ADR-025/ADR-028);
 * - обычный режим — «разрешено всё, кроме подтверждённого выхода за рабочий
 *   каталог»: fail-closed дефолт `external_directory` требует подтверждения,
 *   и `yolo` его **не снимает** (ADR-106 §«Многопользовательская сессия»).
 */
import { randomUUID } from 'node:crypto';

import {
  AUTHORITY_CORE_TARGET_KINDS,
  type AuthorityCeiling,
  type AuthorityDecisionEntry,
  type AuthorityDecisionSecretContext,
  type AuthorityGrant,
  type AuthorityPolicy,
  type AuthorityPrincipal,
  type AuthorityTarget,
  type AuthorityTurn,
  type PermissionConfig,
  type SessionParticipantRole,
} from '@itphx/synth-shared';

import type { AuthorityDecisionJournal } from '../../storage/ports/authority-decision-journal.js';
import { isPlanRestricted } from '../permission/evaluator.js';
import { AUTHORITY_CORE_ACTIONS, authorityActionForTool } from './actions.js';
import { compileAuthorityGrantsForTool } from './compile.js';
import type {
  AuthorityGateHook,
  AuthorityGateResult,
  AuthorityShadowHook,
  AuthorityShadowInput,
} from './hook.js';
import { AuthorityResolver, type AuthorityDecision } from './resolve.js';
import { deriveAuthorityTarget } from './target.js';
import type { AuthorityTurnContext } from './turn.js';

/** Опции guard'а Authority-слоя. */
export interface AuthorityGuardOptions {
  /** Мастер-выключатель слоя (`authority.enabled`). */
  enabled: boolean;
  /** Режим наблюдения (`authority.shadow`): считать, но не применять. */
  shadow: boolean;
  /** Журнал решений (порт хранения, ADR-096). Не задан — решения не пишутся. */
  journal?: AuthorityDecisionJournal;
  /** Снимок политики инстанса (порт `AuthorityPolicyRepository`). */
  policy?: AuthorityPolicy | null;
  /**
   * Приёмник решений для метрик (ADR-094). Вызывается **после** записи в
   * журнал; ошибка приёмника не влияет на ход.
   */
  onDecision?: (entry: AuthorityDecisionEntry) => void;
}

/** Посчитанное решение Authority-слоя. */
interface ComputedAuthorityDecision {
  decision: AuthorityDecision;
  /** Требуется подтверждение, которое `yolo` не снимает (потолок/политика). */
  requiresConfirm: boolean;
  action: string;
  target: string;
}

/**
 * Состояние хода (ADR-106 Ф4, шаг B2): потолок и оси считаются **один раз на
 * ход** и переиспользуются всеми вызовами этого хода.
 */
interface TurnState {
  turn: AuthorityTurn;
  resolver: AuthorityResolver;
}

/**
 * Вход решения по цели, **не** выведенной из вызова тула (PROP-145, фаза 5d).
 *
 * Шов `canUseSecret` решает про ресурс vault, а не про тул: у него нет ни
 * `toolName`, ни `params`, ни режима сессии. Поэтому цель и действие приходят
 * готовыми, а не вычисляются `deriveAuthorityTarget`.
 */
export interface AuthorityTargetDecisionInput {
  /** Действие (для секрета — `use`). */
  action: string;
  /** Цель решения. */
  target: AuthorityTarget;
  /** Дополнительные формы ссылки (сопоставление с шаблоном гранта). */
  altRefs?: readonly string[];
  /** Назначение использования — constraint `purposes` гранта. */
  purpose?: string;
  /** Принципал (по умолчанию — локальный пользователь без ролей). */
  principal?: AuthorityPrincipal;
  /** Сессия (для журнала/осей; не задана — решения не зависят от сессии). */
  sessionId?: string;
  /** Контекст секрета для журнала (назначение и скоуп; без значения). */
  secret?: AuthorityDecisionSecretContext;
  /**
   * Решение базового правила шва (для shadow-записи, аналог
   * `permissionEffect`): по нему видно расхождение «база разрешила —
   * Authority сузила» или наоборот.
   */
  baseEffect?: 'allow' | 'ask' | 'deny';
}

/**
 * Часть входа, нужная записи журнала (общая для вызова тула и готовой цели).
 */
interface AuthorityJournalInput {
  principal?: AuthorityPrincipal;
  /** Решение базового правила — пишется только в shadow-режиме. */
  baseEffect?: 'allow' | 'ask' | 'deny';
  /** Контекст использования секрета (PROP-145, фаза 5d). */
  secret?: AuthorityDecisionSecretContext;
}

/**
 * Guard Authority-слоя: считает решения и (в enforced-режиме) применяет их.
 *
 * Экземпляр — **на инстанс**: состояние (использованные подтверждения) живёт
 * в резолвере, а не в глобальных синглтонах (ADR-099 п. 24).
 */
export class AuthorityGuard {
  /** Очередь записей — записи журнала идут последовательно. */
  private _queue: Promise<void> = Promise.resolve();
  /**
   * Состояние ходов: потолок и оси считаются один раз на ход (ADR-106 Ф4,
   * шаг B2). Ключ — контекст хода (создаётся один раз на ход в оркестраторе).
   */
  private readonly _turns = new WeakMap<AuthorityTurnContext, TurnState>();

  constructor(private readonly _options: AuthorityGuardOptions) {}

  /** Слой активен (считает решения). */
  get active(): boolean {
    return this._options.enabled;
  }

  /** Слой применяет решения (`enabled` и **не** `shadow`). */
  get enforced(): boolean {
    return this._options.enabled && !this._options.shadow;
  }

  /**
   * Шов решения для permission-слоя (Ф2).
   *
   * Считает решение, пишет запись в журнал и возвращает результат. Ошибка
   * слоя не ломает ход: возвращается `undefined` — решение permission-слоя
   * остаётся в силе.
   */
  readonly gate: AuthorityGateHook = (input: AuthorityShadowInput): AuthorityGateResult | undefined => {
    if (!this._options.enabled) return undefined;
    let computed: ComputedAuthorityDecision;
    try {
      computed = this._compute(input);
    } catch {
      // Ошибка слоя не влияет на решение прав.
      return undefined;
    }
    this._enqueue(
      this._entry(
        computed,
        { ...(input.principal ? { principal: input.principal } : {}), baseEffect: input.decision.action },
        this.enforced ? 'enforced' : 'shadow',
      ),
    );
    return {
      effect: computed.decision.effect,
      action: computed.action,
      reason: computed.decision.reason,
      source: computed.decision.source,
      enforced: this.enforced,
      requiresConfirm: computed.requiresConfirm,
    };
  };

  /**
   * Шов наблюдения (Ф1) — только считает и пишет, решение не меняет.
   *
   * Совместимость с прежним контрактом `AuthorityShadowRecorder.record`.
   */
  readonly record: AuthorityShadowHook = (input: AuthorityShadowInput): void => {
    if (!this._options.enabled) return;
    let computed: ComputedAuthorityDecision;
    try {
      computed = this._compute(input);
    } catch {
      return;
    }
    this._enqueue(
      this._entry(
        computed,
        { ...(input.principal ? { principal: input.principal } : {}), baseEffect: input.decision.action },
        'shadow',
      ),
    );
  };

  /** Дождаться завершения очереди записей (тесты/остановка инстанса). */
  async flush(): Promise<void> {
    await this._queue;
  }

  /**
   * Решение по паре «действие × цель», цель которой пришла **готовой**
   * (PROP-145, фаза 5d: шов `canUseSecret`).
   *
   * Отличается от `gate` только источником цели: потолок сессии (режим
   * `plan`, роль `viewer`) здесь **не применяется** — использование секрета не
   * является вызовом тула (MCP-коннектору нужен секрет и при подключении в
   * `plan`-режиме, и для обфускации хода). База — «разрешено всё»: слой
   * Authority — **сужающий** (ADR-106 §«Инварианты модели», п. 3), поэтому без
   * политики решения остаются базовыми; сужение даёт явный `deny`/`ask` в
   * политике инстанса (роли/потолки).
   *
   * Ошибка слоя/слой выключен → `undefined` (решение базового правила в силе),
   * как у `gate`.
   */
  readonly decideTarget = (
    input: AuthorityTargetDecisionInput,
  ): AuthorityGateResult | undefined => {
    if (!this._options.enabled) return undefined;
    let computed: ComputedAuthorityDecision;
    try {
      computed = this._computeTarget(input);
    } catch {
      return undefined;
    }
    this._enqueue(
      this._entry(
        computed,
        {
          ...(input.principal ? { principal: input.principal } : {}),
          ...(input.baseEffect ? { baseEffect: input.baseEffect } : {}),
          ...(input.secret ? { secret: input.secret } : {}),
        },
        this.enforced ? 'enforced' : 'shadow',
      ),
    );
    return {
      effect: computed.decision.effect,
      action: computed.action,
      reason: computed.decision.reason,
      source: computed.decision.source,
      enforced: this.enforced,
      requiresConfirm: computed.requiresConfirm,
    };
  };

  /** Решение по готовой цели (без потолка сессии — см. `decideTarget`). */
  private _computeTarget(input: AuthorityTargetDecisionInput): ComputedAuthorityDecision {
    const principal: AuthorityPrincipal = input.principal ?? {
      kind: 'user',
      id: 'local',
      roles: [],
      groups: [],
    };
    const turn: AuthorityTurn = {
      id: `turn:${input.sessionId ?? 'secret'}`,
      sessionId: input.sessionId ?? 'secret',
      principal,
      // Потолок сессии **не** задаётся: использование секрета не является
      // вызовом тула, и режим хода (`plan`/`viewer` → «только чтение») к нему
      // не применяется (см. doc-comment `decideTarget`).
      ceiling: [],
      startedAt: new Date().toISOString(),
    };
    const resolver = new AuthorityResolver({ policy: this._options.policy ?? null });
    const decision = resolver.decide(turn, input.action, input.target, input.altRefs, {
      // База — «разрешено всё»: оси складываются конъюнкцией (пустая ось
      // «пользователь» дала бы `deny('no_grant')` даже без политики), поэтому
      // базовое право объявляется грантами, а сужение дают гранты ролей
      // принципала и потолка инстанса — `deny`/`ask` в них сильнее базы.
      principalGrants: this._allowAllCeilingGrants(false),
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
    });
    return {
      decision,
      requiresConfirm: decision.effect === 'ask' && decision.source !== 'user',
      action: input.action,
      target: `${input.target.kind}:${input.target.ref}`,
    };
  }

  /** Считает решение по паре «действие × цель». */
  private _compute(input: AuthorityShadowInput): ComputedAuthorityDecision {
    const action = authorityActionForTool(input.toolName, input.capabilities) ?? 'unknown';
    const derived = deriveAuthorityTarget({
      toolName: input.toolName,
      params: input.params,
      workingDir: input.workingDir,
      allowedRoots: input.allowedRoots,
      sessionId: input.sessionId ?? '',
      capabilities: input.capabilities,
      toolSource: input.toolSource,
    });
    const target = derived.target ?? { kind: 'unknown', ref: input.toolName };

    const grants: AuthorityGrant[] = compileAuthorityGrantsForTool({
      toolName: input.toolName,
      params: input.params,
      workingDir: input.workingDir,
      allowedRoots: input.allowedRoots,
      capabilities: input.capabilities,
      toolSource: input.toolSource,
      config: input.config,
      sessionMode: input.sessionMode,
    });

    // ADR-106 Ф4 (шаг B2): ход (потолок + оси) — один раз на ход; правила
    // сессии (гранты оси «пользователь») считаются на каждый вызов.
    const state = this._turnState(input);
    const decision = state.resolver.decide(state.turn, action, target, derived.altRefs, {
      principalGrants: grants,
    });

    return {
      decision,
      // `ask` от потолка/политики (ось ≠ «user») `yolo` не снимает.
      requiresConfirm: decision.effect === 'ask' && decision.source !== 'user',
      action,
      target: `${target.kind}:${target.ref}`,
    };
  }

  /**
   * Состояние хода: потолок и оси считаются **один раз на ход**.
   *
   * С контекстом хода (`authorityContext.turnContext`) — состояние живёт в
   * контексте: потолок (по роли участника) и оси кладутся туда и
   * переиспользуются всеми вызовами хода. Без контекста — прежнее
   * поведение: потолок считается на каждый вызов (совместимость).
   */
  private _turnState(input: AuthorityShadowInput): TurnState {
    const context = input.turnContext;
    if (!context) {
      const principal: AuthorityPrincipal = input.principal ?? {
        kind: 'user',
        id: 'local',
        roles: [],
        groups: [],
      };
      const turn: AuthorityTurn = {
        id: input.turnId ?? `turn:${input.sessionId ?? 'session'}`,
        sessionId: input.sessionId ?? '',
        principal,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ceiling: this._sessionCeiling(input),
        startedAt: new Date().toISOString(),
      };
      return { turn, resolver: new AuthorityResolver({ policy: this._options.policy ?? null }) };
    }

    const cached = this._turns.get(context);
    if (cached) return cached;

    const ceiling = context.ceiling ?? this._sessionCeiling(input, context.participantRole);
    context.ceiling = ceiling;
    const turn: AuthorityTurn = {
      id: context.id,
      sessionId: context.sessionId,
      principal: context.principal,
      ...(context.agentId ? { agentId: context.agentId } : {}),
      ceiling,
      startedAt: context.startedAt,
    };
    const resolver = new AuthorityResolver({ policy: this._options.policy ?? null });
    // Оси хода — считаются один раз и кладутся в контекст хода.
    context.effective = resolver.effective(turn);
    const state: TurnState = { turn, resolver };
    this._turns.set(context, state);
    return state;
  }

  /**
   * Потолок сессии (ось `session`).
   *
   * - `plan` (или strict без утверждённого плана) — только чтение;
   * - роль участника `viewer` — только чтение (ADR-106 Ф4: потолок хода по
   *   роли; право чтения не расширяет права на изменение — инвариант 21);
   * - обычный режим — «разрешено всё, кроме подтверждённого выхода за рабочий
   *   каталог»: fail-closed дефолт `external_directory` требует подтверждения,
   *   и `yolo` его **не снимает** (ADR-106 §«Многопользовательская сессия»).
   *
   * Потолок **не зависит от конкретного вызова**: требование подтверждения
   * для цели `outside` объявляется для всех действий сразу — иначе потолок
   * нельзя было бы посчитать один раз на ход (ADR-106 Ф4, шаг B2).
   */
  private _sessionCeiling(
    input: AuthorityShadowInput,
    participantRole?: SessionParticipantRole,
  ): AuthorityCeiling[] {
    if (isPlanRestricted(input.sessionMode, input.planMode, input.planApproved)) {
      return [{ source: 'session', grants: readOnlyCeilingGrants() }];
    }
    // ADR-106 Ф4: `viewer` — потолок только на чтение.
    if (participantRole === 'viewer') {
      return [{ source: 'session', grants: readOnlyCeilingGrants() }];
    }

    const grants: AuthorityGrant[] = this._allowAllCeilingGrants(
      !hasExternalDirectoryRule(input.config),
    );
    return [{ source: 'session', grants }];
  }

  /**
   * «Разрешено всё» — потолок по умолчанию (ядро + объявленный контент).
   *
   * `askOutside` — fail-closed дефолт для цели `outside`: путь вне рабочего
   * каталога — только после подтверждения (`yolo` это требование **не
   * снимает**). Требование объявляется для всех действий сразу — потолок
   * считается один раз на ход и не зависит от вызова.
   */
  private _allowAllCeilingGrants(askOutside: boolean): AuthorityGrant[] {
    const actions = [
      ...AUTHORITY_CORE_ACTIONS,
      ...(this._options.policy?.actions ?? []).map((declared) => declared.id),
    ];
    const kinds = [
      ...AUTHORITY_CORE_TARGET_KINDS,
      ...(this._options.policy?.targets ?? []).map((declared) => declared.kind),
    ];
    const grants: AuthorityGrant[] = [];
    for (const action of actions) {
      for (const kind of kinds) {
        const effect = askOutside && kind === 'outside' ? 'ask' : 'allow';
        grants.push({ action, targetPattern: `${kind}:**`, effect });
      }
    }
    return grants;
  }

  /** Запись в журнал + счётчик метрики. */
  private _enqueue(entry: AuthorityDecisionEntry): void {
    this._queue = this._queue
      .then(() => this._write(entry))
      .catch(() => {
        // Ошибка записи в журнал не влияет на ход.
      });
  }

  /** Строит запись журнала решений. */
  private _entry(
    computed: ComputedAuthorityDecision,
    input: AuthorityJournalInput,
    mode: 'shadow' | 'enforced',
  ): AuthorityDecisionEntry {
    const principal = input.principal ?? { kind: 'user' as const, id: 'local', roles: [] };
    return {
      id: `ad_${randomUUID()}`,
      ts: new Date().toISOString(),
      principal: `${principal.kind}:${principal.id}`,
      action: computed.action,
      target: computed.target,
      effect: computed.decision.effect,
      source: computed.decision.source,
      reason: computed.decision.reason,
      mode,
      // Решение базового правила — для разбора расхождений миграции (shadow).
      ...(mode === 'shadow' && input.baseEffect ? { permissionEffect: input.baseEffect } : {}),
      // PROP-145 (фаза 5d): назначение и скоуп записи vault — без значения.
      ...(input.secret ? { secret: input.secret } : {}),
    };
  }

  /** Запись в журнал + счётчик метрики. */
  private async _write(entry: AuthorityDecisionEntry): Promise<void> {
    try {
      await this._options.journal?.append(entry);
    } catch {
      // Ошибка записи в журнал не влияет на ход **и не гасит метрику**:
      // решение-то посчитано.
    }
    try {
      this._options.onDecision?.(entry);
    } catch {
      // Ошибка метрик не влияет на ход.
    }
  }
}

/** Потолок режима `plan` — только чтение (ADR-025/ADR-028). */
function readOnlyCeilingGrants(): AuthorityGrant[] {
  const kinds = AUTHORITY_CORE_TARGET_KINDS.filter((kind) => kind !== 'outside');
  return kinds.map((kind) => ({ action: 'read', targetPattern: `${kind}:**`, effect: 'allow' }));
}

/** Задано ли явное правило `external_directory` в правилах сессии. */
function hasExternalDirectoryRule(config: PermissionConfig): boolean {
  return config.rules?.['external_directory'] !== undefined;
}
