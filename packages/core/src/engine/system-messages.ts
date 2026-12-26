/**
 * SystemMessages — словарь системных сообщений ядра (i18n ядра).
 *
 * Схема «LLM = один язык / UI = локализация»:
 *  - LLM-канал: все системные тексты (tool_result, assistant-фоллбеки,
 *    INFO-сообщения) — на английском, через t(key, params).
 *  - UI-канал: вместе с текстом наружу отдаётся metadata.i18n =
 *    { key, params } — UI рендерит перевод по ключу (formatMessage),
 *    fallback — на content (en).
 *
 * Плейсхолдеры — `{param}`, совместимы с formatMessage на UI.
 * Словарь — типобезопасный TS-объект (без файлового I/O).
 * Ключи — стабильные en-like идентификаторы с группировкой по префиксам:
 *   session.*, task.*, tool.*, fs.*, plan.*, todo.*, project.*, permission.*,
 *   shellguard.*, protectedpaths.*, security.*, gateway.*, router.*, qc.*, micro.*
 */
import { ENGINE_MESSAGE_KEYS, type EngineMessageKey } from '@itphx/synth-shared/i18n';
import type { MessageI18n } from '@itphx/synth-shared';

export const ENGINE_MESSAGE_KEYS_REGISTRY = ENGINE_MESSAGE_KEYS;

