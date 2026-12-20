import { ToolCapability, type ToolSource } from '@itphx/synth-shared';

/**
 * ADR-029: соответствие групп permissions → конкретные имена тулов.
 * Секция `read` применяется к read_file/list_directory/glob, `edit` — к
 * write_file/edit_file/create_directory/delete_file и т.п.
 * Группы можно указывать короткими именами (read/edit/shell/...) или
 * capability-именами из ToolCapability (file_read/file_write/...).
 */

// ADR-115: `attach_workspace_file` читает файл проекта (запись — только в
// blob-хранилище вложений), поэтому его группа — как у файловых read-тулов.
// `list_models` — каталог моделей инстанса (только чтение, ADR-115), тоже `read`.
// `send_attachment` тоже только читает файл проекта (байты уходят в blob и в
// вложение ответа, workspace не мутируется) — группа `read`.
const READ_TOOLS = [
  'read_file',
  'list_directory',
  'glob',
  'attach_workspace_file',
  'list_models',
  'send_attachment',
];
const WRITE_TOOLS = ['write_file', 'edit_file', 'create_directory', 'delete_file', 'save_attachment', 'patch'];
// ADR-076: `ssh_keys_list` — метаданные SSH-ключей инстанса. Группа `git_read`
// (capability `git_read`, как у остальных читающих git-тулов), поэтому в
// plan-режиме тул разрешён; к рабочему каталогу проекта он не привязан
// (`isWorkspaceDependentTool` в `availability.ts`).
const GIT_READ_TOOLS = ['git_status', 'git_diff', 'git_log', 'git_branch_list', 'git_show', 'git_blame', 'git_worktree_list', 'ssh_keys_list'];
const GIT_WRITE_TOOLS = [
  'git_commit',
  'git_push',
  'git_pull',
  'git_checkout',
  'git_stash',
  'project_repo_clone',
  'project_repo_init',
  'project_repo_fetch',
  // ADR-114: мутации инвентаря git-worktree (создание/удаление/prune) —
  // группа `git_write`, поэтому plan-режим их блокирует (ADR-029/ADR-025).
  'git_worktree_create',
  'git_worktree_remove',
  'git_worktree_prune',
];
const GIT_TOOLS = [...GIT_READ_TOOLS, ...GIT_WRITE_TOOLS];
const RUNTIME_TOOLS = [
  'classify_conversation',
  'read_session_reference',
  'get_project_info',
  'list_repos',
  // Режим предъявления тулов `search`: поиск и загрузка deferred-тулов.
  'tool_search',
  // Проекты/сессии для агента (list/get/rename): метаданные, не файловая
  // система — группа runtime, поэтому доступны и в plan-режиме.
  'list_projects',
  'get_project',
  'list_sessions',
  'get_session_info',
  'session_rename',
  'plan_enter',
  'plan_exit',
  'todo_write',
  'todo_list',
  'todo_add',
  'todo_update',
  'todo_delete',
  'project_create',
  'project_attach',
  'project_update',
  'project_workspace_set',
  'project_repo_add',
  'project_repo_remove',
  'project_log_write',
  'project_log_read',
  'project_invariants_read',
  'project_invariants_write',
  'project_invariants_add',
  'project_invariants_update',
  'project_invariants_remove',
];

/**
 * ADR-101: тулы пайплайнов проекта (спецификация, версии, прогоны, шаблоны).
 *
 * Отдельные группы read/write — чтобы правило permission-слоя могло разделить
 * чтение и мутацию (ADR-029). Имена тулов — единственный источник истины для
 * блокировки в plan-режиме (`isPlanBlockedTool`, `permission/evaluator.ts`).
 */
export const PIPELINE_READ_TOOLS = [
  'pipeline_list',
  'pipeline_get',
  'pipeline_run_status',
  'pipeline_run_list',
  'pipeline_templates',
];

export const PIPELINE_WRITE_TOOLS = [
  'pipeline_save',
  'pipeline_publish',
  'pipeline_delete',
  'pipeline_run',
  'pipeline_run_resume',
  'pipeline_run_cancel',
  'pipeline_instantiate',
];

