#!/usr/bin/env node
/**
 * scripts/layers-check.mjs — гейт слоёв зависимостей между пакетами монорепозитория.
 *
 * Зачем: §«Слои зависимостей» в `AGENTS.md` рисует направление стрелок
 * (`shared ← core ← backend|ui`, `sdk`/`executor`/`storage-postgres`/`plugin-memory`/
 * `provisioner`/`synth` — от `core`/`shared`), но держалcя он только на дисциплине
 * ревью. Обратный импорт (`shared` → `core`, `ui` → `backend`) собирается и проходит
 * typecheck молча — ломается лишь архитектура, и расхождение замечают через месяцы.
 * Внутренний аудит 0.13.4 (`AUDIT-CLOSURE-01311.md`, §6, находка F29) зафиксировал:
 * гейты для инвариантов есть (`adr-check`, `docs-link-check`, `release-notes-check`,
 * `security-gate`, `warnings-gate` + census-тесты), а правил слоёв — нет. Этот скрипт
 * закрывает класс дефекта: «пакет импортирует пакет, который ему не положен».
 *
 * Кто вызывает:
 *   * CI — `.gitverse/workflows/ci.yaml`, джоба «Линтинг + Typecheck» (шаг «Слои
 *     зависимостей пакетов», рядом с гейтом предупреждений и digest-пинами);
 *   * локально — `pnpm layers`.
 *
 * Что проверяется: статические межпакетные импорты в `packages/<pkg>/src/**` —
 * `import … from '<spec>'`, `export … from '<spec>'`, `import '<spec>'`,
 * `require('<spec>')` и динамический `import('<spec>')`. Спека вида
 * `@itphx/synth-<x>` и `@itphx/synth-<x>/<subpath>` сводится к пакету `<x>`; каждый
 * импорт сверяется с матрицей `RULES` (пакет → разрешённые цели). Нарушение печатается
 * строкой `файл:строка: импорт «@itphx/synth-X» запрещён для @itphx/synth-Y
 * (разрешено: …)` и даёт exit 1.
 *
 * Правила (источник — `AGENTS.md` §«Слои зависимостей» и фактическая структура):
 *   shared            → ничего из @itphx/*
 *   core              → shared
 *   backend           → core, shared
 *   ui                → shared
 *   sdk               → shared
 *   executor          → core (peer/типы), shared
 *   storage-postgres  → core (peer), shared
 *   plugin-memory     → core, shared
 *   provisioner       → core, shared
 *   synth (CLI)       → core, shared, ui (ui — статикой через resolvePackageRoot)
 *
 * Известный цикл `storage-postgres ↔ core` (находка F26) — на уровне peer-зависимостей
 * пакетов, а **не** статических импортов: core поднимает драйвер ленивым `import()` по
 * строковой константе (`POSTGRES_DRIVER_PACKAGE`), поэтому импорта-литерала там нет и
 * матрицу он не нарушает. Гейт цикл не «лечит» и не разрешает: появится в core прямой
 * `import … from '@itphx/synth-storage-postgres'` — это будет нарушением слоя, как и любой
 * другой импорт вверх. Настоящий гейт фиксирует, что **других** нарушений нет.
 *
 * Что сканируется и что нет:
 *   * только `packages/<pkg>/src/**` с расширениями `.ts`/`.tsx` (без `dist`,
 *     `node_modules`, `coverage`);
 *   * тесты (`*.test.ts`, `*.test.tsx`, `__tests__/`) сканируются теми же правилами
 *     (нарушение слоя в тесте — тоже нарушение) и печатаются отдельным блоком отчёта;
 *   * самоимпорт (`@itphx/synth-core` внутри `core`) разрешён: он встречается в типах и
 *     динамических импортах и границу слоя не пересекает;
 *   * имена внутри комментариев (`// … from '@itphx/synth-core'`, JSDoc-примеры) не
 *     считаются импортом: строки-комментарии при разборе пропускаются;
 *   * **вне гейта** остаются глубокие относительные импорты в чужой `packages/<pkg>/src`
 *     (`../../core/src/...`) и импорт по пути в `dist` — в дереве таких нет, и это
 *     осознанно не реализовано (см. `docs/DEVELOPMENT.md`, §«Быстрый старт»);
 *   * импорт по **переменной** (`import(pkgName)`) регуляркой не виден by design — так
 *     core/тесты поднимают опциональные пакеты; проверяется только литерал.
 *
 * Использование:
 *   node scripts/layers-check.mjs          # проверка дерева
 *   node scripts/layers-check.mjs --json   # тот же результат машинно (для CI/отладки)
 *   node scripts/layers-check.mjs --help
 *   pnpm layers
 *
 * Коды возврата: 0 — нарушений нет, 1 — есть нарушения слоёв (список + сводка),
 *                2 — ошибка запуска/конфигурации (нет `packages/`, пакет не описан
 *                в матрице `RULES`, матрица ссылается на отсутствующий пакет, битый
 *                `package.json`).
 *
 * Зависимостей нет: только `node:*` (инвариант 12 — новые зависимости, включая
 * `dependency-cruiser`, добавляются лишь с разрешения владельца).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Корень репозитория — от расположения скрипта (`scripts/..`), а не от cwd.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = resolve(ROOT, 'packages');

/** Скоуп воркспейса: межпакетные импорты проверяются только внутри него. */
const SCOPE = '@itphx';
/** Расширения сканируемых файлов (только исходники пакетов). */
const SCAN_EXTENSIONS = ['.ts', '.tsx'];
/** Каталоги, в которые не спускаемся при обходе `src`. */
const PRUNE_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git']);

