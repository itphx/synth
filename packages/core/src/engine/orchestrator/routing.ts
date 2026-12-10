/**
 * ADR-095 (шаг 6a): выбор провайдера/модели и gateway-обвязка оркестратора.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения. Класс
 * `ChatOrchestrator` сохраняет делегации `_getProvider`, `_getEffectiveModel`,
 * `_resolveModelContextWindow`, `_wrapWithGateway`, `_routeProvider`.
 */
import type { Message, ProviderConfig as SharedProviderConfig, Session, ReasoningLevel, LLMGatewayConfig, ModelCompatibility } from '@itphx/synth-shared';
import { lookupContextWindow } from '@itphx/synth-shared';
import { ProviderFactory, resolveProviderCompatibility } from '../../providers/base.js';
import type { BaseProvider } from '../../providers/base.js';
import { GatewayProvider, DISABLED_GATEWAY_CONFIG } from '../gateway/index.js';
import type {
  ObfuscationMapStore,
  AuditLogger,
  RateLimiter,
  LlmFilterRegistry,
  SecretAutoCapture,
  SecretValuesCache,
} from '../gateway/index.js';
import type { SecretPatternRepository } from '../../storage/ports/secret-pattern-repository.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { ModelRouter, RoutingDecision } from '../router/router.js';
import type { ProviderLoadRegistry } from '../llm/concurrency.js';
import { warning } from '../../logger.js';
import { t } from '../system-messages.js';
import { resolveMaxOutputTokens } from './max-output.js';
import { toCoreProviderConfig } from '../router/utils.js';

/**
 * Конфиг инстанса → конфиг ядра (ADR-084) — реэкспорт для прежних потребителей.
 *
 * Сама сборка живёт в `router/utils.ts`: это единственный источник правила
 * «`provider.numCtx` → иначе окно модели из каталога». Иначе пути создания
 * провайдера расходятся, и локальный раннер (Ollama) перезагружает модель на
 * каждом вызове с другим `num_ctx`.
 */
export { toCoreProviderConfig };

/**
 * Размер контекстного окна модели: приоритет у сохранённого значения
 * (ModelConfig.contextWindow через оптимизатор), иначе справочник.
 */
export function resolveModelContextWindow(modelName: string, optimizer: ContextOptimizer | null): number {
  const window = optimizer?.getContextWindow(modelName);
  if (window && window > 0) return window;
  return lookupContextWindow(modelName).window;
}

/** Эффективная модель сессии/провайдера (fallback-цепочка). */
export function getEffectiveModel(
  session: Session,
  providerName: string,
  providerLoader: (name: string) => SharedProviderConfig | null,
): string {
  return session.settings.model || providerLoader(providerName)?.defaultModel || '';
}

/** Зависимости gateway-обвязки провайдера (ADR-036). */
export interface GatewayWrapDeps {
  gatewayConfig: LLMGatewayConfig | null;
  gatewayPatternStore: SecretPatternRepository | null;
  obfMapStore: ObfuscationMapStore | null;
  /**
   * PROP-145 шаг 4a: кэш значений vault — маскировка значений доступных сессии
   * секретов и запись ссылок вместо значений. Не задан — только паттерн-детект
   * (прежнее поведение).
   */
  secretValues?: SecretValuesCache | null;
  /**
   * PROP-145 (фаза 4b): авто-захват задетектированных значений в vault.
   * Не задан (или `autoCapture: 'off'`) — значение остаётся в legacy-карте
   * (прежнее поведение).
   */
  secretAutoCapture?: SecretAutoCapture | null;
  gatewayAudit: AuditLogger | null;
  gatewayRateLimiter: RateLimiter | null;
  gatewayPayloadLogPath: string | undefined;
  /** ADR-094: реестр метрик — обёртка ставится и при выключенном gateway. */
  metrics?: MetricsRegistry;
  /**
   * ADR-090: реестр фильтров LLM-вызовов. Не задан/пуст —
   * прежнее поведение (фильтры не выполняются).
   */
  filters?: LlmFilterRegistry;
  /**
   * Планировщик обращений к провайдерам (п.9): реестр загрузки. Один экземпляр
   * на процесс (создаётся в `deps`). Не задан — без ограничения одновременности
   * (прежнее поведение).
   */
  loadRegistry?: ProviderLoadRegistry;
  /**
   * Приоритет вызовов этого шва. Не задан — выводится из сессии:
   * `sessionOrigin === 'subagent'` → фоновый (низкий приоритет), иначе
   * интерактивный (высокий).
   *
   * Почему саб-агент — фон: пока ребёнок работает, родитель **не держит** слот
   * провайдера (слот снимается до вызова инструмента), поэтому ребёнок не может
   * заблокировать сам себя, а живой ход человека важнее автоматики.
   */
  isBackground?: boolean;
}

