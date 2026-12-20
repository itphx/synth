/**
 * ADR-155 (аддендум): перепись стратегий восстановления встроенных тулов.
 *
 * У каждого встроенного тула объявлена стратегия восстановления открытого
 * вызова после сбоя (`ToolDefinition.recovery`), и `turn-repair` применяет её:
 *
 *  - `replay` — вызов безопасно переисполнить (read-only: результат либо тот же,
 *    либо свежий валидный);
 *  - `tombstone` — повтор опасен (побочные эффекты): пишется tombstone-результат,
 *    агент сам решает, повторять ли вызов.
 *
 * ## Почему ревью-гейт по явному списку, а не эвристика по `capabilities`
 *
 * Выводить стратегию из `capabilities` нельзя: capability — это **группа прав**,
 * а не свойство идемпотентности. В одной группе лежат read-only и мутирующие
 * тулы: `git_status` и `git_commit` (`git_read`/`git_write` — ещё повезло),
 * `todo_write` и `todo_add` (оба `todo`), `script_list` и `script_run` (оба
 * `shell`), `terminal_list` и `terminal_write` (оба `terminal`). Эвристика
 * «replay-тул не имеет capability с побочными эффектами» падала на
 * `script_list: shell` — тул read-only, но лежит в группе прав `shell`.
 *
 * Поэтому гейт — **явный список** `REPLAY_TOOLS`: он фиксирует решение человека
 * по каждому тулу, и любое расхождение с кодом (в обе стороны) валит тест.
 *
 * ## Что проверяется
 *
 *  1. каждый тул из `ALL_BUILTIN_TOOLS` объявил `recovery` (падение — с именем);
 *  2. значение — только `'replay' | 'tombstone'`;
 *  3. `replay` объявлен **ровно** у тулов из `REPLAY_TOOLS` (в обе стороны:
 *     новый replay-тул требует правки списка, снятый — тоже);
 *  4. тулы с доменным резолвером (`task`, `question`) объявляют `tombstone`;
 *  5. каталог стратегий (`tools/recovery.ts`) наполнен — шов восстановления
 *     видит стратегию каждого тула (иначе он молча писал бы прежний текст).
 *
 * MCP- и плагинные тулы переписью не покрыты осознанно: их `recovery` не
 * объявляется (шов восстановления трактует их как неизвестные — fail-safe).
 */
import { describe, it, expect } from 'vitest';
import { ALL_BUILTIN_TOOLS } from './index.js';
import { builtinToolRecovery } from './recovery.js';

/**
 * Тулы с **доменным резолвером** (ADR-155 п. 4/5): их открытый вызов закрывает
 * резолвер, а не tombstone.
 *
 * - `task` — ребёнок по durable-связке `Session.parentCallId`
 *   (`resumeOpenTaskCalls` → `resumeChild`);
 * - `question` — запись вопроса (резолвер ожидающего подтверждения).
 *
 * Оба объявляют `tombstone` **осознанно**: tombstone — страховка на случай
 * недоступного резолвера, а не основной путь. Не «починить» их на `replay`:
 * повтор `task` создал бы второго ребёнка, повтор `question` — второй вопрос.
 */
const RESOLVER_TOOLS: readonly string[] = ['task', 'question'];

/**
 * Полный список тулов со стратегией `replay` (read-only либо идемпотентная
 * замена состояния). Любое изменение списка — предмет ревью: добавление
 * replay-тула означает, что его повтор безопасен.
 */
