#!/usr/bin/env node
/**
 * scripts/size-budget.mjs — ратчет на размер файлов (god-объекты) по числу строк.
 *
 * Зачем: ADR-095 «Декомпозиция god-объектов» помечен «✅ Реализовано (2026-10-15)»
 * с цифрами 3 777 строк у `engine/orchestrator.ts`, а на деле файл снова вырос до
 * 12 522 строк (см. `docs/arch_decisions/adr-095-god-object-decomposition.md`).
 * Ни один гейт этого не видел: `adr-check` требует лишь наличие раздела
 * «Статус в коде», про цифры ничего не знает. Класс дефекта — «заявленное в решении
 * и фактическое в коде расходятся молча», ровно то, на что указала независимая
 * оценка (раунд 4, §6: процесс решений потерял обратную связь с кодом).
 *
 * Этот скрипт держит **потолок на каждый файл** (`scripts/size-budget.json`) и падает,
 * если файл стал длиннее своего потолка. Семантика ратчета (как у
 * `scripts/warnings-gate.mjs`): снижение закрепляется, рост запрещён.
 *
 * ## Два уровня (решение владельца, 2026-12-13)
 *
 * Один порог не различал «файл великоват» и «файл — god-объект»: при пороге 800
 * в бюджете оказались 218 файлов, и сигнал потерялся. Теперь:
 *
 *   * `threshold` (800) — **предупреждение**: файл длиннее обязан быть в бюджете
 *     (рост запрещён), но сам размер — повод подумать, а не красный гейт;
 *   * `errorThreshold` (3000) — **ошибка**: файл длиннее обязан быть в секции
 *     `exceptions` с **причиной** и потолком-ратчетом. Нет записи — exit 1;
 *   * исключение для файла, который уже ≤ `errorThreshold`, — тоже exit 1
 *     (устаревшая запись = ложь, как `KNOWN_DEBT`/`ADDRESSING_ALLOWANCE`).
 *
 * Почему исключения, а не «просто поднять порог»: порог 3000 без исключений
 * вывел бы из-под гейта 67 файлов молча; исключение — осознанный акт с причиной,
 * видимый в диффе, и он не отменяет ратчет (потолок продолжает падать).
 *
 * Правила:
 *   1. Любой файл исходников (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) в дереве
 *      длиннее порога (`threshold` в бюджете) **обязан** иметь строку в бюджете —
 *      иначе exit 1. Так «новый бог-объект» нельзя просто добавить: его появление
 *      видно в диффе бюджета (осознанный акт), а не проскакивает молча. Порог — тоже часть
 *      ратчета: его повышение выводит из-под гейта файлы между старым и новым порогом,
 *      поэтому видно в диффе и ревьюится (снижение приветствуется).
 *   2. Файл длиннее своего потолка → exit 1: файл, факт, потолок, дельта, путь к бюджету.
 *   3. Файл длиннее `errorThreshold` без записи в `exceptions` → exit 1 (с причиной
 *      и потолком в `exceptions`).
 *   4. Файл короче потолка → exit 0 и подсказка «закрепите: <путь>: <факт>». Авто-снижения
 *      нет: бюджет меняется **только правкой файла** (видно в диффе, ревьюится).
 *   5. Запись бюджета без файла в дереве → exit 1 (переименование/удаление не должно
 *      молча снимать потолок; иначе «разбить файл на части» обходило бы гейт).
 *
 * Что считается и что нет:
 *   * считаются ВСЕ файлы исходников в дереве, включая тесты (`*.test.ts`, `*.spec.ts`,
 *     `__tests__/`) и скрипты `scripts/*.mjs`: исключение тестов сделало бы правило
 *     обходимым (перенёс код в `*.test.ts` — и гейт молчит), а скрипты-гейты тоже код.
 *     Тесты вынесены в **отдельную секцию** бюджета (`tests`), чтобы отчёт честно
 *     показывал, что доминирует по объёму: у больших тест-файлов рост — это покрытие,
 *     а не god-объект, и потолок для них поднимают осознанно и отдельно;
 *   * не считаются сгенерированное и рантайм-мусор: `node_modules`, `dist`, `build`,
 *     `coverage`, `.git`, `tmp`, `data`, `secrets`, `.venv`, `venv`, `out`, `.turbo`,
 *     `.cache` (совпадает с обходом `scripts/layers-check.mjs` + рантайм-каталоги
 *     инстанса из `AGENTS.md` §«Данные»);
 *   * декларативные таблицы (`ui/lib/i18n/messages/{ru,en}.ts`, `shared/src/i18n/index.ts`,
 *     barrel `core/src/index.ts`) **не исключаются**: любое исключение по природе файла —
 *     это дыра («логика в файле-таблице»). Они стоят в секции `code`, и рост каталога
 *     переводов закрепляется одной строкой бюджета в том же PR — тоже видно в диффе.
 *
 * Число строк = число символов `\n` (семантика `wc -l`): у файла без завершающего
 * перевода строки последняя строка не считается — для ратчета это безопасный недосчёт.
 *
 * Использование:
 *   node scripts/size-budget.mjs                 # проверка дерева против бюджета
 *   node scripts/size-budget.mjs --json          # тот же результат машинно (CI/отладка)
 *   node scripts/size-budget.mjs --root <dir>    # другое дерево (фикстуры тестов)
 *   node scripts/size-budget.mjs --budget <f>    # другой файл бюджета
 *   node scripts/size-budget.mjs --help
 *   pnpm size
 *
 * Коды возврата: 0 — всё в бюджете (возможны подсказки о снижении потолка),
 *                1 — превышение потолка / файл выше порога вне бюджета / запись без файла,
 *                2 — ошибка запуска/конфигурации (нет бюджета, битый JSON, неизвестная
 *                    секция, дубликат пути, тест не в секции `tests`).
 *
 * Зависимостей нет: только `node:*` (инвариант 12 — новые зависимости, включая
 * `sloc`/`cloc`, добавляются лишь с разрешения владельца).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Корень репозитория — от расположения скрипта (`scripts/..`), а не от cwd.
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── CLI ────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);

/** Флаги с значением (`--flag value` либо `--flag=value`). */
const FLAGS_WITH_VALUE = new Set(['--root', '--budget']);
/** Булевы флаги. */
const FLAGS_BOOLEAN = new Set(['--json', '--help', '-h']);

