/**
 * Провайдер памяти плагина (`MemoryProvider-lite`) — слой доставки поверх
 * `facade.memory`.
 *
 * Ядро владеет данными памяти (порты `MemoryFactRepository`/
 * `MemoryIndexRepository`, ADR-096), плагин — логикой памяти (PROP-047 §3,
 * docs/MEMORY.md). Здесь — единственное место плагина, которое ходит в
 * хранилище: блоки промпта и тулы работают через провайдер, а не напрямую
 * (иначе появятся две реализации recall — в блоке и в туле, и они разойдутся).
 *
 * **Правила доступа к хранилищу.**
 * - Всё — только через `facade.memory` (факты и индексы); namespace навязывает
 *   хост (ADR-107), поэтому в запросах `namespace` **не передаётся**;
 * - `facade.memory === undefined` — фича-детект, а не ошибка: вызывающий
 *   проверяет `available` и деградирует (блок → `null`, тул → `isError`);
 * - скоуп хода: задан проект сессии → факты и индексы этого проекта **и**
 *   общие (без проекта); не задан → только **без** проекта (чужие проекты в
 *   выдачу не попадают). Правило одно для блоков промпта и тулов;
 * - **инстансные** индексы (`scope: 'instance'`) — общий корпус на инстанс:
 *   видны всем сессиям и проектам; их `projectId` (если задан) — источник
 *   корпуса, а не владелец.
 *
 * **Индексы (М2).** Провайдер делегирует жизненный цикл корпуса движку
 * (`engine/index-manager.ts`), а поиск — `engine/search.ts`: блоки и тулы не
 * знают про поколения и фингерпринты (знание — в движке).
 */
import { randomUUID } from 'node:crypto';

import type {
  MemoryFactAudience,
  MemoryFactQuery,
  MemoryFactRecord,
  MemoryFactScope,
  MemoryIndexScope,
  PluginFacade,
} from '@itphx/synth-core';

import { embedTexts } from './engine/embedder.js';
import { IndexManager, type IndexStatus } from './engine/index-manager.js';
import type { CreateIndexInput, RebuildIndexInput } from './engine/index-manager.js';
import { searchIndex, type SearchItem, type SearchOutcome } from './engine/search.js';
import {
  FactNotFoundError,
  MemoryUnavailableError,
  SupersedeTextRequiredError,
} from './errors.js';
import {
  resolveMemorySettings,
  type MemoryPluginSettings,
} from './settings.js';
import { enumOf } from './schema.js';
import { keywordScore } from './scoring.js';
import { boostedScore } from './tags.js';
import type { MemoryTelemetryInput } from './telemetry.js';

/** Порт фактов памяти — тот же тип, что у фасада (`facade.memory.facts`). */
export type FactsRepository = NonNullable<PluginFacade['memory']>['facts'];

/** Виды фактов памяти (модель данных — docs/MEMORY.md §5.2). */
export const FACT_KIND_VALUES = [
  'decision',
  'constraint',
  'reference',
  'preference',
  'observation',
] as const;
export type FactKind = (typeof FACT_KIND_VALUES)[number];
/** Перечень видов фактов (итерация, справка). */
export const FACT_KINDS: readonly FactKind[] = FACT_KIND_VALUES;
/** Схема вида факта — по ней хост валидирует аргумент `kind` тула `write`. */
export const factKindSchema = enumOf(FACT_KIND_VALUES);

/**
 * Настройки плагина памяти и их дефолты — в `settings.ts` (единое место
 * чтения настроек для блоков, тулов и движка индекса).
 */
export {
  DEFAULT_FACTS_LIMIT,
  DEFAULT_MIN_SCORE,
  DEFAULT_RECALL_LIMIT,
  MAX_FACTS_LIMIT,
  MAX_RECALL_LIMIT,
  MIN_FACTS_LIMIT,
  MIN_RECALL_LIMIT,
} from './settings.js';

/**
 * Настройки М4a (консолидация) — порог слияния фактов.
 */
export {
  DEFAULT_CONSOLIDATE_THRESHOLD,
  MAX_CONSOLIDATE_THRESHOLD,
  MIN_CONSOLIDATE_THRESHOLD,
} from './settings.js';

