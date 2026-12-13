/**
 * ADR-095 (шаг O9f): gateway-обвязка — фабрики `GatewayProvider` для пула
 * провайдеров, decision-слоя и хуки суммаризации.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Методы фасада удалены: вызовы идут напрямую в модуль (конструктор и
 * `setGatewayConfig`).
 *
 * Здесь:
 *  - `optimizerGatewayHooks` — обвязка суммаризации (`ContextOptimizer` создаёт
 *    провайдера напрямую, поэтому получает общую gateway-обвязку);
 *  - `poolGatewayFactory` — обёртка провайдеров пула (у пула нет сессии, карта
 *    обфускации пустая);
 *  - `decisionGatewayFactory` — обвязка decision-провайдеров (оборачиваются
 *    **всегда**, в отличие от chat).
 *
 * Инвариант 3 (любой LLM-вызов — через `GatewayProvider`) не ослаблен: все три
 * точки ставят обёртку всегда, при выключенном gateway — с
 * `DISABLED_GATEWAY_CONFIG` (passthrough, но учёт вызовов и общий контур
 * фильтров). ADR-090: реестр фильтров — тот же экземпляр инстанса.
 */
import type { LLMGatewayConfig } from '@itphx/synth-shared';
import { join } from 'node:path';
import type { ContextOptimizerGatewayHooks } from '../context/optimizer.js';
import {
  AuditLogger,
  DISABLED_GATEWAY_CONFIG,
  GatewayProvider,
  ObfuscationMapStore,
  RateLimiter,
} from '../gateway/index.js';
import type { BaseProvider } from '../../providers/base.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';

/** ADR-084: безопасный дефолт gateway-конфига для decision-провайдеров (см. `DISABLED_GATEWAY_CONFIG`). */
const DEFAULT_DECISION_GATEWAY_CONFIG: LLMGatewayConfig = DISABLED_GATEWAY_CONFIG;

/**
 * ADR-036/ADR-119: gateway-обвязка суммаризации. Задаётся **всегда**
 * (инвариант 3: любой LLM-вызов — через `GatewayProvider`): при выключенном
 * gateway берётся `DISABLED_GATEWAY_CONFIG` — вызов идёт passthrough
 * (guard/обфускация no-op), но учитывается метриками и виден фильтрам при
 * включении gateway. `AuditLogger` ленив: файл создаётся только при записи,
 * а при `enabled:false` записей нет.
 */
export function optimizerGatewayHooks(source: OrchestratorDepsSource): ContextOptimizerGatewayHooks {
  const config = source.gatewayConfig ?? DISABLED_GATEWAY_CONFIG;
  const audit = source.gatewayAudit
    ?? new AuditLogger(join(source.dataDir, 'audit', 'llm-gateway.jsonl'));
  const rateLimiter = source.gatewayRateLimiter
    ?? new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const obfMapStore = source.obfMapStore
    ?? new ObfuscationMapStore(source.sessionManager, source.secretValues);
  return {
    config,
    audit,
    rateLimiter,
    obfMapStore,
    // PROP-145 (шаг 4a): значения доступных сессии секретов vault —
    // маскировка значений и ссылка вместо значения (суммаризация).
    secretValues: source.secretValues,
    // PROP-145 (фаза 4b): авто-захват задетектированных значений в vault —
    // суммаризация идёт тем же gateway-контуром.
    secretAutoCapture: source.secretAutoCapture,
    // ADR-090: суммаризация — тоже LLM-вызов, фильтры
    // фазы `pre_request` видят и её (порядок — тот же gateway-контур).
    filters: source.llmFilters,
    ...(source.metrics ? { metrics: source.metrics } : {}),
    ...(source.loadRegistry ? { loadRegistry: source.loadRegistry } : {}),
  };
}

/**
 * ADR-036: фабрика gateway-обёртки для ProviderPool — единая точка (конструктор
 * и live-переключение). У пула нет сессии, поэтому карта обфускации пустая:
 * защита от утечки секретов работает, карта не персистится.
 *
 * ADR-090: тот же реестр фильтров — так embedding-фаза
 * видит эмбеддинги микро-слоя (`router/micro/models/embedding-model.ts` берёт
 * провайдера из пула, а пул оборачивает его в `GatewayProvider`).
 */
export function poolGatewayFactory(
  source: OrchestratorDepsSource,
  gatewayConfig: LLMGatewayConfig = source.gatewayConfig ?? DISABLED_GATEWAY_CONFIG,
): (inner: BaseProvider) => BaseProvider {
  return (inner) => new GatewayProvider(inner, gatewayConfig, {
    getMap: async () => ({}),
    saveMap: async () => {},
    getAudit: () => source.gatewayAudit!,
    getRateLimiter: () => source.gatewayRateLimiter!,
    payloadLogPath: source.gatewayPayloadLogPath,
    sessionId: '',
    userId: '',
    metrics: source.metrics ?? undefined,
    filters: source.llmFilters,
    ...(source.loadRegistry ? { loadRegistry: source.loadRegistry } : {}),
  });
}

/**
 * ADR-084: фабрика обвязки decision-провайдеров — оборачиваем **всегда**
 * (инвариант №3), в отличие от chat. Если LLM Gateway выключен, берём
 * безопасный дефолт: guard no-op, безлимитный rate limiter и audit-логгер
 * по стандартному пути (обёртка не падает и не требует `gateway.enabled`).
 */
export function decisionGatewayFactory(source: OrchestratorDepsSource): (inner: BaseProvider) => BaseProvider {
  const config = source.gatewayConfig ?? DEFAULT_DECISION_GATEWAY_CONFIG;
  const audit = source.gatewayAudit
    ?? new AuditLogger(join(source.dataDir, 'audit', 'llm-gateway.jsonl'));
  const rateLimiter = source.gatewayRateLimiter
    ?? new RateLimiter(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const patternStore = source.gatewayPatternStore;
  return (inner) => new GatewayProvider(inner, config, {
    getMap: async () => ({}),
    saveMap: async () => {},
    getAudit: () => audit,
    getRateLimiter: () => rateLimiter,
    getPatterns: patternStore ? () => patternStore.getPatterns() : undefined,
    payloadLogPath: source.gatewayPayloadLogPath,
    sessionId: '',
    userId: '',
    metrics: source.metrics ?? undefined,
    filters: source.llmFilters,
    ...(source.loadRegistry ? { loadRegistry: source.loadRegistry } : {}),
  });
}
