#!/usr/bin/env node
/**
 * scripts/agents-md-budget.mjs — гейт бюджета на размер AGENTS.md (ADR-095).
 *
 * Зачем: `AGENTS.md` (корневой и пакетные) — то, что модель читает при каждом
 * ходе. Корневой файл давно перевалил за 60 000 символов, пакетные — за 20 000,
 * и это росло молча: ни один гейт про инструкции ничего не знал. Класс дефекта —
 * ровно тот, на который указала независимая оценка (раунд 4, §6): «заявленное в
 * решении и фактическое в коде расходятся молча», но теперь про документы-инструкции.
 *
 * Скрипт держит **потолок на каждый файл** семейства резолвера ADR-069
 * (`AGENTS.override.md`, `AGENTS.md`, `agents.md`) из `scripts/agents-md-budget.json`
 * и падает, если файл крупнее потолка и не помечен маркером границы.
 *
 * ## Семантика (решение владельца, 2026-12-17)
 *
 *   * `chain` — файл в корне дерева (`dirname === root`), порог 60 000 символов:
 *     это то, что читается всегда и целиком;
 *   * `lazy` — любой файл в подкаталоге, порог 20 000 символов: читается лениво
 *     (при входе в пакет), поэтому и потолок строже.
 *
 * Исключений нет: по одному порогу на класс, поднять порог можно только правкой
 * `scripts/agents-md-budget.json` в том же PR — рост виден в диффе (как у
 * `scripts/size-budget.mjs`).
 *
 * Маркер границы (`criticalMarker` в бюджете) обязателен для файлов **сверх
 * порога**: он отмечает конец критической части (то, что обязано помещаться).
 * Контракт: файл сверх порога допустим только если маркер есть И часть до
 * маркера влезает в порог — так во время оптимизации контента файл не может
 * «распухнуть целиком»: критичное обязано оставаться компактным, а хвост
 * (детали, примеры, справки) подлежит выносу в docs/.
 *
 * Правила (каждое нарушение — exit 1, все нарушения выводятся списком):
 *   1. `size > threshold` — файл сверх порога; это допустимо только при
 *      соблюдении правил 2–3, иначе — ошибка (файл, размер, порог, класс,
 *      подсказка «вынеси детали в docs/, критичное — наверх»);
 *   2. `size > threshold` и нет `criticalMarker` — ошибка (маркер обязателен);
 *   3. `size > threshold` и маркер есть, но часть **до** маркера > порога —
 *      ошибка (критическая часть не влезает);
 *   4. файл ≤ порога — ок (в отчёте «влезает»).
 *
 * Что считается и что нет:
 *   * файлы семейства `AGENTS.override.md` / `AGENTS.md` / `agents.md` (точные
 *     имена, как в резолвере ADR-069);
 *   * не спускаемся в сгенерированное и рантайм-мусор: `node_modules`, `.git`,
 *     `dist`, `build`, `coverage`, `tmp`, `archive`, `refs`, `data`, `dev-data`,
 *     `.venv`, `.playwright-mcp`, `.flatpak-builder`.
 *
 * Размер — `content.length` (символы, как в движке при чтении инструкций), не
 * байты и не строки; строки в отчёте — только справка (`wc -l`-семантика).
 *
 * Использование:
 *   node scripts/agents-md-budget.mjs                 # проверка дерева против бюджета
 *   node scripts/agents-md-budget.mjs --json          # результат машинно (JSON в stdout)
 *   node scripts/agents-md-budget.mjs --root <dir>    # другое дерево (фикстуры/другие репо)
 *   node scripts/agents-md-budget.mjs --budget <file> # другой файл бюджета
 *   node scripts/agents-md-budget.mjs --help
 *   pnpm agents:budget
 *
 * Коды возврата: 0 — всё в бюджете (или файл сверх порога, но с маркером и
 *                критической частью ≤ порога),
 *                1 — превышение порога без маркера / критическая часть > порога,
 *                2 — ошибка запуска/конфигурации (нет бюджета, битый JSON,
 *                    неизвестный ключ, неизвестный флаг).
 *
 * Зависимостей нет: только `node:*`.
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
 * где ждут машинный.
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
  console.log(`agents-md-budget — гейт бюджета на размер AGENTS.md, ADR-095

Использование:
  node scripts/agents-md-budget.mjs                 # проверка дерева против бюджета
  node scripts/agents-md-budget.mjs --json          # результат машинно (JSON в stdout)
  node scripts/agents-md-budget.mjs --root <dir>    # другое дерево (фикстуры/другие репо)
  node scripts/agents-md-budget.mjs --budget <file> # другой файл бюджета
  node scripts/agents-md-budget.mjs --help

Считаются файлы AGENTS.override.md / AGENTS.md / agents.md (резолвер ADR-069)
в дереве, кроме node_modules/.git/dist/build/coverage/tmp/archive/refs/data/
dev-data/.venv/.playwright-mcp/.flatpak-builder. Файл в корне — chain (порог
60000), в подкаталоге — lazy (порог 20000). Размер — content.length (символы).
Файл сверх порога допустим только с маркером «<!-- agents-md:critical-end -->»
и критической частью (до маркера) ≤ порога; иначе — ошибка.

Коды возврата: 0 — в бюджете; 1 — превышение без маркера / критическая часть
больше порога; 2 — ошибка запуска или конфигурации бюджета.`);
  process.exit(0);
}

const ROOT = resolve(cli.values.get('--root') ?? DEFAULT_ROOT);
const BUDGET_PATH = resolve(cli.values.get('--budget') ?? join(ROOT, 'scripts', 'agents-md-budget.json'));

if (cli.unknown.length) {
  console.error(`agents-md-budget: ОШИБКА: неизвестный аргумент «${cli.unknown[0]}» (см. --help)`);
  process.exit(2);
}

// ── Константы обхода ───────────────────────────────────────────────────────

/** Имена файлов-инструкций семейства резолвера ADR-069. */
const FAMILY = new Set(['AGENTS.override.md', 'AGENTS.md', 'agents.md']);
/** Каталоги, в которые не спускаемся (сгенерированное + рантайм-данные инстанса). */
const PRUNE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'tmp', 'archive',
  'refs', 'data', 'dev-data', '.venv', '.playwright-mcp', '.flatpak-builder',
]);

