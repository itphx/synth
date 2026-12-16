import { describe, it, expect } from 'vitest';
import {
  diffAllowRules,
  reconcilePermissionRuleMeta,
  reconcileGrantRuleMeta,
} from './rule-meta.js';
import type { PermissionConfig, PermissionRuleMeta } from '@itphx/synth-shared';

describe('diffAllowRules (ADR-029)', () => {
  it('выдача паттерна и tool-wide', () => {
    expect(diffAllowRules({ rules: {} }, { rules: { read_file: { '/a': 'allow' } } }))
      .toEqual({ added: [{ tool: 'read_file', pattern: '/a' }], revoked: [] });
    expect(diffAllowRules({ rules: {} }, { rules: { execute_shell: 'allow' } }))
      .toEqual({ added: [{ tool: 'execute_shell' }], revoked: [] });
  });

  it('снятие паттерна и tool-wide', () => {
    expect(diffAllowRules(
      { rules: { execute_shell: { 'echo *': 'allow' } } },
      { rules: { execute_shell: { 'echo *': 'deny' } } },
    )).toEqual({ added: [], revoked: [{ tool: 'execute_shell', pattern: 'echo *' }] });
    expect(diffAllowRules({ rules: { execute_shell: 'allow' } }, { rules: {} }))
      .toEqual({ added: [], revoked: [{ tool: 'execute_shell' }] });
  });

  it('уже разрешённое не считается выдачей/снятием; расширение до tool-wide — выдача', () => {
    expect(diffAllowRules(
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: { '/a': 'allow' } } },
    )).toEqual({ added: [], revoked: [] });
    expect(diffAllowRules(
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: 'allow' } },
    )).toEqual({ added: [{ tool: 'read_file' }], revoked: [] });
    expect(diffAllowRules(
      { rules: { read_file: 'allow' } },
      { rules: { read_file: { '/a': 'allow' } } },
    )).toEqual({ added: [], revoked: [{ tool: 'read_file' }] });
  });
});

describe('reconcilePermissionRuleMeta (ADR-029)', () => {
  const at = '2026-05-01T00:00:00.000Z';

  it('новая выдача получает by/at; выжившие записи сохраняются', () => {
    const meta: PermissionRuleMeta[] = [
      { tool: 'read_file', pattern: '/a', by: 'old', at: '2026-01-01T00:00:00.000Z' },
    ];
    const next = reconcilePermissionRuleMeta(
      meta,
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: { '/a': 'allow', '/b': 'allow' } } },
      'admin',
      at,
    );
    expect(next).toEqual([
      { tool: 'read_file', pattern: '/a', by: 'old', at: '2026-01-01T00:00:00.000Z' },
      { tool: 'read_file', pattern: '/b', by: 'admin', at },
    ]);
  });

  it('снятие tool-wide удаляет и записи покрытых паттернов', () => {
    const meta: PermissionRuleMeta[] = [
      { tool: 'read_file', pattern: '/a', by: 'u', at },
      { tool: 'read_file', pattern: '/b', by: 'u', at },
      { tool: 'write_file', by: 'u', at },
    ];
    const next = reconcilePermissionRuleMeta(
      meta,
      { rules: { read_file: { '/a': 'allow', '/b': 'allow' }, write_file: 'allow' } },
      { rules: { write_file: 'allow' } },
      'u',
      at,
    );
    expect(next).toEqual([{ tool: 'write_file', by: 'u', at }]);
  });

  it('tool-wide покрывает паттерны: записи паттернов заменяются одной tool-wide', () => {
    const meta: PermissionRuleMeta[] = [
      { tool: 'execute_shell', pattern: 'git *', by: 'u1', at: '2026-01-01T00:00:00.000Z' },
    ];
    const next = reconcilePermissionRuleMeta(
      meta,
      { rules: { execute_shell: { 'git *': 'allow' } } },
      { rules: { execute_shell: 'allow' } },
      'u2',
      at,
    );
    expect(next).toEqual([{ tool: 'execute_shell', by: 'u2', at }]);
  });

  it('без allow-правил возвращает пустой массив (мету очистить)', () => {
    const meta: PermissionRuleMeta[] = [{ tool: 'read_file', pattern: '/a', by: 'u', at }];
    expect(reconcilePermissionRuleMeta(
      meta,
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: {} },
      'u',
      at,
    )).toEqual([]);
  });

  it('у legacy правила без записи мета не появляется при неизменной правке', () => {
    expect(reconcilePermissionRuleMeta(
      undefined,
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: { '/a': 'allow', '/b': 'deny' } } },
      'u',
      at,
    )).toEqual([]);
  });

  it('дубли в мете схлопываются в свежую запись по tool+pattern', () => {
    const meta: PermissionRuleMeta[] = [
      { tool: 'read_file', pattern: '/a', by: 'old', at: '2026-01-01T00:00:00.000Z' },
      { tool: 'read_file', pattern: '/a', by: 'new', at: '2026-02-01T00:00:00.000Z' },
    ];
    expect(reconcilePermissionRuleMeta(
      meta,
      { rules: { read_file: { '/a': 'allow' } } },
      { rules: { read_file: { '/a': 'allow' } } },
      'u',
      at,
    )).toEqual([{ tool: 'read_file', pattern: '/a', by: 'new', at: '2026-02-01T00:00:00.000Z' }]);
  });
});

describe('reconcileGrantRuleMeta (ADR-029)', () => {
  const at = '2026-05-01T00:00:00.000Z';
  const empty: PermissionConfig = { rules: {}, askTimeoutMs: 30_000 };

  it('shell-паттерны: запись execute_shell с pattern', () => {
    const after: PermissionConfig = {
      ...empty,
      rules: { execute_shell: { 'git status *': 'allow' } },
    };
    expect(reconcileGrantRuleMeta(undefined, empty, after, 'user1', at))
      .toEqual([{ tool: 'execute_shell', pattern: 'git status *', by: 'user1', at }]);
  });

  it('каталоги: обе записи external_directory (каталог и <dir>/*)', () => {
    const after: PermissionConfig = {
      ...empty,
      rules: { external_directory: { '/x': 'allow', '/x/*': 'allow' } },
    };
    expect(reconcileGrantRuleMeta(undefined, empty, after, 'user1', at)).toEqual([
      { tool: 'external_directory', pattern: '/x', by: 'user1', at },
      { tool: 'external_directory', pattern: '/x/*', by: 'user1', at },
    ]);
  });

  it('повторный грант того же правила не дублирует запись (обновляет by/at)', () => {
    const after: PermissionConfig = {
      ...empty,
      rules: { read_file: { '/a': 'allow' } },
    };
    const meta: PermissionRuleMeta[] = [
      { tool: 'read_file', pattern: '/a', by: 'old', at: '2026-01-01T00:00:00.000Z' },
    ];
    expect(reconcileGrantRuleMeta(meta, empty, after, 'new', at))
      .toEqual([{ tool: 'read_file', pattern: '/a', by: 'new', at }]);
  });

  it('грант tool-wide убирает записи паттернов того же тула', () => {
    const after: PermissionConfig = { ...empty, rules: { write_file: 'allow' } };
    const meta: PermissionRuleMeta[] = [
      { tool: 'write_file', pattern: '/a', by: 'old', at: '2026-01-01T00:00:00.000Z' },
    ];
    expect(reconcileGrantRuleMeta(meta, empty, after, 'u', at))
      .toEqual([{ tool: 'write_file', by: 'u', at }]);
  });
});
