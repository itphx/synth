#!/usr/bin/env node
/**
 * scripts/plugin-host-check.mjs — диапазон `host` in-tree плагинов покрывает версию Synth.
 *
 * Зачем: манифест плагина (`synth.pack`) объявляет совместимость с хостом полем
 * `host` (`">=0.12.0 <0.14.0"`). Семвер-гейт `checkExtensionCompatibility`
 * (`packages/shared/src/types/pack.ts`) сверяет его с версией инстанса и при
 * несовпадении отклоняет активацию с `plugin.host_mismatch` — тихо, без падения
 * бэкенда: в логе остаётся `[plugins] активировано: 0, отклонено: 1`, а в
 * `plugin_audit` — `action=activate, outcome=rejected`. Класс дефекта: релиз 0.14
 * (`packages/synth/package.json` → 0.14.x) не поднял верхнюю границу диапазона у
 * in-tree плагина памяти, и на test плагин отвалился целиком — тулы `memory_*` и
 * блоки памяти исчезли во всех сессиях, при этом ни один гейт не покраснел.
 *
 * Второй класс дефекта, который закрывает этот же гейт: легаси-раскладка
 * deploy-плагинов (`docker/plugins/<name>/`, `docker/deploy-plugins/<name>/` —
 * прежний способ доставки плагина в образ) могла разъехаться с версией дерева —
 * в образ уезжал манифест со старым диапазоном. Поэтому гейт смотрит и на такие
 * раскладки, если они существуют (легаси-гвард; основной путь раздачи — npm-реестр).
 *
 * Третий класс дефекта (ADR-160): версия плагина независима от версии Synth, и
 * `synth.pack.version` обязан совпадать с `package.json.version` соседнего пакета
 * (`packages/<pkg>/package.json`). Расхождение — код `version_mismatch` (fail).
 *
 * Кто вызывает:
 *   * CI — `.gitverse/workflows/ci.yaml`, джоба «Линтинг + Typecheck» (версия из
 *     `packages/synth/package.json`, то есть проверка внутренней согласованности
 *     дерева без сборки образа);
 *   * локально — `pnpm plugins:check`.
 *
 * Что проверяется: каждый in-tree манифест (`packages/<pkg>/synth.pack`, а также
 * `docker/plugins/<name>/synth.pack` и `docker/deploy-plugins/<name>/synth.pack`, если эти
 * каталоги существуют) читается как JSON; поле `host` сверяется с версией Synth,
 * а версия манифеста — с `package.json` рядом (если он есть).
 * Нет `host` — манифест пропускается по host-проверке: диапазон не обязателен
 * (легальное состояние, не повод для красного гейта); version_mismatch проверяется
 * всегда, независимо от наличия `host`. Пустой in-tree набор — тоже не ошибка:
 * гейт существует ради плагинов, а не наоборот.
 *
 * Версия Synth: `--version` (приоритет, ведущий `v` допускается) → `--ref`
 * (только `refs/tags/vX.Y.Z`; `refs/heads/*` игнорируется) →
 * `packages/synth/package.json`. Ровно те же источники и тот же порядок, что у
 * `scripts/readme-version-check.mjs` — гейты не должны расходиться в трактовке
 * версии (одна и та же версия обязана означать одно и то же в CI и в релизе).
 *
 * Semver: матчер свой (`node:*`-only, инвариант 12 — новые зависимости не
 * добавляются). Поддерживается конъюнкция пробел-разделённых компараторов
 * (`>=`, `>`, `<`, `<=`, `=`), голая версия, `^X.Y.Z` и `~X.Y.Z`; компоненты
 * версии — 1–3 (`^1`, `~0.14`), wildcard `x`/`X`/`*` как в `SEMVER_RANGE_REGEX`
 * (`packages/shared/src/types/semver.ts`) — грамматика та же, что принимает
 * `packHostSchema`, иначе гейт ругался бы на легальный манифест.
 * Дизъюнкция (`||`) не поддерживается (её нет и в схеме) — это ошибка гейта.
 *
 * Отличие от рантайм-матчера: prerelease-хвост сравнивается по **стандартной**
 * семвер-семантике (`0.14.1-beta.1 < 0.14.1`), тогда как `satisfiesSemverRange`
 * в `shared` сравнивает только major/minor/patch. Гейт осознанно строже
 * (fail-closed): beta-версия не считается «покрытой» диапазоном `>=0.14.1`.
 * Неподдерживаемый синтаксис диапазона — ошибка гейта, а не «молча ок»:
 * иначе опечатка в `synth.pack` снова дала бы `plugin.host_mismatch` на инстансе.
 *
 * Использование:
 *   node scripts/plugin-host-check.mjs                        # версия из packages/synth/package.json
 *   node scripts/plugin-host-check.mjs --version 0.14.1
 *   node scripts/plugin-host-check.mjs --ref refs/tags/v0.14.1
 *   node scripts/plugin-host-check.mjs --json                 # результат машинно (CI/отладка)
 *   node scripts/plugin-host-check.mjs --packages-only        # только packages/* (без легаси-раскладок)
 *   node scripts/plugin-host-check.mjs --root <dir>           # другое дерево (фикстуры тестов)
 *   pnpm plugins:check
 *
 * Коды возврата: 0 — все манифесты с `host` покрывают версию Synth (либо таких
 * манифестов нет) и версии манифестов совпадают с package.json, 1 — диапазон не
 * покрывает версию / version_mismatch / битый манифест / неподдерживаемый синтаксис
 * диапазона, 2 — версия Synth не определена или ошибка запуска.
 * Подробности — docs/PLUGINS.md, §«Требования».
 *
 * Зависимостей нет: только `node:*`.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Корень репозитория — от расположения скрипта (`scripts/..`), а не от cwd:
// иначе запуск из другого каталога искал бы манифесты не там.
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── CLI ────────────────────────────────────────────────────────────────────

/** Флаги со значением (`--flag value` либо `--flag=value`). */
const FLAGS_WITH_VALUE = new Set(['--version', '--ref', '--root']);
/** Булевы флаги. */
const FLAGS_BOOLEAN = new Set(['--json', '--packages-only', '--help', '-h']);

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

