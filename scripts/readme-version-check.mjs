#!/usr/bin/env node
/**
 * scripts/readme-version-check.mjs — версия в шапке README совпадает с версией продукта.
 *
 * Зачем: строка-слоган в шапке `README.md` (`*0.13.11 — стабильное ядро. …*`) и её
 * EN-пара в `README.en.md` — первое, что видит человек, и единственное место, где версия
 * продукта написана «руками». Bump версии (`release.yaml`, джоба «Bump версии») до появления
 * этого гейта правил `version.ts`/`package.json`/`Chart.yaml`, но не README — и на релизе
 * 0.13.11 README продолжал обещать 0.13.10 (находка `F1` аудита AUDIT-SYNTH-0134.md).
 * Гейт закрывает класс дефекта: «версия продукта разошлась с тем, что написано в README».
 *
 * Кто вызывает:
 *   * CI — `.gitverse/workflows/ci.yaml`, джоба «Линтинг + Typecheck» (версия из
 *     `packages/synth/package.json`, то есть проверка внутренней согласованности дерева);
 *   * release — `.gitverse/workflows/release.yaml`, джоба «CI проверки» (`--require-version`
 *     плюс версия из ref тега или из вывода bump), то есть проверка ДО публикации артефактов;
 *   * локально — `pnpm release:readme`.
 *
 * Что проверяется: в `README.md` и `README.en.md` есть строка вида
 * `*<версия> — <текст>` (звёздочкой выделенный слоган, версия в начале строки), и версия
 * в ней равна версии продукта. Формулировка текста после тире не важна — гейт привязан
 * к паттерну строки, а не к словам, поэтому правка слогана не ломает проверку.
 * Отсутствие строки — ошибка (гейт не должен «зеленеть молча»).
 *
 * Версия продукта: `--version` (приоритет, ведущий `v` допускается) → `--ref`
 * (только `refs/tags/vX.Y.Z`; `refs/heads/*` игнорируется) →
 * `packages/synth/package.json`. Ровно те же источники и тот же порядок, что у
 * `scripts/release-notes-check.mjs` — релизные гейты не должны расходиться в трактовке версии.
 * `--require-version` запрещает фоллбек на `packages/synth/package.json` (иначе exit 2):
 * в релизе версия известна точно, и молчаливая проверка чужой версии недопустима.
 *
 * Использование:
 *   node scripts/readme-version-check.mjs                        # версия из packages/synth/package.json
 *   node scripts/readme-version-check.mjs --version 0.13.11
 *   node scripts/readme-version-check.mjs --ref refs/tags/v0.13.11
 *   node scripts/readme-version-check.mjs --require-version --ref refs/tags/v0.13.11
 *   pnpm release:readme
 *
 * Коды возврата: 0 — версия в README совпадает с версией продукта, 1 — расхождение или
 * строка с версией не найдена, 2 — версия не определена или не SemVer.
 *
 * Зависимостей нет: только `node:*` (инвариант 12 — новые зависимости без разрешения
 * владельца не добавляются). Документация — docs/PUBLISHING.md, §«Версия в README».
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
// Строка-слоган: `*` + SemVer в начале строки + тире (`—`/`–`/`-`) и текст после него.
// Привязка к форме строки, а не к формулировке: текст слогана можно менять свободно.
const VERSION_LINE = /^\*[ \t]*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[ \t]+[—–-]/gm;
// Корень репозитория — от расположения скрипта (`scripts/..`), а не от cwd:
// иначе запуск из другого каталога искал бы README не там.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_JSON = resolve(ROOT, 'packages/synth/package.json');
// Пара обязательна: RU-документ с EN-версией правится вместе (AGENTS.md, §«Язык»).
const README_FILES = ['README.md', 'README.en.md'];

// --- CLI --------------------------------------------------------------------

const argv = process.argv.slice(2);
const values = new Map();
const flags = new Set();
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--help' || a === '-h') {
    flags.add('--help');
  } else if (a === '--require-version') {
    flags.add('--require-version');
  } else if (a.startsWith('--') && a.includes('=')) {
    const idx = a.indexOf('=');
    values.set(a.slice(0, idx), a.slice(idx + 1));
  } else if (a.startsWith('--')) {
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      values.set(a, argv[i + 1]);
      i += 1;
    } else {
      values.set(a, '');
    }
  } else {
    console.error(`ОШИБКА: неизвестный аргумент «${a}» (см. --help)`);
    process.exit(2);
  }
}

if (flags.has('--help')) {
  console.log(`readme-version — версия в шапке README совпадает с версией продукта

Использование:
  node scripts/readme-version-check.mjs                          # версия из packages/synth/package.json
  node scripts/readme-version-check.mjs --version <x.y.z>
  node scripts/readme-version-check.mjs --ref refs/tags/vX.Y.Z
  node scripts/readme-version-check.mjs --require-version --version <x.y.z>

Флаги:
  --version <x.y.z>   версия релиза (приоритет, ведущий «v» допускается)
  --ref <ref>         refs/tags/vX.Y.Z (refs/heads/* игнорируется)
  --require-version   запретить фоллбек на packages/synth/package.json:
                      версия обязана прийти из --version или --ref, иначе код 2

Проверяет README.md и README.en.md: строка-слоган вида «*<версия> — <текст>»
(звёздочкой выделенная строка, SemVer в начале) обязана нести версию продукта.

Коды возврата: 0 — совпадает; 1 — расхождение или строка с версией не найдена;
2 — версия не определена или не SemVer. Подробности — docs/PUBLISHING.md,
раздел «Версия в README».`);
  process.exit(0);
}

// --- Версия продукта --------------------------------------------------------

/** Нормализация версии: ведущий `v` допускается. */
function normalize(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^v/, '');
}