// ── Матрица слоёв (единственный источник правил) ────────────────────────────
/**
 * Пакет → разрешённые цели (`allowed`). Всё остальное из `@itphx/*` — нарушение.
 * Самоимпорт разрешён всем и в матрице не перечисляется.
 *
 * Источник — `AGENTS.md` §«Слои зависимостей» (стрелки `shared ← core ← backend|ui`).
 * Пометки в `note` — почему конкретная цель разрешена (peer-зависимость, статика CLI),
 * чтобы матрица читалась целиком и правилась в одном месте, а не в `if`-ах по коду.
 */
const RULES = {
  '@itphx/synth-shared': {
    allowed: [],
    note: 'базовый слой: контракты и межупаковочная инфраструктура, @itphx/* не импортирует',
  },
  '@itphx/synth-core': {
    allowed: ['@itphx/synth-shared'],
    note:
      'опциональные пакеты (executor, storage-postgres) поднимаются ленивым import() ' +
      'по строковой константе — литерала в дереве нет, поэтому импортов-нарушений не даёт',
  },
  '@itphx/synth-backend': {
    allowed: ['@itphx/synth-core', '@itphx/synth-shared'],
    note: 'API Hub монтирует core-фабрики роутов и добавляет RBAC/rate-limit',
  },
  '@itphx/synth-ui': {
    allowed: ['@itphx/synth-shared'],
    note: 'SPA работает с backend только по HTTP (EventHub + TransportClient), не импортом',
  },
  '@itphx/synth-sdk': {
    allowed: ['@itphx/synth-shared'],
    note: 'самостоятельный клиент публичного API (ADR-052)',
  },
  '@itphx/synth-executor': {
    allowed: ['@itphx/synth-core', '@itphx/synth-shared'],
    note: 'core — peerDependency (типы контракта исполнения, ADR-077)',
  },
  '@itphx/synth-storage-postgres': {
    allowed: ['@itphx/synth-core', '@itphx/synth-shared'],
    note:
      'core — peerDependency (порты слоя хранения); цикл core ↔ storage-postgres известен ' +
      '(находка F26) и живёт на уровне peer-зависимостей, не статических импортов',
  },
  '@itphx/synth-plugin-memory': {
    allowed: ['@itphx/synth-core', '@itphx/synth-shared'],
    note: 'приватный плагин памяти через фасад core (ADR-107/122)',
  },
  '@itphx/synth-provisioner': {
    allowed: ['@itphx/synth-core', '@itphx/synth-shared'],
    note: 'приватный provisioner пулов исполнения (ADR-135)',
  },
  '@itphx/synth': {
    allowed: ['@itphx/synth-core', '@itphx/synth-shared', '@itphx/synth-ui'],
    note:
      'ui — статика: пакет резолвится через resolvePackageRoot, а не импортируется; ' +
      'цель добавлена, чтобы правило не расходилось с package.json',
  },
};

