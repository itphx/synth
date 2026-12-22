#!/usr/bin/env node
/**
 * scripts/reown-user.mjs — разовая миграция владельца данных файлового backend
 * (`{dataDir}`): перепривязка сущностей, записанных под одним userId (например
 * литерал `local` standalone-эпохи), на другой userId (например UUID серверного
 * пользователя после входа в гибридный режим).
 *
 * Зачем: в гибриде локальное хранилище может содержать данные под двумя
 * личностями — `local` (локальный вход/API-ключ/до входа на сервер) и UUID
 * серверного пользователя (после входа в UI). Видимость проектов/тулов считает
 * их разными владельцами: UI (серверная личность) не видит старых локальных
 * проектов, а агент в сессии `local` — проектов серверной личности.
 *
 * Что меняется (белый список — никакой «слепой» замены строк):
 *   - значения полей `ownerId`/`owner_id`/`userId`/`user_id`/`createdBy`/
 *     `updatedBy`/`created_by`/`updated_by`, равные `--from`;
 *   - ключи карт пользователей (`members`, `mode_by_principal`, `modeByPrincipal`):
 *     ключ `--from` → `--to` (роль при конфликте — старшая: owner > editor > viewer);
 *   - списки пользователей (`allowUsers`, `userIds`);
 *   - файлы `user-settings/<from>.json` → `user-settings/<to>.json` (при наличии
 *     цели документы сливаются: списки — объединение, режим сортировки — из цели);
 *
 * НЕ меняются: `origin` сообщений/сессий (`local`/`remote` — это мир, а не
 * пользователь), `author` (отображаемое имя), `providerType`, тексты и имена.
 *
 * Безопасность:
 *   - без `--dry-run`/`--yes` ничего не делает (exit 2);
 *   - `--dry-run` — только отчёт (что и где заменится + что останется);
 *   - `--yes` — перед записью кладёт копию каждого изменяемого файла в
 *     `{dataDir}/backups/reown-<timestamp>/<относительный путь>`; запись атомарная
 *     (tmp → rename, ADR-005);
 *   - запускать на остановленном инстансе (иначе процесс перезапишет файлы
 *     из памяти).
 *
 * Использование:
 *   node scripts/reown-user.mjs --data-dir ~/.local/share/synth/data \
 *     --from local --to <uuid> --dry-run
 *   node scripts/reown-user.mjs --data-dir ~/.local/share/synth/data \
 *     --from local --to <uuid> --yes
 */
import { readdir, readFile, writeFile, mkdir, rename, copyFile, rm, stat } from 'node:fs/promises';
import { join, relative, dirname, sep } from 'node:path';

/** Поля-значения userId (значение равно `--from` → `--to`). */
export const VALUE_KEYS = new Set([
  'ownerId',
  'owner_id',
  'userId',
  'user_id',
  'createdBy',
  'created_by',
  'updatedBy',
  'updated_by',
]);

/** Карты «пользователь → значение»: переименовывается ключ. */
export const MAP_KEYS = new Set(['members', 'mode_by_principal', 'modeByPrincipal']);

/** Списки пользователей: элемент `--from` → `--to`. */
export const LIST_KEYS = new Set(['allowUsers', 'userIds']);

/** Каталоги данных, которые миграция не трогает. */
const SKIP_DIRS = new Set([
  'audit',
  'backups',
  'blobs',
  'cache', // производный кэш меты: инвалидируется по mtime/size изменённых файлов
  'workspaces',
  'node_modules',
  '.git',
  'tmp',
  'fallback',
  'plugins',
]);

const ROLE_RANK = { viewer: 1, editor: 2, owner: 3 };

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Старшая из двух ролей (owner > editor > viewer); неизвестные — цель. */
function strongerRole(a, b) {
  const ra = ROLE_RANK[String(a).toLowerCase()] ?? 0;
  const rb = ROLE_RANK[String(b).toLowerCase()] ?? 0;
  return rb > ra ? b : a;
}

/**
 * Обход JSON-значения. Мутирует объект на месте, возвращает список изменений
 * `{ path, kind }`.
 */
