/**
 * Unit-тесты реестра миграций PostgreSQL-драйвера: новая миграция
 * `027_context_files` (ADR-116) зарегистрирована, идемпотентна и стоит
 * последней по версии.
 *
 * Живая БД не нужна: проверяется сам SQL (идемпотентность `IF NOT EXISTS`,
 * первичный ключ, индекс) и порядок/версия в реестре. Применение миграций
 * против живой БД — гейт `SYNTH_TEST_POSTGRES_DSN`
 * (`postgres.integration.test.ts`).
 */

import { describe, expect, it } from 'vitest';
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
import {
  MIGRATION_059_MEMORY_NAMESPACE_RENAME,
  MIGRATION_059_NAME,
  MEMORY_TOOL_NAME_RENAMES,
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
import { MIGRATIONS, latestSchemaVersion } from './index.js';

describe('миграция 023_session_worktree (ADR-114)', () => {
  it('зарегистрирована в реестре под версией 23', () => {
    const migration = MIGRATIONS.find((m) => m.version === 23);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('023_session_worktree');
    expect(migration!.sql).toBe(MIGRATION_023_SESSION_WORKTREE);
  });

  it('добавляет колонку worktree jsonb идемпотентно', () => {
    expect(MIGRATION_023_SESSION_WORKTREE).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS worktree jsonb;',
    );
    expect(MIGRATION_023_SESSION_WORKTREE).toContain('COMMENT ON COLUMN sessions.worktree');
  });
});

describe('миграция 024_blob_refs (ADR-115/ADR-116)', () => {
  it('зарегистрирована в реестре под версией 24', () => {
    const migration = MIGRATIONS.find((m) => m.version === 24);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('024_blob_refs');
    expect(migration!.sql).toBe(MIGRATION_024_BLOB_REFS);
  });

  it('заводит таблицу blob_refs с первичным ключом по тройке и индексом по владельцу', () => {
    expect(MIGRATION_024_BLOB_REFS).toContain('CREATE TABLE IF NOT EXISTS blob_refs');
    expect(MIGRATION_024_BLOB_REFS).toContain('PRIMARY KEY (blob_path, owner_kind, owner_id)');
    expect(MIGRATION_024_BLOB_REFS).toContain(
      'CREATE INDEX IF NOT EXISTS blob_refs_owner_idx ON blob_refs (owner_kind, owner_id);',
    );
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_024_BLOB_REFS).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
    expect(MIGRATION_024_BLOB_REFS).not.toMatch(/CREATE INDEX(?! IF NOT EXISTS)/);
  });
});

describe('миграция 025_packs_pipelines (ADR-116)', () => {
  it('зарегистрирована в реестре под версией 25', () => {
    const migration = MIGRATIONS.find((m) => m.version === 25);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('025_packs_pipelines');
    expect(migration!.sql).toBe(MIGRATION_025_PACKS_PIPELINES);
  });

  it('заводит таблицу реестра установок пакетов с ключом по имени', () => {
    expect(MIGRATION_025_PACKS_PIPELINES).toContain(
      'CREATE TABLE IF NOT EXISTS pack_installations',
    );
    expect(MIGRATION_025_PACKS_PIPELINES).toMatch(/name\s+text PRIMARY KEY/);
    expect(MIGRATION_025_PACKS_PIPELINES).toMatch(/provides\s+jsonb NOT NULL/);
    expect(MIGRATION_025_PACKS_PIPELINES).toMatch(/installed_at\s+timestamptz NOT NULL/);
  });

  it('заводит определения и экземпляры legacy-пайплайнов с индексами выборки', () => {
    expect(MIGRATION_025_PACKS_PIPELINES).toContain(
      'CREATE TABLE IF NOT EXISTS pipeline_definitions',
    );
    expect(MIGRATION_025_PACKS_PIPELINES).toContain(
      'CREATE TABLE IF NOT EXISTS pipeline_instances',
    );
    expect(MIGRATION_025_PACKS_PIPELINES).toContain(
      'CREATE INDEX IF NOT EXISTS pipeline_instances_pipeline_idx ON pipeline_instances (pipeline_id);',
    );
    expect(MIGRATION_025_PACKS_PIPELINES).toContain(
      'CREATE INDEX IF NOT EXISTS pipeline_instances_created_idx ON pipeline_instances (created_at DESC);',
    );
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_025_PACKS_PIPELINES).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
    expect(MIGRATION_025_PACKS_PIPELINES).not.toMatch(/CREATE INDEX(?! IF NOT EXISTS)/);
  });
});

describe('миграция 026_instance_skills (ADR-116)', () => {
  it('зарегистрирована в реестре под версией 26', () => {
    const migration = MIGRATIONS.find((m) => m.version === 26);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('026_instance_skills');
    expect(migration!.sql).toBe(MIGRATION_026_INSTANCE_SKILLS);
  });

  it('заводит таблицу метаданных скиллов: имя — ключ, frontmatter jsonb', () => {
    expect(MIGRATION_026_INSTANCE_SKILLS).toContain('CREATE TABLE IF NOT EXISTS instance_skills');
    expect(MIGRATION_026_INSTANCE_SKILLS).toMatch(/name\s+text PRIMARY KEY/);
    expect(MIGRATION_026_INSTANCE_SKILLS).toMatch(/frontmatter\s+jsonb/);
    expect(MIGRATION_026_INSTANCE_SKILLS).toMatch(/updated_at\s+timestamptz NOT NULL/);
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_026_INSTANCE_SKILLS).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
  });
});

describe('миграция 027_context_files (ADR-116)', () => {
  it('зарегистрирована в реестре под версией 27', () => {
    const migration = MIGRATIONS.find((m) => m.version === 27);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('027_context_files');
    expect(migration!.sql).toBe(MIGRATION_027_CONTEXT_FILES);
  });

  it('заводит таблицу файлов контекста: ключ (category, filename), content text', () => {
    expect(MIGRATION_027_CONTEXT_FILES).toContain('CREATE TABLE IF NOT EXISTS context_files');
    expect(MIGRATION_027_CONTEXT_FILES).toMatch(/category\s+text NOT NULL/);
    expect(MIGRATION_027_CONTEXT_FILES).toMatch(/filename\s+text NOT NULL/);
    expect(MIGRATION_027_CONTEXT_FILES).toMatch(/content\s+text NOT NULL/);
    expect(MIGRATION_027_CONTEXT_FILES).toContain('PRIMARY KEY (category, filename)');
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_027_CONTEXT_FILES).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
  });
});

describe('миграция 028_message_reasoning_signature (Anthropic thinking)', () => {
  it('зарегистрирована в реестре под версией 28', () => {
    const migration = MIGRATIONS.find((m) => m.version === 28);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('028_message_reasoning_signature');
    expect(migration!.sql).toBe(MIGRATION_028_MESSAGE_REASONING_SIGNATURE);
  });

  it('добавляет колонки подписи thinking и redacted-блоков идемпотентно', () => {
    expect(MIGRATION_028_MESSAGE_REASONING_SIGNATURE).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS reasoning_signature text;',
    );
    expect(MIGRATION_028_MESSAGE_REASONING_SIGNATURE).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS reasoning_redacted jsonb;',
    );
    expect(MIGRATION_028_MESSAGE_REASONING_SIGNATURE).toContain(
      'COMMENT ON COLUMN messages.reasoning_signature',
    );
  });
});