/**
 * ADR-051: тулы расписаний планировщика.
 *
 * Фундамент заложен вместе с capability `schedule`; сами тулы — следующий
 * этап (Stage C), но группа и список имён нужны уже сейчас: правила
 * permission-слоя и блокировка в plan-режиме не должны «появиться» позже
 * отдельным изменением.
 */
export const SCHEDULE_READ_TOOLS = ['schedule_list', 'schedule_get', 'schedule_jobs'];

export const SCHEDULE_WRITE_TOOLS = ['schedule_save', 'schedule_delete', 'schedule_run'];

/**
 * Этап 1 roadmap 0.13 (блок 3): тул `question` — вопрос пользователю посреди
 * хода.
 *
 * Отдельная группа (как `pipeline`/`schedule`): вопрос — доменный ресурс
 * (персистентная запись вопроса), а не примитив ядра. Ключ группы совпадает со
 * значением capability `question`, поэтому правило `permission.rules.question`
 * работает и по имени встроенного тула, и по capability плагинного тула.
 */
export const QUESTION_TOOLS = ['question'];

/**
 * Этап 1 roadmap 0.13 (блок 16): реестр фоновых прогонов (ADR-111/PROP-097).
 *
 * Отдельная группа (как `pipeline`/`schedule`/`question`): реестр фоновой
 * работы — доменный ресурс (персистентные записи прогонов + логи), а не
 * примитив ядра. Ключ группы совпадает со значением capability `process`,
 * поэтому правило `permission.rules.process` работает и по именам встроенных
 * тулов, и по capability плагинного тула.
 *
 * Группа `process` — чтение **и управление**: `process_list`/`process_logs` в
 * plan-режиме разрешены, `process_stop`/`process_delete` — заблокированы
 * (`isPlanBlockedTool`).
 */
export const PROCESS_TOOLS = ['process_list', 'process_logs', 'process_stop', 'process_delete'];

/**
 * PROP-124 §4/§9: адресные ssh-тулы (`ssh_exec` и дальше `ssh_copy`/
 * `ssh_tunnel`) — отдельная группа, как `pipeline`/`schedule`/`process`.
 *
 * Ключ группы совпадает со значением capability `ssh`, поэтому правило
 * `permission.rules.ssh` работает и по именам встроенных тулов, и по
 * capability плагинного тула. В plan-режиме группа блокируется целиком
 * (`isPlanBlockedTool`, `evaluator.ts`): план ничего не выполняет, а адресный
 * SSH — выполнение на удалённом хосте.
 */
export const SSH_TOOLS = ['ssh_exec', 'ssh_copy', 'ssh_tunnel'];

/**
 * Workstream A1: read-only инстанс/MCP — `synth_info`, `synth_mcp_list`,
 * `synth_mcp_test`.
 *
 * Отдельная группа, как `pipeline`/`schedule`/`process`/`models`: инстанс и его
 * MCP-реестр — доменный ресурс. Ключ группы совпадает со значением capability
 * `instance`, поэтому правило `permission.rules.instance` работает и по именам
 * встроенных тулов, и по capability плагинного тула.
 *
 * Write-тулы (`synth_mcp_add`/`update`/`remove`) — следующий шаг; список
 * `INSTANCE_WRITE_TOOLS` заведён заранее как шов блокировки в plan-режиме
 * (`isPlanBlockedTool`).
 */
export const INSTANCE_READ_TOOLS = [
  'synth_info',
  'synth_mcp_list',
  'synth_mcp_test',
  // ADR-091/ADR-092: обслуживание инстанса — чтения (статус, doctor, архивы,
  // журнал). В plan-режиме разрешены: план ничего не меняет.
  'synth_maintenance_status',
  'synth_maintenance_doctor',
  'synth_backup_list',
  'synth_maintenance_audit',
];
export const INSTANCE_WRITE_TOOLS = [
  'synth_mcp_add',
  'synth_mcp_update',
  'synth_mcp_remove',
  'synth_mcp_enable',
  'synth_mcp_reconnect',
  // ADR-091/ADR-092: мутации обслуживания инстанса (архив, запрос на
  // восстановление, graceful рестарт) — запись в операционные каталоги и
  // жизненный цикл процесса: в plan-режиме блокируются (`isPlanBlockedTool`).
  'synth_backup_create',
  'synth_restore_request',
  'synth_restore_cancel',
  'synth_restart_request',
];
export const INSTANCE_TOOLS = [...INSTANCE_READ_TOOLS, ...INSTANCE_WRITE_TOOLS];

