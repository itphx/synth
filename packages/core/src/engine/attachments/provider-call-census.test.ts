/**
 * Перепись вызовов провайдера в движке (ADR-115).
 *
 * ## Зачем
 *
 * Доставка медиа привязана к **единственному шву** перед вызовом провайдера
 * (`attachments/prepare.ts#prepareRequestMessages`): маппинг истории кладёт
 * только ссылки (`LLMMessage.mediaRefs`), а байты появляются ровно на шве.
 * Любая точка вызова провайдера, забывшая подготовку, воспроизводит живой
 * дефект: сообщение с изображением, пришедшее «в разрыв» хода (steering,
 * ADR-104) или восстановленное из истории посреди хода (overflow/сжатие,
 * ADR-119), уходило модели текстом с плейсхолдером `[image: …]`.
 *
 * ## Что проверяем
 *
 * Сканируются исходники `packages/core/src/engine` (без `*.test.ts`,
 * `dist/`, `node_modules/`, `tmp/`). Каждый файл, где есть вызов
 * `.chat(`/`.chatAsync(`, обязан быть в allowlist ниже:
 *
 * - `seam` — файл сам зовёт шов подготовки (`prepareRequestMessages`,
 *   инъекцию `prepareRequestMedia` или шаговый seam `hydrateStepAttachments`);
 *   наличие маркера проверяется, иначе запись allowlist — ложь;
 * - `delegated` — файл делает вызов провайдера по контексту, который собран и
 *   подготовлен **другим** файлом — фазой подготовки хода (`phases/prepare-turn.ts`
 *   в цикле саб-агента, ADR-095 K2b/K2c). Маркер шва проверяется в файле-
 *   собственнике (`seamFile`): шов обязан существовать — «сложить» проверку
 *   ссылкой на файл без шва нельзя;
 * - `service` — путь без диалогового контекста (микро-LLM, суммаризация,
 *   debug-эхо, aux-обработка вложения, обёртка шлюза, контрактный харнесс).
 *
 * Новый вызов провайдера → тест красный: либо проведи его через шов, либо
 * добавь осмысленное пояснение, почему контекста диалога там нет.
 *
 * Нарушением считается **вызов**, а не упоминание: регулярка требует `(` после
 * имени метода, поэтому комментарии с `provider.chatAsync(messages, …)` не
 * срабатывают (строки-комментарии отсекаются отдельно).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень репозитория (`<repo>/synth`): тест лежит в `packages/core/src/engine/attachments`. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** Где искать вызовы провайдера. */
const SCAN_ROOTS = ['packages/core/src/engine'] as const;

/** Каталоги, в которые не заходим (артефакты сборки и мусор). */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'tmp', 'data']);

/** Расширения исходников. */
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;

