/**
 * ProviderPool — кеширование экземпляров BaseProvider (ADR-034).
 * Ключ кеша: `${providerName}:${modelName}:${temperature}:${reasoningLevel}:…:${topP}:${topK}`.
 * Temperature/topP/topK входят в ключ: у агентов они разные, и без них агенты
 * получали бы один и тот же экземпляр провайдера (`auto` — дефолт модели).
 * При включённом LLM Gateway (ADR-036) созданный провайдер оборачивается
 * в GatewayProvider через gatewayFactory. Фабрику передаёт оркестратор:
 * GatewayProvider нужны getMap/saveMap от сессии, которых в пуле нет,
 * поэтому пул сам GatewayProvider не создаёт.
 */

import type { ProviderConfig as SharedProviderConfig, LLMGatewayConfig, ReasoningLevel, ModelCompatibility } from '@itphx/synth-shared';
import { ProviderFactory } from '../../providers/base.js';
import type { BaseProvider } from '../../providers/base.js';
import { warning } from '../../logger.js';
import { AUDIT_REDACTED, redactAuditCommand } from '../permission/audit-redact.js';
import { toCoreProviderConfig } from './utils.js';

/**
 * Стабильный ключ совместимости для кеша провайдеров: порядок полей
 * сортируется, чтобы одинаковые наборы давали один ключ.
 */
function _compatibilityKey(compatibility: ModelCompatibility | undefined): string {
  if (!compatibility) return 'auto';
  const entries = Object.entries(compatibility)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? JSON.stringify(entries) : 'auto';
}

/**
 * Текст причины, по которой пул не отдал провайдера.
 *
 * Наружу пул возвращает `null` (fail-closed у вызывающих), поэтому без записи в
 * лог причина исчезала: отказ `task` выглядел как «провайдер не настроен» даже
 * когда провайдер настроен и работает. В лог идут только имя провайдера,
 * модель и текст ошибки — креды/URL с паролем/заголовки маскируются.
 */
function _failureText(
  providerName: string,
  modelName: string,
  error: unknown,
  apiKey?: string,
): string {
  const reason = error instanceof Error ? error.message : String(error);
  // Значение `apiKey` провайдера могло попасть в текст исключения (конструктор
  // провайдера) — маскируем его явно, остальное (DSN с паролем, `Bearer`,
  // заголовки) — эвристиками того же модуля, что журнал решений по правам.
  const safe = redactAuditCommand(_maskKnownSecrets(reason, [apiKey]));
  return `не удалось создать провайдера "${providerName}" для модели "${modelName}" (${safe})`;
}

/** Замаскировать в тексте заранее известные значения-секреты. */
function _maskKnownSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    out = out.split(secret).join(AUDIT_REDACTED);
  }
  return out;
}

export class ProviderPool {
  private readonly _cache = new Map<string, BaseProvider>();
  /** ADR-084: кеш decision-провайдеров (всегда обёрнутых в GatewayProvider). */
  private readonly _decisionCache = new Map<string, BaseProvider>();
  private readonly _providerLoader: (name: string) => SharedProviderConfig | null;
  private _gatewayConfig: LLMGatewayConfig | null;
  private _gatewayFactory: ((inner: BaseProvider) => BaseProvider) | null;
  /** ADR-084: фабрика обвязки decision-провайдеров (применяется всегда). */
  private _decisionGatewayFactory: ((inner: BaseProvider) => BaseProvider) | null;
  /**
   * Резолвер совместимости по каталогу: слияние `provider.compatibility` и
   * `model.compatibility` (включая shorthand `requiresReasoning`).
   * `undefined` — явных значений нет, работают эвристики провайдера.
   */
  private readonly _modelCompatibility: ((providerName: string, modelName: string) => ModelCompatibility | undefined) | null;

  constructor(
    providerLoader: (name: string) => SharedProviderConfig | null,
    gatewayConfig?: LLMGatewayConfig,
    gatewayFactory?: (inner: BaseProvider) => BaseProvider,
    decisionGatewayFactory?: (inner: BaseProvider) => BaseProvider,
    modelCompatibility?: (providerName: string, modelName: string) => ModelCompatibility | undefined,
  ) {
    this._providerLoader = providerLoader;
    this._gatewayConfig = gatewayConfig ?? null;
    this._gatewayFactory = gatewayFactory ?? null;
    this._decisionGatewayFactory = decisionGatewayFactory ?? null;
    this._modelCompatibility = modelCompatibility ?? null;
  }

