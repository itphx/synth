import { describe, it, expect } from 'vitest';
import {
  extractPathRefs,
  isFileLikePathToken,
  normalizePathRef,
  MAX_PATH_REF_LENGTH,
} from './path-refs.js';

describe('isFileLikePathToken', () => {
  it('путь со слэшем — да, независимо от расширения', () => {
    expect(isFileLikePathToken('src/app.ts')).toBe(true);
    expect(isFileLikePathToken('docs/guide')).toBe(true);
    expect(isFileLikePathToken('docs/Makefile')).toBe(true);
  });

  it('имя без слэша — только с известным файловым расширением', () => {
    expect(isFileLikePathToken('README.md')).toBe(true);
    expect(isFileLikePathToken('package.json')).toBe(true);
    expect(isFileLikePathToken('Makefile')).toBe(false);
    expect(isFileLikePathToken('main')).toBe(false);
  });

  it('URL, почта, адреса и абсолютные пути — нет', () => {
    expect(isFileLikePathToken('https://example.com/a/b.ts')).toBe(false);
    expect(isFileLikePathToken('mailto:user@example.com')).toBe(false);
    expect(isFileLikePathToken('www.example.com/docs/guide')).toBe(false);
    expect(isFileLikePathToken('git@github.com:org/repo.ts')).toBe(false);
    expect(isFileLikePathToken('user@host/a.ts')).toBe(false);
    expect(isFileLikePathToken('/etc/passwd')).toBe(false);
    expect(isFileLikePathToken('../secret.txt')).toBe(false);
    expect(isFileLikePathToken('C:/Users/me/app.ts')).toBe(false);
  });

  it('пробел, разметка и превышение длины — нет', () => {
    expect(isFileLikePathToken('my file.ts')).toBe(false);
    expect(isFileLikePathToken('**src/app.ts**')).toBe(false);
    expect(isFileLikePathToken('')).toBe(false);
    expect(isFileLikePathToken('src/' + 'a'.repeat(MAX_PATH_REF_LENGTH))).toBe(false);
  });
});

describe('normalizePathRef', () => {
  it('снимает ведущий ./, хвостовую пунктуацию и суффикс строки/столбца', () => {
    expect(normalizePathRef('./src/app.ts')).toBe('src/app.ts');
    expect(normalizePathRef('src/app.ts:12')).toBe('src/app.ts');
    expect(normalizePathRef('src/app.ts:12:5')).toBe('src/app.ts');
    expect(normalizePathRef('src/app.ts,')).toBe('src/app.ts');
    expect(normalizePathRef('src/app.ts.')).toBe('src/app.ts');
    expect(normalizePathRef('(src/app.ts)')).toBe('src/app.ts');
    expect(normalizePathRef('`src/app.ts`')).toBe('src/app.ts');
  });

  it('нормализует обратные слэши в /', () => {
    expect(normalizePathRef('src\\app\\main.ts')).toBe('src/app/main.ts');
  });

  it('не путь → null', () => {
    expect(normalizePathRef('')).toBe(null);
    expect(normalizePathRef('Makefile')).toBe(null);
    expect(normalizePathRef('/etc/passwd')).toBe(null);
    expect(normalizePathRef('../secret.txt')).toBe(null);
    expect(normalizePathRef('https://example.com/a/b.ts')).toBe(null);
    expect(normalizePathRef('user@example.com')).toBe(null);
    expect(normalizePathRef('...')).toBe(null);
  });

  it('длина кандидата ≤ MAX_PATH_REF_LENGTH', () => {
    const exact = 'src/' + 'a'.repeat(MAX_PATH_REF_LENGTH - 4);
    expect(exact.length).toBe(MAX_PATH_REF_LENGTH);
    expect(normalizePathRef(exact)).toBe(exact);
    expect(normalizePathRef(exact + 'a')).toBe(null);
  });
});

