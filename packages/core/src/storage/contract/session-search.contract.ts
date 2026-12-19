/**
 * Контрактный паспорт поиска по истории сессии (`SessionRepository.searchMessages`).
 *
 * Один и тот же набор проверок гоняется на файловой, in-memory и PostgreSQL
 * реализациях порта: семантика страницы (`before`/`hasMore`/`nextBefore`),
 * фильтр сообщений (служебные user-сообщения, скрытые, эфемерные, `/`-команды,
 * инструменты — не ищутся; assistant — ищется), термины (AND, ≥ 3 символов,
 * case-insensitive), сниппет и `matchCount`.
 */
import { describe, expect, it } from 'vitest';
import type { Message } from '@itphx/synth-shared';
import { MessageRole } from '@itphx/synth-shared';
import type { SessionRepository } from '../ports/index.js';
import { makeMessage, makeSession } from './helpers.js';

/** Сообщение с явным seq/ролью/метаданными (seq — позиционный, 1..n). */
function msg(
  seq: number,
  content: string,
  overrides: Partial<Message> = {},
): Message {
  return { ...makeMessage(content), seq, ...overrides };
}

/** Паспорт порта: поиск по истории сессии. */
export function describeSessionSearchContract(
  name: string,
  make: () => Promise<{ repo: SessionRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('ищет реплики людей и ответы агента; служебные/скрытые/эфемерные/команды/инструменты — нет', async () => {
      const { repo } = await make();
      const messages: Message[] = [
        msg(1, 'Hello world from human', { author: 'local' }),
        // Служебное user-сообщение (таймер) — не реплика человека.
        msg(2, 'Hello service timer', { metadata: { type: 'timer_fired' } }),
        msg(3, 'Hello from assistant', { role: MessageRole.ASSISTANT }),
        msg(4, 'Hello hidden', { hidden: true }),
        msg(5, 'Hello ephemeral', { ephemeral: true }),
        msg(6, 'Hello command', { metadata: { command: true } }),
        msg(7, 'Hello tool', { role: MessageRole.TOOL }),
        msg(8, '', { role: MessageRole.ASSISTANT }),
        msg(9, 'Hello again from human'),
      ];
      await repo.save(makeSession({ id: 'search-basic', messages }));

      const page = await repo.searchMessages!('search-basic', { query: 'hello', limit: 10 });
      expect(page).not.toBeNull();
      // Новые → старые: seq 9, 3, 1.
      expect(page!.hits.map((hit) => hit.seq)).toEqual([9, 3, 1]);
      expect(page!.hits.map((hit) => hit.role)).toEqual(['user', 'assistant', 'user']);
      expect(page!.hits[2]!.author).toBe('local');
      expect(page!.hits[0]!.snippet).toContain('Hello again from human');
      expect(page!.hits[0]!.matchCount).toBe(1);
      expect(page!.hasMore).toBe(false);
      expect(page!.nextBefore).toBeNull();
    });

    it('термины: AND, ≥ 3 символов, case-insensitive, matchCount — сумма вхождений', async () => {
      const { repo } = await make();
      await repo.save(makeSession({
        id: 'search-terms',
        messages: [
          msg(1, 'Alpha gamma'),
          msg(2, 'ALPHA only'),
          msg(3, 'alpha beta and alpha again'),
        ],
      }));

      // Все термины AND: только seq 3 (alpha + beta).
      const both = await repo.searchMessages!('search-terms', { query: 'ALPHA beta', limit: 10 });
      expect(both!.hits.map((hit) => hit.seq)).toEqual([3]);
      // 'alpha' встречается дважды + 'beta' один раз.
      expect(both!.hits[0]!.matchCount).toBe(3);

      // Короткие термины (< 3) отбрасываются: 'al' не термин → пусто.
      const short = await repo.searchMessages!('search-terms', { query: 'al', limit: 10 });
      expect(short!.hits).toEqual([]);
      expect(short!.hasMore).toBe(false);
    });

    it('пагинация: before строго старше, hasMore/nextBefore', async () => {
      const { repo } = await make();
      await repo.save(makeSession({
        id: 'search-page',
        messages: [
          msg(1, 'needle one'),
          msg(2, 'needle two'),
          msg(3, 'needle three'),
        ],
      }));

      const first = await repo.searchMessages!('search-page', { query: 'needle', limit: 2 });
      expect(first!.hits.map((hit) => hit.seq)).toEqual([3, 2]);
      expect(first!.hasMore).toBe(true);
      expect(first!.nextBefore).toBe(2);

      const second = await repo.searchMessages!('search-page', {
        query: 'needle',
        limit: 2,
        before: first!.nextBefore!,
      });
      expect(second!.hits.map((hit) => hit.seq)).toEqual([1]);
      expect(second!.hasMore).toBe(false);
      expect(second!.nextBefore).toBeNull();
    });

    it('сниппет: фрагмент вокруг первого совпадения с многоточием при обрезке', async () => {
      const { repo } = await make();
      const long = `${'x'.repeat(200)} needle ${'y'.repeat(200)}`;
      await repo.save(makeSession({ id: 'search-snippet', messages: [msg(1, long)] }));

      const page = await repo.searchMessages!('search-snippet', { query: 'needle', limit: 5 });
      const snippet = page!.hits[0]!.snippet;
      expect(snippet).toContain('needle');
      expect(snippet.startsWith('…')).toBe(true);
      expect(snippet.endsWith('…')).toBe(true);
      expect(snippet.length).toBeLessThan(long.length);
    });

    it('несуществующая сессия → null', async () => {
      const { repo } = await make();
      expect(await repo.searchMessages!('missing-session', { query: 'needle', limit: 5 })).toBeNull();
    });
  });
}
