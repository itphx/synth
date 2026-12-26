import { describe, it, expect } from 'vitest';
import { packManifestSchema, validatePackManifest } from './pack.js';
import {
  packSecretVaultName,
  isPackSecretVaultName,
  packMcpSecretAuthSchema,
} from './pack-mcp.js';

describe('ADR-163: секретный доступ MCP-пакета (auth ссылкой на секрет vault)', () => {
  const manifestWithAuth = (auth: unknown, extra: Record<string, unknown> = {}) => ({
    name: 'synth-pres',
    version: '1.0.0',
    kind: 'addon',
    description: 'Презентации',
    provides: {
      mcp: [
        {
          name: 'synth-pres',
          transport: 'http',
          port: 8080,
          path: '/mcp',
          auth,
          ...extra,
        },
      ],
    },
  });

  it('манифест с auth (ссылка по имени) проходит схему и валидацию', () => {
    const manifest = manifestWithAuth({ kind: 'secret', secretName: 'mcp-token' });
    const parsed = packManifestSchema.safeParse(manifest);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.provides.mcp[0]?.auth).toMatchObject({
        kind: 'secret',
        secretName: 'mcp-token',
        secretKind: 'token',
      });
    }
    expect(validatePackManifest(manifest)).toEqual([]);
  });

  it('значение в манифесте (лишнее поле auth) — ошибка схемы, а не молчаливый проход', () => {
    const manifest = manifestWithAuth({
      kind: 'secret',
      secretName: 'mcp-token',
      value: 'Bearer super-secret',
    });
    expect(packManifestSchema.safeParse(manifest).success).toBe(false);
  });

  it('заголовок Authorization в headers — проблема валидации (без значения)', () => {
    const manifest = manifestWithAuth(undefined, { headers: { Authorization: 'Bearer super-secret' } });
    const problems = validatePackManifest(manifest);
    expect(problems.some((p) => p.includes('заголовки с секретами (Authorization)'))).toBe(true);
    expect(problems.join('\n')).not.toContain('super-secret');
  });

  it('auth для stdio и header у basic — проблемы валидации', () => {
    const stdio = {
      name: 'stdio-pack',
      version: '1.0.0',
      kind: 'addon',
      provides: {
        mcp: {
          name: 'local-mcp',
          transport: 'stdio',
          auth: { kind: 'secret', secretName: 'mcp-token' },
        },
      },
    };
    expect(validatePackManifest(stdio).some((p) => p.includes('только для transport «http»'))).toBe(true);

    const basic = manifestWithAuth({ kind: 'secret', secretName: 'mcp-basic', secretKind: 'basic', header: 'X-Key' });
    expect(validatePackManifest(basic).some((p) => p.includes('только для secretKind «token»'))).toBe(true);
  });

  it('каноническое имя vault-записи: валидно, принадлежит пакету, коллизии слагов разведены', () => {
    const name = packSecretVaultName('synth-pres', 'mcp-token');
    expect(name).toBe('pack-synth-pres-e260d8a2-mcp-token');
    expect(isPackSecretVaultName('synth-pres', name)).toBe(true);
    expect(isPackSecretVaultName('synth-media', name)).toBe(false);

    // Соседние имена пакетов/секретов не дают одинаковую запись.
    expect(packSecretVaultName('a-b', 'c')).not.toBe(packSecretVaultName('a', 'b-c'));
    expect(packSecretVaultName('@itphx/synth-pres', 'mcp-token')).toMatch(/^pack-itphx-synth-pres-[0-9a-f]{8}-mcp-token$/);
  });

  it('схема auth отклоняет пустое имя и лишние поля', () => {
    expect(packMcpSecretAuthSchema.safeParse({ kind: 'secret', secretName: '' }).success).toBe(false);
    expect(
      packMcpSecretAuthSchema.safeParse({ kind: 'secret', secretName: 'ok', secretId: 'sec_1' }).success,
    ).toBe(false);
  });
});
