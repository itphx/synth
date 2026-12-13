/**
 * Тесты ратчета на размер файлов (`scripts/size-budget.mjs`).
 *
 * Фикстуры — во временном каталоге (`os.tmpdir()`), реальный бюджет не меняется:
 * каждое дерево-фикстура получает свой `scripts/size-budget.json` и прогоняется через
 * гейт с `--root <фикстура>`. Порог в фикстурах маленький (10 строк), чтобы файлы
 * оставались читаемыми в диффе теста.
 *
 * Последний тест — смоук на **реальном** дереве: бюджет обязан совпадать с фактом,
 * иначе `pnpm size` красный сразу после установки зависимостей (частый класс промаха:
 * подняли потолок в фикстуре и забыли про настоящий файл).
 *
 * Запуск: node --test scripts/size-budget.test.mjs
 *         (pnpm size:test)
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATE = resolve(REPO_ROOT, 'scripts', 'size-budget.mjs');

/** Тело файла на `lines` строк (каждая строка — `// line N`). */
function body(lines) {
  return Array.from({ length: lines }, (_, index) => `// line ${index + 1}\n`).join('');
}

/**
 * Дерево-фикстура: `files` — { относительный путь: число строк }.
 * Бюджет собирается из `budget` ({ code, tests }), порог — `threshold`,
 * порог ошибки — `errorThreshold` (по умолчанию заведомо выше фикстурных файлов,
 * чтобы старые тесты не упирались в новое правило), исключения — `exceptions`.
 */
function makeTree({
  threshold = 10,
  errorThreshold = 1000,
  budget = { code: {}, tests: {} },
  exceptions,
  files = {},
  raw,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synth-size-budget-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const budgetPath = join(dir, 'scripts', 'size-budget.json');
  writeFileSync(
    budgetPath,
    raw ??
      `${JSON.stringify(
        {
          _comment: 'фикстура',
          threshold,
          errorThreshold,
          ...budget,
          ...(exceptions ? { exceptions } : {}),
        },
        null,
        2,
      )}\n`,
  );
  for (const [path, lines] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body(lines));
  }
  return { dir, budgetPath };
}

/** Прогон гейта по дереву-фикстуре (или по умолчанию — по настоящему репозиторию). */
function runGate(args = []) {
  const result = spawnSync(process.execPath, [GATE, ...args], { encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** Выполняет задачу с фикстурой и убирает каталог. */
function withTree(options, task) {
  const tree = makeTree(options);
  try {
    return task(tree);
  } finally {
    rmSync(tree.dir, { recursive: true, force: true });
  }
}

test('файл ровно на потолке — exit 0', () => {
  withTree(
    {
      budget: { code: { 'src/big.ts': 12 }, tests: {} },
      files: { 'src/big.ts': 12 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
      assert.match(out, /в пределах бюджета/u);
      assert.doesNotMatch(out, /закрепите/u);
    },
  );
});

test('рост выше потолка — exit 1, в отчёте файл, факт, потолок, дельта и бюджет', () => {
  withTree(
    {
      budget: { code: { 'src/big.ts': 12 }, tests: {} },
      files: { 'src/big.ts': 15 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /Превышение бюджета \(1\)/u);
      assert.match(out, /src\/big\.ts: 15 > 12 \(\+3\) \[code\]/u);
      assert.match(out, /scripts\/size-budget\.json/u);
    },
  );
});

test('уменьшение — exit 0 и подсказка «закрепите» с новым значением', () => {
  withTree(
    {
      budget: { code: { 'src/big.ts': 20 }, tests: {} },
      files: { 'src/big.ts': 15 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
      assert.match(out, /Уменьшение \(1\) — закрепите/u);
      assert.match(out, /src\/big\.ts: 15 {2}\(было 20, −5\)/u);
    },
  );
});

test('новый файл выше порога вне бюджета — exit 1 (ратчет не обходится новым файлом)', () => {
  withTree(
    {
      budget: { code: {}, tests: {} },
      files: { 'src/new-god.ts': 40 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /которых нет в бюджете \(1\)/u);
      assert.match(out, /src\/new-god\.ts: 40/u);
    },
  );
});

test('файл ниже порога вне бюджета — exit 0 (ратчет не требует строк на всё дерево)', () => {
  withTree({ budget: { code: {}, tests: {} }, files: { 'src/small.ts': 9 } }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 0, out);
  });
});

test('запись бюджета без файла в дереве — exit 1 (переименование не снимает потолок)', () => {
  withTree({ budget: { code: { 'src/gone.ts': 20 }, tests: {} }, files: { 'src/other.ts': 5 } }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 1, out);
    assert.match(out, /Записи бюджета без файла в дереве \(1\)/u);
    assert.match(out, /src\/gone\.ts \(code, потолок 20\)/u);
  });
});

test('тесты считаются отдельной секцией и ратчетятся так же', () => {
  withTree(
    {
      budget: { code: {}, tests: { 'src/big.test.ts': 12 } },
      files: { 'src/big.test.ts': 13 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /src\/big\.test\.ts: 13 > 12 \(\+1\) \[tests\]/u);
    },
  );
});

test('тестовый файл в секции code — ошибка конфигурации (exit 2), а не тихий пропуск', () => {
  withTree(
    {
      budget: { code: { 'src/big.test.ts': 12 }, tests: {} },
      files: { 'src/big.test.ts': 12 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 2, out);
      assert.match(out, /перенесите строку в секцию tests/u);
    },
  );
});

test('неизвестный ключ бюджета — exit 2 (опечатка не отключает половину ратчета)', () => {
  withTree({ raw: `${JSON.stringify({ threshold: 10, code: {}, test: {} })}\n` }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 2, out);
    assert.match(out, /неизвестный ключ «test»/u);
  });
});