  getProvider(
    providerName: string,
    modelName: string,
    temperature?: number,
    reasoningLevel?: ReasoningLevel,
    maxTokens?: number,
    numCtx?: number,
    /** top-p агента; `0`/undefined — не задано (дефолт провайдера). */
    topP?: number,
    /** top-k агента; `0`/undefined — не задано (дефолт провайдера). */
    topK?: number,
  ): BaseProvider | null {
    const sharedConfig = this._providerLoader(providerName);
    if (!sharedConfig) return null;
    const effectiveModel = modelName || sharedConfig.defaultModel || '';
    // Совместимость из каталога (provider+model, если он подключён); иначе —
    // автоопределение в провайдере. Входит в ключ кэша: смена `compatibility`
    // в каталоге не должна отдавать старый экземпляр.
    const compatibility = this._modelCompatibility?.(providerName, effectiveModel);

    // Явный `provider.numCtx` входит в ключ: правка размера окна в каталоге
    // провайдеров иначе продолжила бы отдавать закэшированный инстанс с прежним
    // `num_ctx` (локальный раннер перезагружал бы модель туда-обратно).
    const cacheKey = `${providerName}:${modelName}:${temperature ?? 'auto'}:${reasoningLevel ?? 'none'}:${maxTokens ?? ''}:${sharedConfig.numCtx ?? ''}:${numCtx ?? ''}:${topP ?? 'auto'}:${topK ?? 'auto'}:${_compatibilityKey(compatibility)}`;
    const cached = this._cache.get(cacheKey);
    if (cached) return cached;

    try {
      const coreConfig = toCoreProviderConfig(
        sharedConfig,
        effectiveModel,
        reasoningLevel,
        compatibility,
        // Приоритет: явный provider.numCtx > переданный numCtx
        // (ModelConfig.contextWindow) — правило в `resolveNumCtx`.
        numCtx,
      );
      coreConfig.maxTokens = maxTokens;
      const provider = ProviderFactory.create(
        providerName,
        coreConfig,
        temperature,
        topP,
        topK,
      );
      const wrapped = this._applyGateway(provider);
      this._cache.set(cacheKey, wrapped);
      return wrapped;
    } catch (e) {
      warning('ORCHESTRATOR', `ProviderPool.getProvider: ${_failureText(providerName, modelName, e, sharedConfig.apiKey)}`);
      return null;
    }
  }

  clear(): void {
    this._cache.clear();
    this._decisionCache.clear();
  }

  /**
   * ADR-084: decision-провайдер (`type: 'decision'`), обёрнутый в GatewayProvider
   * **всегда** (при заданной фабрике обвязки). В отличие от `getProvider`, gateway
   * не опционален: decision-путь обязан проходить через guard/обфускацию/аудит.
   */
  getDecisionProvider(providerName: string, modelName: string): BaseProvider | null {
    const model = modelName || '';
    const sharedConfig = this._providerLoader(providerName);
    if (!sharedConfig) return null;

    const effectiveModel = model || sharedConfig.defaultModel || '';
    const compatibility = this._modelCompatibility?.(providerName, effectiveModel);
    const cacheKey = `decision:${providerName}:${model}:${_compatibilityKey(compatibility)}`;
    const cached = this._decisionCache.get(cacheKey);
    if (cached) return cached;

    try {
      const coreConfig = toCoreProviderConfig(
        sharedConfig,
        effectiveModel,
        undefined,
        compatibility,
      );
      const provider = ProviderFactory.create(providerName, coreConfig);
      const wrapped = this._decisionGatewayFactory
        ? this._decisionGatewayFactory(provider)
        : provider;
      this._decisionCache.set(cacheKey, wrapped);
      return wrapped;
    } catch (e) {
      warning('ORCHESTRATOR', `ProviderPool.getDecisionProvider: ${_failureText(providerName, model, e, sharedConfig.apiKey)}`);
      return null;
    }
  }

  /** ADR-084: обновление обвязки decision-провайдеров (сбрасывает их кеш). */
  setDecisionGatewayFactory(
    factory: ((inner: BaseProvider) => BaseProvider) | null,
  ): void {
    this._decisionGatewayFactory = factory;
    this._decisionCache.clear();
  }

  /** ADR-036: live-переключение gateway. Сбрасывает кеш — провайдеры пересоздаются с новой обёрткой. */
  setGateway(
    gatewayConfig: LLMGatewayConfig | null | undefined,
    gatewayFactory: ((inner: BaseProvider) => BaseProvider) | null,
  ): void {
    this._gatewayConfig = gatewayConfig ?? null;
    this._gatewayFactory = gatewayFactory ?? null;
    this._cache.clear();
  }

  /**
   * ADR-036/ADR-094: если задана фабрика — оборачиваем. Фабрика может быть
   * передана и при выключенном gateway (disabled-конфиг) ради учёта метрик.
   */
  private _applyGateway(provider: BaseProvider): BaseProvider {
    if (this._gatewayFactory) {
      return this._gatewayFactory(provider);
    }
    return provider;
  }
}