describe('миграция 029_message_stream_v2 (ADR-118)', () => {
  it('зарегистрирована в реестре под версией 29', () => {
    const migration = MIGRATIONS.find((m) => m.version === 29);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('029_message_stream_v2');
    expect(migration!.sql).toBe(MIGRATION_029_MESSAGE_STREAM_V2);
  });

  it('добавляет колонки ord/turn_id/step_index/status идемпотентно', () => {
    expect(MIGRATION_029_MESSAGE_STREAM_V2).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS ord integer;',
    );
    expect(MIGRATION_029_MESSAGE_STREAM_V2).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS turn_id text;',
    );
    expect(MIGRATION_029_MESSAGE_STREAM_V2).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS step_index integer;',
    );
    expect(MIGRATION_029_MESSAGE_STREAM_V2).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS status text;',
    );
  });

  it('заводит индекс по (session_id, ord) и не трогает seq', () => {
    expect(MIGRATION_029_MESSAGE_STREAM_V2).toContain(
      'CREATE INDEX IF NOT EXISTS messages_session_ord_idx ON messages (session_id, ord);',
    );
    // `seq` остаётся позиционным: ни колонка, ни уникальность не меняются.
    expect(MIGRATION_029_MESSAGE_STREAM_V2).not.toMatch(/ALTER TABLE messages\s+ADD COLUMN[^;]*\bseq\b/i);
    expect(MIGRATION_029_MESSAGE_STREAM_V2).not.toMatch(/DROP\s+(INDEX|CONSTRAINT)/i);
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_029_MESSAGE_STREAM_V2).not.toMatch(/ALTER TABLE(?! messages ADD COLUMN IF NOT EXISTS)/);
    expect(MIGRATION_029_MESSAGE_STREAM_V2).not.toMatch(/CREATE INDEX(?! IF NOT EXISTS)/);
  });
});

describe('миграция 030_session_retry (ADR-118 — активность сессии)', () => {
  it('зарегистрирована в реестре под версией 30', () => {
    const migration = MIGRATIONS.find((m) => m.version === 30);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('030_session_retry');
    expect(migration!.sql).toBe(MIGRATION_030_SESSION_RETRY);
  });

  it('добавляет колонку retry идемпотентно', () => {
    expect(MIGRATION_030_SESSION_RETRY).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS retry jsonb;',
    );
    expect(MIGRATION_030_SESSION_RETRY).toContain('COMMENT ON COLUMN sessions.retry');
    expect(MIGRATION_030_SESSION_RETRY).not.toMatch(/ALTER TABLE(?! sessions ADD COLUMN IF NOT EXISTS)/);
  });
});

describe('реестр миграций', () => {
  it('версии строго возрастают и уникальны', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(new Set(versions).size).toBe(versions.length);
  });
});
describe('миграция 031_ssh_key_policy (PROP-124 — политика SSH-ключа)', () => {
  it('зарегистрирована в реестре под версией 31', () => {
    const migration = MIGRATIONS.find((m) => m.version === 31);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('031_ssh_key_policy');
    expect(migration!.sql).toBe(MIGRATION_031_SSH_KEY_POLICY);
  });

  it('добавляет колонки политики идемпотентно', () => {
    expect(MIGRATION_031_SSH_KEY_POLICY).toContain(
      'ALTER TABLE ssh_keys ADD COLUMN IF NOT EXISTS usages text[] NOT NULL DEFAULT ARRAY[\'git\'];',
    );
    expect(MIGRATION_031_SSH_KEY_POLICY).toContain(
      'ALTER TABLE ssh_keys ADD COLUMN IF NOT EXISTS allow_hosts text[] NOT NULL DEFAULT ARRAY[]::text[];',
    );
    expect(MIGRATION_031_SSH_KEY_POLICY).toContain(
      'ALTER TABLE ssh_keys ADD COLUMN IF NOT EXISTS allow_ports integer[] NOT NULL DEFAULT ARRAY[]::integer[];',
    );
    expect(MIGRATION_031_SSH_KEY_POLICY).not.toMatch(/ALTER TABLE(?! ssh_keys ADD COLUMN IF NOT EXISTS)/);
  });
});

describe('миграция 032_mcp_remote_mode (PROP-125 — режим доставки MCP-сервера)', () => {
  it('зарегистрирована в реестре под версией 32', () => {
    const migration = MIGRATIONS.find((m) => m.version === 32);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('032_mcp_remote_mode');
    expect(migration!.sql).toBe(MIGRATION_032_MCP_REMOTE_MODE);
  });

  it('добавляет колонку remote_mode идемпотентно', () => {
    expect(MIGRATION_032_MCP_REMOTE_MODE).toContain(
      "ALTER TABLE mcp_registry ADD COLUMN IF NOT EXISTS remote_mode text NOT NULL DEFAULT 'auto';",
    );
    expect(MIGRATION_032_MCP_REMOTE_MODE).toContain('COMMENT ON COLUMN mcp_registry.remote_mode');
    expect(MIGRATION_032_MCP_REMOTE_MODE).not.toMatch(/ALTER TABLE(?! mcp_registry ADD COLUMN IF NOT EXISTS)/);
  });
});

describe('миграция 033_session_source_id (маркер источника при переносе)', () => {
  it('зарегистрирована в реестре под версией 33', () => {
    const migration = MIGRATIONS.find((m) => m.version === 33);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('033_session_source_id');
    expect(migration!.sql).toBe(MIGRATION_033_SESSION_SOURCE_ID);
  });

  it('добавляет колонку и partial-индекс идемпотентно', () => {
    expect(MIGRATION_033_SESSION_SOURCE_ID).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS source_session_id text;',
    );
    expect(MIGRATION_033_SESSION_SOURCE_ID).toContain(
      'CREATE INDEX IF NOT EXISTS sessions_project_source_idx ON sessions (project_id, source_session_id) WHERE source_session_id IS NOT NULL;',
    );
    expect(MIGRATION_033_SESSION_SOURCE_ID).toContain('COMMENT ON COLUMN sessions.source_session_id');
  });
});

describe('миграция 034_pending_approvals (ожидания подтверждений, ADR-029)', () => {
  it('зарегистрирована в реестре под версией 34', () => {
    const migration = MIGRATIONS.find((m) => m.version === 34);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('034_pending_approvals');
    expect(migration!.sql).toBe(MIGRATION_034_PENDING_APPROVALS);
  });

  it('создаёт таблицу ожиданий и индекс по сессии идемпотентно', () => {
    expect(MIGRATION_034_PENDING_APPROVALS).toContain(
      'CREATE TABLE IF NOT EXISTS pending_approvals (',
    );
    expect(MIGRATION_034_PENDING_APPROVALS).toContain(
      'CREATE INDEX IF NOT EXISTS pending_approvals_session_idx ON pending_approvals (session_id);',
    );
    expect(MIGRATION_034_PENDING_APPROVALS).toContain(
      'COMMENT ON TABLE pending_approvals',
    );
    // Ожидания лежат в отдельной таблице, а не в документе сессии: полная
    // запись сессии затирала бы точечные записи результатов параллельных тулов.
    expect(MIGRATION_034_PENDING_APPROVALS).not.toContain('ALTER TABLE sessions');
  });
});

