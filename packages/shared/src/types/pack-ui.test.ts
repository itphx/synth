import { describe, it, expect } from 'vitest';
import { packManifestSchema, normalizePackProvides, validatePackManifest } from './pack.js';

describe('PROP-165 §3: provides.ui — UI-панели аддона', () => {
  const baseUi = {
    name: 'acme',
    version: '1.0.0',
    kind: 'addon',
    description: 'Тестовый манифест с UI-панелями',
  };
  const withUi = (ui: unknown) => ({
    ...baseUi,
    provides: { ui },
  });

  it('валидный provides.ui — без проблем, панели нормализуются', () => {
    const manifest = withUi({
      basePath: '/ui',
      panels: [
        { id: 'drafts', title: 'Черновики', icon: 'newspaper', path: '/#/drafts', scope: 'project' },
        { id: 'presenter', title: 'Показ', icon: 'presentation', path: '/present', scope: 'global' },
      ],
    });
    expect(validatePackManifest(manifest)).toEqual([]);
    const parsed = packManifestSchema.parse(manifest);
    expect(parsed.provides.ui?.basePath).toBe('/ui');
    expect(parsed.provides.ui?.panels).toHaveLength(2);
    expect(parsed.provides.ui?.panels[0]?.scope).toBe('project');
  });

  it('умолчания: basePath «/», path «/», scope «global»', () => {
    const parsed = packManifestSchema.parse(withUi({ panels: [{ id: 'home', title: 'Дом' }] }));
    expect(parsed.provides.ui?.basePath).toBe('/');
    expect(parsed.provides.ui?.panels[0]?.path).toBe('/');
    expect(parsed.provides.ui?.panels[0]?.scope).toBe('global');
  });

  it('дубликат id панели и невалидный id — проблема манифеста', () => {
    const dup = validatePackManifest(
      withUi({
        panels: [
          { id: 'drafts', title: 'A' },
          { id: 'drafts', title: 'B' },
        ],
      }),
    );
    expect(dup.some((p) => p.includes('дубликат id панели «drafts»'))).toBe(true);

    const badId = validatePackManifest(withUi({ panels: [{ id: 'Drafts!', title: 'A' }] }));
    expect(badId.some((p) => p.includes('provides.ui:'))).toBe(true);
  });

  it('небезопасный путь панели/basePath — проблема', () => {
    for (const path of ['relative', '/../etc', '//evil.example/x', '/a\\b']) {
      const problems = validatePackManifest(withUi({ panels: [{ id: 'p', title: 'P', path }] }));
      expect(problems.some((p) => p.includes('provides.ui:'))).toBe(true);
    }
    const badBase = validatePackManifest(withUi({ basePath: '//evil', panels: [] }));
    expect(badBase.some((p) => p.includes('provides.ui:'))).toBe(true);
  });

  it('неизвестное поле панели (строгая схема) — проблема', () => {
    const problems = validatePackManifest(
      withUi({ panels: [{ id: 'p', title: 'P', unknownField: true }] }),
    );
    expect(problems.some((p) => p.includes('provides.ui:'))).toBe(true);
  });

  it('provides.ui без панелей не считается заявленным вкладом', () => {
    const problems = validatePackManifest(withUi({ panels: [] }));
    expect(problems.some((p) => p.startsWith('provides: не заявлен ни один вклад'))).toBe(true);
  });

  it('normalizePackProvides: отсутствие ui не подставляется, панели — массив', () => {
    expect('ui' in normalizePackProvides({})).toBe(false);
    const normalized = normalizePackProvides({ ui: { panels: [{ id: 'p', title: 'P' }] } });
    expect(normalized.ui?.basePath).toBe('/');
    expect(normalized.ui?.panels).toHaveLength(1);
  });
});
