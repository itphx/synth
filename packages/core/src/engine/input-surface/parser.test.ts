/**
 * ADR-126 §2/§2: тесты общего core-парсера префиксов ввода (`@`, `$`, `#`).
 *
 * Проверяем лексику: границы токена, кодовые блоки, экранирование, span'ы и
 * нормализацию `id`. Разрешение сущностей (реестры) — не зона этого модуля.
 */

import { describe, it, expect } from 'vitest';
import { collectInputTokens, parseInput } from './parser.js';

describe('parseInput — упоминания `@`', () => {
  it('разбирает простое упоминание агента', () => {
    const parsed = parseInput('@alice');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'alice', label: 'alice', span: { start: 0, end: 6 } },
    ]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.snippets).toEqual([]);
  });

  it('разбирает путь как file-упоминание (в id — без префикса)', () => {
    const parsed = parseInput('@src/index.ts');
    expect(parsed.mentions).toEqual([
      {
        kind: 'file',
        id: 'src/index.ts',
        label: 'src/index.ts',
        span: { start: 0, end: 13 },
      },
    ]);
  });

  it('совпадает с payload-примером ADR-126 §2 (границы и виды)', () => {
    const parsed = parseInput('@src/index.ts @reviewer посмотри');
    expect(parsed.mentions).toEqual([
      {
        kind: 'file',
        id: 'src/index.ts',
        label: 'src/index.ts',
        span: { start: 0, end: 13 },
      },
      {
        kind: 'agent',
        id: 'reviewer',
        label: 'reviewer',
        span: { start: 14, end: 23 },
      },
    ]);
  });

  it('не считает email упоминанием (токен не в начале слова)', () => {
    const parsed = parseInput('a@b.com');
    expect(parsed.mentions).toEqual([]);
  });

  it('не считает упоминанием адрес в середине слова', () => {
    expect(parseInput('mail@example.com').mentions).toEqual([]);
    expect(parseInput('почта@user').mentions).toEqual([]);
  });

  it('нормализует id: убирает завершающую пунктуацию, label сохраняет как набрано', () => {
    const parsed = parseInput('@alice,');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'alice', label: 'alice,', span: { start: 0, end: 7 } },
    ]);
  });

  it('убирает закрывающую скобку из id (тело `@`-токена — без пробелов)', () => {
    const parsed = parseInput('(@alice)');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'alice', label: 'alice)', span: { start: 1, end: 8 } },
    ]);
  });

  it('не создаёт токен, если после префикса пусто или пробел', () => {
    expect(parseInput('@').mentions).toEqual([]);
    expect(parseInput('@ alice').mentions).toEqual([]);
    expect(parseInput('@@alice').mentions).toEqual([]);
  });
});

describe('parseInput — скиллы `$`', () => {
  it('разбирает вызов скилла', () => {
    const parsed = parseInput('$skill');
    expect(parsed.skills).toEqual([{ id: 'skill', label: 'skill', span: { start: 0, end: 6 } }]);
  });

  it('не считает цену скиллом (имя не начинается с буквы)', () => {
    expect(parseInput('$5').skills).toEqual([]);
    expect(parseInput('стоит $5').skills).toEqual([]);
  });

  it('разбирает имя скилла с дефисом и подчёркиванием', () => {
    const parsed = parseInput('$my-skill_2');
    expect(parsed.skills).toEqual([
      { id: 'my-skill_2', label: 'my-skill_2', span: { start: 0, end: 11 } },
    ]);
  });
});

describe('parseInput — сниппеты `#`', () => {
  it('разбирает ссылку на сниппет', () => {
    const parsed = parseInput('#snippet');
    expect(parsed.snippets).toEqual([
      { id: 'snippet', label: 'snippet', span: { start: 0, end: 8 } },
    ]);
  });

  it('не считает markdown-заголовок сниппетом', () => {
    expect(parseInput('# Heading').snippets).toEqual([]);
    expect(parseInput('## heading').snippets).toEqual([]);
    expect(parseInput('### heading').snippets).toEqual([]);
    expect(parseInput('#123').snippets).toEqual([]);
  });
});

