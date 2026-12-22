import type { ToolDefinition } from '@itphx/synth-shared';
import { ToolRegistry } from './registry.js';
import { readFileTool, listDirectoryTool, globTool } from './fs-read.js';
import { writeFileTool, editFileTool, createDirectoryTool, deleteFileTool } from './fs-write.js';
// Атомарная мультифайловая правка в формате JSON-правок (всё-или-ничего).
import { patchTool } from './patch.js';
import { executeShellTool } from './shell.js';
// PROP-135 слайс 5a: разовый запуск команд в отдельном профиле (пул `sandbox`).
import { sandboxExecTool } from './sandbox-exec.js';
import { grepFilesTool } from './search.js';
import { webFetchTool, webSearchTool } from './web.js';
// Встроенные browser-тулы (D1): навигация/снимок/закрытие — через порт
// исполнения в проектный пул класса `browser` (без MCP-discovery).
import { browserTools } from './browser.js';
import {
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  gitCommitTool,
  gitPushTool,
  gitPullTool,
  gitCheckoutTool,
  gitBranchListTool,
  gitShowTool,
  gitBlameTool,
  gitStashTool,
} from './git.js';
import { taskTool } from './task.js';
import { skillTool } from './skill.js';
import { classifyConversationTool } from './classify-conversation.js';
import { readSessionReferenceTool } from './read-reference.js';
import { getProjectInfoTool, listReposTool } from './project-context.js';
// Проекты/сессии для агента: список, поиск по имени, сведения и переименование
// текущей сессии (агент больше не просит id проекта у пользователя).
import { listProjectsTool, getProjectTool } from './project-query.js';
import { listSessionsTool, getSessionInfoTool, sessionRenameTool } from './session-manage.js';
// Workstream A1: read-only инстанс/MCP — сведения об инстансе, реестр и проверка.
import { synthInfoTool, synthMcpListTool, synthMcpTestTool } from './instance.js';
// Workstream A2: write-мутации MCP (add/update/remove/enable/reconnect).
import {
  synthMcpAddTool,
  synthMcpUpdateTool,
  synthMcpRemoveTool,
  synthMcpEnableTool,
  synthMcpReconnectTool,
} from './instance-mcp.js';
// Самообслуживание реестра агентов из чата: чтение состава и запись
// определений/ролей (write — только ADMIN, plan-режим блокирует write-имена).
import {
  synthAgentListTool,
  synthAgentGetTool,
  synthAgentSaveTool,
  synthAgentDeleteTool,
  synthAgentEnableTool,
  synthAgentImportTool,
} from './instance-agents.js';
import type { InstanceAgentsExtra } from './instance-agents.js';
export type { InstanceAgentsExtra };
// ADR-091/ADR-092: обслуживание инстанса из чата — статус/doctor/бэкапы/
// восстановление/рестарт/журнал (write — только ADMIN, plan-режим блокирует
// write-имена; сервисный слой `maintenance/*` переиспользуется как есть).
import {
  synthMaintenanceStatusTool,
  synthMaintenanceDoctorTool,
  synthBackupListTool,
  synthBackupCreateTool,
  synthRestoreRequestTool,
  synthRestoreCancelTool,
  synthRestartRequestTool,
  synthMaintenanceAuditTool,
} from './instance-maintenance.js';
import type { InstanceMaintenanceExtra, MaintenanceToolsDeps } from './instance-maintenance.js';
export type { InstanceMaintenanceExtra, MaintenanceToolsDeps };
// ADR-092: сессии инстанса из чата — снимок работы (`synth_sessions_active`),
// «Стоп» (`synth_session_stop`) и возобновление (`synth_session_resume`):
// write-имена блокируются permission-слоем в plan-режиме, доступ — владелец
// сессии или ADMIN инстанса.
import {
  synthSessionsActiveTool,
  synthSessionStopTool,
  synthSessionResumeTool,
} from './instance-sessions.js';
export type {
  SessionControlDeps,
  SessionControlExtra,
  SubagentResumeOutcome,
} from './instance-sessions.js';
// Диагностика сессии (только чтение): эффективные права с источником,
// журнал решений, ожидающие подтверждения, сводка хвоста истории
// (`synth_session_inspect`/`synth_permission_journal`/`synth_session_pending`/
// `synth_session_history`). Доступ — по правилу чтения HTTP-границы (`isSessionVisible`):
// владелец, проектное чтение, сессия без владельца, ADMIN/LEAD; AUDITOR не elevated.
import {
  synthSessionInspectTool,
  synthPermissionJournalTool,
  synthSessionPendingTool,
  synthSessionHistoryTool,
  synthSessionDebugTool,
} from './instance-diagnostics.js';
import { synthSearchTool } from './instance-search.js';
export type { DiagnosticsDeps, DiagnosticsExtra } from './instance-diagnostics.js';
// ADR-151: секреты vault из чата — метаданные/ссылки (чтение) и
// create/update/rotate/delete (запись; значение — только на вход).
import {
  synthSecretListTool,
  synthSecretGetTool,
  synthSecretRefsTool,
  synthSecretCreateTool,
  synthSecretUpdateTool,
  synthSecretRotateTool,
  // ADR-151: отзыв и возврат в строй — отдельные тулы (значение не перевыпускается).
  synthSecretRevokeTool,
  synthSecretRestoreTool,
  synthSecretDeleteTool,
} from './instance-secrets.js';
export type { InstanceSecretsExtra } from './instance-secrets.js';
import { planEnterTool, planExitTool, planReadTool, planListTool, planWriteTool } from './plan.js';
// Режим предъявления тулов `search`: поиск и загрузка deferred-тулов.
import { toolSearchTool } from './tool-search.js';
import {
  todoWriteTool, todoListTool, todoAddTool, todoUpdateTool, todoDeleteTool,
  todoReorderTool, todoClearTool,
} from './todo.js';
import { profileUpdateTool } from './profile-update.js';
// Этап 1 roadmap 0.13 (блок 3): вопрос пользователю посреди хода.
import { questionTool } from './question.js';
import {
  projectCreateTool, projectAttachTool, projectUpdateTool, projectWorkspaceSetTool,
  projectLogWriteTool, projectLogUpdateTool, projectLogDeleteTool, projectLogReadTool,
  projectInvariantsReadTool, projectInvariantsWriteTool,
  projectInvariantsAddTool, projectInvariantsUpdateTool, projectInvariantsRemoveTool,
} from './project-manage.js';
import { projectRepoCloneTool, projectRepoInitTool, projectRepoAddTool, projectRepoFetchTool, projectRepoRemoveTool } from './project-repos.js';
// ADR-101: пайплайны проекта — чтение и авторство (спецификация, версии).
import {
  pipelineListTool,
  pipelineGetTool,
  pipelineSaveTool,
  pipelinePublishTool,
  pipelineDeleteTool,
} from './pipeline-authoring.js';
// ADR-101: прогоны пайплайнов — запуск, статус, список, HITL-решение, отмена.
import {
  pipelineRunTool,
  pipelineRunStatusTool,
  pipelineRunListTool,
  pipelineRunResumeTool,
  pipelineRunCancelTool,
} from './pipeline-runs.js';
// ADR-101: шаблоны пайплайнов — список шаблонов инстанца и инстанцирование.
import { pipelineTemplatesTool, pipelineInstantiateTool } from './pipeline-templates.js';
// ADR-051: расписания планировщика — чтение, авторство, запуск, журнал.
import {
  scheduleListTool,
  scheduleGetTool,
  scheduleSaveTool,
  scheduleDeleteTool,
  scheduleRunTool,
  scheduleJobsTool,
} from './schedules.js';
// Этап 1 roadmap 0.13 (блок 16): реестр фоновых прогонов — список/лог/управление.
import {
  processListTool,
  processLogsTool,
  processStopTool,
  processDeleteTool,
} from './processes.js';
// PROP-132 (Ф5): тулы агента для интерактивных терминалов.
import {
  terminalListTool,
  terminalOpenTool,
  terminalReadTool,
  terminalSnapshotTool,
  terminalWriteTool,
  terminalSignalTool,
  terminalCloseTool,
  terminalRunTool,
} from './terminals.js';
// ADR-114: инвентарь git-worktree проекта (per-session рабочий каталог).
import {
  gitWorktreeListTool,
  gitWorktreeCreateTool,
  gitWorktreeRemoveTool,
  gitWorktreePruneTool,
} from './worktree.js';
// ADR-115: повторная привязка файла из workspace — вложение в диалог.
import { attachWorkspaceFileTool } from './attach-workspace-file.js';
// ADR-115: выгрузка доставленного вложения сессии в рабочий каталог.
import { saveAttachmentTool } from './save-attachment.js';
// ADR-115: отправка файла из workspace в ответе (вложение финального сообщения).
import { sendAttachmentTool } from './send-attachment.js';
// ADR-115: каталог моделей инстанса для агента (модальности, текущая пара,
// назначения aux-моделей).
import { listModelsTool } from './list-models.js';
// ADR-076: метаданные SSH-ключей инстанса (id для `sshKeyId` сетевых git-тулов).
import { sshKeysListTool } from './ssh-keys.js';
// PROP-124 §4: адресный ssh-тул — выполнение команды на удалённом хосте.
import { sshExecTool } from './ssh-exec.js';
// PROP-124 §4b: адресный ssh-тул — передача файлов на удалённый хост.
import { sshCopyTool } from './ssh-copy.js';
// PROP-124 §4c: адресный ssh-тул — проброс порта через удалённый хост.
import { sshTunnelTool } from './ssh-tunnel.js';
// ADR-126 §5: реестр скриптов проекта (`!`-запуск).
import { scriptListTool, scriptRunTool } from './scripts.js';
// PROP-141 (этап 6): таймеры и будильники — автоматизации, которые будят агента.
import { timerTool, alarmTool } from './timers.js';
// ADR-155 (аддендум): каталог стратегий восстановления — листовой модуль (без
// импорта тулов), чтобы шов `turn-repair` не замыкал цикл импортов.
import { registerBuiltinToolRecovery } from './recovery.js';