const cli = parseArgs(process.argv.slice(2));

if (cli.flags.has('--help') || cli.flags.has('-h')) {
  console.log(`plugin-host — диапазон host in-tree плагинов покрывает версию Synth

Использование:
  node scripts/plugin-host-check.mjs                 # версия из packages/synth/package.json
  node scripts/plugin-host-check.mjs --version <x.y.z>
  node scripts/plugin-host-check.mjs --ref refs/tags/vX.Y.Z
  node scripts/plugin-host-check.mjs --json          # результат машинно (JSON в stdout)
  node scripts/plugin-host-check.mjs --packages-only # только packages/*: без легаси-раскладок
  node scripts/plugin-host-check.mjs --root <dir>    # другое дерево (фикстуры тестов)

Проверяет поле host у манифестов packages/<pkg>/synth.pack, docker/plugins/<name>/synth.pack
и docker/deploy-plugins/<name>/synth.pack (последние — легаси-раскладки, если существуют).
Манифест без поля host пропускается по host-проверке: диапазон не обязателен.
Версия манифеста сверяется с version соседнего packages/<pkg>/package.json (если он
есть): расхождение — version_mismatch, exit 1.
--packages-only сужает набор до packages/* (без легаси-раскладок docker/plugins/**).
Диапазон не покрывает версию Synth → exit 1: инстанс отклонит активацию с
plugin.host_mismatch, и плагин молча «исчезнет» (тулы memory_*, блоки памяти).

Коды возврата: 0 — все диапазоны покрывают версию и версии синхронны; 1 — не покрывают/
version_mismatch/битый манифест/неподдерживаемый диапазон; 2 — версия не определена
или ошибка запуска. Подробности — docs/PLUGINS.md, §«Требования».`);
  process.exit(0);
}

const ROOT = resolve(cli.values.get('--root') ?? DEFAULT_ROOT);

if (cli.unknown.length) {
  console.error(`plugin-host: ОШИБКА: неизвестный аргумент «${cli.unknown[0]}» (см. --help)`);
  process.exit(2);
}

const JSON_MODE = cli.flags.has('--json');
// `--packages-only` — не смотреть на легаси-раскладки (`docker/plugins/**`,
// `docker/deploy-plugins/**`): это артефакты прошлых сборок, источник истины —
// `packages/*/synth.pack`.
const PACKAGES_ONLY = cli.flags.has('--packages-only');

