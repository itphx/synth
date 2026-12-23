/**
 * Политика применения фиксированной модели агента к настройкам сессии.
 *
 * Пара `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею
 * настройки сессии, роутер и балансир. Чтобы статистика/контекстное окно,
 * оптимизатор, context-fit, ручная компактизация и UI композера видели ту же
 * модель, эффективная пара **сохраняется** в `settings.provider`/`settings.model`
 * с маркером источника (`modelSource`), а прежняя пользовательская пара — в
 * `modelBeforeAgent` (для возврата при переключении на агента без фиксированной
 * модели).
 *
 * Модуль — чистые функции без server-зависимостей: его используют и движок
 * (`phases/process-setup.ts`), и HTTP-граница (`sessions-create`/`sessions-update`),
 * и сериализация DTO.
 */
import type { AgentModelPairResolution } from '../orchestrator/routing.js';
import { resolveAgentRoleAlias } from './migrations.js';
import { DEFAULT_AGENT_ID } from './index.js';

/** Поля настроек, которыми управляет политика пары агента. */
export interface AgentModelFields {
  provider?: string;
  model?: string;
  modelSource?: 'agent' | 'user';
  modelBeforeAgent?: { provider?: string; model?: string };
}

/** Минимум определения агента для политики (структурно — `AgentDefinition`). */
export interface AgentModelDefinitionLike {
  provider?: string;
  model?: string;
}

/** Минимум реестра агентов для политики (структурно — `AgentRegistry`). */
export interface AgentRegistryLike {
  get(id: string): AgentModelDefinitionLike | undefined;
}

/** Резолвер пары агента (объявленные половины → разрешённая пара либо отказ). */
export type AgentModelPairResolver = (pair: {
  provider?: string;
  model?: string;
}) => AgentModelPairResolution;

/** Обрезанная непустая половина пары либо `undefined`. */
function trimmed(value: string | undefined): string | undefined {
  const v = value?.trim() ?? '';
  return v || undefined;
}