/**
 * ADR-036: оборачивает провайдер в GatewayProvider с привязкой к сессии.
 * Если gateway выключен — возвращает провайдер как есть (обратная совместимость),
 * но при заданном реестре метрик обёртка остаётся (только учёт вызовов, ADR-094).
 */
export function wrapWithGateway(provider: BaseProvider, session: Session, deps: GatewayWrapDeps): BaseProvider {
  if (!deps.gatewayConfig && !deps.metrics) return provider;
  const patternStore = deps.gatewayPatternStore;
  const secretValues = deps.secretValues ?? null;
  const autoCapture = deps.secretAutoCapture ?? null;
  return new GatewayProvider(provider, deps.gatewayConfig ?? DISABLED_GATEWAY_CONFIG, {
    getMap: () => deps.obfMapStore!.get(session.id),
    // PROP-145 шаг 4a: карта и ссылки пишутся **одной** мутацией метаданных.
    saveMap: (map, refs) => (refs && Object.keys(refs).length > 0
      && typeof deps.obfMapStore?.setWithRefs === 'function'
      ? deps.obfMapStore.setWithRefs(session.id, map, refs)
      : deps.obfMapStore!.set(session.id, map)),
    // Стор может быть legacy-моком/реализацией без ссылок — тогда не задаём.
    ...(typeof deps.obfMapStore?.getRefs === 'function'
      ? { getRefs: () => deps.obfMapStore!.getRefs(session.id) }
      : {}),
    ...(secretValues
      ? { getKnownSecrets: () => secretValues.resolveForSession(session) }
      : {}),
    // PROP-145 (фаза 4b): задетектированные значения, которых нет в vault, —
    // в авто-секреты скоупа (по настройке `security.obfuscation.autoCapture`).
    ...(autoCapture
      ? { captureDetectedSecrets: (values: readonly string[]) => autoCapture.captureForSession(session, values) }
      : {}),
    getAudit: () => deps.gatewayAudit!,
    getRateLimiter: () => deps.gatewayRateLimiter!,
    getPatterns: patternStore ? () => patternStore.getPatterns() : undefined,
    payloadLogPath: deps.gatewayPayloadLogPath,
    sessionId: session.id,
    userId: session.userId ?? '',
    metrics: deps.metrics,
    filters: deps.filters,
    ...(deps.loadRegistry ? { loadRegistry: deps.loadRegistry } : {}),
    // Приоритет планировщика (п.9): явный флаг сильнее вывода из сессии.
    ...((deps.isBackground ?? session.sessionOrigin === 'subagent') ? { isBackground: true } : {}),
    ...(session.settings?.agentRole ? { agentRole: session.settings.agentRole } : {}),
  });
}

/**
 * Переопределения выборки провайдера/модели и сэмплинга от агента
 * (`AgentDefinition.provider`/`model`/`temperature`/`topP`/`topK`).
 *
 * Приоритет полей (`provider`/`model`): агент → сообщение → настройка сессии.
 * У `topP`/`topK` значение `0` означает «не задано» (как и `undefined`):
 * фильтрует вызывающий, в провайдер уходят только положительные значения.
 */
export interface ProviderOverrides {
  provider?: string;
  model?: string;
  /** Температура агента (undefined — `session.settings.temperature`, затем дефолт модели). */
  temperature?: number;
  topP?: number;
  topK?: number;
}

