/**
 * ADR-100/ADR-164: разбор и подготовка пакета расширения (`synth.pack`) —
 * хелперы установки, вынесенные из `routes/packs.ts` (ADR-095: шов вместо
 * роста god-объекта).
 */
import {
  packManifestSchema,
  parseFrontmatter,
  pipelineDefinitionSchema,
} from '@itphx/synth-shared';
import type {
  PackAgentProvide,
  PackManifest,
  PackMcpProvide,
  PackPipelineProvide,
  PackSkillProvide,
} from '@itphx/synth-shared';
import type { PipelineDefinitionRecord } from '../../storage/ports/pipeline-repository.js';
import type { PackInstallationProvides } from '../../storage/ports/pack-repository.js';
import { readSecretValues } from './pack-mcp.js';

/** Нормализация пути файла пакета: без ведущих `./` и `/`. */
export function normalizePackPath(path: string): string {
  return path.replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * Стабильный id правила маршрутизации для шага пайплайна.
 *
 * Имя пакета может быть scoped npm-именем (`@scope/name`), а id правила не
 * допускает `/` и `\` (защита от path traversal в `RouteRuleStore`), поэтому
 * небезопасные символы заменяются на `-`. Человекочитаемое имя правила
 * (`pack:<pack>:<pipeline>:<step>`) сохраняется как есть — по нему же
 * выполняется каскадное удаление при снятии пакета.
 */
export function packRuleId(packName: string, pipelineId: string, stepId: string): string {
  const safe = (value: string): string =>
    value
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/\.{2,}/g, '.')
      .replace(/^[-.]+/, '');
  return `pack-${safe(packName)}-${safe(pipelineId)}-${safe(stepId)}`;
}

/** Префикс имён правил, порождённых пакетом. */
export function packRuleNamePrefix(packName: string): string {
  return `pack:${packName}:`;
}

/** Имя файла роли агента — тот же дефолт, что в `createAgentRoutes`. */
export function roleFileName(agentId: string, contextFile?: string): string {
  return contextFile || `${agentId.toUpperCase()}.md`;
}

/**
 * Имя файла роли — «плоское» (без путей и `..`): файл пишется в
 * `{dataDir}/context/roles/`, и имя с путём ушло бы за пределы каталога.
 */
export function isSafeRoleFileName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('..') || name.includes('/') || name.includes('\\')) return false;
  return true;
}

/** Тело запроса установки (сырое). */
interface PackInstallBody {
  manifest?: unknown;
  files?: Record<string, unknown>;
  /** ADR-163: значения секретов пакета — **write-only** (нигде не сохраняются). */
  secretValues?: Record<string, unknown>;
}

/**
 * Разбор тела установки: манифест (сырой объект) + карта файлов + значения
 * секретов (ADR-164, write-only — разбор `readSecretValues`).
 *
 * Неизвестные/нестроковые файлы отбрасываются (в лог не попадают). Проблемы
 * `secretValues` собираются отдельно и **без значений** — только имена.
 */
export function readInstallBody(body: unknown): {
  manifest: unknown;
  files: Record<string, string>;
  secretValues: Record<string, string>;
  secretValuesProblems: string[];
} {
  const raw = (typeof body === 'object' && body !== null && !Array.isArray(body)
    ? body
    : {}) as PackInstallBody;
  const manifest = raw.manifest;
  const files: Record<string, string> = {};
  if (typeof raw.files === 'object' && raw.files !== null && !Array.isArray(raw.files)) {
    for (const [path, content] of Object.entries(raw.files)) {
      if (typeof content !== 'string') continue;
      files[normalizePackPath(path)] = content;
    }
  }
  const { values: secretValues, problems: secretValuesProblems } = readSecretValues(
    raw.secretValues,
  );
  return { manifest, files, secretValues, secretValuesProblems };
}

/**
 * Сырые (не схемой обрезанные) вклады пакета — нужны для полей, которых нет в
 * контракте манифеста (`provides.agents[].contextFile`, `provides.mcp[].command`).
 * Отсутствие — не ошибка (схема обязательных полей не требует).
 */
export function rawProvides(manifest: unknown): Record<string, unknown> {
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return {};
  const provides = (manifest as { provides?: unknown }).provides;
  if (typeof provides !== 'object' || provides === null || Array.isArray(provides)) return {};
  return provides as Record<string, unknown>;
}

/**
 * Массив объектов из сырого поля `provides`.
 *
 * Legacy-форма (`provides.mcp` — одиночный объект, как у уже выпущенных
 * манифестов `synth-media`/`synth-gateway-telegram`) разворачивается в массив
 * — так же, как это делает `normalizePackProvides` в shared.
 */
export function rawList(provides: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = provides[key];
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && !Array.isArray(item),
    );
  }
  if (typeof value === 'object' && value !== null) {
    return [value as Record<string, unknown>];
  }
  return [];
}

/**
 * Подготовленный пакет: нормализованный манифест + сырые вклады.
 *
 * Нормализованный манифест — результат `packManifestSchema` (legacy-форма
 * `provides.mcp` уже развёрнута в массив, списки дополнены дефолтами).
 * Сырые вклады нужны для полей, которых нет в контракте манифеста
 * (`provides.agents[].contextFile`, `provides.mcp[].command`) — они
 * сопоставляются с нормализованными по индексу.
 */
export interface PreparedPack {
  /** Нормализованный манифест (после zod-парсинга). */
  manifest: PackManifest;
  /** Сырые вклады `agents`/`mcp` (по индексу). */
  raw: { agents: Record<string, unknown>[]; mcp: Record<string, unknown>[] };
}

/**
 * Нормализация манифеста пакета. `null` — манифест не проходит схему
 * (проблемы уже перечислены вызывающей стороной).
 */
export function preparePack(raw: unknown): PreparedPack | null {
  const parsed = packManifestSchema.safeParse(raw);
  if (!parsed.success) return null;
  const provides = rawProvides(raw);
  return {
    manifest: parsed.data as PackManifest,
    raw: {
      agents: rawList(provides, 'agents'),
      mcp: rawList(provides, 'mcp'),
    },
  };
}

/**
 * Определение пайплайна без служебных timestamps (то, что кладём в порт;
 * `createdAt`/`updatedAt` проставляются при сохранении).
 */
export type PipelineDefinitionInput = Omit<PipelineDefinitionRecord, 'createdAt' | 'updatedAt'>;

/**
 * Определение пайплайна из вклада пакета: inline `definition` либо файл `path`.
 *
 * Файл — JSON или YAML. YAML разбирается **общим** frontmatter-парсером
 * (`parseFrontmatter` в shared, внутри — js-yaml): новой зависимости в core
 * нет (ADR-126 §14 — тот же приём у bundles).
 */
export function resolvePipelineDefinition(
  provide: PackPipelineProvide,
  files: Record<string, string>,
): { definition: PipelineDefinitionInput } | { problem: string } {
  if (provide.definition) {
    return { definition: provide.definition as PipelineDefinitionInput };
  }
  if (!provide.path) {
    return { problem: `Пайплайн «${provide.id}»: не задан definition/path` };
  }
  const raw = files[normalizePackPath(provide.path)];
  if (raw === undefined) {
    return { problem: `Пайплайн «${provide.id}»: файл «${provide.path}» не найден в пакете` };
  }
  const parsed = parsePipelineFile(raw);
  if ('problem' in parsed) {
    return { problem: `Пайплайн «${provide.id}»: ${parsed.problem}` };
  }
  return { definition: parsed.definition };
}

/** Разбор файла определения пайплайна (JSON или YAML). */
export function parsePipelineFile(
  raw: string,
): { definition: PipelineDefinitionInput } | { problem: string } {
  const trimmed = raw.trim();
  let data: unknown;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      data = JSON.parse(trimmed);
    } catch (err) {
      return { problem: `некорректный JSON (${err instanceof Error ? err.message : String(err)})` };
    }
  } else {
    // YAML: общий frontmatter-парсер shared (js-yaml внутри) — новая зависимость
    // в core не появляется. Невалидный YAML → issues, а не исключение.
    const wrapped = trimmed.startsWith('---') ? raw : `---\n${raw}\n---\n`;
    const fm = parseFrontmatter(wrapped);
    if (fm.issues.length > 0) {
      return { problem: `некорректный YAML (${fm.issues[0]?.message ?? 'ошибка разбора'})` };
    }
    data = fm.data;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { problem: 'определение пайплайна — не объект' };
  }
  // Контракт определения — общий (`pipelineDefinitionSchema`, ADR-051/ADR-100).
  const parsed = pipelineDefinitionSchema.safeParse(data);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.join('.') ?? '';
    return {
      problem: `некорректное определение пайплайна${path ? ` (${path})` : ''}: ${first?.message ?? 'ошибка валидации'}`,
    };
  }
  return { definition: parsed.data as PipelineDefinitionInput };
}


/** PROP-165 §3: потолок длины адреса стенда UI аддона (`uiBaseUrl`). */
export const PACK_UI_BASE_URL_MAX = 512;

/**
 * Есть пробел (0x20) или управляющий символ (0x00–0x1f, 0x7f)?
 * Без control-символов в регулярке (`no-control-regex`).
 */
export function hasSpaceOrControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Есть управляющий символ (0x00–0x1f, 0x7f)? */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * PROP-165 §3: валидация и нормализация `uiBaseUrl` — адреса стенда UI аддона.
 *
 * Только `http(s)`, без пробелов и управляющих символов, без userinfo,
 * query/hash, длина ≤ 512; завершающие `/` снимаются
 * (`https://addon/base/` → `https://addon/base`).
 */
export function normalizePackUiBaseUrl(
  raw: unknown,
): { value: string } | { problem: string } {
  if (typeof raw !== 'string' || raw === '') {
    return { problem: 'uiBaseUrl: ожидается непустая строка http(s)-URL' };
  }
  if (raw.length > PACK_UI_BASE_URL_MAX) {
    return { problem: `uiBaseUrl: адрес длиннее ${PACK_UI_BASE_URL_MAX} символов` };
  }
  if (hasSpaceOrControl(raw)) {
    return { problem: 'uiBaseUrl: пробелы и управляющие символы недопустимы' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: 'uiBaseUrl: некорректный URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { problem: 'uiBaseUrl: допустимы только протоколы http и https' };
  }
  if (!url.hostname) {
    return { problem: 'uiBaseUrl: не указан хост' };
  }
  if (url.username || url.password) {
    return { problem: 'uiBaseUrl: userinfo (логин/пароль) в адресе недопустим' };
  }
  if (url.search || url.hash) {
    return { problem: 'uiBaseUrl: query и hash в адресе недопустимы' };
  }
  const path = url.pathname.replace(/\/+$/, '');
  return { value: `${url.origin}${path}` };
}

/**
 * Планируемые вклады пакета (для записи `pending_approval`): что пакет
 * поставит после одобрения. Фактические id установленных сущностей
 * фиксируются при фактической установке.
 */
export function planProvides(manifest: PackManifest): PackInstallationProvides {
  return {
    agents: manifest.provides.agents.map((agent: PackAgentProvide) => agent.id),
    skills: manifest.provides.skills.map((skill: PackSkillProvide) => skill.name),
    mcp: manifest.provides.mcp.map((mcp: PackMcpProvide) => mcp.name),
    pipelines: manifest.provides.pipelines.map((p: PackPipelineProvide) => p.id),
  };
}
