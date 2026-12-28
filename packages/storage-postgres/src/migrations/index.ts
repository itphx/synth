/**
 * Реестр SQL-миграций схемы PostgreSQL-драйвера (ADR-097, волна 3a).
 *
 * Отдельный механизм от `meta.json`/file-миграций (ADR-092): версия схемы БД
 * живёт в таблице `synth_schema_migrations` (см. `migrate.ts`). Миграции
 * применяются строго по возрастанию `version`; `id` — стабильное имя-метка.
 *
 * Добавление миграции: новый модуль `NNN-<name>.ts` с SQL-строкой и запись в
 * массив `MIGRATIONS` (версии уникальны и монотонны).
 */

import { MIGRATION_001_INIT } from './001-init.js';
import { MIGRATION_002_EGRESS_AUDIT } from './002-egress-audit.js';
import { MIGRATION_003_ANALYTICS_ROLLUPS } from './003-analytics-rollups.js';
import { MIGRATION_004_PIPELINE_ENGINE } from './004-pipeline-engine.js';
import { MIGRATION_005_PIPELINE_PROVENANCE } from './005-pipeline-provenance.js';
import { MIGRATION_006_PLUGIN_AUDIT } from './006-plugin-audit.js';
import { MIGRATION_007_PLUGIN_LOCK } from './007-plugin-lock.js';
import { MIGRATION_008_PLUGIN_AUDIT_SCAN } from './008-plugin-audit-scan.js';
import { MIGRATION_009_PLUGIN_LOCK_PREVIOUS } from './009-plugin-lock-previous.js';
import { MIGRATION_010_PLUGIN_LOCK_MODE } from './010-plugin-lock-mode.js';
import { MIGRATION_011_SESSION_STEER_INBOX } from './011-session-steer-inbox.js';
import { MIGRATION_012_EXTERNAL_CREDENTIALS } from './012-external-credentials.js';
import { MIGRATION_013_SERVICE_KEY_PLUGIN_ID } from './013-service-key-plugin-id.js';
import { MIGRATION_014_SESSION_MODE_BY_PRINCIPAL } from './014-session-mode-by-principal.js';
import { MIGRATION_015_AUTHORITY } from './015-authority.js';
import { MIGRATION_016_CREDENTIAL_AUDIT } from './016-credential-audit.js';
import { MIGRATION_017_MEMORY } from './017-memory.js';
import { MIGRATION_018_MEMORY_INDEX_SCOPE } from './018-memory-index-scope.js';
import { MIGRATION_019_MEMORY_INDEX_ENABLED } from './019-memory-index-enabled.js';
import { MIGRATION_020_PROJECT_MEMORY } from './020-project-memory.js';
import { MIGRATION_021_BACKGROUND_RUNS } from './021-background-runs.js';
import { MIGRATION_022_BACKGROUND_RUN_PROCESS_ID } from './022-background-run-process-id.js';
import { MIGRATION_023_SESSION_WORKTREE } from './023-session-worktree.js';
import { MIGRATION_024_BLOB_REFS } from './024-blob-refs.js';
import { MIGRATION_025_PACKS_PIPELINES } from './025-packs-pipelines.js';
import { MIGRATION_026_INSTANCE_SKILLS } from './026-instance-skills.js';
import { MIGRATION_027_CONTEXT_FILES } from './027-context-files.js';
import { MIGRATION_028_MESSAGE_REASONING_SIGNATURE } from './028-message-reasoning-signature.js';
import { MIGRATION_029_MESSAGE_STREAM_V2 } from './029-message-stream-v2.js';
import { MIGRATION_030_SESSION_RETRY } from './030-session-retry.js';
import { MIGRATION_031_SSH_KEY_POLICY } from './031-ssh-key-policy.js';
import { MIGRATION_032_MCP_REMOTE_MODE } from './032-mcp-remote-mode.js';
import { MIGRATION_033_SESSION_SOURCE_ID } from './033-session-source-id.js';
import { MIGRATION_034_PENDING_APPROVALS } from './034-pending-approvals.js';
import { MIGRATION_035_PROJECT_ACCESS } from './035-project-access.js';
import { MIGRATION_036_MESSAGE_MENTIONS } from './036-message-mentions.js';
import { MIGRATION_037_TIMERS } from './037-timers.js';
import { MIGRATION_038_SCHEDULE_PROJECT_ID } from './038-schedule-project-id.js';
import { MIGRATION_039_SESSION_CONTEXT_USAGE } from './039-session-context-usage.js';
import { MIGRATION_040_MCP_REGISTRY_SCOPE } from './040-mcp-registry-scope.js';
import { MIGRATION_041_VAULT_SECRETS } from './041-vault-secrets.js';
import { MIGRATION_042_VAULT_SECRET_DESCRIPTION } from './042-vault-secret-description.js';
import { MIGRATION_043_SESSION_OBFUSCATION_REFS } from './043-session-obfuscation-refs.js';
import { MIGRATION_044_SSH_KEY_SECRET_REF } from './044-ssh-key-secret-ref.js';
import { MIGRATION_045_WEBHOOK_SECRET_REF } from './045-webhook-secret-ref.js';
import { MIGRATION_046_AUTHORITY_SECRET_CONTEXT } from './046-authority-secret-context.js';
import { MIGRATION_047_VAULT_SECRET_STATE } from './047-vault-secret-state.js';
import { MIGRATION_048_PROJECT_ARCHIVED_AT, MIGRATION_048_NAME } from './048-project-archived-at.js';
import { MIGRATION_049_USER_SETTINGS, MIGRATION_049_NAME } from './049-user-settings.js';
import { MIGRATION_050_SESSION_COMPLETED_AT, MIGRATION_050_NAME } from './050-session-completed-at.js';
import {
  MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT,
  MIGRATION_051_NAME,
} from './051-session-archived-by-project.js';
import {
  MIGRATION_052_SESSION_PARENT_CALL_ID,
  MIGRATION_052_NAME,
} from './052-session-parent-call-id.js';
import {
  MIGRATION_053_PENDING_APPROVAL_CALL_ID,
  MIGRATION_053_NAME,
} from './053-pending-approval-call-id.js';
import {
  MIGRATION_054_PENDING_APPROVAL_DECISION,
  MIGRATION_054_NAME,
} from './054-pending-approval-decision.js';
import {
  MIGRATION_055_PENDING_APPROVAL_HELD_ONCE,
  MIGRATION_055_NAME,
} from './055-pending-approval-held-once.js';
import {
  MIGRATION_056_PENDING_APPROVAL_CALL_SESSION,
  MIGRATION_056_NAME,
} from './056-pending-approval-call-session.js';
import { MIGRATION_057_PROJECT_LLM, MIGRATION_057_NAME } from './057-project-llm.js';
import { MIGRATION_058_BLOB_REFS_SIZE, MIGRATION_058_NAME } from './058-blob-refs-size.js';
import {
  MIGRATION_059_MEMORY_NAMESPACE_RENAME,
  MIGRATION_059_NAME,
} from './059-memory-namespace-rename.js';
import {
  MIGRATION_060_PROJECT_MEMORY_PROVIDER,
  MIGRATION_060_NAME,
} from './060-project-memory-provider.js';
import {
  MIGRATION_061_DROP_BUILTIN_MEMORY_PIPELINES,
  MIGRATION_061_NAME,
} from './061-drop-builtin-memory-pipelines.js';
import { MIGRATION_062_MEMORY_SCOPES, MIGRATION_062_NAME } from './062-memory-scopes.js';
import { MIGRATION_063_MEMORY_SECRET_SCAN, MIGRATION_063_NAME } from './063-memory-secret-scan.js';
import {
  MIGRATION_064_PLUGIN_LOCK_REGISTRY,
  MIGRATION_064_NAME,
} from './064-plugin-lock-registry.js';
import {
  MIGRATION_065_PROJECT_INVARIANTS_LIST,
  MIGRATION_065_NAME,
} from './065-project-invariants-list.js';
import {
  MIGRATION_066_PROJECT_INSTRUCTIONS,
  MIGRATION_066_NAME,
} from './066-project-instructions.js';
import {
  MIGRATION_067_PACK_UI_BASE_URL,
  MIGRATION_067_NAME,
} from './067-pack-ui-base-url.js';