function resolveVersion({ requireVersion = false } = {}) {
  const explicit = normalize(values.get('--version'));
  if (explicit) {
    if (!SEMVER.test(explicit)) {
      return { version: null, source: '--version', error: `не SemVer-версия: «${explicit}»` };
    }
    return { version: explicit, source: '--version' };
  }

  const ref = String(values.get('--ref') ?? '').trim();
  if (ref) {
    const m = /^refs\/tags\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(ref);
    if (m) return { version: m[1], source: `--ref (${ref})` };
    // `refs/heads/*` и прочие ref — игнорируются, версия берётся из package.json
    // (кроме --require-version: там это отказ).
  }

  if (requireVersion) {
    return {
      version: null,
      source: '—',
      error:
        'версия не определена, а --require-version запрещает фоллбек на package.json ' +
        '(передайте --version X.Y.Z или --ref refs/tags/vX.Y.Z)',
    };
  }

  if (existsSync(PACKAGE_JSON)) {
    try {
      const version = normalize(JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')).version);
      if (version) {
        if (!SEMVER.test(version)) {
          return {
            version: null,
            source: 'packages/synth/package.json',
            error: `в package.json не SemVer-версия: «${version}»`,
          };
        }
        return { version, source: 'packages/synth/package.json' };
      }
      return { version: null, source: 'packages/synth/package.json', error: 'поле version пустое' };
    } catch (err) {
      return {
        version: null,
        source: 'packages/synth/package.json',
        error: `не читается как JSON: ${err.message}`,
      };
    }
  }

  return {
    version: null,
    source: '—',
    error: 'версия не определена: передайте --version X.Y.Z или --ref refs/tags/vX.Y.Z',
  };
}

// --- Проверка README --------------------------------------------------------

/**
 * Версии из строк-слоганов файла.
 * Возвращает `{ versions, error }`: `versions` — уникальные найденные версии в порядке
 * появления, `error` — причина, по которой строку найти не удалось.
 */
function readmeVersions(rel) {
  const path = resolve(ROOT, rel);
  if (!existsSync(path)) return { versions: [], error: `файл отсутствует (${rel})` };

  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    return { versions: [], error: `не удалось прочитать (${rel}): ${err.message}` };
  }
  if (!text.trim()) return { versions: [], error: `файл пуст (${rel})` };

  const versions = [];
  VERSION_LINE.lastIndex = 0;
  let m;
  while ((m = VERSION_LINE.exec(text)) !== null) {
    if (!versions.includes(m[1])) versions.push(m[1]);
  }
  if (versions.length === 0) {
    return {
      versions,
      error:
        `не найдена строка с версией вида «*<версия> — …» (${rel}); ` +
        'ожидается звёздочкой выделенный слоган с SemVer в начале строки',
    };
  }
  if (versions.length > 1) {
    return {
      versions,
      error:
        `несколько строк-слоганов с разными версиями: ${versions.join(', ')} (${rel}); ` +
        'версия продукта должна быть в шапке одна',
    };
  }
  return { versions, error: null };
}

const resolved = resolveVersion({ requireVersion: flags.has('--require-version') });
if (!resolved.version) {
  console.error(`ОШИБКА: ${resolved.error}; источник: ${resolved.source}`);
  console.error('Подсказка: docs/PUBLISHING.md, §«Версия в README».');
  process.exit(2);
}
const version = resolved.version;

console.log('=== Версия в README (scripts/readme-version-check.mjs) ===');
console.log(`Версия продукта: ${version} (источник: ${resolved.source})`);

const problems = [];
for (const rel of README_FILES) {
  const { versions, error } = readmeVersions(rel);
  if (error) {
    problems.push(`${rel}: ${error}; ожидалась версия ${version}`);
    continue;
  }
  const actual = versions[0];
  if (actual !== version) {
    problems.push(
      `${rel}: указана версия ${actual}, ожидалась ${version} (версия продукта ${version})`,
    );
    continue;
  }
  console.log(`  ✓ ${rel}: ${actual}`);
}

if (problems.length) {
  console.error(`ОШИБКА: версия в README не совпадает с версией продукта ${version}:`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  console.error(
    'Шапка README — единственное место, где версия продукта написана руками: ' +
      'bump версии (release.yaml, «Bump версии») обязан править строку-слоган в README.md ' +
      'и README.en.md вместе с version.ts/package.json/Chart.yaml.',
  );
  console.error('Подсказка: docs/PUBLISHING.md, §«Версия в README».');
  process.exit(1);
}

console.log(`readme-version OK: ${version}`);
process.exit(0);
