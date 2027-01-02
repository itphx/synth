import { describe, it, expect } from 'vitest'
import { synthApi } from './synthApi'

/**
 * Контрактный тест (ADR-095, шаг 1): фиксирует полный состав публичного объекта
 * `synthApi` после декомпозиции на доменные модули (`lib/api/<домен>.ts`).
 *
 * Защита от «тихого» пересечения имён при спредах доменов и от случайной потери
 * метода: при осознанном добавлении/удалении методa тест обновляется руками.
 */
const EXPECTED_API_METHODS = [
  'addMcpRegistryEntry', 'addSessionReference', 'addStickyNote', 'answer', 'applyMigrations', 'applyUpdate', 'approvePack',
  'approvePlugin', 'archiveProject', 'archiveSession', 'auditRevealed', 'backgroundSession', 'backupDownloadUrl', 'batchMessages',
  'bindOAuthCredential', 'bindPackSecret', 'bindWorktree', 'browseWorkspaceRoot',
  // Массовое обновление каталога моделей (`POST /models/bulk`).
  'bulkUpdateModels',
  'cancel', 'cancelApply', 'cancelPipelineRun', 'cancelQueueRetry',
  'cancelRestore', 'cancelSummarization', 'checkEgress', 'checkProxy', 'checkUpdate', 'checkUpdates', 'claimIdentity',
  'clearAudit', 'clearProfilePassword', 'clearProviderData', 'clearProxyPassword', 'clearQueue', 'clearSession', 'clearSessionTodos',
  'clearWorkspacePolicy', 'cloneGitRepo', 'closeTerminal', 'compactContext', 'completeSession', 'consolidateMemory', 'createAddonUiSession', 'createAgentSshKey', 'createBackup',
  'createDirectory', 'createEventBindingKey', 'createEventRoute', 'createMemoryIndex', 'createOAuthCredential',
  'createProject', 'createProjectInvariant', 'createProjectLogEntry', 'createProjectPipeline', 'createProjectPlanColumn',
  'createProjectPlanItem', 'createProvider', 'createSchedule', 'createSecret', 'createServiceKey', 'createSession',
  'createSessionTodo', 'createSkill', 'createSkillBundle', 'createSnippet', 'createSshKey', 'createTerminal', 'createTimer', 'createTlsMapping', 'createUser',
  'createWebhookSubscription', 'createWorktree', 'deleteAgent', 'deleteBackup', 'deleteContextFile',
  'deleteEntry', 'deleteEventBinding', 'deleteEventBindingKey', 'deleteEventRoute', 'deleteMcpRegistryEntry',
  'deleteMemoryIndex', 'deleteMessage', 'deleteModel',
  'deleteModelGroup',
  'deleteMyIdentity', 'deleteOAuthCredential',
  'deleteProject', 'deleteProjectInvariant', 'deleteProjectLogEntry', 'deleteProjectPipeline', 'deleteProjectPlanColumn',
  'deleteProjectPlanItem', 'deleteProvider', 'deleteSchedule', 'deleteSecret', 'deleteServiceKey', 'deleteSession',
  'deleteSessionTodo', 'deleteSkill', 'deleteSkillBundle', 'deleteSkillFile', 'deleteSnippet', 'deleteSshKey', 'deleteStickyNote',
  'deleteTlsMapping', 'deleteToken', 'deleteUser', 'deleteWebhookSubscription', 'disablePlugin',
  // Снятие плашки финальной ошибки (durable-метка `dismissed_error_turn_key`).
  'dismissSessionError', 'downloadFile',
  'drainExecutionPool', 'enablePlugin', 'enqueueMessage', 'expandSnippets', 'favoriteProject', 'fetchGitRepo', 'fetchJSON', 'fetchModels', 'fetchProviderIcon',
  'forkRemoteProject', 'forkSession', 'get', 'getAddonUiCatalog', 'getAgentDetail', 'getAgents', 'getAgentsLimits', 'getAllAgents',
  'getAnalyticsActivity', 'getAnalyticsDecision', 'getAnalyticsExport', 'getAnalyticsPrompt',
  'getAnalyticsSummary', 'getAnalyticsUsage', 'getApplyStatus', 'getAttachmentsSettings', 'getAudit', 'getAuthSession', 'getBackgroundSettings', 'getBlockingLogs', 'getBudgetUsage', 'getBudgets', 'getCommandAudit', 'getCommands', 'getCommitDetail', 'getCommitLog', 'getContextFile', 'getContextFiles', 'getDebugConfig', 'getDecisionMetrics',
  'getDecisionSettings', 'getDefaultAgentInfo', 'getDefaultModel', 'getDictionaries', 'getDictionary', 'getDirectory',
  'getDoctor', 'getEgressLog', 'getEgressPolicy', 'getEventBindingKeys', 'getEventJournal', 'getEventRoutes',
  'getEventsSettings', 'getExecutionPools', 'getExecutionProfiles', 'getExecutionSettings', 'getGatewayPatterns', 'getGitDiff', 'getGitStatus', 'getGroupsDirectory', 'getHealth', 'getHybridStatus', 'getInstanceCapabilities',
  'getLlmGatewaySettingsInfo', 'getLlmPayloads', 'getLogs', 'getMcpNetworkPolicyInfo', 'getMcpPolicyInfo',
  'getMcpRegistry', 'getMcpToolSettings', 'getMemoryFact', 'getMemoryFacts', 'getMemoryGraph', 'getMemoryProviders', 'getMemoryStatus', 'getMessageDebug',
  'getMigrations', 'getModelGroup', 'getModelGroups', 'getModels', 'getModelsPage', 'getMyIdentities', 'getOAuthCredential',
  'getOAuthCredentials', 'getOptimization', 'getOutdatedPlugins', 'getPack', 'getPacks', 'getPendingRestore', 'getPermissionSettings', 'getPipelineInstances',
  'getPipelineRun', 'getPipelineTemplates', 'getPipelines', 'getPlugin', 'getPluginSettings', 'getPluginsSettings', 'getProcess',
  'getProcessLogs', 'getProject', 'getProjectInvariants', 'getProjectLogPage', 'getProjectMcp',
  'getProjectPipeline', 'getProjectPipelines', 'getProjectPipelinesPage', 'getProjectPlan', 'getProjectSkills',
  'getProjectStats', 'getProjects', 'getProjectsPage', 'getProtectedPaths',
  // Статус локального раннера (Ollama): `GET /providers/:name/status`.
  'getProviderStats',
  'getProviderStatus',
  'getProviders',
  'getProxy',
  'getPublishProgress', 'getRecoverySettings', 'getRequestLimits', 'getRestartStatus', 'getScheduleJobs', 'getSchedules', 'getSecret', 'getSecretRefs', 'getSecretsStatus', 'getSecurityAudit', 'getSecurityAuditSettings', 'getSecuritySettings', 'getSecuritySettingsInfo',
  'getServiceKey', 'getServiceKeyScopes', 'getServiceKeys', 'getSession',
  // Файлы сессии (параллельная ветка `sessionFiles`).
  'getSessionFiles', 'getSessionInstructions',
  'getSessionMcpEffective', 'getSessionMemory', 'getSessionMessage', 'getSessionMessages', 'getSessionPrompt',
  'getSessionReferences', 'getSessionSecrets', 'getSessionSkills', 'getSessionSkillsEffective', 'getSessionStats',
  'getSessionTodos', 'getSessions', 'getSessionsPage', 'getSkill', 'getSkillBundle', 'getSkillBundles',
  'getSkillFile', 'getSkillFiles', 'getSkills', 'getSkillsSettings', 'getSshSettings', 'getStatus',
  'getStickyNotes',
  // A3: проба исходного backend'а хранения (`GET /storage/status`) — диагностика
  // недоступного хранилища с блокирующего экрана.
  'getStorageStatus',
  'getTerminal', 'getTerminalForeground', 'getTerminalOutput', 'getTerminalSettings', 'getTimerFirings', 'getTls', 'getToolsDisabledInfo', 'getToolsModeInfo', 'getToolsPolicyInfo', 'getUpdatesSettings', 'getUser', 'getUserSettings', 'getUsers',
  'getWebhookDeliveries', 'getWebhookSubscription', 'getWebhookSubscriptions', 'getWorkspacePolicy',
  'getWorkspaceRoot', 'getWorkspaceSetting', 'initGitRepo', 'installPlugin', 'instantiatePipelineTemplate',
  'list', 'listAgentSshKeys', 'listAudit', 'listBackups', 'listDirectory', 'listEventBindings', 'listMemoryFacts',
  // ADR-156: балансиры моделей (`/model-groups`) — реестр, диагностика резолва и
  // CRUD; список отсортирован по имени метода.
  'listMemoryIndexes', 'listModelGroups', 'listPendingPermissions', 'listPipelineRuns', 'listPipelineRunsPage', 'listPluginAudit', 'listPlugins',
  'listProcesses', 'listProcessesWithBlocking', 'listSecrets', 'listSessionScripts', 'listSnippets', 'listSshKeys', 'listTerminals', 'listTimers', 'listWorktrees', 'markSessionViewed', 'mergeMessages', 'mkdirWorkspaceRoot', 'moveEntry',
  'moveProjectPlanItem', 'patchMemoryFact', 'patchSecret', 'patchSessionMode', 'patchTimer', 'pauseTimer', 'permissionReply', 'pinMessage', 'pinSession', 'probeMcpServer', 'probeRawFile',
  'pruneCommandAudit', 'pruneWorktrees', 'publishProject', 'publishProjectPipeline', 'putProjectInvariants', 'putSkillFile', 'putUpdatesSettings', 'putUserSettings',
  'rawFileUrl', 'readFile', 'rebuildMemoryIndex', 'recoveryRetry', 'refreshOAuthCredential', 'regenerateWebhookSecret',
  'registerGitRepo', 'releaseExecutionPool', 'reloadSkills', 'removeCa', 'removeDefaultClient', 'removeGitRepo', 'removePlugin',
  'removeProcess', 'removeProfileCa', 'removeProfileClient', 'removeSessionReference', 'removeTimer', 'removeWorktree',
  'reorderProjectPlanColumns', 'reorderQueue', 'reorderSessionTodos', 'reset', 'resetAgentsLimits', 'resetAttachmentsSettings', 'resetAuthSession', 'resetBackgroundSettings', 'resetBudgets', 'resetContextFile', 'resetDecisionMetrics', 'resetDecisionSettings',
  'resetDefaultAgent', 'resetDefaultModel', 'resetDictionary', 'resetEgressPolicy', 'resetEventsSettings',
  'resetExecutionSettings',
  'resetGatewayPatterns', 'resetLlmGatewaySettings', 'resetMcpNetworkPolicy', 'resetMcpPolicy',
  'resetMcpSettings', 'resetPermissionSettings', 'resetPluginsSettings', 'resetProtectedPaths', 'resetProxy', 'resetRecoverySettings', 'resetRequestLimits', 'resetSecurityAuditSettings', 'resetSecuritySettings', 'resetSkillsSettings',
  'resetSshMode', 'resetTerminalSettings', 'resetToolsDisabled', 'resetToolsMode', 'resetToolsPolicy', 'resetUpdatesSettings', 'resizeTerminal', 'resolveModelGroup', 'restartInstance', 'restartTerminal', 'restoreSecret', 'resumePipelineRun', 'resumeQueue',
  'resumeSubagent', 'resumeTimer', 'retryMessage', 'retryQueueNow', 'returnQueue', 'revokeEventBindingKey', 'revokeSecret', 'revokeServiceKey',
  'rollbackPlugin', 'rotateMasterKey', 'rotateSecret', 'runSchedule', 'runSessionScript', 'saveAgent', 'saveBudgets', 'saveContextFile', 'saveDebugConfig', 'saveDictionary',
  'saveEgressPolicy', 'saveExecutionSettings', 'saveGatewayPatterns', 'saveLlmGatewaySettings', 'saveMcpNetworkPolicy', 'saveMcpPolicy',
  'saveMcpToolSettings', 'saveModel', 'saveModelGroup', 'savePermissionSettings', 'saveProtectedPaths', 'saveProxy', 'saveSecurityAuditSettings', 'saveSecuritySettings',
  'saveToolsDisabled', 'saveToolsMode', 'saveToolsPolicy', 'scanGitRepos', 'scheduleRestore',
  // Поиск файлов по workspace (`GET /fs/search`, ADR-126 §2) — `@`-пикер композера.
  'searchFiles',
  // Серверный полнотекстовый поиск (`GET /search`, `GET /sessions/:id/messages/search`).
  'searchGlobal', 'searchSessionMessages',
  'sendTerminalInput', 'setAgentsLimits', 'setAuthSession', 'setDefaultAgent',
  'setDefaultClient', 'setDefaultModel', 'setEnabled', 'setMemoryIndexEnabled', 'setPackUiBaseUrl',
  'setProfilePassword',
  'setProxyPassword', 'setRequestLimits', 'setSshMode', 'setToken', 'setWorkspacePolicy', 'setWorkspaceSetting', 'startPipelineRun',
  'status', 'steerQueue', 'stopBlockingRun', 'stopGeneration', 'stopProcess', 'stopTimer', 'subscribeApply', 'summarizeSession', 'testProvider', 'testProxyRoute',
  'testWebhookSubscription', 'toggleAgent', 'toggleContextFile', 'toggleMessage', 'transferProject', 'unarchiveProject', 'unarchiveSession', 'uninstallPack',
  'unlinkAgentSshKey', 'updateAttachmentsSettings', 'updateBackgroundSettings', 'updateDecisionSettings', 'updateEventBindingKey',
  'updateEventsSettings', 'updateMcpRegistryEntry', 'updateModel', 'updateModelGroup', 'updateOptimization', 'updatePlugin', 'updatePluginSettings', 'updatePluginsSettings',
  'updateProject', 'updateProjectInvariant', 'updateProjectLogEntry', 'updateProjectMcp', 'updateProjectPipeline',
  'updateProjectPlanColumn', 'updateProjectPlanItem', 'updateProjectSkills', 'updateProvider', 'updateRecoverySettings', 'updateSchedule',
  'updateServiceKey', 'updateSession', 'updateSessionMcp', 'updateSessionSkills', 'updateSessionTodo',
  'updateSkill', 'updateSkillBundle', 'updateSkillsSettings', 'updateSnippet', 'updateSshKey', 'updateStickyNote', 'updateTerminal', 'updateTerminalSettings', 'updateTls',
  'updateTlsMapping', 'updateUser', 'updateWebhookSubscription', 'uploadCa', 'uploadFile', 'uploadProfileCa',
  'uploadProfileClient', 'upsertEventBinding', 'validateRestoreByRef', 'validateRestoreUpload', 'validateTls',
  'warmExecutionImages',
  'writeFile',
] as const

describe('synthApi contract (ADR-095)', () => {
  it('набор методов совпадает с зафиксированным (528)', () => {
    expect(Object.keys(synthApi).sort()).toEqual([...EXPECTED_API_METHODS])
  })

  it('каждый член — функция', () => {
    for (const name of Object.keys(synthApi)) {
      expect(typeof (synthApi as Record<string, unknown>)[name]).toBe('function')
    }
  })
})
