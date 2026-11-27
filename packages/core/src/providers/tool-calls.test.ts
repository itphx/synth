/**
 * Сборка `tool_calls` из дельт OpenAI-совместимого стрима (`tool-calls.ts`):
 * контракт группировки, защитные ветки для мусорных входов и перф-гейт
 * горячего пути.
 *
 * Контракт группировки: `index` → `id` → продолжение текущего вызова. Ключ
 * «аргументы ещё не дописаны» (`isIncompleteArguments`) — внутренняя деталь, но
 * именно он решает, склеится ли дельта без `index`/`id` с текущим вызовом или
 * начнёт новый, поэтому проверяется здесь через публичный `accumulateToolCalls`.
 *
 * Перф-гейт: определение незакрытых аргументов не имеет права разбирать весь
 * накопленный буфер парсером на каждую дельту (это квадратичный путь: на
 * аргументах `write_file` в сотни КБ он блокировал event loop секундами).
 */
import { describe, it, expect } from 'vitest';
import { accumulateToolCalls, createToolCallsAccumulator } from './tool-calls.js';

/** Аргументы вызова как строка (для проверки склейки). */
function argsOf(call: Record<string, unknown>): unknown {
  const fn = call.function;
  return (fn as Record<string, unknown> | undefined)?.arguments;
}

describe('accumulateToolCalls — группировка дельт', () => {
  it('index: дельты одного вызова дописываются в него', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }]);
    accumulateToolCalls(acc, [{ index: 0, function: { arguments: 'th":"a.ts"}' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('{"path":"a.ts"}');
    expect(acc.anonymous).toHaveLength(0);
  });

  it('id без index: первый чанк создаёт вызов, второй с тем же id — продолжение', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ id: 'call_a', function: { name: 'read_file', arguments: '{"path"' } }]);
    accumulateToolCalls(acc, [{ id: 'call_a', function: { arguments: ':"a.ts"}' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('{"path":"a.ts"}');
  });

  it('без index/id: незакрытые аргументы → продолжение текущего вызова', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ function: { name: 'read_file', arguments: '{"pa' } }]);
    accumulateToolCalls(acc, [{ function: { arguments: 'th":"a.ts"}' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('{"path":"a.ts"}');
    expect(acc.anonymous).toEqual([0]);
  });

  it('без index/id: закрытые аргументы → следующий вызов, а не склейка', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }]);
    accumulateToolCalls(acc, [{ function: { name: 'web_search', arguments: '{"query":"y"}' } }]);

    expect(acc.calls).toHaveLength(2);
    expect(argsOf(acc.calls[0]!)).toBe('{"path":"a.ts"}');
    expect(argsOf(acc.calls[1]!)).toBe('{"query":"y"}');
  });

  it('id после «безымянных» чанков дописывается в текущий вызов', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ function: { name: 'read_file', arguments: '{"pa' } }]);
    accumulateToolCalls(acc, [{ id: 'call_late', function: { arguments: 'th":"a.ts"}' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('{"path":"a.ts"}');
    // `mergeDelta` дописывает только имя/аргументы — опоздавший `id` в
    // накопленном вызове не появляется (поведение accumulator'а не меняется).
    expect(acc.calls[0]!.id).toBeUndefined();
  });

  it('вложенные скобки и скобки внутри строк не считаются закрытием аргументов', () => {
    const acc = createToolCallsAccumulator();
    // Внутри строки — `}`, `]` и экранированная кавычка: JSON ещё не закрыт.
    accumulateToolCalls(acc, [{ function: { name: 'write_file', arguments: '{"content":"a}b]c\\"' } }]);
    accumulateToolCalls(acc, [{ function: { arguments: ',"nested":{"k":[1,2]}}' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('{"content":"a}b]c\\","nested":{"k":[1,2]}}');
  });
});

describe('accumulateToolCalls — защитные ветки (мусорные входы)', () => {
  it('deltas не массив → no-op без исключений', () => {
    const acc = createToolCallsAccumulator();
    const garbage: unknown[] = [undefined, null, 'tool_calls', 42, { index: 0 }, true];

    for (const value of garbage) {
      expect(() => accumulateToolCalls(acc, value)).not.toThrow();
    }
    expect(acc.calls).toHaveLength(0);
    expect(acc.anonymous).toHaveLength(0);
  });

  it('массив с null/числами/строками/массивами → элементы пропускаются', () => {
    const acc = createToolCallsAccumulator();

    expect(() => accumulateToolCalls(acc, [null, 7, 'x', [1, 2]])).not.toThrow();

    // Фантомных вызовов нет: ни одного валидного объекта в пачке не было.
    expect(acc.calls).toHaveLength(0);
    expect(acc.anonymous).toHaveLength(0);
  });

  it('объект без function — валидная запись вызова с пустыми name/arguments', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ function: null }, { index: 1 }]);

    expect(acc.calls).toHaveLength(2);
    expect(acc.calls[0]!.function).toEqual({ name: '', arguments: '' });
    expect(acc.calls[1]!.function).toEqual({ name: '', arguments: '' });
  });

  it('arguments объектом (не строкой) → вызов считается собранным', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ function: { name: 'f', arguments: { path: 'a.ts' } } }]);
    // Значение не строка — «аргументы не дописаны» неприменимо: безымянная
    // дельта начинает новый вызов, а не дописывает объект.
    accumulateToolCalls(acc, [{ function: { name: 'g', arguments: '{"q"' } }]);

    expect(acc.calls).toHaveLength(2);
    expect(argsOf(acc.calls[0]!)).toEqual({ path: 'a.ts' });
    expect(argsOf(acc.calls[1]!)).toBe('{"q"');
  });

  it('index строкой ("0") трактуется как отсутствующий (ключ — только число)', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ index: '0', function: { name: 'f', arguments: '{"a"' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(acc.calls[0]!.index).toBeUndefined();
    expect(acc.anonymous).toEqual([0]);

    // Строковый `index` не ключ группировки: аргументы не закрыты → продолжение.
    accumulateToolCalls(acc, [{ index: '0', function: { arguments: ':1}' } }]);
    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('{"a":1}');

    // А два закрытых вызова со строковым `index` не склеиваются в один.
    accumulateToolCalls(acc, [{ index: '1', function: { name: 'g', arguments: '{}' } }]);
    expect(acc.calls).toHaveLength(2);
    expect(argsOf(acc.calls[1]!)).toBe('{}');
  });

  it('пустые аргументы и whitespace считаются незакрытыми (склейка продолжается)', () => {
    const acc = createToolCallsAccumulator();
    accumulateToolCalls(acc, [{ function: { name: 'f', arguments: '' } }]);
    accumulateToolCalls(acc, [{ function: { arguments: '   ' } }]);
    accumulateToolCalls(acc, [{ function: { arguments: '{"a":1}' } }]);

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe('   {"a":1}');
  });
});