const rel = (path) => relative(ROOT, path).split(sep).join('/') || '.';

/** Ошибка запуска/конфигурации: exit 2 (иначе гейт молча перестаёт быть гейтом). */
function fail(message) {
  if (JSON_MODE) process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  else console.error(`agents-md-budget: ОШИБКА: ${message}`);
  process.exit(2);
}

// ── Бюджет ─────────────────────────────────────────────────────────────────

const BUDGET_REL = () => rel(BUDGET_PATH);

/**
 * Читает бюджет: `{ thresholds: { chain, lazy }, criticalMarker, _comment }`.
 * Неизвестный ключ верхнего уровня — ошибка конфигурации: опечатка в имени
 * секции иначе тихо отключила бы половину гейта.
 */
function loadBudget() {
  if (!existsSync(BUDGET_PATH)) {
    fail(
      `нет файла бюджета ${BUDGET_REL()} — создайте его ` +
        '(`{ "thresholds": { "chain": 60000, "lazy": 20000 }, "criticalMarker": "…" }`, см. шапку скрипта)',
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
    if (key === '_comment' || key === 'thresholds' || key === 'criticalMarker') continue;
    fail(`${BUDGET_REL()}: неизвестный ключ «${key}» — допустимы _comment, thresholds, criticalMarker`);
  }
  const thresholds = raw.thresholds;
  if (thresholds === null || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    fail(`${BUDGET_REL()}: «thresholds» — объект { "chain": <порог>, "lazy": <порог> }`);
  }
  for (const cls of ['chain', 'lazy']) {
    const value = thresholds[cls];
    if (!Number.isInteger(value) || value < 1) {
      fail(`${BUDGET_REL()}: thresholds → «${cls}» — целое ≥ 1 (порог в символах), получено ${JSON.stringify(value)}`);
    }
  }
  const criticalMarker = raw.criticalMarker;
  if (typeof criticalMarker !== 'string' || criticalMarker.length === 0) {
    fail(`${BUDGET_REL()}: «criticalMarker» — непустая строка (маркер конца критической части)`);
  }
  return { thresholds, criticalMarker };
}

const budget = loadBudget();

// ── Обход дерева ───────────────────────────────────────────────────────────

/** Число строк в семантике `wc -l`: количество символов перевода строки. */
function countLines(text) {
  let lines = 0;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  return lines;
}

/**
 * Рекурсивный сбор файлов семейства AGENTS (служебные каталоги не спускаем).
 * Нечитаемый каталог — предупреждение и пропуск, а не авария: гейт переиспользуем
 * (`--root` на чужое дерево), и там могут быть каталоги без прав (EACCES).
 */
function collectFiles(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    warnings.push(`каталог ${rel(dir)} не читается (${error.code ?? error.message}) — пропущен`);
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNE_DIRS.has(entry.name)) continue;
      collectFiles(full, out);
      continue;
    }
    if (entry.isFile() && FAMILY.has(entry.name)) out.push(full);
  }
  return out;
}

// ── Проверка ───────────────────────────────────────────────────────────────

const rows = []; // { file, class, size, lines, threshold, status }
const violations = []; // { file, class, size, threshold, reason, critical? }
const warnings = []; // нечитаемые каталоги/файлы — не авария, но видно в отчёте