/** Объявленные агентом половины пары (trim; пустые — отсутствуют). */
function declaredPair(agent: AgentModelDefinitionLike | undefined): {
  provider?: string;
  model?: string;
} {
  const provider = trimmed(agent?.provider);
  const model = trimmed(agent?.model);
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * Разрешить объявленную пару через `resolvePair`; при отказе (или отсутствии
 * резолвера) — объявленные половины как есть.
 */
function resolvePairOrDeclared(
  declared: { provider?: string; model?: string },
  resolvePair?: AgentModelPairResolver,
): { provider?: string; model?: string } {
  if (!resolvePair) return declared;
  const resolution = resolvePair(declared);
  if (resolution.failure) return declared;
  const provider = trimmed(resolution.provider) ?? declared.provider;
  const model = trimmed(resolution.model) ?? declared.model;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * Найти определение агента по роли: по id, затем по алиасу прежнего набора
 * ролей (`resolveAgentRoleAlias`), при `fallbackDefault` — агент по умолчанию
 * (`DEFAULT_AGENT_ID`). Правило совпадает с движковым
 * (`resolveAgentDefinition` в `orchestrator/misc.ts`).
 */
export function resolveAgentDefinitionForRole<T extends AgentModelDefinitionLike = AgentModelDefinitionLike>(
  registry: { get(id: string): T | undefined } | null | undefined,
  role: string | undefined,
  opts?: { fallbackDefault?: boolean },
): T | undefined {
  if (!registry || !role) return undefined;
  const direct = registry.get(role);
  if (direct) return direct;
  const alias = resolveAgentRoleAlias(role);
  if (alias) {
    const aliased = registry.get(alias);
    if (aliased) return aliased;
  }
  if (opts?.fallbackDefault) return registry.get(DEFAULT_AGENT_ID);
  return undefined;
}

/** Аргументы `applyAgentModelPolicy`. */
export interface ApplyAgentModelPolicyArgs<T extends AgentModelFields> {
  current: T;
  agent: AgentModelDefinitionLike | undefined;
  resolvePair?: AgentModelPairResolver;
}

/** Результат `applyAgentModelPolicy`. */
export interface ApplyAgentModelPolicyResult<T extends AgentModelFields> {
  settings: T;
  changed: boolean;
}

/**
 * Применить политику фиксированной модели агента к настройкам (чистая функция).
 *
 * - Агент объявляет `provider` или `model` (trim): прежняя пользовательская
 *   пара сохраняется в `modelBeforeAgent` (если `modelSource !== 'agent'`),
 *   выставляется пара агента (при отказе резолва — объявленные половины) и
 *   `modelSource = 'agent'`. `modelGroup` не трогается.
 * - Агент пару не объявляет: если `modelSource === 'agent'` — восстанавливается
 *   `modelBeforeAgent` (пустые половины удаляются), `modelSource = 'user'`,
 *   `modelBeforeAgent` удаляется; иначе удаляется устаревший `modelBeforeAgent`,
 *   пара не трогается.
 */
export function applyAgentModelPolicy<T extends AgentModelFields>(
  args: ApplyAgentModelPolicyArgs<T>,
): ApplyAgentModelPolicyResult<T> {
  const { current, agent, resolvePair } = args;
  const declared = declaredPair(agent);
  const next: T = { ...current };

  if (declared.provider || declared.model) {
    if (current.modelSource !== 'agent') {
      const beforeProvider = trimmed(current.provider);
      const beforeModel = trimmed(current.model);
      if (beforeProvider || beforeModel) {
        next.modelBeforeAgent = {
          ...(beforeProvider ? { provider: beforeProvider } : {}),
          ...(beforeModel ? { model: beforeModel } : {}),
        };
      } else {
        delete next.modelBeforeAgent;
      }
    } else if (current.modelBeforeAgent) {
      next.modelBeforeAgent = { ...current.modelBeforeAgent };
    } else {
      delete next.modelBeforeAgent;
    }
    const resolved = resolvePairOrDeclared(declared, resolvePair);
    if (resolved.provider !== undefined) next.provider = resolved.provider;
    else delete next.provider;
    if (resolved.model !== undefined) next.model = resolved.model;
    else delete next.model;
    next.modelSource = 'agent';
  } else if (current.modelSource === 'agent') {
    const beforeProvider = trimmed(current.modelBeforeAgent?.provider);
    const beforeModel = trimmed(current.modelBeforeAgent?.model);
    if (beforeProvider !== undefined) next.provider = beforeProvider;
    else delete next.provider;
    if (beforeModel !== undefined) next.model = beforeModel;
    else delete next.model;
    next.modelSource = 'user';
    delete next.modelBeforeAgent;
  } else {
    delete next.modelBeforeAgent;
  }

  return { settings: next, changed: !sameAgentModelFields(current, next) };
}

/** Аргументы `applySessionSettingsPatch`. */
export interface ApplySessionSettingsPatchArgs<T extends AgentModelFields> {
  current: T;
  incoming: Partial<T>;
  agentRegistry?: { get(id: string): AgentModelDefinitionLike | undefined } | null;
  resolvePair?: AgentModelPairResolver;
}

/** Результат `applySessionSettingsPatch`. */
export interface ApplySessionSettingsPatchResult<T extends AgentModelFields> {
  settings: T;
  agentChanged: boolean;
  pairChanged: boolean;
}

/**
 * Применить PATCH настроек сессии с учётом политики пары агента.
 *
 * Server-managed поля `modelSource`/`modelBeforeAgent` из `incoming`
 * игнорируются. `incoming` сливается поверх `current`; эффективная роль агента
 * — `incoming.agentRole ?? current.agentRole`.
 *
 * - Агент с фиксированной парой: его пара всегда побеждает (входящие
 *   `provider`/`model` игнорируются); прежняя пользовательская пара
 *   сохраняется в `modelBeforeAgent` (если `current.modelSource !== 'agent'`),
 *   иначе сохраняется существующий `modelBeforeAgent`.
 * - Агент без фиксированной пары: при `current.modelSource === 'agent'` и
 *   фактической смене пары входящая пара считается выбором пользователя
 *   (`modelSource = 'user'`, `modelBeforeAgent` удаляется); без смены пары —
 *   восстанавливается `modelBeforeAgent`. При `current.modelSource !== 'agent'`
 *   смена пары ставит `modelSource = 'user'` и удаляет `modelBeforeAgent`,
 *   без смены — удаляется устаревший `modelBeforeAgent`.
 */
export function applySessionSettingsPatch<T extends AgentModelFields>(
  args: ApplySessionSettingsPatchArgs<T>,
): ApplySessionSettingsPatchResult<T> {
  const { current, incoming, agentRegistry, resolvePair } = args;
  const cleanIncoming: Partial<T> = { ...incoming };
  delete (cleanIncoming as AgentModelFields).modelSource;
  delete (cleanIncoming as AgentModelFields).modelBeforeAgent;

  const merged: T = { ...current, ...cleanIncoming };
  const currentRole = (current as { agentRole?: string }).agentRole;
  const nextRole = (cleanIncoming as { agentRole?: string }).agentRole ?? currentRole;
  const agentChanged = nextRole !== currentRole;
  // Смена пары во входящем PATCH (для решения «пользователь выбрал пару»).
  const incomingPairChanged = (cleanIncoming.provider !== undefined && cleanIncoming.provider !== current.provider)
    || (cleanIncoming.model !== undefined && cleanIncoming.model !== current.model);

  const agent = resolveAgentDefinitionForRole(agentRegistry, nextRole, { fallbackDefault: true });
  const declared = declaredPair(agent);

  let next: T;
  if (declared.provider || declared.model) {
    // Фиксированный агент: входящие provider/model игнорируются — база для
    // политики берёт текущую пару и текущий маркер источника.
    const base: T = { ...merged };
    if (current.provider !== undefined) base.provider = current.provider;
    else delete base.provider;
    if (current.model !== undefined) base.model = current.model;
    else delete base.model;
    base.modelSource = current.modelSource;
    if (current.modelBeforeAgent !== undefined) base.modelBeforeAgent = { ...current.modelBeforeAgent };
    else delete base.modelBeforeAgent;
    next = applyAgentModelPolicy({ current: base, agent, resolvePair }).settings;
  } else if (current.modelSource === 'agent') {
    if (incomingPairChanged) {
      next = { ...merged, modelSource: 'user' };
      delete next.modelBeforeAgent;
    } else {
      next = applyAgentModelPolicy({ current: merged, agent: undefined, resolvePair }).settings;
    }
  } else if (incomingPairChanged) {
    next = { ...merged, modelSource: 'user' };
    delete next.modelBeforeAgent;
  } else {
    next = { ...merged };
    delete next.modelBeforeAgent;
  }

  // Фактическое изменение эффективной пары (результат против текущих настроек).
  const pairChanged = (next.provider ?? '') !== (current.provider ?? '')
    || (next.model ?? '') !== (current.model ?? '');

  return { settings: next, agentChanged, pairChanged };
}

/**
 * Скопировать поля политики (`provider`, `model`, `modelSource`,
 * `modelBeforeAgent`) из `source` в `target`; отсутствующие в `source` поля
 * удаляются из `target`.
 */
export function assignAgentModelSettings(target: AgentModelFields, source: AgentModelFields): void {
  if (source.provider !== undefined) target.provider = source.provider;
  else delete target.provider;
  if (source.model !== undefined) target.model = source.model;
  else delete target.model;
  if (source.modelSource !== undefined) target.modelSource = source.modelSource;
  else delete target.modelSource;
  if (source.modelBeforeAgent !== undefined) target.modelBeforeAgent = { ...source.modelBeforeAgent };
  else delete target.modelBeforeAgent;
}

/** Сравнить поля политики (`provider`, `model`, `modelSource`, `modelBeforeAgent`). */
export function sameAgentModelFields(a: AgentModelFields, b: AgentModelFields): boolean {
  return (a.provider ?? '') === (b.provider ?? '')
    && (a.model ?? '') === (b.model ?? '')
    && (a.modelSource ?? '') === (b.modelSource ?? '')
    && (a.modelBeforeAgent?.provider ?? '') === (b.modelBeforeAgent?.provider ?? '')
    && (a.modelBeforeAgent?.model ?? '') === (b.modelBeforeAgent?.model ?? '');
}