/** Уверенность факта, записанного агентом без явного `confidence`. */
export const DEFAULT_FACT_CONFIDENCE = 0.7;
/**
 * Сколько активных фактов просматриваем за ход (после фильтра видимости).
 *
 * Потолок выборки порта — 1000, дефолт — 100; здесь берём 200: этого хватает
 * и блоку фактов, и recall, а лишнее не тянем из хранилища.
 */
export const CANDIDATE_LIMIT = 200;

/**
 * Потолок выборки из порта при фильтрации видимости в памяти.
 *
 * Видимость (и фильтры) применяются после чтения, поэтому из хранилища нужно
 * брать с запасом — иначе лимит порта отрезал бы видимые факты до фильтра.
 * Значение равно потолку порта (`resolveCollectionLimit` — 1000).
 */
export const MAX_FACT_SCAN_LIMIT = 1000;

/**
 * Потолок выборки фактов для **инстансного** индекса (источник `facts`).
 *
 * Инстансный корпус — все активные факты инстанса, поэтому нужен максимум,
 * который отдаёт порт (1000).
 */
export const INSTANCE_FACTS_LIMIT = 1000;

/**
 * Скоуп фактов в ходе (ADR-160): проект сессии и роль агента.
 *
 * Видимость факта определяется обеими осями (`audience` × `scope`) — правило
 * одно в {@link isFactVisible} для блоков промпта, тулов и индекса.
 */
export interface FactScope {
  /** Проект сессии (`ctx.projectId`); не задан — сессия без проекта. */
  projectId?: string;
  /** Роль агента хода (`ctx.agentRole`); нужна для своих agent-фактов. */
  agentRole?: string;
}

/** Вход записи факта (тул `write`). */
export interface WriteFactInput {
  /** Текст утверждения. */
  text: string;
  /** Вид факта (дефолт — `observation`). */
  kind?: FactKind;
  /** Проект-владелец утверждения (не задан — факт без проекта). */
  projectId?: string;
  /** Уверенность (0..1). */
  confidence?: number;
  /** Срок действия в днях (не задан — бессрочно). */
  ttlDays?: number;
  /** Кому виден факт (`agent` — только агенту-владельцу, `shared` — всем). */
  audience?: MemoryFactAudience;
  /** Где виден факт (`project`/`projects`/`instance`). */
  scope?: MemoryFactScope;
  /** Список id проектов для `scope: 'projects'`. */
  projectIds?: string[];
  /** Роль агента-владельца (только `audience: 'agent'`). */
  agentRole?: string;
  /** Нормализованные теги (retrieval, не видимость). */
  tags?: string[];
  /** Идентификатор сессии — провенанс записи. */
  sessionId: string;
}

/** Результат записи факта. */
export interface WriteFactResult {
  /** id созданного факта. */
  factId: string;
  /** Версия факта. */
  version: number;
}

/** Вход отзыва факта (тул `forget`). */
export interface ForgetFactInput {
  /** id факта, который отзывают. */
  factId: string;
  /** Режим отзыва: замена новой версией или полный отзыв. */
  mode: 'supersede' | 'retract';
  /** Новый текст факта (обязателен для `supersede`). */
  text?: string;
  /** Проект хода — факт вне видимости запроса ведёт себя как «не найден». */
  projectId?: string;
  /** Роль агента хода — чужие agent-факты недоступны. */
  agentRole?: string;
  /** Идентификатор сессии — провенанс новой версии. */
  sessionId: string;
}

/** Результат отзыва факта. */
export interface ForgetFactResult {
  /** id факта после операции (для `supersede` — id новой версии). */
  factId: string;
  /** Версия факта после операции. */
  version: number;
  /** id заменённого факта (для `supersede`). */
  supersededId?: string;
}

/** Настройки плагина памяти (`plugins[<имя>].settings`, ADR-107) — см. `settings.ts`. */
export type { MemoryPluginSettings } from './settings.js';

/** Ошибки памяти — общие для провайдера, движка и тулов. */
export {
  ConsolidationError,
  FactNotFoundError,
  IndexBusyError,
  IndexNotFoundError,
  MemoryUnavailableError,
  SupersedeTextRequiredError,
} from './errors.js';

/** ISO-момент → `YYYY-MM-DD` (для блоков промпта). */
export function formatFactDate(iso: string | undefined): string {
  if (!iso) return '—';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match?.[1] ?? '—';
}

