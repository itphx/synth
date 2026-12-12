/**
 * Перепись сборок доменных резолверов восстановления хода (ADR-155, аддендум
 * B1/B2).
 *
 * ## Зачем
 *
 * Резолверы (`question` — durable-запись вопроса, `approval` — durable-ожидание
 * подтверждения) зовут **два** цикла: основной ход (`orchestrator._repairOpenCalls` →
 * `orchestrator/resume-open-calls.ts`, ADR-095 шаг O5b-2) и прогон саб-агента
 * (`tools/task/run-cycle.ts`, в том числе ребёнок, поднятый boot-восстановлением).
 * История болезни: у ребёнка резолверы не подключались вовсе (передавалась
 * только стратегия тула), и висевшие в дочерней сессии вопрос/подтверждение
 * закрывались tombstone'ом вместо доигрывания.
 *
 * Поэтому сборка **одна** — `createTurnRepairResolvers` в
 * `orchestrator/turn-repair-resolvers.ts`. Этот тест — гейт: как только кто-то
 * соберёт цепочку по месту (`createQuestionResolver(...)` +
 * `createApprovalResolver(...)`), порядок «вопрос → подтверждение», поиск записи
 * по `tool_call_id` и `RESUME_UNSUPPORTED_TOOLS` разъедутся между циклами
 * снова.
 *
 * ## Что проверяем
 *
 *  - прямые вызовы `createQuestionResolver(`/`createApprovalResolver(` вне файла,
 *    где они объявлены, — нарушение (комментарии не считаются: регулярка требует
 *    `(` сразу после имени);
 *  - оба цикла **действительно** подключают фабрику (положительная половина:
 *    иначе гейт проходил бы на пустом месте).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень репозитория (`<repo>/synth`): тест лежит в `packages/core/src/engine/orchestrator`. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** Корни сканирования — весь домен ядра. */
const SCAN_ROOTS = ['packages/core/src'] as const;

/** Каталоги, в которые не заходим (артефакты сборки и мусор). */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'tmp', 'data']);

const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;

/** Файл, в котором резолверы объявлены и где их сборка разрешена. */
const RESOLVERS_FILE = 'packages/core/src/engine/orchestrator/turn-repair-resolvers.ts';

/** Вызовы конкретных резолверов (сборка по месту) — запрещены вне их модуля. */
const FORBIDDEN_CALLS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'createQuestionResolver(', pattern: /createQuestionResolver\(/ },
  { label: 'createApprovalResolver(', pattern: /createApprovalResolver\(/ },
];

/** Файлы с исходниками (без тестов — образцы строк в них нарушением не считаются). */
function collectSources(): string[] {
  const out: string[] = [];
  const walk = (absDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(absDir, entry.name));
        continue;
      }
      if (!SOURCE_EXT.test(entry.name)) continue;
      if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) continue;
      out.push(join(absDir, entry.name));
    }
  };
  for (const root of SCAN_ROOTS) walk(join(REPO_ROOT, root));
  return out;
}

describe('ADR-155: единая сборка доменных резолверов', () => {
  it('резолверы собираются только через `createTurnRepairResolvers`', () => {
    const violations: string[] = [];
    for (const absPath of collectSources()) {
      const rel = relative(REPO_ROOT, absPath).split('\\').join('/');
      if (rel === RESOLVERS_FILE) continue;
      const source = readFileSync(absPath, 'utf8');
      const lines = source.split('\n');
      for (const rule of FORBIDDEN_CALLS) {
        lines.forEach((line, index) => {
          // Комментарий-упоминание (без вызова) не нарушение: регулярка уже
          // требует `(` сразу после имени.
          if (!rule.pattern.test(line)) return;
          violations.push(`${rel}:${index + 1} — ${rule.label}`);
        });
      }
    }

    expect(violations, [
      'Сборка резолверов восстановления хода должна быть одна',
      `(${RESOLVERS_FILE} → createTurnRepairResolvers).`,
      'Второй цикл (основной ход / саб-агент) подключает фабрику, а не собирает',
      'резолверы заново: иначе порядок «вопрос → подтверждение», поиск записи по',
      '`tool_call_id` и RESUME_UNSUPPORTED_TOOLS разъедутся между циклами.',
      '',
      ...violations,
    ].join('\n')).toEqual([]);
  });

  it('оба цикла подключают фабрику (положительная половина гейта)', () => {
    const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');
    const callSites = [
      // ADR-095 (шаг O5b-2): основной ход зовёт фабрику из вынесенного модуля
      // (`repairOpenCalls`); фасад остаётся точкой входа (`_repairOpenCalls`).
      'packages/core/src/engine/orchestrator/resume-open-calls.ts',
      'packages/core/src/engine/tools/task/run-cycle.ts',
    ];
    for (const rel of callSites) {
      expect(read(rel), `${rel} не подключает единую фабрику резолверов`)
        .toContain('createTurnRepairResolvers(');
    }
  });
});
