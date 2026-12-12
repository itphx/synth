/**
 * Перепись точек, создающих провайдера/делающих LLM-вызов в контуре пайплайнов
 * (ADR-101 §4 × ACL моделей/allowlist проекта/`MODEL_DISABLED`).
 *
 * ## Зачем (дефект аудита 0.14.0, F-3/F-4)
 *
 * Шаг пайплайна — второй LLM-контур инстанса, и он **не** проходит через
 * подготовку хода сессии (`process-setup.ts`), где живут проверки ACL модели,
 * проектного allowlist и `MODEL_DISABLED`. Проверка пары обязана стоять там,
 * где создаётся провайдер для шага (`resolvePipelineStepProvider` →
 * `enforcePipelineStepAccess`), иначе новый шаг/новая точка сборки снова
 * обойдёт запреты — ровно тот класс дефекта, который закрывает эта перепись.
 *
 * ## Что проверяем
 *
 * 1. Сканируются исходники `packages/core/src/engine/pipelines` (без
 *    `*.test.ts`). Файл, где провайдер **создаётся** (`ProviderFactory.create(`,
 *    `createProvider(`) или **вызывается** (`chat(`/`chatAsync(`), обязан быть в
 *    allowlist:
 *    `gated` — путь проходит проверку пары (маркер проверяется, иначе запись
 *    allowlist — ложь), `exception` — осознанное исключение с причиной.
 * 2. Обе точки сборки (движок пайплайнов ядра и `backend/app/deps.ts`)
 *    обязаны связывать резолвер шага с проверкой (`access` с
 *    `resolveModelEnabled` и `modelAccess`) — иначе проверка есть, но выключена
 *    во всём инстансе. Точка сборки ядра с ADR-095 (шаг 9) — доменный сборщик
 *    `server/app/pipeline-services.ts` (раньше — `server/app/deps.ts`): перепись
 *    следит за местом проводки, а не за именем файла-контейнера.
 *
 * Новый файл с созданием провайдера/LLM-вызовом в контуре пайплайна → тест
 * красный: либо проведи его через `resolvePipelineStepProvider`, либо внеси в
 * allowlist с осмысленным пояснением.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Корень репозитория (`<repo>/synth`): тест лежит в `packages/core/src/engine/pipelines`. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** Где искать создание провайдера/LLM-вызовы контура пайплайнов. */
const SCAN_ROOTS = ['packages/core/src/engine/pipelines'] as const;

/** Точки сборки: резолвер шага обязан получить политику доступа. */
const ASSEMBLY_ROOTS = [
  // ADR-095 (шаг 9): движок пайплайнов ядра и его резолвер шага собираются в
  // доменном сборщике `app/pipeline-services.ts` (раньше — `server/app/deps.ts`).
  'packages/core/src/server/app/pipeline-services.ts',
  // ADR-095 (backend, шаг B8): та же проводка в managed-контуре переехала из
  // `backend/src/app/deps.ts` в свой доменный сборщик — перепись следит за
  // местом проводки, а не за именем файла-контейнера.
  'packages/backend/src/app/pipeline-services.ts',
] as const;