/**
 * Код причины, по которой пару агента разрешить нельзя (этап «модель агента»).
 *
 * Пара агента авторитетна: если её нельзя разрешить (нет модели в каталоге,
 * неоднозначный провайдер, у провайдера нет дефолтной модели), ход **не**
 * начинается с чужой моделью — отказ с этой причиной (durable stop-запись /
 * `400` на HTTP), а не тихий фоллбек на сессию/родителя.
 */
export type AgentModelPairFailureCode =
  | 'agent_model_unknown'
  | 'agent_model_ambiguous'
  | 'agent_provider_unknown';

/** Причина, по которой пару агента разрешить нельзя. */
export interface AgentModelPairFailure {
  code: AgentModelPairFailureCode;
  /** Заданная половина пары (для текста/деталей отказа). */
  provider?: string;
  /** Заданная половина пары (для текста/деталей отказа). */
  model?: string;
  /** Провайдеры каталога, у которых есть такая модель (`agent_model_ambiguous`). */
  candidates?: string[];
}

/** Результат резолва пары агента: полная пара либо причина отказа. */
export interface AgentModelPairResolution {
  provider?: string;
  model?: string;
  failure?: AgentModelPairFailure;
}

/** Половины пары агента, как они записаны в определении (`AgentDefinition`). */
export interface AgentModelPairInput {
  provider?: string;
  model?: string;
}

/**
 * Минимум конфига провайдера для резолва пары агента — `defaultModel`.
 *
 * Резолв пары читает **только** дефолтную модель провайдера, поэтому порт
 * объявлен этим минимумом: резолвер шага пайплайна (`pipelines/step-provider.ts`)
 * работает со своим, более узким типом конфига и не обязан приводить его к
 * полному `ProviderConfig`.
 */
export interface AgentModelPairProviderLike {
  defaultModel?: string;
}

/** Источники резолва половины пары агента (каталог моделей + реестр провайдеров). */
export interface AgentModelPairDeps {
  /** Конфиг провайдера из реестра инстанса (`provider.defaultModel`). */
  providerLoader: (name: string) => AgentModelPairProviderLike | null;
  /**
   * Провайдеры каталога, у которых есть модель с именем `model`
   * (`ModelConfig.name`). Не задан — половина «модель без провайдера» не
   * резолвится (отказ `agent_model_unknown`): угадывать провайдера нельзя.
   */
  resolveModelProviders?: (model: string) => string[];
}

/**
 * Резолв пары «провайдер+модель» агента по каталогу/реестру.
 *
 * Правило (пара агента авторитетна):
 *  - обе половины заданы — берутся как есть (их валидность проверяет каталог
 *    при записи агента и `resolveModelEnabled` на ходе);
 *  - задан только `provider` — модель берётся из `provider.defaultModel`
 *    (не из `session.settings.model`);
 *  - задана только `model` — провайдер ищется по каталогу, ровно одно
 *    совпадение; ноль или несколько — явный отказ.
 *
 * Пустая половина («не задано») — как отсутствующая: агент мог не задавать пару
 * вовсе (тогда резолв ничего не возвращает и работает прежний путь сессии).
 */
export function resolveAgentModelPair(
  pair: AgentModelPairInput,
  deps: AgentModelPairDeps,
): AgentModelPairResolution {
  const providerInput = pair.provider?.trim() ?? '';
  const modelInput = pair.model?.trim() ?? '';
  if (!providerInput && !modelInput) return {};

  // Обе половины заданы — пара авторитетна, ничего не подмешиваем.
  if (providerInput && modelInput) return { provider: providerInput, model: modelInput };

  if (providerInput) {
    // Провайдер без модели: дефолтная модель **провайдера**, а не сессии.
    const config = deps.providerLoader(providerInput);
    const defaultModel = (config?.defaultModel ?? '').trim();
    if (!config || !defaultModel) {
      return { failure: { code: 'agent_provider_unknown', provider: providerInput } };
    }
    return { provider: providerInput, model: defaultModel };
  }

  // Модель без провайдера: только однозначное совпадение по каталогу.
  const candidates = [...new Set(deps.resolveModelProviders?.(modelInput) ?? [])].filter(Boolean);
  if (candidates.length === 0) {
    return { failure: { code: 'agent_model_unknown', model: modelInput } };
  }
  if (candidates.length > 1) {
    return { failure: { code: 'agent_model_ambiguous', model: modelInput, candidates } };
  }
  return { provider: candidates[0], model: modelInput };
}