/**
 * Дифференциальный гейт: группировка нового accumulator'а совпадает с прежней
 * реализацией на случайных стримах.
 *
 * `orch` ниже — **эталон** прежней логики (`JSON.parse` накопленного буфера на
 * каждую дельту). Он намеренно медленный и оставлен только здесь: перф-путь
 * переписан, а контракт «что считается продолжением вызова» меняться не должен.
 * Расхождение = регресс склейки аргументов.
 */
interface RefAccumulator {
  calls: Array<Record<string, unknown>>;
  anonymous: number[];
}

const refIsRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function refIncomplete(call: Record<string, unknown>): boolean {
  const fn = call.function;
  const args = refIsRecord(fn) ? fn.arguments : undefined;
  if (typeof args !== 'string') return false;
  const trimmed = args.trim();
  if (!trimmed) return true;
  try {
    JSON.parse(trimmed);
    return false;
  } catch {
    return true;
  }
}

function refFind(
  acc: RefAccumulator,
  index: number | undefined,
  id: string | undefined,
): Record<string, unknown> | undefined {
  if (index !== undefined) return acc.calls.find((call) => call.index === index);
  if (id !== undefined) {
    const byId = acc.calls.find((call) => call.id === id);
    if (byId) return byId;
    const lastIndex = acc.calls.length - 1;
    return lastIndex >= 0 && acc.anonymous.includes(lastIndex) ? acc.calls[lastIndex] : undefined;
  }
  const last = acc.calls.at(-1);
  if (!last) return undefined;
  return refIncomplete(last) ? last : undefined;
}

function refAccumulate(acc: RefAccumulator, deltas: unknown): void {
  if (!Array.isArray(deltas)) return;
  for (const raw of deltas) {
    if (!refIsRecord(raw)) continue;
    const index = typeof raw.index === 'number' && Number.isFinite(raw.index) ? raw.index : undefined;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : undefined;
    const func = refIsRecord(raw.function) ? raw.function : undefined;
    const target = refFind(acc, index, id);
    if (target) {
      const existing = target.function;
      const fn: Record<string, unknown> = refIsRecord(existing) ? existing : {};
      if (func?.name) fn.name = func.name;
      fn.arguments = String(fn.arguments || '') + String(func?.arguments || '');
      target.function = fn;
      continue;
    }
    acc.calls.push({
      index,
      id,
      type: 'function',
      function: { name: func?.name || '', arguments: func?.arguments || '' },
    });
    if (index === undefined && id === undefined) acc.anonymous.push(acc.calls.length - 1);
  }
}

/** Фрагменты «по кусочкам»: скобки, кавычки, escape, скаляры, пробелы, мусор. */
const STREAM_FRAGMENTS = [
  '{', '}', '[', ']', '"', '\\', ':', ',', ' ', '\n', '\t', 'x', '1', '2', '0', 'true',
  'null', 'tru', 'nul', 'fals', '{"a"', ':"b"', ']', '-', '.', 'e', 'E', '+',
  '"k":', '[1,2]', 'abc', '{"a":1}', '[]', '  ', '-1.5e+3', '{}', '"a b"',
  // Числовые скаляры верхнего уровня во всех состояниях разбора.
  '01', '1.5', '1e', '1e+', '1e5', '.5', '+1', '12', '-0', '9', 'e5',
];