// ── Semver: свой минимальный матчер ────────────────────────────────────────
// Грамматика — та же, что у `SEMVER_RANGE_REGEX` в shared (иначе гейт ругался бы
// на манифест, который `packHostSchema` принимает). Сравнение — со стандартной
// семвер-семантикой prerelease (см. шапку файла).

/** Полная версия: `major.minor.patch` + необязательные пре-релиз/сборка. */
const SEMVER_VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Версия внутри диапазона: 1–3 компонента, компонент может быть wildcard. */
const RANGE_VERSION_RE =
  /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Компаратор диапазона: оператор (необязателен) + версия. */
const COMPARATOR_RE = /^(\^|~|>=|<=|>|<|=)?(.+)$/;

/** Разобранная версия: `prerelease` — пустой массив у релизной версии. */
function parseVersion(raw) {
  const match = SEMVER_VERSION_RE.exec(String(raw ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/** Сравнение prerelease-идентификаторов по стандартной семвер-семантике. */
function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  // Релизная версия больше любой своей prerelease (0.14.1 > 0.14.1-beta.1).
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    const left = a[i];
    const right = b[i];
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const l = Number(left);
      const r = Number(right);
      if (l !== r) return l < r ? -1 : 1;
      continue;
    }
    // Числовой идентификатор всегда меньше алфавитно-цифрового.
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    if (left !== right) return left < right ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

/** Сравнение двух версий: `-1`, `0`, `1` (стандартная семвер-семантика). */
function compareVersions(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

/** Версия из чисел (без prerelease) — для вычисленных границ диапазона. */
function plainVersion(major, minor, patch) {
  return { major, minor, patch, prerelease: [] };
}

/** Wildcard-компонент диапазона (`x`/`X`/`*`). */
function isWild(part) {
  return part === 'x' || part === 'X' || part === '*';
}

/**
 * Границы одного компаратора.
 * `null` — синтаксис не поддерживается (fail-closed: гейт обязан ругаться, а не
 * молча пропускать манифест).
 */
function boundsFor(token) {
  const match = COMPARATOR_RE.exec(token);
  if (!match) return null;
  const op = match[1] ?? '=';
  const version = RANGE_VERSION_RE.exec(match[2]);
  if (!version) return null;

  const [, majorPart, minorPart, patchPart, prePart] = version;
  // Wildcard целиком (`*`/`x`) не ограничивает версию — при любом операторе.
  if (isWild(majorPart)) return {};

  const major = Number(majorPart);
  const minorWild = minorPart === undefined || isWild(minorPart);
  const patchWild = patchPart === undefined || isWild(patchPart);
  const minor = minorWild ? 0 : Number(minorPart);
  const patch = patchWild ? 0 : Number(patchPart);
  // prerelease осмыслен только у полной версии (`>=0.14.1-beta`), у частичной
  // (`>=0.14`) его нет: `0.14` — это граница по числам.
  const exact = { major, minor, patch, prerelease: minorWild || patchWild ? [] : (prePart ? prePart.split('.') : []) };

  switch (op) {
    case '^': {
      // Caret: мажор фиксирован; у нулевого мажора фиксируется ещё минор/патч.
      if (major > 0) return { lower: exact, lowerInclusive: true, upper: plainVersion(major + 1, 0, 0), upperInclusive: false };
      if (!minorWild && minor > 0) return { lower: exact, lowerInclusive: true, upper: plainVersion(0, minor + 1, 0), upperInclusive: false };
      if (!minorWild && !patchWild) return { lower: exact, lowerInclusive: true, upper: plainVersion(0, 0, patch + 1), upperInclusive: false };
      // `^0` / `^0.x` — весь нулевой мажор.
      return { lower: exact, lowerInclusive: true, upper: plainVersion(1, 0, 0), upperInclusive: false };
    }
    case '~': {
      if (!minorWild) return { lower: exact, lowerInclusive: true, upper: plainVersion(major, minor + 1, 0), upperInclusive: false };
      return { lower: exact, lowerInclusive: true, upper: plainVersion(major + 1, 0, 0), upperInclusive: false };
    }
    case '>=': {
      if (minorWild) return { lower: plainVersion(major, 0, 0), lowerInclusive: true };
      return { lower: exact, lowerInclusive: true };
    }
    case '>': {
      if (minorWild) return { lower: plainVersion(major + 1, 0, 0), lowerInclusive: true };
      if (patchWild) return { lower: plainVersion(major, minor + 1, 0), lowerInclusive: true };
      return { lower: exact, lowerInclusive: false };
    }
    case '<=': {
      if (minorWild) return { upper: plainVersion(major + 1, 0, 0), upperInclusive: false };
      if (patchWild) return { upper: plainVersion(major, minor + 1, 0), upperInclusive: false };
      return { upper: exact, upperInclusive: true };
    }
    case '<': {
      if (minorWild) return { upper: plainVersion(major, 0, 0), upperInclusive: false };
      if (patchWild) return { upper: plainVersion(major, minor, 0), upperInclusive: false };
      return { upper: exact, upperInclusive: false };
    }
    case '=':
    default: {
      // Точное совпадение; wildcard-компоненты не ограничивают (расширяют до диапазона).
      if (minorWild) {
        return { lower: plainVersion(major, 0, 0), lowerInclusive: true, upper: plainVersion(major + 1, 0, 0), upperInclusive: false };
      }
      if (patchWild) {
        return { lower: plainVersion(major, minor, 0), lowerInclusive: true, upper: plainVersion(major, minor + 1, 0), upperInclusive: false };
      }
      return { lower: exact, lowerInclusive: true, upper: exact, upperInclusive: true };
    }
  }
}

/** Версия внутри границ одного компаратора. */
function withinBounds(version, bounds) {
  if (bounds.lower) {
    const cmp = compareVersions(version, bounds.lower);
    if (cmp < 0) return false;
    if (cmp === 0 && !bounds.lowerInclusive) return false;
  }
  if (bounds.upper) {
    const cmp = compareVersions(version, bounds.upper);
    if (cmp > 0) return false;
    if (cmp === 0 && !bounds.upperInclusive) return false;
  }
  return true;
}

/**
 * Проверка версии против диапазона (пробел — конъюнкция).
 * Возвращает `{ ok }` либо `{ ok: false, error }` для неподдерживаемого синтаксиса:
 * вызывающая сторона обязана различать «не покрывает» и «диапазон не разобран».
 */
function checkRange(version, range) {
  const conditions = String(range).trim().split(/\s+/).filter(Boolean);
  if (conditions.length === 0) return { ok: false, error: 'диапазон пуст' };
  for (const condition of conditions) {
    const bounds = boundsFor(condition);
    if (!bounds) {
      return {
        ok: false,
        error: `неподдерживаемый синтаксис диапазона: «${condition}» (допустимы >=, >, <, <=, =, ^X.Y.Z, ~X.Y.Z и голая версия; дизъюнкция «||» не поддерживается)`,
      };
    }
    if (!withinBounds(version, bounds)) return { ok: false };
  }
  return { ok: true };
}

// ── Версия Synth ───────────────────────────────────────────────────────────

/** Нормализация версии: ведущий `v` допускается. */
function normalize(raw) {
  return String(raw ?? '').trim().replace(/^v/, '');
}

/** Источники и порядок — как у `scripts/readme-version-check.mjs`. */
function resolveVersion(root) {
  const explicit = normalize(cli.values.get('--version'));
  if (explicit) {
    if (!parseVersion(explicit)) {
      return { version: null, source: '--version', error: `не SemVer-версия: «${explicit}»` };
    }
    return { version: explicit, source: '--version' };
  }

  const ref = String(cli.values.get('--ref') ?? '').trim();
  if (ref) {
    // Только тег вида `refs/tags/vX.Y.Z` (как у readme-version-check): ветка или
    // произвольный ref версию не задают — иначе версия зависела бы от того, кто
    // запустил прогон.
    const match = /^refs\/tags\/v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/.exec(ref);
    if (match) {
      return { version: `${match[1]}.${match[2]}.${match[3]}${match[4] ?? ''}`, source: `--ref (${ref})` };
    }
    // `refs/heads/*` и прочие ref игнорируются — версия берётся из package.json.
  }

  const pkgPath = join(root, 'packages', 'synth', 'package.json');
  if (!existsSync(pkgPath)) {
    return {
      version: null,
      source: '—',
      error: `не найдена версия: ${relPosix(root, pkgPath)} отсутствует (передайте --version X.Y.Z)`,
    };
  }
  try {
    const raw = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
    const version = normalize(raw);
    if (!version) {
      return { version: null, source: relPosix(root, pkgPath), error: 'поле version пустое' };
    }
    if (!parseVersion(version)) {
      return { version: null, source: relPosix(root, pkgPath), error: `не SemVer-версия: «${version}»` };
    }
    return { version, source: relPosix(root, pkgPath) };
  } catch (err) {
    return { version: null, source: relPosix(root, pkgPath), error: `не читается как JSON: ${err.message}` };
  }
}

// ── Манифесты in-tree плагинов ─────────────────────────────────────────────

/** Путь относительно корня — в posix-виде (вывод гейта читается в CI и в диффах). */
function relPosix(root, path) {
  return relative(root, path).split(sep).join('/');
}

/** Каталоги, где лежат манифесты: in-tree пакеты + легаси-раскладки (если есть). */
const MANIFEST_DIRS = [
  { dir: 'packages', nested: true },
  { dir: join('docker', 'plugins'), nested: true },
  { dir: join('docker', 'deploy-plugins'), nested: true },
];

/** Список найденных манифестов (пустой набор легален: гейт ради плагинов, не наоборот). */
function discoverManifests(root) {
  const found = [];
  for (const entry of MANIFEST_DIRS) {
    // `--packages-only`: только источники (`packages/*`), без легаси-раскладок.
    if (PACKAGES_ONLY && entry.dir !== 'packages') continue;
    const base = join(root, entry.dir);
    if (!existsSync(base)) continue;
    let items;
    try {
      items = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (!item.isDirectory()) continue;
      const manifest = join(base, item.name, 'synth.pack');
      if (existsSync(manifest)) found.push(manifest);
    }
  }
  return found.sort((a, b) => relPosix(root, a).localeCompare(relPosix(root, b)));
}

/**
 * Версия соседнего пакета (`package.json` рядом с манифестом).
 * `{ status: 'absent' }` — package.json нет (легаси-раскладка `docker/plugins/**`
 * и фикстуры): сверять не с чем. Битый package.json — fail-closed (ошибка).
 */
function readPackageVersion(manifestPath) {
  const pkgPath = join(dirname(manifestPath), 'package.json');
  if (!existsSync(pkgPath)) return { status: 'absent' };
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
      return { status: 'invalid', error: 'package.json рядом с манифестом не JSON-объект' };
    }
    if (typeof pkg.version !== 'string' || pkg.version.trim() === '') {
      return {
        status: 'invalid',
        error: 'package.json рядом с манифестом: поле version отсутствует или не строка',
      };
    }
    return { status: 'ok', version: pkg.version.trim() };
  } catch (err) {
    return {
      status: 'invalid',
      error: `package.json рядом с манифестом не читается как JSON: ${err.message}`,
    };
  }
}

/**
 * Проверка одного манифеста.
 * Итог: `{ status: 'ok'|'skip'|'fail', host?, error?, code? }`.
 * Битый JSON и нестроковый `host` — `fail` (fail-closed: непрочитанный манифест
 * нельзя считать совместимым). Расхождение версии манифеста с соседним
 * `package.json` — `fail` с кодом `version_mismatch` (проверяется независимо от
 * наличия `host`).
 */
function checkManifest(path, version) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return { status: 'fail', error: `манифест не читается как JSON: ${err.message}` };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { status: 'fail', error: 'манифест не JSON-объект' };
  }

  // Синхронность версий: манифест пакета и его package.json (ADR-160).
  const pkgVersion = readPackageVersion(path);
  if (pkgVersion.status === 'invalid') {
    return { status: 'fail', code: 'version_mismatch', error: `version_mismatch: ${pkgVersion.error}` };
  }
  if (pkgVersion.status === 'ok') {
    const manifestVersion =
      typeof manifest.version === 'string' ? manifest.version.trim() : String(manifest.version ?? '');
    if (manifestVersion !== pkgVersion.version) {
      return {
        status: 'fail',
        code: 'version_mismatch',
        error:
          `version_mismatch: версия synth.pack «${manifestVersion || '<нет>'}» не совпадает с package.json «${pkgVersion.version}» — ` +
          'синхронизируйте версии (scripts/version-bump-plugin.sh <X.Y.Z>)',
      };
    }
  }

  const host = manifest.host;
  // Нет `host` — легально: диапазон совместимости не обязателен.
  if (host === undefined || host === null) return { status: 'skip' };
  if (typeof host !== 'string' || host.trim() === '') {
    return { status: 'fail', host: String(host), error: 'поле host должно быть непустой строкой-диапазоном' };
  }

  const result = checkRange(version, host);
  if (result.ok) return { status: 'ok', host };
  if (result.error) return { status: 'fail', host, error: result.error };
  return { status: 'fail', host, error: 'не покрывает версию' };
}

