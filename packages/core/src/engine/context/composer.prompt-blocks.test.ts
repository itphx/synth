/**
 * ADR-090: реестр провайдеров блоков системного
 * промпта и правила точки расширения.
 *
 * Проверяются правила из спецификации точки:
 * 1. блок провайдера попадает в `compose().blocks` и в `manifest()`
 *    (с `provenance`);
 * 2. тир `stable` отклоняется на регистрации (понятная причина, не тихое
 *    понижение до `context`);
 * 3. ошибка провайдера → warning в лог, блок пустой, **ход не падает**;
 * 4. пустой результат → `status: 'empty'`, в промпт не попадает;
 * 5. содержимое длиннее бюджета → обрезка + `status: 'truncated'`;
 * 6. override `session.settings.systemPrompt` → блок провайдера не добавляется;
 * 7. порядок блоков — по (тир, order), tie-break — порядок регистрации;
 * 8. контекст провайдера: sessionId/agentRole/language/mode/projectId и
 *    «вопрос хода» (`query`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PromptBlockContext, PromptBlockProvider, Session } from '@itphx/synth-shared';

import { ContextConfig } from './config.js';
import { ContextBuilder } from './builder.js';
import { SystemPromptComposer, type ComposerContext, type ComposerSessionLike } from './composer.js';
import { PromptBlockRegistrationError, PromptBlockRegistry } from './prompt-block-registry.js';
import { stubContextFiles } from '../../test-helpers/storage-stubs.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';

function makeSession(over: { systemPrompt?: string; projectId?: string } = {}): Session {
  return {
    id: 's1',
    projectId: over.projectId,
    mode: 'act',
    messages: [],
    settings: {
      language: 'ru',
      agentRole: 'assistant',
      showInterview: false,
      routingEnabled: false,
      ...(over.systemPrompt ? { systemPrompt: over.systemPrompt } : {}),
    },
  } as unknown as Session;
}

function makeContextConfig(): ContextFileRepository {
  return stubContextFiles({
    getGatewayInstructions: () => '[GATEWAY]',
    getPlanGuide: () => '[PLAN GUIDE]',
    getModePolicy: () => '[MODE POLICY]',
    getClassificationInstructions: () => '[CLASSIFICATION]',
    getSchedulerNotice: () => '[SCHEDULER]',
    getSchedulerTurnNotice: () => '[SCHEDULER TURN]',
  });
}

describe('SystemPromptComposer: точка promptBlocks', () => {
  let userDataDir: string;
  let builder: ContextBuilder;
  let registry: PromptBlockRegistry;

  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), 'synth-composer-blocks-'));
    await mkdir(join(userDataDir, 'user'), { recursive: true });
    await mkdir(join(userDataDir, 'roles'), { recursive: true });
    await writeFile(join(userDataDir, 'roles', 'ASSISTANT.md'), 'ROLE-MARKER', 'utf-8');
    builder = new ContextBuilder(new ContextConfig({ userDataDir }));
    registry = new PromptBlockRegistry();
  });

  afterEach(async () => {
    await rm(userDataDir, { recursive: true, force: true });
  });

  function makeComposer(): SystemPromptComposer {
    return new SystemPromptComposer({
      contextBuilder: builder,
      contextConfig: makeContextConfig(),
      projectStore: null,
      promptBlocks: registry,
    });
  }

  function makeCtx(
    session: ComposerSessionLike,
    extra: Partial<ComposerContext> = {},
  ): ComposerContext {
    return {
      session,
      workingDir: '/ws',
      language: 'ru',
      routingEnabled: false,
      gatewayEnabled: true,
      ...extra,
    };
  }

  it('блок провайдера попадает в compose().blocks и в manifest() с provenance', async () => {
    registry.register(
      {
        key: 'plugin.demo.memory',
        tier: 'context',
        order: 100,
        load: () => 'ПАМЯТЬ',
      },
      { provenance: 'plugin:demo' },
    );
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));
    const block = composed.blocks.find((b) => b.key === 'plugin.demo.memory');
    expect(block).toBeDefined();
    expect(block!.content).toBe('ПАМЯТЬ');
    expect(block!.tier).toBe('context');
    expect(block!.order).toBe(100);
    expect(block!.provenance).toBe('plugin:demo');
    expect(composed.system).toContain('ПАМЯТЬ');

    const manifest = await composer.manifest(makeCtx(makeSession()));
    const entry = manifest.entries.find((e) => e.key === 'plugin.demo.memory');
    expect(entry).toBeDefined();
    expect(entry!.provenance).toBe('plugin:demo');
    expect(entry!.source).toBe('system');
    expect(entry!.tier).toBe('context');
    // В манифесте не торчит сырой ключ.
    expect(entry!.label).not.toBe('plugin.demo.memory');
  });

  it('ADR-160: блоки выбранного провайдера видны, чужие скрыты, без выбора скрыты все, обычный плагин не тронут', async () => {
    const loadFacts = vi.fn(() => 'ФАКТЫ ПАМЯТИ');
    const loadRecall = vi.fn(() => 'RECALL ПАМЯТИ');
    registry.register(
      {
        key: 'plugin.synth-memory.facts',
        tier: 'context',
        order: 100,
        load: loadFacts,
      },
      { provenance: 'plugin:synth-memory' },
    );
    registry.register({
      key: 'plugin.synth-memory.recall',
      tier: 'volatile',
      order: 101,
      load: loadRecall,
    });
    // Второй активный провайдер памяти — тоже блок промпта.
    registry.register(
      { key: 'plugin.other-memory.facts', tier: 'context', order: 102, load: () => 'ЧУЖАЯ ПАМЯТЬ' },
      { provenance: 'plugin:other-memory' },
    );
    // Чужой плагин (не провайдер памяти) политикой не затрагивается.
    registry.register({ key: 'plugin.demo.other', tier: 'context', order: 103, load: () => 'ДРУГОЙ' });
    const composer = makeComposer();
    const memoryProviders = ['synth-memory', 'other-memory'];

    // Выбран synth-memory: его блоки видны, чужие провайдеры и плагин demo — нет?
    // demo — обычный плагин, остаётся.
    const selected = await composer.compose(
      makeCtx(makeSession({ projectId: 'p1' }), {
        memoryProvider: 'synth-memory',
        memoryProviders,
      }),
    );
    expect(loadFacts).toHaveBeenCalled();
    expect(selected.system).toContain('ФАКТЫ ПАМЯТИ');
    expect(selected.system).toContain('RECALL ПАМЯТИ');
    expect(selected.system).not.toContain('ЧУЖАЯ ПАМЯТЬ');
    expect(selected.system).toContain('ДРУГОЙ');

    // Провайдер не выбран → блоки ВСЕХ провайдеров памяти исключены.
    loadFacts.mockClear();
    loadRecall.mockClear();
    const none = await composer.compose(
      makeCtx(makeSession({ projectId: 'p1' }), { memoryProvider: null, memoryProviders }),
    );
    expect(loadFacts).not.toHaveBeenCalled();
    expect(loadRecall).not.toHaveBeenCalled();
    expect(none.blocks.find((b) => b.key === 'plugin.synth-memory.facts')).toBeUndefined();
    expect(none.blocks.find((b) => b.key === 'plugin.synth-memory.recall')).toBeUndefined();
    expect(none.blocks.find((b) => b.key === 'plugin.other-memory.facts')).toBeUndefined();
    expect(none.system).not.toContain('ФАКТЫ ПАМЯТИ');
    expect(none.system).not.toContain('ЧУЖАЯ ПАМЯТЬ');
    expect(none.system).toContain('ДРУГОЙ');
  });

  it('ADR-160: подстановка {{tool:<local>}} в блоке plugin:synth-memory → полное имя тула', async () => {
    registry.register(
      {
        key: 'plugin.synth-memory.guide',
        tier: 'context',
        order: 25,
        load: () => 'Используй `{{tool:search}}` и `{{tool:graph}}`.',
      },
      { provenance: 'plugin:synth-memory' },
    );
    const composer = makeComposer();

    const composed = await composer.compose(
      makeCtx(makeSession(), { pluginLocalTools: () => ['search', 'graph'] }),
    );
    const block = composed.blocks.find((b) => b.key === 'plugin.synth-memory.guide');
    expect(block).toBeDefined();
    expect(block!.content).toBe(
      'Используй `plugin_synth_memory_search` и `plugin_synth_memory_graph`.',
    );
    expect(block!.content).not.toContain('{{tool:');
    expect(composed.system).toContain('plugin_synth_memory_search');
  });

  it('ADR-160: неизвестный {{tool:nope}} → блока нет и warning в лог', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      registry.register(
        {
          key: 'plugin.synth-memory.guide',
          tier: 'context',
          order: 25,
          load: () => 'Используй `{{tool:search}}` и `{{tool:nope}}`.',
        },
        { provenance: 'plugin:synth-memory' },
      );
      const composer = makeComposer();

      const composed = await composer.compose(
        makeCtx(makeSession(), { pluginLocalTools: () => ['search'] }),
      );
      expect(composed.blocks.find((b) => b.key === 'plugin.synth-memory.guide')).toBeUndefined();
      expect(composed.system).not.toContain('plugin_synth_memory_search');
      expect(composed.system).not.toContain('{{tool:');

      const manifest = await composer.manifest(
        makeCtx(makeSession(), { pluginLocalTools: () => ['search'] }),
      );
      expect(manifest.entries.find((e) => e.key === 'plugin.synth-memory.guide')).toBeUndefined();

      expect(warn).toHaveBeenCalled();
      const logged = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
      expect(logged).toContain('plugin.synth-memory.guide');
      expect(logged).toContain('nope');
    } finally {
      warn.mockRestore();
    }
  });

  it('ADR-160: блок без provenance plugin: не подставляется и не трогается', async () => {
    registry.register({
      key: 'plugin.demo.plain',
      tier: 'context',
      order: 100,
      load: () => 'Скобки {{tool:search}} остаются как есть.',
    });
    const composer = makeComposer();

    const composed = await composer.compose(
      makeCtx(makeSession(), { pluginLocalTools: () => ['search'] }),
    );
    const block = composed.blocks.find((b) => b.key === 'plugin.demo.plain');
    expect(block).toBeDefined();
    expect(block!.content).toBe('Скобки {{tool:search}} остаются как есть.');
  });

  it('тир stable отклоняется на регистрации (понятная причина)', () => {
    const provider = {
      key: 'plugin.demo.stable',
      tier: 'stable',
      order: 10,
      load: () => 'текст',
    } as unknown as PromptBlockProvider;

    expect(() => registry.register(provider)).toThrow(PromptBlockRegistrationError);
    expect(() => registry.register(provider)).toThrow(/stable/);
    expect(registry.size).toBe(0);
  });

  it('дубликат ключа и пустой ключ отклоняются', () => {
    registry.register({ key: 'plugin.demo.a', tier: 'context', order: 1, load: () => 'x' });
    expect(() =>
      registry.register({ key: 'plugin.demo.a', tier: 'context', order: 1, load: () => 'y' }),
    ).toThrow(PromptBlockRegistrationError);
    expect(() =>
      registry.register({ key: '', tier: 'context', order: 1, load: () => 'y' }),
    ).toThrow(PromptBlockRegistrationError);
  });

  it('ошибка провайдера → warning в лог, блок пустой, ход не падает', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      registry.register({
        key: 'plugin.demo.broken',
        tier: 'context',
        order: 100,
        load: () => {
          throw new Error('сбой retrieval');
        },
      });
      const composer = makeComposer();

      const composed = await composer.compose(makeCtx(makeSession()));

      const block = composed.blocks.find((b) => b.key === 'plugin.demo.broken');
      expect(block).toBeDefined();
      expect(block!.content).toBe('');
      expect(block!.status).toBe('empty');
      expect(composed.system).not.toContain('сбой retrieval');
      // В лог ушло предупреждение, а не ошибка.
      expect(warn).toHaveBeenCalled();
      expect(String(warn.mock.calls[0]![0])).toContain('plugin.demo.broken');
    } finally {
      warn.mockRestore();
    }
  });

  it('пустой результат → status empty, в промпт не попадает', async () => {
    registry.register({ key: 'plugin.demo.empty', tier: 'volatile', order: 100, load: () => null });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));

    const block = composed.blocks.find((b) => b.key === 'plugin.demo.empty');
    expect(block).toBeDefined();
    expect(block!.content).toBe('');
    expect(block!.status).toBe('empty');
    expect(composed.system).not.toContain('plugin.demo.empty');
  });

  it('бюджет символов: длинный блок обрезается, status truncated', async () => {
    const long = 'A'.repeat(500);
    registry.register({ key: 'plugin.demo.long', tier: 'context', order: 100, load: () => long });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession(), { promptBlockMaxChars: 100 }));

    const block = composed.blocks.find((b) => b.key === 'plugin.demo.long');
    expect(block).toBeDefined();
    expect(block!.status).toBe('truncated');
    expect(block!.content.length).toBeLessThanOrEqual(100);
    expect(block!.content).toContain('TRUNCATED');
    // Полное содержимое провайдера в промпт не попало.
    expect(composed.system).not.toContain(long);
  });

  it('бюджет по умолчанию — 4000 символов', async () => {
    registry.register({
      key: 'plugin.demo.default',
      tier: 'context',
      order: 100,
      load: () => 'B'.repeat(5000),
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));

    const block = composed.blocks.find((b) => b.key === 'plugin.demo.default');
    expect(block!.status).toBe('truncated');
    expect(block!.content.length).toBeLessThanOrEqual(4000);
  });

  it('override session.settings.systemPrompt → блок провайдера не добавляется', async () => {
    registry.register({
      key: 'plugin.demo.memory',
      tier: 'context',
      order: 100,
      load: () => 'ПАМЯТЬ',
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession({ systemPrompt: 'OVERRIDE' })));

    expect(composed.system).toContain('OVERRIDE');
    expect(composed.system).not.toContain('ПАМЯТЬ');
    expect(composed.blocks.find((b) => b.key === 'plugin.demo.memory')).toBeUndefined();
  });

  it('порядок: тир → order, tie-break — порядок регистрации', async () => {
    registry.register({ key: 'plugin.demo.v1', tier: 'volatile', order: 100, load: () => 'V1' });
    registry.register({ key: 'plugin.demo.c1', tier: 'context', order: 100, load: () => 'C1' });
    registry.register({ key: 'plugin.demo.v2', tier: 'volatile', order: 100, load: () => 'V2' });
    registry.register({ key: 'plugin.demo.c2', tier: 'context', order: 50, load: () => 'C2' });
    const composer = makeComposer();

    const { system } = await composer.compose(makeCtx(makeSession()));

    const order = ['C2', 'C1', 'V1', 'V2'].map((marker) => system.indexOf(marker));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('контекст провайдера: сессия, роль, язык, режим, проект и вопрос хода', async () => {
    let seen: unknown;
    registry.register({
      key: 'plugin.demo.ctx',
      tier: 'volatile',
      order: 100,
      load: (ctx) => {
        seen = ctx;
        return 'ok';
      },
    });
    const composer = makeComposer();
    const session = { ...makeSession({ projectId: 'p1' }), mode: 'plan' as const };

    await composer.compose(makeCtx(session, { query: 'вопрос хода', turnId: 'stream-1' }));

    expect(seen).toMatchObject({
      sessionId: 's1',
      agentRole: 'assistant',
      language: 'ru',
      projectId: 'p1',
      mode: 'plan',
      query: 'вопрос хода',
      turnId: 'stream-1',
    });
  });

  it('без «вопроса хода» (шаг пайплайна) — query не заполняется, ход не падает', async () => {
    let seen: PromptBlockContext | undefined;
    registry.register({
      key: 'plugin.demo.noquery',
      tier: 'volatile',
      order: 100,
      load: (ctx) => {
        seen = ctx;
        // Провайдер сам решает: без `query` retrieval «по текущему вопросу»
        // невозможен — блок пуст (хост заглушку не подставляет и не требует `query`).
        return ctx.query ? 'ЕСТЬ ЗАПРОС' : null;
      },
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));

    expect(seen).toBeDefined();
    expect(seen!.query).toBeUndefined();
    expect(seen!.turnId).toBeUndefined();
    const block = composed.blocks.find((b) => b.key === 'plugin.demo.noquery');
    expect(block).toBeDefined();
    expect(block!.content).toBe('');
    expect(block!.status).toBe('empty');
  });

  it('ADR-160: meta из PromptBlockContent переносится в PromptBlock (в текст не уходит)', async () => {
    registry.register({
      key: 'plugin.demo.facts',
      tier: 'context',
      order: 100,
      load: () => ({ content: 'ФАКТЫ', meta: { factIds: ['mem_1', 'mem_2'] } }),
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));
    const block = composed.blocks.find((b) => b.key === 'plugin.demo.facts');
    expect(block).toBeDefined();
    expect(block!.content).toBe('ФАКТЫ');
    expect(block!.meta).toEqual({ factIds: ['mem_1', 'mem_2'] });
    expect(composed.system).toContain('ФАКТЫ');
    expect(composed.system).not.toContain('mem_1');
  });

  it('ADR-160: meta сохраняется при обрезке блока по бюджету (status truncated)', async () => {
    registry.register({
      key: 'plugin.demo.longmeta',
      tier: 'context',
      order: 100,
      load: () => ({ content: 'A'.repeat(500), meta: { factIds: ['mem_1'] } }),
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession(), { promptBlockMaxChars: 100 }));
    const block = composed.blocks.find((b) => b.key === 'plugin.demo.longmeta');
    expect(block).toBeDefined();
    expect(block!.status).toBe('truncated');
    expect(block!.meta).toEqual({ factIds: ['mem_1'] });
  });

  it('ADR-160: meta не-plain-object игнорируется — блок не падает', async () => {
    registry.register({
      key: 'plugin.demo.badmeta1',
      tier: 'context',
      order: 100,
      load: () => ({
        content: 'ТЕКСТ1',
        meta: ['not', 'object'] as unknown as Record<string, unknown>,
      }),
    });
    registry.register({
      key: 'plugin.demo.badmeta2',
      tier: 'context',
      order: 101,
      load: () => ({ content: 'ТЕКСТ2', meta: 'строка' as unknown as Record<string, unknown> }),
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));
    const b1 = composed.blocks.find((b) => b.key === 'plugin.demo.badmeta1');
    const b2 = composed.blocks.find((b) => b.key === 'plugin.demo.badmeta2');
    expect(b1!.content).toBe('ТЕКСТ1');
    expect(b1!.meta).toBeUndefined();
    expect(b2!.content).toBe('ТЕКСТ2');
    expect(b2!.meta).toBeUndefined();
  });

  it('ADR-160: пустой блок (content === "") meta не несёт', async () => {
    registry.register({
      key: 'plugin.demo.emptymeta',
      tier: 'context',
      order: 100,
      load: () => ({ content: '', meta: { factIds: ['mem_1'] } }),
    });
    const composer = makeComposer();

    const composed = await composer.compose(makeCtx(makeSession()));
    const block = composed.blocks.find((b) => b.key === 'plugin.demo.emptymeta');
    expect(block).toBeDefined();
    expect(block!.status).toBe('empty');
    expect(block!.meta).toBeUndefined();
  });

  it('disposer снимает провайдера — блок исчезает из следующей сборки', async () => {
    const dispose = registry.register({
      key: 'plugin.demo.temp',
      tier: 'context',
      order: 100,
      load: () => 'ВРЕМЕННО',
    });
    const composer = makeComposer();

    const first = await composer.compose(makeCtx(makeSession()));
    expect(first.system).toContain('ВРЕМЕННО');

    dispose();

    const second = await composer.compose(makeCtx(makeSession()));
    expect(second.system).not.toContain('ВРЕМЕННО');
    expect(second.blocks.find((b) => b.key === 'plugin.demo.temp')).toBeUndefined();
  });
});
