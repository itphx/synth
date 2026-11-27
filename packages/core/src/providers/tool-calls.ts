/**
 * ADR-070 §2.3 / ADR-118: сборка `tool_calls` из дельт OpenAI-совместимого
 * стрима.
 *
 * Один вызов может приходить несколькими чанками, и провайдеры размечают их
 * по-разному:
 *
 *  - корректный OpenAI-протокол — у каждой дельты есть `index` вызова;
 *  - часть шлюзов присылает `id` только в первом чанке, а `index` не присылает
 *    вовсе;
 *  - встречаются стримы без `index` и без `id` (аргументы приходят кусками).
 *
 * Прежняя реализация искала вызов **только** по `index`: при его отсутствии ключ
 * был `undefined` у всех дельт, и все вызовы схлопывались в один (аргументы
 * разных инструментов склеивались в мусорный JSON). Здесь группировка по
 * приоритету: `index` → `id` (новый `id` — новый вызов) → продолжение текущего
 * вызова по порядку появления в рамках одного ответа.
 *
 * Ключи для группировки — внутренняя деталь этого модуля: наружу (в чанки, в
 * историю, на провод) `index` не отдаётся (см. `_formatMessages` провайдеров и
 * `engine/orchestrator/prompt-info.ts`).
 */

/** Накопитель `tool_calls` одного ответа ассистента. */
export interface ToolCallsAccumulator {
  /** Накопленные вызовы в порядке появления — это и есть `toolCalls` чанка. */
  calls: Array<Record<string, unknown>>;
  /** Позиции в `calls`, созданные без `index` и без `id` («безымянные»). */
  anonymous: number[];
}