/**
 * Самообслуживание реестра агентов из чата: `synth_agent_*`.
 *
 * Отдельная группа, как `instance`/`terminal`/`script`: реестр агентов —
 * доменный ресурс инстанса (JSON-записи агентов + ролевые файлы), а не
 * примитив ядра. Ключ группы совпадает со значением capability `agents`,
 * поэтому правило `permission.rules.agents` работает и по именам встроенных
 * тулов, и по capability плагинного тула.
 *
 * Чтение (`synth_agent_list`/`synth_agent_get`) в plan-режиме **разрешено**,
 * мутации (`synth_agent_save`/`delete`/`enable`/`import`) — заблокированы
 * (`isPlanBlockedTool`, `evaluator.ts`): план ничего не меняет.
 */
export const AGENTS_READ_TOOLS = ['synth_agent_list', 'synth_agent_get'];
export const AGENTS_WRITE_TOOLS = [
  'synth_agent_save',
  'synth_agent_delete',
  'synth_agent_enable',
  'synth_agent_import',
];
export const AGENTS_TOOLS = [...AGENTS_READ_TOOLS, ...AGENTS_WRITE_TOOLS];

/**
 * Инстансный обзор и управление сессиями (ADR-092): `synth_sessions_active`,
 * `synth_session_stop`, `synth_session_resume`.
 *
 * Отдельная группа, как `instance`/`agents`/`process`: сессии инстанса —
 * доменный ресурс (метаданные сессий, очередь, фоновые прогоны, терминалы), а
 * не примитив ядра. Ключ группы совпадает со значением capability `sessions`,
 * поэтому правило `permission.rules.sessions` работает и по именам встроенных
 * тулов, и по capability плагинного тула.
 *
 * Чтение (`synth_sessions_active`) в plan-режиме **разрешено** (снимок нужен для
 * планирования остановки), записи (`synth_session_stop`/`synth_session_resume`)
 * — заблокированы (`isPlanBlockedTool`, `evaluator.ts`).
 */
export const SESSIONS_READ_TOOLS = ['synth_sessions_active'];
export const SESSIONS_WRITE_TOOLS = ['synth_session_stop', 'synth_session_resume'];
export const SESSIONS_TOOLS = [...SESSIONS_READ_TOOLS, ...SESSIONS_WRITE_TOOLS];

/**
 * Диагностика сессии — только чтение: `synth_session_inspect`,
 * `synth_permission_journal`, `synth_session_pending`, `synth_session_history`.
 *
 * Отдельная группа, а не расширение `sessions`: `sessions` отвечает на вопрос
 * «кто работает и останови его», эта — «почему спросило / почему отказало».
 * Ключ группы совпадает со значением capability `diagnostics`, поэтому правило
 * `permission.rules.diagnostics` работает и по именам встроенных тулов, и по
 * capability плагинного тула (как `instance`/`agents`/`sessions`).
 *
 * Список **только read**: в plan-режиме группа разрешена целиком — write-списка
 * у неё нет, поэтому в `isPlanBlockedTool` она не попадает (запись из этих
 * тулов невозможна по конструкции: они читают хранилище и не мутируют его).
 */
export const DIAGNOSTICS_TOOLS = [
  'synth_session_inspect',
  'synth_permission_journal',
  'synth_session_pending',
  'synth_session_history',
  'synth_session_debug',
  'synth_search',
];