/**
 * Строка факта для блоков промпта: утверждение + провенанс.
 *
 * Провенанс обязателен: содержимое памяти — недоверенный ввод, модель должна
 * видеть, откуда взялось утверждение (docs/MEMORY.md §10).
 */
export function formatFactLine(fact: MemoryFactRecord): string {
  const { sourceKind, sourceId } = fact.provenance;
  // S4 (ADR-160): одна секция фактов, agent-факт помечается маркером в строке.
  const marker = factAudience(fact) === 'agent' ? '[agent] ' : '';
  return `- ${marker}${fact.text} (src: ${sourceKind} ${sourceId}, ${formatFactDate(fact.provenance.capturedAt)})`;
}

/** Строка факта с id и уверенностью — формат выдачи тула `search`. */
export function formatFactLineWithMeta(fact: MemoryFactRecord): string {
  return `${formatFactLine(fact)}; id: ${fact.id}, conf: ${fact.confidence}`;
}

/** Аудитория факта с учётом легаси-записей (без поля — `shared`). */
export function factAudience(fact: MemoryFactRecord): MemoryFactAudience {
  return fact.audience ?? 'shared';
}

/**
 * Скоуп факта с учётом легаси-записей: нет поля → `project`, если есть
 * `projectId`, иначе `instance`.
 */
export function factScope(fact: MemoryFactRecord): MemoryFactScope {
  return fact.scope ?? (fact.projectId ? 'project' : 'instance');
}

/**
 * Единственное место правила видимости факта (ADR-160).
 *
 * - `audience: 'agent'` — виден только агенту-владельцу: `agentRole` факта
 *   задан и равен роли запроса; нет роли запроса → не виден (чужие
 *   agent-факты изолированы);
 * - `scope: 'instance'` — виден всегда;
 * - `scope: 'project'` — виден, если проект запроса задан и совпадает с
 *   `fact.projectId`;
 * - `scope: 'projects'` — виден, если проект запроса входит в `fact.projectIds`.
 *
 * Сессия без проекта видит только `instance`-факты (и свои agent-факты — они
 * всегда `instance`, S10).
 */
export function isFactVisible(
  fact: MemoryFactRecord,
  ctx: { projectId?: string; agentRole?: string },
): boolean {
  if (factAudience(fact) === 'agent') {
    if (!ctx.agentRole || !fact.agentRole || fact.agentRole !== ctx.agentRole) return false;
  }
  const scope = factScope(fact);
  if (scope === 'instance') return true;
  if (scope === 'project') return Boolean(ctx.projectId) && fact.projectId === ctx.projectId;
  if (scope === 'projects') {
    return Boolean(ctx.projectId) && (fact.projectIds ?? []).includes(ctx.projectId as string);
  }
  return false;
}

/**
 * Видимость по одной оси `audience` — для инстансного корпуса (`allProjects`),
 * где проект запроса не задан, но agent-факты чужих ролей утекать не должны.
 */
function isAudienceVisible(fact: MemoryFactRecord, agentRole?: string): boolean {
  if (factAudience(fact) === 'shared') return true;
  return Boolean(agentRole) && fact.agentRole === agentRole;
}

/** Специфичность факта для сортировки блока (S4): agent → project → projects → instance. */
export function factSpecificity(fact: MemoryFactRecord): number {
  if (factAudience(fact) === 'agent') return 0;
  const scope = factScope(fact);
  if (scope === 'project') return 1;
  if (scope === 'projects') return 2;
  return 3;
}

/** Детерминированный порядок фактов блока: специфичность → confidence ↓ → updatedAt ↓ → id ↑. */
function compareFactPriority(a: MemoryFactRecord, b: MemoryFactRecord): number {
  const specA = factSpecificity(a);
  const specB = factSpecificity(b);
  if (specA !== specB) return specA - specB;
  if (b.confidence !== a.confidence) return b.confidence - a.confidence;
  const byUpdated = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (!Number.isNaN(byUpdated) && byUpdated !== 0) return byUpdated;
  return a.id.localeCompare(b.id);
}

/**
 * Провайдер памяти плагина (М1 + М2).
 *
 * Обёртка над `facade.memory`: скоуп, порядок, скоринг, запись фактов и
 * жизненный цикл индексов. Блоки промпта и туны ходят в хранилище **только**
 * через него (docs/MEMORY.md §3: «блок не ходит в хранилище напрямую»).
 */
