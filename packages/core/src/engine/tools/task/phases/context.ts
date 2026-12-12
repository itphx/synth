/**
 * Context-хелперы тела цикла саб-агента (ADR-095, шаг K2a).
 *
 * Шесть функций ниже обслуживают **только** `runSubagent`: карта обфускации
 * родителя (маски для диффа превью), IPI-фильтр контента инструмента, задачи
 * дочерней сессии, `metadata` по todo, сброс бюджета автовосстановления и
 * эффективные правила ребёнка по цепочке `parentId`.
 *
 * Вынесены из `run-cycle.ts`, потому что это уже готовые швы с явными
 * входами: ни одна из них не замыкается на локальные переменные цикла
 * (ADR-095: сначала шов, потом фаза). Логика перенесена дословно — тела,
 * комментарии и обработка ошибок без изменений, добавлен только `export`.
 */
import type { PermissionConfig, TodoItem, ToolContext, ToolResult } from '@itphx/synth-shared';
import { ObfuscationMapStore } from '../../../gateway/obfuscation-map-store.js';
import { resolveEffectivePermission, type PermissionChainSession } from '../../../permission/effective.js';
import { applyToolContentFilter } from '../../../security/tool-content.js';
import { resetRecoveryState } from '../../../../sessions/recovery.js';
import { warning } from '../../../../logger.js';
import type { TaskExtra } from '../types.js';

/**
 * Карта обфускации **родительской** сессии (ADR-036) — ею маскируются реальные
 * значения секретов в диффе превью. Карта может отсутствовать (gateway выключен)
 * или не читаться — тогда маскировать нечего.
 */
export async function loadSubagentSecretsMap(extra: TaskExtra): Promise<Record<string, string>> {
  try {
    if (!extra.sessionManager || !extra.sessionId) return {};
    return await new ObfuscationMapStore(extra.sessionManager).get(extra.sessionId);
  } catch {
    return {};
  }
}

/**
 * Список задач дочерней сессии (ADR-039) — источник секции `<todos>` в
 * результате прогона. Ошибка/отсутствие сессии не фатальны: пустой список
 * (секция просто не добавляется).
 */
export async function readChildTodos(
  sessionManager: TaskExtra['sessionManager'],
  childSessionId: string | undefined,
): Promise<TodoItem[]> {
  if (!sessionManager || !childSessionId) return [];
  try {
    // ADR-148: нужен только список задач — метаданные без истории.
    const child = await sessionManager.getSessionMeta(childSessionId);
    return child?.todos ?? [];
  } catch {
    return [];
  }
}

/**
 * IPI: слой фильтрации контента инструмента в цикле саб-агента.
 *
 * Гейт — `securityConfig.promptInjection.enabled` **и** заданный словарь;
 * без зависимости поведение прежнее (fail-open — прогон идёт как раньше).
 * Слой общий с основным ходом и шагом пайплайна
 * (`engine/security/tool-content.ts`), своей копии логики здесь нет.
 */
export function applySubagentContentFilter(
  extra: TaskExtra,
  toolName: string,
  args: Record<string, unknown>,
  result: ToolResult,
  ctx: ToolContext,
): ToolResult {
  const config = extra.securityConfig?.promptInjection;
  if (!config?.enabled || !extra.dictionaryStore) return result;
  const filtered = applyToolContentFilter({
    toolName,
    toolDef: extra.toolRegistry?.get(toolName),
    args,
    content: result.content,
    isError: result.isError === true,
    metadata: result.metadata,
    workingDir: ctx.workingDir,
    allowedRoots: ctx.allowedRoots,
    config,
    dictionaryStore: extra.dictionaryStore,
    language: extra.language ?? 'ru',
  });
  return {
    ...result,
    content: filtered.content,
    isError: filtered.isError,
    ...(filtered.metadata !== undefined ? { metadata: filtered.metadata } : {}),
  };
}

/**
 * `metadata` результата по списку todo: полный массив (без капа — данные для
 * UI/аналитики) и числа пунктов. Пустой список → пустой объект (поля не
 * появляются, поведение прежнее).
 */
export function todoMetadata(todos: TodoItem[]): Record<string, unknown> {
  if (todos.length === 0) return {};
  return {
    todos,
    todos_total: todos.length,
    todos_unfinished: todos.filter(
      (todo) => todo.status === 'pending' || todo.status === 'in_progress',
    ).length,
  };
}

/**
 * Сброс бюджета автовосстановления дочерней сессии (ADR-149): успешный
 * финал прогона закрывает ход ребёнка — «попытки на ход» не должны копиться
 * между прогонами (иначе после нескольких нормальных прогонов автовосстановление
 * ребёнка упёрлось бы в бюджет).
 *
 * Счётчик живёт в `status.recovery` метаданных сессии; сброс — точечная
 * мутация (`resetRecoveryState`, ADR-144). Поля нет — записи не происходит
 * (сброс идемпотентен), ошибка — предупреждение в лог: успешный прогон
 * ребёнка не должен из-за этого падать.
 */
export async function resetChildRecoveryBudget(
  sessionManager: TaskExtra['sessionManager'],
  childSessionId: string | undefined,
): Promise<void> {
  if (!sessionManager || !childSessionId) return;
  try {
    await resetRecoveryState(sessionManager, childSessionId);
  } catch (err) {
    warning(
      'TASK',
      `сброс бюджета восстановления ребёнка ${childSessionId} не выполнен: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * ADR-029 (chain-no-copy): эффективные правила прав дочернего прогона.
 *
 * Живой резолв по цепочке `parentId` — от сессии ребёнка (если дочерней сессии
 * нет — от родительской) к корню; `fallback` — конфиг инстанса
 * (`extra.permissionConfig`). Копии правил родителя в сессии ребёнка больше
 * нет: поэтому грант/отзыв у родителя виден ребёнку со следующего прогона, а
 * `deny`-дополнения роли добавляет `deriveSubagentPermission` **после**
 * резолва.
 *
 * Отсутствие менеджера/сессии и ошибка загрузки не фатальны: резолвер работает
 * с тем, что удалось собрать (fail-open, как и в основной сессии).
 */
export async function resolveChildEffectivePermission(
  extra: TaskExtra,
  childSessionId?: string,
): Promise<PermissionConfig> {
  const manager = extra.sessionManager;
  const startId = childSessionId ?? extra.sessionId;
  // ADR-148: цепочке нужны только `settings.permission`/`parentId` — метаданные
  // без истории.
  const getSession = (id: string): Promise<PermissionChainSession | null> => (
    manager ? manager.getSessionMeta(id) : Promise.resolve(null)
  );
  let session: PermissionChainSession | null = null;
  if (startId) {
    try {
      session = await getSession(startId);
    } catch {
      // не фатально — считаем от fallback'а инстанса
    }
  }
  return resolveEffectivePermission({
    session: session ?? { id: startId ?? 'subagent-inline', settings: {} },
    getSession,
    ...(extra.permissionConfig ? { fallback: extra.permissionConfig } : {}),
  });
}
