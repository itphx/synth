import { describe, it, expect } from 'vitest';
import { findPermissionRuleMeta, type PermissionRuleMeta } from './permission.js';

describe('findPermissionRuleMeta (ADR-029)', () => {
  const meta: PermissionRuleMeta[] = [
    { tool: 'read_file', pattern: '/a', by: 'u1', at: '2026-01-01T00:00:00.000Z' },
    { tool: 'read_file', pattern: '/b', by: 'u2', at: '2026-01-02T00:00:00.000Z' },
    { tool: 'execute_shell', by: 'u1', at: '2026-01-03T00:00:00.000Z' },
  ];

  it('точное совпадение pattern', () => {
    expect(findPermissionRuleMeta(meta, 'read_file', '/a')).toEqual(meta[0]);
    expect(findPermissionRuleMeta(meta, 'read_file', '/b')).toEqual(meta[1]);
  });

  it('нет точного совпадения — fallback на tool-wide', () => {
    expect(findPermissionRuleMeta(meta, 'execute_shell', 'ls *')).toEqual(meta[2]);
  });

  it('pattern не задан — только tool-wide', () => {
    expect(findPermissionRuleMeta(meta, 'read_file')).toBeUndefined();
    expect(findPermissionRuleMeta(meta, 'execute_shell')).toEqual(meta[2]);
  });

  it('нет записей/пустой список/чужой tool — undefined', () => {
    expect(findPermissionRuleMeta(undefined, 'read_file', '/a')).toBeUndefined();
    expect(findPermissionRuleMeta([], 'read_file', '/a')).toBeUndefined();
    expect(findPermissionRuleMeta(meta, 'write_file', '/a')).toBeUndefined();
  });

  it('из нескольких подходящих записей выбирается самая свежая (максимальный at)', () => {
    const dup: PermissionRuleMeta[] = [
      { tool: 'read_file', pattern: '/a', by: 'old', at: '2026-01-01T00:00:00.000Z' },
      { tool: 'read_file', pattern: '/a', by: 'new', at: '2026-03-01T00:00:00.000Z' },
    ];
    expect(findPermissionRuleMeta(dup, 'read_file', '/a')).toEqual(dup[1]);

    const wide: PermissionRuleMeta[] = [
      { tool: 'execute_shell', by: 'old', at: '2026-01-01T00:00:00.000Z' },
      { tool: 'execute_shell', by: 'new', at: '2026-02-01T00:00:00.000Z' },
    ];
    expect(findPermissionRuleMeta(wide, 'execute_shell', 'ls *')).toEqual(wide[1]);
    expect(findPermissionRuleMeta(wide, 'execute_shell')).toEqual(wide[1]);
  });
});
