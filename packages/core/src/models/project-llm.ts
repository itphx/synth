/**
 * Проектные ограничения LLM (п.13): дефолтный агент/модель проекта и allowlist
 * агентов/моделей — **одна правда** о том, «что разрешено в проекте».
 *
 * ## Зачем отдельный модуль
 *
 * Правило «сессия проекта не выходит за списки проекта» спрашивают четыре
 * контура: создание сессии (`POST /sessions`), правка настроек
 * (`PATCH /sessions/:id`), движок (шаг подготовки хода — fail-closed для уже
 * существующих сессий) и списки каталога (`GET /agents`/`GET /models` с
 * `project_id`). Своё правило в каждом = расхождение (UI показал бы агента,
 * а ход получил отказ).
 *
 * ## Семантика (как у `ModelConfig.access.allow*`)
 *
 * Ограничение включается **непустым** списком: `[]`/отсутствие поля —
 * «ограничения нет». Мусор в JSON (нестроковые элементы, пустые строки)
 * нормализуется на чтении: битая запись не должна ни падать, ни превращаться
 * в «запрещено всё».
 *
 * ## Что именно запрещено
 *
 * - агент вне `allowedAgents` → `AGENT_FORBIDDEN` (`403` на HTTP,
 *   `agent_forbidden` в движке);
 * - пара `provider`/`model` вне `allowedModels` → `MODEL_FORBIDDEN`
 *   (`403` на HTTP, `model_forbidden` в движке).
 *
 * Пустая половина пары не проверяется: неполная пара резолвится каталогом/
 * роутером (`resolveAgentModelPair`), и отказ здесь подменил бы диагностику
 * «модель не найдена» чужой ошибкой.
 */
import { REASONING_LEVELS, SESSION_MODES } from '@itphx/synth-shared';
import type { Project, ProjectLlmSettings, ReasoningLevel, SessionMode } from '@itphx/synth-shared';

/** Пара «провайдер/модель» (каталожная ссылка). */
export interface ProjectLlmPair {
  provider: string;
  model: string;
}

/**
 * Нормализованные проектные ограничения: только непустые значения.
 *
 * `undefined` — ограничений и дефолтов нет (проект не настроен либо запись
 * битая/пустая) — вызывающий работает по прежнему пути.
 */
export interface ProjectLlmConstraints {
  defaultAgent?: string;
  defaultModel?: ProjectLlmPair;
  allowedAgents?: string[];
  allowedModels?: ProjectLlmPair[];
  /** Уровень размышлений по умолчанию новых сессий проекта. */
  defaultReasoningLevel?: ReasoningLevel;
  /** Режим сессии по умолчанию новых сессий проекта. */
  defaultMode?: SessionMode;
}

/** Список непустых строк из «мусора»: нестроковые/пустые игнорируются. */
function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (value === '' || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

/** Пара из «мусора»: обе половины — непустые строки, иначе `undefined`. */
function pairOf(raw: unknown): ProjectLlmPair | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
  const model = typeof source.model === 'string' ? source.model.trim() : '';
  if (!provider || !model) return undefined;
  return { provider, model };
}

/** Список пар (дедуплицированный по `provider/model`). */
function pairList(raw: unknown): ProjectLlmPair[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectLlmPair[] = [];
  for (const item of raw) {
    const pair = pairOf(item);
    if (!pair) continue;
    if (out.some((p) => p.provider === pair.provider && p.model === pair.model)) continue;
    out.push(pair);
  }
  return out;
}