export { ToolRegistry } from './registry.js';
export { builtinToolRecovery, type ToolRecovery } from './recovery.js';
export { zodToJsonSchema } from './json-schema.js';

export const ALL_BUILTIN_TOOLS: ToolDefinition[] = [
  readFileTool,
  // ADR-115: файл из workspace → вложение диалога (медиа-часть следующего хода)
  attachWorkspaceFileTool,
  // ADR-115: доставленное вложение сессии → файл в рабочем каталоге
  saveAttachmentTool,
  // ADR-115: файл из workspace → вложение ответа (шлюзу — `stream.done.attachments`)
  sendAttachmentTool,
  // ADR-115: каталог моделей — модальности, текущая пара, назначения aux-моделей
  listModelsTool,
  listDirectoryTool,
  globTool,
  writeFileTool,
  editFileTool,
  // Атомарная мультифайловая правка: JSON-правки, всё-или-ничего
  patchTool,
  createDirectoryTool,
  deleteFileTool,
  executeShellTool,
  // PROP-135 слайс 5a: `sandbox_exec` — отдельный пул класса `sandbox`
  // (другой профиль/образ), группа прав `shell`.
  sandboxExecTool,
  grepFilesTool,
  webFetchTool,
  webSearchTool,
  // Browser-тулы D1: проектный пул класса `browser` (свой профиль/образ).
  ...browserTools,
  gitStatusTool,
  gitDiffTool,
  gitLogTool,
  gitCommitTool,
  gitPushTool,
  gitPullTool,
  gitCheckoutTool,
  gitBranchListTool,
  gitShowTool,
  gitBlameTool,
  gitStashTool,
  // ADR-076: какие ключи доступны для `sshKeyId` (метаданные, без секретов)
  sshKeysListTool,
  // PROP-124 §4: адресный ssh-тул (режим инстанса `tools`)
  sshExecTool,
  // PROP-124 §4b: адресный ssh-тул — передача файлов (режим инстанса `tools`)
  sshCopyTool,
  // PROP-124 §4c: адресный ssh-тул — проброс порта (режим инстанса `tools`)
  sshTunnelTool,
  getProjectInfoTool,
  listReposTool,
  // Проекты/сессии: список и детали проектов, список/сведения/переименование сессий.
  listProjectsTool,
  getProjectTool,
  listSessionsTool,
  getSessionInfoTool,
  sessionRenameTool,
  // Workstream A1: инстанс и MCP-реестр (read-only).
  synthInfoTool,
  synthMcpListTool,
  synthMcpTestTool,
  synthMcpAddTool,
  synthMcpUpdateTool,
  synthMcpRemoveTool,
  synthMcpEnableTool,
  synthMcpReconnectTool,
  // Реестр агентов инстанса: `synth_agent_list|get` (чтение) и
  // `synth_agent_save|delete|enable|import` (запись, ADMIN).
  synthAgentListTool,
  synthAgentGetTool,
  synthAgentSaveTool,
  synthAgentDeleteTool,
  synthAgentEnableTool,
  synthAgentImportTool,
  // ADR-091/ADR-092: обслуживание инстанса — статус/doctor/бэкапы/
  // восстановление/рестарт/журнал (`synth_maintenance_status`, `synth_backup_*`,
  // `synth_restore_*`, `synth_restart_request`, `synth_maintenance_audit`).
  synthMaintenanceStatusTool,
  synthMaintenanceDoctorTool,
  synthBackupListTool,
  synthBackupCreateTool,
  synthRestoreRequestTool,
  synthRestoreCancelTool,
  synthRestartRequestTool,
  synthMaintenanceAuditTool,
  // ADR-092: сессии инстанса — снимок работы, «Стоп» и возобновление.
  synthSessionsActiveTool,
  synthSessionStopTool,
  synthSessionResumeTool,
  // Диагностика сессии (только чтение): права с источником, журнал решений,
  // ожидающие подтверждения, сводка истории.
  synthSessionInspectTool,
  synthPermissionJournalTool,
  synthSessionPendingTool,
  synthSessionHistoryTool,
  synthSessionDebugTool,
  // Поиск по истории (чтение): сообщения, заголовки сессий, проекты.
  synthSearchTool,
  // ADR-151: секреты vault (метаданные и ссылки; значение наружу не отдаётся).
  synthSecretListTool,
  synthSecretGetTool,
  synthSecretRefsTool,
  synthSecretCreateTool,
  synthSecretUpdateTool,
  synthSecretRotateTool,
  // ADR-151: отзыв/возврат в строй — были объявлены, но не зарегистрированы
  // (агент их не видел); гейт — `recovery-census.test.ts`.
  synthSecretRevokeTool,
  synthSecretRestoreTool,
  synthSecretDeleteTool,
  taskTool,
  skillTool,
  classifyConversationTool,
  readSessionReferenceTool,
  planEnterTool,
  planExitTool,
  planReadTool,
  planListTool,
  planWriteTool,
  // Режим предъявления тулов `search`: поиск и загрузка deferred-тулов.
  toolSearchTool,
  todoWriteTool,
  todoListTool,
  todoAddTool,
  todoUpdateTool,
  todoDeleteTool,
  todoReorderTool,
  todoClearTool,
  profileUpdateTool,
  // Этап 1 roadmap 0.13 (блок 3): вопрос пользователю
  questionTool,
  projectCreateTool,
  projectAttachTool,
  projectUpdateTool,
  projectWorkspaceSetTool,
  projectRepoCloneTool,
  projectRepoInitTool,
  projectRepoAddTool,
  projectRepoFetchTool,
  projectRepoRemoveTool,
  projectLogWriteTool,
  projectLogUpdateTool,
  projectLogDeleteTool,
  projectLogReadTool,
  projectInvariantsReadTool,
  projectInvariantsWriteTool,
  projectInvariantsAddTool,
  projectInvariantsUpdateTool,
  projectInvariantsRemoveTool,
  // ADR-101: пайплайны проекта
  pipelineListTool,
  pipelineGetTool,
  pipelineSaveTool,
  pipelinePublishTool,
  pipelineDeleteTool,
  // ADR-101: прогоны пайплайнов
  pipelineRunTool,
  pipelineRunStatusTool,
  pipelineRunListTool,
  pipelineRunResumeTool,
  pipelineRunCancelTool,
  // ADR-101: шаблоны пайплайнов
  pipelineTemplatesTool,
  pipelineInstantiateTool,
  // ADR-051: расписания
  scheduleListTool,
  scheduleGetTool,
  scheduleSaveTool,
  scheduleDeleteTool,
  scheduleRunTool,
  scheduleJobsTool,
  // Этап 1 roadmap 0.13 (блок 16): реестр фоновых прогонов
  processListTool,
  processLogsTool,
  processStopTool,
  processDeleteTool,
  // ADR-114: git worktrees
  gitWorktreeListTool,
  gitWorktreeCreateTool,
  gitWorktreeRemoveTool,
  gitWorktreePruneTool,
  // PROP-132 (Ф5): интерактивные терминалы
  terminalListTool,
  terminalOpenTool,
  terminalReadTool,
  terminalSnapshotTool,
  terminalWriteTool,
  terminalSignalTool,
  terminalCloseTool,
  terminalRunTool,
  // ADR-126 §5: скрипты проекта (`!`-запуск) — список и запуск.
  scriptListTool,
  scriptRunTool,
  // PROP-141 (этап 6): таймеры и будильники (автоматизации «вернуться позже»).
  timerTool,
  alarmTool,
];

// ADR-155 (аддендум): каталог стратегий восстановления наполняется здесь — на
// композиционном корне, до первого хода. Живёт он в листовом модуле
// (`./recovery.ts`), потому что шов восстановления хода (`turn-repair.ts`)
// достижим из `task/tool.ts` → `run-cycle.ts` → `stop-record.ts`: импорт этого
// агрегатора оттуда замкнул бы цикл и дал бы `undefined` в `ALL_BUILTIN_TOOLS`.
registerBuiltinToolRecovery(ALL_BUILTIN_TOOLS);

export function createToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(ALL_BUILTIN_TOOLS);
  return registry;
}