for (const file of collectFiles(ROOT, [])) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    warnings.push(`файл ${rel(file)} не читается (${error.code ?? error.message}) — пропущен`);
    continue;
  }
  const size = text.length;
  const cls = dirname(file) === ROOT ? 'chain' : 'lazy';
  const threshold = budget.thresholds[cls];
  const row = { file: rel(file), class: cls, size, lines: countLines(text), threshold };

  if (size <= threshold) {
    row.status = 'ок';
  } else {
    const markerIndex = text.indexOf(budget.criticalMarker);
    if (markerIndex === -1) {
      row.status = 'превышение без маркера';
      violations.push({ file: rel(file), class: cls, size, threshold, reason: 'marker-missing' });
    } else {
      const critical = text.slice(0, markerIndex).length;
      if (critical > threshold) {
        row.status = 'критическая часть не влезает';
        violations.push({ file: rel(file), class: cls, size, critical, threshold, reason: 'critical-over' });
      } else {
        row.status = 'сверх порога, критическая часть влезает';
      }
    }
  }
  rows.push(row);
}

const ok = violations.length === 0;

rows.sort((a, b) => b.size - a.size || a.file.localeCompare(b.file));
violations.sort((a, b) => b.size - a.size || a.file.localeCompare(b.file));

// ── Отчёт ──────────────────────────────────────────────────────────────────

if (JSON_MODE) {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok,
        thresholds: budget.thresholds,
        criticalMarker: budget.criticalMarker,
        root: rel(ROOT),
        budgetPath: BUDGET_REL(),
        scanned: rows.length,
        files: rows,
        violations,
        warnings,
      },
      null,
      2,
    )}\n`,
  );
  process.exit(ok ? 0 : 1);
}

const overCount = rows.filter((r) => r.size > r.threshold).length;
console.log('=== Бюджет AGENTS.md (scripts/agents-md-budget.mjs) ===');
console.log(
  `Пороги: chain ${budget.thresholds.chain}, lazy ${budget.thresholds.lazy} символов; ` +
    `маркер «${budget.criticalMarker}»; просканировано файлов: ${rows.length}\n`,
);

// Таблица: файл, класс, символов, строк, порог, статус.
const width = { file: 6, class: 5, size: 8, lines: 5, threshold: 6, status: 6 };
for (const r of rows) {
  width.file = Math.max(width.file, r.file.length);
  width.class = Math.max(width.class, r.class.length);
  width.size = Math.max(width.size, String(r.size).length);
  width.lines = Math.max(width.lines, String(r.lines).length);
  width.threshold = Math.max(width.threshold, String(r.threshold).length);
  width.status = Math.max(width.status, r.status.length);
}
const pad = (s, w) => String(s).padEnd(w);
const header =
  `${pad('Файл', width.file)}  ${pad('Класс', width.class)}  ${pad('Символов', width.size)}  ` +
  `${pad('Строк', width.lines)}  ${pad('Порог', width.threshold)}  Статус`;
console.log(header);
console.log('-'.repeat(header.length));
for (const r of rows) {
  console.log(
    `${pad(r.file, width.file)}  ${pad(r.class, width.class)}  ${pad(r.size, width.size)}  ` +
      `${pad(r.lines, width.lines)}  ${pad(r.threshold, width.threshold)}  ${r.status}`,
  );
}
console.log('');

if (warnings.length) {
  console.error(`Пропущено нечитаемых каталогов/файлов (${warnings.length}):`);
  for (const w of warnings) console.error(`  ${w}`);
  console.error('');
}

if (violations.length) {
  console.error(
    `Нарушения (${violations.length}) — маркер «${budget.criticalMarker}» обязателен для файлов сверх порога:`,
  );
  for (const v of violations) {
    if (v.reason === 'marker-missing') {
      console.error(
        `  ${v.file}: ${v.size} > ${v.threshold} [${v.class}] — нет маркера; ` +
          'подсказка: вынеси детали в docs/, критичное — наверх',
      );
    } else {
      console.error(
        `  ${v.file}: критическая часть ${v.critical} > порог ${v.threshold} [${v.class}] ` +
          `(файл ${v.size}) — часть до маркера не влезает; подсказка: вынеси детали в docs/, критичное — наверх`,
      );
    }
  }
  console.error('');
}

const summary =
  `пороги chain ${budget.thresholds.chain}/lazy ${budget.thresholds.lazy}; файлов ${rows.length}; ` +
  `сверх порога ${overCount}; нарушений ${violations.length}`;

if (!ok) {
  console.error(`Итог: ${summary}`);
  console.error(
    '\nЧто делать: уменьшить файл (вынести детали в docs/, критичное оставить наверху) ' +
      'или добавить маркер критической части и оставить часть до маркера ≤ порога. ' +
      `Поднять порог можно только осознанно, правкой ${BUDGET_REL()} в том же PR — тогда рост виден в диффе. ` +
      'Оптимизация контента AGENTS.md — отдельная работа, здесь только гейт.',
  );
  process.exit(1);
}

console.log(`Итог: ${summary}`);
console.log('\nРазмеры AGENTS.md в пределах бюджета.');
process.exit(0);