export const SYSTEM_MESSAGES = {
  // --- Сессия: статусы, заголовки, ссылки ---
  'session.max_iterations': '(tool iteration limit reached)',
  // Отчёт по исполненному шагу-лимиту основного агента (механика opencode):
  // пустой ответ на финальном шаге — говорим, что лимит шагов исчерпан.
  'session.steps_limit':
    'The step limit ({limit}) is exhausted: the agent stopped at the step limit without a textual report',
  'session.stopped': 'Processing stopped: {reason}',
  'session.stopped_reason_denied': 'the user denied the request',
  'session.denied_blocked': 'Could not proceed: the action was blocked by the security policy',
  'session.role_tool_blocked': 'Could not proceed: tool "{tool}" is unavailable to agent "{agent}" — delegate the task via @ (e.g. @fixer or @general) or explain it to the user.',
  'session.empty_response': 'Could not complete the request: the model response was empty',
  // Ответ срезан лимитом вывода (`max_tokens`): у reasoning-моделей весь
  // бюджет может уйти в размышления — видимого текста не остаётся вовсе.
  // `limit` — фактический расход вывода, `reasoning` — его часть на thinking.
  'session.output_limit':
    'The response was cut off by the output token limit: max_tokens={limit}, of which {reasoning} were spent on reasoning. Increase the response limit for this session and retry.',
  // ADR-041 × continuation: серия обрезанных ответов исчерпала продолжения
  // (3 подряд с `finish: 'length'`) — ход/прогон завершается ошибкой, а не
  // выдаёт третий обрезок за ответ.
  'session.output_limit_exhausted':
    'The response is still cut off by the output token limit after two continuations. Break the work into smaller parts (or raise the output limit) and retry.',
  // P4 × ADR-041: обрезка «reasoning-only» — весь бюджет вывода ушёл в
  // размышления и видимого текста не осталось вовсе. Продолжения с тем же
  // лимитом заведомо бесполезны (ход завершается сразу, без серии повторов).
  // `tokens` — сколько токенов ушло на размышления.
  'session.output_limit_reasoning':
    'The model spent the whole output budget on reasoning ({tokens} tokens) and returned no text. Raise the output limit or switch to another model.',
  // Предохранитель контекстного окна: оценка промпта больше свободного места
  // окна модели (`window − резерв под вывод`). Появляется и в `409` приёма
  // сообщения, и в причине остановки хода (`context_budget`).
  'session.context_window_exceeded':
    'The prompt does not fit the model context window: about {estimated} tokens against the limit {needed} (model {model}, window {window}). Compact the context or start a new session.',
  'session.default_title': 'New session',
  'session.reference_label': 'Session',
  'session.reference_link': 'Session link: {label} ({id}, messages {from}-{to})',
  'session.retry_cancelled': 'Retries cancelled by the user',
  'session.subtask_title': 'Subtask: {description}',

  // --- Управление сессиями из чата (list_sessions/get_session_info/rename) ---
  'session.list': 'Sessions ({count}):\n{items}',
  'session.list_empty': 'No sessions available.',
  'session.details': 'Session "{name}" ({id})\n{json}',
  'session.not_found': 'Error: session {id} not found',
  'session.rename_ok': 'Session renamed to "{title}".',
  'session.save_error': 'Error saving the session: {error}',
  'session.remote_truncated': 'Remote session list is truncated (page cap) — cross-world pagination is unavailable.',

  // --- Сессии инстанса: обзор и управление (ADR-092) ---
  // Снимок «кто работает», безопасная остановка перед рестартом и возобновление
  // после подъёма (`synth_sessions_active`/`synth_session_stop`/
  // `synth_session_resume`, агент `keeper`). Только метаданные и счётчики:
  // текста сообщений в снимке нет; секреты не печатаются нигде.
  'session.tool.deps_unavailable':
    'Error: session control is unavailable in this build ({tool})',
  'session.forbidden':
    'Error: access to session {id} is denied — only the session owner or an instance ADMIN can stop or resume it',
  'session.conflict': 'Error: session {id} could not be changed: {reason}',
  'session.active.snapshot':
    'Active instance work ({sessions} sessions, {runs} running background runs, {terminals} live terminals):\n{json}',
  'session.active.empty':
    'Nothing is running on the instance: no active turns, no queued messages, no background runs, no live terminals.',
  'session.stop.ok':
    'Turn of session {id} is interrupted (was running: {was_running}; reason: {reason}; background runs still running: {runs}). It is not an error if there was nothing to stop. Running background runs and background processes are NOT stopped by this tool — use process_stop for them.',
  'session.resume.ok': 'Session {id} is resumed (mode: {mode}).',
  // Текст служебного сообщения-продолжения (`metadata.type='resume_notice'`):
  // роль `user`, автор `System` — видно модели и в ленте, но это не реплика
  // человека. `note` дописывается вызывающим отдельной строкой.
  'session.resume.notice':
    '[RESUME] Continue the interrupted task from where you stopped. Do not restart the work from scratch: check the current state first, then continue.',

  // --- Сабагент (task) ---
  'task.stopped_by_user': 'Task stopped by the user',
  'task.stopped_before_completion':
    'The task was stopped by the user before completion. Above is the partial subagent answer; completed steps are listed. Details and history are in the child session.',
  'task.stopped_by_deny': 'Processing stopped: the user denied the tool execution request',
  // Пустой финальный ответ саб-агента — **не** успех: прогон закрывается
  // статусом `error`, а причина (`empty`) пишется durable-записью.
  'task.empty_response':
    '(empty subagent response) The model finished the run without any text answer and without tool calls. Retry the task, or continue from the child session history.',
  // Ответ срезан лимитом вывода (`max_tokens`), а видимого текста не осталось:
  // у reasoning-моделей тот же бюджет расходуется на размышления. Паритет с
  // `session.output_limit` основной сессии (ADR-041). `limit` — фактический
  // расход вывода, `reasoning` — сколько из него ушло на размышления.
  'task.output_limit':
    'The subagent response was cut off by the output token limit: max_tokens={limit}, of which {reasoning} were spent on reasoning. Raise the output limit for the subagent and retry, or continue the work in the current session.',
  // ADR-041 × task: диагностика повторного пустого ответа — служебное сообщение
  // в диалоге ребёнка перед повтором. Не «повтори тихо то же самое», а
  // объяснение причины и что изменить.
  'task.empty_retry_truncated':
    '[empty_response {attempt}/{max}] The model finished without an answer: the output token budget was exhausted (output tokens: {limit}, of which {reasoning} were reasoning). Do not repeat the same call: shorten the answer, split the work into parts, read files in chunks (offset/limit) and do not retell tool results — the parent agent receives the report.',
  'task.empty_retry_empty':
    '[empty_response {attempt}/{max}] The model returned an empty answer: neither text nor tool calls (output tokens: {limit}, of which reasoning: {reasoning}). Do not repeat the same call: give a short textual report of what is done and what remains, split the work into parts and read files in chunks (offset/limit).',
  'task.subagent_exec_error': 'Subagent execution error "{type}": {error}',
  'task.subagent_not_found': 'Subagent "{type}" not found. Available types: {types}',
  'task.subagent_not_allowed': 'Agent "{type}" cannot be used as a subagent (modes: {modes})',
  'task.deps_unavailable': 'Error: provider or agent registry unavailable for subagent launch',
  'task.model_unavailable':
    'Error: the model "{provider}/{model}" requested for the subagent is unavailable — the provider is not configured or the model is unknown',
  // Честные причины отказа вместо одной общей (явная пара `task({provider, model})`):
  // провайдера нет в реестре инстанса и провайдер есть, но создать не удалось.
  'task.provider_unavailable':
    'Error: there is no provider named "{provider}" in the instance provider registry — check the name with list_models or add the provider to the registry',
  'task.provider_create_failed':
    'Error: the provider "{provider}" is registered, but it could not be created for model "{model}": {error}',
  'task.model_not_in_catalog':
    'Error: the model "{provider}/{model}" requested for the subagent is not in the instance model catalog (or is disabled). Available: {available}. Use the list_models tool to pick a provider/model pair.',
  'task.subagent_exec_error_after_retries': 'Subagent execution error "{type}" after {attempts} attempt(s): {error}',
  'task.depth_limit':
    'Subagent depth limit reached ({limit}). Finish the work in the current session instead of delegating further.',

  // --- Возобновление дочерней сессии саб-агента (resume) ---
  'task.resume_marker': 'Resume the interrupted task. Continue from where you stopped.',
  'task.resume_result': 'Resumed subagent "{type}" completed. Result:\n\n{summary}',
  'task.resume_failed': 'Resumed subagent "{type}" failed: {error}',
  'task.resume_aborted': 'Resumed subagent "{type}" was stopped by the user before completion.',
  'task.resume_session_not_found': 'Session {id} not found',
  'task.resume_no_parent': 'Session {id} is not a subagent session (no parent session) — resume is not applicable',
  'task.resume_not_subagent': 'Session {id} is not a subagent session — it cannot be continued',
  'task.resume_parent_not_found': 'Parent session {id} not found — cannot resume the subagent session',
  'task.resume_locked': 'Session {id} is busy or already being resumed',
  'task.resume_agent_not_found': 'Agent "{type}" not found or cannot be used as a subagent',
  'task.resume_provider_unavailable': 'Provider is not configured for session {id} — cannot resume',

  // --- Фоновые саб-агенты и лимит шагов (этап 1 roadmap 0.13, блок 4) ---
  // `[steps_limit]` — короткая страховка после отчёта саб-агента: причина
  // (лимит шагов) и сам лимит. Подробности — в отчёте модели выше.
  'task.steps_limit':
    '[steps_limit] The subagent was stopped by the step limit ({limit}).',
  'task.steps_limit_empty':
    'The subagent exhausted the step limit ({limit}) and gave no textual answer; continue from its history or raise the limit',
  // Предохранитель по объёму промпта саб-агента (`agents.subagentMaxInputTokens`):
  // отчёт формируется детерминированно (без LLM), маркер `[context_budget]`.
  'task.context_budget':
    '[context_budget] Context budget reached ({tokens} tokens). Steps completed: {steps}. Unfinished: {tasks}',
  'subagent.context_budget':
    'Subagent stopped by the context budget ({tokens} tokens, steps: {steps})',
  'task.background_limit':
    'The background subagent limit for this session ({limit}) is reached — finish or cancel the running background subagents first',
  'task.background_disabled':
    'Background subagents are disabled on this instance (background.enabled = false) — run the subagent in the foreground',
  'task.resume_foreign_child':
    'Session {id} is not a subagent session of the current session — it cannot be continued from here',
  'task.resume_child_busy':
    'Session {id} is busy or already running — it cannot be continued right now',
  // ADR-155: явная просьба продолжить ребёнка (`task.resume_session_id`) упирается
  // в бюджет восстановления (ADR-149: попытки на ход / crash-loop).
  'task.resume_budget_exhausted':
    'The recovery budget of session {id} is exhausted ({reason}) — its recovery attempts are used up; start a new task or reset the budget explicitly',
  // ADR-155 п. 4: доигрывание открытого вызова `task` — ребёнок по durable-связке
  // (`Session.parentCallId`) не найден. Вызов закрывается error-конвертом
  // `<task_result status="error" resumable="true">`: модель знает, что отчёт
  // недоступен, и решает сама — повторить задачу или продолжать без неё.
  'task.repair_child_unknown':
    'The child session of this task call (call id: {id}) was not found — it was not created, was deleted, or lost its parent link. The subagent report is unavailable; repeat the task if its result is still required.',
  // ADR-149–§2: доставка сообщения идущему сабагенту и продолжение с
  // новыми указаниями.
  'task.agent_switch_unsupported':
    'Cannot switch the subagent type of an existing child session ({current} → {requested}); start a new task instead',
  'task.continuation_prompt_required':
    'A running subagent can only be updated with a prompt',
  'task.delivery_rejected':
    'Could not deliver the message to the running subagent ({reason})',

  // --- Тулы: общие ошибки и результаты ---
  'tool.args_error': 'Tool "{tool}" argument error: {issues}',
  'tool.exec_error': 'Tool "{tool}" execution error: {error}',
  // Вызов без имени инструмента: результат обязателен — иначе assistant(tool_calls)
  // остаётся без парного tool и следующий LLM-вызов падает у провайдера.
  'tool.malformed_call': 'Error: malformed tool call "{tool}" (id: {id}) — the call was not executed',
  'tool.not_found': 'Tool "{tool}" not found',
  'tool.permission_denied_default': 'Access denied by the security policy',
  'tool.doom_loop': 'Error: tool "{tool}" called {count} time(s) with the same arguments. Loop broken.',
  // Шаг-лимит (паритет с opencode): провайдер вернул tool call, хотя
  // `toolChoice: 'none'` вызов запрещает. Вызов не исполняется, но парный
  // `tool`-результат пишется — иначе assistant(tool_calls) останется без пары.
  'tool.disabled_by_step_limit':
    'Error: tool "{tool}" was not executed — tools are disabled after the maximum agent steps ({limit})',
  // Паритет с opencode `tool.input-incomplete` (ADR-041): аргументы вызова
  // оборвались лимитом вывода (`finish_reason: length`) — JSON не закрыт.
  // Вызов не исполняется: без этого модель получала бы ошибку схемы
  // аргументов по пустому объекту и пыталась повторять тот же вызов.
  'tool.input_incomplete':
    'Error: the arguments of tool "{tool}" were cut off by the output token limit (stop reason: length) — the call was not executed. The payload does not fit in one call: split it into smaller calls and retry with complete arguments.',
  // ADR-155: защитный слой на отправке в провайдера (repair непарных tool-пар).
  // Пара `assistant(tool_calls)` ↔ `tool` обязательна для провайдера, поэтому
  // потерянный результат вызова (ход/прогон был прерван, история починена)
  // заменяется этим текстом — модель продолжает без него, а запрос не падает.
  'tool.result_lost':
    'The result of this tool call is lost: the turn or run was interrupted and the result was never recorded. Continue without it — do not repeat the call unless its result is still required.',
  // ADR-155 (аддендум): вызов тула с побочными эффектами (`recovery: 'tombstone'`)
  // остался открытым — неизвестно, успел ли он выполниться. Повтор опасен
  // (двойная запись/коммит/отправка), поэтому модель сначала проверяет состояние.
  'tool.result_unknown_side_effects':
    'The call may have been executed: its result is unknown. Check the state (git status, file contents) before repeating it.',
  'tool.empty_output': '(empty output)',
  'tool.output_truncated': '\n... (output truncated)',
  // Общий предел вывода инструментов (`tools.outputMaxLines`/
  // `tools.outputMaxBytes`): результат усечён по строкам/байтам — показываем,
  // сколько строк показано из скольких, и подсказываем, как получить остальное.
  'tool.output_bounded':
    'Output truncated: showing {shown} of {total} lines. Narrow the command or pattern, or read a smaller range (offset/limit).',
  'tool.shell_error': 'Error: {message}',
  'tool.shell_timeout':
    'Command timed out after {timeout} seconds. Retry with a larger timeout if the command is expected to take longer.',
  'tool.search_timeout':
    'Search timed out after {seconds} seconds. Consider using a more specific path or pattern.',
  'tool.command_failed_default': 'Command failed',
  'tool.aborted': 'Execution interrupted by the user.',
  'tool.binary_missing':
    'Tool "{tool}" is unavailable: the required program "{binary}" is not installed in the environment',

  // --- Файлы (fs-write) ---
  'fs.file_written': 'File written: {path} ({lines} lines, {bytes} bytes)',
  'fs.file_edited': 'File edited: {path} ({count} replacements)',
  'fs.replace_not_found': 'Error: replacement string not found in file "{path}"',
  'fs.replace_multiple': 'Error: found {count} matches of the replacement string. Provide more context for a unique match.',
  // Отказы до записи: правка «сама в себя», пустой old_string (при replace_all
  // он вставляет текст между каждым символом) и смешанные переводы строк.
  'fs.no_changes': 'No changes to apply: old_string and new_string are identical.',
  'fs.empty_old_string': 'old_string must not be empty. Use write_file to create or overwrite a file.',
  'fs.mixed_line_endings':
    'The file has mixed line endings (CRLF and LF). Normalize it to a single style before editing.',
  // Защита от бинаря и гигантских файлов (паритет с `patch`).
  'fs.edit_binary': 'Cannot edit binary file: {path}',
  'fs.write_binary': 'Cannot overwrite binary file: {path}',
  'fs.file_too_large': 'Error: file is too large (limit {limit} bytes)',
  'fs.file_not_found': 'Error: file not found: {path}',
  'fs.dir_created': 'Directory created: {path}',
  'fs.file_deleted': 'File deleted: {path}',
  // Мультифайловая атомарная правка (`patch`, JSON-edits): всё-или-ничего.
  'fs.patch_applied': 'Patch applied: {files} files, {replacements} replacements',
  'fs.patch_file_line': '{path}: {count} replacements',
  'fs.patch_not_found': 'Error: patch edit #{index} did not find its text in "{path}"',
  'fs.patch_multiple': 'Error: patch edit #{index} matched {count} times in "{path}". Provide more context or set replace_all.',
  'fs.patch_write_failed': 'Error: failed to write patch result for "{path}": {error}',
  'fs.patch_file_missing': 'Error: patch target file not found: {path}',
  'fs.patch_not_regular': 'Error: patch target is not a regular file: {path}',
  'fs.patch_too_large': 'Error: file "{path}" is too large for atomic patching ({bytes} bytes, limit {limit})',
  'fs.patch_binary': 'Cannot patch binary file: {path}',
  // Операции патча add/delete/rename: сводка по операциям + строки по файлам.
  'fs.patch_summary': 'Operations: {added} added, {updated} updated, {deleted} deleted, {renamed} renamed',
  'fs.patch_file_added': '{path}: created',
  'fs.patch_file_deleted': '{path}: deleted',
  'fs.patch_file_renamed': '{from}: renamed to {to}',
  'fs.patch_add_exists': 'Error: patch add target file already exists: {path}',
  'fs.patch_delete_missing': 'Error: patch delete target file not found: {path}',
  'fs.patch_rename_missing': 'Error: patch rename source file not found: {from}',
  'fs.patch_rename_exists': 'Error: patch rename target already exists: {to}',
  'fs.patch_path_escapes': 'Error: patch path is outside the session perimeter: {path}',

  // --- Чтение файлов (fs-read) ---
  'fsread.empty_directory': '(empty directory)',
  'fsread.empty_file': '(empty file)',
  'fsread.no_files': '(no files found)',
  'fsread.glob_error': '(file search error)',
  'fsread.truncated': '... (showing the first {count} lines; continue with offset {next})',
  'fsread.directory_truncated': '... (showing the first {count} entries; continue with offset {next})',
  'fsread.line_truncated': '... (line truncated)',
  'fsread.offset_out_of_range': '(offset {offset} is out of range: the file has {total} lines)',
  'fsread.binary':
    'Cannot read binary file: {path}. To show an image or PDF to the model use attach_workspace_file; to inspect other bytes use execute_shell (file, xxd, head -c).',
  'fsread.glob_truncated': '... (showing the first {count} of {total} files; refine the pattern or raise the limit)',

  // --- Веб (web_fetch / web_search) ---
  'web.duckduckgo_blocked':
    'DuckDuckGo is temporarily blocking requests (anti-bot challenge). Wait a moment and retry, or rephrase the query with different keywords.',
  'web.search_failed': 'Failed to get results from DuckDuckGo',
  'web.search_results': 'Search results for "{query}" ({count}):\n\n{items}',
  'web.fetch_args_url_required': 'specify url or urls',
  'web.js_framework_warning': '\n\n⚠️ The site uses a JavaScript framework — some content may be unavailable without executing JS.',
  'web.low_content_warning': '\n\n⚠️ The page has very little text content (possibly JavaScript rendering).',
  'web.content_truncated': '\n... (content truncated)',
  'web.body_truncated': '\n... (response body truncated at the {limit} byte limit)',
  'web.block_timeout': '❌ Timeout',
  'web.block_error': '❌ Load error: {error}',
  'web.fetch_all_failed': 'Failed to load any of the URLs',
  'web.no_results':
    'No results found for "{query}". Try rephrasing the query with different or more specific keywords.',
  'web.search_error': 'Web search error: {error}',
  'web.search_rate_limited':
    'Web search rate limited by the provider (HTTP 429). Wait and retry, or try a different query.',
  'web.search_auth_failed':
    'Web search authentication failed (HTTP 401). The search provider rejected the credentials.',
  'web.ssrf_blocked': '🚫 Blocked by the network policy: {reason}',
  'web.too_many_redirects': '❌ Too many redirects',

  // --- Поиск ---
  'search.no_matches': '(no matches found)',
  'search.matches_truncated': '... (showing {shown} of {total} matches)',
  // Строка совпадения длиннее капа (`line-limits.ts`: `MAX_LINE_LENGTH`)
  // обрезается — иначе одна минифицированная строка (source map) съедает
  // контекстное окно модели.
  'search.line_truncated': '... (line truncated)',
  // Совпадения в исключённых путях (зависимости, артефакты сборки, lock-файлы)
  // скрываются по умолчанию — маркер говорит модели, что часть вывода не показана.
  'search.matches_excluded':
    '... ({count} matches hidden: excluded paths were skipped — {categories})',
  'search.rg_not_installed': '(rg (ripgrep) is not installed. Search is unavailable)',
  'search.error': 'Search error: {error}',
  // Различимые причины отказа поиска: модель должна понимать, что именно
  // исправлять (путь, тип пути или сам шаблон поиска).
  'search.path_not_found': 'Search path not found: {path}',
  'search.path_not_directory': 'Search path is not a directory: {path}',
  'search.invalid_regex':
    'Invalid regular expression: {error}. Fix the pattern and search again (escape special characters or use literal=true).',

  // --- Режим предъявления тулов `search`: тул `tool_search` ---
  'tool_search.deps_unavailable':
    'Error: tool registry or session manager unavailable for {tool}',
  'tool_search.session_read_error': 'Error: failed to read the session',
  'tool_search.no_matches':
    'No tools matched "{query}". Try a different query or a shorter keyword.',
  'tool_search.results': 'Found {count} tool(s) for "{query}":\n{items}',
  'tool_search.line': '- {name} — {description} [{status}]',
  'tool_search.available': 'available',
  'tool_search.unavailable': 'unavailable: {reason}',
  'tool_search.agents_hint': 'available to agents: {agents}',
  'tool_search.save_error': 'Error saving loaded tools: {error}',

  // --- План ---
  'plan.enter_success':
    'Plan mode activated: file writes are blocked, reading is allowed. Investigate the task, work with the plan via plan_read/plan_write and finish via plan_exit to switch back to act mode.',
  'plan.exit_success': 'Plan approved. Act mode activated: file writes are allowed.',
  'plan.session_manager_unavailable': 'Error: session manager unavailable for {tool}',
  'plan.enter_failed': 'Error: failed to switch the session to plan mode',
  'plan.exit_failed': 'Error: failed to switch the session to act mode',
  'plan.project_store_unavailable': 'Error: project store unavailable for plan_write',
  'plan.no_project': 'Error: no project (the plan belongs to the project)',
  'plan.no_project_read': 'No project: the plan is unavailable (the plan belongs to the project)',
  'plan.column_not_found': 'Error: column "{columnId}" not found',
  'plan.item_not_found': 'Error: plan item with id "{itemId}" not found',
  'plan.save_error': 'Error saving the plan: {error}',
  'plan.markdown_title': '# Plan (v{version})',
  'plan.markdown_empty': 'No items',
  'plan.markdown_column_empty': '(empty)',
  'plan.markdown_dependencies': '  - Dependencies: {deps}',
  'plan.default_column_backlog': 'Backlog',
  'plan.default_column_todo': 'To do',
  'plan.default_column_in_progress': 'In progress',
  'plan.default_column_done': 'Done',

  // --- Todo ---
  'todo.save_error': 'Error saving the todo list: {error}',
  'todo.session_archived': 'The session is archived — changes are forbidden',
  'todo.read_error': 'Error reading the todo list: {error}',
  'todo.list_empty': 'Todo list is empty',
  'todo.list': 'Todo list ({count}):\n{items}',
  'todo.item_not_found': 'Error: todo item with id "{id}" not found',
  'todo.items_not_found': 'Error: todo items with ids "{ids}" not found',
  'todo.status_pending': 'pending',
  'todo.status_in_progress': 'in progress',
  'todo.status_completed': 'done',
  'todo.status_cancelled': 'cancelled',
  'todo.priority_high': 'high',
  'todo.priority_medium': 'medium',
  'todo.priority_low': 'low',
  // Компактный вывод тулов todo: сводка + строка на пункт (JSON не отдаётся —
  // он шумит и съедает контекст модели).
  'todo.summary': 'Todo list: {completed}/{total} completed, {inProgress} in progress.',
  'todo.line': '- [{mark}] {title} ({status})',
  'todo.more': '... and {count} more',
  'todo.added': 'Todo items added: {ids}',
  'todo.updated': 'Todo item {id} updated.',
  'todo.deleted': 'Todo items deleted: {count}.',
  'todo.hint_priority': 'priority: {priority}',
  'todo.hint_plan': 'plan: {plan}',

  // --- Проект ---
  'project.deps_unavailable': 'Error: session manager or project store unavailable for {tool}',
  'project.session_read_error': 'Error: failed to read the session',
  'project.query_not_found': 'Project "{name}" not found. Use list_projects to see available projects.',
  'project.query_ambiguous': 'Project name "{name}" is ambiguous. Candidates:\n{items}',
  'project.list': 'Projects ({count}):\n{items}',
  'project.list_empty': 'No projects available.',
  'project.details': 'Project "{name}" ({id})\n{json}',
  'project.attached_no_workspace': 'Session attached to project "{name}". Warning: the project has no workspace — file, shell and git tools are unavailable until project_workspace_set is called.',
  'project.cross_instance': 'Project "{name}" ({id}) belongs to another instance. Use `synth project export`/`import` or create the session on that instance.',
  'project.hybrid_ambiguous': 'Project name "{name}" exists locally and on the remote instance. Candidates:\n{items}',
  'project.remote_unavailable': 'Error: the remote instance is unavailable (hybrid is not connected)',
  'project.remote_truncated': 'Remote project list is truncated (page cap) — cross-world pagination is unavailable.',
  'project.session_not_found': 'Error: session not found',
  'project.save_error': 'Error saving the project: {error}',
  'project.archived': 'The project is archived — changes are forbidden',
  'project.workspace_create_error': 'Error creating project workspace: {error}',
  'project.created': 'Project "{name}" created and attached to the session.\n{json}',
  'project.read_error': 'Error: failed to read the project',
  'project.not_found': 'Project {id} not found',
  'project.attached': 'Session attached to project "{name}".',
  'project.move_blocked': 'Error: the session has attached state ({details}). Stop the running resources and automations, then retry the attach.',
  'project.log_no_project': 'No project: the log is available only within a project',
  'project.log_save_error': 'Error saving the project log: {error}',
  'project.log_added': 'Log entry added. Total entries: {count}.',
  'project.log_empty': 'Log is empty',
  'project.log_list': 'Project log ({count}):\n{items}',
  'project.invariants_no_project': 'No project: invariants are available only within a project',
  'project.invariants_empty': 'Invariants are not set',
  'project.invariants_saved': 'Project invariants saved.',
  'project.invariants_save_error': 'Error saving the invariants: {error}',
  'project.invariants_added': 'Project invariant {id} added.',
  'project.invariants_updated': 'Project invariant {id} updated.',
  'project.invariants_removed': 'Project invariant {id} removed.',
  'project.invariants_item_not_found': 'Error: project invariant {id} not found',
  'project.write_forbidden': 'Error: you do not have permission to modify this project (owner or editor role required)',
  'project.updated': 'Project updated.',
  'project.updated_ok': 'Project "{name}" updated.',
  'project.invalid_icon': 'Invalid icon "{value}". Allowed values: {allowed}.',
  'project.invalid_color': 'Invalid color "{value}". Allowed values: {allowed}.',
  'project.no_project': 'No project: this action is available only within a project',
  'project.workspace_set': 'Project working directory set: {dir}',
  'project.workspace_invalid': 'Error: invalid project working directory',
  'project.workspace_denied': 'Error: working directory outside the allowed root is denied by policy',
  'project.workspace_confirm_required': 'Error: working directory outside the allowed root requires confirmation',
  'project.workspace_missing': 'Error: project working directory is not set',
  'project.repo_cloned': 'Repository cloned: {path}',
  'project.repo_initialized': 'Repository initialized: {path}',
  'project.repo_registered': 'Repository registered: {path}',
  'project.repo_fetched': 'Repository updated (fetch): {path}',
  'project.repo_removed': 'Repository removed from the project registry: {path}',
  'project.repo_not_found': 'Error: repository not found in the project registry: {path}',

  // --- Контекст проекта (get_project_info / list_repos) ---
  'projectctx.info_title': '# Project: {name}',
  'projectctx.info_id': '- ID: {id}',
  'projectctx.info_workspace': '- Project working directory: {dir}',
  'projectctx.info_description': '- Description: {description}',
  'projectctx.not_found': '# Project: not found (id: {id})',
  'projectctx.missing': '# Project: none',
  'projectctx.working_dir': '- Working directory: {dir}',
  'projectctx.no_plan_hint':
    '- The plan is unavailable (the plan belongs to the project). To work with the plan — create a project.',
  'projectctx.git_section': '## Git repository',
  'projectctx.repo_branch': '  - Branch: {branch}',
  'projectctx.repo_remote': '  - Remote: {url}',
  'projectctx.repo_state': '  - State: {state}',
  'projectctx.repo_state_dirty': 'has changes',
  'projectctx.repo_state_clean': 'clean',
  'projectctx.repo_last_commit': '  - Last commit: {commit}',
  'projectctx.repos_title': '# Repositories of project {name}:',
  'projectctx.repo_not_found': '- {path} (not found or not a git repository)',
  'projectctx.repos_none': 'No git repositories in "{dir}"',
  'projectctx.repos_found': '# Git repositories in {dir}:',
  'projectctx.repo_destination': '  - Destination: {dir}',
  'projectctx.repo_name': '  - Name: {name}',
  'projectctx.repo_url': '  - URL: {url}',
  'projectctx.repo_type': '  - Type: {type}',
  'projectctx.repo_default_branch': '  - Default branch: {branch}',
  'projectctx.repo_ssh_key': '  - SSH key: {id}',
  'projectctx.repo_last_fetch': '  - Last fetch: {time}',

  // --- Классификация ---
  'tool.classified': 'Conversation classified as "{category}"',

  // --- Ссылки на сессии ---
  'reference.session_manager_unavailable': 'SessionManager unavailable',
  'reference.session_not_found': 'Session {id} not found',
  'reference.no_messages': 'No messages in session {id} in the specified range',
  'reference.session_title': '# Session: {title}',

  // --- Permissions (evaluator) ---
  'permission.yolo_auto_approved': '{reason} (yolo mode: auto-approved)',
  'permission.plan_write_blocked': 'plan mode: file writes are blocked ({source})',
  'permission.plan_source_mode': 'plan mode',
  'permission.plan_source_strict': 'strict: plan not approved',
  'permission.plan_shell_denied': 'plan mode: shell command mutates state',
  'permission.mcp_unavailable': 'MCP tool unavailable in {mode} mode',
  'permission.dep_unavailable':
    'Tool is unavailable: the required program "{binary}" is not installed in the environment',
  'permission.workspace_unavailable':
    'Tool is unavailable: the project working directory is not set. Create or attach a project and set its working directory first.',
  'permission.storage_unavailable':
    'Tool is unavailable: the storage backend is down and Synth runs read-only in degraded mode. Restore the database connection and restart the instance (see GET /api/v2/storage/status).',
  'permission.external_directory_default':
    'Path "{path}" is outside the project working directory → {action} (permission.rules.external_directory)',
  'permission.no_rules': 'no permission rules for "{tool}" — allowed by default',
  'permission.rule_matched': 'rule "{key}" → {action}',
  'permission.rule_pattern_matched': 'rule "{key}.{pattern}" → {action} (path: {path})',
  'permission.rule_prefix_matched': 'rule "{key}.*" → {action}',
  'permission.rule_command_matched': 'rule "{key}.{pattern}" → {action} (command: {command})',
  'permission.ask_timeout': 'approval timed out',
  'permission.ask_cancelled': 'cancelled by user',
  'permission.ask_no_subscribers': 'no connected user to approve',
  'permission.ask_denied': 'denied by the user',
  // ADR-155 (аддендум B2): доигрывание подтверждения после рестарта.
  // `expired` — срок ожидания вышел пока инстанс лежал: гейт прав исполнение
  // не пропустил, значит инструмент не исполнялся (повтор безопасен).
  'permission.repair_expired':
    'The approval request expired while the instance was restarting — the tool was not executed. Ask again if the action is still needed.',
  // Подтверждение выдано (решение в durable-записи), но исполнить вызов
  // после рестарта нечем (тула нет в реестре, исполнение недоступно) — честный
  // текст вместо ложного «вызов выполнился» или «результат потерян».
  'permission.repair_granted_not_executed':
    'Approval for the tool "{tool}" was granted, but the tool was not executed after the instance restart — call it again.',
  // Тул после рестарта не доигрывается **по природе** (ADR-155 B2): отправка
  // вложения живёт в коллекторе исходящих частей того хода, которого уже нет.
  // Поэтому подтверждение даже не запрашивается — тул просит вызвать его снова.
  'permission.repair_not_resumable':
    'The tool "{tool}" cannot be resumed after the instance restart (its result cannot be delivered) — call it again.',
  'permission.authority_denied_unknown':
    'Action "{action}" is not covered by the authority layer (unknown action or target) — denied',
  'permission.authority_denied_explicit': 'Action "{action}" is forbidden by the authority policy — denied',
  'permission.authority_denied_no_grant': 'No grant for action "{action}" — denied',
  'permission.authority_ask': 'Action "{action}" requires confirmation by a grant holder',

  // --- Shell-политика (shell-guard) ---
  'shellguard.allow_default': 'command does not violate the shell policy',
  'shellguard.deny_prefix': 'Command denied by shell policy: prefix "{prefix}"',
  'shellguard.deny_path': 'Access denied by shell policy: path "{path}" is protected',
  'shellguard.ask_path': 'Path "{path}" requires approval per shell policy',
  'shellguard.ask_external':
    'Access to "{path}" is outside the working directory — requires approval (permission.rules.external_directory)',
  'shellguard.ask_command': 'Command "{command}" is resolved dynamically and requires approval per shell policy',
  'shellguard.ask_code': 'Dynamic substitution "{code}" is passed as code/argument and cannot be verified in advance',
  'shellguard.ask_stdin_code': 'Code is passed to an interpreter via stdin — approval required per shell policy',
  'shellguard.deny_dir': 'Access denied by shell policy: path "{path}" is in protected directory "{dir}"',

  // --- Защищённые пути (protected-paths) ---
  'protectedpaths.unresolvable': 'path cannot be resolved — not blocking',
  'protectedpaths.dynamic': 'path contains dynamic parts — could not verify (not blocking)',
  'protectedpaths.allow_default': 'path does not violate the protected paths policy',

  // --- Prompt injection ---
  'security.warn_prefix': '[WARN: prompt injection signs detected',
  'security.injection_blocked':
    '[BLOCKED] Tool "{tool}" result blocked: prompt injection signs detected ({matches})',

  // --- LLM Gateway ---
  'gateway.input_blocked': 'Secrets detected in the request ({reason}). Request blocked by LLM Gateway.',
  'gateway.rate_limit_warning': '⚠️ Rate limit exceeded. Please retry later.',
  'gateway.output_secrets_reason': 'secrets in the model response',
  // ADR-090: решения фильтров LLM-вызовов.
  'gateway.filter_denied': 'LLM request denied by an extension filter ({reason}).',
  'gateway.filter_unavailable': 'LLM request blocked: extension filter unavailable ({reason}).',

  // --- Router / провайдеры ---
  'router.timeout': 'Timeout or connection drop to the LLM provider',
  'router.network_error': 'Failed to connect to the LLM provider (network error)',
  'router.provider_not_found': 'Provider {provider} not found or not configured',
  'router.provider_disabled': 'Provider {provider} is disabled by the administrator',
  'router.provider_unspecified': 'unspecified',
  'router.model_disabled': 'Model {provider}/{model} is disabled by the administrator',
  // ACL модели (доступ по ролям/пользователям/группам): пара доступна в каталоге,
  // но не этому пользователю — ход не начинается (fail-closed).
  'router.model_forbidden': 'Model {provider}/{model} is not available for this user',
  // ADR-156: модель-группа (балансир) исчерпана — ни одного живого варианта
  // (все выключены/вне ACL/вне allowlist проекта). Ход не начинается.
  'router.model_group_exhausted':
    'Model group «{group}» has no live variant: {reasons}',
  'router.agent_forbidden': 'Agent {agent} is not available in this project',
  'router.escalation': 'Escalated to {provider}/{model}: {reason}',
  'router.context_length_exceeded': 'Context window exceeded',
  'router.rate_limit_exceeded': 'Request rate limit exceeded',
  // Планировщик обращений к провайдерам: очередь ожидания слота не уложилась
  // в `llm.queueWaitTimeoutMs` (восстановимая ошибка — ретраи хода её подхватят).
  'router.provider_busy':
    'The provider {provider}/{model} is busy: no free slot within {waited} ms of waiting. Retry later or raise the provider concurrency limit.',
  // 403 (аддендум ADR-041, 2026-12-02): провайдер закрыл доступ к **модели**
  // (тариф/регион/временный бан) — это не неверный ключ, повтор осмыслен.
  'router.access_denied':
    'Provider denied access (403): check the model access/tariff or choose another model',
  // Квота/биллинг провайдера (ADR-150): повтор не помогает — лимит
  // тарифа исчерпан, нужен другой план/ключ.
  'router.quota_exceeded': 'Provider quota exceeded (billing/plan limit)',
  'router.no_user_query':
    'The model could not process the tool-call chain (the original user query was lost). Try again, reduce the number of tools, or increase the model context window.',
  // Гибрид (ADR-042): токена к серверу нет — чаще всего истекла серверная
  // сессия. `classifyLlmErrorFor` относит типизированную ошибку
  // (`RemoteAuthExpiredError`/`RemoteError('AUTH'|'UNAUTHORIZED')`) к
  // `remote_auth_expired` — невосстановимый тип, без 3 бесполезных ретраев по
  // 5/15/30 с (ADR-041). Маркер «authentication» в тексте остаётся для старых
  // текстовых путей (`classifyLlmError` = `auth_error`).
  'router.remote_auth_expired':
    'The server session has expired — sign in to hybrid mode again (authentication required)',
  // Ответ остался обрезанным лимитом вывода (`max_tokens` исчерпан) даже после
  // shorten-повтора: повтор того же запроса не поможет — нужен бо́льший лимит
  // вывода или меньший объём контекста.
  'router.output_limit':
    'The response was cut off by the output token limit (max_tokens exhausted) — repeating the same request will not help',
  // Пара агента авторитетна: половина пары резолвится по каталогу/реестру, а не
  // из настроек сессии/родителя Если её разрешить нельзя — отказ до LLM-вызова
  // (а не тихий фоллбек на чужую модель).
  'router.agent_model_unknown':
    'Agent "{agent}": model "{model}" is not found in the model catalog — set the agent provider explicitly or pick a model from the catalog',
  'router.agent_model_ambiguous':
    'Agent "{agent}": model "{model}" exists at several providers ({providers}) — set the agent provider explicitly',
  'router.agent_provider_unknown':
    'Agent "{agent}": provider "{provider}" has no usable model (provider not found or has no default model) — set the agent model explicitly',

  // --- Остановка хода: тело durable-записи причины (ADR-150) ---
  // Локализованный текст используется, когда у провайдера нет своего текста
  // ошибки (лимит шага, бюджет контекста, рестарт, потеря прогона).
  // Формулировки **нейтральны к типу сессии**: запись причины остановки
  // может лежать и в основной сессии, где шаблоны `task.*`/`session.*`
  // (про сабагента/отчёт модели) были бы неверны.
  'stop.steps_limit': 'Execution stopped at the step limit ({limit})',
  'stop.context_budget': 'Execution stopped by the context budget ({tokens} tokens, steps: {steps})',
  'stop.budget_exhausted':
    'Execution stopped: the {period} budget for {scope} is exhausted ({used} of {limit}{currency})',
  'stop.stopped_by_user': 'Execution stopped by the user',
  'stop.denied': 'Execution stopped: the tool execution request was denied',
  'stop.empty':
    'Execution stopped: the model finished the run with an empty response (no text, no tool calls)',
  'stop.output_limit':
    'Execution stopped: the response was still cut off by the output token limit after two continuations',
  'stop.restarted': 'Execution was interrupted by an instance restart',
  'stop.orphaned': 'Execution was lost: the run no longer exists',
  'stop.internal': 'Execution stopped by an internal error',

  // --- Ремарка после ошибки инструмента (`turn.tool_error_remark`) ---
  // Мягкий гейт «утверждает действие без tool-вызовов»: в пачке инструментов
  // был результат с `isError` — модель часто отвечает текстом «я всё сделал»,
  // не исправив вызов. Ремарка идёт **отдельным** сообщением следующего
  // запроса (не в историю) и не повторяется больше одного раза за ход.
  // --- ADR-157: мягкий лимит бюджета (`turn.budget_exhausted_notice`) ---
  // Граница шага: лимит исчерпан (soft) — ход доигрывается, но модель получает
  // уведомление «заверши работу», чтобы не тратить остаток бюджета впустую.
  // Сообщение идёт **отдельным** сообщением запроса (не в историю), как ремарка
  // после ошибки инструмента.
  'turn.budget_exhausted_notice':
    'Budget exhausted: the {period} {scope} budget is used up ({used} of {limit}{currency}). '
    + 'Finish the current work now: report what is done and what is left — new requests will be rejected until the period resets.',

  'turn.tool_error_remark':
    '[TOOL ERROR] A tool call in this turn returned an error. Do not claim the action is done: '
    + 'either fix the call and retry it, or report the error to the user.',

  // --- Quality check (ADR-034) ---
  'qc.min_length_ok': 'Response length {length} >= {min}',
  'qc.min_length_fail_detail': 'Response is shorter than {min} characters ({length})',
  'qc.min_length_fail': 'Response is shorter than {min} characters',
  'qc.constraint_empty': 'Response is empty or contains only whitespace',
  'qc.constraint_parse_error': 'Response contains an explicit parsing error: {snippet}',
  'qc.constraint_ok': 'Constraints passed',
  'qc.self_check_skipped': 'Self-check skipped: provider not specified',
  'qc.self_check_unparsed': 'Failed to parse the score: "{score}" — counting as passed',
  'qc.self_check_low': 'Self-check score: {score}/10 (threshold: 5)',
  'qc.self_check_low_reason': 'Model self-assessment is low: {score}/10',
  'qc.self_check_ok': 'Self-check score: {score}/10',
  'qc.self_check_error': 'Self-check error: {error} — counting as passed',
  'qc.all_passed': 'All checks passed',

  // --- Микро-слой (ADR-035) ---
  'micro.greeting': 'Hi! How can I help you?',
  'micro.farewell': 'Goodbye! Reach out anytime you need me.',
  'micro.thanks': "You're welcome! Glad to help.",
  'micro.enum.yes': 'Yes.',
  'micro.enum.no': 'No.',
  'micro.enum.approve': 'Approved.',
  'micro.enum.reject': 'Rejected.',
  'micro.enum.mode_plan': 'Switching to planning mode. Investigating and drafting a plan.',
  'micro.enum.mode_act': 'Switching to working mode. Executing.',
  'micro.intent.question': 'Got a good question. I need more context for a precise answer — what exactly are you interested in?',
  'micro.intent.command': "Understood. What's the specific task? Describe what needs to be done.",
  'micro.intent.review': "Got it, a review is needed. Show me the code fragment and I'll assess its quality.",
  'micro.intent.explain': 'Got it, an explanation is needed. Which fragment/concept are we talking about?',
  'micro.intent.debug': "Looks like a debugging task. Describe the error or attach the log — we'll figure it out.",
  'micro.intent.fix': "Got it, a bug fix is needed. Show me the problematic code — we'll find the cause.",
  'micro.intent.test': "Got it, tests are needed. Specify the function or module — I'll write the tests.",

  // --- Скиллы (ADR-126) ---
  'skill.args_error': 'Skill argument error: {issues}',
  'skill.not_found': 'Skill "{name}" not found',
  'skill.untrusted': 'Skill "{name}" belongs to an untrusted project and cannot be loaded',
  'skill.delegation': 'The skill "{name}" requires capabilities: {capabilities}; agent "{agent}" does not have them. Call `task` with an agent that supports these capabilities.',
  'skill.file_not_found': 'Supporting file "{path}" not found in the skill directory',
  'skill.scope_disabled': 'Skill "{name}" is disabled ({reason}) and cannot be loaded',

  // --- Slash-команды (ADR-126 §1) ---
  'command.unknown': 'Unknown command: /{name}',
  'command.denied': 'Command /{name} is denied by permission rules',
  'command.unavailable': 'Command /{name} is unavailable: missing capabilities {capabilities}',
  'command.help': 'Available commands: /help, /skills, /commands, /summary, /compact, /init, /review. Type $<skill> to load a skill or /<bundle> to load a bundle. Any other text goes to the model.',
  'command.list_empty': 'No commands available',
  'command.skills_empty': 'No skills available',
  'command.summary_enqueued': 'Summarization started',
  'command.summary_unavailable': 'Not enough active messages to summarize',
  'command.compact_enqueued': 'Compaction started',
  'command.compact_unavailable': 'Not enough active messages to compact',

  // --- Сжатие контекста (summarization / compaction) ---
  'context.compression_empty': 'No messages to compress',
  'context.compression_failed': 'Context compression failed ({mode}): {reason}',
  'context.compression_template': 'Compression response does not match the required template',
  'context.compression_output_limit': 'Compression response was cut off by the output limit',
  'context.summary_applied': 'Context compacted ({mode})',

  // --- Inline shell (ADR-126 §15) ---
  'command.inline_shell_disabled': 'Inline shell is disabled',
  'command.inline_shell_denied': 'Inline shell command "!`{command}`" denied: {reason}',
  'command.inline_shell_failed': 'Inline shell command failed: {output}',
  'command.inline_shell_truncated': 'Inline shell output truncated to {limit} bytes',
  'command.inline_shell_unavailable': 'Inline shell is unavailable',

  // --- Git-репозитории и SSH-ключи (ADR-076) ---
  'sshkey.not_found': 'SSH key {id} not found',
  'sshkey.name_exists': 'SSH key with name "{name}" already exists',
  'sshkey.encryption_unavailable': 'SSH key encryption is unavailable: secret key is not configured',
  'sshkey.decrypt_failed': 'Failed to decrypt SSH key {id}',
  'sshkey.env_failed': 'Failed to prepare SSH environment (temporary key or askpass)',
  // Отказы единого гейта SSH-ключей (PROP-124 §3) — по одному ключу на
  // машинный код отказа (`SshAccessErrorCode`).
  'ssh.access.key_not_found': 'SSH key "{key}" not found',
  'ssh.access.usage_denied': 'SSH key "{key}" is not allowed for {usage} access',
  'ssh.access.agent_not_linked': 'SSH key "{key}" is not linked to the agent role "{agent}"',
  'ssh.access.host_denied': 'Host "{host}" is not allowed for SSH key "{key}"',
  'ssh.access.port_denied': 'Port {port} is not allowed for SSH key "{key}"',
  'ssh.access.policy_required': 'SSH key "{key}" requires a host: the host policy is mandatory',
  'ssh.access.ambiguous': 'Several SSH keys fit: {keys} — a specific one is required',
  // PROP-124 §4b: адресный ssh-тул передачи файлов — результат операции.
  'ssh.copy.uploaded': 'Uploaded {local} to {remote} on host {host}',
  'ssh.copy.downloaded': 'Downloaded {remote} from host {host} to {local}',
  // PROP-124 §4c: адресный ssh-тул проброса порта — туннель запущен.
  'ssh.tunnel.started':
    'SSH tunnel started (direction {direction}): 127.0.0.1:{listen_port} → {target} on host {host}. '
    + 'Process {id}, log {log}. The tunnel stays up until it is stopped with process_stop.',
  // SOCKS-проброс (-D) не поддерживается: у него нет целевого порта, а
  // значит, нечего проверять политикой портов ключа.
  'ssh.tunnel.socks_unsupported':
    'SOCKS forwarding (-D) is not supported: it has no target port, so the key port policy cannot be '
    + 'checked. Use direction "local" (-L) or "remote" (-R) with an explicit target port instead.',
  'git.ssh_key_required': 'SSH key is required for repository "{path}"',
  // ADR-076: подсказка вместо тупика — какие ключи доступны и что с ними делать.
  // Прежний `git.ssh_key_required` остаётся для путей без стора ключей (HTTP-роуты,
  // стор не сконфигурирован) — поведение не ломается.
  'git.ssh_key_required_hint':
    'Error: SSH key is required for repository "{path}" but none is set or the configured key was not found. '
    + 'Available SSH keys: {keys}. '
    + 'Pass the id of a suitable key as `sshKeyId` (the `ssh_keys_list` tool shows the same list); '
    + 'if no key fits or the list is empty, the user must add a key in Settings → SSH keys.',
  'git.ssh_keys_none': 'none configured',
  // Тул метаданных ключей (ssh_keys_list) — ADR-076.
  'sshkeys.tool.header': 'SSH keys ({count}):',
  'sshkeys.tool.empty':
    'No SSH keys are configured. Add one in Settings → SSH keys (or POST /api/v2/ssh-keys).',
  'sshkeys.tool.deps_unavailable':
    'The SSH key store is unavailable in this build — SSH keys cannot be listed',
  'git.repo_path_invalid': 'Invalid repository path "{path}" (must be inside the project workspace)',
  'git.repo_not_a_repo':
    'Error: "{path}" is not a git repository (the directory is missing, empty or has no `.git`). '
    + 'The registry entry points to a path without a repository — re-register the path of an existing '
    + 'repository (tool `project_repo_add`) or clone the repository again (tool `project_repo_clone`).',
  'git.repo_exists': 'Repository already exists at "{path}"',
  'git.repo_occupied_repo':
    'Error: "{path}" already contains a git repository. Register the existing one instead of cloning again '
    + '(HTTP `POST /api/v2/git/repos/register`, tool `project_repo_add`).',
  'git.repo_occupied_stub':
    'Error: "{path}" contains an incomplete clone (a `.git` directory without commits) left by an interrupted operation. '
    + 'Delete the directory and retry the clone.',
  'git.repo_occupied_dir':
    'Error: "{path}" is a non-empty directory ({entries} entries) without a git repository. '
    + 'Choose another path or clean the directory, then retry.',
  'git.repo_path_unreadable':
    'Error: "{path}" exists but cannot be read (permissions?). Fix access to the directory or choose another path.',
  'git.clone_timeout':
    'Error: git clone did not finish within {timeout} seconds and was interrupted; no files were left behind. '
    + 'Retry, or raise `git.cloneTimeoutMs` (milliseconds) for a slow network.',
  'git.fetch_timeout':
    'Error: git fetch did not finish within {timeout} seconds and was interrupted. '
    + 'Retry, or raise `git.fetchTimeoutMs` (milliseconds) for a slow network.',
  'git.timeout':
    'Error: {tool} was interrupted by the timeout ({timeout} seconds). '
    + 'Retry with a larger `timeout` argument, raise the git local/network timeout in config, '
    + 'or run the command in the background (execute_shell with background: true). '
    + 'If the repository is left in an inconsistent state (for example a merge in progress), '
    + 'finish or abort it before retrying.',

  // --- Git worktrees: per-session рабочий каталог (ADR-114) ---
  'worktree.directory_missing':
    'The working directory of the linked git worktree "{path}" does not exist. '
    + 'The worktree was probably deleted — the session cannot continue in another directory.',
  'worktree.tool.deps_unavailable':
    'Error: the git worktree service is not available in this instance',
  'worktree.tool.no_project':
    'Error: the session has no project — git worktree operations require a project',
  'worktree.tool.list_empty': 'The project has no git worktrees',
  'worktree.tool.list_header': 'Git worktrees of the project ({count}):',
  'worktree.tool.list_row':
    'name: {name} | branch: {branch} | directory: {directory} | dirty: {dirty} | attached session: {attached} | exists: {exists}',
  'worktree.tool.created':
    'Git worktree "{name}" created on branch "{branch}" (directory: {directory}, id: {worktree_id}). '
    + 'It is not attached to any session yet — bind it with PATCH /api/v2/sessions/<sessionId> '
    + 'and the "worktreeId" field, or let the user attach it in the UI.',
  'worktree.tool.removed': 'Git worktree "{name}" removed',
  'worktree.tool.pruned':
    'Pruned git worktrees: {records} stale record(s) removed, git metadata pruned: {git_pruned}',
  'worktree.tool.force_required':
    'Error: git worktree "{name}" has uncommitted changes — repeat the call with force: true to remove it anyway',
  'worktree.tool.busy':
    'Error: git worktree "{name}" is attached to a live session ({session}) — detach the session first',
  'worktree.tool.not_found': 'Error: git worktree "{id}" not found',

  // --- Внешние события и хуки (ADR-030 / ADR-089) ---
  'event.ingested': 'Event {id} ingested from source "{source}"',
  'event.routed.bound': 'Event routed to bound session {sessionId}',
  'event.routed.ephemeral': 'Event routed to ephemeral session (agent "{agentTemplate}")',
  'event.routed.queue': 'Event queued for {owner}: {reason}',
  'event.routed.drop': 'Event dropped: {reason}',
  'event.binding.not_found': 'Event binding not found for "{key}"',
  'event.source_not_allowed': 'Event source "{source}" is not allowed',
  'event.duplicate': 'Duplicate event ignored: {dedupKey}',
  'hook.blocked': 'Hook "{hook}" blocked execution: {reason}',

  // --- Steering: форсированная отправка во время хода (ADR-104) ---
  'steer.injected': 'Message injected into the running turn',
  'steer.limit_exceeded':
    'Steering limit reached: at most {limit} injected messages per turn',
  'steer.interrupted': 'Generation interrupted — the turn continues with the new message',
  'steer.dropped_aborted':
    'Turn stopped — {count} pending intervention(s) discarded (send them again as a new message)',
  'steer.dropped_turn_ended':
    'Turn already finished — {count} pending intervention(s) discarded (send them again as a new message)',
  'steer.requeued_aborted':
    'Turn stopped — {count} pending message(s) returned to the queue',
  'steer.requeued_turn_ended':
    'Turn finished — {count} pending message(s) returned to the queue and will be processed next',

  // --- Профиль пользователя и онбординг ---
  'profile.deps_unavailable': 'Error: session manager or profiles store unavailable for {tool}',
  'profile.session_read_error': 'Error: failed to read the session',
  'profile.session_not_found': 'Error: session not found',
  'profile.user_unavailable': 'Error: the session has no owner — profile update is unavailable',
  'profile.save_error': 'Error saving the profile: {error}',
  'profile.updated': 'Profile updated ({fields}).',

  // --- Движок пайплайнов (ADR-101) ---
  'pipeline.not_found': 'Pipeline "{id}" not found',
  'pipeline.not_published': 'Pipeline "{id}" has no published version',
  'pipeline.invalid_spec': 'Invalid pipeline specification: {problems}',
  'pipeline.loop_limit': 'Pipeline run stopped: transition limit ({limit}) exceeded',
  'pipeline.cancelled': 'Pipeline run cancelled',
  'pipeline.executor_missing': 'No executor registered for step kind "{kind}"',
  'pipeline.gate_rejected': 'Step "{node}" was rejected by a human',
  'pipeline.gate_timeout': 'Waiting for step "{node}" timed out after {timeoutSec}s',
  'pipeline.step_failed': 'Step "{node}" failed: {error}',
  'pipeline.step_timeout': 'Step "{node}" timed out after {timeoutSec}s',
  'pipeline.run_not_found': 'Pipeline run "{id}" not found',
  'pipeline.invalid_state': 'Pipeline run "{id}" cannot be resumed (status: {status})',
  'pipeline.tool_not_found': 'Tool "{tool}" for step "{node}" is not registered',
  'pipeline.tool_failed': 'Tool "{tool}" of step "{node}" failed: {error}',
  'pipeline.script_failed': 'Command of step "{node}" exited with code {code}: {error}',
  'pipeline.script_no_command': 'Step "{node}" has no command to run',
  'pipeline.permission_denied': 'Step "{node}" was denied for tool "{tool}": {reason}',
  // --- Исполнитель agent-шага (ADR-101 §4) ---
  'pipeline.agent_unavailable':
    'Step "{node}" cannot run an agent: the LLM runtime is not configured (no prompt composer)',
  'pipeline.provider_not_found':
    'Step "{node}" has no LLM provider configured (provider: "{provider}")',
  'pipeline.llm_failed': 'Step "{node}" failed: LLM error ({type})',
  'pipeline.llm_unrecoverable': 'Step "{node}" failed: LLM error ({type}) is not recoverable',
  // --- Встроенные тулы пайплайнов (ADR-101) ---
  'pipeline.tool.deps_unavailable': 'Error: the pipeline runtime is unavailable for {tool}',
  'pipeline.tool.no_project':
    'No project: pipelines are available only within a project of the session',
  'pipeline.tool.forbidden':
    'Error: you do not have permission to modify this project (owner or editor role required)',
  'pipeline.tool.not_found': 'Pipeline "{id}" not found',
  'pipeline.tool.already_running':
    'Pipeline "{id}" already has a running execution — wait for it to finish',
  'pipeline.tool.invalid_spec': 'Invalid pipeline specification: {problems}',
  'pipeline.tool.not_published': 'Pipeline "{id}" has no published version',
  'pipeline.tool.run_not_found': 'Pipeline run "{id}" not found',
  'pipeline.tool.run_foreign': 'Pipeline run "{id}" belongs to another project',
  'pipeline.tool.run_not_waiting':
    'Pipeline run "{id}" is not waiting for a human decision (status: {status})',
  'pipeline.tool.template_not_found': 'Pipeline template "{id}" not found',
  'pipeline.tool.template_unsupported':
    'Pipeline template "{id}" cannot be instantiated: {problems}',
  'pipeline.tool.saved': 'Pipeline draft saved: {id} (version {version})',
  'pipeline.tool.published': 'Pipeline version {version} published: {id}',
  'pipeline.tool.deleted': 'Pipeline deleted: {id}',
  'pipeline.tool.run_started': 'Pipeline run started: {run_id}',
  'pipeline.tool.run_resumed': 'Pipeline run {run_id}: the human decision was applied',
  'pipeline.tool.run_cancelled': 'Pipeline run cancelled: {run_id}',
  'pipeline.tool.instantiated': 'Pipeline created from the template: {id}',
  'pipeline.tool.list_empty': 'No pipelines in the project',
  'pipeline.tool.runs_empty': 'No pipeline runs',
  'pipeline.tool.templates_empty': 'No pipeline templates in the instance',

  // --- Встроенные тулы расписаний (ADR-051) ---
  'schedule.tool.deps_unavailable': 'Error: the schedule runtime is unavailable for {tool}',
  'schedule.tool.forbidden':
    'Error: you do not have permission to modify this schedule (owner or project editor role required)',
  'schedule.tool.not_found': 'Schedule "{id}" not found',
  'schedule.tool.invalid': 'Invalid schedule: {problems}',
  'schedule.tool.saved': 'Schedule saved: {id}',
  'schedule.tool.deleted': 'Schedule deleted: {id}',
  'schedule.tool.ran': 'Schedule "{id}" triggered (status: {status})',
  'schedule.tool.list_empty': 'No schedules',
  'schedule.tool.jobs_empty': 'No schedule runs',
  'schedule.tool.target_forbidden': 'The target of the schedule is not allowed: {reason}',
  'schedule.tool.not_published': 'Pipeline "{id}" has no published version',

  // --- Встроенные тулы таймеров и будильников (PROP-141, этап 6) ---
  'timer.tool.deps_unavailable':
    'Error: the automation service (timers and alarms) is unavailable in this session',
  'timer.tool.no_project':
    'Error: automations require a project — this session has no project, so timers and alarms cannot be created',
  'timer.tool.not_found': 'Error: {noun} "{id}" not found',
  'timer.tool.created': '{noun} "{id}" created — fires at {fires_at}',
  'timer.tool.updated': '{noun} "{id}" updated',
  'timer.tool.cancelled': 'Timer "{id}" cancelled',
  'timer.tool.stopped': '{noun} "{id}" stopped — it will not fire again',
  'timer.tool.already_fired': '{noun} "{id}" has already fired — it will not fire again',
  'timer.tool.already_stopped': '{noun} "{id}" is already stopped',
  'timer.tool.deleted': '{noun} "{id}" deleted',
  'timer.tool.show_header': 'Automation "{id}":',
  'timer.tool.duplicate':
    'Error: an active {noun} with the same comment and name already exists: "{id}". '
    + 'Pass allow_duplicate: true to create another one.',
  'timer.tool.wrong_kind':
    'Error: "{id}" is {actual}, not {expected} — use the {expected} tool (or its {expected}_id parameter)',
  'timer.tool.time_in_past':
    'Error: the fire time is in the past — choose a future time (the server local time zone is used when `at` has no offset)',
  'timer.tool.not_active':
    'Error: this automation is already finished or stopped and cannot be updated — create a new one',
  'timer.tool.list_header': 'Automations ({count}):',
  'timer.tool.list_empty': 'No automations of this kind',
  'timer.tool.invalid_comment':
    'Error: invalid comment — the comment must be 1-500 characters and must explain what to do when the automation fires',
  'timer.tool.invalid_interval':
    'Error: invalid interval — "{field}" must be a whole number of seconds (10…2592000)',
  'timer.tool.invalid_time':
    'Error: invalid time — "{field}" must be in the HH:MM format (00:00-23:59)',
  'timer.tool.invalid_timezone':
    'Error: invalid timezone — "{field}" is not a known IANA timezone (for example Europe/Moscow)',
  'timer.tool.invalid_horizon':
    'Error: out of range — "{field}" is beyond the 30-day horizon of a one-shot automation',
  'timer.tool.invalid_target':
    'Error: invalid fire time — "{field}" does not point to a valid moment',
  'timer.tool.limit_exceeded':
    'Error: limit exceeded — at most {limit} active automations per session',

  // --- Исполнение (ADR-077) ---
  'execution.remote_url_required':
    'Remote execution mode (execution.mode=remote) requires at least one executor address (execution.remote.url / SYNTH_EXECUTION_REMOTE_URL).',
  'execution.remote_unavailable':
    'Remote execution mode (execution.mode=remote) is unavailable: {reason}',

  // --- Вопрос пользователю и фоновые процессы (этап 1 roadmap 0.13) ---
  'question.answered': 'The user answered the questions: {answers}. Continue with the answers.',
  'question.cancelled': 'The user cancelled the question: {reason}',
  'question.timeout': 'The question expired by timeout',
  'question.deps_unavailable': 'The question mechanism is unavailable in this build',
  // ADR-155 (аддендум B1): служебная реплика-продолжение после ответа на вопрос,
  // дождавшийся рестарта инстанса: результат вопроса уже в истории (резолвер
  // начала хода), а ход надо поднять — очередь получила это сообщение.
  'question.answer.notice':
    '[QUESTION ANSWERED] The user has answered the question above. Continue the work using those answers; do not ask the same question again.',
  // Фоновая работа (ADR-111): короткий факт запуска. Правило поведения
  // («не опрашивай статус, уведомление придёт само, продолжай») живёт в
  // системном блоке `background` (prompts/system/BACKGROUND.{lang}.md), а не
  // дублируется в каждом результате инструмента.
  'background.started.process':
    'Command started in the background (processId: {id}). Output: {log}. You will be notified automatically.',
  'background.started.subagent':
    'The subagent is running in the background (sessionID: {id}). You will be notified automatically.',
  // Перевод в фон **по инициативе пользователя** (кнопка «В фон», `ctrl+b`,
  // `POST /sessions/:id/background`): это не агентский запуск (`background: true`),
  // поэтому текст объясняет причину перевода. Авто-detach из-за нового
  // сообщения получает собственный ключ — не переиспользовать пользовательский
  // текст.
  'background.detached.process':
    "Execution moved to the background at the user's request (processId: {id}). Output: {log}. You will be notified automatically.",
  'background.detached.subagent':
    "The subagent's execution moved to the background at the user's request (sessionID: {id}). You will be notified automatically.",
  // Авто-detach из-за нового сообщения пользователя (`steer`/`interrupt`):
  // сообщение ждёт обработки следом — модель должна знать именно это.
  'background.detached.process_message':
    "Execution moved to the background because of a new user message (processId: {id}). Output: {log}. The user's message will be handled next; you will be notified when the command finishes.",
  'background.detached.subagent_message':
    "The subagent's execution moved to the background because of a new user message (sessionID: {id}). The user's message will be handled next; you will be notified when the subagent finishes.",
  'process.deps_unavailable': 'Background processes are unavailable in this build',
  'process.background_limit':
    'The limit of background processes for this session has been reached ({limit}). Wait for a running process to finish or stop it.',
  'process.background_unsupported':
    'Background execution is unavailable in the current execution mode',
  'process.background_disabled': 'Background processes are disabled (background.enabled: false)',
  'process.tool.empty': 'No background runs',
  'process.tool.not_found': 'Background run "{id}" not found',
  'process.tool.deps_unavailable': 'The background run registry is unavailable in this build',
  'process.tool.header': 'Background runs ({count}):',
  'process.tool.no_log': 'There is no log for this background run',
  'process.tool.child_history':
    'The history of the child session {child_session} is available via the read_session_reference tool',
  'process.tool.not_running': 'Background run "{id}" is not running',
  'process.tool.running': 'Background run "{id}" is still running — stop it first with process_stop',
  'process.tool.stopping': 'Stop requested for background run "{id}"',
  'process.tool.deleted': 'Background run "{id}" deleted',

  // --- Повторная привязка файла из workspace (ADR-115) ---
  // Тул `attach_workspace_file`: текст доставленного user-сообщения и результаты
  // привязки/отказов. Канал LLM — en (ADR-041); UI переводит по `metadata.i18n`.
  'attach.message.from_workspace': 'File from the working directory: {path}',
  'attach.tool.attached':
    'File "{path}" attached; it will be available to the model on the next step of this turn',
  'attach.tool.deps_unavailable': 'Attachments are unavailable in this build',
  'attach.tool.delivery_unavailable':
    'File was uploaded, but message delivery to the session is unavailable in this context — the model will not see it',
  'attach.tool.disabled': 'Attachments are disabled on this instance',
  'attach.tool.not_found': 'File or attachment "{path}" not found',
  'attach.tool.not_a_file': '"{path}" is not a file',
  'attach.tool.too_large': 'File "{path}" is {size} bytes — the attachment limit is {limit} bytes',
  'attach.tool.unsupported_mime': 'File "{path}" cannot be attached: {detail}',
  'attach.tool.modality_unsupported':
    'File "{path}" is not attached: the current model does not accept {modality} attachments. '
    + 'Assign an auxiliary model for this modality (Settings → "Multimodal input", modalityModels) '
    + 'or ask the user to send the text or a description — re-attaching the file will not help',
  'attach.tool.unrecognized': 'File "{path}" format was not recognized — it cannot be attached',

  // --- Отправка файла в ответе (ADR-115): тул `send_attachment` ---
  // Файл из workspace уходит в blob-хранилище и прикрепляется к **финальному**
  // сообщению хода: шлюз (Telegram/VK) получает его в `stream.done.attachments`.
  'attach.tool.queued':
    'File "{name}" will be sent as an attachment of the reply at the end of this turn',

  // --- Сохранение вложения в workspace (ADR-115): тул `save_attachment` ---
  // Байты берутся из blob-хранилища по ссылке из медиа-части сессии; файл
  // публикуется в workspace без перезаписи существующего.
  'attach.tool.saved': 'Attachment saved to "{path}" ({size} bytes)',
  'attach.tool.ambiguous':
    'Several attachments match "{query}": {list}. Pass sha256 to pick one exactly',
  'attach.tool.no_attachment': 'This session has no media attachments',
  'attach.tool.exists':
    'File "{path}" already exists in the working directory — pass another path to save the attachment',
  'attach.tool.save_failed': 'Failed to save the attachment: {error}',

  // --- Каталог моделей для агента (ADR-115) ---
  // Тул `list_models`: компактный каталог моделей инстанса (модальности,
  // текущая пара, назначения aux-моделей). Канал LLM — en (ADR-041);
  // строки списка собираются в коде, локализуются заголовок и хвосты.
  'models.list.header': 'Models (filter: {filter}; shown {shown} of {total}):',
  'models.list.current': 'Current: {model} ({modalities})',
  'models.list.defaults': 'Assigned by modality: {assignments}',
  'models.list.skipped': 'Skipped models with unknown modalities: {count}',
  'models.list.empty': 'No models found',
  'models.list.provider_unknown': 'Provider "{provider}" not found in the model catalog',
  'models.list.deps_unavailable': 'The model catalog is unavailable in this build',
  'models.list.unavailable': 'The model catalog is unavailable: {reason}',

  // --- Инстанс и MCP-реестр (Workstream A1) ---
  'instance.deps_unavailable': 'Error: instance/MCP dependencies are unavailable for {tool}',
  'instance.info': 'Instance information:\n{json}',
  'instance.mcp_list': 'MCP servers ({count}):\n{json}',
  'instance.mcp_not_found': 'MCP server "{name}" is not configured. Available servers: {available}',
  'instance.mcp_test_ok': 'MCP server "{name}" is reachable; tools: {count}.',
  'instance.mcp_test_failed': 'MCP server "{name}" check failed: {error}',

  // --- Write-мутации MCP (Workstream A2) ---
  'instance.mcp_add.added': 'MCP server "{name}" added ({origin}). It is not enabled for the session; call synth_mcp_enable to use it.',
  'instance.mcp_update.updated': 'MCP server "{name}" updated.',
  'instance.mcp_remove.removed': 'MCP server "{name}" removed.',
  'instance.mcp_enable.session_ok': 'MCP server "{name}" for the session: {enabled}.',
  'instance.mcp_enable.project_ok': 'MCP server "{name}" for the project: {enabled}.',
  'instance.mcp_enable.instance_ok': 'MCP server "{name}" at the instance level: {enabled}.',
  'instance.mcp_enable.no_project': 'No project: the project-level MCP switch is available only within a project',
  'instance.mcp_enable.no_session': 'Error: the current session is unavailable',
  'instance.mcp_enable.session_forbidden': 'Error: only the session owner (or ADMIN/LEAD) can change MCP settings for this session',
  'instance.mcp_reconnect.ok': 'MCP server "{name}" reconnected; tools: {count}.',
  'instance.mcp_reconnect.failed': 'MCP server "{name}" did not reconnect: {error}',
  'instance.mcp.forbidden': 'Error: not enough permissions for this MCP operation (record author, or ADMIN/LEAD required)',
  'instance.mcp.instance_forbidden': 'Error: this MCP operation requires ADMIN (instance records, stdio, instance master flag)',
  'instance.mcp.project_forbidden': 'Error: you do not have permission to change this project (owner or editor role required)',
  'instance.mcp.credential_unsupported': 'Error: credential-backed MCP auth is not supported by this tool — bind the credential via the UI/API',
  'instance.mcp.secret_header': 'Error: MCP config contains plaintext secret headers: {error}',
  'instance.mcp.secret_denied': 'Error: the vault secret of this connector cannot be used: {reason}',
  'instance.mcp.network_denied': 'Error: MCP network policy denied {url}: {reason}. Add a local service as origin "instance" (ADMIN) or add an exception in settings.',
  'instance.mcp.invalid_config': 'Error: invalid MCP config: {error}',
  'instance.mcp.exists': 'Error: MCP server "{name}" already exists',

  // --- Реестр агентов инстанса (самообслуживание из чата) ---
  // Тул `synth_agent_*`: чтение состава реестра и запись определений/ролей.
  // Канал LLM — en (ADR-041); ru-переводы — в словаре UI.
  'agent.deps_unavailable': 'Error: the agent registry is unavailable for {tool}',
  'agent.registry_unavailable': 'Error: could not read the agent registry: {error}',
  'agent.forbidden': 'Error: this agent registry operation requires ADMIN (in standalone the local owner is admin)',
  'agent.invalid_id': 'Error: invalid agent id "{id}" — lowercase latin letters, digits, "-" and "_" only',
  'agent.invalid_effort': 'Error: invalid effort tier; allowed values: {levels}',
  'agent.invalid_role_file': 'Error: role file name "{file}" must be a plain file name without paths or ".."',
  'agent.role_unavailable':
    'Error: the role prompt cannot be written for {file}: the context file port is not connected',
  'agent.role_write_failed': 'Error: failed to write the agent role file {file}: {error}',
  'agent.save_failed': 'Error: failed to save agent "{id}": {error}',
  'agent.save.created': 'Agent "{id}" created.',
  'agent.save.updated': 'Agent "{id}" updated.',
  'agent.not_found': 'Error: agent "{id}" not found. Available agents: {available}',
  'agent.override_not_found': 'Error: agent "{id}" has no stored override to reset',
  'agent.list': 'Agents ({count}):\n{json}',
  'agent.get': 'Agent "{id}":\n{json}',
  'agent.delete.deleted': 'Agent "{id}" deleted.',
  'agent.delete.reset': 'Agent "{id}" reset to the builtin definition.',
  'agent.enable.ok': 'Agent "{id}" enabled: {enabled}.',
  'agent.import.source_required':
    'Error: pass either a markdown file path or the markdown content to import',
  'agent.import.source_ambiguous': 'Error: pass only one source — either path or content, not both',
  'agent.import.path_outside': 'Error: import path is outside the session perimeter: {path}',
  'agent.import.read_failed': 'Error: failed to read {path}: {error}',
  'agent.import.invalid_frontmatter': 'Error: invalid markdown frontmatter: {error}',
  'agent.import.no_id':
    'Error: the agent id is missing — add `id` to the frontmatter or import from a named .md file',
  'agent.import.warning_skill':
    'permission "{name}" is not mapped: skills have no capability — bind them through `groups`',
  'agent.import.warning_permission': 'permission "{name}" is not mapped to any core capability',
  'agent.import.dry_run': 'Import preview for agent "{id}" (nothing was written):\n{json}',
  'agent.import.imported': 'Agent "{id}" imported. Warnings: {warnings}',
  'agent.import.updated': 'Agent "{id}" updated from an import. Warnings: {warnings}',

  // --- Обслуживание инстанса из чата (ADR-091/ADR-092: бэкапы, восстановление,
  // doctor, рестарт, журнал). Реюз сервисного слоя `maintenance/*` и
  // `server/restart.ts`; восстановление — офлайн-операция (применяется при
  // следующем старте), секреты в отчётах — только флагом. Канал LLM — en
  // (ADR-041); ru-переводы — в словаре UI.
  'maintenance.deps_unavailable': 'Error: maintenance dependencies are unavailable for {tool}',
  'maintenance.forbidden':
    'Error: this maintenance operation requires ADMIN (in standalone the local owner is admin)',
  'maintenance.read_failed': 'Error: could not read maintenance data ({op}): {error}',
  'maintenance.confirm_required': 'Error: confirmation is required — pass confirm: true',
  'maintenance.not_found': 'Error: {target} "{name}" not found',
  'maintenance.invalid_archive':
    'Error: archive "{archive}" cannot be used for restore: {reason}',
  'maintenance.restore.workspace_mismatch':
    'the archive workspace flag differs from the request (archive: {workspace}) — restore applies exactly what the archive contains',
  'maintenance.status': 'Instance maintenance status:\n{json}',
  'maintenance.doctor':
    'Instance checks: {summary} (warn: {warn}, fail: {fail}, skipped: {skipped})\n{json}',
  'maintenance.backup.list': 'Backups ({count}):\n{json}',
  'maintenance.backup.created':
    'Backup created: {name} ({bytes} bytes; secrets: {secrets}, workspace: {workspace}, encrypted: {encrypted}, entries: {entries}). The archive contents are not returned.',
  'maintenance.backup.failed': 'Error: failed to create the backup: {error}',
  'maintenance.restore.scheduled':
    'Restore of "{archive}" is scheduled: it applies on the next instance start (the data directory is not touched while the process runs). Warnings: {warnings}',
  'maintenance.restore.cancelled': 'The pending restore request is cancelled.',
  'maintenance.restore.none': 'There is no pending restore request to cancel.',
  'maintenance.restore.failed': 'Error: failed to change the restore request: {error}',
  'maintenance.restart.requested':
    'Restart requested (mode: {mode}, id: {restartId}). WARNING: the current turn and all active streams are interrupted — the process exits with code 75 and the supervisor starts it again. Reconnect in a few seconds and verify the instance with synth_maintenance_status.',
  'maintenance.restart_unsupported':
    'Error: restart is unavailable on this instance (mode: {mode}; reason: {reason}). Ask the operator to run the instance under a supervisor (SYNTH_RESTART_MODE=process|supervisor).',
  'maintenance.restart.failed': 'Error: restart request failed: {error}',
  'maintenance.audit.list': 'Maintenance journal ({count}):\n{json}',

  // --- Диагностика сессии (только чтение) ---
  // `synth_session_inspect`/`synth_permission_journal`/`synth_session_pending`/
  // `synth_session_history`: разбор «почему спросило / почему отказало».
  // Снимки — метаданные и решения, без секретов; текст сообщений истории —
  // только по явному `include_text`.
  'diagnostics.tool.deps_unavailable':
    'Error: session diagnostics are unavailable in this build ({tool})',
  'diagnostics.session.inspect': 'Session diagnostics for {id}:\n{json}',
  'diagnostics.session.inspect_list': 'Session diagnostics ({count}):\n{json}',
  'diagnostics.permission.journal': 'Permission decisions ({count}):\n{json}',
  'diagnostics.permission.journal_empty':
    'No permission decisions in the journal for the visible sessions (the journal is empty or none of its entries belong to a session you can read).',
  'diagnostics.pending.list': 'Pending approvals ({count}):\n{json}',
  'diagnostics.pending.empty': 'No approvals are pending: nothing is waiting for a decision.',
  'diagnostics.history.summary':
    'History tail of session {id} (last {tail} of {total} messages):\n{json}',
  'diagnostics.history.empty': 'Session {id} has no messages yet.',
  // Поиск по истории (`synth_search`).
  'search.tool.hits': 'Search "{query}" ({scope}): {count} hit(s).\n{json}',
  'search.tool.empty': 'Search "{query}" ({scope}): nothing found.',
  'search.tool.query_too_short':
    'Error: query must contain at least one term of 3 or more characters',
  'search.tool.project_required':
    'Error: no project to search (pass project_id or use scope "all")',
  'search.tool.project_not_found': 'Error: project {id} not found or not accessible',
  'diagnostics.debug.summary':
    'Debug data of message {message_id} (session {session_id}):\n{json}',
  'diagnostics.debug.section':
    'Debug section "{section}" of message {message_id}:\n{json}',
  'diagnostics.debug.no_debug_data':
    'Message {message_id} has no debug data (debug is disabled or the message was produced without debug enabled).',
  'diagnostics.debug.no_debug_messages':
    'Session {id} has no messages with debug data (debug is disabled or no message was produced with debug enabled).',
  'diagnostics.debug.message_not_found':
    'Error: message {message_id} not found in session {session_id}',
  'diagnostics.debug.section_missing':
    'Error: section "{section}" is not present in the debug data of message {message_id}. Available sections: {sections}',

  // --- Секреты vault из чата (ADR-151) ---
  // Значение секрета не возвращается ни одним ключом: наружу идут метаданные
  // (`VaultSecretMeta` с необратимой маской), ссылки и счётчики. Тексты ошибок
  // несут машинный код (`FORBIDDEN`/`NOT_FOUND`/`SECRET_IN_USE`/…) и адрес
  // записи — значения в них нет по конструкции.
  'secrets.tool.deps_unavailable':
    'Error: the vault secrets port is unavailable in this build ({tool})',
  'secrets.forbidden':
    'Error: FORBIDDEN — insufficient rights for a vault secret operation (scope: {scope})',
  'secrets.not_found': 'Error: NOT_FOUND — secret {id} not found in scope {scope}',
  'secrets.project_required':
    'Error: PROJECT_REQUIRED — a project-scoped secret requires projectId',
  'secrets.scope_mismatch':
    'Error: SCOPE_MISMATCH — an instance-scoped secret does not accept projectId, a project secret requires it',
  'secrets.duplicate_name': 'Error: CONFLICT — a secret named {name} already exists in this scope',
  'secrets.in_use':
    'Error: SECRET_IN_USE — secret {name} is still referenced: {refs}. Remove the references first, or pass force: true to delete it anyway.',
  'secrets.invalid': 'Error: INVALID — the vault rejected the request: {error}',
  'secrets.vault_unavailable':
    'Error: VAULT_UNAVAILABLE — the vault operation failed ({code}): {error}',
  'secrets.list': 'Vault secrets ({count} of {total}):\n{json}',
  'secrets.list_empty': 'No vault secrets in the requested scope.',
  'secrets.get': 'Vault secret {id}:\n{json}',
  'secrets.refs': 'References of secret {id} ({count}):\n{json}',
  'secrets.refs_empty': 'Secret {id} has no references — removing it is safe.',
  'secrets.create.created':
    'Secret {name} created ({id}, scope: {scope}). The value is stored encrypted and is never returned.',
  'secrets.create.pending':
    'Secret {name} created without a value ({id}, scope: {scope}, state: {state}). Ask the user to fill the value in (UI or synth_secret_rotate) — until then every consumer gets SECRET_NOT_INITIALIZED.',
  'secrets.update.updated': 'Secret {name} updated ({id}). The value was not touched.',
  'secrets.rotate.rotated': 'Secret {name} rotated ({id}, rotatedAt: {rotatedAt}).',
  'secrets.revoke.revoked':
    'Secret {name} revoked ({id}, state: {state}). The material is kept, but consumers are refused (SECRET_REVOKED) until synth_secret_restore.',
  'secrets.restore.restored':
    'Secret {name} restored ({id}, state: {state}). The value was not reissued — rotate it if the material must change.',
  'secrets.delete.removed': 'Secret {name} removed ({id}).',
  'secrets.not_initialized':
    'Error: SECRET_NOT_INITIALIZED — secret {id} has no value yet (scope: {scope}); fill it in with synth_secret_rotate',
  'secrets.revoked':
    'Error: SECRET_REVOKED — secret {id} is revoked (scope: {scope}); restore it with synth_secret_restore',

  // --- Интерактивные терминалы (PROP-132, Ф5) ---
  'terminal.tool.deps_unavailable':
    'Error: the terminal service is not available in this session',
  'terminal.tool.disabled':
    'Error: interactive terminals are disabled on this instance (terminal.enabled = false)',
  'terminal.tool.project_required':
    'Error: the current session has no project — interactive terminals are project resources',
  'terminal.tool.empty': 'No terminals',
  'terminal.tool.header': 'Terminals ({count}):',
  'terminal.tool.not_found': 'Error: terminal {id} not found',
  'terminal.tool.no_output': 'The terminal has not produced any output yet',
  'terminal.tool.opened': 'Terminal {id} is open (use terminal_write to send input, terminal_read to read the output)',
  'terminal.tool.written': 'Input sent to terminal {id}',
  'terminal.tool.signalled': 'Sent signal {signal} to terminal {terminal_id}',
  'terminal.tool.closed': 'Terminal {id} is closed',
  'terminal.tool.command_denied':
    'Error: the command is forbidden by the shell policy and was not sent to the terminal: {reason}',
  'terminal.tool.command_requires_approval':
    'Error: the command requires user approval and was not sent to the terminal: {reason}. '
    + 'Use execute_shell for such commands — it asks the user for confirmation.',
  'terminal.tool.limit':
    'Error: the terminal limit is exhausted ({limit}) — close an unused terminal and try again',
  'terminal.tool.unavailable':
    'Error: interactive terminals are unavailable in this environment: {reason}',
  // --- Запуски команд в терминале (PROP-132, Ф5) ---
  'terminal.tool.history_empty': 'The terminal output history is empty',
  'terminal.tool.snapshot_empty':
    'The terminal screen is empty — no visible content (the program has not drawn anything yet)',
  'terminal.tool.run_background_started':
    'Run {run_id} started in the terminal — the result will be delivered to the chat automatically',
  'terminal.tool.run_result_header': 'Run {run_id} (status: {status})',
  'terminal.tool.run_finished':
    'Terminal {terminal_id}: the command finished (exit {exit_code})',
  'terminal.tool.run_timeout':
    'Terminal {terminal_id}: the command did not finish within {timeout} seconds (timeout)',
  'terminal.tool.run_exited':
    'Terminal {terminal_id}: the terminal exited while the command was running',
  'terminal.tool.run_still_running':
    'The command is still running in terminal {terminal_id} (run {run_id}): it was NOT killed, '
    + 'the terminal is busy — the next terminal_run in it will fail with run_busy. '
    + 'To stop the command, send Ctrl+C via terminal_write.',
  'terminal.tool.run_busy':
    'Error: another run is already active in terminal {terminal_id} — wait for it to finish',
  'terminal.tool.foreground_app':
    'Error: the terminal is running a full-screen application (tmux, vim, less, top, htop, watch — '
    + 'alt-screen or full-screen repaint): a wrapped command cannot be tracked there. '
    + 'Use terminal_write + terminal_snapshot, or open a separate terminal',
  'terminal.tool.foreground_busy':
    'Error: terminal {terminal_id} is busy with "{command}" — a wrapped command would go into its input. '
    + 'Wait until it finishes, or interrupt it with Ctrl+C (terminal_signal INT), '
    + 'or open a separate terminal',
  'terminal.tool.exit_code': 'Exit code: {exit_code}',

  // --- Скрипты проекта (`!`-запуск, ADR-126 §5) ---
  'script.tool.deps_unavailable': 'Project scripts are unavailable in this build',
  'script.tool.run_hint':
    'The log of the run is available via process_logs; stop it via process_stop',
  'script.tool.empty': 'No declared scripts',
  'script.tool.header': 'Declared scripts ({count}):',
  'script.tool.audit_failed':
    'The execution audit log is enabled, but the entry could not be written ({reason}); '
    + 'the script was not started. Fix the audit log path/storage or disable security.commandAudit and retry.',
  'script.not_found': 'Script "{name}" is not declared',
  'script.untrusted': 'Script "{name}" is unavailable: the project directory is not trusted',
  'script.denied': 'Script "{name}" is denied by the permission rules',
  'script.args_not_allowed': 'Script "{name}" does not accept arguments',
  'script.args_invalid': 'Arguments of script "{name}" could not be parsed',
  'script.cwd_outside': 'Working directory of script "{name}" is outside the session perimeter',
  'script.background_disabled':
    'Background execution of script "{name}" is unavailable in the current execution mode',
  'script.started': 'Script "{name}" started in the background (run: {run})',
  'script.plan_blocked': 'Scripts cannot be started in plan mode — only the list is available',
  'script.gateway_unsupported':
    'Scripts can only be started from the Synth UI — this message came from an external channel',
} as const satisfies Record<SystemMessageKey, string>;