describe('миграция 035_project_access (список доступа к проекту, PROP-133)', () => {
  it('зарегистрирована в реестре под версией 35', () => {
    const migration = MIGRATIONS.find((m) => m.version === 35);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('035_project_access');
    expect(migration!.sql).toBe(MIGRATION_035_PROJECT_ACCESS);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет колонки group_members и everyone_role идемпотентно', () => {
    expect(MIGRATION_035_PROJECT_ACCESS).toContain(
      'ALTER TABLE projects ADD COLUMN IF NOT EXISTS group_members jsonb',
    );
    expect(MIGRATION_035_PROJECT_ACCESS).toContain(
      'ALTER TABLE projects ADD COLUMN IF NOT EXISTS everyone_role text',
    );
    expect(MIGRATION_035_PROJECT_ACCESS).toContain(
      'COMMENT ON COLUMN projects.group_members',
    );
    expect(MIGRATION_035_PROJECT_ACCESS).not.toMatch(
      /ALTER TABLE(?! projects ADD COLUMN IF NOT EXISTS)/,
    );
  });

  it('аддитивна: состояние доступа по умолчанию — «только автор»', () => {
    // Пустые группы и NULL в «всем» — поведение до PROP-133 не меняется.
    expect(MIGRATION_035_PROJECT_ACCESS).toContain(
      "group_members jsonb NOT NULL DEFAULT '{}'::jsonb",
    );
    expect(MIGRATION_035_PROJECT_ACCESS).not.toMatch(/DROP\s+(COLUMN|TABLE)/i);
    expect(MIGRATION_035_PROJECT_ACCESS).not.toMatch(/ALTER TABLE projects\s+ADD COLUMN(?! IF NOT EXISTS)/);
  });
});

describe('миграция 036_message_mentions (@-упоминания, ADR-126 §2)', () => {
  it('зарегистрирована под версией 36', () => {
    const migration = MIGRATIONS.find((m) => m.version === 36);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('036_message_mentions');
    expect(migration!.sql).toBe(MIGRATION_036_MESSAGE_MENTIONS);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет messages.mentions jsonb идемпотентно', () => {
    expect(MIGRATION_036_MESSAGE_MENTIONS).toContain(
      'ALTER TABLE messages ADD COLUMN IF NOT EXISTS mentions jsonb',
    );
    expect(MIGRATION_036_MESSAGE_MENTIONS).not.toMatch(/DROP\s+(COLUMN|TABLE)/i);
  });
});

describe('миграция 037_timers (таймеры и будильники, PROP-141)', () => {
  it('зарегистрирована под версией 37', () => {
    const migration = MIGRATIONS.find((m) => m.version === 37);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('037_timers');
    expect(migration!.sql).toBe(MIGRATION_037_TIMERS);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('заводит таблицу timers: проект и сессия обязательны, повтор — jsonb', () => {
    expect(MIGRATION_037_TIMERS).toContain('CREATE TABLE IF NOT EXISTS timers (');
    expect(MIGRATION_037_TIMERS).toMatch(/project_id\s+text NOT NULL/);
    expect(MIGRATION_037_TIMERS).toMatch(/session_id\s+text NOT NULL/);
    expect(MIGRATION_037_TIMERS).toMatch(/repeat\s+jsonb NOT NULL/);
    expect(MIGRATION_037_TIMERS).toMatch(/fires_at\s+timestamptz NOT NULL/);
  });

  it('заводит append-only таблицу timer_firings с порядком добавления', () => {
    expect(MIGRATION_037_TIMERS).toContain('CREATE TABLE IF NOT EXISTS timer_firings (');
    expect(MIGRATION_037_TIMERS).toMatch(/seq\s+bigserial PRIMARY KEY/);
    expect(MIGRATION_037_TIMERS).toMatch(/lag_ms\s+bigint NOT NULL/);
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_037_TIMERS).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
    expect(MIGRATION_037_TIMERS).not.toMatch(/CREATE INDEX(?! IF NOT EXISTS)/);
    expect(MIGRATION_037_TIMERS).not.toMatch(/DROP\s+(COLUMN|TABLE)/i);
  });
});

describe('миграция 038_schedule_project_id (проект расписания, PROP-141)', () => {
  it('зарегистрирована под версией 38', () => {
    const migration = MIGRATIONS.find((m) => m.version === 38);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('038_schedule_project_id');
    expect(migration!.sql).toBe(MIGRATION_038_SCHEDULE_PROJECT_ID);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет колонку project_id идемпотентно + индекс по ней', () => {
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain(
      'ALTER TABLE schedules ADD COLUMN IF NOT EXISTS project_id text',
    );
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain(
      'CREATE INDEX IF NOT EXISTS schedules_project_idx ON schedules (project_id)',
    );
  });

  it('бэкфилт проекта из цели: pipeline → projectId, ephemeral → project, bound/queue → проект сессии', () => {
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain("NULLIF(target->>'projectId', '')");
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain("NULLIF(target->>'project', '')");
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain(
      '(SELECT s.project_id FROM sessions s WHERE s.id = target->>\'sessionId\')',
    );
  });

  it('проект не выводится — запись не теряется, а отключается (project_required)', () => {
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain(
      "SET enabled = false, last_error = 'project_required'",
    );
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain('WHERE project_id IS NULL OR project_id =');
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).not.toMatch(/DELETE\s+FROM/i);
  });

  it('идемпотентна (IF NOT EXISTS + WHERE project_id IS NULL), без DROP', () => {
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).not.toMatch(
      /ALTER TABLE schedules ADD COLUMN(?! IF NOT EXISTS)/,
    );
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).toContain('WHERE project_id IS NULL;');
    expect(MIGRATION_038_SCHEDULE_PROJECT_ID).not.toMatch(/DROP\s+(COLUMN|TABLE)/i);
  });
});

describe('миграция 039_session_context_usage (кэш занятости контекста, ADR-148 этап 5)', () => {
  it('зарегистрирована под версией 39 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 39);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('039_session_context_usage');
    expect(migration!.sql).toBe(MIGRATION_039_SESSION_CONTEXT_USAGE);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет колонки кэша идемпотентно и только аддитивно', () => {
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_tokens integer',
    );
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_window integer',
    );
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).not.toMatch(/DROP\s+(COLUMN|TABLE)/i);
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).not.toMatch(
      /ALTER TABLE(?! sessions ADD COLUMN IF NOT EXISTS)/,
    );
  });

  it('legacy-записи остаются валидными: колонки nullable, без backfill', () => {
    // NULL = «кэша нет» → контекст считается прежним путём (по истории).
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).not.toMatch(/SET NOT NULL/i);
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).not.toMatch(/UPDATE sessions/i);
    expect(MIGRATION_039_SESSION_CONTEXT_USAGE).not.toMatch(/DEFAULT/i);
  });
});

