/**
 * Тесты гейта `scripts/plugin-host-check.mjs`.
 *
 * Зачем: гейт закрывает класс дефекта «релиз поднял версию Synth, а диапазон `host`
 * в `synth.pack` остался старым → активация отклоняется с `plugin.host_mismatch` и
 * плагин молча исчезает». Тесты — рядом с гейтом (как `scripts/size-budget.test.mjs`),
 * чтобы правка матчера не могла тихо ослабить проверку.
 *
 * Проверяется через CLI (spawnSync): матчер диапазонов живёт внутри гейта, и
 * единственный контракт снаружи — код возврата и текст вывода. Фикстуры — во
 * временном каталоге (`os.tmpdir()`), реальное дерево не меняется: `--root <фикстура>`
 * подменяет корень, `--version` — версию Synth. Сети нет.
 *
 * Запуск: node --test scripts/plugin-host-check.test.mjs
 *         (pnpm plugins:test)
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
const GATE = resolve(REPO_ROOT, 'scripts', 'plugin-host-check.mjs');

/** Манифест плагина с заданным `host` (остальные поля — как у настоящего). */
function manifest({ name = 'synth-plugin-memory', version = '0.1.0', host } = {}) {
  const pack = { name, version, kind: 'plugin' };
  if (host !== undefined) pack.host = host;
  return `${JSON.stringify(pack, null, 2)}\n`;
}

/** package.json пакета рядом с манифестом (сверяется version). */
function packageJson(version) {
  return `${JSON.stringify({ name: '@itphx/synth-plugin-x', version }, null, 2)}\n`;
}

/**
 * Дерево-фикстура: `files` — { относительный путь: содержимое }. Версию Synth
 * можно задать файлом `packages/synth/package.json` (`version`), иначе тесты
 * передают `--version`.
 */