export function migrateJson(node, from, to, path = '', changes = []) {
  if (Array.isArray(node)) {
    node.forEach((item, index) => migrateJson(item, from, to, `${path}[${index}]`, changes));
    return changes;
  }
  if (!isPlainObject(node)) return changes;

  for (const key of Object.keys(node)) {
    const value = node[key];
    const keyPath = path ? `${path}.${key}` : key;
    if (VALUE_KEYS.has(key) && value === from) {
      node[key] = to;
      changes.push({ path: keyPath, kind: 'value' });
      continue;
    }
    if (MAP_KEYS.has(key) && isPlainObject(value) && Object.hasOwn(value, from)) {
      const prev = value[from];
      if (Object.hasOwn(value, to)) {
        value[to] = strongerRole(value[to], prev);
        delete value[from];
      } else {
        value[to] = prev;
        delete value[from];
      }
      changes.push({ path: keyPath, kind: 'map-key' });
      continue;
    }
    if (LIST_KEYS.has(key) && Array.isArray(value) && value.includes(from)) {
      node[key] = [...new Set(value.map((item) => (item === from ? to : item)))];
      changes.push({ path: keyPath, kind: 'list' });
      continue;
    }
    migrateJson(value, from, to, keyPath, changes);
  }
  return changes;
}

/**
 * Инвентаризация оставшихся вхождений значения `from` (по последнему сегменту
 * ключа) — что миграция осознанно не трогает (`origin`, `author`, тексты).
 * Возвращает `Map<key, count>`.
 */
export function countRemaining(node, from, out = new Map(), parentKey = '') {
  if (typeof node === 'string') {
    if (node === from) out.set(parentKey || '(value)', (out.get(parentKey || '(value)') ?? 0) + 1);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) countRemaining(item, from, out, parentKey);
    return out;
  }
  if (!isPlainObject(node)) return out;
  for (const [key, value] of Object.entries(node)) {
    countRemaining(value, from, out, key);
  }
  return out;
}

/** Все `.json` файлы dataDir, кроме пропущенных каталогов (относительные пути). */
async function listJsonFiles(dataDir, dir = dataDir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === dataDir && SKIP_DIRS.has(entry.name)) continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      await listJsonFiles(dataDir, full, out);
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(relative(dataDir, full));
    }
  }
  return out;
}

/** Слияние документов user-settings: списки — объединение, режим — из цели. */
export function mergeUserSettings(target, source) {
  const merged = { ...target };
  if (source && source.settings && target && target.settings) {
    const t = target.settings;
    const s = source.settings;
    merged.settings = {
      ...s,
      ...t,
      ...(Array.isArray(t.pinnedSessions) || Array.isArray(s.pinnedSessions)
        ? { pinnedSessions: [...new Set([...(t.pinnedSessions ?? []), ...(s.pinnedSessions ?? [])])] }
        : {}),
      ...(Array.isArray(t.favoriteProjects) || Array.isArray(s.favoriteProjects)
        ? { favoriteProjects: [...new Set([...(t.favoriteProjects ?? []), ...(s.favoriteProjects ?? [])])] }
        : {}),
    };
  }
  return merged;
}

/**
 * Аналитика (`analytics/rollups.json`): в суточных бакетах userId лежит в
 * `buckets[].dimensions.user` — тот же владелец, мигрируем и его (иначе старый
 * расход остаётся за старым id и не учитывается бюджетами/отчётами нового).
 */
export function migrateAnalytics(data, from, to) {
  const changes = [];
  if (isPlainObject(data) && Array.isArray(data.buckets)) {
    data.buckets.forEach((bucket, index) => {
      if (isPlainObject(bucket) && isPlainObject(bucket.dimensions) && bucket.dimensions.user === from) {
        bucket.dimensions.user = to;
        changes.push({ path: `buckets[${index}].dimensions.user`, kind: 'analytics' });
      }
    });
  }
  return changes;
}

