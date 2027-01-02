/**
 * ADR-126 §2: `resolveFileMentions` — валидное `@`-упоминание файла даёт путь
 * относительно workspace (без `@`), содержимое файла не читается; невалидное
 * не меняет текст и попадает в `invalid`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveFileMentions } from './file-mentions.js';

describe('resolveFileMentions', () => {
  let ws: string;

  beforeEach(async () => {
    await mkdir(resolve(process.cwd(), 'tmp'), { recursive: true });
    ws = await mkdtemp(join(resolve(process.cwd(), 'tmp'), 'file-mentions-'));
    await mkdir(join(ws, 'src'), { recursive: true });
    await writeFile(join(ws, 'note.txt'), 'ТЕЛО ФАЙЛА', 'utf-8');
    await writeFile(join(ws, 'Makefile'), 'all:\n\techo ok\n', 'utf-8');
    await writeFile(join(ws, 'src', 'foo.ts'), 'export {};\n', 'utf-8');
  });

  afterEach(async () => { await rm(ws, { recursive: true, force: true }); });

  it('заменяет @note.txt на путь, содержимое не вклеивает', async () => {
    const result = await resolveFileMentions('посмотри @note.txt', ws);
    expect(result.text).toBe('посмотри note.txt');
    expect(result.files).toEqual(['note.txt']);
    expect(result.invalid).toEqual([]);
  });

  it('нормализует ./ и дедуплицирует files', async () => {
    const result = await resolveFileMentions('@./src/foo.ts и @src/foo.ts', ws);
    expect(result.text).toBe('src/foo.ts и src/foo.ts');
    expect(result.files).toEqual(['src/foo.ts']);
    expect(result.invalid).toEqual([]);
  });

  it('сохраняет хвостовую пунктуацию', async () => {
    const result = await resolveFileMentions('смотри (@note.txt), и всё @note.txt.', ws);
    expect(result.text).toBe('смотри (note.txt), и всё note.txt.');
    expect(result.files).toEqual(['note.txt']);
  });

  it('несколько упоминаний — замены применяются без съезда span', async () => {
    const result = await resolveFileMentions('@Makefile @src/foo.ts @note.txt', ws);
    expect(result.text).toBe('Makefile src/foo.ts note.txt');
    expect(result.files).toEqual(['Makefile', 'src/foo.ts', 'note.txt']);
  });

  it('каталог → not_file, текст не меняется', async () => {
    const result = await resolveFileMentions('смотри @src', ws);
    expect(result.text).toBe('смотри @src');
    expect(result.files).toEqual([]);
    expect(result.invalid).toEqual([{ path: 'src', reason: 'not_file' }]);
  });

  it('файла нет → not_found', async () => {
    const result = await resolveFileMentions('@missing.txt', ws);
    expect(result.text).toBe('@missing.txt');
    expect(result.files).toEqual([]);
    expect(result.invalid).toEqual([{ path: 'missing.txt', reason: 'not_found' }]);
  });

  it('вне workspace → outside', async () => {
    const result = await resolveFileMentions('@../outside.txt', ws);
    expect(result.text).toBe('@../outside.txt');
    expect(result.files).toEqual([]);
    expect(result.invalid).toEqual([{ path: '../outside.txt', reason: 'outside' }]);
  });

  it('нет workspace → no_workspace (undefined и пустая строка)', async () => {
    const result = await resolveFileMentions('@note.txt', undefined);
    expect(result.text).toBe('@note.txt');
    expect(result.files).toEqual([]);
    expect(result.invalid).toEqual([{ path: 'note.txt', reason: 'no_workspace' }]);

    const empty = await resolveFileMentions('@note.txt', '');
    expect(empty.text).toBe('@note.txt');
    expect(empty.invalid).toEqual([{ path: 'note.txt', reason: 'no_workspace' }]);
  });

  it('упоминание агента без файла не трогается', async () => {
    const result = await resolveFileMentions('спроси @someagent', ws);
    expect(result.text).toBe('спроси @someagent');
    expect(result.files).toEqual([]);
    expect(result.invalid).toEqual([{ path: 'someagent', reason: 'not_found' }]);
  });

  it('@ в коде/экранировании не трогается', async () => {
    const result = await resolveFileMentions('`@note.txt` и \\@note.txt', ws);
    expect(result.text).toBe('`@note.txt` и \\@note.txt');
    expect(result.files).toEqual([]);
    expect(result.invalid).toEqual([]);
  });
});