describe('миграция 040_mcp_registry_scope (проектный скоуп записи реестра MCP, PROP-146)', () => {
  it('зарегистрирована в реестре под версией 40 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 40);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('040_mcp_registry_scope');
    expect(migration!.sql).toBe(MIGRATION_040_MCP_REGISTRY_SCOPE);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет nullable-колонку scope_id идемпотентно', () => {
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).toContain(
      'ALTER TABLE mcp_registry ADD COLUMN IF NOT EXISTS scope_id text;',
    );
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).toContain('COMMENT ON COLUMN mcp_registry.scope_id');
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(
      /ALTER TABLE(?! mcp_registry ADD COLUMN IF NOT EXISTS)/,
    );
    // NULL = instance-запись: NOT NULL/DEFAULT сломали бы чтение legacy-строк.
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(/SET NOT NULL/i);
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(/DEFAULT/i);
  });

  it('мигрирует legacy origin=user в instance', () => {
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).toContain(
      "UPDATE mcp_registry SET origin = 'instance' WHERE origin = 'user';",
    );
  });

  it('не трогает глобальную уникальность имени и ничего не удаляет', () => {
    // Уникальность имени — осознанное отклонение от `(project_id, name)` PROP-146.
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(/DROP\s+CONSTRAINT/i);
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(/ADD CONSTRAINT/i);
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(/DROP\s+(COLUMN|TABLE)/i);
    expect(MIGRATION_040_MCP_REGISTRY_SCOPE).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('миграция 041_vault_secrets (единый слой секретов, PROP-145 шаг 1b)', () => {
  it('зарегистрирована в реестре под версией 41 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 41);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('041_vault_secrets');
    expect(migration!.sql).toBe(MIGRATION_041_VAULT_SECRETS);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('заводит таблицу vault_secrets со скоупом в ключе', () => {
    expect(MIGRATION_041_VAULT_SECRETS).toContain('CREATE TABLE IF NOT EXISTS vault_secrets (');
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/scope_kind\s+text NOT NULL/);
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/scope_id\s+text NOT NULL/);
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/kind\s+text NOT NULL/);
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/material\s+text NOT NULL/);
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/refresh_enc\s+text/);
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/kind_spec\s+jsonb/);
    expect(MIGRATION_041_VAULT_SECRETS).toContain('PRIMARY KEY (scope_kind, scope_id, id)');
  });

  it('имя уникально в скоупе (UNIQUE), это контракт duplicate_name порта', () => {
    expect(MIGRATION_041_VAULT_SECRETS).toContain('UNIQUE (scope_kind, scope_id, name)');
  });

  it('держит домен скоупа CHECK-ограничением', () => {
    expect(MIGRATION_041_VAULT_SECRETS).toContain(
      "CHECK (scope_kind IN ('instance', 'project'))",
    );
  });

  it('индексирует скоуп и комментирует таблицу/колонки по-русски', () => {
    expect(MIGRATION_041_VAULT_SECRETS).toContain(
      'CREATE INDEX IF NOT EXISTS vault_secrets_scope_idx ON vault_secrets (scope_kind, scope_id);',
    );
    expect(MIGRATION_041_VAULT_SECRETS).toContain('COMMENT ON TABLE vault_secrets IS');
    expect(MIGRATION_041_VAULT_SECRETS).toContain('COMMENT ON COLUMN vault_secrets.material IS');
    expect(MIGRATION_041_VAULT_SECRETS).toContain('COMMENT ON COLUMN vault_secrets.expires_at IS');
  });

  it('срок действия — text: date-only форма не нормализуется (паритет с file/memory)', () => {
    // `timestamptz` вернул бы `2027-01-01T00:00:00.000Z`, тогда как контракт
    // порта (и файловая реализация) отдают значение как есть.
    expect(MIGRATION_041_VAULT_SECRETS).toMatch(/expires_at\s+text/);
    expect(MIGRATION_041_VAULT_SECRETS).not.toMatch(/expires_at\s+timestamptz/);
  });

  it('идемпотентна (IF NOT EXISTS), аддитивна и ничего не удаляет', () => {
    expect(MIGRATION_041_VAULT_SECRETS).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
    expect(MIGRATION_041_VAULT_SECRETS).not.toMatch(/CREATE INDEX(?! IF NOT EXISTS)/);
    expect(MIGRATION_041_VAULT_SECRETS).not.toMatch(/ALTER TABLE/i);
    expect(MIGRATION_041_VAULT_SECRETS).not.toMatch(/DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i);
    expect(MIGRATION_041_VAULT_SECRETS).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('миграция 042_vault_secret_description (описание секрета, PROP-145 шаг 2c)', () => {
  it('зарегистрирована в реестре под версией 42 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 42);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('042_vault_secret_description');
    expect(migration!.sql).toBe(MIGRATION_042_VAULT_SECRET_DESCRIPTION);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет nullable-колонку description идемпотентно', () => {
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).toContain(
      'ALTER TABLE vault_secrets ADD COLUMN IF NOT EXISTS description text;',
    );
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).toContain(
      'COMMENT ON COLUMN vault_secrets.description',
    );
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(
      /ALTER TABLE(?! vault_secrets ADD COLUMN IF NOT EXISTS)/,
    );
  });

  it('описание необязательное: без NOT NULL и DEFAULT (legacy-строки — NULL)', () => {
    // NOT NULL/DEFAULT сломали бы чтение существующих записей и разошлись бы с
    // файловой и in-memory реализациями, где поля просто нет.
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(/SET NOT NULL/i);
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(/\bDEFAULT\b/i);
    // Лимит длины — правило порта (`validateVaultDescription`), не CHECK в БД:
    // иначе код ошибки зависел бы от backend'а.
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(/CHECK\s*\(/i);
  });

  it('аддитивна и ничего не удаляет/не переписывает', () => {
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(/DELETE\s+FROM/i);
    expect(MIGRATION_042_VAULT_SECRET_DESCRIPTION).not.toMatch(/UPDATE\s+/i);
  });
});

describe('миграция 043_session_obfuscation_refs (ссылки обфускации, PROP-145 шаг 4a)', () => {
  it('зарегистрирована в реестре под версией 43 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 43);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('043_session_obfuscation_refs');
    expect(migration!.sql).toBe(MIGRATION_043_SESSION_OBFUSCATION_REFS);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет колонку obfuscation_refs jsonb идемпотентно', () => {
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS obfuscation_refs jsonb;',
    );
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).toContain(
      'COMMENT ON COLUMN sessions.obfuscation_refs',
    );
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).not.toMatch(
      /ALTER TABLE(?! sessions ADD COLUMN IF NOT EXISTS)/,
    );
  });

  it('ссылки необязательные: без NOT NULL и DEFAULT (legacy-строки — NULL)', () => {
    // NULL = «ссылок нет» → работает legacy-карта `obfuscation_map`.
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).not.toMatch(/SET NOT NULL/i);
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).not.toMatch(/\bDEFAULT\b/i);
  });

  it('аддитивна и ничего не удаляет/не переписывает', () => {
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).not.toMatch(/DELETE\s+FROM/i);
    expect(MIGRATION_043_SESSION_OBFUSCATION_REFS).not.toMatch(/UPDATE\s+/i);
  });
});

