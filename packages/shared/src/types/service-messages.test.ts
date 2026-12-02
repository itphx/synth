import { describe, expect, it } from 'vitest';
import {
  SERVICE_USER_MESSAGE_TYPES,
  compactText,
  isServiceUserMessage,
  readableTaskResult,
} from './service-messages.js';

describe('isServiceUserMessage', () => {
  it('типы из SERVICE_USER_MESSAGE_TYPES — служебные', () => {
    for (const type of SERVICE_USER_MESSAGE_TYPES) {
      expect(isServiceUserMessage({ metadata: { type } }), type).toBe(true);
    }
  });

  it('результат возобновления саб-агента — служебный (репорт владельца)', () => {
    expect(isServiceUserMessage({
      author: 'Subagent',
      metadata: { type: 'subagent_resumed_result', resume_status: 'failed' },
    })).toBe(true);
  });

  it('служебное сообщение-продолжение — служебное', () => {
    expect(isServiceUserMessage({ author: 'System', metadata: { type: 'resume_notice' } })).toBe(true);
  });

  it('обычная реплика человека — не служебная', () => {
    expect(isServiceUserMessage({ author: 'local', metadata: { stream_id: 's' } })).toBe(false);
    expect(isServiceUserMessage({ author: 'local' })).toBe(false);
  });

  it('steer-инъекция и ephemeral — служебные', () => {
    expect(isServiceUserMessage({ metadata: { steer: true } })).toBe(true);
    expect(isServiceUserMessage({ ephemeral: true })).toBe(true);
  });

  it('шедулер и вложение тула — служебные', () => {
    expect(isServiceUserMessage({ metadata: { scheduler: true } })).toBe(true);
    expect(isServiceUserMessage({ metadata: { schedule_id: 'sch_1' } })).toBe(true);
    expect(isServiceUserMessage({ author: 'Scheduler' })).toBe(true);
    expect(isServiceUserMessage({ metadata: { source: 'tool-attachment' } })).toBe(true);
  });
});

describe('readableTaskResult', () => {
  it('вырезает машинные блоки конверта, оставляя причину провала', () => {
    const content = [
      '<task_result>',
      '<summary>Subtask: Фиксы по ревью: D1–D4</summary>',
      '<status>error</status>',
      '<child_session_id>mx53s05r-219-smxvncj3</child_session_id>',
      '<attempts>3</attempts> Subagent execution error "fixer" after 3 attempt(s): TypeError: fetch failed',
      '</task_result>',
    ].join('\n');
    expect(readableTaskResult(content))
      .toBe('Subagent execution error "fixer" after 3 attempt(s): TypeError: fetch failed');
  });

  it('обычный текст возвращает как есть', () => {
    expect(readableTaskResult('  готово  ')).toBe('готово');
  });

  it('пустой конверт — пустая строка', () => {
    expect(readableTaskResult('<task_result>\n<status>error</status>\n</task_result>')).toBe('');
  });
});

describe('compactText', () => {
  it('берёт первый абзац и схлопывает пробелы', () => {
    expect(compactText('Готово.\n\nОтчёт:\n- пункт 1\n- пункт 2')).toBe('Готово.');
  });

  it('обрезает по лимиту с многоточием', () => {
    const out = compactText('a'.repeat(50), 10);
    expect(out).toHaveLength(11);
    expect(out.endsWith('…')).toBe(true);
  });

  it('короткий однострочный текст возвращает как есть', () => {
    expect(compactText('  готово  ')).toBe('готово');
  });

  it('пустой текст — пустая строка', () => {
    expect(compactText('   ')).toBe('');
  });
});