// ── CLI ─────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`layers — гейт слоёв зависимостей между пакетами Synth

Использование:
  node scripts/layers-check.mjs          # проверка дерева packages/*/src
  node scripts/layers-check.mjs --json   # результат машинно (JSON в stdout)
  node scripts/layers-check.mjs --help

Проверяет статические межпакетные импорты (@itphx/synth-<x> и подпути) в
packages/<pkg>/src/**/*.ts, *.tsx и сверяет их с матрицей RULES:
  shared → ничего; core → shared; backend → core, shared; ui → shared;
  sdk → shared; executor/storage-postgres/plugin-memory/provisioner → core, shared;
  synth (CLI) → core, shared, ui.
Самоимпорт разрешён, импорт по переменной (import(pkgName)) не проверяется.
Тесты сканируются теми же правилами и печатаются отдельным блоком.

Коды возврата: 0 — нарушений нет; 1 — есть нарушения слоёв;
2 — ошибка запуска/конфигурации (нет packages/, пакет не описан в матрице).
Подробности — AGENTS.md §«Слои зависимостей», docs/DEVELOPMENT.md §«Быстрый старт».`);
  process.exit(0);
}

const unknownArgs = argv.filter((arg) => arg !== '--json');
if (unknownArgs.length) {
  console.error(`layers: ОШИБКА: неизвестный аргумент «${unknownArgs[0]}» (см. --help)`);
  process.exit(2);
}

const JSON_MODE = argv.includes('--json');

// ── Утилиты ─────────────────────────────────────────────────────────────────

const rel = (path) => relative(ROOT, path).split(sep).join('/') || '.';

const fail = (message) => {
  if (JSON_MODE) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
  } else {
    console.error(`layers: ОШИБКА: ${message}`);
  }
  process.exit(2);
};

/** Имя пакета из спеки: `@itphx/synth-core/server/x.js` → `@itphx/synth-core`. */
function packageOf(spec) {
  const parts = spec.split('/');
  if (parts.length < 2 || parts[0] !== SCOPE) return null;
  return `${parts[0]}/${parts[1]}`;
}

/** Рекурсивный сбор файлов `.ts`/`.tsx` (служебные каталоги не спускаем). */
function collectFiles(dir, out) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (PRUNE_DIRS.has(entry.name)) continue;
      collectFiles(full, out);
      continue;
    }
    if (SCAN_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

/** Тест ли это: `*.test.ts(x)`, `*.spec.ts(x)` или файл внутри `__tests__/`. */
function isTestFile(path) {
  const normalized = rel(path);
  return /\.(test|spec)\.tsx?$/.test(normalized) || normalized.split('/').includes('__tests__');
}

/**
 * Формы импорта, которые ищем. Порядок и состав — по спеке задачи:
 * `import … from`/`export … from`, side-effect `import '…'`, `require('…')`,
 * динамический и inline-типовой `import('…')`. TS-парсер не нужен: соседние гейты
 * (`adr-check`, `docs-link-check`) разбирают текст регулярками.
 */
const IMPORT_PATTERNS = [
  { id: 'from', re: /\bfrom\s*(['"])([^'"\n]+)\1/g },
  { id: 'import', re: /(?:^|[^\w$.])import\s*(['"])([^'"\n]+)\1/g },
  { id: 'require', re: /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g },
  { id: 'dynamic-import', re: /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g },
];

/** Смещения начала строк — чтобы печатать `файл:строка` без второго прохода. */
function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** 1-based номер строки по смещению (бинарный поиск по началам строк). */
function lineAt(starts, index) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (starts[mid] <= index) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

/** Строка целиком по номеру (1-based). */
function lineText(text, starts, line) {
  const start = starts[line - 1];
  const end = line < starts.length ? starts[line] - 1 : text.length;
  return text.slice(start, end);
}

/**
 * Строка-комментарий? Разбор без парсера, поэтому строки `//`, `/*`, `*` и `*\/`
 * пропускаются: упоминание пакета в JSDoc-примере (`// … from '@itphx/synth-core'`)
 * импортом не является и нарушением слоя быть не может.
 */
