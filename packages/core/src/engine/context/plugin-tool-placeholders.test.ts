/**
 * ADR-160: юнит-тесты подстановки `{{tool:<local>}}` в блоках плагинов.
 */
import { describe, expect, it } from 'vitest';
import { substitutePluginToolPlaceholders } from './plugin-tool-placeholders.js';

describe('substitutePluginToolPlaceholders (ADR-160)', () => {
  it('заменяет известный плейсхолдер на полное имя тула плагина', () => {
    const res = substitutePluginToolPlaceholders(
      'Используй `{{tool:search}}` для поиска.',
      'synth-memory',
      ['search', 'write'],
    );
    expect(res.content).toBe('Используй `plugin_synth_memory_search` для поиска.');
    expect(res.unresolved).toEqual([]);
  });

  it('заменяет все вхождения, включая повторяющиеся', () => {
    const res = substitutePluginToolPlaceholders(
      '{{tool:search}} и ещё раз {{tool:search}}, затем {{tool:write}}',
      'synth-memory',
      ['search', 'write'],
    );
    expect(res.content).toBe(
      'plugin_synth_memory_search и ещё раз plugin_synth_memory_search, затем plugin_synth_memory_write',
    );
    expect(res.unresolved).toEqual([]);
  });

  it('текст без плейсхолдеров возвращается без изменений', () => {
    const text = 'Обычный текст блока без инструментов.';
    const res = substitutePluginToolPlaceholders(text, 'synth-memory', ['search']);
    expect(res.content).toBe(text);
    expect(res.unresolved).toEqual([]);
  });

  it('неизвестный плейсхолдер → content: null и список имён', () => {
    const res = substitutePluginToolPlaceholders(
      '{{tool:search}} и {{tool:nope}}',
      'synth-memory',
      ['search'],
    );
    expect(res.content).toBeNull();
    expect(res.unresolved).toEqual(['nope']);
  });

  it('пустой список локальных тулов → любой плейсхолдер неразрешён', () => {
    const res = substitutePluginToolPlaceholders('{{tool:search}}', 'synth-memory', []);
    expect(res.content).toBeNull();
    expect(res.unresolved).toEqual(['search']);
  });

  it('несколько разных неразрешённых имён — все в списке, без дублей', () => {
    const res = substitutePluginToolPlaceholders(
      '{{tool:nope}} {{tool:other}} {{tool:nope}}',
      'demo',
      [],
    );
    expect(res.content).toBeNull();
    expect(res.unresolved).toEqual(['nope', 'other']);
  });

  it('namespace следует правилам pluginToolFullName (санитизация имени плагина)', () => {
    const res = substitutePluginToolPlaceholders('{{tool:graph}}', 'Demo-Plugin', ['graph']);
    expect(res.content).toBe('plugin_demo_plugin_graph');
  });
});