test('битый порог — exit 2', () => {
  withTree({ raw: `${JSON.stringify({ threshold: '800', code: {}, tests: {} })}\n` }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 2, out);
    assert.match(out, /«threshold» — целое ≥ 1/u);
  });
});

test('нет файла бюджета — exit 2 (гейт не выключается молча)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'synth-size-budget-'));
  try {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 2, out);
    assert.match(out, /нет файла бюджета/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('игнор: node_modules и dist не считаются', () => {
  withTree(
    {
      budget: { code: {}, tests: {} },
      files: { 'node_modules/pkg/index.ts': 500, 'dist/bundle.js': 500, 'src/small.ts': 3 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
    },
  );
});

test('--json: машинный отчёт с обеих сторон', () => {
  withTree(
    {
      budget: { code: { 'src/big.ts': 12 }, tests: {} },
      files: { 'src/big.ts': 14 },
    },
    ({ dir }) => {
      const failing = runGate(['--root', dir, '--json']);
      assert.equal(failing.status, 1, failing.out);
      const report = JSON.parse(failing.out);
      assert.equal(report.ok, false);
      assert.equal(report.threshold, 10);
      assert.deepEqual(report.overBudget, [
        { path: 'src/big.ts', section: 'code', fact: 14, ceiling: 12, delta: 2 },
      ]);
      assert.deepEqual(report.missing, []);
      assert.deepEqual(report.dangling, []);
    },
  );
});

test('неизвестный аргумент — exit 2 (опечатка не даёт ложно зелёного)', () => {
  withTree({ budget: { code: {}, tests: {} }, files: {} }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir, '--jsom']);
    assert.equal(status, 2, out);
    assert.match(out, /неизвестный аргумент «--jsom»/u);
  });
});

test('реальное дерево репозитория укладывается в бюджет', () => {
  const { status, out } = runGate([]);
  assert.equal(status, 0, out);
  assert.match(out, /Размеры файлов в пределах бюджета/u);
});

// ── Два уровня: предупреждение (threshold) и ошибка (errorThreshold) ────────

const REASON = 'Скелет класса: все домены вынесены, дальше — разделение класса на сервисы';

test('файл в диапазоне threshold…errorThreshold — предупреждение, exit 0', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/mid.ts': 50 }, tests: {} },
      files: { 'src/mid.ts': 50 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
      assert.match(out, /Предупреждения \(1\)/u);
      assert.match(out, /src\/mid\.ts: 50 \[code\]/u);
    },
  );
});

test('файл выше errorThreshold без исключения — exit 1', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/god.ts': 200 }, tests: {} },
      files: { 'src/god.ts': 200 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /без исключения \(1\)/u);
      assert.match(out, /src\/god\.ts: 200 \[code\] — нет записи в exceptions/u);
    },
  );
});

test('файл выше errorThreshold с исключением и причиной — exit 0', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/god.ts': 200 }, tests: {} },
      exceptions: { 'src/god.ts': { reason: REASON, ceiling: 200 } },
      files: { 'src/god.ts': 200 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
      assert.match(out, /исключений 1/u);
    },
  );
});

test('рост выше потолка исключения — exit 1 (исключение не отменяет ратчет)', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/god.ts': 200 }, tests: {} },
      exceptions: { 'src/god.ts': { reason: REASON, ceiling: 200 } },
      files: { 'src/god.ts': 210 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /потолка исключения \(1\)/u);
      assert.match(out, /src\/god\.ts: 210 > 200 \(\+10\)/u);
    },
  );
});

test('устаревшее исключение (файл уже ≤ errorThreshold) — exit 1', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/god.ts': 60 }, tests: {} },
      exceptions: { 'src/god.ts': { reason: REASON, ceiling: 60 } },
      files: { 'src/god.ts': 60 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /Устаревшие исключения \(1\)/u);
      assert.match(out, /src\/god\.ts: 60 — исключение больше не нужно/u);
    },
  );
});

test('исключение без записи в code/tests — exit 2 (исключение не заменяет ратчет)', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: {}, tests: {} },
      exceptions: { 'src/god.ts': { reason: REASON, ceiling: 200 } },
      files: { 'src/god.ts': 200 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 2, out);
      assert.match(out, /нет записи в code\/tests/u);
    },
  );
});

test('исключение без причины (или слишком короткая) — exit 2', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/god.ts': 200 }, tests: {} },
      exceptions: { 'src/god.ts': { reason: 'большой файл', ceiling: 200 } },
      files: { 'src/god.ts': 200 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 2, out);
      assert.match(out, /причина обязательна/u);
    },
  );
});

test('исключение для несуществующего файла — exit 1', () => {
  withTree(
    {
      threshold: 10,
      errorThreshold: 100,
      budget: { code: { 'src/gone.ts': 200 }, tests: {} },
      exceptions: { 'src/gone.ts': { reason: REASON, ceiling: 200 } },
      files: { 'src/other.ts': 5 },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /Исключения без файла в дереве \(1\)/u);
    },
  );
});

test('errorThreshold ≤ threshold — exit 2 (уровни не могут совпадать)', () => {
  withTree(
    { raw: `${JSON.stringify({ threshold: 100, errorThreshold: 100, code: {}, tests: {} })}\n` },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 2, out);
      assert.match(out, /«errorThreshold» — целое > threshold/u);
    },
  );
});
