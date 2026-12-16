/**
 * Перепись проектных событий (ADR-162): проектное событие публикуется **один
 * раз** в канал проекта `project:<id>`, а не копией в канал каждой сессии.
 *
 * Два запрета (статически, по исходникам core и backend):
 * (a) в цикле по сессиям (`for (const … of sessions …)`) нет публикации в шину
 *     — иначе возвращается fan-out «N событий на мутацию» (инцидент: 785
 *     сессий → 785 кадров, UI подвисал);
 * (b) проектно-скоуповое событие (`project.updated`, `project.deleted`,
 *     `plan.updated`, `worktree.updated`, `pipeline.updated`) публикуется в
 *     канал, полученный через `projectEventChannel(...)` (или переменную,
 *     объявленную из него), — не в канал сессии.
 *
 * Allowlist намеренно пуст: обход правила — дефект.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень репозитория (`<repo>/synth`). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SOURCE_ROOTS = [
  join(REPO_ROOT, 'packages/core/src'),
  join(REPO_ROOT, 'packages/backend/src'),
];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'tmp', 'data']);

/** Проектно-скоуповые типы событий — их адрес только канал проекта (ADR-162). */
const PROJECT_EVENT_TYPES = [
  'project.updated',
  'project.deleted',
  'plan.updated',
  'worktree.updated',
  'pipeline.updated',
] as const;

/** Замороженный allowlist исключений (с причинами); запись обязана быть живой. */
const ALLOWED_LOOP_PUBLISHES: ReadonlyArray<{ file: string; event: string; why: string }> = [
  {
    file: 'packages/core/src/server/app/deps.ts',
    event: 'queue.stalled',
    why: 'адресное сессионное событие boot-восстановления очереди (свой канал у каждой сессии), не проектное',
  },
  {
    file: 'packages/backend/src/app/deps.ts',
    event: 'queue.stalled',
    why: 'адресное сессионное событие boot-восстановления очереди (свой канал у каждой сессии), не проектное',
  },
];

/** Исходник без комментариев (строки сохраняются — номера строк не съезжают). */
function stripComments(text: string): string {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';
  while (i < n) {
    const ch = text[i]!;
    const next = i + 1 < n ? text[i + 1]! : '';
    switch (state) {
      case 'code': {
        if (ch === '/' && next === '/') { out.push('  '); i += 2; state = 'line'; continue; }
        if (ch === '/' && next === '*') { out.push('  '); i += 2; state = 'block'; continue; }
        if (ch === "'") { out.push(ch); i += 1; state = 'single'; continue; }
        if (ch === '"') { out.push(ch); i += 1; state = 'double'; continue; }
        if (ch === '`') { out.push(ch); i += 1; state = 'template'; continue; }
        out.push(ch); i += 1; continue;
      }
      case 'line': {
        if (ch === '\n') { out.push(ch); i += 1; state = 'code'; continue; }
        out.push(' '); i += 1; continue;
      }
      case 'block': {
        if (ch === '*' && next === '/') { out.push('  '); i += 2; state = 'code'; continue; }
        if (ch === '\n') { out.push(ch); i += 1; continue; }
        out.push(' '); i += 1; continue;
      }
      default: {
        out.push(ch);
        if (ch === '\\') { if (i + 1 < n) out.push(text[i + 1]!); i += 2; continue; }
        if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
          state = 'code';
        }
        i += 1; continue;
      }
    }
  }
  return out.join('');
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** Парная скобка `close` для открывающей `open` на позиции `start` (-1 — нет). */
function balancedClose(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let state: 'code' | 'single' | 'double' | 'template' = 'code';
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (state !== 'code') {
      if (ch === '\\') { i += 1; continue; }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code';
      }
      continue;
    }
    if (ch === "'") { state = 'single'; continue; }
    if (ch === '"') { state = 'double'; continue; }
    if (ch === '`') { state = 'template'; continue; }
    if (ch === open) { depth += 1; continue; }
    if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Аргументы вызова верхнего уровня (скобки/строки не режут). */
function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let state: 'code' | 'single' | 'double' | 'template' = 'code';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (state !== 'code') {
      if (ch === '\\') { i += 1; continue; }
      if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) {
        state = 'code';
      }
      continue;
    }
    if (ch === "'") { state = 'single'; continue; }
    if (ch === '"') { state = 'double'; continue; }
    if (ch === '`') { state = 'template'; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; continue; }
    if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** Все исходники core и backend (без тестов и артефактов сборки). */
function listSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      out.push(full);
    }
  };
  for (const root of SOURCE_ROOTS) walk(root);
  return out;
}

const rel = (file: string): string => relative(REPO_ROOT, file).split('\\').join('/');

function parse(file: string): string {
  return stripComments(readFileSync(file, 'utf8'));
}