/** Одна версионированная SQL-миграция. */
export interface PostgresMigration {
  /** Версия (первичный ключ таблицы миграций), строго возрастает. */
  version: number;
  /** Стабильное имя-метка (`001_init`). */
  id: string;
  /** Тело миграции (может содержать несколько SQL-выражений). */
  sql: string;
}

/** Полный набор миграций драйвера (по возрастанию версии). */
export const MIGRATIONS: readonly PostgresMigration[] = [
  { version: 1, id: '001_init', sql: MIGRATION_001_INIT },
  { version: 2, id: '002_egress_audit', sql: MIGRATION_002_EGRESS_AUDIT },
  { version: 3, id: '003_analytics_rollups', sql: MIGRATION_003_ANALYTICS_ROLLUPS },
  { version: 4, id: '004_pipeline_engine', sql: MIGRATION_004_PIPELINE_ENGINE },
  { version: 5, id: '005_pipeline_provenance', sql: MIGRATION_005_PIPELINE_PROVENANCE },
  { version: 6, id: '006_plugin_audit', sql: MIGRATION_006_PLUGIN_AUDIT },
  { version: 7, id: '007_plugin_lock', sql: MIGRATION_007_PLUGIN_LOCK },
  { version: 8, id: '008_plugin_audit_scan', sql: MIGRATION_008_PLUGIN_AUDIT_SCAN },
  { version: 9, id: '009_plugin_lock_previous', sql: MIGRATION_009_PLUGIN_LOCK_PREVIOUS },
  { version: 10, id: '010_plugin_lock_mode', sql: MIGRATION_010_PLUGIN_LOCK_MODE },
  { version: 11, id: '011_session_steer_inbox', sql: MIGRATION_011_SESSION_STEER_INBOX },
  { version: 12, id: '012_external_credentials', sql: MIGRATION_012_EXTERNAL_CREDENTIALS },
  { version: 13, id: '013_service_key_plugin_id', sql: MIGRATION_013_SERVICE_KEY_PLUGIN_ID },
  { version: 14, id: '014_session_mode_by_principal', sql: MIGRATION_014_SESSION_MODE_BY_PRINCIPAL },
  { version: 15, id: '015_authority', sql: MIGRATION_015_AUTHORITY },
  { version: 16, id: '016_credential_audit', sql: MIGRATION_016_CREDENTIAL_AUDIT },
  { version: 17, id: '017_memory', sql: MIGRATION_017_MEMORY },
  { version: 18, id: '018_memory_index_scope', sql: MIGRATION_018_MEMORY_INDEX_SCOPE },
  { version: 19, id: '019_memory_index_enabled', sql: MIGRATION_019_MEMORY_INDEX_ENABLED },
  { version: 20, id: '020_project_memory', sql: MIGRATION_020_PROJECT_MEMORY },
  { version: 21, id: '021_background_runs', sql: MIGRATION_021_BACKGROUND_RUNS },
  { version: 22, id: '022_background_run_process_id', sql: MIGRATION_022_BACKGROUND_RUN_PROCESS_ID },
  { version: 23, id: '023_session_worktree', sql: MIGRATION_023_SESSION_WORKTREE },
  { version: 24, id: '024_blob_refs', sql: MIGRATION_024_BLOB_REFS },
  { version: 25, id: '025_packs_pipelines', sql: MIGRATION_025_PACKS_PIPELINES },
  { version: 26, id: '026_instance_skills', sql: MIGRATION_026_INSTANCE_SKILLS },
  { version: 27, id: '027_context_files', sql: MIGRATION_027_CONTEXT_FILES },
  { version: 28, id: '028_message_reasoning_signature', sql: MIGRATION_028_MESSAGE_REASONING_SIGNATURE },
  { version: 29, id: '029_message_stream_v2', sql: MIGRATION_029_MESSAGE_STREAM_V2 },
  { version: 30, id: '030_session_retry', sql: MIGRATION_030_SESSION_RETRY },
  { version: 31, id: '031_ssh_key_policy', sql: MIGRATION_031_SSH_KEY_POLICY },
  { version: 32, id: '032_mcp_remote_mode', sql: MIGRATION_032_MCP_REMOTE_MODE },
  { version: 33, id: '033_session_source_id', sql: MIGRATION_033_SESSION_SOURCE_ID },
  { version: 34, id: '034_pending_approvals', sql: MIGRATION_034_PENDING_APPROVALS },
  { version: 35, id: '035_project_access', sql: MIGRATION_035_PROJECT_ACCESS },
  { version: 36, id: '036_message_mentions', sql: MIGRATION_036_MESSAGE_MENTIONS },
  { version: 37, id: '037_timers', sql: MIGRATION_037_TIMERS },
  { version: 38, id: '038_schedule_project_id', sql: MIGRATION_038_SCHEDULE_PROJECT_ID },
  { version: 39, id: '039_session_context_usage', sql: MIGRATION_039_SESSION_CONTEXT_USAGE },
  { version: 40, id: '040_mcp_registry_scope', sql: MIGRATION_040_MCP_REGISTRY_SCOPE },
  // PROP-145 (шаг 1b): единый слой секретов (vault) — таблица `vault_secrets`
  // со скоупом в ключе `(scope_kind, scope_id, id)`.
  { version: 41, id: '041_vault_secrets', sql: MIGRATION_041_VAULT_SECRETS },
  // PROP-145 (шаг 2c): описание записи секрета — необязательные метаданные.
  { version: 42, id: '042_vault_secret_description', sql: MIGRATION_042_VAULT_SECRET_DESCRIPTION },
  // PROP-145 (шаг 4a): ссылки обфускации сессии (плейсхолдер → запись vault).
  { version: 43, id: '043_session_obfuscation_refs', sql: MIGRATION_043_SESSION_OBFUSCATION_REFS },
  // PROP-145 (фаза 5a): материал SSH-ключа — в vault (ссылка `secret_ref`,
  // legacy-колонки `private_enc`/`passphrase_enc` становятся nullable).
  { version: 44, id: '044_ssh_key_secret_ref', sql: MIGRATION_044_SSH_KEY_SECRET_REF },
  // PROP-145 (фаза 5b): signing-секрет подписки webhook — в vault (ссылка
  // `secret_ref`, legacy-колонка `secret_enc` становится nullable).
  { version: 45, id: '045_webhook_secret_ref', sql: MIGRATION_045_WEBHOOK_SECRET_REF },
  // PROP-145 (фаза 5d): контекст использования секрета в журнале решений
  // Authority-слоя (цель `secret` — назначение и скоуп, без значения).
  { version: 46, id: '046_authority_secret_context', sql: MIGRATION_046_AUTHORITY_SECRET_CONTEXT },
  // ADR-151: состояние записи vault — материал может отсутствовать (`pending`)
  // и появляется момент отзыва (`revoked_at`); состояние вычисляется, не хранится.
  { version: 47, id: '047_vault_secret_state', sql: MIGRATION_047_VAULT_SECRET_STATE },
  // PROP-154 (Ф1): архив проектов — `projects.archived_at` (паритет с `sessions.archived_at`).
  { version: 48, id: MIGRATION_048_NAME, sql: MIGRATION_048_PROJECT_ARCHIVED_AT },
  // PROP-154 (Ф2): per-user настройки UI (`user_settings`: pinned/favorite/sort mode).
  { version: 49, id: MIGRATION_049_NAME, sql: MIGRATION_049_USER_SETTINGS },
  // PROP-154 (Ф3): отметка «сессия завершена» (`sessions.completed_at`/`completed_by`).
  { version: 50, id: MIGRATION_050_NAME, sql: MIGRATION_050_SESSION_COMPLETED_AT },
  // PROP-154 (Ф4): маркер каскадного архива (`sessions.archived_by_project`) —
  // разархивация проекта поднимает только каскадно погашенные сессии.
  { version: 51, id: MIGRATION_051_NAME, sql: MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT },
  // ADR-155 п. 5: durable-связка «tool-вызов `task` ↔ дочерняя сессия»
  // (`sessions.parent_call_id`) — без неё открытый вызов после рестарта не доиграть.
  { version: 52, id: MIGRATION_052_NAME, sql: MIGRATION_052_SESSION_PARENT_CALL_ID },
  // ADR-155 (аддендум B2): durable-связка «ожидание подтверждения ↔ вызов»
  // (`pending_approvals.call_id`) — без неё подтверждённый вызов после рестарта
  // закрывался tombstone'ом, а инструмент не исполнялся.
  { version: 53, id: MIGRATION_053_NAME, sql: MIGRATION_053_PENDING_APPROVAL_CALL_ID },
  // ADR-155 (аддендум B2): durable-решение человека по восстановленному
  // ожиданию (`pending_approvals.decision/decided_at/decided_by`) — ответ на
  // восстановленное ожидание фиксируется, а не превращается в грант в сессии.
  { version: 54, id: MIGRATION_054_NAME, sql: MIGRATION_054_PENDING_APPROVAL_DECISION },
  // ADR-155 (аддендум B2): durable-пауза таймера и durable-намерение
  // «Разрешить в сессии» (`pending_approvals.held/once`) — без них рестарт
  // возвращал снятый таймер и терял правило, одобренное человеком.
  { version: 55, id: MIGRATION_055_NAME, sql: MIGRATION_055_PENDING_APPROVAL_HELD_ONCE },
  // ADR-155 (аддендум B2): владелец истории открытого вызова
  // (`pending_approvals.call_session_id`) — без него ответ на восстановленное
  // подтверждение ребёнка обходил дерево сессий и терялся на недоступной ветке.
  { version: 56, id: MIGRATION_056_NAME, sql: MIGRATION_056_PENDING_APPROVAL_CALL_SESSION },
  // п.13: дефолтный агент/модель проекта и allowlist агентов/моделей
  // (`projects.llm`) — паритет с файловым backend (секция проекта).
  { version: 57, id: MIGRATION_057_NAME, sql: MIGRATION_057_PROJECT_LLM },
  // Квота staging-загрузок на владельца (находка аудита раунда 4 §7): размер
  // объекта в учёте ссылок (`blob_refs.size`) — расход владельца считается
  // запросом к порту, а не обходом blob-каталога.
  { version: 58, id: MIGRATION_058_NAME, sql: MIGRATION_058_BLOB_REFS_SIZE },
  // ADR-160 (Ф11): переименование провайдера памяти (`synth-plugin-memory` →
  // `synth-memory`): namespace данных, provider_id индексов и старые полные
  // имена тулов в сохранённых JSON (пайплайны, permission/toolsDisabled, сессии).
  { version: 59, id: MIGRATION_059_NAME, sql: MIGRATION_059_MEMORY_NAMESPACE_RENAME },
  // ADR-160 (Q7): project.memory.enabled → project.memory.provider.
  { version: 60, id: MIGRATION_060_NAME, sql: MIGRATION_060_PROJECT_MEMORY_PROVIDER },
  // ADR-160 (Q6): удаление засидированных встроенных шаблонов `builtin:memory-*`
  // (версии — каскадом; прогоны-история остаются).
  { version: 61, id: MIGRATION_061_NAME, sql: MIGRATION_061_DROP_BUILTIN_MEMORY_PIPELINES },
  // ADR-160 (Ф6/Ф11): скоупы факта — audience/scope/project_ids/agent_role/tags,
  // индексы (btree + GIN) и бэкфилл существующих фактов.
  { version: 62, id: MIGRATION_062_NAME, sql: MIGRATION_062_MEMORY_SCOPES },
  // ADR-160 (S13 п.5): отчёт по фактам с признаками секретов (RAISE NOTICE,
  // без изменений данных).
  { version: 63, id: MIGRATION_063_NAME, sql: MIGRATION_063_MEMORY_SECRET_SCAN },
  // ADR-090: нормализованный npm-реестр источника в lock-записи плагина.
  { version: 64, id: MIGRATION_064_NAME, sql: MIGRATION_064_PLUGIN_LOCK_REGISTRY },
  // Список инвариантов проекта (источник истины; `invariants` — производный текст).
  { version: 65, id: MIGRATION_065_NAME, sql: MIGRATION_065_PROJECT_INVARIANTS_LIST },
  // Переопределение лимитов инструкций проекта (`projects.instructions`) —
  // паритет с файловым backend (секция проекта).
  { version: 66, id: MIGRATION_066_NAME, sql: MIGRATION_066_PROJECT_INSTRUCTIONS },
  // PROP-165: адрес стенда UI аддона в записи пака (`pack_installations.ui_base_url`).
  { version: 67, id: MIGRATION_067_NAME, sql: MIGRATION_067_PACK_UI_BASE_URL },
];

/** Последняя (ожидаемая) версия схемы. */
export function latestSchemaVersion(migrations: readonly PostgresMigration[] = MIGRATIONS): number {
  return migrations.reduce((max, m) => (m.version > max ? m.version : max), 0);
}