/**
 * ADR-151: секреты vault из чата — `synth_secret_list`/`synth_secret_get`/
 * `synth_secret_refs` (чтение метаданных и ссылок) и `synth_secret_create`/
 * `synth_secret_update`/`synth_secret_rotate`/`synth_secret_delete` (мутации).
 *
 * Отдельная группа, как `instance`/`agents`/`sessions`: vault — доменный ресурс
 * (записи с материалом + журнал), а не примитив ядра. Ключ группы совпадает
 * со значением capability `secrets`, поэтому правило `permission.rules.secrets`
 * работает и по именам встроенных тулов, и по capability плагинного тула.
 *
 * Чтения в plan-режиме **разрешены** (планирование часто требует знать, какие
 * записи есть и кто на них ссылается), мутации — заблокированы
 * (`isPlanBlockedTool`, `evaluator.ts`): план ничего не меняет.
 */
export const SECRETS_READ_TOOLS = ['synth_secret_list', 'synth_secret_get', 'synth_secret_refs'];
export const SECRETS_WRITE_TOOLS = [
  'synth_secret_create',
  'synth_secret_update',
  'synth_secret_rotate',
  'synth_secret_revoke',
  'synth_secret_restore',
  'synth_secret_delete',
];
export const SECRETS_TOOLS = [...SECRETS_READ_TOOLS, ...SECRETS_WRITE_TOOLS];

/**
 * ADR-039: операционный список задач сессии (`session.todos`, не `project.plan`).
 *
 * Имена **уже** входят в `RUNTIME_TOOLS` — группа `runtime` продолжает их
 * матчить (тул попадает в обе группы, `getToolGroups`), поэтому правило
 * `permission.rules.runtime` действует как прежде. Отдельная группа `todo`
 * нужна, чтобы админ/пользователь мог отключать именно список задач
 * (`permission.rules.todo`), не выключая остальные примитивы ядра.
 *
 * Capability `todo` — **в дополнение** к `runtime` (совместимость с
 * существующими агентами): у встроенных агентов она есть, кроме `title`.
 */
export const TODO_TOOLS = ['todo_write', 'todo_list', 'todo_add', 'todo_update', 'todo_delete'];

/**
 * PROP-132 (Ф5): тулы интерактивных терминалов.
 *
 * Отдельная группа, как `pipeline`/`schedule`/`process`/`ssh`: терминал —
 * доменный ресурс инстанса (реестр живых терминалов в памяти процесса + PTY
 * на точке исполнения), а не примитив ядра. Ключ группы совпадает со
 * значением capability `terminal`, поэтому правило
 * `permission.rules.terminal` работает и по именам встроенных тулов, и по
 * capability плагинного тула.
 *
 * Чтение (`terminal_list`/`terminal_read`/`terminal_snapshot`) в plan-режиме
 * **разрешено**, мутации (`terminal_open`/`terminal_write`/`terminal_signal`/
 * `terminal_close`) — заблокированы (`isPlanBlockedTool`, `evaluator.ts`): план
 * ничего не исполняет.
 */
export const TERMINAL_TOOLS = [
  'terminal_list',
  'terminal_open',
  'terminal_read',
  'terminal_snapshot',
  'terminal_write',
  'terminal_signal',
  'terminal_close',
  'terminal_run',
];

/**
 * ADR-126 §5: тулы реестра скриптов проекта (`!`-запуск).
 *
 * Отдельная группа, как `pipeline`/`schedule`/`process`/`terminal`: скрипт —
 * объявленный проектный артефакт, а не примитив ядра. Ключ группы совпадает
 * со значением capability `script`... то есть с **именем правила**
 * `permission.rules.script` — per-script правило (allow/deny/ask + glob по
 * имени скрипта), как `permission.rules.skill` у скиллов.
 *
 * Чтение (`script_list`) в plan-режиме **разрешено**, запуск (`script_run`) —
 * заблокирован (`isPlanBlockedTool`, `evaluator.ts`): план ничего не
 * исполняет.
 */
export const SCRIPT_TOOLS = ['script_list', 'script_run'];

/**
 * Режим предъявления тулов `search`: always-on набор по capability.
 *
 * Эти тулы остаются в `tools` в режиме `search` (их схемы всегда в запросе),
 * остальные (deferred) скрываются до загрузки через `tool_search`.
 */
