/**
 * ADR-071 §2.4 + PROP-146: разрешение эффективного набора MCP-серверов.
 *
 * Модель per-item для instance-записей: системный мастер (`systemEnabled`) →
 * проектный hard-gate (`project.enabled`) → сессионный opt-out → снапшот
 * (`session.defaultOn`) или явное включение (`session.enabled`). Уровень —
 * `system > project`, отключённые не исчезают и получают причину.
 *
 * PROP-146: проектные записи реестра (`origin:'project'`, `scopeId`) видны
 * только сессиям своего проекта и не проходят проектный allow-list.
 */

import { describe, it, expect } from 'vitest';
import {
  resolveMcpProjectScope,
  resolveMcpScope,
  type McpScopeProject,
  type McpScopeServer,
} from './scope.js';

function server(
  name: string,
  opts: Partial<Omit<McpScopeServer, 'name'>> = {},
): McpScopeServer {
  return {
    name,
    origin: opts.origin ?? 'instance',
    systemEnabled: opts.systemEnabled ?? true,
    ...(opts.scopeId !== undefined ? { scopeId: opts.scopeId } : {}),
    ...(opts.executor === true ? { executor: true } : {}),
  };
}

/** Проект с настройками MCP (PROP-146: важен `id` — им отбираются записи). */
function project(
  id: string,
  mcp?: McpScopeProject['mcp'],
): McpScopeProject {
  return { id, ...(mcp ? { mcp } : {}) };
}

function byName(
  decisions: ReturnType<typeof resolveMcpScope>,
  name: string,
) {
  return decisions.find((d) => d.name === name)!;
}

describe('resolveMcpScope (ADR-071 §2.4)', () => {
  it('сид сессии (defaultOn) включает системный сервер', () => {
    const result = resolveMcpScope([server('sys')], null, { defaultOn: ['sys'] });
    expect(byName(result, 'sys')).toMatchObject({ level: 'system', enabled: true, origin: 'instance' });
    expect(byName(result, 'sys').reason).toBeUndefined();
  });

  it('системный сервер без сида/включения → disabled/not_default', () => {
    const result = resolveMcpScope([server('sys')], null, {});
    expect(byName(result, 'sys')).toMatchObject({ level: 'system', enabled: false, reason: 'not_default' });
  });

  it('systemEnabled=false → disabled/system_disabled (жёстко, даже при session.enabled)', () => {
    const result = resolveMcpScope(
      [server('sys', { systemEnabled: false })],
      null,
      { enabled: ['sys'] },
    );
    expect(byName(result, 'sys')).toMatchObject({ enabled: false, reason: 'system_disabled' });
  });

  it('instance-запись: проектный allow-list разрешает + session.defaultOn → enabled', () => {
    const result = resolveMcpScope(
      [server('shared')],
      project('p1', { enabled: ['shared'], defaultOn: [] }),
      { defaultOn: ['shared'] },
    );
    expect(byName(result, 'shared')).toMatchObject({ level: 'system', enabled: true, origin: 'instance' });
  });

  it('project.defaultOn НЕ читается при резолвинге (только snapshot сессии)', () => {
    const result = resolveMcpScope(
      [server('shared')],
      project('p1', { enabled: ['shared'], defaultOn: ['shared'] }),
      {},
    );
    // Проект разрешает сервер, но сессия его не засеяла/не включила → off.
    expect(byName(result, 'shared')).toMatchObject({ level: 'system', enabled: false, reason: 'not_default' });
  });

  it('project.enabled=[] (явный off) блокирует и session.enabled → project_disabled', () => {
    const result = resolveMcpScope(
      [server('shared')],
      project('p1', { enabled: [], defaultOn: [] }),
      { enabled: ['shared'], defaultOn: ['shared'] },
    );
    expect(byName(result, 'shared')).toMatchObject({ enabled: false, reason: 'project_disabled' });
  });

  it('проект без настроек MCP — гейт не задан, session.enabled работает', () => {
    const result = resolveMcpScope(
      [server('shared')],
      project('p1'),
      { enabled: ['shared'] },
    );
    expect(byName(result, 'shared')).toMatchObject({ level: 'system', enabled: true });
  });

  it('origin=instance всегда level=system', () => {
    const result = resolveMcpScope(
      [server('shared', { origin: 'instance' })],
      project('p1', { enabled: ['shared'], defaultOn: [] }),
      { enabled: ['shared'] },
    );
    expect(byName(result, 'shared').level).toBe('system');
  });

  it('opt-out сессии сильнее сида/включения → session_optout', () => {
    const result = resolveMcpScope(
      [server('sys')],
      null,
      { defaultOn: ['sys'], enabled: ['sys'], disabled: ['sys'] },
    );
    expect(byName(result, 'sys')).toMatchObject({ enabled: false, reason: 'session_optout' });
  });

  it('config.enabled=false без мастер-гейта не блокирует (сид, не гейт)', () => {
    // config.enabled — только сид записи реестра; в резолвинге не участвует.
    // Мастер (реестр) включён, проект не ограничивает → решает сессия.
    const off = resolveMcpScope([server('sys')], null, {});
    expect(byName(off, 'sys')).toMatchObject({ enabled: false, reason: 'not_default' });

    const on = resolveMcpScope([server('sys')], null, { enabled: ['sys'] });
    expect(byName(on, 'sys')).toMatchObject({ enabled: true });
    expect(byName(on, 'sys').reason).toBeUndefined();
  });

  it('приоритет причин: system_disabled > project_disabled', () => {
    const result = resolveMcpScope(
      [server('x', { systemEnabled: false })],
      project('p1', { enabled: [], defaultOn: [] }),
      {},
    );
    expect(byName(result, 'x').reason).toBe('system_disabled');
  });

  it('отключённые серверы не исчезают из выдачи', () => {
    const result = resolveMcpScope(
      [server('sys'), server('other')],
      null,
      {},
    );
    expect(result).toHaveLength(2);
    expect(result.map((d) => d.name).sort()).toEqual(['other', 'sys']);
  });
});

