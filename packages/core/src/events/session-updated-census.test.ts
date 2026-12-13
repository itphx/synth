/**
 * Перепись публикаций `session.updated` — событие не несёт историю сообщений.
 *
 * ## Зачем
 *
 * `session.updated` публикуется из десятка мест (роуты сессий, оркестратор,
 * перенос сессии, resume саб-агента, уведомление родителя фонового прогона) и
 * уходит **всем** клиентам сессии. Пока в событие попадал полный документ
 * (`serializeSession(...)` без `includeMessages: false`), каждая точечная
 * правка флага сериализовала всю историю: на сессии в 3829 сообщений
 * `PATCH /sessions/:id` отвечал 14 с, а событие весило десятки мегабайт.
 * История клиенту в событии не нужна — он читает её своим запросом
 * (`GET /sessions/:id/messages`) и наращивает событиями `message.added`.
 *
 * ## Что проверяем (статически, по исходникам)
 *
 * Сканируются оба пакета, где живёт домен сессий (`packages/core/src` и
 * `packages/backend/src`) — managed backend публикует те же события из своих
 * роутов (MCP-скоуп сессии, импорт сессии), поэтому правило одно на репозиторий.
 *
 * 1. **Каждая** публикация `session.updated` с `serializeSession(...)` содержит
 *    `includeMessages: false` (напрямую или через `SUMMARY_SERIALIZE_OPTS`) —
 *    иначе тест падает с `file:line` и текстом вызова. Новый publish-сайт без
 *    этих опций падает автоматически: список сайтов не декларируется вручную.
 * 2. Публикации `session.updated` живут в известных файлах: новый файл —
 *    повод посмотреть, что за путь публикует документ сессии (перепись не
 *    гниёт, но и не разрастается молча).
 * 3. Публикации `child.session.updated` (снимок метаданных ребёнка) проверяются
 *    отдельно: там сессия собирается из `SessionMeta` (`messages: []`), но
 *    правило то же — история в шину не выкладывается.
 *
 * Проверяется именно **вызов** публикации: слайсы вырезаются по балансу
 * скобок от `publish(`/`publishChunk(`, поэтому многострочные публикации и
 * `?.publish` видны. Закомментированный вызов тоже считается сайтом — это
 * осознанно строго: «раскомментировали» не должно проходить незамеченным.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень репозитория (`<repo>/synth`): тест лежит в `packages/core/src/events`. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** Корни, которые сканируются (оба пакета, где живёт домен сессий). */
const SCAN_ROOTS = ['packages/core/src', 'packages/backend/src'] as const;

/** Каталоги, в которые не заходим. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'tmp', 'data']);

/** Расширения исходников. */
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;

/**
 * Файлы, публикующие `session.updated` с сериализованной сессией (путь от
 * корня репозитория).
 *
 * Список — **предмет ревью**, а не разрешение: любой новый файл здесь означает,
 * что документ сессии поехал в шину из нового места, и это надо осознанно
 * подтвердить (и добавить `SUMMARY_SERIALIZE_OPTS`).
 */