describe('миграция 044_ssh_key_secret_ref (материал SSH-ключа в vault, PROP-145 фаза 5a)', () => {
  it('зарегистрирована в реестре под версией 44 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 44);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('044_ssh_key_secret_ref');
    expect(migration!.sql).toBe(MIGRATION_044_SSH_KEY_SECRET_REF);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет колонку secret_ref jsonb идемпотентно', () => {
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).toContain(
      'ALTER TABLE ssh_keys ADD COLUMN IF NOT EXISTS secret_ref jsonb;',
    );
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).toContain('COMMENT ON COLUMN ssh_keys.secret_ref');
    // Допустимы только `ADD COLUMN IF NOT EXISTS` и `ALTER COLUMN … DROP NOT NULL`:
    // любая другая правка схемы ssh_keys — уже не аддитивная миграция.
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).not.toMatch(
      /ALTER TABLE(?! ssh_keys (ADD COLUMN IF NOT EXISTS|ALTER COLUMN \w+ DROP NOT NULL))/,
    );
  });

  it('снимает NOT NULL с legacy-колонок материала (переехавшие ключи без шифротекста)', () => {
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).toContain(
      'ALTER TABLE ssh_keys ALTER COLUMN private_enc DROP NOT NULL;',
    );
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).toContain(
      'ALTER TABLE ssh_keys ALTER COLUMN passphrase_enc DROP NOT NULL;',
    );
    // Обратного (`SET NOT NULL`) быть не должно: ключи в vault живут без шифротекста в строке.
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).not.toMatch(/SET NOT NULL/i);
  });

  it('не теряет данные legacy-ключей: без DROP/DELETE/UPDATE и без DEFAULT', () => {
    // Материал старых ключей остаётся резервом до сверки человеком (перенос значений —
    // `migrateSshKeysToVault`, а не DDL-миграция).
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).not.toMatch(/DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i);
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).not.toMatch(/DELETE\s+FROM/i);
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_044_SSH_KEY_SECRET_REF).not.toMatch(/\bDEFAULT\b/i);
  });
});

describe('миграция 046_authority_secret_context (контекст секрета в журнале, PROP-145 фаза 5d)', () => {
  it('зарегистрирована в реестре под версией 46 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 46);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('046_authority_secret_context');
    expect(migration!.sql).toBe(MIGRATION_046_AUTHORITY_SECRET_CONTEXT);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('добавляет колонку secret_context jsonb идемпотентно', () => {
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).toContain(
      'ALTER TABLE authority_decisions ADD COLUMN IF NOT EXISTS secret_context jsonb;',
    );
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).toContain(
      'COMMENT ON COLUMN authority_decisions.secret_context',
    );
    // Единственная правка схемы — аддитивная колонка; никаких NOT NULL/DEFAULT
    // (у остальных целей контекста секрета не существует → NULL).
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).not.toMatch(/SET NOT NULL/i);
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).not.toMatch(/\bDEFAULT\b/i);
  });

  it('индекс по назначению использования — выражение по jsonb-полю', () => {
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).toContain(
      "CREATE INDEX IF NOT EXISTS authority_decisions_secret_purpose_idx",
    );
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).toContain(
      "((secret_context->>'purpose'))",
    );
  });

  it('аддитивна и ничего не удаляет/не переписывает', () => {
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).not.toMatch(/DELETE\s+FROM/i);
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).not.toMatch(/UPDATE\s+/i);
  });

  it('не заводит места под значение секрета (только назначение и скоуп)', () => {
    // В комментарии прямо сказано, что значения нет: колонка — метаданные разбора.
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).toContain('значения секрета нет');
    expect(MIGRATION_046_AUTHORITY_SECRET_CONTEXT).not.toMatch(/secret_value|value_enc|plaintext/i);
  });
});

describe('миграция 047_vault_secret_state (состояние записи vault, ADR-151)', () => {
  it('зарегистрирована в реестре под версией 47 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 47);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe('047_vault_secret_state');
    expect(migration!.sql).toBe(MIGRATION_047_VAULT_SECRET_STATE);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });

  it('снимает NOT NULL с material: запись без значения (`pending`) — легальное состояние', () => {
    expect(MIGRATION_047_VAULT_SECRET_STATE).toContain(
      'ALTER TABLE vault_secrets ALTER COLUMN material DROP NOT NULL;',
    );
    // Обратного (`SET NOT NULL`) быть не должно: `pending` — не дефект данных.
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/SET NOT NULL/i);
  });

  it('добавляет nullable-колонку revoked_at идемпотентно', () => {
    expect(MIGRATION_047_VAULT_SECRET_STATE).toContain(
      'ALTER TABLE vault_secrets ADD COLUMN IF NOT EXISTS revoked_at timestamptz;',
    );
    expect(MIGRATION_047_VAULT_SECRET_STATE).toContain('COMMENT ON COLUMN vault_secrets.revoked_at');
    expect(MIGRATION_047_VAULT_SECRET_STATE).toContain('COMMENT ON COLUMN vault_secrets.material');
    // NULL = «не отозвана»: DEFAULT переписывал бы legacy-строки.
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/\bDEFAULT\b/i);
  });

  it('не хранит состояние отдельной колонкой (оно вычисляется)', () => {
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/ADD COLUMN[^;]*\bstate\b/i);
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/\bCHECK\s*\(/i);
  });

  it('аддитивна и ничего не удаляет/не переписывает', () => {
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/DELETE\s+FROM/i);
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/UPDATE\s+/i);
  });

  it('не заводит места под значение секрета', () => {
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/secret_value|value_enc|plaintext/i);
    expect(MIGRATION_047_VAULT_SECRET_STATE).not.toMatch(/material\s+text\s+NOT NULL/i);
  });
});

describe('миграция 048_project_archived_at (PROP-154 Ф1)', () => {
  it('зарегистрирована в реестре под версией 48', () => {
    const migration = MIGRATIONS.find((m) => m.version === 48);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_048_NAME);
    expect(migration!.sql).toBe(MIGRATION_048_PROJECT_ARCHIVED_AT);
  });

  it('добавляет nullable archived_at в projects идемпотентно', () => {
    expect(MIGRATION_048_PROJECT_ARCHIVED_AT).toContain(
      'ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived_at timestamptz;',
    );
    expect(MIGRATION_048_PROJECT_ARCHIVED_AT).toContain(
      'CREATE INDEX IF NOT EXISTS projects_archived_at_idx',
    );
    expect(MIGRATION_048_PROJECT_ARCHIVED_AT).toContain('COMMENT ON COLUMN projects.archived_at');
  });

  it('аддитивна и ничего не удаляет/не переписывает', () => {
    expect(MIGRATION_048_PROJECT_ARCHIVED_AT).not.toMatch(/DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i);
    expect(MIGRATION_048_PROJECT_ARCHIVED_AT).not.toMatch(/UPDATE\s+/i);
  });
});

describe('миграция 049_user_settings (PROP-154 Ф2)', () => {
  it('зарегистрирована в реестре под версией 49', () => {
    const migration = MIGRATIONS.find((m) => m.version === 49);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_049_NAME);
    expect(migration!.sql).toBe(MIGRATION_049_USER_SETTINGS);
  });

  it('заводит user_settings: PK user_id, settings jsonb, updated_at', () => {
    expect(MIGRATION_049_USER_SETTINGS).toContain('CREATE TABLE IF NOT EXISTS user_settings');
    expect(MIGRATION_049_USER_SETTINGS).toMatch(/user_id\s+text PRIMARY KEY/);
    expect(MIGRATION_049_USER_SETTINGS).toMatch(/settings\s+jsonb NOT NULL DEFAULT '\{\}'::jsonb/);
    expect(MIGRATION_049_USER_SETTINGS).toMatch(/updated_at\s+timestamptz NOT NULL DEFAULT now\(\)/);
  });

  it('идемпотентна (IF NOT EXISTS)', () => {
    expect(MIGRATION_049_USER_SETTINGS).not.toMatch(/CREATE TABLE(?! IF NOT EXISTS)/);
  });
});