/** Детерминированный ГПСЧ (mulberry32) — стримы воспроизводимы. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Случайный стрим: смесь дельт с `index`, с `id` и полностью «безымянных». */
function randomStream(rng: () => number, chunks: number): unknown[][] {
  const stream: unknown[][] = [];
  for (let i = 0; i < chunks; i += 1) {
    const mode = rng();
    const arg = STREAM_FRAGMENTS[Math.floor(rng() * STREAM_FRAGMENTS.length)]!;
    const raw: Record<string, unknown> = { function: { arguments: arg } };
    if (mode < 0.15) raw.id = `c${Math.floor(rng() * 2)}`;
    else if (mode < 0.3) raw.index = Math.floor(rng() * 2);
    else if (mode < 0.35) raw.index = '0'; // строковый index = отсутствующий
    else if (mode < 0.4) raw.function = { name: 'n', arguments: arg };
    stream.push([raw]);
  }
  return stream;
}

describe('accumulateToolCalls — группировка идентична прежней реализации', () => {
  it('случайные стримы (скобки, строки, скаляры, мусор) дают тот же результат', () => {
    const mismatches: string[] = [];
    for (let seed = 1; seed <= 1500 && mismatches.length < 3; seed += 1) {
      const rng = seededRandom(seed);
      const stream = randomStream(rng, 30);
      const ref: RefAccumulator = { calls: [], anonymous: [] };
      const acc = createToolCallsAccumulator();
      for (const deltas of stream) {
        refAccumulate(ref, deltas);
        accumulateToolCalls(acc, deltas);
      }
      const left = JSON.stringify(ref.calls.map((c) => [c.index ?? null, c.id ?? null, c.function]));
      const right = JSON.stringify(acc.calls.map((c) => [c.index ?? null, c.id ?? null, c.function]));
      if (left !== right) mismatches.push(`seed=${seed}\nref=${left}\nnew=${right}`);
    }

    expect(mismatches).toEqual([]);
  });
});

/**
 * Перф-гейт горячего пути.
 *
 * Замер «до» (реализация с `JSON.parse` всего буфера на каждую дельту, эта же
 * машина): 5001 дельта по 50 символов ≈ 250 КБ — **17.5 с** (event loop
 * заблокирован на секунды при каждом крупном `write_file`); поток не-JSON
 * аргументов — 6.8 с. Новая реализация сканирует только пришедшую дельту —
 * **6.0 мс** и **3.4 мс** соответственно (на уровне пути с `index`, где скан
 * вообще не нужен).
 *
 * Порог намеренно с большим запасом (CI/нагрузка), но на три порядка ниже
 * квадратичного поведения: регресс до `JSON.parse` в горячем пути его пробьёт.
 */
const PERF_DELTA_COUNT = 5000;
const PERF_DELTA_LEN = 50;
const PERF_BUDGET_MS = 500;

describe('accumulateToolCalls — перф горячего пути (без index/id)', () => {
  it('5000 дельт по 50 символов: сборка линейна и склейка идентична исходным аргументам', () => {
    // Крупные аргументы реального вида (`write_file`): одна длинная строка.
    const filler = 'x'.repeat(PERF_DELTA_COUNT * PERF_DELTA_LEN);
    const full = `{"path":"big.ts","content":"${filler}"}`;
    const deltas: string[] = [];
    for (let i = 0; i < full.length; i += PERF_DELTA_LEN) deltas.push(full.slice(i, i + PERF_DELTA_LEN));
    expect(deltas.length).toBeGreaterThan(PERF_DELTA_COUNT - 1);

    const acc = createToolCallsAccumulator();
    const started = performance.now();
    for (const chunk of deltas) accumulateToolCalls(acc, [{ function: { arguments: chunk } }]);
    const elapsedMs = performance.now() - started;

    // Аккумулятор не потерял и не удвоил ни одного символа.
    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe(full);
    expect(elapsedMs).toBeLessThan(PERF_BUDGET_MS);
  });

  it('5000 текстовых дельт (аргументы не JSON) — тоже без парсера в горячем пути', () => {
    // Провайдер-самоделка может слать аргументы как попало: и такой поток не
    // имеет права разбирать накопленный буфер на каждой дельте.
    const chunk = 'not-json-chunk-'.padEnd(PERF_DELTA_LEN, '.');
    const acc = createToolCallsAccumulator();

    const started = performance.now();
    for (let i = 0; i < PERF_DELTA_COUNT; i += 1) accumulateToolCalls(acc, [{ function: { arguments: chunk } }]);
    const elapsedMs = performance.now() - started;

    expect(acc.calls).toHaveLength(1);
    expect(argsOf(acc.calls[0]!)).toBe(chunk.repeat(PERF_DELTA_COUNT));
    expect(elapsedMs).toBeLessThan(PERF_BUDGET_MS);
  });
});