/**
 * Разбор аргументов. Неизвестный аргумент — ошибка (exit 2), а не тихий пропуск:
 * опечатка `--jsom` вместо `--json` иначе дала бы человекочитаемый вывод там,
 * где ждут машинный, и гейт в CI молча проверял бы не то.
 */
function parseArgs(args) {
  const values = new Map();
  const flags = new Set();
  const unknown = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (FLAGS_WITH_VALUE.has(name)) {
      if (eq !== -1) values.set(name, arg.slice(eq + 1));
      else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        values.set(name, args[i + 1]);
        i += 1;
      } else unknown.push(arg);
      continue;
    }
    if (FLAGS_BOOLEAN.has(arg)) {
      flags.add(arg);
      continue;
    }
    unknown.push(arg);
  }
  return { values, flags, unknown };
}

const cli = parseArgs(argv);
const JSON_MODE = cli.flags.has('--json');

if (cli.flags.has('--help') || cli.flags.has('-h')) {
  console.log(`size-budget — ратчет на размер файлов (god-объекты), ADR-095

Использование:
  node scripts/size-budget.mjs                 # проверка дерева против бюджета
  node scripts/size-budget.mjs --json          # результат машинно (JSON в stdout)
  node scripts/size-budget.mjs --root <dir>    # другое дерево (фикстуры тестов)
  node scripts/size-budget.mjs --budget <file> # другой файл бюджета
  node scripts/size-budget.mjs --help

Считаются все файлы .ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs в дереве, включая тесты
и скрипты (кроме node_modules/dist/build/coverage/.git/tmp/data/secrets/...).
Файл длиннее порога обязан быть в бюджете; файл длиннее своего потолка валит гейт.
Снижение — подсказка «закрепите: <путь>: <факт>»; авто-снижения нет — бюджет
меняется только правкой scripts/size-budget.json (видно в диффе).

Коды возврата: 0 — в бюджете; 1 — превышение/новый файл выше порога/запись без файла;
2 — ошибка запуска или конфигурации бюджета.`);
  process.exit(0);
}

const ROOT = resolve(cli.values.get('--root') ?? DEFAULT_ROOT);
const BUDGET_PATH = resolve(cli.values.get('--budget') ?? join(ROOT, 'scripts', 'size-budget.json'));