function parseArgs(argv) {
  const args = { dataDir: null, from: null, to: null, dryRun: false, yes: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--data-dir') args.dataDir = argv[++i] ?? null;
    else if (a === '--from') args.from = argv[++i] ?? null;
    else if (a === '--to') args.to = argv[++i] ?? null;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--yes') args.yes = true;
    else if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function validate(args) {
  if (args.help) return null;
  if (!args.dataDir || !args.from || !args.to) return 'нужны --data-dir, --from и --to';
  if (args.from === args.to) return '--from и --to совпадают';
  for (const [name, value] of [['--from', args.from], ['--to', args.to]]) {
    if (value.includes('/') || value.includes('\\') || value.includes('..')) {
      return `${name}: недопустимый userId (слэш или ..)`;
    }
  }
  if (!args.dryRun && !args.yes) return 'нужен явный режим: --dry-run (отчёт) или --yes (применить)';
  return null;
}

/** Атомарная запись JSON (tmp → rename). */
async function writeJsonAtomic(path, data) {
  const tmp = `${path}.reown-${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await rename(tmp, path);
}

/**
 * Основная функция (экспортируется для теста).
 * Возвращает сводку: { scanned, changed, byKey, remaining, applied, backupDir }.
 */
export async function reownUser(args) {
  const { dataDir, from, to, dryRun } = args;
  const applied = !dryRun;
  const backupDir = join(dataDir, 'backups', `reown-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const files = await listJsonFiles(dataDir);
  const byKey = new Map();
  const remaining = new Map();
  const report = [];
  let changed = 0;

  const bump = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);

  async function backup(rel) {
    if (!applied) return;
    const dst = join(backupDir, rel);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(join(dataDir, rel), dst);
  }

  for (const rel of files) {
    const full = join(dataDir, rel);
    let data;
    try {
      data = JSON.parse(await readFile(full, 'utf-8'));
    } catch (err) {
      report.push(`  ПРОПУСК (не JSON): ${rel}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    // user-settings/<from>.json → <to>.json — отдельный случай (имя файла = userId).
    const settingsMatch = /^user-settings[/\\]([^/\\]+)\.json$/.exec(rel.split(sep).join('/'));
    if (settingsMatch && settingsMatch[1] === from) {
      const targetRel = rel.replace(/[^/\\]+\.json$/, `${to}.json`);
      const targetFull = join(dataDir, targetRel);
      let existing = null;
      try {
        existing = JSON.parse(await readFile(targetFull, 'utf-8'));
      } catch {
        existing = null;
      }
      const nextSource = { ...data, user_id: to };
      const merged = existing ? mergeUserSettings(existing, nextSource) : nextSource;
      report.push(`  user-settings: ${rel} → ${targetRel}${existing ? ' (слияние с существующим)' : ''}`);
      changed += 1;
      bump(byKey, 'user-settings');
      if (applied) {
        await backup(rel);
        if (existing) await backup(targetRel);
        await writeJsonAtomic(targetFull, merged);
        await rm(full, { force: true });
      }
      continue;
    }

    // Иначе — обычный JSON: значения/карты/списки по белому списку.
    // Аналитика — отдельно: userId там в `buckets[].dimensions.user`.
    const changes = [
      ...(rel.split(sep).join('/') === 'analytics/rollups.json' ? migrateAnalytics(data, from, to) : []),
      ...migrateJson(data, from, to),
    ];
    // Отчёт «что осталось» — по состоянию ПОСЛЕ замен (нетронутые поля миграции:
    // `origin`, `author`, тексты). Даже у файлов без изменений — чтобы было видно
    // все такие вхождения.
    countRemaining(data, from, remaining);
    if (changes.length === 0) continue;

    changed += 1;
    const summary = new Map();
    for (const ch of changes) {
      const key = ch.path.replace(/\[\d+\]/g, '[]').split('.').pop() ?? ch.path;
      bump(summary, `${ch.kind}:${key}`);
      bump(byKey, `${ch.kind}:${key}`);
    }
    report.push(`  ${rel}: ${[...summary].map(([k, n]) => `${k}×${n}`).join(', ')}`);
    if (applied) {
      await backup(rel);
      await writeJsonAtomic(full, data);
    }
  }

  return {
    scanned: files.length,
    changed,
    byKey: Object.fromEntries(byKey),
    remaining: Object.fromEntries(remaining),
    report,
    applied,
    backupDir: applied && changed > 0 ? backupDir : null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Использование: node scripts/reown-user.mjs --data-dir <dir> --from <userId> --to <userId> [--dry-run | --yes] [--json]');
    return;
  }
  const error = validate(args);
  if (error) {
    console.error(`Ошибка: ${error}`);
    process.exit(2);
  }
  try {
    await stat(join(args.dataDir, 'meta.json'));
  } catch {
    console.error(`Ошибка: ${args.dataDir} не похож на каталог данных Synth (нет meta.json).`);
    process.exit(2);
  }

  const result = await reownUser(args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.applied ? 'ПРИМЕНЕНО' : 'DRY-RUN (изменения не записаны)'}`);
    console.log(`Просмотрено JSON-файлов: ${result.scanned}; будет изменено: ${result.changed}`);
    if (result.report.length > 0) {
      console.log('Изменения:');
      for (const line of result.report) console.log(line);
    }
    console.log('По ключам:', JSON.stringify(result.byKey));
    const rest = Object.entries(result.remaining).sort((a, b) => b[1] - a[1]);
    if (rest.length > 0) {
      console.log('Осталось вхождений значения --from (осознанно не трогаем):');
      for (const [key, count] of rest.slice(0, 20)) console.log(`  ${key}: ${count}`);
    }
    if (result.backupDir) console.log(`Бэкап: ${result.backupDir}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