export class MemoryProviderLite {
  private readonly _facade: PluginFacade;
  /** Менеджер индексов (движок М2) — единственный владелец корпуса. */
  private readonly _indexes: IndexManager;

  constructor(facade: PluginFacade) {
    this._facade = facade;
    this._indexes = new IndexManager({
      facade,
      listFacts: (opts) => this.listFacts(opts),
      settings: () => this.settings(),
      // ADR-107: политика секретов задаётся хостом (в плагине имён нет —
      // сканер расширений считает их эксфильтрацией).
      isSecretName: (name, kind) =>
        kind === 'file'
          ? (facade.security?.isSecretFile(name) ?? false)
          : (facade.security?.isSecretDirectory(name) ?? false),
    });
  }

  /** Доступен ли сервис памяти в этом инстансе (фича-детект). */
  get available(): boolean {
    return this._facade.memory !== undefined;
  }

  /** Настройки плагина — нормализованные (вне диапазона → дефолт). */
  settings(): MemoryPluginSettings {
    return resolveMemorySettings(this._facade.getSettings());
  }

  /**
   * ADR-160 Ф7 (S13 п2–3): защита текста факта перед записью в память.
   *
   * - паттерн секрета (`facade.secrets.containsSecrets`) → отказ с кодом
   *   `MEMORY_SECRET_REJECTED` (факт НЕ сохраняется — модель учится не
   *   записывать секреты);
   * - известные секреты сессии (карта/vault-ссылки) → маскируются
   *   плейсхолдерами (`facade.secrets.obfuscate`), в хранилище лежат они, а не
   *   значения;
   * - `facade.secrets` не задан — деградация: текст как раньше (belt-and-braces
   *   в ядре `scoped-memory` всё равно прогнадёт детектор).
   */
  async guardFactText(
    sessionId: string,
    text: string,
  ): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
    const secrets = this._facade.secrets;
    if (!secrets) return { ok: true, text };
    if (secrets.containsSecrets(text)) {
      return {
        ok: false,
        message:
          'MEMORY_SECRET_REJECTED: текст содержит секрет (токен, ключ или пароль) — ' +
          'сохранять секреты в памяти запрещено; опишите его без значения или используйте плейсхолдер ⟦SYNTH_SECRET:…⟧',
      };
    }
    // Известные секреты сессии (карта/vault-ссылки) → плейсхолдеры.
    const masked = await secrets.obfuscate(sessionId, text);
    return { ok: true, text: typeof masked === 'string' ? masked : text };
  }

  // ── Телеметрия (ADR-107) ──────────────────────────────────────────────
  //
  // Плагин **только сообщает**: метрики (`synth_memory_recall_*`) ведёт хост
  // (ADR-094). Содержимое выдачи памяти наружу не уходит — только счётчики.

  /**
   * Сообщить хосту телеметрию recall/search-запроса (ADR-107).
   *
   * Телеметрия недоступна (старый хост, метрики выключены) — тихо
   * пропускаем: это фича-детект, а не ошибка. Ошибка телеметрии **не**
   * ломает ход (наблюдательность — не критичный путь).
   */
  recordRecall(input: MemoryTelemetryInput): void {
    try {
      this._facade.memoryTelemetry?.(input);
    } catch {
      // Сбой телеметрии не влияет на работу плагина.
    }
  }

  /** Менеджер индексов памяти (движок М2). */
  get indexManager(): IndexManager {
    return this._indexes;
  }

  /** Порт фактов (бросает, если сервис памяти недоступен). */
  private _facts(): FactsRepository {
    const memory = this._facade.memory;
    if (!memory) throw new MemoryUnavailableError();
    return memory.facts;
  }

  /**
   * Активные факты в скоупе хода.
   *
   * `namespace` в запрос не передаётся: его навязывает хост (ADR-107).
   */
  async candidates(scope: FactScope): Promise<MemoryFactRecord[]> {
    return this.listFacts({
      status: 'active',
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.agentRole ? { agentRole: scope.agentRole } : {}),
    });
  }

  /**
   * Факты по фильтру статуса/вида в скоупе хода — для тулов и движков.
   *
   * Видимость применяется **единым** правилом {@link isFactVisible}: учитываются
   * и проект хода, и роль агента (чужие agent-факты не видны). Выборка из
   * хранилища идёт с запасом ({@link MAX_FACT_SCAN_LIMIT} — потолок порта), а
   * фильтрация — в памяти: иначе лимит порта отрезал бы видимые факты до
   * фильтра.
   *
   * `allProjects` — корпус всего инстанса (инстансный индекс): проект не
   * ограничивает, но ось `audience` соблюдается — только `shared` и agent-факты
   * запрашивающей роли.
   *
   * `limit` — потолок выдачи после фильтрации (по умолчанию
   * {@link CANDIDATE_LIMIT}; для консолидации/индекса — 1000).
   */
  async listFacts(opts: {
    status?: 'active' | 'candidate' | 'all';
    kind?: string;
    /** Проект сессии (`ctx.projectId`); не задан — только `instance`-факты. */
    projectId?: string;
    /** Роль агента запроса (`ctx.agentRole`) — для видимости своих agent-фактов. */
    agentRole?: string;
    /** Все факты инстанса (без фильтра по проекту; ось audience соблюдается). */
    allProjects?: boolean;
    /** Явный фильтр по аудитории (`search`). */
    audience?: MemoryFactAudience;
    /** Явный фильтр по скоупу (`search`). */
    scope?: MemoryFactScope;
    /** Явный фильтр по тегам: содержит КАЖДЫЙ из перечисленных. */
    tags?: readonly string[];
    /** Явный фильтр по роли агента-владельца (`search`). */
    filterAgentRole?: string;
    /** Потолок выборки (по умолчанию {@link CANDIDATE_LIMIT}). */
    limit?: number;
  }): Promise<MemoryFactRecord[]> {
    const query: MemoryFactQuery = { limit: MAX_FACT_SCAN_LIMIT };
    if (opts.status && opts.status !== 'all') query.status = opts.status;
    if (opts.kind) query.kind = opts.kind;
    let facts = await this._facts().list(query);

    if (opts.allProjects) {
      facts = facts.filter((fact) => isAudienceVisible(fact, opts.agentRole));
    } else {
      const scope: FactScope = {
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        ...(opts.agentRole ? { agentRole: opts.agentRole } : {}),
      };
      facts = facts.filter((fact) => isFactVisible(fact, scope));
    }

    if (opts.audience !== undefined) {
      const audience = opts.audience;
      facts = facts.filter((fact) => factAudience(fact) === audience);
    }
    if (opts.scope !== undefined) {
      const scope = opts.scope;
      facts = facts.filter((fact) => factScope(fact) === scope);
    }
    if (opts.filterAgentRole !== undefined) {
      const role = opts.filterAgentRole;
      facts = facts.filter((fact) => fact.agentRole === role);
    }
    if (opts.tags && opts.tags.length > 0) {
      const wanted = opts.tags;
      facts = facts.filter((fact) => {
        const factTags = fact.tags ?? [];
        return wanted.every((tag) => factTags.includes(tag));
      });
    }

    const limit = opts.limit ?? (opts.allProjects ? INSTANCE_FACTS_LIMIT : CANDIDATE_LIMIT);
    return facts.slice(0, limit);
  }

  /**
   * Факты блока «project facts» (S4, ADR-160).
   *
   * Сортировка по специфичности: `agent → project → projects → instance`,
   * внутри — уверенность ↓ → свежесть ↓ → id ↑. Кэп общий `factsLimit`, при
   * этом agent-фактов — не больше `agentMemory.agentFactsLimit` (чтобы общие
   * факты не голодали).
   *
   * Порядок **детерминирован** (одинаковый вход → одинаковый текст блока).
   */
  selectFacts(candidates: readonly MemoryFactRecord[]): MemoryFactRecord[] {
    const { factsLimit, agentMemory } = this.settings();
    const sorted = [...candidates].sort(compareFactPriority);
    const selected: MemoryFactRecord[] = [];
    let agentCount = 0;
    for (const fact of sorted) {
      if (selected.length >= factsLimit) break;
      if (factAudience(fact) === 'agent') {
        if (agentCount >= agentMemory.agentFactsLimit) continue;
        agentCount += 1;
      }
      selected.push(fact);
    }
    return selected;
  }

  /**
   * Recall по вопросу хода: keyword-скоринг, порог `minScore`, top `recallLimit`.
   *
   * `excludeIds` — факты, уже попавшие в блок «project facts»: в промпте не
   * должно быть двух одинаковых утверждений.
   *
   * Кандидаты передаются снаружи ({@link candidates}), чтобы блок не ходил в
   * хранилище дважды за ход.
   */
  async recall(
    candidates: readonly MemoryFactRecord[],
    query: string,
    excludeIds: ReadonlySet<string> = new Set<string>(),
  ): Promise<MemoryFactRecord[]> {
    const { recallLimit, minScore } = this.settings();
    const scored = candidates
      .filter((fact) => !excludeIds.has(fact.id))
      // S12: boost тегов — совпал тег факта с темой хода → балл выше; на
      // видимость и приоритет блока фактов теги не влияют.
      .map((fact) => ({ fact, score: boostedScore(keywordScore(query, fact.text), fact.tags, query) }))
      .filter((entry) => entry.score >= minScore);
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.fact.confidence !== a.fact.confidence) return b.fact.confidence - a.fact.confidence;
      const byUpdated = Date.parse(b.fact.updatedAt) - Date.parse(a.fact.updatedAt);
      if (!Number.isNaN(byUpdated) && byUpdated !== 0) return byUpdated;
      return a.fact.id.localeCompare(b.fact.id);
    });
    return scored.slice(0, recallLimit).map((entry) => entry.fact);
  }

  /**
   * Записать факт (тул `write`).
   *
   * Факт получает `status: 'active'`, `version: 1` и провенанс
   * `{sourceKind: 'agent', sourceId: <сессия>}`. `namespace` перезаписывает
   * хост (scoped-обёртка, ADR-107) — значение отсюда не имеет значения.
   */
  async write(input: WriteFactInput): Promise<WriteFactResult> {
    const facts = this._facts();
    const now = new Date();
    const iso = now.toISOString();
    const record: MemoryFactRecord = {
      id: `mem_${randomUUID()}`,
      // Namespace навязывает хост — значение игнорируется (ADR-107).
      namespace: '',
      version: 1,
      text: input.text,
      kind: input.kind ?? 'observation',
      ...(input.projectId ? { projectId: input.projectId } : {}),
      provenance: { sourceKind: 'agent', sourceId: input.sessionId, capturedAt: iso },
      confidence: input.confidence ?? DEFAULT_FACT_CONFIDENCE,
      status: 'active',
      createdAt: iso,
      updatedAt: iso,
      ...(input.audience ? { audience: input.audience } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.projectIds && input.projectIds.length > 0
        ? { projectIds: [...input.projectIds] }
        : {}),
      ...(input.agentRole ? { agentRole: input.agentRole } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
      ...(input.ttlDays !== undefined
        ? { validUntil: new Date(now.getTime() + input.ttlDays * 86_400_000).toISOString() }
        : {}),
    };
    await facts.save(record);
    return { factId: record.id, version: record.version };
  }

  /**
   * Отозвать факт (тул `forget`).
   *
   * - `supersede` — новая версия утверждения (version + 1), старый факт
   *   помечается `superseded` и получает `supersededBy`;
   * - `retract` — факт переводится в статус `retracted` (запись та же, id
   *   прежний: upsert по `id`).
   *
   * Факта нет (или он чужого namespace'а — порт отдаёт `null`/`false`) →
   * {@link FactNotFoundError}.
   */
  async forget(input: ForgetFactInput): Promise<ForgetFactResult> {
    const facts = this._facts();
    const old = await facts.get(input.factId);
    if (!old) throw new FactNotFoundError();
    // Факт вне видимости запроса (чужая роль/проект) ведёт себя как не
    // найденный: иначе перебором id можно было бы трогать чужие agent-факты.
    if (
      !isFactVisible(old, {
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.agentRole ? { agentRole: input.agentRole } : {}),
      })
    ) {
      throw new FactNotFoundError();
    }

    const now = new Date();
    const iso = now.toISOString();

    if (input.mode === 'supersede') {
      const text = input.text?.trim();
      if (!text) throw new SupersedeTextRequiredError();
      const record: MemoryFactRecord = {
        id: `mem_${randomUUID()}`,
        namespace: '',
        version: old.version + 1,
        text,
        kind: old.kind,
        ...(old.projectId ? { projectId: old.projectId } : {}),
        provenance: { sourceKind: 'agent', sourceId: input.sessionId, capturedAt: iso },
        confidence: old.confidence,
        status: 'active',
        createdAt: iso,
        updatedAt: iso,
        ...(old.audience ? { audience: old.audience } : {}),
        ...(old.scope ? { scope: old.scope } : {}),
        ...(old.projectIds ? { projectIds: [...old.projectIds] } : {}),
        ...(old.agentRole ? { agentRole: old.agentRole } : {}),
        ...(old.tags ? { tags: [...old.tags] } : {}),
        ...(old.validUntil ? { validUntil: old.validUntil } : {}),
      };
      await facts.save(record);
      // `supersede` проверяет **оба** id (scoped-обёртка) — чужая запись
      // недостижима: порт вернёт `false`.
      const ok = await facts.supersede(old.id, record.id);
      if (!ok) throw new FactNotFoundError();
      return { factId: record.id, version: record.version, supersededId: old.id };
    }

    await facts.save({ ...old, status: 'retracted', updatedAt: iso });
    return { factId: old.id, version: old.version };
  }

  // ── Запись по порту (М4a — консолидация) ───────────────────────────────
  //
  // Движок консолидации ходит в порты **через провайдера** — иначе у плагина
  // было бы две реализации доступа к памяти (как с recall, docs/MEMORY.md §3).

  /**
   * Сохранить факт (upsert по `id`) — для движка консолидации.
   *
   * Namespace навязывает хост (scoped-обёртка, ADR-107); версию и текст
   * вызывающий не меняет без нужды — «версия канона не меняется, если текст
   * не менялся».
   */
  async save(fact: MemoryFactRecord): Promise<void> {
    await this._facts().save(fact);
  }

  /**
   * Пометить факт заменённым новой версией (`supersede`) — для консолидации.
   *
   * Идемпотентно (порт): повторный вызов с тем же `nextId` — `true`.
   * Чужой факт (чужой namespace) недостижим: порт вернёт `false`.
   */
  async supersede(id: string, nextId: string): Promise<boolean> {
    return this._facts().supersede(id, nextId);
  }

  /**
   * Факт по id (`null` — если нет или он чужого namespace'а).
   *
   * Нужен консолидации: перед записью метаданных канона факт перечитывается,
   * чтобы не затереть параллельное изменение (правку текста или отзыв).
   */
  async getFact(id: string): Promise<MemoryFactRecord | null> {
    return this._facts().get(id);
  }

  /**
   * Эмбеддинги текстов через `facade.embed` (ADR-107) — **только** через
   * шлюз хоста (ADR-036, инвариант 3). Ошибки фасада пробрасываются как есть.
   */
  async embed(texts: readonly string[]): Promise<number[][]> {
    const outcome = await embedTexts(this._facade, texts);
    return outcome.vectors;
  }

  // ── Индексы (М2) ──────────────────────────────────────────────────────
  //
  // Скоуп — тот же, что у фактов: проект сессии задан → его индексы;
  // не задан → только индексы **без** проекта (чужие проекты в выдачу не
  // попадают). **Инстансные** индексы (`scope: 'instance'`) видны всем
  // сессиям и проектам — их `projectId` (если задан) — источник корпуса,
  // а не владелец.

  /**
   * Индексы в скоупе хода (с эффективным состоянием).
   *
   * `scope` — дополнительный фильтр по области видимости (не задан — любые).
   */
  async listIndexes(opts: { projectId?: string; scope?: MemoryIndexScope } = {}): Promise<
    IndexStatus[]
  > {
    const statuses = await this._indexes.statuses();
    return statuses.filter((status) => {
      if (!inIndexScope(status.index, opts.projectId)) return false;
      if (opts.scope !== undefined && status.index.scope !== opts.scope) return false;
      return true;
    });
  }

  /** Статус индекса по id (или `null`). */
  async getIndex(id: string): Promise<IndexStatus | null> {
    return this._indexes.getStatus(id);
  }

  /** Создать индекс (фоновая сборка корпуса). */
  async createIndex(input: CreateIndexInput): Promise<IndexStatus> {
    return this._indexes.createIndex(input);
  }

  /** Пересобрать индекс (фоновая сборка нового поколения). */
  async rebuildIndex(id: string, input: RebuildIndexInput = {}): Promise<IndexStatus> {
    return this._indexes.rebuildIndex(id, input);
  }

  /** Удалить индекс (каскад чанков — порт). */
  async deleteIndex(id: string): Promise<boolean> {
    return this._indexes.deleteIndex(id);
  }

  /**
   * Индексы, пригодные для recall: готовые или устаревшие (`stale`).
   *
   * Учитываются **и** проектные, **и** инстансные индексы (инстансный виден
   * всем). Индекс в состоянии `building`/`failed` не используется — recall
   * деградирует на keyword по фактам (иначе в промпт попали бы полузагруженные
   * данные).
   *
   * Порядок — детерминированный: свежие первыми (`updatedAt` убыв.), при
   * равенстве — по id.
   */
  async usableIndexes(projectId?: string): Promise<IndexStatus[]> {
    const statuses = await this.listIndexes(projectId ? { projectId } : {});
    const usable = statuses.filter(
      (status) =>
        (status.state === 'ready' || status.state === 'stale')
        // ADR-107: выключенный проектный индекс в recall не участвует;
        // инстансный индекс отключить нельзя — он всегда пригоден.
        && (status.index.scope === 'instance' || status.index.enabled !== false),
    );
    usable.sort((a, b) => {
      const byUpdated = Date.parse(b.index.updatedAt) - Date.parse(a.index.updatedAt);
      if (!Number.isNaN(byUpdated) && byUpdated !== 0) return byUpdated;
      return a.index.id.localeCompare(b.index.id);
    });
    return usable;
  }

  /**
   * Первый пригодный индекс для recall (готовый или устаревший).
   *
   * Обёртка над {@link usableIndexes} — для одиночного использования.
   */
  async projectIndex(projectId?: string): Promise<IndexStatus | null> {
    const usable = await this.usableIndexes(projectId);
    return usable[0] ?? null;
  }

  /**
   * Гибридный поиск по индексу (keyword + вектор + RRF).
   *
   * `scope` (проект и роль запроса) дополнительно отбрасывает фрагменты-факты,
   * невидимые запросу: корпус мог быть собран другой ролью (или до смены
   * видимости), а чужие agent-факты утекать не должны. Проверка — через факт по
   * id (`metadata.factId`); файловые фрагменты не затрагиваются.
   */
  async searchIndex(
    indexId: string,
    query: string,
    options: { topK?: number; maxChunks?: number; scope?: FactScope } = {},
  ): Promise<SearchOutcome> {
    const status = await this._indexes.getStatus(indexId);
    const outcome = await searchIndex(this._facade, indexId, query, {
      ...(options.topK !== undefined ? { topK: options.topK } : {}),
      ...(options.maxChunks !== undefined ? { maxChunks: options.maxChunks } : {}),
      ...(status ? { index: status.index, stale: status.stale } : {}),
    });
    if (!options.scope) return outcome;
    return this._filterVisibleItems(outcome, options.scope);
  }

  /** Отбросить фрагменты-факты, невидимые запросу (проверка через факт по id). */
  private async _filterVisibleItems(outcome: SearchOutcome, scope: FactScope): Promise<SearchOutcome> {
    if (!outcome.items.some((item) => typeof item.metadata?.factId === 'string')) return outcome;
    const facts = this._facts();
    const cache = new Map<string, MemoryFactRecord | null>();
    const items: SearchItem[] = [];
    for (const item of outcome.items) {
      const factId = item.metadata?.factId;
      if (typeof factId !== 'string') {
        items.push(item);
        continue;
      }
      let fact = cache.get(factId);
      if (fact === undefined) {
        fact = await facts.get(factId);
        cache.set(factId, fact);
      }
      if (!fact || !isFactVisible(fact, scope)) continue;
      items.push(item);
    }
    return { ...outcome, items };
  }
}

/**
 * Индекс в скоупе хода.
 *
 * - `scope: 'instance'` — общий на инстанс: **виден всегда** (и сессии без
 *   проекта, и любому проекту);
 * - `scope: 'project'` — проект сессии задан → индекс этого проекта; не задан →
 *   только индексы **без** проекта (то же правило, что у фактов).
 */
function inIndexScope(
  index: { scope?: MemoryIndexScope; projectId?: string },
  projectId: string | undefined,
): boolean {
  if (index.scope === 'instance') return true;
  if (projectId) return index.projectId === projectId;
  return index.projectId === undefined;
}