/**
 * Текст отказа по нерезрешимой паре агента (`resolveAgentModelPair`).
 *
 * Один источник формулировки для всех путей: ход (`phases/process-setup.ts`),
 * саб-агент и шаг пайплайна (`pipelines/step-provider.ts`) называют причину
 * одинаково — «пара агента не разрешена», а не «провайдер не найден».
 */
export function agentModelPairFailureText(failure: AgentModelPairFailure, agentRole?: string): string {
  const agent = agentRole || '-';
  switch (failure.code) {
    case 'agent_model_ambiguous':
      return t('router.agent_model_ambiguous', {
        agent,
        model: failure.model ?? '-',
        providers: (failure.candidates ?? []).join(', ') || '-',
      });
    case 'agent_provider_unknown':
      return t('router.agent_provider_unknown', {
        agent,
        provider: failure.provider ?? t('router.provider_unspecified'),
      });
    case 'agent_model_unknown':
    default:
      return t('router.agent_model_unknown', { agent, model: failure.model ?? '-' });
  }
}

/** Зависимости создания провайдера сессии. */
export interface GetProviderDeps {
  providerLoader: (name: string) => SharedProviderConfig | null;
  /**
   * Провайдеры каталога, у которых есть модель с таким именем — резолв половины
   * пары агента «модель без провайдера» (`resolveAgentModelPair`). Не задан —
   * половина не резолвится (отказ `agent_model_unknown`).
   */
  resolveModelProviders?: (model: string) => string[];
  optimizer: ContextOptimizer | null;
  gateway: GatewayWrapDeps;
  /**
   * Совместимость из каталога: слияние `provider.compatibility` (JSON
   * провайдера) и `model.compatibility` (каталог моделей, включая shorthand
   * `requiresReasoning`). `undefined` — явных значений нет, работают
   * эвристики провайдера.
   */
  resolveModelCompatibility?: (providerName: string, modelName: string) => ModelCompatibility | undefined;
  /**
   * Лимит вывода модели из каталога (`ModelConfig.maxOutputTokens`).
   * `undefined`/`0` — лимит неизвестен: резолв идёт по сессии/конфигу.
   */
  resolveModelMaxOutputTokens?: (providerName: string, modelName: string) => number | undefined;
  /** `llm.maxTokens` — лимит вывода по умолчанию (`0`/`undefined` — дефолт ядра). */
  defaultMaxOutputTokens?: number;
}

/**
 * Лимит вывода вызова: сессия → каталог (он же кап) → конфиг → дефолт, плюс
 * пол для моделей с обязательным reasoning (adaptive thinking в том же
 * `max_tokens` иначе съедает ответ) и адаптивное ужатие до свободного места в
 * контекстном окне (догон промпта не должен приводить к ошибке провайдера
 * «context length exceeded»).
 */
function callMaxOutputTokens(
  session: Session,
  providerName: string,
  modelName: string,
  deps: GetProviderDeps,
  sharedConfig?: SharedProviderConfig | null,
  resolvedCompatibility?: ModelCompatibility,
  contextWindow?: number,
): number {
  const compatibility = resolvedCompatibility
    ?? deps.resolveModelCompatibility?.(providerName, modelName);
  // Оценка входа — из оптимизатора контекста (та же оценка, что у сжатия
  // и предупреждений о заполненности окна): своего второго оценщика не заводим.
  // `maxTokens` провайдера живёт весь ход, поэтому вход оценивается по
  // собранной истории сессии — точное значение на шаге оркестратор уточняет
  // отдельно (предохранитель окна).
  let inputEstimatedTokens: number | undefined;
  try {
    const estimate = deps.optimizer?.estimatePromptTokens(session);
    if (typeof estimate === 'number' && Number.isFinite(estimate) && estimate > 0) {
      inputEstimatedTokens = estimate;
    }
  } catch {
    // fail-open: без оценки остаётся базовый лимит
  }
  return resolveMaxOutputTokens({
    sessionMax: session.settings.maxTokens,
    modelMax: deps.resolveModelMaxOutputTokens?.(providerName, modelName),
    configMax: deps.defaultMaxOutputTokens,
    requireReasoning: resolveProviderCompatibility({
      type: sharedConfig?.type,
      name: providerName,
      url: sharedConfig?.baseUrl,
      model: modelName,
      compatibility,
    }).requireReasoning,
    ...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
    ...(inputEstimatedTokens !== undefined ? { inputEstimatedTokens } : {}),
  });
}

