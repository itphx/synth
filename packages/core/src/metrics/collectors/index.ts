/**
 * ADR-094: доменные коллекторы метрик.
 *
 * Каждый модуль регистрирует метрики в общем `MetricsRegistry` и, если нужно,
 * возвращает колбэк/функцию остановки. Ошибки метрик не должны влиять на
 * основной поток — все записи обёрнуты вызывающими точками.
 */
export { attachBusMetrics } from './bus.js';
export type { TurnOutcome } from './bus.js';
// Локальный раннер (Ollama): сколько моделей загружено в память.
export {
  createOllamaLoadedModelsRecorder,
  OLLAMA_LOADED_MODELS_METRIC,
} from './ollama.js';
// ADR-157: отказы приёма по бюджету (`synth_admission_rejected_total{reason}`).
export {
  createAdmissionMetrics,
  normalizeAdmissionReason,
  ADMISSION_REJECTED_METRIC,
  ADMISSION_REJECT_REASONS,
} from './admission.js';
export type { AdmissionRejectReason, AdmissionRejectedRecorder } from './admission.js';
export { startSessionMetrics, SESSIONS_METRICS_INTERVAL_MS } from './sessions.js';
export {
  startStorageMetrics,
  DATADIR_KINDS,
  STORAGE_BYTES_INTERVAL_MS,
  STORAGE_RECORDS_INTERVAL_MS,
} from './storage.js';
export type { StorageMetricsSources } from './storage.js';
// A2 «Живой обрыв связи с БД»: состояние связи с хранилищем инстанса.
export {
  attachStorageRuntimeMetrics,
  STORAGE_STATE_METRIC,
  STORAGE_CONNECTION_FAILURES_METRIC,
  STORAGE_LAST_OK_AGE_METRIC,
  STORAGE_STATE_VALUES,
} from './storage-runtime.js';
export type { StorageRuntimeMetricsOptions } from './storage-runtime.js';
export {
  createEventMetrics,
  startEventJournalMetrics,
  EVENT_JOURNAL_INTERVAL_MS,
} from './events.js';
export type { EventMetricsHooks } from './events.js';
export { createSchedulerMetrics } from './scheduler.js';
export type { SchedulerJobInfo, SchedulerJobMetrics } from './scheduler.js';
export {
  createTimerMetrics,
  normalizeTimerMetricKind,
  normalizeTimerFiringOutcome,
  TIMER_LAG_BUCKETS,
  TIMER_METRIC_KINDS,
  TIMER_METRIC_OUTCOMES,
} from './timers.js';
export type { TimerMetricsHooks, TimerActiveCounts } from './timers.js';
export {
  createPipelineMetrics,
  normalizePipelineRunStatus,
  normalizePipelineStepOutcome,
  normalizePipelineNodeKind,
  normalizePipelineGateKind,
  normalizePipelineTriggerSource,
  PIPELINE_RUN_DURATION_BUCKETS,
  PIPELINE_STEP_DURATION_BUCKETS,
  PIPELINE_WAIT_DURATION_BUCKETS,
} from './pipelines.js';
export type {
  PipelineGateMetricKind,
  PipelineMetricsHooks,
  PipelineNodeMetricKind,
  PipelineRunMetricStatus,
  PipelineStepMetricOutcome,
  PipelineTriggerMetricSource,
} from './pipelines.js';
export { createWebhookMetrics } from './webhooks.js';
export type {
  WebhookDeliveryInfo,
  WebhookDeliveryMetrics,
  WebhookDeliveryOutcome,
} from './webhooks.js';
export { registerDecisionMetrics } from './decision.js';
export {
  createAuthorityMetrics,
  normalizeAuthorityAction,
  normalizeAuthorityEffect,
  normalizeAuthoritySource,
} from './authority.js';
export type {
  AuthorityMetricAction,
  AuthorityMetricEffect,
  AuthorityMetricSource,
  AuthorityMetricsHooks,
} from './authority.js';
export { attachHybridMetrics, normalizeRemoteOp } from './hybrid.js';
export type { HybridMetricsHooks, RemoteRequestInfo } from './hybrid.js';
export {
  startMemoryMetrics,
  createMemoryTelemetry,
  normalizeMemoryContextBlock,
  normalizeMemoryContextStatus,
  normalizeMemoryRecallKind,
  normalizeMemoryRecallOutcome,
  MEMORY_FACTS_METRIC,
  MEMORY_INDEXES_METRIC,
  MEMORY_INDEX_CHUNKS_METRIC,
  MEMORY_CONTEXT_INJECTED_METRIC,
  MEMORY_CONTEXT_CHARS_METRIC,
  MEMORY_RECALL_QUERIES_METRIC,
  MEMORY_RECALL_HITS_METRIC,
  MEMORY_RECALL_DURATION_METRIC,
  MEMORY_CONTEXT_CHARS_BUCKETS,
  MEMORY_RECALL_HITS_BUCKETS,
  MEMORY_RECALL_DURATION_BUCKETS,
  MEMORY_METRIC_FACT_STATUSES,
  MEMORY_METRIC_INDEX_STATES,
} from './memory.js';
export type {
  MemoryMetricsSources,
  MemoryTelemetryRecorder,
  MemoryContextBlockLabel,
  MemoryContextStatusLabel,
  MemoryRecallKindLabel,
  MemoryRecallOutcomeLabel,
} from './memory.js';
export { setSynthReady } from './ready.js';
export { createLlmCallRecorder } from './llm.js';
export type { LlmCallInfo, LlmCallOutcome } from './llm.js';
export {
  createAttachmentMetrics,
  setAttachmentMetricsHook,
  getAttachmentMetricsHook,
  normalizeAttachmentKind,
  normalizeAttachmentUploadOutcome,
  normalizeAttachmentDownloadOutcome,
  ATTACHMENT_UPLOAD_BYTES_BUCKETS,
} from './attachments.js';
export type {
  AttachmentDownloadOutcome,
  AttachmentMetricKind,
  AttachmentMetricsHooks,
  AttachmentUploadOutcome,
} from './attachments.js';
export {
  createExecutorMetricsCollector,
  normalizeExecutorOutcome,
  EXECUTOR_WAIT_BUCKETS,
} from './executor.js';
export {
  createCommandAuditMetrics,
  normalizeCommandAuditPhase,
  normalizeCommandAuditTool,
} from './command-audit.js';
export type {
  CommandAuditMetricPhase,
  CommandAuditMetricTool,
  CommandAuditMetrics,
} from './command-audit.js';
export {
  createCommandPolicyMetrics,
  normalizeCommandPolicyOutcome,
  normalizeCommandPolicyProvider,
} from './command-policy.js';
export type {
  CommandPolicyMetricOutcome,
  CommandPolicyMetricProvider,
  CommandPolicyMetricsSink,
} from './command-policy.js';