/** Артефакты сборки и мусор — не заходим. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'tmp', 'data']);
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;

/** Создание провайдера и вызов модели (комментарии отсекаются отдельно). */
const PROVIDER_SITE = /ProviderFactory\.create\s*\(|createProvider\s*\(|\.(?:chat|chatAsync)\s*\(/;

/** Маркеры проверки пары/агента шага (для `kind: 'gated'`). */
const GATED_MARKERS = [
  'enforcePipelineStepAccess(',
  'llm.resolveProvider(',
] as const;

interface CallSiteRule {
  /** `gated` — путь проходит проверку пары; `exception` — исключение с причиной. */
  readonly kind: 'gated' | 'exception';
  /** Почему так (≥ 10 символов). */
  readonly reason: string;
}

const ALLOWED_SITES: Readonly<Record<string, CallSiteRule>> = {
  'packages/core/src/engine/pipelines/step-provider.ts': {
    kind: 'gated',
    reason: 'единственная точка создания провайдера шага: `enforcePipelineStepAccess` перед `createProvider`',
  },
  'packages/core/src/engine/pipelines/executors/agent-step.ts': {
    kind: 'gated',
    reason: 'LLM-вызов шага: провайдер из `ctx.llm.resolveProvider` (проверка пары — в резолвере)',
  },
  'packages/core/src/engine/pipelines/attachments.ts': {
    kind: 'exception',
    reason: 'aux-модель обработки вложения шага: пара из настроек инстанса (attachments.modalityModels), а не выбор агента/проекта — как aux-вызовы хода',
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

/** Строка — комментарий (перепись ищет код, а не упоминания). */
function isCommentLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

interface SiteHit {
  file: string;
  line: number;
  text: string;
}

function scanSource(relPath: string, source: string): SiteHit[] {
  const hits: SiteHit[] = [];
  source.split(/\r?\n/).forEach((line, index) => {
    if (isCommentLine(line)) return;
    if (!PROVIDER_SITE.test(line)) return;
    hits.push({ file: relPath, line: index + 1, text: line.trim() });
  });
  return hits;
}

function scanRepo(): { hits: SiteHit[]; sources: Map<string, string> } {
  const hits: SiteHit[] = [];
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

describe('ADR-101 §4: перепись LLM-точек контура пайплайнов', () => {
  const { hits, sources } = scanRepo();
  const files = [...new Set(hits.map((hit) => hit.file))].sort();

  it('точки создания провайдера/LLM-вызова есть (перепись не пустая)', () => {
    expect(hits.length).toBeGreaterThan(0);
  });

  it('вне allowlist точек нет', () => {
    const violations = hits.filter((hit) => !(hit.file in ALLOWED_SITES));
    expect(
      violations,
      [
        'Провайдер шага пайплайна создаётся/вызывается без проверки пары.',
        'Проведи файл через `resolvePipelineStepProvider` (`step-access.ts`)',
        'или внеси его в ALLOWED_SITES с осмысленной причиной.',
        ...violations.map((hit) => `  ${hit.file}:${hit.line} — ${hit.text}`),
      ].join('\n'),
    ).toEqual([]);
  });

  it('allowlist не шире фактических точек (мёртвых записей нет)', () => {
    expect(files).toEqual(Object.keys(ALLOWED_SITES).sort());
  });

  it('у каждой записи allowlist есть осмысленное пояснение', () => {
    for (const [file, rule] of Object.entries(ALLOWED_SITES)) {
      expect(rule.reason.length, `${file}: пустое пояснение`).toBeGreaterThan(10);
    }
  });

  it('каждая `gated`-запись действительно проходит проверку пары', () => {
    for (const [file, rule] of Object.entries(ALLOWED_SITES)) {
      if (rule.kind !== 'gated') continue;
      const source = sources.get(file) ?? '';
      const hasMarker = GATED_MARKERS.some((marker) => source.includes(marker));
      expect(hasMarker, `${file}: заявлен как gated, но проверки пары нет`).toBe(true);
    }
  });

  it('обе точки сборки связывают резолвер шага с политикой доступа', () => {
    for (const file of ASSEMBLY_ROOTS) {
      const absPath = resolve(REPO_ROOT, file);
      // Урезанный чекаут (только core) — проверять нечего; в полном репозитории
      // файл есть всегда, и тогда запись обязательна.
      if (!existsSync(absPath)) continue;
      const source = readFileSync(absPath, 'utf-8');
      expect(source.includes('resolvePipelineStepProvider('), `${file}: резолвер шага не используется`).toBe(true);
      expect(source.includes('access: {'), `${file}: резолвер шага без политики доступа (access)`).toBe(true);
      expect(source.includes('resolveModelEnabled'), `${file}: не передан resolveModelEnabled`).toBe(true);
      expect(source.includes('modelAccess: modelAccessGate'), `${file}: не передан modelAccess (ACL каталога)`).toBe(true);
    }
  });

  it('self-check: детектор ловит создание провайдера и вызовы, но не комментарии', () => {
    const sample = [
      'const p = ProviderFactory.create(name, cfg);',
      '// ProviderFactory.create(name, cfg) — пример в комментарии',
      ' * await provider.chat(messages)',
      'const r = await provider.chatAsync(messages, system);',
      'const created = deps.createProvider(name, cfg);',
      'const other = resolveProvider(ctx);',
    ].join('\n');
    expect(scanSource('packages/core/src/engine/pipelines/new-path.ts', sample).map((hit) => hit.line))
      .toEqual([1, 4, 5]);
  });
});