/** Создаёт провайдера для сессии (без роутера) или `null` при ошибке/отсутствии. */
export function getProvider(
  providerName: string,
  session: Session,
  reasoningLevel: ReasoningLevel | undefined,
  deps: GetProviderDeps,
  overrides: ProviderOverrides = {},
): BaseProvider | null {
  // Модель: агент → настройка сессии → defaultModel провайдера (ниже).
  const modelName = overrides.model || session.settings.model || '';
  const sharedConfig = deps.providerLoader(providerName);
  if (!sharedConfig) return null;

  try {
    const effectiveModel = modelName || sharedConfig.defaultModel || '';
    const contextWindow = resolveModelContextWindow(effectiveModel, deps.optimizer);
    const compatibility = deps.resolveModelCompatibility?.(providerName, effectiveModel);
    const provider = ProviderFactory.create(
      providerName,
      {
        ...toCoreProviderConfig(
          sharedConfig,
          effectiveModel,
          reasoningLevel ?? session.settings.reasoningLevel,
          compatibility,
          // Окно модели — внутрь общей сборки: `provider.numCtx` всё равно
          // приоритетнее (правило одно на все пути, см. `resolveNumCtx`).
          contextWindow,
        ),
        maxTokens: callMaxOutputTokens(session, providerName, effectiveModel, deps, sharedConfig, compatibility, contextWindow),
      },
      // Температура: агент → настройка сессии → дефолт модели (undefined не отправляем).
      overrides.temperature ?? session.settings.temperature,
      // top-p/top-k: только от агента (провайдерский дефолт — не задаём поле).
      overrides.topP,
      overrides.topK,
    );
    return wrapWithGateway(provider, session, deps.gateway);
  } catch (e) {
    warning('ORCHESTRATOR', `Failed to create provider ${providerName}: ${e}`);
    return null;
  }
}

/** Зависимости выбора провайдера/модели через роутер (ADR-034). */
export interface RouteProviderDeps extends GetProviderDeps {
  router: ModelRouter | null;
}

/**
 * Выбор провайдера и модели через роутер (ADR-034).
 * Если роутер недоступен — fallback на getProvider().
 *
 * `overrides` — явный выбор агента (`AgentDefinition.provider`/`model`) и его
 * сэмплинг (`temperature`/`topP`/`topK`). Задан `provider` или `model` — роутер
 * не вызывается вовсе (агент перекрывает эвристики), а пара достраивается
 * **по каталогу/реестру** (`resolveAgentModelPair`): половина пары не берётся
 * из сообщения/сессии — иначе ход ушёл бы на чужую модель. Иначе — прежний путь
 * через роутер; `topP`/`topK` прокидываются в пул провайдеров (у роутера модель
 * своя, сэмплинг — агента).
 */
