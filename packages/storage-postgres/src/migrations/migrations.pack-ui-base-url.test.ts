import { describe, expect, it } from 'vitest';
import { MIGRATIONS, latestSchemaVersion } from './index.js';
import {
  MIGRATION_067_PACK_UI_BASE_URL,
  MIGRATION_067_DOWN,
  MIGRATION_067_NAME,
} from './067-pack-ui-base-url.js';

describe('миграция 067_pack_ui_base_url', () => {
  it('зарегистрирована в реестре под версией 67 (последняя)', () => {
    const migration = MIGRATIONS.find((m) => m.version === 67);
    expect(migration).toBeDefined();
    expect(migration!.id).toBe(MIGRATION_067_NAME);
    expect(migration!.sql).toBe(MIGRATION_067_PACK_UI_BASE_URL);
    expect(latestSchemaVersion(MIGRATIONS)).toBeGreaterThanOrEqual(67);
  });

  it('добавляет колонку ui_base_url text идемпотентно', () => {
    expect(MIGRATION_067_PACK_UI_BASE_URL).toContain(
      'ALTER TABLE pack_installations ADD COLUMN IF NOT EXISTS ui_base_url text;',
    );
    expect(MIGRATION_067_PACK_UI_BASE_URL).toContain(
      'COMMENT ON COLUMN pack_installations.ui_base_url',
    );
  });

  it('откат — drop column', () => {
    expect(MIGRATION_067_DOWN).toContain('DROP COLUMN IF EXISTS ui_base_url');
  });
});
