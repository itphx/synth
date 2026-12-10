/**
 * ADR-156: разрешение варианта модель-группы (балансира) — выбор одной пары
 * `provider+model` из группы на **границе хода**.
 *
 * ## Где проходит граница
 *
 * Резолв делается **один раз на ход** (`routeProvider` перед первым
 * LLM-вызовом), а не на каждом шаге: смена `num_ctx` посреди хода перезагружает
 * локальную модель (ADR-143), а «модель на шаге» разъехалась бы с тем, что
 * записано в историю/счётчики. Выбранная пара фиксируется в
 * `session.settings.provider`/`model`, а `session.settings.modelGroup` хранит id
 * группы — поэтому в историю, события и метрики попадает **фактическая** пара.
 *
 * ## Стратегии
 *
 * - `priority` — первая живая по возрастанию `priority` (дефолт 0), при
 *   равенстве — по порядку в массиве `variants`;
 * - `least_busy` — минимум `inFlight / limit` (лимит — `ProviderConfig.concurrency`,
 *   иначе `llm.defaultConcurrency`; источник — тот же реестр загрузки, что у
 *   планировщика, `engine/llm/concurrency.ts`); при равенстве — по `priority`;
 * - `round_robin` — циклический курсор на группу (в памяти процесса; после
 *   рестарта начинается с первого варианта — допустимо, это не состояние
 *   сессии, а распределение нагрузки).
 *
 * ## Фильтры (до стратегии)
 *
 * Отбрасываются: выключенные провайдеры и модели, пары вне ACL модели
 * (`canUseModel`, тот же резолвер, что у приёма промпта/движка) и пары вне
 * allowlist проекта (`isModelAllowedInProject`). Если живых не осталось —
 * `model_group_exhausted` **с причинами по каждому варианту** (иначе
 * пользователь видит «нет модели» без объяснения).
 *
 * ## Деградация
 *
 * Вариант с последними N подряд retryable-исходами (`rate_limit`,
 * `provider_busy`, 5xx) **опускается в конец**, но не исключается: если живых
 * больше нет, ход всё равно идёт (лучше медленно, чем никак). Счётчик —
 * лёгкое окно последних исходов на процесс (`createModelGroupHealth`), пишется
 * хуком `GatewayProvider` (`onCallOutcome`), метрики не дублируются.
 *
 * ## Failover на повторе шага
 *
 * Первый LLM-вызов шага может упасть retryable-ошибкой (`rate_limit`,
 * `provider_busy`, сеть/5xx) — и повтор шага (цикл `queue/processor.ts` +
 * таксономия `engine/llm-error.ts`) обязан идти на **следующем** варианте, а не
 * биться в тот же лимит. Поэтому у резолва есть `exclude`: пары, уже
 * опробованные в этом ходу, отбрасываются с причиной `attempted`.
 *
 * Список опробованных — `createModelGroupAttempts` (in-memory, на процесс):
 * ключ — `sessionId` + ход (`stream_id` реплики, стабильный между повторами),
 * значение — пары в порядке попыток. Ключ по ходу делает сброс естественным:
 * новая реплика — новый ход — пустой список; запись чистится и явно
 * (`clear`) при завершении хода, а число ходов ограничено
 * (`MODEL_GROUP_ATTEMPTS_MAX_TURNS`), чтобы реестр не рос.
 *
 * Предел перебора — {@link MODEL_GROUP_MAX_VARIANTS_PER_TURN} вариантов на ход:
 * дальше failover прекращается, повтор идёт на том же варианте и терминальной
 * причиной становится **исходная ошибка провайдера** (поведение прежних версий,
 * политику ретраев это не меняет). Если же варианты кончились раньше (все
 * опробованы или отбракованы фильтрами) — `model_group_exhausted` с причинами:
 * оператору яснее «вариантов не осталось», чем та же самая ошибка провайдера.
 */
import type {
  ModelAccess,
  ModelConfig,
  ModelGroup,
  ModelGroupVariant,
  ProviderConfig,
} from '@itphx/synth-shared';
import { modelGroupVariantKey } from '@itphx/synth-shared';
import type { DocumentRepository } from '../storage/ports/document-repository.js';
import { canUseModel, type ModelAccessPrincipal } from './model-access.js';
import { isModelAllowedInProject, type ProjectLlmConstraints } from './project-llm.js';