export async function routeProvider(
  session: Session,
  message: Message,
  reasoningLevel: ReasoningLevel | undefined,
  debugCollector: import('../../debug.js').DebugCollector | undefined,
  deps: RouteProviderDeps,
  overrides: ProviderOverrides = {},
): Promise<{ provider: BaseProvider; providerName: string; modelName: string; decision?: RoutingDecision } | null> {
  // Приоритет: агент → сессия → дефолт модели (undefined — не отправляем поле).
  const effectiveTemperature = overrides.temperature ?? session.settings.temperature;

  // Агент задал провайдера и/или модель — явный выбор важнее эвристик роутера
  // (роутер подбирал бы категорию по тексту сообщения и перебил бы агента).
  // Пара агента **авторитетна**: недостающая половина резолвится по каталогу/
  // реестру (не из сообщения/сессии). Не разрешилась — провайдера не создаём
  // (вызывающий сообщает причину: `process-setup` резолвит пару заранее и
  // отдаёт понятный отказ, а не «провайдер не найден»).
  if (overrides.provider || overrides.model) {
    const pair = resolveAgentModelPair(overrides, deps);
    if (pair.failure || !pair.provider) {
      const reason = pair.failure?.code ?? 'agent_model_unknown';
      warning(
        'ORCHESTRATOR',
        `пара агента не разрешена (${reason}): ${overrides.provider ?? '-'}/${overrides.model ?? '-'}`,
      );
      return null;
    }
    const providerName = pair.provider;
    const modelName = pair.model;
    const provider = getProvider(providerName, session, reasoningLevel, deps, {
      ...overrides,
      provider: providerName,
      ...(modelName ? { model: modelName } : {}),
    });
    if (!provider) return null;
    return { provider, providerName, modelName: provider.model };
  }

  if (deps.router && session.settings.routingEnabled !== false) {
    const toolCallNames = message.toolCalls?.map((tc) => {
      const func = tc.function as { name: string } | undefined;
      return func?.name || '';
    }).filter(Boolean);

    const decision = await deps.router.route({
      sessionSettings: session.settings,
      userMessage: message.content,
      toolCalls: toolCallNames,
    });

    // ADR-084: метрики decision-классификации категории (ADR-034). Сигнал
    // публикуется только когда категорию определила decision-модель
    // (`strategy='decision'`), а не словарный классификатор.
    if (debugCollector && decision.strategy === 'decision') {
      debugCollector.addContext('decision_routing', {
        category: decision.category,
        confidence: decision.confidence,
        signals: decision.signals,
      });
    }

    const routedWindow = resolveModelContextWindow(decision.modelName, deps.optimizer);
    let provider = deps.router.getProvider(
      decision,
      effectiveTemperature,
      reasoningLevel ?? session.settings.reasoningLevel,
      callMaxOutputTokens(
        session, decision.providerName, decision.modelName, deps,
        deps.providerLoader(decision.providerName),
      ),
      routedWindow > 0 ? routedWindow : undefined,
      // top-p/top-k агента: модель выбрал роутер, сэмплинг — агента.
      overrides.topP,
      overrides.topK,
    );
    if (provider) {
      // ADR-036: ProviderPool уже оборачивает провайдера через gatewayFactory.
      // Повторная обёртка дублировала бы guard/аудит/rate-limit — пропускаем.
      if (!(provider instanceof GatewayProvider)) {
        provider = wrapWithGateway(provider, session, deps.gateway);
      } else {
        // Планировщик (п.9): экземпляр пула разделяется между сессиями, поэтому
        // приоритет ставится на клон вызова (фон/саб-агент — низкий).
        const isBackground = deps.gateway.isBackground ?? session.sessionOrigin === 'subagent';
        if (isBackground) provider = provider.withBackground(true);
      }
      return {
        provider,
        providerName: decision.providerName,
        modelName: decision.modelName,
        decision,
      };
    }

    // Fallback: если decision не содержит валидного провайдера/модели
    // (например, категория не имеет маппинга в routingContent),
    // используем стандартный getProvider() для провайдера сессии
    const fallbackName = session.settings.provider || '';
    provider = getProvider(fallbackName, session, reasoningLevel, deps, overrides);
    if (provider) {
      return {
        provider,
        providerName: fallbackName,
        modelName: getEffectiveModel(session, fallbackName, deps.providerLoader),
        decision,
      };
    }
  }

  // Fallback: старый метод (если роутер недоступен или все пути выше не сработали)
  const providerName = (message.provider as string) || session.settings.provider || '';
  const provider = getProvider(providerName, session, reasoningLevel, deps, overrides);
  if (!provider) return null;

  return {
    provider,
    providerName,
    modelName: provider.model,
  };
}