/**
 * PROP-146: проектные записи реестра (`origin:'project'`, `scopeId`) — отдельная
 * ветка резолва: видимость по проекту, уровень `project`, allow-list не гейт.
 */
describe('resolveMcpScope: проектные записи реестра (PROP-146)', () => {
  it('запись своего проекта видна, уровень project, включена без сессионного сида', () => {
    const result = resolveMcpScope(
      [server('team-srv', { origin: 'project', scopeId: 'p1' })],
      project('p1'),
      {},
    );
    expect(byName(result, 'team-srv')).toMatchObject({
      level: 'project',
      enabled: true,
      origin: 'project',
    });
    expect(byName(result, 'team-srv').reason).toBeUndefined();
  });

  it('запись чужого проекта в набор не попадает (ни уровня, ни причины)', () => {
    const result = resolveMcpScope(
      [
        server('sys'),
        server('own-srv', { origin: 'project', scopeId: 'p1' }),
        server('foreign-srv', { origin: 'project', scopeId: 'p2' }),
      ],
      project('p1'),
      {},
    );
    expect(result.map((d) => d.name)).toEqual(['sys', 'own-srv']);
    expect(result.find((d) => d.name === 'foreign-srv')).toBeUndefined();
  });

  it('сессия без проекта — только instance-записи', () => {
    const result = resolveMcpScope(
      [
        server('sys'),
        server('team-srv', { origin: 'project', scopeId: 'p1' }),
      ],
      null,
      { enabled: ['sys', 'team-srv'], defaultOn: ['sys', 'team-srv'] },
    );
    expect(result.map((d) => d.name)).toEqual(['sys']);
    expect(byName(result, 'sys')).toMatchObject({ enabled: true });
  });

  it('opt-out сессии действует на проектную запись → session_optout', () => {
    const result = resolveMcpScope(
      [server('team-srv', { origin: 'project', scopeId: 'p1' })],
      project('p1'),
      { disabled: ['team-srv'] },
    );
    expect(byName(result, 'team-srv')).toMatchObject({
      level: 'project',
      enabled: false,
      reason: 'session_optout',
    });
  });

  it('проектный allow-list не отсекает проектную запись своего проекта', () => {
    const result = resolveMcpScope(
      [server('team-srv', { origin: 'project', scopeId: 'p1' })],
      // Allow-list пуст — он гейт для instance-записей, не для проектных.
      project('p1', { enabled: [], defaultOn: [] }),
      {},
    );
    expect(byName(result, 'team-srv')).toMatchObject({ level: 'project', enabled: true });
    expect(byName(result, 'team-srv').reason).toBeUndefined();
  });

  it('системный мастер выключает проектную запись → system_disabled', () => {
    const result = resolveMcpScope(
      [server('team-srv', { origin: 'project', scopeId: 'p1', systemEnabled: false })],
      project('p1'),
      { enabled: ['team-srv'] },
    );
    expect(byName(result, 'team-srv')).toMatchObject({ enabled: false, reason: 'system_disabled' });
  });

  it('проектная запись без scopeId не видна (fail-closed, битые данные)', () => {
    const result = resolveMcpScope(
      [server('broken', { origin: 'project' })],
      project('p1'),
      { enabled: ['broken'], defaultOn: ['broken'] },
    );
    expect(result).toHaveLength(0);
  });

  it('серверы исполнителя не затронуты: system-level, allow-list не гейт', () => {
    const result = resolveMcpScope(
      [server('exec-srv', { origin: 'instance', executor: true })],
      project('p1', { enabled: [], defaultOn: [] }),
      { enabled: ['exec-srv'] },
    );
    expect(byName(result, 'exec-srv')).toMatchObject({ level: 'system', enabled: true });
    expect(byName(result, 'exec-srv').reason).toBeUndefined();
  });
});

