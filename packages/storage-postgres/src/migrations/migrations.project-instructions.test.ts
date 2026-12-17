import { describe, expect, it } from 'vitest';
import { MIGRATIONS, latestSchemaVersion } from './index.js';
import {
  MIGRATION_066_PROJECT_INSTRUCTIONS,
  MIGRATION_066_NAME,
  MIGRATION_066_DOWN,
} from './066-project-instructions.js';

describe('миграция 066_project_instructions', () => {
  it('зарегистрирована в реестре под версией 66 (последняя)', () => {
    const migration = MIGRATIONS.find((m) => m.version === 66);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_066_NAME);
    expect(migration!.sql).toBe(MIGRATION_066_PROJECT_INSTRUCTIONS);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(66);
  });

  it('добавляет колонку instructions jsonb идемпотентно', () => {
    expect(MIGRATION_066_PROJECT_INSTRUCTIONS).toContain(
      'ALTER TABLE projects ADD COLUMN IF NOT EXISTS instructions jsonb;',
    );
    expect(MIGRATION_066_PROJECT_INSTRUCTIONS).toContain('COMMENT ON COLUMN projects.instructions');
  });

  it('откат — drop column', () => {
    expect(MIGRATION_066_DOWN).toContain('DROP COLUMN IF EXISTS instructions');
  });
});