// ---------------------------------------------------------------------------
// Health: окно последних исходов
// ---------------------------------------------------------------------------

/** Границы окна деградации (мс) и число последних исходов. */
export const MODEL_GROUP_HEALTH_WINDOW_MS = 10 * 60 * 1000;
export const MODEL_GROUP_HEALTH_MAX_SAMPLES = 20;
/** Сколько retryable-исходов **подряд** делают вариант «деградировавшим». */
export const MODEL_GROUP_HEALTH_FAILURE_THRESHOLD = 3;

/**
 * Сколько **разных** вариантов группы разрешено опробовать за один ход.
 *
 * Число совпадает с дефолтным пределом попыток хода (`LLM_MAX_ATTEMPTS`, 3), но
 * смысл другой: это потолок перебора вариантов, а не попыток вызова. Дальше
 * failover прекращается — повтор идёт прежним путём (тот же вариант, исходная
 * ошибка провайдера), чтобы «балансир» не превращался в бесконечный обход
 * большой группы при системном сбое (например, упал шлюз, через который идут
 * все варианты).
 */
export const MODEL_GROUP_MAX_VARIANTS_PER_TURN = 3;

/**
 * Предел числа ходов, для которых помнится список опробованных вариантов
 * (защита от роста in-memory реестра: ключ — сессия + ход).
 */
export const MODEL_GROUP_ATTEMPTS_MAX_TURNS = 512;

/** Пара «провайдер/модель» — ключ здоровья и загрузки. */
export interface ModelGroupPairKey {
  provider: string;
  model: string;
}

/**
 * Лёгкий счётчик последних исходов вызовов (in-memory, на процесс).
 *
 * Зачем своё окно, а не метрики: метрики — агрегаты без «последних N» и без
 * привязки к решению хода; при этом окно обязано быть дешёвым (один массив на
 * пару) и не расти (обрезается по `windowMs`/`maxSamples`).
 */
export interface ModelGroupHealthTracker {
  /** Записать исход вызова (`degraded` — retryable-ошибка). */
  record(provider: string, model: string, outcome: 'ok' | 'fail', now?: number): void;
  /** Деградировал ли вариант (последние N подряд — retryable-ошибки в окне). */
  isDegraded(provider: string, model: string, now?: number): boolean;
  /** Сколько retryable-исходов подряд сейчас (диагностика/тесты). */
  consecutiveFailures(provider: string, model: string, now?: number): number;
  /** Сброс всего окна (тесты, смена каталога). */
  reset(): void;
}

interface HealthEntry {
  samples: Array<{ at: number; ok: boolean }>;
}