export function createToolCallsAccumulator(): ToolCallsAccumulator {
  return { calls: [], anonymous: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Верхнеуровневое значение JSON: структура, строка или скаляр. */
type ArgScanTop = 'unknown' | 'object' | 'array' | 'string' | 'scalar';

/**
 * Состояние дешёвого сканирования накопленных аргументов.
 *
 * Стрим дописывает аргументы в конец (`mergeDelta` — concat), поэтому скан
 * **инкрементальный**: разбирается только та дельта, которая только что
 * пришла, — каждый символ буфера ровно один раз, а не на каждую дельту.
 *
 * Почему именно так, а не «пересканировать буфер целиком, но без `JSON.parse`»:
 * конкатенация строк в V8 даёт rope, и любое чтение символа по индексу
 * (`args[i]`, `args.trim()`) выпрямляет его — это копия всего буфера на каждую
 * дельту, то есть тот же квадрат. Поэтому дельта сканируется **до** склейки, а
 * `isIncompleteArguments` обходится без чтения символов буфера
 * (`args.length` у rope — O(1)). Замеры — в `tool-calls.test.ts`.
 */
interface ArgScan {
  /** Сколько символов буфера уже просканировано. */
  scanned: number;
  /** Баланс `{`/`[` (глубина вложенности структуры). */
  depth: number;
  /** Внутри строкового литерала. */
  inString: boolean;
  /** Предыдущий символ строки — `\`: следующий символ литерал, а не кавычка. */
  escaped: boolean;
  /** Тип верхнеуровневого значения (по первому значимому символу). */
  top: ArgScanTop;
  /** Верхнеуровневое значение закрыто — дальше допустимы только пробелы. */
  topClosed: boolean;
  /** Буфер уже не станет завершённым JSON: лишняя скобка/текст после значения. */
  broken: boolean;
  /** Скаляр верхнего уровня: число или слово (`true`/`false`/`null`). */
  scalarKind: ScalarKind;
  /** Накопленное слово (короче самого длинного скаляра — мусор ловится сразу). */
  scalarWord: string;
  /** Состояние разбора числа (для `scalarKind: 'number'`). */
  numberState: NumberState;
  /** В буфере есть хоть один непробельный символ (аргументы не пусты). */
  hasContent: boolean;
}

/** Скаляр верхнего уровня доразобран до конца (`123`, `true`, `null`). */
function isCompleteScalar(scan: ArgScan): boolean {
  if (scan.scalarKind === 'number') return isCompleteNumber(scan.numberState);
  return JSON_SCALAR_WORDS.includes(scan.scalarWord);
}

/**
 * Состояние скана — по объекту вызова (WeakMap, а не поле: наружу вызов уходит
 * как `toolCalls` чанка, служебных ключей в нём быть не должно).
 */
const argScans = new WeakMap<Record<string, unknown>, ArgScan>();

/** Состояние скаляра верхнего уровня: слово (`true`/`false`/`null`) или число. */
type ScalarKind = 'number' | 'word';

/**
 * Состояние разбора числа JSON (грамматика: `-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`).
 *
 * Разбор пошаговый, а не регуляркой по накопленному токену: токен растёт с
 * каждой дельтой, и проверка его целиком снова дала бы квадрат.
 */
type NumberState =
  | 'start' | 'sign' | 'zero' | 'int' | 'dot' | 'frac'
  | 'expMark' | 'expSign' | 'expDigits' | 'invalid';

function advanceNumber(state: NumberState, ch: string): NumberState {
  const digit = ch >= '0' && ch <= '9';
  switch (state) {
    case 'start':
      if (ch === '-') return 'sign';
      if (ch === '0') return 'zero';
      return digit ? 'int' : 'invalid';
    case 'sign':
      if (ch === '0') return 'zero';
      return digit ? 'int' : 'invalid';
    case 'zero':
      if (ch === '.') return 'dot';
      if (ch === 'e' || ch === 'E') return 'expMark';
      return 'invalid';
    case 'int':
      if (digit) return 'int';
      if (ch === '.') return 'dot';
      if (ch === 'e' || ch === 'E') return 'expMark';
      return 'invalid';
    case 'dot':
      return digit ? 'frac' : 'invalid';
    case 'frac':
      if (digit) return 'frac';
      if (ch === 'e' || ch === 'E') return 'expMark';
      return 'invalid';
    case 'expMark':
      if (ch === '+' || ch === '-') return 'expSign';
      return digit ? 'expDigits' : 'invalid';
    case 'expSign':
      return digit ? 'expDigits' : 'invalid';
    case 'expDigits':
      return digit ? 'expDigits' : 'invalid';
    default:
      return 'invalid';
  }
}

/** Число доразобрано до конца (`12`, `-1.5e+3`) — токен завершён. */
function isCompleteNumber(state: NumberState): boolean {
  return state === 'zero' || state === 'int' || state === 'frac' || state === 'expDigits';
}

/** Слова-скаляры JSON верхнего уровня (не начинаются с цифры/`-`). */
const JSON_SCALAR_WORDS = ['true', 'false', 'null'];

function createScan(): ArgScan {
  return {
    scanned: 0,
    depth: 0,
    inString: false,
    escaped: false,
    top: 'unknown',
    topClosed: false,
    broken: false,
    scalarKind: 'word',
    scalarWord: '',
    numberState: 'start',
    hasContent: false,
  };
}

/**
 * Просканировать кусок аргументов (дельту) и дописать состояние.
 *
 * Разбор без `JSON.parse`: баланс `{`/`[` с учётом строк и escape-последовательностей,
 * плюс детект «дальше уже не JSON» (лишняя закрывающая скобка, второе значение
 * верхнего уровня, текст после закрытого значения, мусор вместо скаляра). Как
 * только буфер сломан, дальше символы не разбираются — только считается длина:
 * дописывание дельт валидным JSON его уже не сделает.
 */
function scanChunk(scan: ArgScan, chunk: string): void {
  if (scan.broken) {
    scan.scanned += chunk.length;
    return;
  }

  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk[i]!;
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') scan.hasContent = true;
    if (scan.inString) {
      if (scan.escaped) {
        scan.escaped = false;
        continue;
      }
      if (ch === '\\') {
        scan.escaped = true;
        continue;
      }
      if (ch === '"') {
        scan.inString = false;
        if (scan.depth === 0) scan.topClosed = true;
      }
      continue;
    }
    if (ch === '"') {
      // Строка может начинать только верхнеуровневое значение (или быть
      // литералом внутри структуры); после уже начатого значения — мусор.
      if (scan.depth === 0 && scan.top !== 'unknown') {
        scan.broken = true;
        break;
      }
      if (scan.top === 'unknown') scan.top = 'string';
      scan.inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') {
      // Открывающая скобка — либо начало верхнеуровневого значения, либо
      // вложенная структура (`depth > 0`). После уже начатого значения (скаляр
      // `2[1]`, закрытый объект `{}[]`) — второе значение/мусор.
      if (scan.depth === 0 && scan.top !== 'unknown') {
        scan.broken = true;
        break;
      }
      if (scan.top === 'unknown') scan.top = ch === '{' ? 'object' : 'array';
      scan.depth += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      // Закрывающая скобка без открывающей — структура не сойдётся никогда.
      if (scan.depth === 0) {
        scan.broken = true;
        break;
      }
      scan.depth -= 1;
      if (scan.depth === 0) scan.topClosed = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      // Пробел после завершённого скаляра — значение закрыто. Внутри незавершённого
      // (`- 2`, `tru `) — такой скаляр валидным JSON уже не станет.
      if (scan.top === 'scalar' && !scan.topClosed) {
        if (isCompleteScalar(scan)) scan.topClosed = true;
        else {
          scan.broken = true;
          break;
        }
      }
      continue;
    }
    if (scan.depth > 0) continue; // `,`/`:` и литералы внутри структуры — не влияют
    if (scan.top === 'unknown') {
      scan.top = 'scalar';
      if (ch === '-' || (ch >= '0' && ch <= '9')) {
        scan.scalarKind = 'number';
        scan.numberState = advanceNumber('start', ch);
        if (scan.numberState === 'invalid') {
          scan.broken = true;
          break;
        }
        continue;
      }
      scan.scalarKind = 'word';
      scan.scalarWord = ch;
      if (!JSON_SCALAR_WORDS.some((word) => word.startsWith(scan.scalarWord))) {
        scan.broken = true;
        break;
      }
      continue;
    }
    if (scan.top === 'scalar' && !scan.topClosed) {
      if (scan.scalarKind === 'number') {
        scan.numberState = advanceNumber(scan.numberState, ch);
        if (scan.numberState === 'invalid') {
          scan.broken = true;
          break;
        }
        continue;
      }
      // Слово короткое (`true`/`false`/`null`) — токен не растёт бесконтрольно.
      scan.scalarWord += ch;
      if (!JSON_SCALAR_WORDS.some((word) => word.startsWith(scan.scalarWord))) {
        scan.broken = true;
        break;
      }
      continue;
    }
    // Текст после завершённого значения верхнего уровня — валидным JSON не станет.
    scan.broken = true;
    break;
  }

  scan.scanned += chunk.length;
}

/**
 * Учесть только что дописанную к вызову дельту (вызывается **до** склейки
 * строк, пока дельта — короткая строка).
 *
 * Состояние есть и согласовано с буфером (`scanned` = длина до склейки) —
 * сканируется только дельта. Иначе состояние сбрасывается: его восстановит
 * `ensureScan` по требованию (один проход по буферу).
 */
function noteAppend(call: Record<string, unknown>, prevLength: number, chunk: string): void {
  const scan = argScans.get(call);
  if (!scan) return;
  if (scan.scanned !== prevLength) {
    argScans.delete(call);
    return;
  }
  scanChunk(scan, chunk);
}

/**
 * Состояние скана, согласованное с текущим буфером аргументов вызова.
 *
 * `args.length` у строки-верёвки — O(1); при расхождении (вызов создан сразу с
 * аргументами, значение подменили) состояние собирается одним проходом.
 */
function ensureScan(call: Record<string, unknown>, args: string): ArgScan {
  const existing = argScans.get(call);
  if (existing && existing.scanned === args.length) return existing;
  const scan = createScan();
  argScans.set(call, scan);
  scanChunk(scan, args);
  return scan;
}

/**
 * Аргументы вызова ещё не дописаны: пустая строка или незакрытый JSON.
 * Нужно, чтобы отличить продолжение вызова от начала следующего, когда
 * провайдер не прислал ни `index`, ни `id`.
 *
 * Горячий путь стрима: **никакого `JSON.parse` и никакого чтения буфера на
 * дельту** (чтение символа/`trim()` выпрямило бы строку-верёвку — копия всего
 * буфера на каждую дельту). Незакрытая структура/строка и заведомо битый буфер
 * решаются по состоянию скана (O(1)); парсер вызывается только на структурно
 * сбалансированном буфере — в нормальном стриме один раз, на закрывающей
 * дельте, чтобы отличить `{"a":1}` от `{"a":}`.
 */
function isIncompleteArguments(call: Record<string, unknown>): boolean {
  const fn = call.function;
  const args = isRecord(fn) ? fn.arguments : undefined;
  // Не строка (объект/число) — вызов уже собран вызывающим слоем.
  if (typeof args !== 'string') return false;

  const scan = ensureScan(call, args);
  // Пусто/пробелы.
  if (!scan.hasContent) return true;
  // Незакрытая скобка, открытая строка или мусор — аргументы не дописаны.
  if (scan.inString || scan.depth > 0 || scan.broken) return true;
  // Скаляр верхнего уровня решается дешёво: `123`/`true`/`null` — завершён,
  // их префикс (`12`, `tru`) — нет.
  if (scan.top === 'scalar') return !isCompleteScalar(scan);

  try {
    JSON.parse(args);
    return false;
  } catch {
    return true;
  }
}

/** Куда дописать дельту (уже существующий вызов) — или `undefined`. */
function findTarget(
  accumulator: ToolCallsAccumulator,
  index: number | undefined,
  id: string | undefined,
): Record<string, unknown> | undefined {
  if (index !== undefined) {
    return accumulator.calls.find((call) => call.index === index);
  }
  if (id !== undefined) {
    const byId = accumulator.calls.find((call) => call.id === id);
    if (byId) return byId;
    // `id` без `index`: провайдер прислал идентификатор уже после «безымянных»
    // чанков — дописываем в этот вызов, а не начинаем новый.
    const lastIndex = accumulator.calls.length - 1;
    return lastIndex >= 0 && accumulator.anonymous.includes(lastIndex)
      ? accumulator.calls[lastIndex]
      : undefined;
  }
  // Ни `index`, ни `id`: либо продолжение текущего вызова (аргументы ещё не
  // дописаны), либо — если текущий уже закрыт — начало нового.
  const last = accumulator.calls.at(-1);
  if (!last) return undefined;
  return isIncompleteArguments(last) ? last : undefined;
}

/** Дописать дельту в существующий вызов (имя — если пришло, аргументы — concat). */
function mergeDelta(target: Record<string, unknown>, func: Record<string, unknown> | undefined): void {
  const existing = target.function;
  const fn: Record<string, unknown> = isRecord(existing) ? existing : {};
  if (func?.name) fn.name = func.name;
  // Дельта, которая дописывается: разбирается до склейки (пока это короткая
  // строка), чтобы горячий путь не выпрямлял весь накопленный буфер.
  const appended = typeof func?.arguments === 'string' ? func.arguments : String(func?.arguments || '');
  const prev = String(fn.arguments || '');
  fn.arguments = prev + appended;
  noteAppend(target, prev.length, appended);
  target.function = fn;
}

/**
 * Добавить дельты `delta.tool_calls` в накопитель.
 *
 * `deltas` — как пришло от провайдера (валидация мягкая: не-массив и не-объекты
 * игнорируются — кривой чанк не должен ронять стрим).
 */
export function accumulateToolCalls(accumulator: ToolCallsAccumulator, deltas: unknown): void {
  if (!Array.isArray(deltas)) return;
  for (const raw of deltas) {
    if (!isRecord(raw)) continue;
    const index = typeof raw.index === 'number' && Number.isFinite(raw.index) ? raw.index : undefined;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : undefined;
    const func = isRecord(raw.function) ? raw.function : undefined;

    const target = findTarget(accumulator, index, id);
    if (target) {
      mergeDelta(target, func);
      continue;
    }

    const created: Record<string, unknown> = {
      index,
      id,
      type: 'function',
      function: {
        name: func?.name || '',
        arguments: func?.arguments || '',
      },
    };
    // Стартовые аргументы тоже проходят через скан: тогда горячий путь ниже не
    // трогает буфер вовсе (состояние уже есть).
    if (typeof func?.arguments === 'string' && func.arguments) {
      const scan = createScan();
      argScans.set(created, scan);
      scanChunk(scan, func.arguments);
    }
    accumulator.calls.push(created);
    if (index === undefined && id === undefined) accumulator.anonymous.push(accumulator.calls.length - 1);
  }
}