if (cli.unknown.length) {
  console.error(`size-budget: ОШИБКА: неизвестный аргумент «${cli.unknown[0]}» (см. --help)`);
  process.exit(2);
}

// ── Константы обхода ───────────────────────────────────────────────────────

/** Расширения, которые считаются исходниками. */
const SCAN_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
/** Каталоги, в которые не спускаемся (сгенерированное + рантайм-данные инстанса). */
const PRUNE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.git', '.turbo', '.cache',
  'tmp', 'data', 'secrets', '.venv', 'venv', 'out',
]);
/** Секции бюджета: `code` — логика, `tests` — тесты (растут вместе с покрытием). */
const SECTIONS = ['code', 'tests'];
/** Минимальная длина причины исключения: «потому что» — не причина. */
const MIN_EXCEPTION_REASON = 40;
/** Тестовый файл: `*.test.ts(x)`, `*.spec.ts(x)`, `__tests__/`. */
const TEST_PATH_RE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/;

const rel = (path) => relative(ROOT, path).split(sep).join('/') || '.';

/** Ошибка запуска/конфигурации: exit 2 (иначе гейт молча перестаёт быть гейтом). */
function fail(message) {
  if (JSON_MODE) process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  else console.error(`size-budget: ОШИБКА: ${message}`);
  process.exit(2);
}

// ── Бюджет ─────────────────────────────────────────────────────────────────

const BUDGET_REL = () => rel(BUDGET_PATH);

/**
 * Читает бюджет: `{ threshold, code: {path: max}, tests: {path: max}, _comment }`.
 * Неизвестный ключ верхнего уровня — ошибка конфигурации: опечатка в имени секции
 * иначе тихо отключила бы половину ратчета.
 */