describe('миграция 050_session_completed_at (PROP-154 Ф3)', () => {
  it('зарегистрирована в реестре под версией 50', () => {
    const migration = MIGRATIONS.find((m) => m.version === 50);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_050_NAME);
    expect(migration!.sql).toBe(MIGRATION_050_SESSION_COMPLETED_AT);
  });

  it('добавляет nullable completed_at/completed_by в sessions идемпотентно', () => {
    expect(MIGRATION_050_SESSION_COMPLETED_AT).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS completed_at timestamptz;',
    );
    expect(MIGRATION_050_SESSION_COMPLETED_AT).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS completed_by text;',
    );
    expect(MIGRATION_050_SESSION_COMPLETED_AT).toContain('COMMENT ON COLUMN sessions.completed_at');
    expect(MIGRATION_050_SESSION_COMPLETED_AT).toContain('COMMENT ON COLUMN sessions.completed_by');
  });

  it('аддитивна и ничего не удаляет/не переписывает', () => {
    expect(MIGRATION_050_SESSION_COMPLETED_AT).not.toMatch(/DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i);
    expect(MIGRATION_050_SESSION_COMPLETED_AT).not.toMatch(/UPDATE\s+/i);
  });
});

describe('миграция 051_session_archived_by_project (PROP-154 Ф4)', () => {
  it('зарегистрирована в реестре под версией 51 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 51);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_051_NAME);
    expect(migration!.sql).toBe(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT);
  });

  it('добавляет колонку archived_by_project идемпотентно (boolean NOT NULL DEFAULT false)', () => {
    // DEFAULT false = «не каскадная» для всех legacy-строк: чтение даёт `undefined`
    // (паритет с файловым backend, где поля просто нет).
    expect(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS archived_by_project boolean NOT NULL DEFAULT false;',
    );
    expect(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT).toContain(
      'COMMENT ON COLUMN sessions.archived_by_project',
    );
  });

  it('идемпотентна и аддитивна (никаких DROP/UPDATE/DELETE)', () => {
    expect(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT).not.toMatch(
      /ALTER TABLE(?! sessions ADD COLUMN IF NOT EXISTS)/,
    );
    expect(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_051_SESSION_ARCHIVED_BY_PROJECT).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('реестр миграций — версии монотонны и последние', () => {
  it('latestSchemaVersion — 56 (ADR-155 B2 добавил 056 последней)', () => {
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(56);
  });
});
describe('миграция 052_session_parent_call_id (ADR-155 п. 5)', () => {
  it('зарегистрирована в реестре под версией 52', () => {
    const migration = MIGRATIONS.find((m) => m.version === 52);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_052_NAME);
    expect(migration!.id).toBe('052_session_parent_call_id');
    expect(migration!.sql).toBe(MIGRATION_052_SESSION_PARENT_CALL_ID);
    // 052 больше не последняя (ADR-155 B2 добавил 053) — проверяем лишь то, что
    // версия на месте и не выше ожидаемой схемы.
    expect(migration!.version).toBeLessThanOrEqual(latestSchemaVersion(MIGRATIONS));
  });

  it('добавляет nullable-колонку parent_call_id идемпотентно', () => {
    // Nullable: у сессий без связки (созданы человеком/до ADR-155) значения нет.
    expect(MIGRATION_052_SESSION_PARENT_CALL_ID).toContain(
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parent_call_id text;',
    );
    expect(MIGRATION_052_SESSION_PARENT_CALL_ID).toContain(
      'COMMENT ON COLUMN sessions.parent_call_id',
    );
  });

  it('идемпотентна и аддитивна (никаких DROP/UPDATE/DELETE)', () => {
    expect(MIGRATION_052_SESSION_PARENT_CALL_ID).not.toMatch(
      /ALTER TABLE(?! sessions ADD COLUMN IF NOT EXISTS)/,
    );
    expect(MIGRATION_052_SESSION_PARENT_CALL_ID).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_052_SESSION_PARENT_CALL_ID).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_052_SESSION_PARENT_CALL_ID).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('миграция 053_pending_approval_call_id (ADR-155, аддендум B2)', () => {
  it('зарегистрирована в реестре под версией 53', () => {
    const migration = MIGRATIONS.find((m) => m.version === 53);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_053_NAME);
    expect(migration!.id).toBe('053_pending_approval_call_id');
    expect(migration!.sql).toBe(MIGRATION_053_PENDING_APPROVAL_CALL_ID);
    // 053 больше не последняя (ADR-155 B2 добавил 054) — проверяем лишь то, что
    // версия на месте и не выше ожидаемой схемы.
    expect(migration!.version).toBeLessThanOrEqual(latestSchemaVersion(MIGRATIONS));
  });

  it('добавляет nullable-колонку call_id идемпотентно', () => {
    // Nullable: у записей до B2 (legacy) связки с вызовом нет — такой открытый
    // вызов закрывается по стратегии восстановления тула.
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS call_id text;',
    );
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).toContain(
      'COMMENT ON COLUMN pending_approvals.call_id',
    );
  });

  it('добавляет колонки привязки Authority-слоя action/target (ADR-106 Ф3)', () => {
    // Без них перевзведённое после рестарта ожидание не восстановит пару
    // «действие × цель»: `ApprovalRegistry.claim` не найдёт ожидание и ответ
    // носителя покрывающего гранта будет отклонён как unknown_approval.
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS action text;',
    );
    // `target` — jsonb: цель Authority-слоя это структура `{kind, ref, scope?}`,
    // тот же формат, что у файловой реализации (запись целиком в JSON).
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS target jsonb;',
    );
    // Обе nullable: пишутся только у привязанных запросов; legacy-строки
    // остаются валидными (колонка без NOT NULL/DEFAULT).
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).not.toMatch(/ADD COLUMN[^;]*NOT NULL/i);
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).toContain(
      'COMMENT ON COLUMN pending_approvals.action',
    );
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).toContain(
      'COMMENT ON COLUMN pending_approvals.target',
    );
  });

  it('меняет только таблицу ожиданий и аддитивна (никаких DROP/UPDATE/DELETE)', () => {
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).not.toMatch(
      /ALTER TABLE(?! pending_approvals ADD COLUMN IF NOT EXISTS)/,
    );
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_053_PENDING_APPROVAL_CALL_ID).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('миграция 054_pending_approval_decision (ADR-155, аддендум B2)', () => {
  it('зарегистрирована в реестре под версией 54', () => {
    const migration = MIGRATIONS.find((m) => m.version === 54);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_054_NAME);
    expect(migration!.id).toBe('054_pending_approval_decision');
    expect(migration!.sql).toBe(MIGRATION_054_PENDING_APPROVAL_DECISION);
    // 054 больше не последняя (ADR-155 B2 добавил 055) — проверяем лишь то, что
    // версия на месте и не выше ожидаемой схемы.
    expect(migration!.version).toBeLessThanOrEqual(latestSchemaVersion(MIGRATIONS));
  });

  it('добавляет nullable-колонки decision/decided_at/decided_by идемпотентно', () => {
    // Все три nullable: у записей до B2 и у ожиданий, которые ещё ждут ответа,
    // решения нет — строка обязана оставаться валидной (без NOT NULL/DEFAULT).
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS decision text;',
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS decided_at timestamptz;',
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS decided_by text;',
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).not.toMatch(/ADD COLUMN[^;]*NOT NULL/i);
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).not.toMatch(/ADD COLUMN[^;]*DEFAULT/i);
  });

  it('описывает колонки COMMENT-ами (диагностика без чтения кода)', () => {
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).toContain(
      'COMMENT ON COLUMN pending_approvals.decision',
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).toContain(
      'COMMENT ON COLUMN pending_approvals.decided_at',
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).toContain(
      'COMMENT ON COLUMN pending_approvals.decided_by',
    );
  });

  it('меняет только таблицу ожиданий и аддитивна (никаких DROP/UPDATE/DELETE)', () => {
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).not.toMatch(
      /ALTER TABLE(?! pending_approvals ADD COLUMN IF NOT EXISTS)/,
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_054_PENDING_APPROVAL_DECISION).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('миграция 055_pending_approval_held_once (ADR-155, аддендум B2)', () => {
  it('зарегистрирована в реестре под версией 55', () => {
    const migration = MIGRATIONS.find((m) => m.version === 55);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_055_NAME);
    expect(migration!.id).toBe('055_pending_approval_held_once');
    expect(migration!.sql).toBe(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE);
    // 055 больше не последняя (миграция 056 добавила `call_session_id`) —
    // проверяем лишь то, что версия на месте и не выше ожидаемой схемы.
    expect(migration!.version).toBeLessThanOrEqual(latestSchemaVersion(MIGRATIONS));
  });

  it('добавляет nullable-колонки held/once идемпотентно', () => {
    // Обе nullable: у legacy-записей и у ожиданий без паузы/без выбора «в
    // сессии» значения нет — строка обязана оставаться валидной.
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS held boolean;',
    );
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS once boolean;',
    );
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).not.toMatch(/ADD COLUMN[^;]*NOT NULL/i);
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).not.toMatch(/ADD COLUMN[^;]*DEFAULT/i);
  });

  it('описывает колонки COMMENT-ами (диагностика без чтения кода)', () => {
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).toContain(
      'COMMENT ON COLUMN pending_approvals.held',
    );
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).toContain(
      'COMMENT ON COLUMN pending_approvals.once',
    );
  });

  it('меняет только таблицу ожиданий и аддитивна (никаких DROP/UPDATE/DELETE)', () => {
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).not.toMatch(
      /ALTER TABLE(?! pending_approvals ADD COLUMN IF NOT EXISTS)/,
    );
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_055_PENDING_APPROVAL_HELD_ONCE).not.toMatch(/DELETE\s+FROM/i);
  });
});