export const ALWAYS_ON_TOOL_CAPABILITIES: ReadonlySet<string> = new Set([
  ToolCapability.FILE_READ,
  ToolCapability.FILE_WRITE,
  ToolCapability.SEARCH,
  ToolCapability.SHELL,
  ToolCapability.TASK,
  ToolCapability.QUESTION,
  ToolCapability.TODO,
  ToolCapability.RUNTIME,
]);

/** Тул входит в always-on набор (по capability) — остаётся в `tools` в `search`. */
export function isAlwaysOnTool(tool: { capabilities?: readonly string[] }): boolean {
  return (tool.capabilities ?? []).some((capability) =>
    ALWAYS_ON_TOOL_CAPABILITIES.has(capability),
  );
}

/** Все тулы пайплайнов (read + write). */
export const PIPELINE_TOOLS = [...PIPELINE_READ_TOOLS, ...PIPELINE_WRITE_TOOLS];
/** Все тулы расписаний (read + write). */
export const SCHEDULE_TOOLS = [...SCHEDULE_READ_TOOLS, ...SCHEDULE_WRITE_TOOLS];

export const PERMISSION_GROUPS: Record<string, string[]> = {
  read: READ_TOOLS,
  edit: WRITE_TOOLS,
  shell: ['execute_shell', 'sandbox_exec'],
  search: ['grep_files', 'glob'],
  web: [
    'web_fetch',
    'web_search',
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_type',
    'browser_press',
    'browser_wait',
    'browser_screenshot',
    'browser_close',
  ],
  git: GIT_TOOLS,
  task: ['task'],
  mcp: [],
  plugin: [],
  runtime: RUNTIME_TOOLS,
  user: ['profile_update'],
  // ADR-107: память — capability тулов плагина памяти; группа пустая (имён
  // встроенных тулов нет), матчится по capability `memory` у плагинного тула.
  memory: [],
  // ADR-101: пайплайны проекта (спецификация/прогоны/шаблоны). Ключ группы
  // совпадает со значением capability `pipeline` — поэтому правило
  // `permission.rules.pipeline` работает и по именам встроенных тулов, и по
  // capability плагинного тула (как `runtime`/`mcp`).
  pipeline: PIPELINE_TOOLS,
  // ADR-051: расписания планировщика (ключ совпадает с capability `schedule`).
  schedule: SCHEDULE_TOOLS,
  // Этап 1 roadmap 0.13 (блок 3): вопрос пользователю (ключ совпадает с
  // capability `question`).
  question: QUESTION_TOOLS,
  // Этап 1 roadmap 0.13 (блок 16): реестр фоновых прогонов (ключ совпадает с
  // capability `process`).
  process: PROCESS_TOOLS,
  // PROP-124 §4/§9: адресные ssh-тулы (ключ совпадает с capability `ssh`).
  ssh: SSH_TOOLS,
  // Workstream A1: read-only инстанс/MCP (ключ совпадает с capability `instance`).
  instance: INSTANCE_TOOLS,
  // Самообслуживание реестра агентов (ключ совпадает с capability `agents`).
  agents: AGENTS_TOOLS,
  // ADR-092: сессии инстанса — обзор и управление (ключ совпадает с
  // capability `sessions`).
  sessions: SESSIONS_TOOLS,
  // Диагностика сессии — только чтение (ключ совпадает с capability
  // `diagnostics`). Записи у группы нет: в plan-режиме разрешена целиком.
  diagnostics: DIAGNOSTICS_TOOLS,
  // ADR-151: секреты vault (ключ совпадает с capability `secrets`).
  secrets: SECRETS_TOOLS,
  // ADR-039: список задач сессии (ключ совпадает с capability `todo`).
  // Имена дублируются в `runtime` намеренно: тул принадлежит обеим группам.
  todo: TODO_TOOLS,
  // PROP-132 (Ф5): интерактивные терминалы (ключ совпадает с capability `terminal`).
  terminal: TERMINAL_TOOLS,
  // ADR-126 §5: скрипты проекта (`!`-запуск). Ключ группы совпадает с именем
  // per-script правила `permission.rules.script` (как `skill`/`command`).
  script: SCRIPT_TOOLS,
  [ToolCapability.FILE_READ]: READ_TOOLS,
  [ToolCapability.FILE_WRITE]: WRITE_TOOLS,
  [ToolCapability.GIT_READ]: GIT_READ_TOOLS,
  [ToolCapability.GIT_WRITE]: GIT_WRITE_TOOLS,
};

