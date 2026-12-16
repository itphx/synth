import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, Session } from '@itphx/synth-shared';
import { ContextConfig } from './config.js';
import { ContextBuilder } from './builder.js';
import { SystemPromptComposer, type ComposerContext } from './composer.js';
import { stubContextFiles } from '../../test-helpers/storage-stubs.js';

function makeSession(projectId: string): Session {
  return {
    id: 's1',
    projectId,
    messages: [],
    settings: { language: 'ru', agentRole: 'assistant' },
  } as unknown as Session;
}

function makeProject(over: Partial<Project>): Project {
  return {
    id: 'p1',
    name: 'Proj',
    workspace: '/ws',
    invariants: '',
    statusMessages: [],
    plan: { version: 1, updatedAt: '2026-01-01T00:00:00.000Z', columns: [], items: [] },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  } as Project;
}

describe('SystemPromptComposer — инъекция инвариантов проекта', () => {
  let userDataDir: string;
  let builder: ContextBuilder;

  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), 'synth-composer-inv-'));
    await mkdir(join(userDataDir, 'user'), { recursive: true });
    await mkdir(join(userDataDir, 'roles'), { recursive: true });
    await writeFile(join(userDataDir, 'roles', 'ASSISTANT.md'), 'ROLE-MARKER', 'utf-8');
    builder = new ContextBuilder(new ContextConfig({ userDataDir }));
  });

  afterEach(async () => {
    await rm(userDataDir, { recursive: true, force: true });
  });

  function makeComposer(project: Project): SystemPromptComposer {
    return new SystemPromptComposer({
      contextBuilder: builder,
      contextConfig: stubContextFiles({
        getGatewayInstructions: () => '[GATEWAY]',
        getPlanGuide: () => '[PLAN GUIDE]',
        getModePolicy: () => '[MODE POLICY]',
        getClassificationInstructions: () => '[CLASSIFICATION]',
        getSchedulerNotice: () => '',
        getSchedulerTurnNotice: () => '',
      }),
      projectStore: { load: async () => project },
    });
  }

  function ctx(): ComposerContext {
    return {
      session: makeSession('p1'),
      workingDir: '/ws',
      language: 'ru',
      routingEnabled: false,
      gatewayEnabled: true,
    };
  }

  it('список — источник истины: промпт собирается из render, а не из устаревшей строки', async () => {
    const composer = makeComposer(makeProject({
      invariants: 'устаревший текст',
      invariantsList: [
        { id: 'i1', text: 'Правило A' },
        { id: 'i2', text: 'Правило B' },
      ],
    }));
    const { system } = await composer.compose(ctx());
    expect(system).toContain('[ИНВАРИАНТЫ ПРОЕКТА]');
    expect(system).toContain('Правило A\n\nПравило B');
    expect(system).not.toContain('устаревший текст');
  });

  it('legacy-проект (только строка) — блок инвариантов сохраняется', async () => {
    const composer = makeComposer(makeProject({ invariants: 'Старое правило' }));
    const { system } = await composer.compose(ctx());
    expect(system).toContain('[ИНВАРИАНТЫ ПРОЕКТА]');
    expect(system).toContain('Старое правило');
  });

  it('пустой список — блока инвариантов нет', async () => {
    const composer = makeComposer(makeProject({ invariants: '', invariantsList: [] }));
    const { system } = await composer.compose(ctx());
    expect(system).not.toContain('[ИНВАРИАНТЫ ПРОЕКТА]');
  });
});