describe('миграция 056_pending_approval_call_session (ADR-155, аддендум B2)', () => {
  it('зарегистрирована в реестре под версией 56 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 56);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_056_NAME);
    expect(migration!.id).toBe('056_pending_approval_call_session');
    expect(migration!.sql).toBe(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION);
    // Версия — максимальная: реестр применяется по возрастанию, «потерянная»
    // версия в середине оставила бы колонку непримененной на живых инстансах, и
    // владельца истории вызова там не было бы (ответ снова пошёл бы обходом дерева).
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(migration!.version);
  });

  it('добавляет nullable-колонку call_session_id идемпотентно', () => {
    // Nullable: у legacy-записей и у прогонов без дочерней сессии
    // (`context_mode: none` — история не пишется) значения нет.
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).toContain(
      'ALTER TABLE pending_approvals ADD COLUMN IF NOT EXISTS call_session_id text;',
    );
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).not.toMatch(/ADD COLUMN[^;]*NOT NULL/i);
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).not.toMatch(/ADD COLUMN[^;]*DEFAULT/i);
  });

  it('описывает колонку COMMENT-ом (диагностика без чтения кода)', () => {
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).toContain(
      'COMMENT ON COLUMN pending_approvals.call_session_id',
    );
  });

  it('меняет только таблицу ожиданий и аддитивна (никаких DROP/UPDATE/DELETE)', () => {
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).not.toMatch(
      /ALTER TABLE(?! pending_approvals ADD COLUMN IF NOT EXISTS)/,
    );
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).not.toMatch(
      /DROP\s+(COLUMN|TABLE|CONSTRAINT|INDEX)/i,
    );
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).not.toMatch(/UPDATE\s+/i);
    expect(MIGRATION_056_PENDING_APPROVAL_CALL_SESSION).not.toMatch(/DELETE\s+FROM/i);
  });
});


describe('миграция 059_memory_namespace_rename (ADR-160, Ф11)', () => {
  it('зарегистрирована в реестре под версией 59', () => {
    const migration = MIGRATIONS.find((m) => m.version === 59);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_059_NAME);
    expect(migration!.id).toBe('059_memory_namespace_rename');
    expect(migration!.sql).toBe(MIGRATION_059_MEMORY_NAMESPACE_RENAME);
    expect(migration!.version).toBeLessThanOrEqual(latestSchemaVersion(MIGRATIONS));
  });

  it('меняет namespace фактов/индексов и provider_id на plugin:synth-memory', () => {
    const sql = MIGRATION_059_MEMORY_NAMESPACE_RENAME;
    expect(sql).toContain(
      "UPDATE memory_facts\n   SET namespace = 'plugin:synth-memory'\n WHERE namespace = 'plugin:synth-plugin-memory';",
    );
    expect(sql).toContain(
      "UPDATE memory_indexes\n   SET namespace = 'plugin:synth-memory'\n WHERE namespace = 'plugin:synth-plugin-memory';",
    );
    expect(sql).toContain(
      "UPDATE memory_indexes\n   SET provider_id = 'plugin:synth-memory'\n WHERE provider_id = 'plugin:synth-plugin-memory';",
    );
  });

  it('заменяет все 6 старых полных имён тулов через replace(col::text, old, new)::jsonb', () => {
    const sql = MIGRATION_059_MEMORY_NAMESPACE_RENAME;
    expect(MEMORY_TOOL_NAME_RENAMES).toHaveLength(6);
    for (const [oldName, newName] of MEMORY_TOOL_NAME_RENAMES) {
      expect(sql).toContain(`'${oldName}'`);
      expect(sql).toContain(`'${newName}'`);
      expect(sql).toContain(`replace(`);
    }
    expect(sql).toContain('replace(draft::text');
    expect(sql).toContain('replace(spec::text');
    expect(sql).toContain('replace(value::text');
    expect(sql).toContain('replace(settings::text');
    expect(sql).toMatch(/:jsonb/);
  });

  it('правит jsonb-колонки пайплайнов, настроек (permission/toolsDisabled) и сессий', () => {
    const sql = MIGRATION_059_MEMORY_NAMESPACE_RENAME;
    expect(sql).toContain('UPDATE pipeline_specs');
    expect(sql).toContain('UPDATE pipeline_versions');
    expect(sql).toContain('UPDATE settings');
    expect(sql).toContain("key IN ('permission', 'toolsDisabled')");
    expect(sql).toContain('UPDATE sessions');
    expect(sql).toContain("settings::text LIKE '%plugin_synth_plugin_memory_%'");
  });

  it('идемпотентна: только UPDATE с условием по старым значениям, без DROP/DDL', () => {
    const sql = MIGRATION_059_MEMORY_NAMESPACE_RENAME;
    expect(sql).not.toMatch(/DROP\s+(COLUMN|TABLE|INDEX|CONSTRAINT)/i);
    expect(sql).not.toMatch(/ALTER\s+TABLE/i);
    expect(sql).not.toMatch(/INSERT\s+INTO/i);
    // Каждый UPDATE ограничен старым значением/подстрокой.
    const updates = sql.match(/^UPDATE /gm) ?? [];
    const wheres = sql.match(/^ WHERE /gm) ?? [];
    expect(updates.length).toBeGreaterThan(0);
    expect(wheres.length).toBe(updates.length);
  });
});