const KNOWN_PUBLISHERS: readonly string[] = [
  'packages/backend/src/routes/sessions.ts',
  // ADR-095 шаг O9d: ручная компактизация контекста уехала в
  // `orchestrator/context-flow.ts` — тот же сайт публикации сводки
  // (`serializeSession(meta, SUMMARY_SERIALIZE_OPTS)` после записи кэша
  // занятости), сменился только файл. Поведение не менялось.
  'packages/core/src/engine/orchestrator/context-flow.ts',
  // ADR-095 шаг O9b: инъекция медиа результатов тулов уехала в
  // `orchestrator/media.ts` — тот же сайт публикации сводки
  // (`serializeSession(updated, SUMMARY_SERIALIZE_OPTS)` после `addMessage`),
  // сменился только файл. Поведение не менялось.
  'packages/core/src/engine/orchestrator/media.ts',
  'packages/core/src/queue/processor.ts',
  // ADR-095 шаг S12: MCP-скоуп сессии уехал в под-фабрику — тот же сайт
  // публикации сводки (`PUT /:id/mcp` → `serializeSession(updatedSession,
  // SUMMARY_SERIALIZE_OPTS)`); в самой фабрике сессий публикаций документа
  // больше нет (только под-фабрики), поэтому `routes/sessions.ts` из списка снят.
  'packages/core/src/server/routes/sessions-scope.ts',
  // ADR-095 шаг S11: CRUD сессии уехал в под-фабрику; шаг S14 разделил её по
  // нормам размера — тот же сайт публикации сводки (`PATCH /:id` →
  // `serializeSession(resultSession, SUMMARY_SERIALIZE_OPTS)`) теперь живёт в
  // `routes/sessions-update.ts`, сменился только файл и имя фабрики.
  'packages/core/src/server/routes/sessions-update.ts',
  // ADR-095 шаг S5: оптимизация контекста уехала в под-фабрику — тот же сайт
  // публикации (`PATCH /:id/optimization` — сводка с `SUMMARY_SERIALIZE_OPTS`),
  // сменился только файл и имя фабрики. Поведение не менялось.
  'packages/core/src/server/routes/sessions-optimization.ts',
  // ADR-095 шаг S9: durable-метки просмотра уехали в под-фабрику — тот же сайт
  // публикации сводки (`POST /:id/view` → `serializeSession(fresh,
  // SUMMARY_SERIALIZE_OPTS)`), сменился только файл и имя фабрики.
  'packages/core/src/server/routes/sessions-messages.ts',
  // ADR-095 шаг S10: приём сообщения уехал в под-фабрику — тот же сайт
  // (`POST /:id/prompt` → `session.updated` сводкой после контекста терминала).
  'packages/core/src/server/routes/sessions-prompt.ts',
  // Единая публикация сводки (`publishSessionSummary`): один сайт на все
  // контуры, которым нужен `session.updated` документом (архив/отметка
  // «завершена», ToDo-хук, очередь). Появился при разборе PROP-154 вместо
  // копий `serializeSession(…, SUMMARY_SERIALIZE_OPTS)` по месту.
  'packages/core/src/sessions/session-events.ts',
];

/** Публикация, найденная в исходнике. */
interface PublishSlice {
  /** Путь от корня репозитория. */
  file: string;
  /** Номер строки начала вызова (1-based). */
  line: number;
  /** Текст вызова целиком (по балансу скобок). */
  text: string;
}

/** Рекурсивный обход исходников (детерминированный порядок). */
function listSources(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      result.push(...listSources(full));
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SOURCE_EXT.test(entry.name)) continue;
    if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) continue;
    result.push(full);
  }
  return result;
}

/**
 * Слайсы публикаций в одном исходнике: от `.publish(`/`.publishChunk(` до
 * закрывающей скобки вызова.
 */
function publishSlices(source: string): Array<{ index: number; text: string }> {
  const slices: Array<{ index: number; text: string }> = [];
  const callStart = /\.publish(?:Chunk)?\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callStart.exec(source)) !== null) {
    const start = match.index;
    const open = source.indexOf('(', start + match[0].length - 1);
    if (open < 0) continue;
    let depth = 0;
    let quote: string | null = null;
    let end = -1;
    for (let i = open; i < source.length; i += 1) {
      const ch = source[i]!;
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) continue;
    slices.push({ index: start, text: source.slice(start, end + 1) });
  }
  return slices;
}

/** Публикации события `event` в исходнике (по точному имени литерала). */
function eventSlices(file: string, source: string, event: string): PublishSlice[] {
  const literal = `'${event}'`;
  const literalDouble = `"${event}"`;
  const found: PublishSlice[] = [];
  for (const slice of publishSlices(source)) {
    if (!slice.text.includes(literal) && !slice.text.includes(literalDouble)) continue;
    const line = source.slice(0, slice.index).split(/\r?\n/).length;
    found.push({ file, line, text: slice.text });
  }
  return found;
}

/** Все публикации `session.updated` в сканируемых пакетах. */
function scanSessionUpdated(): PublishSlice[] {
  const result: PublishSlice[] = [];
  for (const absPath of listScanSources()) {
    const relPath = relative(REPO_ROOT, absPath).split('\\').join('/');
    result.push(...eventSlices(relPath, readFileSync(absPath, 'utf-8'), 'session.updated'));
  }
  return result;
}

/** Все исходники сканируемых пакетов (плоский список, детерминированный порядок). */
function listScanSources(): string[] {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) {
    const absRoot = resolve(REPO_ROOT, root);
    // Пакета/каталога может не быть в частичной выборке — перепись не падает.
    if (!existsSync(absRoot)) continue;
    files.push(...listSources(absRoot));
  }
  return files;
}