describe('extractPathRefs', () => {
  it('находит пути в порядке появления и даёт точные границы', () => {
    const text = 'Правлю src/app.ts и потом docs/guide — смотри.';
    const refs = extractPathRefs(text);
    expect(refs.map((r) => r.path)).toEqual(['src/app.ts', 'docs/guide']);
    expect(refs.map((r) => r.raw)).toEqual(['src/app.ts', 'docs/guide']);
    for (const r of refs) {
      expect(text.slice(r.index, r.end)).toBe(r.raw);
    }
    expect(refs[0]!.index).toBe(text.indexOf('src/app.ts'));
  });

  it('inline-пути без слэша (по расширению)', () => {
    const refs = extractPathRefs('Обновил README.md и package.json.');
    expect(refs.map((r) => r.path)).toEqual(['README.md', 'package.json']);
  });

  it('суффикс :line(:col) остаётся в raw, но не в path', () => {
    const text = 'Смотри src/app.ts:12 и src/app.ts:12:5.';
    const refs = extractPathRefs(text);
    // Дубли по path схлопываются — остаётся первое вхождение.
    expect(refs).toHaveLength(1);
    expect(refs[0]!.raw).toBe('src/app.ts:12');
    expect(refs[0]!.path).toBe('src/app.ts');
    expect(text.slice(refs[0]!.index, refs[0]!.end)).toBe('src/app.ts:12');
  });

  it('отрезает пунктуацию в конце предложения и скобки', () => {
    expect(extractPathRefs('Открой src/app.ts.').map((r) => r.path)).toEqual(['src/app.ts']);
    expect(extractPathRefs('(см. src/app.ts)').map((r) => r.path)).toEqual(['src/app.ts']);
    expect(extractPathRefs('(src/app.ts)').map((r) => r.raw)).toEqual(['src/app.ts']);
    expect(extractPathRefs('src/app.ts;').map((r) => r.path)).toEqual(['src/app.ts']);
  });

  it('пропускает URL, почту, абсолютные и ../ пути', () => {
    const text = [
      'https://example.com/a/b.ts',
      'mailto:user@example.com',
      'www.example.com/docs/guide',
      'git@github.com:org/repo.ts',
      'user@host/a.ts',
      '/etc/passwd',
      '../secret.txt',
      'риск',
      'lib/real.ts',
    ].join(' ');
    const refs = extractPathRefs(text);
    expect(refs.map((r) => r.path)).toEqual(['lib/real.ts']);
  });

  it('не выделяет содержимое URL', () => {
    const refs = extractPathRefs('see https://example.com/docs/guide.md and lib/x.ts');
    expect(refs.map((r) => r.path)).toEqual(['lib/x.ts']);
  });

  it('файл без расширения и без слэша — не путь', () => {
    expect(extractPathRefs('Открой Makefile и всё')).toEqual([]);
    expect(extractPathRefs('Открой docs/Makefile').map((r) => r.path)).toEqual(['docs/Makefile']);
  });

  it('кириллица распознаётся, пробел рвёт токен', () => {
    expect(extractPathRefs('см. документы/файл.md').map((r) => r.path)).toEqual(['документы/файл.md']);
    expect(extractPathRefs('Заметка.md').map((r) => r.path)).toEqual(['Заметка.md']);
    // Путь с пробелом на два токена: `docs/my` (со слэшем) и `file.md` (по расширению).
    expect(extractPathRefs('docs/my file.md').map((r) => r.path)).toEqual(['docs/my', 'file.md']);
  });

  it('дубли схлопываются по нормализованному пути (первое вхождение)', () => {
    const text = 'src/app.ts, снова ./src/app.ts и опять src/app.ts:3';
    const refs = extractPathRefs(text);
    expect(refs).toHaveLength(1);
    expect(refs[0]!.raw).toBe('src/app.ts');
    expect(refs[0]!.index).toBe(0);
  });

  it('обратные слэши нормализуются', () => {
    const refs = extractPathRefs('путь src\\app\\main.ts тут');
    expect(refs.map((r) => r.path)).toEqual(['src/app/main.ts']);
    expect(refs[0]!.raw).toBe('src\\app\\main.ts');
  });

  it('markdown-ссылка не даёт мусорного пути, код-спан распознаётся', () => {
    expect(extractPathRefs('[текст](src/app.ts)')).toEqual([]);
    expect(extractPathRefs('![alt](img/logo.png)')).toEqual([]);
    const refs = extractPathRefs('`src/app.ts`');
    expect(refs.map((r) => r.path)).toEqual(['src/app.ts']);
    expect(refs[0]!.raw).toBe('src/app.ts');
  });

  it('слишком длинный кандидат отбрасывается', () => {
    const long = 'src/' + 'a'.repeat(MAX_PATH_REF_LENGTH);
    expect(extractPathRefs(long)).toEqual([]);
  });

  it('пустой текст и текст без путей', () => {
    expect(extractPathRefs('')).toEqual([]);
    expect(extractPathRefs('обычный текст без путей')).toEqual([]);
  });
});