describe('parseInput — вызов скрипта `!` (ADR-126 §5)', () => {
  it('разбирает вызов скрипта без аргументов', () => {
    expect(parseInput('!dev').scriptRun).toEqual({ name: 'dev', args: '' });
  });

  it('разбирает вызов скрипта с аргументами (остаток строки)', () => {
    expect(parseInput('!dev --fast').scriptRun).toEqual({ name: 'dev', args: '--fast' });
  });

  it('аргументы сохраняются как есть (без разбора кавычек)', () => {
    expect(parseInput('!dev --msg "привет мир"').scriptRun).toEqual({
      name: 'dev',
      args: '--msg "привет мир"',
    });
  });

  it('пробел после `!` — не токен', () => {
    expect(parseInput('! dev').scriptRun).toBeUndefined();
    expect(parseInput('!').scriptRun).toBeUndefined();
  });

  it('`!=` и `!!` — не токены', () => {
    expect(parseInput('!=').scriptRun).toBeUndefined();
    expect(parseInput('!!').scriptRun).toBeUndefined();
  });

  it('имя не может начинаться с заглавной буквы или дефиса', () => {
    expect(parseInput('!Name').scriptRun).toBeUndefined();
    expect(parseInput('!-x').scriptRun).toBeUndefined();
  });

  it('`!` в середине текста — обычный символ (токен только первый)', () => {
    expect(parseInput('текст !dev').scriptRun).toBeUndefined();
    expect(parseInput('сделай !dev --fast').scriptRun).toBeUndefined();
  });

  it('не распознаёт токен внутри fenced-блока и inline-кода', () => {
    expect(parseInput('```bash\n!dev --fast\n```').scriptRun).toBeUndefined();
    expect(parseInput('`!dev`').scriptRun).toBeUndefined();
  });

  it('экранированный `!` не создаёт токен', () => {
    expect(parseInput('\\!dev').scriptRun).toBeUndefined();
  });

  it('токен — только первый токен сообщения (перевод строки не «сбрасывает» правило)', () => {
    expect(parseInput('первая строка\n!dev').scriptRun).toBeUndefined();
    expect(parseInput('\n  !dev --fast').scriptRun).toEqual({ name: 'dev', args: '--fast' });
  });

  it('обычный текст без `!` — токена нет', () => {
    expect(parseInput('обычный текст').scriptRun).toBeUndefined();
  });
});

describe('parseInput — код', () => {  it('не распознаёт токены внутри fenced-блока', () => {
    expect(parseInput('```\n@alice\n```').mentions).toEqual([]);
    expect(parseInput('```ts\n$skill\n#snippet\n```').skills).toEqual([]);
    expect(parseInput('```ts\n$skill\n#snippet\n```').snippets).toEqual([]);
  });

  it('не распознаёт токены внутри fenced-блока на тильдах', () => {
    expect(parseInput('~~~\n@alice\n~~~').mentions).toEqual([]);
  });

  it('не распознаёт токены внутри inline-кода, но распознаёт соседние', () => {
    const parsed = parseInput('проверь `@alice` и $skill');
    expect(parsed.mentions).toEqual([]);
    expect(parsed.skills).toEqual([{ id: 'skill', label: 'skill', span: { start: 19, end: 25 } }]);
  });

  it('незакрытый backtick — обычный текст, токен после него распознаётся', () => {
    const parsed = parseInput('` @alice');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'alice', label: 'alice', span: { start: 2, end: 8 } },
    ]);
  });
});

describe('parseInput — экранирование', () => {
  it('экранированный префикс не создаёт токен, обратный слэш остаётся в тексте', () => {
    const parsed = parseInput('\\@alice \\$skill \\#snippet');
    expect(parsed.mentions).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.snippets).toEqual([]);
    expect(parsed.text).toBe('\\@alice \\$skill \\#snippet');
  });

  it('экранированный путь-токен не создаёт file-упоминание', () => {
    expect(parseInput('путь \\@src/index.ts').mentions).toEqual([]);
  });

  it('не экранированный соседний токен распознаётся', () => {
    const parsed = parseInput('\\@alice @bob');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'bob', label: 'bob', span: { start: 8, end: 12 } },
    ]);
  });
});

describe('parseInput — несколько токенов и позиции', () => {
  it('разбирает несколько токенов с корректными span', () => {
    const parsed = parseInput('@alice и @bob');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'alice', label: 'alice', span: { start: 0, end: 6 } },
      { kind: 'agent', id: 'bob', label: 'bob', span: { start: 9, end: 13 } },
    ]);
  });

  it('разбирает токены в начале, середине и после пунктуации', () => {
    const parsed = parseInput('@one, @two. @three');
    expect(parsed.mentions.map((m) => m.span)).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 18 },
    ]);
    expect(parsed.mentions.map((m) => m.id)).toEqual(['one', 'two', 'three']);
  });

  it('токен в начале строки распознаётся', () => {
    const parsed = parseInput('первая строка\n@alice');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'alice', label: 'alice', span: { start: 14, end: 20 } },
    ]);
  });

  it('смешанные префиксы разбираются в свои списки', () => {
    const parsed = parseInput('@agent $skill #snippet');
    expect(parsed.mentions.map((m) => m.id)).toEqual(['agent']);
    expect(parsed.skills.map((s) => s.id)).toEqual(['skill']);
    expect(parsed.snippets.map((s) => s.id)).toEqual(['snippet']);
  });
});

