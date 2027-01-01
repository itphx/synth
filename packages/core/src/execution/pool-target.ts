/**
 * Область и класс пула исполнения для цели (PROP-135, слайз 5b-1).
 *
 * Вынесено из `router.ts` (бюджет размера файлов, ADR-095): здесь только
 * правила выбора области пула — их используют и роутер портов (`portFor`), и
 * резолвер ссылок на пул (`poolRefFor`), и тексты ошибок.
 *
 * Правила:
 *
 * - `browser` — **всегда проектный** пул (решение владельца): изоляция cookies
 *   между проектами, но не между сессиями одного проекта. Идентификатор —
 *   `projectId`, при его отсутствии `sessionId` (сессия без проекта). Правило
 *   действует и при `execution.remote.pooling: instance`: пул инстанса —
 *   exec-образ, браузерного MCP-сервера в нём нет (вызов дал бы 404
 *   `unknown_server`);
 * - `exec`/`sandbox` — область как в `execution.remote.pooling`; `instance` —
 *   пул инстанса (один на процесс, класс в ключе — `exec`).
 *
 * `null` из `resolvePoolTarget` — идентификатора области нет: пул не адресуем
 * (решает `execution.remote.fallback`).
 */

import type { ResolvedExecutionRemoteConfig } from '@itphx/synth-shared';
import type { ExecutionPoolClass } from './pool-provider.js';

/** Цель по области пула: класс и идентификаторы области. */
export interface PoolTargetScope {
  /** Класс пула (неизвестное/пустое — `exec`). */
  class?: 'exec' | 'browser' | 'sandbox';
  /** Идентификатор проекта сессии (область `project`). */
  projectId?: string;
  /** Идентификатор сессии (область `session`). */
  sessionId?: string;
}

/**
 * Класс пула цели: неизвестное/пустое значение — `exec` (поведение прежнее).
 */
export function resolvePoolClass(target: PoolTargetScope | undefined): ExecutionPoolClass {
  return target?.class === 'sandbox' || target?.class === 'browser' ? target.class : 'exec';
}

/**
 * Область пула и её идентификатор для цели (PROP-135 слайз 5b-1).
 *
 * `null` — идентификатора области нет: пул не адресуем (решает `fallback`).
 */
export function resolvePoolTarget(
  remote: ResolvedExecutionRemoteConfig,
  target: PoolTargetScope | undefined,
): { scope: 'instance' | 'project' | 'session'; id?: string; class: ExecutionPoolClass } | null {
  const poolClass = resolvePoolClass(target);
  // `browser` — всегда проектный пул, независимо от `pooling` (см. шапку).
  if (poolClass === 'browser') {
    const id = (target?.projectId ?? '').trim() || (target?.sessionId ?? '').trim();
    if (id === '') return null;
    return { scope: 'project', id, class: poolClass };
  }
  if (remote.pooling === 'instance') {
    // Instance-пул: один на инстанс (тот же, что у instance-порта роутера).
    return { scope: 'instance', class: 'exec' };
  }
  const scope = remote.pooling;
  const raw = scope === 'project' ? target?.projectId : target?.sessionId;
  const id = (raw ?? '').trim();
  if (id === '') return null;
  return { scope, id, class: poolClass };
}

/** Область пула для текста ошибки. */
export function poolScopeLabel(
  remote: ResolvedExecutionRemoteConfig,
  target: PoolTargetScope | undefined,
): string {
  // `browser` — всегда проектная область (даже при `pooling: instance`).
  if (resolvePoolClass(target) === 'browser') return 'project';
  if (remote.pooling === 'instance') return 'instance';
  return remote.pooling;
}

/** Подсказка «какой идентификатор нужен» для текста ошибки. */
export function poolIdHint(
  remote: ResolvedExecutionRemoteConfig,
  target: PoolTargetScope | undefined,
): string {
  if (resolvePoolClass(target) === 'browser') return 'projectId (или sessionId для браузера)';
  return remote.pooling === 'project' ? 'projectId' : 'sessionId';
}