describe('миграция 060_project_memory_provider (ADR-160, Q7)', () => {
  it('зарегистрирована в реестре под версией 60', () => {
    const migration = MIGRATIONS.find((m) => m.version === 60);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_060_NAME);
    expect(migration!.id).toBe('060_project_memory_provider');
    expect(migration!.sql).toBe(MIGRATION_060_PROJECT_MEMORY_PROVIDER);
  });

  it('переводит enabled !== false в provider=synth-memory, enabled:false — в {}', () => {
    const sql = MIGRATION_060_PROJECT_MEMORY_PROVIDER;
    expect(sql).toContain('UPDATE projects');
    expect(sql).toContain("memory->>'enabled' = 'false'");
    expect(sql).toContain("'{}'::jsonb");
    expect(sql).toContain("jsonb_build_object('provider', 'synth-memory')");
    expect(sql).toContain("jsonb_typeof(memory) = 'object'");
    expect(sql).toContain("memory ? 'enabled'");
  });

  it('не трогает проекты без memory и ничего не удаляет', () => {
    const sql = MIGRATION_060_PROJECT_MEMORY_PROVIDER;
    expect(sql).toContain('memory IS NOT NULL');
    expect(sql).not.toMatch(/DROP\s+(COLUMN|TABLE|INDEX|CONSTRAINT)/i);
    expect(sql).not.toMatch(/DELETE\s+FROM/i);
    expect(sql).not.toMatch(/INSERT\s+INTO/i);
  });
});

describe('миграция 061_drop_builtin_memory_pipelines (ADR-160, Q6/Ф10)', () => {
  it('зарегистрирована в реестре под версией 61', () => {
    const migration = MIGRATIONS.find((m) => m.version === 61);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_061_NAME);
    expect(migration!.id).toBe('061_drop_builtin_memory_pipelines');
    expect(migration!.sql).toBe(MIGRATION_061_DROP_BUILTIN_MEMORY_PIPELINES);
  });

  it('удаляет pipeline_specs builtin:memory-* и их версии', () => {
    const sql = MIGRATION_061_DROP_BUILTIN_MEMORY_PIPELINES;
    expect(sql).toContain('DELETE FROM pipeline_versions');
    expect(sql).toContain('DELETE FROM pipeline_specs');
    expect(sql).toContain("LIKE 'builtin:memory-%'");
    // Прогоны — история, не удаляются.
    expect(sql).not.toMatch(/DELETE\s+FROM\s+pipeline_runs/i);
    expect(sql).not.toMatch(/DELETE\s+FROM\s+pipeline_instances/i);
  });

  it('идемпотентна (повторный DELETE по отсутствующим строкам — no-op)', () => {
    const sql = MIGRATION_061_DROP_BUILTIN_MEMORY_PIPELINES;
    expect(sql).not.toMatch(/DROP\s+TABLE/i);
    expect(sql).not.toMatch(/ALTER\s+TABLE/i);
  });
});

describe('миграция 062_memory_scopes (ADR-160, Ф6/Ф11)', () => {
  it('зарегистрирована в реестре под версией 62', () => {
    const migration = MIGRATIONS.find((m) => m.version === 62);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_062_NAME);
    expect(migration!.id).toBe('062_memory_scopes');
    expect(migration!.sql).toBe(MIGRATION_062_MEMORY_SCOPES);
  });

  it('добавляет колонки audience/scope/project_ids/agent_role/tags идемпотентно', () => {
    const sql = MIGRATION_062_MEMORY_SCOPES;
    expect(sql).toContain('ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS audience text;');
    expect(sql).toContain('ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS scope text;');
    expect(sql).toContain('ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS project_ids jsonb;');
    expect(sql).toContain('ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS agent_role text;');
    expect(sql).toContain('ALTER TABLE memory_facts ADD COLUMN IF NOT EXISTS tags jsonb;');
  });

  it('заводит btree-индексы и GIN по project_ids/tags', () => {
    const sql = MIGRATION_062_MEMORY_SCOPES;
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS memory_facts_audience_idx\s+ON memory_facts \(audience\);/);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS memory_facts_scope_idx\s+ON memory_facts \(scope\);/);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS memory_facts_agent_role_idx\s+ON memory_facts \(agent_role\);/);
    expect(sql).toContain('USING gin (project_ids)');
    expect(sql).toContain('USING gin (tags)');
  });

  it('бэкфиллит audience=shared и scope по project_id только где NULL', () => {
    const sql = MIGRATION_062_MEMORY_SCOPES;
    expect(sql).toContain("SET audience = 'shared'");
    expect(sql).toContain('WHERE audience IS NULL');
    expect(sql).toContain("WHEN project_id IS NOT NULL THEN 'project'");
    expect(sql).toContain("ELSE 'instance'");
    expect(sql).toContain('WHERE scope IS NULL');
  });

  it('идемпотентна (IF NOT EXISTS / WHERE IS NULL)', () => {
    const sql = MIGRATION_062_MEMORY_SCOPES;
    expect(sql).not.toMatch(/ADD COLUMN(?! IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CREATE INDEX(?! IF NOT EXISTS)/);
    expect(sql).not.toMatch(/DROP\s+(COLUMN|TABLE|INDEX)/i);
  });
});

describe('миграция 063_memory_secret_scan (ADR-160, S13 п.5)', () => {
  it('зарегистрирована в реестре под версией 63', () => {
    const migration = MIGRATIONS.find((m) => m.version === 63);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_063_NAME);
    expect(migration!.id).toBe('063_memory_secret_scan');
    expect(migration!.sql).toBe(MIGRATION_063_MEMORY_SECRET_SCAN);
  });

  it('только отчёт (DO + RAISE NOTICE) по явным паттернам sk-/Bearer/DSN', () => {
    const sql = MIGRATION_063_MEMORY_SECRET_SCAN;
    expect(sql).toContain('DO $memory_secret_scan$');
    expect(sql).toContain('RAISE NOTICE');
    expect(sql).toContain('sk-');
    expect(sql).toContain('Bearer');
    expect(sql).toContain('://');
    expect(sql).toContain('count(*)');
  });

  it('ничего не изменяет (нет UPDATE/DELETE/INSERT/ALTER/DROP)', () => {
    expect(MIGRATION_063_MEMORY_SECRET_SCAN).not.toMatch(
      /\b(UPDATE|DELETE|INSERT|ALTER|DROP)\s/i,
    );
  });
});

describe('миграция 064_plugin_lock_registry (ADR-090)', () => {
  it('зарегистрирована в реестре под версией 64 и последняя', () => {
    const migration = MIGRATIONS.find((m) => m.version === 64);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_064_NAME);
    expect(migration!.id).toBe('064_plugin_lock_registry');
    expect(migration!.sql).toBe(MIGRATION_064_PLUGIN_LOCK_REGISTRY);
    expect(latestSchemaVersion(MIGRATIONS)).toBe(64);
    expect(latestSchemaVersion(MIGRATIONS)).toBe(migration!.version);
  });

  it('добавляет колонку registry идемпотентно', () => {
    expect(MIGRATION_064_PLUGIN_LOCK_REGISTRY).toContain(
      'ALTER TABLE plugin_lock ADD COLUMN IF NOT EXISTS registry text;',
    );
  });
});
