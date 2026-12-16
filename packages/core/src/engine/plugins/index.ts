/**
 * ADR-090: загрузчик плагинов (`PluginHost`) — баррел модуля.
 *
 * Модуль живёт в `engine/plugins/*` — по конвенции движковых модулей ядра.
 * Ф1: каркас загрузчика + журнал аудита плагинов; **исполнение кода выключено**
 * (`plugins.executionEnabled=false` по умолчанию).
 */
export { PluginHost, DEFAULT_EXTENSION_CONTRACT_VERSION } from './plugin-host.js';
export type { PluginHostOptions } from './plugin-host.js';

// ADR-160 Ф7: сервис секретов фасада (`facade.secrets`) — обфускация/
// деобфускация поверх карты обфускации сессии и vault-резолвера.
export { createPluginSecretsService } from './secrets-service.js';
export type { PluginSecretValuesSource, PluginSecretsConfig } from './secrets-service.js';

export {
  PLUGIN_ACTIVATION_STEPS,
  PLUGIN_FACADE_ERROR_CODES,
  PluginFacadeError,
  PluginLoadError,
  pluginLoadFailureReason,
  type PluginActivationDescriptor,
  type PluginActivationHandle,
  type PluginActivationResult,
  type PluginActivationStep,
  type PluginDeactivationResult,
  type PluginDisposer,
  type PluginEmbedFn,
  type PluginEmbedOptions,
  type PluginFacade,
  type PluginFacadeErrorCode,
  type PluginSecretsService,
  type PluginLlmFilterOptions,
  type PluginLoadFailureReason,
  type PluginSettingsReader,
  type PluginToolDefinition,
  type PluginLoader,
  type PluginLogger,
  type PluginModule,
  type PluginScanHook,
  type PluginScanResult,
} from './activation.js';

// ADR-090 (WP-F): сервис эмбеддингов фасада (`facade.embed`) — лимиты и
// политика провайдера/модели; сам вызов — инъекция из сборки приложения.
export {
  MAX_PLUGIN_EMBED_BATCH,
  MAX_PLUGIN_EMBED_TEXT_CHARS,
  MAX_PLUGIN_EMBED_TOTAL_CHARS,
  createPluginEmbedService,
} from './embed.js';
export type { PluginEmbedServiceOptions } from './embed.js';

// ADR-090 (WP-F) / ADR-160 (Ф5): настройки плагина — чтение
// (`facade.getSettings`) и запись (`writePluginSettings`) в `plugins.json`;
// флаг владельца `enabled` — персистентность вкл/выкл (ADR-090).
export {
  createPluginSettingsReader,
  readPluginEnabled,
  writePluginEnabled,
  writePluginSettings,
} from './settings.js';
export type {
  PluginEnabledReaderOptions,
  PluginSettingsReaderOptions,
  WritePluginEnabledOptions,
  WritePluginSettingsOptions,
} from './settings.js';

// Ф4а — `inline`-загрузчик кода плагина (bundle-only, containment, cache-busting).
export {
  DEFAULT_MAX_PLUGIN_BUNDLE_BYTES,
  DEFAULT_PLUGIN_ENTRY,
  PLUGIN_BUNDLE_EXTENSIONS,
  createInlinePluginLoader,
} from './inline-loader.js';
export type { InlinePluginLoaderOptions } from './inline-loader.js';

// Ф4б-1 — `out-of-process`: wire-протокол (клиент) и удалённый загрузчик.
// Ф4б-2 — менеджер процесса (spawn/health/stop) и токен-файл инстанса.
export {
  DEFAULT_PLUGIN_HEALTH_TIMEOUT_MS,
  DEFAULT_PLUGIN_READY_TIMEOUT_MS,
  DEFAULT_PLUGIN_SERVER_ENTRY,
  DEFAULT_PLUGIN_STOP_TIMEOUT_MS,
  DEFAULT_REMOTE_PLUGIN_TIMEOUT_MS,
  LOOPBACK_PLUGIN_HOSTS,
  PLUGIN_TOKEN_FILE,
  PluginProcessManager,
  RemotePluginClient,
  RemotePluginUnavailableError,
  createRemotePluginLoader,
  pluginTokenPath,
} from './remote/index.js';
export type {
  PluginProcessHandle,
  PluginProcessManagerOptions,
  RemotePluginClientOptions,
  RemotePluginFetch,
  RemotePluginLoaderOptions,
  RemotePluginProcess,
  RemotePluginUnavailableReason,
} from './remote/index.js';

export { computePluginContentHash, verifyPluginIntegrity } from './integrity.js';
export type { PluginIntegrityVerdict } from './integrity.js';

// ADR-090 п. 9 — подтверждение установки: привязка к content-hash, срок 24 ч.
export {
  FilePluginApprovalStore,
  MemoryPluginApprovalStore,
  PLUGIN_APPROVAL_TTL_HOURS,
  PLUGIN_APPROVAL_TTL_MS,
  buildPluginApproval,
  isPluginApprovalExpired,
} from './approval.js';
export type { PluginApprovalRecord, PluginApprovalStore } from './approval.js';