/**
 * Порядок проверки групповых правил (первая сработавшая группа побеждает).
 *
 * Группы `pipeline`/`schedule`/`ssh` стоят **в конце**: их наборы имён не
 * пересекаются с прочими группами, поэтому порядок не меняет разрешение
 * существующих правил — а новые группы не сдвигают порядок проверки старых.
 */
export const PERMISSION_GROUP_ORDER: string[] = [
  'read',
  'edit',
  'shell',
  'search',
  'web',
  'git',
  'task',
  'mcp',
  'plugin',
  'runtime',
  'user',
  'memory',
  ToolCapability.FILE_READ,
  ToolCapability.FILE_WRITE,
  ToolCapability.GIT_READ,
  ToolCapability.GIT_WRITE,
  'pipeline',
  'schedule',
  'question',
  'process',
  'ssh',
  'todo',
  'instance',
  'terminal',
  'script',
  'agents',
  // ADR-092: сессии инстанса — замыкает порядок (набор имён не пересекается
  // с прочими группами).
  'sessions',
  // ADR-151: секреты vault — перед `diagnostics` (набор имён не пересекается с
  // прочими группами); `diagnostics` остаётся замыкающей группой порядка.
  'secrets',
  // Диагностика сессии — в конце (набор имён не пересекается с прочими
  // группами), чтобы новая группа не сдвигала порядок проверки старых.
  'diagnostics',
];

/** Имена параметров тулов, которые являются путями к файлам/директориям. */
export const TOOL_PATH_PARAMS: Record<string, string[]> = {
  read_file: ['file_path'],
  // ADR-115: путь к файлу из workspace — file-паттерны правил (`read`/
  // `external_directory`) применяются к привязке вложения так же, как к чтению.
  attach_workspace_file: ['path'],
  // ADR-115: путь к файлу, отправляемому в ответ, — file-паттерны правил
  // (`read`/`external_directory`) применяются так же, как к чтению.
  send_attachment: ['path'],
  // ADR-115: выгрузка вложения в workspace — путь назначения участвует в
  // file-паттернах (`edit`/`external_directory`), как у записи файлов.
  save_attachment: ['path'],
  list_directory: ['path'],
  glob: ['path'],
  write_file: ['file_path'],
  edit_file: ['file_path'],
  delete_file: ['file_path'],
  create_directory: ['path'],
  execute_shell: ['cwd'],
  // PROP-135 слайс 5a: `cwd` песочного запуска — путь внутри периметра
  // сессии: правила `external_directory`/`protected_paths` применяются к нему
  // так же, как к `execute_shell` (внешний `cwd` — вопрос пользователю).
  sandbox_exec: ['cwd'],
  grep_files: ['path'],
  // PROP-124 §4b: локальный путь адресного ssh-тула передачи файлов — путь
  // файла проекта: правила `external_directory`/`protected_paths` применяются к
  // нему так же, как к путям файловых тулов (передача наружу — тоже вынос
  // данных). Путь `remote` (на другом хосте) локальным путём **не** является и
  // в проверку не попадает.
  ssh_copy: ['local'],
  git_status: ['path'],
  git_diff: ['path'],
  git_log: ['path'],
  git_commit: ['path'],
  git_push: ['path'],
  git_pull: ['path'],
  git_checkout: ['path'],
  git_branch_list: ['path'],
  git_show: ['path'],
  git_blame: ['path'],
  git_stash: ['path'],
};

/**
 * Пути одной правки `patch`.
 *
 * У `update`/`add`/`delete` путь лежит в `file_path`, у `rename` — в `from`
 * и `to` (оба участвуют в правилах: внешний доступ, `protected_paths`,
 * периметр цели). Правка без `op` — это `update` (обратная совместимость).
 */