/**
 * Публикация несёт сводку, а не документ: `serializeSession(...)` только с
 * `includeMessages: false` (напрямую или через общую константу).
 *
 * Исключение — снимок из `SessionMeta` (`sessionFromMeta`): там сессия
 * собирается с заведомо пустой историей (`messages: []`), `child.session.updated`
 * несёт только id/настройки для подписки хаба и карточки прогона.
 */
function carriesSummaryOnly(slice: PublishSlice): boolean {
  if (!slice.text.includes('serializeSession(')) return true; // объект-патч, не документ
  if (slice.text.includes('sessionFromMeta(')) return true; // снимок метаданных (история пуста)
  return slice.text.includes('includeMessages: false') || slice.text.includes('SUMMARY_SERIALIZE_OPTS');
}

/** Человекочитаемый отчёт о нарушениях. */
function formatViolations(slices: readonly PublishSlice[]): string {
  return [
    '`session.updated` публикуется полным документом сессии (история в событии).',
    'Используй `serializeSession(session, SUMMARY_SERIALIZE_OPTS)` из `server/serialize.ts`.',
    ...slices.map((slice) => `  ${slice.file}:${slice.line}\n${slice.text.split('\n').map((l) => `    ${l}`).join('\n')}`),
  ].join('\n');
}

describe('session.updated: перепись публикаций без истории', () => {
  it('каждая публикация с serializeSession(...) содержит includeMessages: false', () => {
    const violations = scanSessionUpdated().filter((slice) => !carriesSummaryOnly(slice));
    expect(violations, formatViolations(violations)).toEqual([]);
  });

  it('публикации с документом живут в известных файлах (новый сайт — предмет ревью)', () => {
    const publishers = scanSessionUpdated()
      .filter((slice) => slice.text.includes('serializeSession('))
      .map((slice) => slice.file);
    const unique = [...new Set(publishers)].sort();
    expect(unique, 'новый файл публикует `session.updated` документом сессии — проверь, нужен ли он, и добавь его в KNOWN_PUBLISHERS').toEqual(
      [...KNOWN_PUBLISHERS].sort(),
    );
    // Перепись не должна выродиться в пустую: публикации с документом существуют.
    expect(publishers.length).toBeGreaterThanOrEqual(KNOWN_PUBLISHERS.length);
  });

  it('перепись видит все сайты `session.updated` (объекты-патчи не мешают)', () => {
    const all = scanSessionUpdated();
    // Патчи (`{session_id, name}`) допустимы и не требуют сериализации, но их
    // наличие не должно скрывать документ: проверяем, что сканер видит больше
    // сайтов, чем публикаций документа.
    expect(all.length).toBeGreaterThan(KNOWN_PUBLISHERS.length);
  });

  it('child.session.updated — снимок метаданных ребёнка, истории нет', () => {
    const slices = listScanSources().flatMap((absPath) => {
      const relPath = relative(REPO_ROOT, absPath).split('\\').join('/');
      return eventSlices(relPath, readFileSync(absPath, 'utf-8'), 'child.session.updated');
    });
    expect(slices.length).toBeGreaterThan(0);
    for (const slice of slices) {
      expect(carriesSummaryOnly(slice), formatViolations([slice])).toBe(true);
    }
  });

  it('self-check: детектор ловит публикацию документа без опций и пропускает сводку', () => {
    const sample = [
      "eventBus.publish(id, 'session.updated', serializeSession(updated));",
      "eventBus.publish(id, 'session.updated', serializeSession(updated, SUMMARY_SERIALIZE_OPTS));",
      "eventBus.publish(id, 'session.updated', serializeSession(updated, {",
      '  agentRegistry,',
      '  includeMessages: false,',
      '}));',
      "eventBus.publish(id, 'session.updated', { session_id: id, name: title });",
      "eventBus.publish(id, 'child.session.updated', serializeSession(child));",
    ].join('\n');
    const slices = publishSlices(sample);
    const sessionUpdated = slices.filter(
      (slice) => slice.text.includes("'session.updated'") && !slice.text.includes("'child.session.updated'"),
    );
    const violations = sessionUpdated.filter((slice) => !carriesSummaryOnly({ file: 'sample.ts', line: 0, text: slice.text }));
    // Нарушение ровно одно — первая строка (документ без опций).
    expect(violations).toHaveLength(1);
    expect(violations[0]!.text).toContain("'session.updated', serializeSession(updated))");
    // Многострочная публикация с опциями нарушением не считается.
    expect(violations.some((slice) => slice.text.includes('includeMessages: false'))).toBe(false);
  });
});