/** Создать трекер здоровья модель-групп. */
export function createModelGroupHealth(options: {
  windowMs?: number;
  maxSamples?: number;
  failureThreshold?: number;
  now?: () => number;
} = {}): ModelGroupHealthTracker {
  const windowMs = options.windowMs && options.windowMs > 0
    ? options.windowMs
    : MODEL_GROUP_HEALTH_WINDOW_MS;
  const maxSamples = options.maxSamples && options.maxSamples > 0
    ? Math.floor(options.maxSamples)
    : MODEL_GROUP_HEALTH_MAX_SAMPLES;
  const threshold = options.failureThreshold && options.failureThreshold > 0
    ? Math.floor(options.failureThreshold)
    : MODEL_GROUP_HEALTH_FAILURE_THRESHOLD;
  const clock = options.now ?? Date.now;
  const entries = new Map<string, HealthEntry>();

  const prune = (entry: HealthEntry, now: number): void => {
    while (entry.samples.length > 0 && now - entry.samples[0]!.at > windowMs) entry.samples.shift();
    while (entry.samples.length > maxSamples) entry.samples.shift();
  };

  const consecutive = (key: string, now: number): number => {
    const entry = entries.get(key);
    if (!entry) return 0;
    prune(entry, now);
    let count = 0;
    for (let index = entry.samples.length - 1; index >= 0; index -= 1) {
      if (entry.samples[index]!.ok) break;
      count += 1;
    }
    return count;
  };

  return {
    record(provider, model, outcome, now) {
      const at = now ?? clock();
      const key = modelGroupVariantKey({ provider, model });
      let entry = entries.get(key);
      if (!entry) {
        entry = { samples: [] };
        entries.set(key, entry);
      }
      entry.samples.push({ at, ok: outcome === 'ok' });
      prune(entry, at);
    },
    isDegraded(provider, model, now) {
      return consecutive(modelGroupVariantKey({ provider, model }), now ?? clock()) >= threshold;
    },
    consecutiveFailures(provider, model, now) {
      return consecutive(modelGroupVariantKey({ provider, model }), now ?? clock());
    },
    reset() {
      entries.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Attempts: опробованные в текущем ходу варианты (failover)
// ---------------------------------------------------------------------------

/**
 * Реестр опробованных вариантов по ходу — топливо для failover на повторе.
 *
 * Состояние **процесса**, а не сессии: это распределение попыток внутри одного
 * хода, которое после рестарта начинается заново (как и сам ход). Ключ —
 * `sessionId` + `turnKey` (`stream_id` реплики): повтор шага приходит с тем же
 * `stream_id`, новая реплика — с новым, поэтому список не перетекает между
 * ходами даже без явного `clear`.
 */
export interface ModelGroupAttemptsTracker {
  /** Запомнить вариант, выбранный в этом ходу (повтор пары не дублируется). */
  record(sessionId: string, turnKey: string, variant: ModelGroupPairKey): void;
  /** Пары, уже опробованные в этом ходу, в порядке попыток. */
  list(sessionId: string, turnKey: string): ModelGroupPairKey[];
  /** Сколько разных вариантов уже опробовано в этом ходу. */
  count(sessionId: string, turnKey: string): number;
  /** Сбросить ход (задан `turnKey`) или все ходы сессии. */
  clear(sessionId: string, turnKey?: string): void;
  /** Сброс всего реестра (тесты, смена каталога). */
  reset(): void;
}

/** Ключ реестра попыток: сессия + ход (NUL — разделитель, id его не содержат). */
function attemptsKey(sessionId: string, turnKey: string): string {
  return `${sessionId}\u0000${turnKey}`;
}

/** Создать реестр опробованных вариантов (in-memory, на процесс). */
export function createModelGroupAttempts(options: {
  maxTurns?: number;
} = {}): ModelGroupAttemptsTracker {
  const maxTurns = options.maxTurns && options.maxTurns > 0
    ? Math.floor(options.maxTurns)
    : MODEL_GROUP_ATTEMPTS_MAX_TURNS;
  const turns = new Map<string, ModelGroupPairKey[]>();

  const sessionPrefix = (sessionId: string): string => `${sessionId}\u0000`;

  const trim = (): void => {
    // Map хранит порядок вставки: самые старые ходы вытесняются первыми.
    while (turns.size > maxTurns) {
      const oldest = turns.keys().next();
      if (oldest.done) break;
      turns.delete(oldest.value);
    }
  };

  return {
    record(sessionId, turnKey, variant) {
      const key = attemptsKey(sessionId, turnKey);
      const entry = turns.get(key) ?? [];
      const pairKey = modelGroupVariantKey(variant);
      if (!entry.some((item) => modelGroupVariantKey(item) === pairKey)) {
        entry.push({ provider: variant.provider, model: variant.model });
      }
      // Переустановка обновляет позицию в порядке вставки (ход «свежий»).
      turns.delete(key);
      turns.set(key, entry);
      trim();
    },
    list(sessionId, turnKey) {
      return (turns.get(attemptsKey(sessionId, turnKey)) ?? []).map((item) => ({ ...item }));
    },
    count(sessionId, turnKey) {
      return turns.get(attemptsKey(sessionId, turnKey))?.length ?? 0;
    },
    clear(sessionId, turnKey) {
      if (turnKey !== undefined) {
        turns.delete(attemptsKey(sessionId, turnKey));
        return;
      }
      const prefix = sessionPrefix(sessionId);
      for (const key of [...turns.keys()]) {
        if (key.startsWith(prefix)) turns.delete(key);
      }
    },
    reset() {
      turns.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Загрузка провайдеров (для least_busy)
// ---------------------------------------------------------------------------

/** Проба текущей загрузки пары: сколько вызовов в полёте и каков лимит. */
export interface ModelGroupLoadProbe {
  /** Сколько вызовов пары сейчас в полёте. */
  inFlightFor(provider: string, model: string): number;
  /** Лимит одновременности пары (`Infinity` — без ограничения). */
  limitFor(provider: string, model: string): number;
}

/** Снимок ключа реестра загрузки (структурный минимум — без импорта класса). */
export interface ModelGroupLoadSnapshotEntry {
  provider: string;
  model: string;
  inFlight: number;
  limit: number;
}

/**
 * Проба загрузки поверх реестра планировщика (`ProviderLoadRegistry.snapshot()`).
 *
 * Ключ реестра включает `numCtx` (физическая модель), поэтому вызовы одной пары
 * суммируются по всем ключам: балансиру важно «сколько всего занято у этого
 * провайдера/модели». Снимок берётся лениво (на резолв), чтобы проба не
 * кэшировала состояние планировщика.
 */
export function createModelGroupLoadProbe(
  snapshot: () => readonly ModelGroupLoadSnapshotEntry[],
  opts: { concurrencyOf?: (provider: string) => number | undefined } = {},
): ModelGroupLoadProbe {
  const sum = (provider: string, model: string): ModelGroupLoadSnapshotEntry[] =>
    snapshot().filter((entry) => entry.provider === provider && entry.model === model);

  return {
    inFlightFor(provider, model) {
      return sum(provider, model).reduce((total, entry) => total + (entry.inFlight ?? 0), 0);
    },
    limitFor(provider, model) {
      const explicit = opts.concurrencyOf?.(provider);
      if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
      const limits = sum(provider, model)
        .map((entry) => entry.limit)
        .filter((limit) => typeof limit === 'number' && Number.isFinite(limit) && limit > 0);
      if (limits.length === 0) return Number.POSITIVE_INFINITY;
      // Несколько ключей (разный `num_ctx`) — берём самый мягкий лимит: он и
      // определяет, сколько вызовов пара реально держит.
      return Math.max(...limits);
    },
  };
}

// ---------------------------------------------------------------------------
// Резолв варианта
// ---------------------------------------------------------------------------

/** Код причины, по которой вариант отброшен (для `model_group_exhausted`). */
export type ModelGroupRejectionCode =
  | 'group_disabled'
  | 'group_empty'
  | 'group_missing'
  | 'provider_missing'
  | 'provider_disabled'
  | 'model_missing'
  | 'model_disabled'
  | 'access_denied'
  | 'project_forbidden'
  /** Вариант отброшен резолвом текущего хода: уже опробован (`exclude`). */
  | 'attempted';

/** Причина отбраковки варианта. */
export interface ModelGroupVariantRejection {
  /** Пара (у групповых причин — не задана). */
  provider?: string;
  model?: string;
  code: ModelGroupRejectionCode;
  /** Человекочитаемое пояснение (идёт в текст ошибки). */
  reason: string;
}

/** Причина, по которой группа разрешилась не первым вариантом. */
export interface ModelGroupResolutionOk {
  ok: true;
  group: ModelGroup;
  variant: ModelGroupVariant;
  /** Выбранный вариант деградировал (живых «здоровых» не осталось). */
  degraded: boolean;
  /** Сколько вариантов отброшено фильтрами. */
  rejected: ModelGroupVariantRejection[];
}

/** Все варианты мертвы — ход не начинается (`409 MODEL_GROUP_EXHAUSTED`). */
export interface ModelGroupResolutionExhausted {
  ok: false;
  code: 'model_group_exhausted';
  groupId: string;
  reasons: ModelGroupVariantRejection[];
  /** Сколько вариантов было в группе. */
  total: number;
}

/** Результат резолва варианта. */
export type ModelGroupResolution = ModelGroupResolutionOk | ModelGroupResolutionExhausted;

/** Контекст резолва: каталог, ACL, проектные ограничения, загрузка, здоровье. */
export interface ResolveModelGroupContext {
  /** Кому доступна модель (`null`/не задан — проверки ACL нет). */
  principal?: ModelAccessPrincipal | null;
  /** Проектный allowlist моделей (не задан — ограничения проекта нет). */
  projectConstraints?: ProjectLlmConstraints | null;
  /**
   * Запись провайдера каталога:
   * `undefined` — каталога нет/неизвестно (не отбраковываем),
   * `null` — провайдера нет (пара невызываема → `provider_missing`).
   */
  provider?: (name: string) => Pick<ProviderConfig, 'enabled'> | null | undefined;
  /**
   * Запись модели каталога:
   * `undefined` — каталога нет/неизвестно (не отбраковываем),
   * `null` — модели нет (`model_missing`).
   */
  model?: (provider: string, model: string) => Pick<ModelConfig, 'enabled' | 'access'> | null | undefined;
  /** Проба загрузки (для `least_busy`); не задана — загрузка считается нулевой. */
  load?: ModelGroupLoadProbe;
  /** Проба здоровья; не задана — деградации нет. */
  health?: Pick<ModelGroupHealthTracker, 'isDegraded'>;
  /**
   * Пары, которые в **этом** ходу уже опробованы и упали (failover на повторе):
   * они отбрасываются с причиной `attempted` до фильтров каталога. Пусто/не
   * задано — обычный резолв первого варианта (граница нового хода).
   */
  exclude?: readonly ModelGroupPairKey[];
  /** Часы (тесты). */
  now?: () => number;
}

/** Приоритет варианта (меньше — раньше): дефолт 0. */
function variantPriority(variant: ModelGroupVariant): number {
  const value = variant.priority;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Отношение «занято / лимит»: при отсутствии лимита сравниваем по числу в полёте. */
function busyRatio(provider: string, model: string, load?: ModelGroupLoadProbe): number {
  if (!load) return 0;
  const inFlight = Math.max(0, load.inFlightFor(provider, model) || 0);
  const limit = load.limitFor(provider, model);
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) return inFlight / limit;
  return inFlight;
}

/** Проверка одного варианта: живой или с причиной отбраковки. */
function checkVariant(
  variant: ModelGroupVariant,
  ctx: ResolveModelGroupContext,
): ModelGroupVariantRejection | null {
  const rejection = (code: ModelGroupRejectionCode, reason: string): ModelGroupVariantRejection => ({
    provider: variant.provider,
    model: variant.model,
    code,
    reason,
  });

  if (ctx.provider) {
    const provider = ctx.provider(variant.provider);
    if (provider === null) return rejection('provider_missing', 'провайдера нет в каталоге');
    if (provider && provider.enabled === false) {
      return rejection('provider_disabled', 'провайдер выключен');
    }
  }

  if (ctx.model) {
    const model = ctx.model(variant.provider, variant.model);
    if (model === null) return rejection('model_missing', 'модели нет в каталоге');
    if (model) {
      if (model.enabled === false) return rejection('model_disabled', 'модель выключена');
      if (ctx.principal && !canUseModel({ access: model.access as ModelAccess | undefined }, ctx.principal)) {
        return rejection('access_denied', 'модель недоступна этому пользователю (ACL)');
      }
    }
  }

  if (ctx.projectConstraints
    && !isModelAllowedInProject(ctx.projectConstraints, variant.provider, variant.model)) {
    return rejection('project_forbidden', 'пара вне allowlist проекта');
  }

  return null;
}

/** Циклические курсоры round-robin (на процесс): id группы → следующий индекс. */
const roundRobinCursors = new Map<string, number>();

/** Сброс курсоров round-robin (тесты; также используется при удалении группы). */
export function resetModelGroupRoundRobin(groupId?: string): void {
  if (groupId === undefined) roundRobinCursors.clear();
  else roundRobinCursors.delete(groupId);
}

/** Выбрать вариант из списка живым по стратегии группы. */
function pickVariant(
  group: ModelGroup,
  pool: readonly ModelGroupVariant[],
  ctx: ResolveModelGroupContext,
): ModelGroupVariant {
  if (pool.length === 1) return pool[0]!;
  switch (group.strategy) {
    case 'least_busy': {
      // Сортировка копии: при равенстве отношения — priority, затем порядок.
      const indexed = pool.map((variant, index) => ({ variant, index }));
      indexed.sort((a, b) => {
        const ratioDelta = busyRatio(a.variant.provider, a.variant.model, ctx.load)
          - busyRatio(b.variant.provider, b.variant.model, ctx.load);
        if (ratioDelta !== 0) return ratioDelta;
        const priorityDelta = variantPriority(a.variant) - variantPriority(b.variant);
        if (priorityDelta !== 0) return priorityDelta;
        return a.index - b.index;
      });
      return indexed[0]!.variant;
    }
    case 'round_robin': {
      const cursor = roundRobinCursors.get(group.id) ?? 0;
      const index = cursor % pool.length;
      roundRobinCursors.set(group.id, (cursor + 1) % Number.MAX_SAFE_INTEGER);
      return pool[index]!;
    }
    case 'priority':
    default: {
      const indexed = pool.map((variant, index) => ({ variant, index }));
      indexed.sort((a, b) => {
        const priorityDelta = variantPriority(a.variant) - variantPriority(b.variant);
        if (priorityDelta !== 0) return priorityDelta;
        return a.index - b.index;
      });
      return indexed[0]!.variant;
    }
  }
}

/**
 * Разрешить вариант группы: фильтры → стратегия → деградация.
 *
 * Деградация применяется **после** фильтров и **до** стратегии: живые
 * «здоровые» варианты выбираются стратегией как обычно, а деградировавшие
 * попадают в пул только если здоровых не осталось (тогда `degraded: true`).
 */
export function resolveGroupVariant(
  group: ModelGroup,
  ctx: ResolveModelGroupContext = {},
): ModelGroupResolution {
  const total = group.variants?.length ?? 0;
  if (group.enabled === false) {
    return {
      ok: false,
      code: 'model_group_exhausted',
      groupId: group.id,
      total,
      reasons: [{ code: 'group_disabled', reason: 'группа выключена' }],
    };
  }
  if (total === 0) {
    return {
      ok: false,
      code: 'model_group_exhausted',
      groupId: group.id,
      total,
      reasons: [{ code: 'group_empty', reason: 'в группе нет вариантов' }],
    };
  }

  // Опробованные в этом ходу варианты отбрасываются **до** фильтров каталога:
  // повтор шага должен уйти на другую пару, а не в тот же лимит. Причина
  // отбраковки всё равно нужна в тексте исчерпания — по ней видно, что вариант
  // не «мёртв», а уже проверен.
  const excluded = ctx.exclude && ctx.exclude.length > 0
    ? new Set(ctx.exclude.map((variant) => modelGroupVariantKey(variant)))
    : null;

  const alive: ModelGroupVariant[] = [];
  const rejected: ModelGroupVariantRejection[] = [];
  for (const variant of group.variants) {
    if (excluded?.has(modelGroupVariantKey(variant))) {
      rejected.push({
        provider: variant.provider,
        model: variant.model,
        code: 'attempted',
        reason: 'вариант уже опробован в этом ходу',
      });
      continue;
    }
    const rejection = checkVariant(variant, ctx);
    if (rejection) rejected.push(rejection);
    else alive.push(variant);
  }

  if (alive.length === 0) {
    return {
      ok: false,
      code: 'model_group_exhausted',
      groupId: group.id,
      total,
      reasons: rejected,
    };
  }

  const healthy = ctx.health
    ? alive.filter((variant) => !ctx.health!.isDegraded(variant.provider, variant.model, ctx.now?.()))
    : alive;
  const pool = healthy.length > 0 ? healthy : alive;
  const variant = pickVariant(group, pool, ctx);
  return {
    ok: true,
    group,
    variant,
    degraded: healthy.length === 0,
    rejected,
  };
}

// ---------------------------------------------------------------------------
// Сервис: репозиторий + каталог → резолв для сессии
// ---------------------------------------------------------------------------

/** Аргументы резолва для сессии (границы хода и приёма сообщения). */
export interface ResolveForSessionArgs {
  /** Id группы (`session.settings.modelGroup`). */
  groupId: string;
  /**
   * Принципал владельца сессии (`null` — владельца нет, ACL не блокирует).
   * Не задан — ACL не проверяется (у вызывающего нет принципала).
   */
  principal?: ModelAccessPrincipal | null;
  /** Проектные ограничения (`resolveProjectConstraints(project)`). */
  projectConstraints?: ProjectLlmConstraints | null;
  /** Пары, уже опробованные в этом ходу (failover на повторе шага). */
  exclude?: readonly ModelGroupPairKey[];
}

/** Зависимости сервиса модель-групп. */
export interface ModelGroupServiceDeps {
  /** Порт хранения групп (`StorageContext.modelGroups`). */
  groups: DocumentRepository<ModelGroup>;
  /** Запись провайдера каталога (`undefined` — каталога нет). */
  provider?: (name: string) => Pick<ProviderConfig, 'enabled' | 'concurrency'> | null | undefined;
  /** Запись модели каталога (`undefined` — каталога нет). */
  model?: (provider: string, model: string) => Pick<ModelConfig, 'enabled' | 'access'> | null | undefined;
  /** Проба загрузки (планировщик). */
  load?: ModelGroupLoadProbe;
  /** Проба здоровья. */
  health?: Pick<ModelGroupHealthTracker, 'isDegraded'>;
}

/** Сервис модель-групп: чтение реестра и резолв варианта. */
export interface ModelGroupService {
  /** Все группы (для списков и админки). */
  list(): Promise<ModelGroup[]>;
  /** Одна группа (`null` — нет). */
  get(id: string): Promise<ModelGroup | null>;
  /** Разрешить вариант группы (`model_group_exhausted` — нет живых). */
  resolve(groupId: string, args?: Omit<ResolveForSessionArgs, 'groupId'>): Promise<ModelGroupResolution>;
}

/** Создать сервис модель-групп поверх порта хранения и каталога. */
export function createModelGroupService(deps: ModelGroupServiceDeps): ModelGroupService {
  return {
    async list() {
      return await deps.groups.list();
    },
    async get(id) {
      return await deps.groups.load(id);
    },
    async resolve(groupId, args = {}) {
      const id = groupId?.trim();
      if (!id) {
        return {
          ok: false,
          code: 'model_group_exhausted',
          groupId: '',
          total: 0,
          reasons: [{ code: 'group_empty', reason: 'id группы не задан' }],
        };
      }
      const group = await deps.groups.load(id);
      if (!group) {
        return {
          ok: false,
          code: 'model_group_exhausted',
          groupId: id,
          total: 0,
          reasons: [{ code: 'group_missing', reason: 'группы нет в реестре' }],
        };
      }
      return resolveGroupVariant(group, {
        ...(args.principal !== undefined ? { principal: args.principal } : {}),
        ...(args.projectConstraints !== undefined ? { projectConstraints: args.projectConstraints } : {}),
        ...(args.exclude && args.exclude.length > 0 ? { exclude: args.exclude } : {}),
        ...(deps.provider ? { provider: deps.provider } : {}),
        ...(deps.model ? { model: deps.model } : {}),
        ...(deps.load ? { load: deps.load } : {}),
        ...(deps.health ? { health: deps.health } : {}),
      });
    },
  };
}

/**
 * Текст причины исчерпания группы — для отказа (`409 MODEL_GROUP_EXHAUSTED`) и
 * durable-записи хода. Формат один, чтобы UI/лог не расходились.
 */
export function modelGroupExhaustedText(resolution: ModelGroupResolutionExhausted): string {
  const parts = resolution.reasons.map((rejection) => {
    const pair = rejection.provider && rejection.model
      ? `${rejection.provider}/${rejection.model}: `
      : '';
    return `${pair}${rejection.code} (${rejection.reason})`;
  });
  return `Группа моделей «${resolution.groupId}» исчерпана: ${parts.join('; ') || 'нет вариантов'}`;
}
