import { describe, expect, it } from 'vitest';
import { MIGRATIONS, latestSchemaVersion } from './index.js';
import {
  MIGRATION_065_PROJECT_INVARIANTS_LIST,
  MIGRATION_065_NAME,
  MIGRATION_065_DOWN,
} from './065-project-invariants-list.js';

describe('миграция 065_project_invariants_list', () => {
  it('зарегистрирована в реестре под версией 65 (последняя)', () => {
    const migration = MIGRATIONS.find((m) => m.version === 65);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_065_NAME);
    expect(migration!.sql).toBe(MIGRATION_065_PROJECT_INVARIANTS_LIST);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(65);
  });

  it('добавляет колонку invariants_list jsonb идемпотентно', () => {
    expect(MIGRATION_065_PROJECT_INVARIANTS_LIST).toContain(
      'ALTER TABLE projects ADD COLUMN IF NOT EXISTS invariants_list jsonb;',
    );
    expect(MIGRATION_065_PROJECT_INVARIANTS_LIST).toContain('COMMENT ON COLUMN projects.invariants_list');
  });

  it('откат — drop column', () => {
    expect(MIGRATION_065_DOWN).toContain('DROP COLUMN IF EXISTS invariants_list');
  });
});