describe('parseInput — кириллица и границы', () => {
  it('поддерживает кириллицу в label и id', () => {
    const parsed = parseInput('@Алиса $привет #заметка');
    expect(parsed.mentions).toEqual([
      { kind: 'agent', id: 'Алиса', label: 'Алиса', span: { start: 0, end: 6 } },
    ]);
    expect(parsed.skills).toEqual([{ id: 'привет', label: 'привет', span: { start: 7, end: 14 } }]);
    expect(parsed.snippets).toEqual([
      { id: 'заметка', label: 'заметка', span: { start: 15, end: 23 } },
    ]);
  });

  it('пустой текст даёт пустой результат', () => {
    const parsed = parseInput('');
    expect(parsed.text).toBe('');
    expect(parsed.mentions).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.snippets).toEqual([]);
  });

  it('текст не изменяется', () => {
    const text = '@alice, $skill #snippet';
    expect(parseInput(text).text).toBe(text);
  });
});

describe('parseInput — ссылки на секреты `&` (ADR-126 §6)', () => {
  it('разбирает простую ссылку на секрет', () => {
    const parsed = parseInput('возьми &gitverse-pat');
    expect(parsed.secrets).toEqual([
      { name: 'gitverse-pat', key: null, span: { start: 7, end: 20 } },
    ]);
    // Соседние поверхности не задеты: `&` не создаёт упоминаний/скиллов/сниппетов.
    expect(parsed.mentions).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.snippets).toEqual([]);
  });

  it('разбирает ключ `kv`-секрета (`&имя:ключ`)', () => {
    const parsed = parseInput('&corp-env:API_URL');
    expect(parsed.secrets).toEqual([
      { name: 'corp-env', key: 'API_URL', span: { start: 0, end: 17 } },
    ]);
  });

  it('допускает точки и дефисы в имени', () => {
    const parsed = parseInput('&prod.db-password.v2');
    expect(parsed.secrets).toEqual([
      { name: 'prod.db-password.v2', key: null, span: { start: 0, end: 20 } },
    ]);
  });

  it('не считает токеном `&&` (два «и» подряд)', () => {
    expect(parseInput('&&cfg').secrets).toEqual([]);
    expect(parseInput('a && b').secrets).toEqual([]);
  });

  it('цифра в начале / дефис в начале / кириллица — не токен', () => {
    expect(parseInput('&5').secrets).toEqual([]);
    expect(parseInput('&-x').secrets).toEqual([]);
    expect(parseInput('&имя').secrets).toEqual([]);
    expect(parseInput('&5abc').secrets).toEqual([]);
  });

  it('не создаёт токен в середине слова', () => {
    expect(parseInput('R&D').secrets).toEqual([]);
    expect(parseInput('a&cfg').secrets).toEqual([]);
  });

  it('не распознаёт токен в fenced-блоке и inline-коде', () => {
    expect(parseInput('```\n&cfg\n```').secrets).toEqual([]);
    expect(parseInput('`&cfg`').secrets).toEqual([]);
    // Вне кода токен по-прежнему работает.
    expect(parseInput('`&a` и &cfg').secrets).toEqual([
      { name: 'cfg', key: null, span: { start: 7, end: 11 } },
    ]);
  });

  it('экранирование `\\&` токена не создаёт', () => {
    expect(parseInput('\\&cfg').secrets).toEqual([]);
    const escaped = parseInput('\\&cfg');
    // Текст не переписывается: обратный слэш остаётся на месте.
    expect(escaped.text).toBe('\\&cfg');
    expect(parseInput('\\&cfg и &real').secrets).toEqual([
      { name: 'real', key: null, span: { start: 8, end: 13 } },
    ]);
  });

  it('находит несколько ссылок в порядке появления', () => {
    const parsed = parseInput('&first и &second:K, потом &first');
    expect(parsed.secrets).toEqual([
      { name: 'first', key: null, span: { start: 0, end: 6 } },
      { name: 'second', key: 'K', span: { start: 9, end: 18 } },
      { name: 'first', key: null, span: { start: 26, end: 32 } },
    ]);
  });

  it('невалидная форма ключа — не токен', () => {
    // Ключ — `[A-Za-z_][A-Za-z0-9_]{0,63}` (ADR-153 §1).
    expect(parseInput('&cfg:').secrets).toEqual([]);
    expect(parseInput('&cfg:1key').secrets).toEqual([]);
    expect(parseInput('&cfg:ключ').secrets).toEqual([]);
  });
});

describe('collectInputTokens', () => {
  it('склеивает токены в один список в порядке появления', () => {
    const parsed = parseInput('@alice $skill #snippet');
    expect(collectInputTokens(parsed)).toEqual([
      { kind: 'mention', id: 'alice', label: 'alice', span: { start: 0, end: 6 } },
      { kind: 'skill', id: 'skill', label: 'skill', span: { start: 7, end: 13 } },
      { kind: 'snippet', id: 'snippet', label: 'snippet', span: { start: 14, end: 22 } },
    ]);
  });

  it('включает ссылки на секреты как `kind: secret`', () => {
    const parsed = parseInput('@alice &cfg:KEY');
    expect(collectInputTokens(parsed)).toEqual([
      { kind: 'mention', id: 'alice', label: 'alice', span: { start: 0, end: 6 } },
      { kind: 'secret', id: 'cfg', label: 'cfg:KEY', span: { start: 7, end: 15 } },
    ]);
  });
});
