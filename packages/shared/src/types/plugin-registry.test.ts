import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLUGIN_REGISTRY,
  isValidPluginRegistryUrl,
  normalizePluginRegistry,
} from './plugin-registry.js';

describe('plugin-registry (ADR-090)', () => {
  it('дефолтный реестр — registry.npmjs.org', () => {
    expect(DEFAULT_PLUGIN_REGISTRY).toBe('https://registry.npmjs.org');
  });

  it('normalizePluginRegistry: trim, без завершающего слэша, хост в нижнем регистре', () => {
    expect(normalizePluginRegistry('  HTTPS://Registry.NpmJS.org/  ')).toBe(
      'https://registry.npmjs.org',
    );
    expect(
      normalizePluginRegistry('https://Git.ItPhx.Ru/api/packages/itphx/npm/'),
    ).toBe('https://git.itphx.ru/api/packages/itphx/npm');
    expect(normalizePluginRegistry('https://example.com/npm///')).toBe(
      'https://example.com/npm',
    );
  });

  it('normalizePluginRegistry: пустое/undefined → пустая строка', () => {
    expect(normalizePluginRegistry('')).toBe('');
    expect(normalizePluginRegistry('   ')).toBe('');
    expect(normalizePluginRegistry(undefined)).toBe('');
  });

  it('isValidPluginRegistryUrl: только абсолютный http(s) URL', () => {
    expect(isValidPluginRegistryUrl('https://git.itphx.ru/api/packages/itphx/npm/')).toBe(true);
    expect(isValidPluginRegistryUrl('http://localhost:4873')).toBe(true);
    expect(isValidPluginRegistryUrl('not a url')).toBe(false);
    expect(isValidPluginRegistryUrl('ftp://example.com/npm')).toBe(false);
    expect(isValidPluginRegistryUrl('')).toBe(false);
    expect(isValidPluginRegistryUrl('/relative/path')).toBe(false);
  });
});