function makeTree({ files = {}, version = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'synth-plugin-host-'));
  const all = version
    ? { ...files, [join('packages', 'synth', 'package.json')]: `${JSON.stringify({ name: '@itphx/synth', version }, null, 2)}\n` }
    : files;
  for (const [path, content] of Object.entries(all)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** Прогон гейта: `{ status, out }` (stdout и stderr склеены — важно для текстов ошибок). */
function runGate(args) {
  const result = spawnSync(process.execPath, [GATE, ...args], { encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** Выполняет задачу с деревом-фикстурой и убирает каталог. */
function withTree(options, fn) {
  const dir = makeTree(options);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Один манифест `packages/plugin-x/synth.pack` с диапазоном `host`, версия Synth
 * задаётся `--version`. Возвращает итог прогона.
 */
function checkRange(range, version) {
  return withTree({ files: { 'packages/plugin-x/synth.pack': manifest({ host: range }) } }, (dir) =>
    runGate(['--root', dir, '--version', version]),
  );
}

// ── Диапазон из инцидента: >=0.12.0 <0.15.0 ────────────────────────────────

const WIDE = '>=0.12.0 <0.15.0';

test('0.14.1 удовлетворяет >=0.12.0 <0.15.0 (версия инцидента на test)', () => {
  const { status, out } = checkRange(WIDE, '0.14.1');
  assert.equal(status, 0, out);
  assert.match(out, /ok packages\/plugin-x\/synth\.pack: host ">=0\.12\.0 <0\.15\.0" ⊇ версия 0\.14\.1/);
});

test('0.14.0 удовлетворяет >=0.12.0 <0.15.0 (нижняя часть минора)', () => {
  assert.equal(checkRange(WIDE, '0.14.0').status, 0);
});

test('0.12.0 удовлетворяет >=0.12.0 <0.15.0 (граница включительна)', () => {
  assert.equal(checkRange(WIDE, '0.12.0').status, 0);
});

test('0.14.99 удовлетворяет >=0.12.0 <0.15.0', () => {
  assert.equal(checkRange(WIDE, '0.14.99').status, 0);
});

test('0.15.0 НЕ удовлетворяет >=0.12.0 <0.15.0 (верхняя граница исключительна)', () => {
  const { status, out } = checkRange(WIDE, '0.15.0');
  assert.equal(status, 1, out);
  assert.match(out, /FAIL packages\/plugin-x\/synth\.pack: host ">=0\.12\.0 <0\.15\.0" не покрывает версию Synth 0\.15\.0/);
  assert.match(out, /plugin\.host_mismatch/);
});

test('0.11.9 НЕ удовлетворяет >=0.12.0 <0.15.0 (ниже нижней границы)', () => {
  const { status, out } = checkRange(WIDE, '0.11.9');
  assert.equal(status, 1, out);
  assert.match(out, /не покрывает версию Synth 0\.11\.9/);
});

test('старый диапазон из инцидента (>=0.12.0 <0.14.0) не покрывает 0.14.1 — воспроизведение plugin.host_mismatch', () => {
  const { status, out } = checkRange('>=0.12.0 <0.14.0', '0.14.1');
  assert.equal(status, 1, out);
  assert.match(out, /поднимите диапазон в synth\.pack/);
});

// ── Prerelease: стандартная семвер-семантика ───────────────────────────────

const BETA = '0.14.1-beta.20261213035351.4d614d72';

test('prerelease 0.14.1-beta… удовлетворяет >=0.12.0 <0.15.0', () => {
  const { status, out } = checkRange(WIDE, BETA);
  assert.equal(status, 0, out);
  assert.match(out, /⊇ версия 0\.14\.1-beta\.20261213035351\.4d614d72/);
});

test('prerelease 0.14.1-beta… МЕНЬШЕ 0.14.1 → не удовлетворяет >=0.14.1', () => {
  const { status, out } = checkRange('>=0.14.1', BETA);
  assert.equal(status, 1, out);
  assert.match(out, /не покрывает версию Synth 0\.14\.1-beta/);
});

test('prerelease 0.14.1-beta… удовлетворяет >=0.14.1-beta (равная граница)', () => {
  assert.equal(checkRange('>=0.14.1-beta', BETA).status, 0);
});

test('релиз 0.14.1 больше своей prerelease → удовлетворяет >=0.14.1', () => {
  assert.equal(checkRange('>=0.14.1', '0.14.1').status, 0);
});

test('prerelease сравнивается числово: beta.2 < beta.10', () => {
  assert.equal(checkRange('>0.14.1-beta.2', '0.14.1-beta.10').status, 0);
});

// ── ^ и ~ ──────────────────────────────────────────────────────────────────

test('^1 разбирается: 1.5.0 покрыт, 2.0.0 — нет', () => {
  assert.equal(checkRange('^1', '1.5.0').status, 0);
  assert.equal(checkRange('^1', '2.0.0').status, 1);
  assert.equal(checkRange('^1', '0.9.0').status, 1);
});

test('~0.14.0 разбирается: 0.14.7 покрыт, 0.15.0 — нет', () => {
  assert.equal(checkRange('~0.14.0', '0.14.7').status, 0);
  assert.equal(checkRange('~0.14.0', '0.15.0').status, 1);
  assert.equal(checkRange('~0.14.0', '0.13.9').status, 1);
});

test('^0.14 фиксирует минор (как в shared): 0.14.5 покрыт, 0.15.0 — нет', () => {
  assert.equal(checkRange('^0.14', '0.14.5').status, 0);
  assert.equal(checkRange('^0.14', '0.15.0').status, 1);
});

test('голая версия = точное совпадение', () => {
  assert.equal(checkRange('0.14.1', '0.14.1').status, 0);
  assert.equal(checkRange('0.14.1', '0.14.2').status, 1);
  assert.equal(checkRange('=0.14.1', '0.14.1').status, 0);
});

test('wildcard 0.14.x (грамматика packHostSchema) покрывает 0.14.3', () => {
  assert.equal(checkRange('0.14.x', '0.14.3').status, 0);
  assert.equal(checkRange('0.14.x', '0.15.0').status, 1);
});

// ── Мусорный диапазон — ошибка гейта, а не «молча ок» ──────────────────────

test('мусорный диапазон ">=abc" — ошибка гейта с понятным текстом', () => {
  const { status, out } = checkRange('>=abc', '0.14.1');
  assert.equal(status, 1, out);
  assert.match(out, /неподдерживаемый синтаксис диапазона: «>=abc»/);
});

test('дизъюнкция "||" не поддерживается — ошибка гейта', () => {
  const { status, out } = checkRange('>=0.12.0 || >=0.14.0', '0.14.1');
  assert.equal(status, 1, out);
  assert.match(out, /неподдерживаемый синтаксис диапазона: «\|\|»/);
});

test('пустая строка host — ошибка гейта', () => {
  const { status, out } = checkRange('   ', '0.14.1');
  assert.equal(status, 1, out);
  assert.match(out, /поле host должно быть непустой строкой-диапазоном|диапазон пуст/);
});

// ── Манифесты: пропуск без host, битый JSON, пустой набор ──────────────────

test('манифест без host пропускается: диапазон не обязателен (exit 0)', () => {
  withTree({ files: { 'packages/plugin-x/synth.pack': manifest() } }, (dir) => {
    const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
    assert.equal(status, 0, out);
    assert.match(out, /skip packages\/plugin-x\/synth\.pack: поле host не задано/);
  });
});

test('битый JSON манифеста — fail (непрочитанный манифест не считается совместимым)', () => {
  withTree({ files: { 'packages/plugin-x/synth.pack': '{ "host": ' } }, (dir) => {
    const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
    assert.equal(status, 1, out);
    assert.match(out, /манифест не читается как JSON/);
  });
});

test('пустой in-tree набор — не ошибка (гейт ради плагинов, не наоборот)', () => {
  withTree({ files: {} }, (dir) => {
    const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
    assert.equal(status, 0, out);
  });
});

test('результат стейджинга тоже проверяется: docker/plugins/*/synth.pack виден гейту', () => {
  withTree(
    {
      files: {
        'packages/plugin-x/synth.pack': manifest({ host: WIDE }),
        'docker/plugins/synth-plugin-memory/synth.pack': manifest({ host: '>=0.12.0 <0.14.0' }),
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
      assert.equal(status, 1, out);
      assert.match(out, /FAIL docker\/plugins\/synth-plugin-memory\/synth\.pack/);
      assert.match(out, /ok packages\/plugin-x\/synth\.pack/);
    },
  );
});

test('docker/deploy-plugins/*/synth.pack тоже в наборе проверки', () => {
  withTree({ files: { 'docker/deploy-plugins/p/synth.pack': manifest({ host: WIDE }) } }, (dir) => {
    const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
    assert.equal(status, 0, out);
    assert.match(out, /ok docker\/deploy-plugins\/p\/synth\.pack/);
  });
});

test('--packages-only игнорирует устаревшую раскладку (иначе стейджинг блокировал бы сам себя)', () => {
  withTree(
    {
      files: {
        'packages/plugin-x/synth.pack': manifest({ host: WIDE }),
        // Прошлая раскладка: заведомо устаревшая — её и пересобирает стейджинг.
        'docker/plugins/synth-plugin-memory/synth.pack': manifest({ host: '>=0.12.0 <0.14.0' }),
      },
    },
    (dir) => {
      const all = runGate(['--root', dir, '--version', '0.14.1']);
      assert.equal(all.status, 1, all.out);
      const packagesOnly = runGate(['--root', dir, '--version', '0.14.1', '--packages-only']);
      assert.equal(packagesOnly.status, 0, packagesOnly.out);
      assert.doesNotMatch(packagesOnly.out, /docker\/plugins/);
    },
  );
});

// ── Версия: источники и `--json` ───────────────────────────────────────────

test('без --version версия берётся из packages/synth/package.json фикстуры', () => {
  withTree(
    {
      version: '0.15.0',
      files: { 'packages/plugin-x/synth.pack': manifest({ host: WIDE }) },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir]);
      assert.equal(status, 1, out);
      assert.match(out, /не покрывает версию Synth 0\.15\.0/);
      assert.match(out, /packages\/synth\/package\.json/);
    },
  );
});

test('--version имеет приоритет над package.json', () => {
  withTree(
    {
      version: '0.15.0',
      files: { 'packages/plugin-x/synth.pack': manifest({ host: WIDE }) },
    },
    (dir) => {
      assert.equal(runGate(['--root', dir, '--version', '0.14.1']).status, 0);
    },
  );
});

test('ведущий v в --version допускается', () => {
  assert.equal(checkRange(WIDE, 'v0.14.1').status, 0);
});

test('--ref refs/tags/vX.Y.Z учитывается (как у readme-version-check)', () => {
  withTree(
    { version: '0.15.0', files: { 'packages/plugin-x/synth.pack': manifest({ host: WIDE }) } },
    (dir) => {
      assert.equal(runGate(['--root', dir, '--ref', 'refs/tags/v0.14.1']).status, 0);
      // refs/heads/* игнорируется → версия из package.json (0.15.0) → fail.
      assert.equal(runGate(['--root', dir, '--ref', 'refs/heads/main']).status, 1);
    },
  );
});

test('--json отдаёт машинный результат (ok, версия, статусы манифестов)', () => {
  withTree(
    {
      files: {
        'packages/plugin-ok/synth.pack': manifest({ name: 'a', host: WIDE }),
        'packages/plugin-bad/synth.pack': manifest({ name: 'b', host: '>=0.12.0 <0.14.0' }),
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1', '--json']);
      assert.equal(status, 1, out);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.version, '0.14.1');
      assert.deepEqual(
        parsed.manifests.map((item) => [item.path, item.status]),
        [
          ['packages/plugin-bad/synth.pack', 'fail'],
          ['packages/plugin-ok/synth.pack', 'ok'],
        ],
      );
    },
  );
});

test('неизвестный аргумент — exit 2 (опечатка не должна давать ложный зелёный)', () => {
  const { status, out } = runGate(['--jsom']);
  assert.equal(status, 2, out);
  assert.match(out, /неизвестный аргумент «--jsom»/);
});

// ── Смоук на реальном дереве ───────────────────────────────────────────────

test('реальное дерево: манифест плагина памяти покрывает версию packages/synth/package.json', () => {
  // Защита от «починили гейт, но забыли поднять диапазон у настоящего плагина».
  // Смотрим только in-tree манифесты пакетов: `docker/plugins/**` — легаси-раскладка
  // (вне git) и в чужом рабочем дереве может отставать.
  const { out } = runGate([]);
  const packageFailures = out.split('\n').filter((line) => line.startsWith('FAIL packages/'));
  assert.deepEqual(packageFailures, [], `in-tree манифесты обязаны покрывать версию Synth:\n${out}`);
  // Проверка была не вхолостую: плагин памяти реально найден и прочитан.
  // Верхняя граница опциональна: у in-tree плагина она намеренно не ставится.
  assert.match(
    out,
    /ok packages\/plugin-memory\/synth\.pack: host ">=\d+\.\d+\.\d+(?: <\d+\.\d+\.\d+)?" ⊇ версия \d+\.\d+\.\d+/,
  );
});

// ── Принятая политика in-tree плагина: открытая верхняя граница ──────────
//
// Решение владельца (2026-12-13): у in-tree плагина верхняя граница НЕ ставится —
// совместимость держат `contracts`, а закрытый минор-диапазон требует ручного подъёма
// на каждом релизе, и один пропущенный PR снова гасит плагин (так было на 0.14).
const OPEN = '>=0.12.0';

test('открытый диапазон (>=0.12.0) покрывает текущую версию', () => {
  const { status, out } = checkRange(OPEN, '0.14.1');
  assert.equal(status, 0, out);
  assert.match(out, /ok packages\/plugin-x\/synth\.pack: host ">=0\.12\.0" ⊇ версия 0\.14\.1/);
});

test('открытый диапазон покрывает будущие миноры — ручного подъёма не требует', () => {
  assert.equal(checkRange(OPEN, '0.15.0').status, 0);
  assert.equal(checkRange(OPEN, '0.99.7').status, 0);
  assert.equal(checkRange(OPEN, '1.0.0').status, 0);
});

test('открытый диапазон всё равно отсекает версии ниже нижней границы', () => {
  const { status, out } = checkRange(OPEN, '0.11.9');
  assert.equal(status, 1, out);
  assert.match(out, /не покрывает версию Synth 0\.11\.9/);
});

test('манифест плагина памяти держит открытый диапазон (политика зафиксирована)', () => {
  const { out } = runGate([]);
  assert.match(out, /ok packages\/plugin-memory\/synth\.pack: host ">=0\.14\.3" ⊇ версия/);
});

// ── Синхронность версий synth.pack ↔ package.json (ADR-160) ─────────────────

test('версия synth.pack совпадает с соседним package.json — ok', () => {
  withTree(
    {
      files: {
        'packages/plugin-v/synth.pack': manifest({ name: 'plugin-v', version: '0.2.0', host: WIDE }),
        'packages/plugin-v/package.json': packageJson('0.2.0'),
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1', '--json']);
      assert.equal(status, 0, out);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, true);
      assert.deepEqual(
        parsed.manifests.map((item) => [item.path, item.status, item.code]),
        [['packages/plugin-v/synth.pack', 'ok', undefined]],
      );
    },
  );
});

test('расхождение версий synth.pack и package.json — version_mismatch (exit 1)', () => {
  withTree(
    {
      files: {
        'packages/plugin-v/synth.pack': manifest({ name: 'plugin-v', version: '0.2.0', host: WIDE }),
        'packages/plugin-v/package.json': packageJson('0.1.0'),
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1', '--json']);
      assert.equal(status, 1, out);
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.manifests[0].status, 'fail');
      assert.equal(parsed.manifests[0].code, 'version_mismatch');
      assert.match(parsed.manifests[0].error, /0\.2\.0/);
      assert.match(parsed.manifests[0].error, /0\.1\.0/);
    },
  );
});

test('version_mismatch ловится и без поля host в манифесте', () => {
  withTree(
    {
      files: {
        'packages/plugin-v/synth.pack': manifest({ name: 'plugin-v', version: '0.2.0' }),
        'packages/plugin-v/package.json': packageJson('0.1.0'),
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
      assert.equal(status, 1, out);
      assert.match(out, /FAIL packages\/plugin-v\/synth\.pack: version_mismatch/);
      assert.match(out, /version_mismatch — версия synth\.pack обязана совпадать с package\.json/);
    },
  );
});

test('синхронный package.json при отсутствии host — skip по host-проверке', () => {
  withTree(
    {
      files: {
        'packages/plugin-v/synth.pack': manifest({ name: 'plugin-v', version: '0.2.0' }),
        'packages/plugin-v/package.json': packageJson('0.2.0'),
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
      assert.equal(status, 0, out);
      assert.match(out, /skip packages\/plugin-v\/synth\.pack: поле host не задано/);
    },
  );
});

test('битый package.json рядом с манифестом — version_mismatch (fail-closed)', () => {
  withTree(
    {
      files: {
        'packages/plugin-v/synth.pack': manifest({ name: 'plugin-v', version: '0.2.0', host: WIDE }),
        'packages/plugin-v/package.json': '{ "version": ',
      },
    },
    (dir) => {
      const { status, out } = runGate(['--root', dir, '--version', '0.14.1']);
      assert.equal(status, 1, out);
      assert.match(out, /FAIL packages\/plugin-v\/synth\.pack: version_mismatch: package\.json рядом с манифестом не читается как JSON/);
    },
  );
});