/** Вызов провайдера: `provider.chat(`, `this._inner.chatAsync(`, `deps.chat(`. */
const PROVIDER_CALL = /\.(?:chat|chatAsync)\s*\(/;

/** Маркеры единственного шва доставки медиа (для `kind: 'seam'`). */
const SEAM_MARKERS = [
  'prepareRequestMessages(',
  'prepareRequestMedia',
  'hydrateStepAttachments(',
] as const;

/** Как файл относится к шву доставки медиа. */
interface CallSiteRule {
  /**
   * `seam` — файл зовёт шов; `service` — вызов без диалогового контекста;
   * `delegated` — вызов идёт по контексту, собранному/подготовленному **другим**
   * файлом (фаза подготовки хода), и шов обязан стоять там (см. `seamFile`).
   */
  readonly kind: 'seam' | 'service' | 'delegated';
  /** Почему это допустимо (пояснение обязательно, ≥ 10 символов). */
  readonly reason: string;
  /**
   * Только для `delegated`: файл-собственник шва — он **обязан** реально звать
   * шов подготовки (маркер проверяется там). Другого способа «сложить» шов
   * нет: удаление вызова шва из файла-собственника делает тест красным.
   */
  readonly seamFile?: string;
}

/** Allowlist: путь от корня репозитория → правило. */
const ALLOWED_CALL_SITES: Readonly<Record<string, CallSiteRule>> = {
  'packages/core/src/engine/orchestrator/phases/tool-loop-call.ts': {
    kind: 'delegated',
    reason: 'вызов шага основного цикла (ADR-095 O4b): контекст и медиа собраны фазой подготовки шага `phases/tool-loop-prepare.ts` (шов `deps.prepareRequestMedia`), своей сборки контекста здесь нет',
    seamFile: 'packages/core/src/engine/orchestrator/phases/tool-loop-prepare.ts',
  },
  'packages/core/src/engine/orchestrator/deps-wiring.ts': {
    kind: 'service',
    reason:
      'aux-вызов модели-обработчика вложения (`_deriveAttachment`): байты собираются здесь же из blob, контекста диалога нет (цикл хода вынесен в `phases/tool-loop-call.ts`); ADR-095 шаг O8b — медиа-конвейер переехал из `orchestrator.ts` вместе со сборщиками зависимостей',
  },
  'packages/core/src/engine/tools/task/phases/call-provider.ts': {
    kind: 'delegated',
    reason: 'фаза вызова провайдера: запрос и медиа подготовлены `phases/prepare-turn.ts` (шов `extra.prepareRequestMedia`)',
    seamFile: 'packages/core/src/engine/tools/task/phases/prepare-turn.ts',
  },
  'packages/core/src/engine/tools/task/phases/finalize/completed.ts': {
    kind: 'delegated',
    reason: 'QA-эскалация (ADR-034) в успешном финале перевызывает fallback-модель по последнему user-запросу прогона: контекст и медиа собраны фазой `phases/prepare-turn.ts`, своей сборки контекста здесь нет',
    seamFile: 'packages/core/src/engine/tools/task/phases/prepare-turn.ts',
  },
  'packages/core/src/engine/orchestrator/phases/process-finalize.ts': {
    kind: 'seam',
    reason: 'fallback-эскалация: контекст проходит `deps.prepareRequestMedia`',
  },
  'packages/core/src/engine/pipelines/executors/agent-step.ts': {
    kind: 'seam',
    reason: 'шаг пайплайна: вложения доставляет `hydrateStepAttachments` (тот же шов)',
  },
  'packages/core/src/engine/pipelines/attachments.ts': {
    kind: 'seam',
    reason: 'медиа шага пайплайна: `prepareRequestMessages` напрямую',
  },
  'packages/core/src/engine/gateway/gateway-provider.ts': {
    kind: 'service',
    reason: 'обёртка провайдера (guard/аудит/rate limit): транспорт, не сборка контекста',
  },
  'packages/core/src/engine/attachments/derive.ts': {
    kind: 'service',
    reason: 'aux-вызов модели-обработчика: байты собирает вызывающий, контекста диалога нет',
  },
  'packages/core/src/engine/context/optimizer.ts': {
    kind: 'service',
    reason: 'сжатие/суммаризация контекста: служебный вызов без диалоговых вложений',
  },
  'packages/core/src/engine/orchestrator/summarization.ts': {
    kind: 'service',
    reason: 'суммаризация истории: служебный вызов без диалоговых вложений',
  },
  'packages/core/src/engine/orchestrator/debug.ts': {
    kind: 'service',
    reason: 'debug-эхо ответа модели: диагностический вызов вне контекста диалога',
  },
  'packages/core/src/engine/router/micro/models/micro-llm-model.ts': {
    kind: 'service',
    reason: 'микро-LLM (классификация/маршрутизация): служебный текстовый вызов',
  },
  'packages/core/src/engine/router/quality-checker.ts': {
    kind: 'service',
    reason: 'QA-проверка ответа: служебный текстовый вызов',
  },
  'packages/core/src/engine/plugins/contract/harness.ts': {
    kind: 'service',
    reason: 'контрактный харнесс плагинов: тестовая обвязка, не цикл диалога',
  },
};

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
 * Строка — комментарий (или его продолжение), а не код.
 *
 * Перепись ищет **вызовы**, а не упоминания: пример вызова в doc-комментарии
 * нарушением не считается — иначе любая правка документации роняла бы тест.
 */
function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/** Найденный вызов провайдера. */
interface ProviderCallHit {
  /** Путь от корня репозитория. */
  file: string;
  /** Номер строки (1-based). */
  line: number;
  /** Текст строки (trim). */
  text: string;
}

/** Строки с вызовами провайдера в одном исходнике. */
function scanSource(relPath: string, source: string): ProviderCallHit[] {
  const hits: ProviderCallHit[] = [];
  source.split(/\r?\n/).forEach((line, index) => {
    if (isCommentLine(line)) return;
    if (!PROVIDER_CALL.test(line)) return;
    hits.push({ file: relPath, line: index + 1, text: line.trim() });
  });
  return hits;
}

/** Все вызовы провайдера в сканируемых каталогах + их исходники. */
function scanRepo(): { hits: ProviderCallHit[]; sources: Map<string, string> } {
  const hits: ProviderCallHit[] = [];
  const sources = new Map<string, string>();
  for (const root of SCAN_ROOTS) {
    const absRoot = resolve(REPO_ROOT, root);
    if (!existsSync(absRoot)) continue;
    for (const absPath of listSources(absRoot)) {
      const relPath = relative(REPO_ROOT, absPath).split('\\').join('/');
      const source = readFileSync(absPath, 'utf-8');
      sources.set(relPath, source);
      hits.push(...scanSource(relPath, source));
    }
  }
  return { hits, sources };
}

/** Человекочитаемый отчёт о нарушениях (`file:line` + подсказка). */
function formatViolations(hits: readonly ProviderCallHit[]): string {
  const lines = hits.map(
    (hit) => `  ${hit.file}:${hit.line} — ${hit.text}\n`
      + '    → проведи вызов через `prepareRequestMessages`/`prepareRequestMedia` '
      + 'или внеси файл в ALLOWED_CALL_SITES с пояснением (ADR-115)',
  );
  return [
    'Вызов провайдера без шва доставки медиа (ADR-115).',
    'Медиа доставляется единственным швом перед вызовом провайдера.',
    ...lines,
  ].join('\n');
}

describe('ADR-115: census вызовов провайдера в движке', () => {
  const { hits, sources } = scanRepo();
  const files = [...new Set(hits.map((hit) => hit.file))].sort();

  it('вызовы провайдера есть (перепись не пустая)', () => {
    expect(hits.length).toBeGreaterThan(0);
  });

  it('вне allowlist вызовов провайдера нет', () => {
    const violations = hits.filter((hit) => !(hit.file in ALLOWED_CALL_SITES));
    expect(violations, formatViolations(violations)).toEqual([]);
  });

  it('allowlist не шире фактических вызовов (мёртвых записей нет)', () => {
    expect(files).toEqual(Object.keys(ALLOWED_CALL_SITES).sort());
  });

  it('у каждой записи allowlist есть осмысленное пояснение', () => {
    for (const [file, rule] of Object.entries(ALLOWED_CALL_SITES)) {
      expect(rule.reason.length, `${file}: пустое пояснение`).toBeGreaterThan(10);
    }
  });

  it('каждая `seam`/`delegated`-запись действительно зовёт шов подготовки', () => {
    for (const [file, rule] of Object.entries(ALLOWED_CALL_SITES)) {
      if (rule.kind === 'service') continue;
      // `delegated` проверяется по файлу-собственнику шва: он обязан содержать
      // вызов шва, иначе запись — ложь (шов нигде не исполняется).
      const owner = rule.kind === 'delegated' ? rule.seamFile : file;
      expect(owner, `${file}: у delegated-записи не указан seamFile`).toBeTruthy();
      const source = sources.get(owner as string) ?? '';
      const hasMarker = SEAM_MARKERS.some((marker) => source.includes(marker));
      expect(hasMarker, `${file} (шов: ${String(owner)}): заявлен как seam/delegated, но шов не вызывается`).toBe(true);
    }
  });

  it('`delegated` не подменяет `seam`: собственник шва — отдельный файл в переписи', () => {
    for (const [file, rule] of Object.entries(ALLOWED_CALL_SITES)) {
      if (rule.kind !== 'delegated') {
        expect(rule.seamFile, `${file}: seamFile только для delegated`).toBeUndefined();
        continue;
      }
      expect(rule.seamFile, `${file}: delegated без seamFile`).toBeTruthy();
      expect(rule.seamFile, `${file}: delegated не может ссылаться на себя`).not.toBe(file);
    }
  });

  it('self-check: детектор ловит новые вызовы и не считает комментарии', () => {
    const sample = [
      'const x = 1;',
      'for await (const chunk of provider.chatAsync(messages, system)) {}',
      'const response = await provider.chat([{ role: "user", content: "" }]);',
      '// await provider.chatAsync(messages, system) — пример в комментарии',
      ' * await someProvider.chat(messages)',
      'yield* this._inner.chatAsync(messages);',
    ].join('\n');
    expect(scanSource('packages/core/src/engine/new-path.ts', sample).map((hit) => hit.line))
      .toEqual([2, 3, 6]);
  });
});
