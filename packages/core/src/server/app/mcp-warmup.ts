/**
 * Прогрев MCP-соединений при старте инстанса (и после включения сервера).
 *
 * ## Зачем
 *
 * Соединения MCP живут в памяти `McpManager` и по проекту поднимаются лениво —
 * в начале первого хода (`engine/orchestrator/phases/process-setup.ts` →
 * `ensureToolsLoaded`). После перезапуска процесса (обновление, рестарт машины)
 * все серверы поэтому в статусе `disconnected` («не подключён»), и панель
 * «MCP-серверы» показывает это до первого сообщения в любой сессии.
 *
 * Прогрев подключает серверы, которые включены по умолчанию (instance-записи
 * реестра `enabledByDefault` + проектные `project.mcp.defaultOn`), сразу после
 * старта — статусы становятся `connected`, а слушатель статусов `McpManager`
 * публикует `mcp.updated` (`action: 'status'`), так что все открытые клиенты
 * обновляют панель без перезагрузки.
 *
 * ## Правила
 *
 * - **best-effort и вне критического пути старта**: вызывается fire-and-forget
 *   из `main.ts`/`cli.ts` (не из `createStandaloneApp` — чтобы тесты приложения
 *   не поднимали процессов); ошибка не роняет старт, только warning в лог;
 * - берутся только серверы, **системно включённые** (мастер-флаг реестра
 *   `isServerSystemEnabled`) и присутствующие в конфиге менеджера: выключенный
 *   администратором сервер прогревом не поднимается;
 * - серверы с открытым circuit breaker'ом пропускаются (`ensureToolsLoaded`);
 * - конфиг сервера в лог/события не попадает (инвариант 13).
 */
import type { McpManager } from '../../engine/mcp/manager.js';
import type { ToolRegistry } from '../../engine/tools/registry.js';
import type { ProjectRepository } from '../../storage/ports/project-repository.js';
import { warning } from '../../logger.js';

/** Зависимости прогрева (подмножество `deps` приложения). */
export interface McpWarmupDeps {
  mcpManager: McpManager;
  /** Реестр MCP: instance-дефолты (`enabledByDefault`). */
  mcpRegistryStore: { toDefaultServers(): Promise<string[]> };
  /** Проекты: их `mcp.defaultOn` (дефолт для сессий проекта). */
  projectStore?: Pick<ProjectRepository, 'list'>;
  toolRegistry: ToolRegistry;
}

/**
 * Имена серверов для прогрева: instance-дефолты реестра + проектные
 * `defaultOn`, отфильтрованные по мастер-флагу и наличию в конфиге менеджера.
 */
export async function collectWarmupMcpServerNames(
  deps: Pick<McpWarmupDeps, 'mcpManager' | 'mcpRegistryStore' | 'projectStore'>,
): Promise<string[]> {
  const names = new Set<string>();
  try {
    for (const name of await deps.mcpRegistryStore.toDefaultServers()) names.add(name);
  } catch (err) {
    warning('MCP', `Прогрев: не удалось прочитать дефолты реестра MCP: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (deps.projectStore) {
    try {
      const projects = await deps.projectStore.list();
      for (const project of projects) {
        for (const name of project.mcp?.defaultOn ?? []) names.add(name);
      }
    } catch (err) {
      warning('MCP', `Прогрев: не удалось прочитать проекты: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const { mcpManager } = deps;
  return [...names].filter(
    (name) => mcpManager.isServerConfigured(name) && mcpManager.isServerSystemEnabled(name),
  );
}

/**
 * Подключить серверы, включённые по умолчанию (best-effort, не бросает).
 * Возвращает имена, которые пытались подключить (для логов/тестов).
 */
export async function warmupMcpServers(deps: McpWarmupDeps): Promise<string[]> {
  try {
    const names = await collectWarmupMcpServerNames(deps);
    if (names.length === 0) return [];
    await deps.mcpManager.ensureToolsLoaded(names, deps.toolRegistry);
    return names;
  } catch (err) {
    warning('MCP', `Прогрев MCP-серверов при старте не удался: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Подключить конкретные серверы (например, только что включённые в сессии или
 * проекте) — best-effort; системно выключенные и не сконфигурированные
 * пропускаются.
 */
export async function connectMcpServers(deps: McpWarmupDeps, names: readonly string[]): Promise<void> {
  try {
    const targets = [...new Set(names)].filter(
      (name) => deps.mcpManager.isServerConfigured(name) && deps.mcpManager.isServerSystemEnabled(name),
    );
    if (targets.length === 0) return;
    await deps.mcpManager.ensureToolsLoaded(targets, deps.toolRegistry);
  } catch (err) {
    warning('MCP', `Подключение MCP-серверов не удалось: ${err instanceof Error ? err.message : String(err)}`);
  }
}