const REPLAY_TOOLS: readonly string[] = [
  // fs-чтение
  'read_file',
  'list_directory',
  'glob',
  'grep_files',
  // git-чтение
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_blame',
  'git_branch_list',
  'git_worktree_list',
  // web
  'web_fetch',
  'web_search',
  // проекты/сессии (чтение)
  'get_project_info',
  'list_repos',
  'list_projects',
  'get_project',
  'list_sessions',
  'get_session_info',
  'read_session_reference',
  'list_models',
  // synth read-only
  'synth_info',
  'synth_mcp_list',
  'synth_mcp_test',
  'synth_agent_list',
  'synth_agent_get',
  'synth_sessions_active',
  'synth_session_inspect',
  'synth_permission_journal',
  'synth_session_pending',
  'synth_session_history',
  'synth_session_debug',
  'synth_search',
  'synth_secret_list',
  'synth_secret_get',
  'synth_secret_refs',
  'synth_maintenance_status',
  'synth_maintenance_doctor',
  'synth_maintenance_audit',
  'synth_backup_list',
  // план/todo/журнал (чтение) + идемпотентная замена списка задач
  'plan_read',
  'plan_list',
  'todo_list',
  'todo_write',
  'project_log_read',
  'project_invariants_read',
  // процессы/терминалы (чтение)
  'process_list',
  'process_logs',
  'terminal_list',
  'terminal_read',
  'terminal_snapshot',
  // пайплайны/расписания (чтение)
  'pipeline_list',
  'pipeline_get',
  'pipeline_run_list',
  'pipeline_run_status',
  'pipeline_templates',
  'schedule_list',
  'schedule_get',
  'schedule_jobs',
  // прочее без побочных эффектов
  'skill',
  'classify_conversation',
  'ssh_keys_list',
  'script_list',
  // browser read-only
  'browser_snapshot',
  'browser_screenshot',
  'browser_wait',
];

const byName = new Map(ALL_BUILTIN_TOOLS.map((tool) => [tool.name, tool]));

describe('ADR-155: стратегия восстановления встроенных тулов', () => {
  it('каждый встроенный тул явно объявил recovery', () => {
    const missing = ALL_BUILTIN_TOOLS.filter((tool) => tool.recovery === undefined).map(
      (tool) => tool.name,
    );
    expect(missing, `тулы без объявленного recovery: ${missing.join(', ')}`).toEqual([]);
  });

  it('значение recovery — только replay | tombstone', () => {
    const invalid = ALL_BUILTIN_TOOLS.filter(
      (tool) =>
        tool.recovery !== undefined && tool.recovery !== 'replay' && tool.recovery !== 'tombstone',
    ).map((tool) => `${tool.name}: ${String(tool.recovery)}`);
    expect(invalid, `недопустимое значение recovery: ${invalid.join(', ')}`).toEqual([]);
  });

  it('replay объявлен ровно у тулов из REPLAY_TOOLS (ревью-гейт)', () => {
    const actual = ALL_BUILTIN_TOOLS.filter((tool) => tool.recovery === 'replay')
      .map((tool) => tool.name)
      .sort();
    const expected = [...REPLAY_TOOLS].sort();
    // Расхождение в любую сторону — повод для ревью:
    //  - новый replay-тул: «повтор безопасен» никто не проверил;
    //  - тул из списка объявил tombstone: решение в коде и в тесте разошлось.
    expect(actual, 'список replay-тулов разошёлся с REPLAY_TOOLS').toEqual(expected);
  });

  it('тулы с доменным резолвером объявляют tombstone (их закрывает резолвер)', () => {
    for (const name of RESOLVER_TOOLS) {
      const tool = byName.get(name);
      expect(tool, `тул ${name} исчез из реестра — обнови список резолверов`).toBeDefined();
      expect(tool?.recovery, `${name}: tombstone — страховка, основной путь — резолвер`).toBe(
        'tombstone',
      );
    }
  });

  it('каталог стратегий наполнен: шов восстановления видит каждый тул', () => {
    // `tools/index.ts` наполняет каталог при инициализации модуля (композиционный
    // корень). Если наполнение отвалится, `turn-repair` молча писал бы прежний
    // текст для всех тулов — этот тест ловит именно такую регрессию.
    const mismatches = ALL_BUILTIN_TOOLS.filter(
      (tool) => builtinToolRecovery(tool.name) !== tool.recovery,
    ).map((tool) => `${tool.name}: ${String(builtinToolRecovery(tool.name))} ≠ ${String(tool.recovery)}`);
    expect(mismatches, `каталог стратегий не совпал с определениями: ${mismatches.join(', ')}`).toEqual(
      [],
    );
  });

  it('тул вне каталога встроенных — стратегия неизвестна (fail-safe)', () => {
    expect(builtinToolRecovery('mcp_unknown_tool')).toBeUndefined();
    expect(builtinToolRecovery('')).toBeUndefined();
  });
});