const isCommentLine = (line) => {
  const trimmed = line.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('*/')
  );
};

// ── Обнаружение пакетов ─────────────────────────────────────────────────────

if (!existsSync(PACKAGES_DIR)) fail(`нет каталога пакетов ${rel(PACKAGES_DIR)}`);

/** Пакеты воркспейса: каталог `packages/*` + `package.json` с именем внутри скоупа. */
function discoverPackages() {
  const found = [];
  for (const entry of readdirSync(PACKAGES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(PACKAGES_DIR, entry.name);
    const manifestPath = join(dir, 'package.json');
    // `packages/tmp` и прочие служебные каталоги — не пакеты, пропускаем молча.
    if (!existsSync(manifestPath)) continue;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      fail(`${rel(manifestPath)} не читается как JSON: ${error.message}`);
    }
    const name = typeof manifest.name === 'string' ? manifest.name : '';
    if (!name.startsWith(`${SCOPE}/`)) continue;
    const srcDir = join(dir, 'src');
    found.push({ name, dir, files: collectFiles(srcDir, []) });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

const packages = discoverPackages();
if (!packages.length) fail(`в ${rel(PACKAGES_DIR)} не найдено ни одного пакета ${SCOPE}/*`);

// Конфигурация обязана совпадать с деревом: иначе гейт молча теряет покрытие.
const onDisk = new Set(packages.map((pkg) => pkg.name));
for (const pkg of packages) {
  if (!RULES[pkg.name]) {
    fail(
      `пакет ${pkg.name} не описан в матрице слоёв — добавьте правило в RULES ` +
        '(scripts/layers-check.mjs) и в AGENTS.md §«Слои зависимостей»',
    );
  }
}
for (const name of Object.keys(RULES)) {
  if (!onDisk.has(name)) {
    fail(`матрица RULES описывает ${name}, но такого пакета нет в packages/ — правило устарело`);
  }
}

// ── Проверка импортов ───────────────────────────────────────────────────────

/** Итоги по пакетам (для сводки и `--json`). */
const stats = [];
/** Нарушения: `area` = code/test — отчёт печатается двумя блоками. */
const violations = [];
let totalFiles = 0;
let totalImports = 0;

for (const pkg of packages) {
  const rule = RULES[pkg.name];
  const allowed = new Set(rule.allowed);
  const targets = new Map();

  for (const file of pkg.files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      fail(`${rel(file)} не читается: ${error.message}`);
    }
    const starts = lineStarts(text);
    totalFiles += 1;

    for (const pattern of IMPORT_PATTERNS) {
      pattern.re.lastIndex = 0;
      let match;
      while ((match = pattern.re.exec(text)) !== null) {
        const spec = match[2];
        const target = packageOf(spec);
        if (!target) continue; // относительные и внешние пакеты — не наша граница

        const line = lineAt(starts, match.index);
        if (isCommentLine(lineText(text, starts, line))) continue;

        totalImports += 1;
        targets.set(target, (targets.get(target) ?? 0) + 1);

        if (target === pkg.name) continue; // самоимпорт разрешён (типы, динамика)
        if (allowed.has(target)) continue;

        violations.push({
          area: isTestFile(file) ? 'test' : 'code',
          file: rel(file),
          line,
          spec,
          target,
          from: pkg.name,
          allowed: rule.allowed,
          kind: RULES[target] ? 'forbidden' : 'unknown-target',
        });
      }
    }
  }

  stats.push({
    name: pkg.name,
    dir: rel(pkg.dir),
    files: pkg.files.length,
    imports: [...targets.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([target, count]) => ({ target, count })),
    allowed: rule.allowed,
  });
}

/** Текстовая форма нарушения — одна строка на нарушение (спека отчёта). */
function describe(violation, withArea = false) {
  const where = `${violation.file}:${violation.line}`;
  const list = violation.allowed.length ? violation.allowed.join(', ') : 'ничего из @itphx/*';
  const reason =
    violation.kind === 'unknown-target'
      ? `импорт «${violation.spec}» запрещён для ${violation.from}: пакет ${violation.target} не описан в матрице слоёв`
      : `импорт «${violation.spec}» запрещён для ${violation.from} (разрешено: ${list})`;
  return `${where}: ${reason}${withArea ? ` [${violation.area === 'test' ? 'тест' : 'код'}]` : ''}`;
}

const codeViolations = violations.filter((v) => v.area === 'code');
const testViolations = violations.filter((v) => v.area === 'test');
const ok = violations.length === 0;

// ── Отчёт ───────────────────────────────────────────────────────────────────

if (JSON_MODE) {
  process.stdout.write(
    `${JSON.stringify(
      {
        ok,
        packages: stats,
        totals: {
          packages: packages.length,
          files: totalFiles,
          imports: totalImports,
          violations: violations.length,
          codeViolations: codeViolations.length,
          testViolations: testViolations.length,
        },
        violations,
        note:
          'цикл core ↔ @itphx/synth-storage-postgres (F26) — на уровне peer-зависимостей, ' +
          'в статических импортах его нет: драйвер поднимается import() по строковой константе',
      },
      null,
      2,
    )}\n`,
  );
  process.exit(ok ? 0 : 1);
}

console.log('=== Гейт слоёв зависимостей (scripts/layers-check.mjs) ===');
console.log(
  `Пакетов: ${packages.length}; файлов .ts/.tsx: ${totalFiles}; импортов ${SCOPE}/*: ${totalImports}\n`,
);

if (codeViolations.length) {
  console.error(`Нарушения слоёв (${codeViolations.length}):`);
  for (const violation of codeViolations) console.error(`  ${describe(violation)}`);
  console.error('');
}

if (testViolations.length) {
  console.error(`Нарушения слоёв в тестах (${testViolations.length}):`);
  for (const violation of testViolations) console.error(`  ${describe(violation)}`);
  console.error('');
}

console.log(
  `Итог: пакетов просканировано ${packages.length}, файлов ${totalFiles}, ` +
    `импортов ${SCOPE}/* ${totalImports}, нарушений ${violations.length}` +
    (violations.length ? ` (код: ${codeViolations.length}, тесты: ${testViolations.length})` : ''),
);
console.log(
  'Примечание: цикл core ↔ @itphx/synth-storage-postgres (F26) живёт на уровне ' +
    'peer-зависимостей — в статических импортах его нет (ленивый import() по строковой константе).',
);

if (!ok) {
  console.error(
    '\nЧто делать: убрать импорт вверх по слоям (перенести тип/контракт в shared, ' +
      'вызвать через HTTP или через фасад), а не расширять матрицу RULES. ' +
      'Правила — AGENTS.md §«Слои зависимостей».',
  );
  process.exit(1);
}

console.log('\nСлои в порядке: нарушений нет.');
process.exit(0);