function patchEditPaths(edit: unknown): string[] {
  if (!edit || typeof edit !== 'object') return [];
  const record = edit as { op?: unknown; file_path?: unknown; from?: unknown; to?: unknown };
  const op = typeof record.op === 'string' ? record.op : 'update';
  const names = op === 'rename' ? ['from', 'to'] : ['file_path'];
  const result: string[] = [];
  for (const name of names) {
    const value = record[name as 'file_path' | 'from' | 'to'];
    if (typeof value === 'string' && value.trim() !== '') result.push(value);
  }
  return result;
}

/**
 * Сырые файловые параметры тула (до `resolvePath`).
 *
 * Обычный случай — плоская карта `TOOL_PATH_PARAMS`. Особый случай — тул
 * `patch`: пути лежат во вложенном массиве `edits[]` (`file_path` либо
 * `from`/`to` у переименования), поэтому плоская карта их не описывает.
 * Ветка нужна, чтобы файловые паттерны правил, `external_directory`,
 * `protected_paths`, Authority-слой и матрица доверия работали для `patch`
 * так же, как для `write_file`/`edit_file`.
 *
 * Функция живёт здесь, а не в `evaluator.ts`: её используют и permission-слой,
 * и Authority-слой (`authority/target.ts`), и trust (`security/trust.ts`), а
 * `groups.ts` не импортирует движок — цикла зависимостей нет.
 */
export function extractPathParams(
  toolName: string,
  params: Record<string, unknown>,
): string[] {
  if (toolName === 'patch') {
    const edits = params.edits;
    if (!Array.isArray(edits)) return [];
    const result: string[] = [];
    for (const edit of edits) {
      result.push(...patchEditPaths(edit));
    }
    return result;
  }
  const paramNames = TOOL_PATH_PARAMS[toolName];
  if (!paramNames || paramNames.length === 0) return [];
  const result: string[] = [];
  for (const name of paramNames) {
    const value = params[name];
    if (typeof value === 'string' && value.trim() !== '') {
      result.push(value);
    }
  }
  return result;
}

/** Группы, к которым принадлежит тул (по имени и по capabilities). */
export function getToolGroups(
  toolName: string,
  capabilities?: readonly string[],
  /**
   * Источник тула (`ToolDefinition.source`, ADR-071 §2.1 + ADR-090). Не задан — считается встроенным.
   *
   * Нужен для групп, которые **не выражаются** именем или capability:
   * MCP-инструменты матчатся по capability `mcp`, а инструменты плагинов —
   * по источнику `plugin` (у них свои, содержательные capabilities вроде
   * `file_read`, и группа `plugin` должна срабатывать поверх них).
   */
  source?: ToolSource,
): string[] {
  const result: string[] = [];
  for (const group of PERMISSION_GROUP_ORDER) {
    const tools = PERMISSION_GROUPS[group];
    if (!tools) continue;
    if (tools.includes(toolName)) {
      result.push(group);
      continue;
    }
    // Динамические MCP-инструменты не имеют фиксированного имени — матчим по capability
    if (group === 'mcp' && capabilities?.includes(ToolCapability.MCP)) {
      result.push(group);
      continue;
    }
    // Инструменты плагинов (ADR-090, Ф3в): группа по источнику, а не по
    // capability — плагин не может «выписаться» из правила `plugin`.
    if (group === 'plugin' && source === 'plugin') {
      result.push(group);
      continue;
    }
    // Capability-имена групп можно матчить напрямую по capabilities тула
    if (capabilities?.includes(group)) {
      result.push(group);
    }
  }
  return result;
}

/** Есть ли у тула файловые параметры (read/edit/external_directory имеют смысл). */
export function isFileTool(toolName: string): boolean {
  // `patch` несёт пути во вложенном `edits[]` — плоской карты TOOL_PATH_PARAMS нет.
  if (toolName === 'patch') return true;
  return (TOOL_PATH_PARAMS[toolName]?.length ?? 0) > 0;
}