/** Значение из допустимого списка (с обрезкой краёв); мусор → `undefined`. */
function enumOf<T extends string>(raw: unknown, allowed: readonly T[]): T | undefined {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return undefined;
  return (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/** Ключ пары для сравнения (`provider/model`). */
export function projectPairKey(pair: ProjectLlmPair): string {
  return `${pair.provider}/${pair.model}`;
}

/**
 * Нормализация секции `project.llm` из хранилища (запись читается как
 * `unknown`: JSON-файл мог быть правлен руками).
 */
export function normalizeProjectLlm(raw: unknown): ProjectLlmConstraints | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;

  const out: ProjectLlmConstraints = {};
  const defaultAgent = typeof source.defaultAgent === 'string' ? source.defaultAgent.trim() : '';
  if (defaultAgent) out.defaultAgent = defaultAgent;
  const defaultModel = pairOf(source.defaultModel);
  if (defaultModel) out.defaultModel = defaultModel;
  const allowedAgents = stringList(source.allowedAgents);
  if (allowedAgents.length > 0) out.allowedAgents = allowedAgents;
  const allowedModels = pairList(source.allowedModels);
  if (allowedModels.length > 0) out.allowedModels = allowedModels;
  // Новые умолчания (`defaultReasoningLevel`/`defaultMode`): неизвестное значение
  // или мусор — игнорируется (как остальные поля).
  const defaultReasoningLevel = enumOf(source.defaultReasoningLevel, REASONING_LEVELS);
  if (defaultReasoningLevel) out.defaultReasoningLevel = defaultReasoningLevel;
  const defaultMode = enumOf(source.defaultMode, SESSION_MODES);
  if (defaultMode) out.defaultMode = defaultMode;

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Проектные ограничения LLM по проекту — **единственный** резолвер, который
 * спрашивают все точки принуждения (HTTP-роуты, движок, фильтры списков).
 */
export function resolveProjectConstraints(
  project: Project | ProjectLlmSettings | null | undefined,
): ProjectLlmConstraints | undefined {
  if (!project || typeof project !== 'object') return undefined;
  return normalizeProjectLlm((project as Project).llm ?? null);
}

/**
 * Разрешён ли агент в проекте.
 *
 * `constraints` нет или `allowedAgents` пуст — разрешён (ограничения нет).
 */
export function isAgentAllowedInProject(
  constraints: ProjectLlmConstraints | undefined,
  agentRole: string | null | undefined,
): boolean {
  const allowed = constraints?.allowedAgents;
  if (!allowed || allowed.length === 0) return true;
  const role = agentRole?.trim();
  if (!role) return false;
  return allowed.includes(role);
}

/**
 * Разрешена ли пара в проекте.
 *
 * `constraints` нет или `allowedModels` пуст — разрешена. Неполная пара
 * (`provider`/`model` пусты) не блокируется: пара достраивается каталогом
 * (`resolveAgentModelPair`), и отказ здесь подменил бы её диагностику.
 */
export function isModelAllowedInProject(
  constraints: ProjectLlmConstraints | undefined,
  provider: string | null | undefined,
  model: string | null | undefined,
): boolean {
  const allowed = constraints?.allowedModels;
  if (!allowed || allowed.length === 0) return true;
  const p = provider?.trim();
  const m = model?.trim();
  if (!p || !m) return true;
  return allowed.some((pair) => pair.provider === p && pair.model === m);
}

/**
 * Дефолтная пара проекта, если она допустима как замена: задана и входит в
 * `allowedModels` (иначе подмена нарушила бы тот же список).
 */
export function projectDefaultModelIfAllowed(
  constraints: ProjectLlmConstraints | undefined,
): ProjectLlmPair | undefined {
  const pair = constraints?.defaultModel;
  if (!pair) return undefined;
  return isModelAllowedInProject(constraints, pair.provider, pair.model) ? pair : undefined;
}

/**
 * Дефолтный агент проекта, если он допустим как замена: задан и входит в
 * `allowedAgents`.
 */
export function projectDefaultAgentIfAllowed(
  constraints: ProjectLlmConstraints | undefined,
): string | undefined {
  const agent = constraints?.defaultAgent;
  if (!agent) return undefined;
  return isAgentAllowedInProject(constraints, agent) ? agent : undefined;
}

/**
 * Ограничения проекта через резолвер секции (`getProjectLlm` фабрики) —
 * best-effort: нет параметра/резолвера, проекта нет, хранилище недоступно или
 * резолвер бросил — `undefined` («ограничений нет», поведение прежних версий).
 *
 * Зачем общий шов: списки каталога (`GET /models|/agents?project_id=…`) — не
 * место для 500 из-за недоступного проекта; синхронное исключение резолвера
 * тоже гасится (поэтому не `Promise.resolve(...).catch`, который ловит только
 * reject).
 */
export async function loadProjectConstraints(
  projectId: string | null | undefined,
  resolver: ((projectId: string) => unknown | Promise<unknown>) | undefined,
): Promise<ProjectLlmConstraints | undefined> {
  const id = projectId?.trim();
  if (!id || !resolver) return undefined;
  try {
    return normalizeProjectLlm(await resolver(id));
  } catch {
    return undefined;
  }
}
