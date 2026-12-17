/**
 * Тесты гейта бюджета на размер AGENTS.md (`scripts/agents-md-budget.mjs`).
 *
 * Фикстуры — во временном каталоге (`os.tmpdir()`), реальный бюджет не меняется:
 * каждое дерево-фикстура получает свой `scripts/agents-md-budget.json` и прогоняется
 * через гейт с `--root <фикстура>`. Пороги в фикстурах маленькие (chain 100, lazy 50),
 * чтобы файлы оставались читаемыми в диффе теста; тест классификации (д) использует
 * настоящие пороги (chain 60000, lazy 20000), как требует постановка.
 *
 * Запуск: node --test scripts/agents-md-budget.test.mjs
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
const GATE = resolve(REPO_ROOT, 'scripts', 'agents-md-budget.mjs');
const MARKER = '<!-- agents-md:critical-end -->';

/**
 * Дерево-фикстура: `files` — { относительный путь: содержимое }. Бюджет собирается
 * из `thresholds` ({ chain, lazy }) и `criticalMarker`; либо задаётся целиком (`raw`).
 */
function makeTree({ thresholds = { chain: 100, lazy: 50 }, criticalMarker = MARKER, files = {}, raw } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synth-agents-md-budget-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const budgetPath = join(dir, 'scripts', 'agents-md-budget.json');
  writeFileSync(
    budgetPath,
    raw ?? `${JSON.stringify({ _comment: 'фикстура', thresholds, criticalMarker }, null, 2)}\n`,
  );
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return { dir, budgetPath };
}

/** Прогон гейта по дереву-фикстуре. */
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

test('(а) всё в пределах порогов — exit 0', () => {
  withTree(
    { files: { 'AGENTS.md': 'x'.repeat(80), 'sub/AGENTS.md': 'x'.repeat(30) } },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
      assert.match(out, /Размеры AGENTS\.md в пределах бюджета/u);
      assert.match(out, /просканировано файлов: 2/u);
    },
  );
});

test('(б) файл сверх порога без маркера — exit 1', () => {
  withTree({ files: { 'AGENTS.md': 'x'.repeat(150) } }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 1, out);
    assert.match(out, /Нарушения \(1\)/u);
    assert.match(out, /AGENTS\.md: 150 > 100 \[chain\] — нет маркера/u);
  });
});

test('(в) сверх порога с маркером и критической частью ≤ порога — exit 0', () => {
  const content = `${'x'.repeat(80)}${MARKER}${'y'.repeat(200)}`;
  withTree({ files: { 'AGENTS.md': content } }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 0, out);
    assert.match(out, /в пределах бюджета/u);
    assert.match(out, /сверх порога, критическая часть влезает/u);
  });
});

test('(г) сверх порога с маркером, но критическая часть > порога — exit 1', () => {
  const content = `${'x'.repeat(150)}${MARKER}tail`;
  withTree({ files: { 'AGENTS.md': content } }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 1, out);
    assert.match(out, /критическая часть 150 > порог 100 \[chain\]/u);
    assert.match(out, /часть до маркера не влезает/u);
  });
});

test('(д) вложенный файл классифицируется как lazy (порог 20000), корневой — chain', () => {
  withTree(
    {
      thresholds: { chain: 60000, lazy: 20000 },
      files: { 'AGENTS.md': 'x'.repeat(25000), 'sub/AGENTS.md': 'x'.repeat(25000) },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      // Вложенный 25000 > 20000 — нарушение по lazy; корневой 25000 ≤ 60000 — ок
      // (статус «ок» при пороге 60000 доказывает, что корневой классифицирован как chain).
      assert.equal(status, 1, out);
      assert.match(out, /sub\/AGENTS\.md: 25000 > 20000 \[lazy\]/u);
      assert.match(out, /^AGENTS\.md\s+chain\s+25000\s+\d+\s+60000\s+ок$/mu);
    },
  );
});

test('(е) исключённые каталоги не сканируются', () => {
  withTree(
    {
      files: {
        'AGENTS.md': 'x'.repeat(10),
        'node_modules/pkg/AGENTS.md': 'x'.repeat(5000),
        'dist/AGENTS.md': 'x'.repeat(5000),
        'build/AGENTS.md': 'x'.repeat(5000),
        'coverage/AGENTS.md': 'x'.repeat(5000),
        'tmp/AGENTS.md': 'x'.repeat(5000),
        'archive/AGENTS.md': 'x'.repeat(5000),
        'refs/AGENTS.md': 'x'.repeat(5000),
        'data/AGENTS.md': 'x'.repeat(5000),
        '.venv/AGENTS.md': 'x'.repeat(5000),
      },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 0, out);
      assert.match(out, /просканировано файлов: 1/u);
    },
  );
});

test('--json: машинный отчёт с обеих сторон', () => {
  withTree({ files: { 'AGENTS.md': 'x'.repeat(150) } }, ({ dir }) => {
    const failing = runGate(['--root', dir, '--json']);
    assert.equal(failing.status, 1, failing.out);
    const report = JSON.parse(failing.out);
    assert.equal(report.ok, false);
    assert.deepEqual(report.thresholds, { chain: 100, lazy: 50 });
    assert.equal(report.scanned, 1);
    assert.deepEqual(report.violations, [
      { file: 'AGENTS.md', class: 'chain', size: 150, threshold: 100, reason: 'marker-missing' },
    ]);
    assert.equal(report.files[0].status, 'превышение без маркера');
  });
});

test('--json на успешном прогоне — ok: true', () => {
  withTree({ files: { 'AGENTS.md': 'x'.repeat(50) } }, ({ dir }) => {
    const passing = runGate(['--root', dir, '--json']);
    assert.equal(passing.status, 0, passing.out);
    const report = JSON.parse(passing.out);
    assert.equal(report.ok, true);
    assert.deepEqual(report.violations, []);
  });
});

test('неизвестный ключ бюджета — exit 2 (опечатка не отключает гейт)', () => {
  withTree({ raw: `${JSON.stringify({ thresholds: { chain: 100, lazy: 50 }, criticalMarker: MARKER, extra: 1 })}\n` }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 2, out);
    assert.match(out, /неизвестный ключ «extra»/u);
  });
});

test('битый порог — exit 2', () => {
  withTree({ raw: `${JSON.stringify({ thresholds: { chain: '60000', lazy: 50 }, criticalMarker: MARKER })}\n` }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 2, out);
    assert.match(out, /thresholds → «chain» — целое ≥ 1/u);
  });
});

test('нет файла бюджета — exit 2 (гейт не выключается молча)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'synth-agents-md-budget-'));
  try {
    const { status, out } = runGate(['--root', dir]);
    assert.equal(status, 2, out);
    assert.match(out, /нет файла бюджета/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('неизвестный аргумент — exit 2 (опечатка не даёт ложно зелёного)', () => {
  withTree({ files: { 'AGENTS.md': 'x'.repeat(10) } }, ({ dir }) => {
    const { status, out } = runGate(['--root', dir, '--jsom']);
    assert.equal(status, 2, out);
    assert.match(out, /неизвестный аргумент «--jsom»/u);
  });
});

test('считаются все три имени семейства резолвера ADR-069', () => {
  withTree(
    {
      files: {
        'AGENTS.md': 'x'.repeat(20),
        'AGENTS.override.md': 'x'.repeat(200),
        'agents.md': 'x'.repeat(200),
      },
    },
    ({ dir }) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /просканировано файлов: 3/u);
      assert.match(out, /AGENTS\.override\.md: 200 > 100 \[chain\]/u);
      assert.match(out, /agents\.md: 200 > 100 \[chain\]/u);
    },
  );
});
