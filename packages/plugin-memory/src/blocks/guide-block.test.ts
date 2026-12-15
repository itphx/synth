/**
 * Ф1 PROP-148: тесты блока «инструкция по работе с памятью».
 *
 * Проверяются: ключ/тир/порядок совпадают с манифестом, имена тулов — только
 * плейсхолдеры `{{tool:<local>}}` для всех шести тулов, литералов старых имён
 * нет, локализация по `ctx.language` (`ru` → русский, иначе — английский).
 */
import { describe, expect, it } from 'vitest';

import {
  GUIDE_BLOCK_KEY,
  GUIDE_BLOCK_TITLE,
  createGuideBlock,
} from './guide-block.js';
import { blockCtx } from '../test-support.js';

/** Локальные имена тулов плагина (плейсхолдеры в тексте инструкции). */
const TOOL_LOCALS = ['search', 'write', 'forget', 'index', 'consolidate', 'graph'] as const;

describe('блок guide: инструкция по работе с памятью', () => {
  it('ключ, тир, порядок и подпись совпадают с манифестом', () => {
    const block = createGuideBlock();
    expect(block.key).toBe(GUIDE_BLOCK_KEY);
    expect(block.key).toBe('plugin.synth-memory.guide');
    expect(block.tier).toBe('context');
    expect(block.order).toBe(25);
    expect(block.title).toBe(GUIDE_BLOCK_TITLE);
    expect(block.title).toBe('Инструкция по работе с памятью');
  });

  it('имена тулов — плейсхолдеры {{tool:…}} для всех шести тулов', async () => {
    const block = createGuideBlock();
    for (const language of ['ru', 'en']) {
      const text = String(await block.load(blockCtx({ language })));
      for (const local of TOOL_LOCALS) {
        expect(text).toContain(`{{tool:${local}}}`);
      }
    }
  });

  it('нет литералов старых имён тулов и полных имён плагина', async () => {
    const block = createGuideBlock();
    for (const language of ['ru', 'en']) {
      const text = String(await block.load(blockCtx({ language })));
      expect(text).not.toMatch(/memory_(search|write|forget|index|consolidate|graph)/);
      expect(text).not.toContain('plugin_synth_');
      expect(text).not.toContain('synth-plugin-memory');
      expect(text).not.toContain('memory_search');
      expect(text).not.toContain('memory_write');
    }
  });

  it('локализация по ctx.language: ru → русский, иначе — английский', async () => {
    const block = createGuideBlock();
    const ru = String(await block.load(blockCtx({ language: 'ru' })));
    const en = String(await block.load(blockCtx({ language: 'en' })));
    const other = String(await block.load(blockCtx({ language: 'de' })));

    expect(ru).toContain('[ПАМЯТЬ]');
    expect(ru).toContain('Правила записи');
    expect(ru).not.toContain('[MEMORY]');

    expect(en).toContain('[MEMORY]');
    expect(en).toContain('Writing rules');
    expect(en).not.toContain('[ПАМЯТЬ]');

    expect(other).toBe(en);
  });

  it('детерминизм: одинаковый язык → одинаковый текст', async () => {
    const block = createGuideBlock();
    const first = await block.load(blockCtx({ language: 'ru' }));
    const second = await block.load(blockCtx({ language: 'ru' }));
    expect(first).toBe(second);
  });

  it('строка о тегах: латиница (ASCII, не кириллица), формат и примеры в обоих языках', async () => {
    const block = createGuideBlock();
    const ru = String(await block.load(blockCtx({ language: 'ru' })));
    const en = String(await block.load(blockCtx({ language: 'en' })));

    expect(ru).toContain('ASCII, не кириллица');
    expect(ru).toContain('[a-z0-9][a-z0-9._-]*');
    expect(ru).toContain('`deploy`, `fleet`');
    expect(en).toContain('ASCII, not Cyrillic');
    expect(en).toContain('[a-z0-9][a-z0-9._-]*');
    expect(en).toContain('`deploy`, `fleet`');
  });

  it('правила о секретах и AGENTS.md есть в обоих языках', async () => {
    const block = createGuideBlock();
    const ru = String(await block.load(blockCtx({ language: 'ru' })));
    const en = String(await block.load(blockCtx({ language: 'en' })));

    expect(ru).toContain('секреты, токены, пароли, ключи');
    expect(ru).toContain('AGENTS.md');
    expect(en).toContain('secrets, tokens, passwords, keys');
    expect(en).toContain('AGENTS.md');
  });
});