// ── Прогон ─────────────────────────────────────────────────────────────────

const resolved = resolveVersion(ROOT);
if (!resolved.version) {
  const message = `plugin-host: ОШИБКА: версия Synth не определена — ${resolved.error}; источник: ${resolved.source}`;
  if (JSON_MODE) {
    console.log(JSON.stringify({ ok: false, version: null, versionSource: resolved.source, error: message, manifests: [] }, null, 2));
  } else {
    console.error(message);
  }
  process.exit(2);
}

const version = resolved.version;
const parsedVersion = parseVersion(version);
const manifestPaths = discoverManifests(ROOT);

const results = manifestPaths.map((path) => {
  const outcome = checkManifest(path, parsedVersion);
  return { path: relPosix(ROOT, path), ...outcome };
});

const failures = results.filter((item) => item.status === 'fail');

if (JSON_MODE) {
  console.log(
    JSON.stringify(
      {
        ok: failures.length === 0,
        version,
        versionSource: resolved.source,
        root: ROOT,
        manifests: results.map((item) => ({
          path: item.path,
          status: item.status,
          ...(item.host === undefined ? {} : { host: item.host }),
          ...(item.code === undefined ? {} : { code: item.code }),
          ...(item.error === undefined ? {} : { error: item.error }),
        })),
      },
      null,
      2,
    ),
  );
} else {
  // Источник версии — в шапке вывода: в CI видно, какую именно версию проверяли
  // (из дерева или из тега релиза), иначе красный гейт нечем объяснить.
  console.log(`plugin-host: версия Synth ${version} (источник: ${resolved.source})`);
  for (const item of results) {
    if (item.status === 'ok') {
      console.log(`ok ${item.path}: host "${item.host}" ⊇ версия ${version}`);
    } else if (item.status === 'skip') {
      console.log(`skip ${item.path}: поле host не задано (диапазон не обязателен)`);
    } else if (item.error === 'не покрывает версию') {
      console.log(
        `FAIL ${item.path}: host "${item.host}" не покрывает версию Synth ${version} — ` +
          'поднимите диапазон в synth.pack (иначе активация отклоняется с plugin.host_mismatch)',
      );
    } else {
      console.log(`FAIL ${item.path}: ${item.error}`);
    }
  }
  if (failures.length === 0) {
    const checked = results.filter((item) => item.status === 'ok').length;
    console.log(
      `plugin-host OK: версия Synth ${version}, манифестов с host — ${checked} из ${results.length} найденных` +
        `${resolved.source === '--version' ? '' : ` (источник версии: ${resolved.source})`}`,
    );
  } else {
    console.error(
      `plugin-host: ОШИБКА: ${failures.length} манифест(ов) несовместим(ы) с версией Synth ${version}. ` +
        'Диапазон host в synth.pack обязан покрывать версию инстанса: иначе semver-гейт ' +
        'checkExtensionCompatibility отклоняет активацию (plugin.host_mismatch) и плагин ' +
        'молча исчезает с инстанса. Подсказка: docs/PLUGINS.md, §«Требования».',
    );
    if (failures.some((item) => item.code === 'version_mismatch')) {
      console.error(
        'plugin-host: version_mismatch — версия synth.pack обязана совпадать с package.json ' +
          'пакета (scripts/version-bump-plugin.sh <X.Y.Z>).',
      );
    }
  }
}

process.exit(failures.length === 0 ? 0 : 1);