/** (a) Публикация в шину внутри цикла по сессиям (fan-out копий). */
function sessionLoopPublishes(text: string): Array<{ what: string; line: number; event: string }> {
  const found: Array<{ what: string; line: number; event: string }> = [];
  const loopRe = /\bfor\s*\(\s*(?:const|let)\s+[A-Za-z_$][\w$]*\s+of\s+([^)]+)\)/g;
  for (const match of text.matchAll(loopRe)) {
    const iterable = (match[1] ?? '').trim();
    if (!/session/i.test(iterable)) continue;
    const start = (match.index ?? 0) + match[0].length;
    // Тело цикла: блок `{…}` (сбалансированный) либо одиночный оператор до `;`.
    let i = start;
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    let body = '';
    if (text[i] === '{') {
      const close = balancedClose(text, i, '{', '}');
      if (close === -1) continue;
      body = text.slice(i, close + 1);
    } else {
      const semi = text.indexOf(';', i);
      body = text.slice(i, semi === -1 ? undefined : semi + 1);
    }
    if (/\.publish\s*\(/.test(body)) {
      const pubMatch = /\.publish\s*\([^,]+,\s*['"]([^'"]+)['"]/.exec(body);
      const event = pubMatch?.[1] ?? '?';
      found.push({
        what: `for (… of ${iterable}) → publish '${event}'`,
        line: lineOf(text, match.index ?? 0),
        event,
      });
    }
  }
  // Тот же fan-out через `sessions.forEach(...)` / `.map(...)`: перебор по сессиям
  // и публикация в шину внутри колбэка. Приёмник берём из текста перед вызовом
  // (до начала инструкции) — имя должно говорить о сессиях.
  const forEachRe = /\.(forEach|map)\s*\(/g;
  for (const match of text.matchAll(forEachRe)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = balancedClose(text, open, '(', ')');
    if (close === -1) continue;
    const args = text.slice(open + 1, close);
    if (!/\.publish\s*\(/.test(args)) continue;
    const before = text.slice(Math.max(0, (match.index ?? 0) - 120), match.index ?? 0);
    // Приёмник перебора — выражение до `.forEach(` в текущей инструкции/скобке.
    const receiver = before.split(/[;{}\n]/).pop() ?? '';
    if (!/session/i.test(receiver)) continue;
    const pubMatch = /\.publish\s*\([^,]+,\s*['"]([^'"]+)['"]/.exec(args);
    const event = pubMatch?.[1] ?? '?';
    found.push({
      what: `${receiver.trim()}.${match[1]}() → publish '${event}'`,
      line: lineOf(text, match.index ?? 0),
      event,
    });
  }
  return found;
}

/** (b) Публикация проектного события не в канал проекта. */
function projectEventPublishes(text: string): Array<{ what: string; line: number }> {
  const found: Array<{ what: string; line: number }> = [];
  // Переменные, объявленные из projectEventChannel(...) в этом же файле.
  const channelVars = new Set<string>();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)[^=;\n]*=\s*[^;\n]*projectEventChannel\s*\(/g)) {
    if (m[1]) channelVars.add(m[1]);
  }
  // Только вызовы метода `.publish(` / `?.publish(` (не объявление в интерфейсе).
  const pubRe = /(?:\?\.|\.)\s*publish\s*\(/g;
  for (const match of text.matchAll(pubRe)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = balancedClose(text, open, '(', ')');
    if (close === -1) continue;
    const args = splitTopLevel(text.slice(open + 1, close));
    if (args.length < 2) continue;
    const channel = args[0]!.trim();
    const type = args[1]!.trim();
    const isProject = PROJECT_EVENT_TYPES.some(
      (ev) => type.includes(`'${ev}'`) || type.includes(`"${ev}"`),
    );
    if (!isProject) continue;
    const okDirect = channel.includes('projectEventChannel(');
    const okVar = /^[A-Za-z_$][\w$]*$/.test(channel) && channelVars.has(channel);
    if (okDirect || okVar) continue;
    found.push({ what: `publish(${channel}, ${type})`, line: lineOf(text, match.index ?? 0) });
  }
  return found;
}

describe('перепись проектных событий (ADR-162)', () => {
  it('в цикле по сессиям нет публикации в шину (кроме allowlist адресных сессионных событий)', () => {
    const problems: string[] = [];
    const used = new Set<string>();
    for (const file of listSources()) {
      const text = parse(file);
      const relFile = rel(file);
      for (const hit of sessionLoopPublishes(text)) {
        const allowed = ALLOWED_LOOP_PUBLISHES.find(
          (entry) => entry.file === relFile && entry.event === hit.event,
        );
        if (allowed) {
          used.add(`${allowed.file}::${allowed.event}`);
          continue;
        }
        problems.push(`${relFile}:${hit.line} — ${hit.what}`);
      }
    }
    const stale = ALLOWED_LOOP_PUBLISHES.filter(
      (entry) => !used.has(`${entry.file}::${entry.event}`),
    ).map((entry) => `${entry.file}::${entry.event} — ${entry.why}`);
    expect(stale, 'устаревшая запись allowlist переписи проектных событий').toEqual([]);
    expect(problems, 'fan-out проектного события по сессиям (ADR-162 запрещает)').toEqual([]);
  });

  it('проектные события публикуются только в канал проекта projectEventChannel(...)', () => {
    const problems: string[] = [];
    for (const file of listSources()) {
      const text = parse(file);
      for (const hit of projectEventPublishes(text)) {
        problems.push(`${rel(file)}:${hit.line} — ${hit.what}`);
      }
    }
    expect(problems, 'проектное событие вне канала проекта (ADR-162)').toEqual([]);
  });
});