/**
 * ADR-101 §10 + PROP-146: проектный скоуп MCP — без сессионного слоя (у шага
 * пайплайна нет сессии): системный мастер + проектный hard-gate + проектные
 * записи самого проекта.
 */
describe('resolveMcpProjectScope (ADR-101 §10)', () => {
  it('проект разрешает instance-сервер, система включена → enabled (без сессионного сида)', () => {
    const result = resolveMcpProjectScope(
      [server('shared')],
      project('p1', { enabled: ['shared'], defaultOn: [] }),
    );
    expect(byName(result, 'shared')).toMatchObject({ level: 'system', enabled: true });
    expect(byName(result, 'shared').reason).toBeUndefined();
  });

  it('сервер вне проекта → project_disabled', () => {
    const result = resolveMcpProjectScope(
      [server('shared')],
      project('p1', { enabled: ['other'], defaultOn: [] }),
    );
    expect(byName(result, 'shared')).toMatchObject({ enabled: false, reason: 'project_disabled' });
  });

  it('системный мастер выключен → system_disabled (приоритет выше проектного)', () => {
    const result = resolveMcpProjectScope(
      [server('shared', { systemEnabled: false })],
      project('p1', { enabled: ['shared'], defaultOn: [] }),
    );
    expect(byName(result, 'shared')).toMatchObject({ enabled: false, reason: 'system_disabled' });
  });

  it('без проектного скоупа (legacy) → системно-включённые серверы доступны', () => {
    const result = resolveMcpProjectScope([server('sys'), server('off', { systemEnabled: false })], null);
    expect(byName(result, 'sys')).toMatchObject({ enabled: true });
    expect(byName(result, 'off')).toMatchObject({ enabled: false, reason: 'system_disabled' });
  });

  it('PROP-146: проектная запись своего проекта доступна без записи в allow-list', () => {
    const result = resolveMcpProjectScope(
      [server('team-srv', { origin: 'project', scopeId: 'p1' })],
      project('p1', { enabled: [], defaultOn: [] }),
    );
    expect(byName(result, 'team-srv')).toMatchObject({ level: 'project', enabled: true });
    expect(byName(result, 'team-srv').reason).toBeUndefined();
  });

  it('PROP-146: проектная запись чужого проекта в набор шага не попадает', () => {
    const result = resolveMcpProjectScope(
      [
        server('sys'),
        server('own-srv', { origin: 'project', scopeId: 'p1' }),
        server('foreign-srv', { origin: 'project', scopeId: 'p2' }),
      ],
      project('p1', { enabled: ['sys'], defaultOn: [] }),
    );
    expect(result.map((d) => d.name)).toEqual(['sys', 'own-srv']);
  });

  it('PROP-146: шаг без проекта — только instance-записи', () => {
    const result = resolveMcpProjectScope(
      [
        server('sys'),
        server('team-srv', { origin: 'project', scopeId: 'p1' }),
      ],
      null,
    );
    expect(result.map((d) => d.name)).toEqual(['sys']);
    expect(byName(result, 'sys')).toMatchObject({ enabled: true });
  });

  it('PROP-146: сервер исполнителя доступен без allow-list и остаётся system', () => {
    const result = resolveMcpProjectScope(
      [server('exec-srv', { origin: 'instance', executor: true })],
      project('p1', { enabled: [], defaultOn: [] }),
    );
    expect(byName(result, 'exec-srv')).toMatchObject({ level: 'system', enabled: true });
  });
});