export type SystemMessageKey = EngineMessageKey;

/** Интерполяция `{param}` в шаблоне. Неизвестные плейсхолдеры остаются как есть. */
function interpolate(template: string, params?: Record<string, string>): string {
  if (!params) return template;
  let out = template;
  for (const [name, value] of Object.entries(params)) {
    out = out.split(`{${name}}`).join(value);
  }
  return out;
}

/**
 * Возвращает en-текст системного сообщения по ключу с интерполяцией.
 * Неизвестный ключ → fallback на сам ключ (никогда не undefined).
 */
export function t(key: SystemMessageKey, params?: Record<string, string>): string {
  const template = SYSTEM_MESSAGES[key];
  if (template === undefined) return key;
  return interpolate(template, params);
}

/**
 * metadata.i18n для сообщения/tool_result: ключ + параметры подстановки.
 * Помимо ключей словаря допускаются динамические ключи (например
 * `security.{messageId}` из prompts/security/*.md).
 */
export function i18n(key: SystemMessageKey | (string & {}), params?: Record<string, string>): MessageI18n {
  return params ? { key, params } : { key };
}

/** Проверка существования ключа в словаре. */
export function hasSystemMessage(key: string): key is SystemMessageKey {
  return Object.prototype.hasOwnProperty.call(SYSTEM_MESSAGES, key);
}