// Ф5а — сервис установки: манифест → скан → политика → раскладка/lock → аудит.
export {
  PluginInstaller,
  collectBundleFiles,
  readPluginManifest,
  resolvePluginEntry,
} from './installer.js';
export type {
  CollectedBundle,
  PluginInstallFromSourceRequest,
  PluginInstallOutcome,
  PluginInstallRequest,
  PluginInstallerDeps,
  PluginManifestReadResult,
  PluginRollbackOutcome,
  PluginUninstallResult,
  PluginUpdateOptions,
  PluginUpdateOutcome,
} from './installer.js';

// ADR-090: семвер-гейт совместимости манифеста с хостом (общий шов хоста и
// установщика) и обнаружение доступных обновлений (`outdated`).
export { checkManifestCompatibility } from './host-compat.js';
export type { HostCompatibilityInput, HostCompatibilityResult } from './host-compat.js';
export { findOutdatedPlugins, latestAvailableVersion } from './update-check.js';
export type { FindOutdatedPluginsInput, PluginOutdatedOptions } from './update-check.js';

// Д1 — источники установки: архив (свой tar-ридер) и резолвинг dir/archive/npm/url.
export { extractPluginArchive, PluginArchiveError } from './archive.js';
export type { ExtractedArchive, TarExtractLimits } from './archive.js';
export {
  DEFAULT_PLUGIN_DOWNLOAD_MAX_BYTES,
  PLUGIN_INSTALL_SOURCE_KINDS,
  PluginSourceError,
  fetchNpmPackument,
  inferPluginSourceKind,
  isPluginInstallSourceKind,
  isValidNpmPackageName,
  resolvePluginSource,
} from './sources.js';
export type {
  FetchNpmPackumentOptions,
  NpmPackument,
  PluginInstallSourceKind,
  PluginSourceContext,
  PluginSourceErrorCode,
  PluginSourceRequest,
  ResolvedPluginSource,
} from './sources.js';

// Ф5б-1 — рантайм плагинов: старт-активация из lock, список, dispose.
export { PluginRuntime } from './runtime.js';
export type {
  PluginDeployInstallResult,
  PluginRuntimeDeps,
  PluginRuntimeEntry,
} from './runtime.js';

// Ф5в — deploy-каталог (образ/PVC): разбор бандлов, ставит `PluginRuntime`.
export { listDeployPlugins } from './deploy.js';
export type { ListDeployPluginsOptions, PluginDeployScanEntry } from './deploy.js';

export { readExactHostExceptions } from './exact-host-exceptions.js';

// PROP-047 §2.1 (предпосылка A): scoped-доступ плагина к портам памяти —
// namespace `plugin:<имя плагина>` навязывает хост (плагин его не выбирает).
export {
  MEMORY_SECRET_REJECTED_CODE,
  MemorySecretRejectedError,
  PLUGIN_MEMORY_NAMESPACE_PREFIX,
  createScopedMemory,
  pluginMemoryNamespace,
} from './scoped-memory.js';
export type {
  MemorySecretPolicy,
  PluginMemoryPorts,
  ScopedMemoryOptions,
} from './scoped-memory.js';

// Ф2 — модель доверия: статический сканер, install-policy, раскладка и lock.
export {
  BINARY_EXTENSIONS,
  EXECUTABLE_EXTENSIONS,
  INVISIBLE_UNICODE_PATTERNS,
  PLUGIN_IGNORE_FILE,
  PLUGIN_SCAN_RULES,
  PluginScanCache,
  createPluginScanHook,
  isBinaryContent,
  isExecutableFile,
  isIgnored,
  parseIgnorePatterns,
  scanPluginDirectory,
  scanPluginFiles,
} from './scan/index.js';
export type {
  IgnorePattern,
  PluginScanEntry,
  PluginScanHookOptions,
  PluginScanOptions,
  PluginScanReport,
  ScanRule,
  ScanRuleContext,
} from './scan/index.js';

export {
  ensurePluginLayout,
  pluginBundleDirName,
  pluginInstalledDir,
  pluginQuarantineDir,
  preparePluginLayout,
  releaseFromQuarantine,
  resolvePluginLayout,
  stagePluginBundle,
} from './layout.js';
export type {
  PluginBundleStageInput,
  PluginBundleStageResult,
  PluginIntegrityFile,
  PluginLayout,
  PreparePluginLayoutOptions,
} from './layout.js';

// Ф3в — контрактный suite расширений («паспорт» плагина) **внутрь не
// экспортируется**: модуль тянет `vitest`, а публичная поверхность пакета
// грузится в прод-образе, где dev-зависимостей нет (прецедент —
// `storage/contract/*`: контрактные suite'ы тоже внутренние). Suite доступен
// тестам по прямому пути `engine/plugins/contract/*`.