function loadBudget() {
  if (!existsSync(BUDGET_PATH)) {
    fail(
      `нет файла бюджета ${BUDGET_REL()} — создайте его ` +
        '(`{ "threshold": <порог>, "code": { "<путь>": <потолок> }, "tests": { … } }`, см. шапку скрипта)',
    );
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(BUDGET_PATH, 'utf8'));
  } catch (error) {
    fail(`${BUDGET_REL()} не читается как JSON: ${error.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`${BUDGET_REL()}: ожидался объект`);
  }
  for (const key of Object.keys(raw)) {
    if (key === '_comment' || key === 'threshold' || key === 'errorThreshold' || key === 'exceptions') continue;
    if (SECTIONS.includes(key)) continue;
    fail(
      `${BUDGET_REL()}: неизвестный ключ «${key}» — допустимы _comment, threshold, errorThreshold, ` +
        `exceptions, ${SECTIONS.map((s) => `«${s}»`).join(', ')}`,
    );
  }
  const threshold = raw.threshold;
  if (!Number.isInteger(threshold) || threshold < 1) {
    fail(`${BUDGET_REL()}: «threshold» — целое ≥ 1 (порог, выше которого файл обязан быть в бюджете)`);
  }

  // Второй уровень: выше него файл обязан быть в `exceptions` с причиной.
  const errorThreshold = raw.errorThreshold;
  if (!Number.isInteger(errorThreshold) || errorThreshold <= threshold) {
    fail(
      `${BUDGET_REL()}: «errorThreshold» — целое > threshold (${threshold}); ` +
        'выше него файл обязан быть в «exceptions» с причиной',
    );
  }

  /** path → { ceiling, section }; дубликат пути между секциями — ошибка. */
  const entries = new Map();
  const counts = {};
  for (const section of SECTIONS) {
    const part = raw[section] ?? {};
    if (part === null || typeof part !== 'object' || Array.isArray(part)) {
      fail(`${BUDGET_REL()}: секция «${section}» — объект { "<путь>": <потолок> }`);
    }
    const keys = Object.keys(part);
    counts[section] = keys.length;
    for (const path of keys) {
      const ceiling = part[path];
      if (!Number.isInteger(ceiling) || ceiling < 0) {
        fail(`${BUDGET_REL()}: ${section} → «${path}»: потолок — целое ≥ 0, получено ${JSON.stringify(ceiling)}`);
      }
      if (path.startsWith('/') || path.startsWith('./') || path.includes('\\') || path.split('/').includes('..')) {
        fail(`${BUDGET_REL()}: ${section} → «${path}»: путь указывается от корня репозитория через «/»`);
      }
      const previous = entries.get(path);
      if (previous) fail(`${BUDGET_REL()}: путь «${path}» указан дважды (${previous.section} и ${section})`);
      const isTest = TEST_PATH_RE.test(path);
      if (section === 'tests' && !isTest) {
        fail(`${BUDGET_REL()}: «${path}» в секции tests, но это не тест (*.test.*/*.spec.*/__tests__/)`);
      }
      if (section === 'code' && isTest) {
        fail(`${BUDGET_REL()}: «${path}» — тест, перенесите строку в секцию tests (секции не косметика: по ним читают отчёт)`);
      }
      entries.set(path, { ceiling, section });
    }
  }

  /**
   * Исключения для файлов выше `errorThreshold`: `{ path: { reason, ceiling } }`.
   *
   * Причина обязательна и содержательна (≥ `MIN_EXCEPTION_REASON` символов):
   * «большой файл» — не причина, а констатация. Потолок — тот же ратчет:
   * исключение разрешает файлу быть большим, но не расти.
   */
  const exceptions = new Map();
  const rawExceptions = raw.exceptions ?? {};
  if (rawExceptions === null || typeof rawExceptions !== 'object' || Array.isArray(rawExceptions)) {
    fail(`${BUDGET_REL()}: секция «exceptions» — объект { "<путь>": { reason, ceiling } }`);
  }
  for (const [path, value] of Object.entries(rawExceptions)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      fail(`${BUDGET_REL()}: exceptions → «${path}»: ожидался { reason, ceiling }`);
    }
    const { reason, ceiling } = value;
    if (typeof reason !== 'string' || reason.trim().length < MIN_EXCEPTION_REASON) {
      fail(
        `${BUDGET_REL()}: exceptions → «${path}»: причина обязательна и не короче ` +
          `${MIN_EXCEPTION_REASON} символов (что именно мешает разбить файл)`,
      );
    }
    if (!Number.isInteger(ceiling) || ceiling < 0) {
      fail(`${BUDGET_REL()}: exceptions → «${path}»: потолок — целое ≥ 0, получено ${JSON.stringify(ceiling)}`);
    }
    if (!entries.has(path)) {
      fail(
        `${BUDGET_REL()}: exceptions → «${path}»: нет записи в code/tests — ` +
          'исключение не заменяет ратчет, а дополняет его',
      );
    }
    exceptions.set(path, { reason: reason.trim(), ceiling });
  }

  return { threshold, errorThreshold, entries, exceptions, counts };
}

const budget = loadBudget();

// ── Обход дерева ───────────────────────────────────────────────────────────

/** Число строк в семантике `wc -l`: количество символов перевода строки. */
function countLines(text) {
  let lines = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  return lines;
}

/** Рекурсивный сбор файлов исходников (служебные каталоги не спускаем). */
function collectByExtension(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // скрытые каталоги (кроме .gitverse/.github) — не наш код
    if (entry.name.startsWith('.') && entry.name !== '.gitverse' && entry.name !== '.github') {
      if (entry.isDirectory()) continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNE_DIRS.has(entry.name)) continue;
      collectByExtension(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const dot = entry.name.lastIndexOf('.');
    if (dot <= 0) continue;
    if (SCAN_EXTENSIONS.includes(entry.name.slice(dot))) out.push(full);
  }
  return out;
}

// ── Проверка ───────────────────────────────────────────────────────────────

const facts = new Map(); // path → строк
for (const file of collectByExtension(ROOT, [])) {
  try {
    facts.set(rel(file), countLines(readFileSync(file, 'utf8')));
  } catch (error) {
    fail(`${rel(file)} не читается: ${error.message}`);
  }
}

const overBudget = []; // факт > потолок
const missing = []; // факт > порог, но строки в бюджете нет
const dangling = []; // строка в бюджете, а файла нет
const shrink = []; // факт < потолок — подсказка «закрепите»
const overError = []; // факт > errorThreshold, а исключения нет
const overException = []; // факт > потолок исключения
const staleException = []; // исключение для файла ≤ errorThreshold
const danglingException = []; // исключение для файла, которого нет
const warnings = []; // факт в (threshold, errorThreshold] — «великоват»

for (const [path, fact] of facts) {
  const entry = budget.entries.get(path);
  const exception = budget.exceptions.get(path);
  if (!entry) {
    if (fact > budget.threshold) missing.push({ path, fact, section: TEST_PATH_RE.test(path) ? 'tests' : 'code' });
    continue;
  }
  if (fact > entry.ceiling) {
    overBudget.push({ path, section: entry.section, fact, ceiling: entry.ceiling, delta: fact - entry.ceiling });
  } else if (fact < entry.ceiling) {
    shrink.push({ path, section: entry.section, fact, ceiling: entry.ceiling, belowThreshold: fact <= budget.threshold });
  }
  if (fact > budget.errorThreshold) {
    if (!exception) overError.push({ path, section: entry.section, fact, errorThreshold: budget.errorThreshold });
    else if (fact > exception.ceiling) {
      overException.push({ path, fact, ceiling: exception.ceiling, delta: fact - exception.ceiling });
    }
  } else if (exception) {
    staleException.push({ path, fact, errorThreshold: budget.errorThreshold });
  }
  if (fact > budget.threshold && fact <= budget.errorThreshold) {
    warnings.push({ path, section: entry.section, fact });
  }
}

for (const [path, entry] of budget.entries) {
  if (!facts.has(path)) dangling.push({ path, section: entry.section, ceiling: entry.ceiling });
}
for (const [path, exception] of budget.exceptions) {
  if (!facts.has(path)) danglingException.push({ path, ceiling: exception.ceiling });
}

overBudget.sort((a, b) => b.delta - a.delta || a.path.localeCompare(b.path));
missing.sort((a, b) => b.fact - a.fact || a.path.localeCompare(b.path));
dangling.sort((a, b) => a.path.localeCompare(b.path));
shrink.sort((a, b) => b.ceiling - a.ceiling || a.path.localeCompare(b.path));
overError.sort((a, b) => b.fact - a.fact || a.path.localeCompare(b.path));
overException.sort((a, b) => b.delta - a.delta || a.path.localeCompare(b.path));
staleException.sort((a, b) => a.path.localeCompare(b.path));
danglingException.sort((a, b) => a.path.localeCompare(b.path));
warnings.sort((a, b) => b.fact - a.fact || a.path.localeCompare(b.path));

const ok =
  overBudget.length === 0 &&
  missing.length === 0 &&
  dangling.length === 0 &&
  overError.length === 0 &&
  overException.length === 0 &&
  staleException.length === 0 &&
  danglingException.length === 0;

// ── Отчёт ──────────────────────────────────────────────────────────────────

if (JSON_MODE) {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok,
        threshold: budget.threshold,
        errorThreshold: budget.errorThreshold,
        budgetPath: BUDGET_REL(),
        scanned: facts.size,
        entries: budget.counts,
        exceptions: budget.exceptions.size,
        overBudget,
        missing,
        dangling,
        overError,
        overException,
        staleException,
        danglingException,
        warnings,
        shrink,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(ok ? 0 : 1);
}

const total = Object.values(budget.counts).reduce((sum, n) => sum + n, 0);
const sectionSummary = SECTIONS.map((s) => `${s} ${budget.counts[s]}`).join(', ');
console.log('=== Бюджет размера файлов (scripts/size-budget.mjs) ===');
console.log(
  `Пороги: предупреждение ${budget.threshold}, ошибка ${budget.errorThreshold} строк; ` +
    `бюджет: ${BUDGET_REL()} (${sectionSummary}, исключений ${budget.exceptions.size}); ` +
    `просканировано файлов: ${facts.size}\n`,
);

const top = [...budget.entries.keys()]
  .map((path) => ({ path, fact: facts.get(path) ?? 0, ceiling: budget.entries.get(path).ceiling }))
  .sort((a, b) => b.fact - a.fact)
  .slice(0, 5);
console.log('Топ-5 по размеру (факт / потолок):');
for (const row of top) console.log(`  ${row.fact} / ${row.ceiling}  ${row.path}`);
console.log('');

if (overBudget.length) {
  console.error(`Превышение бюджета (${overBudget.length}) — рост выше потолка запрещён:`);
  for (const item of overBudget) {
    console.error(`  ${item.path}: ${item.fact} > ${item.ceiling} (+${item.delta}) [${item.section}]`);
  }
  console.error('');
}

if (missing.length) {
  console.error(`Файлы выше порога (${budget.threshold}), которых нет в бюджете (${missing.length}):`);
  for (const item of missing) {
    console.error(`  ${item.path}: ${item.fact} — уменьшите файл или внесите строку в ${BUDGET_REL()} (секция ${item.section})`);
  }
  console.error('');
}

if (dangling.length) {
  console.error(`Записи бюджета без файла в дереве (${dangling.length}) — потолок снят молча:`);
  for (const item of dangling) {
    console.error(`  ${item.path} (${item.section}, потолок ${item.ceiling}) — удалите строку или верните файл`);
  }
  console.error('');
}

if (overError.length) {
  console.error(
    `Файлы выше порога ошибки (${budget.errorThreshold}) без исключения (${overError.length}) — ` +
      'разбейте файл или внесите его в «exceptions» с причиной:',
  );
  for (const item of overError) {
    console.error(`  ${item.path}: ${item.fact} [${item.section}] — нет записи в exceptions`);
  }
  console.error('');
}

if (overException.length) {
  console.error(`Рост выше потолка исключения (${overException.length}) — исключение не отменяет ратчет:`);
  for (const item of overException) {
    console.error(`  ${item.path}: ${item.fact} > ${item.ceiling} (+${item.delta})`);
  }
  console.error('');
}

if (staleException.length) {
  console.error(
    `Устаревшие исключения (${staleException.length}) — файл уже ≤ ${budget.errorThreshold}, ` +
      'запись врёт, удалите её:',
  );
  for (const item of staleException) {
    console.error(`  ${item.path}: ${item.fact} — исключение больше не нужно`);
  }
  console.error('');
}

if (danglingException.length) {
  console.error(`Исключения без файла в дереве (${danglingException.length}):`);
  for (const item of danglingException) {
    console.error(`  ${item.path} (потолок ${item.ceiling}) — удалите запись или верните файл`);
  }
  console.error('');
}

if (warnings.length) {
  console.log(
    `Предупреждения (${warnings.length}) — файлы в диапазоне ${budget.threshold}…${budget.errorThreshold}: ` +
      'не ошибка, но повод подумать о шве (ADR-095):',
  );
  for (const item of warnings.slice(0, 5)) console.log(`  ${item.path}: ${item.fact} [${item.section}]`);
  if (warnings.length > 5) console.log(`  … и ещё ${warnings.length - 5}`);
  console.log('');
}

if (shrink.length) {
  const note = `Уменьшение (${shrink.length}) — закрепите новые значения в ${BUDGET_REL()} (файл правится руками, дифф виден):`;
  console.log(note);
  for (const item of shrink.slice(0, 20)) {
    console.log(`  ${item.path}: ${item.fact}  (было ${item.ceiling}, −${item.ceiling - item.fact})${item.belowThreshold ? ' — файл уже ≤ порога, строку можно убрать' : ''}`);
  }
  if (shrink.length > 20) console.log(`  … и ещё ${shrink.length - 20}`);
  console.log('');
}

const summary =
  `порог ${budget.threshold}/${budget.errorThreshold}; в бюджете ${total} файлов (${sectionSummary}), ` +
  `исключений ${budget.exceptions.size}; превышений ${overBudget.length}, вне бюджета ${missing.length}, ` +
  `записей без файла ${dangling.length}, выше порога ошибки без исключения ${overError.length}, ` +
  `устаревших исключений ${staleException.length}`;
if (!ok) {
  console.error(`Итог: ${summary}`);
  console.error(
    '\nЧто делать: уменьшить файл (вынести шов — ADR-095), а не поднимать потолок. ' +
      `Поднять потолок можно только осознанно, правкой ${BUDGET_REL()} в том же PR — тогда рост виден в диффе. ` +
      'Файл выше порога ошибки без исключения — разбейте его или внесите в «exceptions» с причиной. ' +
      'Разбор по файлам и порядок декомпозиции — docs/arch_decisions/adr-095-god-object-decomposition.md.',
  );
  process.exit(1);
}

console.log(`Итог: ${summary}`);
console.log('\nРазмеры файлов в пределах бюджета.');
process.exit(0);
