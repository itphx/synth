import { Hono } from 'hono';
import type { AuthKit } from '../auth/middleware.js';
import type { JsonStoreLike } from '@itphx/synth-core';
import type { DefaultModelPair } from '@itphx/synth-core';
import type { ProviderModelsCascadeOptions, ProviderProbeGatewayOptions } from '@itphx/synth-core';
import type { EgressPolicy, ProviderConfig } from '@itphx/synth-shared';
import { createProviderRoutes as createCoreProviderRoutes } from '@itphx/synth-core';
import type { EgressLogSink, ModelsChangedHook, ProviderApiKeyVaultOptions } from '@itphx/synth-core';
import { t } from '../lib/i18n.js';
import { createRateLimiter } from '../middleware/rate-limiter.js';

/** Инъекция egress-политики/журнала для `/fetch-icon` (резолвер из deps). */
export interface ProviderRoutesEgressOptions {
  /** Живой резолвер `egress.tools` (per-request; без него — встроенный дефолт). */
  resolvePolicy?: () => Promise<EgressPolicy>;
  /** Приёмник журнала внешних запросов (scope `providers`). */
  log?: EgressLogSink;
}

/**
 * Обвязка проверки провайдера: пробный чат через LLM Gateway (инвариант 3) и
 * каскад моделей при удалении провайдера.
 */
export interface ProviderRoutesProbeOptions {
  /** Контур LLM Gateway для пробного чата (`{chat: true}` по умолчанию). */
  probeGateway?: ProviderProbeGatewayOptions;
  /** Каскад моделей при `DELETE /providers/:name`. */
  modelsCascade?: ProviderModelsCascadeOptions;
}

/**
 * Backend-обёртка над core-фабрикой провайдеров: добавляет только RBAC
 * (мутации — ADMIN), rate limit на тест подключения и на `fetch-icon`.
 *
 * Сами роуты (в т.ч. `POST /fetch-icon`) — в core-фабрике; обёртка лишь
 * передаёт guard'ы, rate limit, egress-политику/журнал и тексты (i18n).
 *
 * URL провайдера проверяется общей egress-политикой (`egress.tools`, live),
 * без собственной копии списка приватных диапазонов.
 *
 * `onModelsChanged` (необязательный) — хук «каталог провайдеров/моделей
 * изменился»: точка сборки передаёт `modelsChangedPublisher(eventBus)`
 * (`models.updated` в инстансный канал шины), чтобы селект модели в чате и
 * админ-панели обновлялись без перезагрузки страницы.
 *
 * `apiKeyVault` (PROP-145 шаг 3b) — контур хранения API-ключа провайдера:
 * значение живёт в vault (порт секретов), в `providers/<name>.json` остаётся
 * только ссылка `apiKeyRef`. Значение не возвращается ни одним ответом
 * (наружу — маска и `apiKeySource`); `POST /migrate-keys` переносит legacy
 * plaintext-ключи в vault.
 */
export function createProviderRoutes(
  kit: AuthKit,
  store: JsonStoreLike<ProviderConfig>,
  providerCache: Map<string, ProviderConfig>,
  egress: ProviderRoutesEgressOptions = {},
  getDefaultModel?: () => DefaultModelPair | null | Promise<DefaultModelPair | null>,
  onModelsChanged?: ModelsChangedHook,
  apiKeyVault?: ProviderApiKeyVaultOptions,
  probe?: ProviderRoutesProbeOptions,
): Hono {
  const app = new Hono();

  // Общая логика (GET /, POST /, GET/DELETE /:name, POST /:name/test,
  // POST /fetch-icon) — в core.
  app.route('/', createCoreProviderRoutes(
    { requireAuth: kit.requireAuth },
    store,
    providerCache,
    {
      writeGuard: kit.requireAdmin,
      detailGuard: kit.requireAdmin,
      // Security-аудит ADR-151 (F-2): список каталога — та же граница чтения,
      // что у деталей. Раньше `GET /providers` читал любой аутентифицированный
      // пользователь, тогда как `GET /providers/:name` был закрыт `ADMIN`.
      // Сквозное чтение каталога: `ADMIN`/`LEAD`/`AUDITOR` (как у секретов и
      // журналов — роли обзора инстанса).
      readGuard: kit.requirePermission('ADMIN', 'LEAD', 'AUDITOR'),
      testEnabled: true,
      testGuard: kit.requireAdmin,
      testMiddleware: [createRateLimiter(5, 60_000)],
      // POST /api/v2/providers/fetch-icon — favicon домена (admin).
      // Статический сегмент `/fetch-icon` core-фабрика регистрирует ДО
      // параметрических (`/:name`).
      fetchIcon: {
        enabled: true,
        guard: kit.requireAdmin,
        middleware: [createRateLimiter(10, 60_000)],
        resolvePolicy: egress.resolvePolicy,
        log: egress.log,
      },
      getDefaultModel,
      ...(onModelsChanged ? { onModelsChanged } : {}),
      // PROP-145 (шаг 3b): ключ провайдера — ссылка на vault, а не plaintext
      // в `providers/<name>.json` (значения наружу не отдаются).
      ...(apiKeyVault ? { apiKeyVault } : {}),
      // Пробный чат проверки — через LLM Gateway; удаление провайдера —
      // каскадное (tombstone моделей + чистка дефолтов).
      ...(probe?.probeGateway ? { probeGateway: probe.probeGateway } : {}),
      ...(probe?.modelsCascade ? { modelsCascade: probe.modelsCascade } : {}),
      messages: {
        nameRequired: (c) => t('errors.validation.nameRequired', undefined, c),
        providerNotFound: (c) => t('errors.notFound.provider', undefined, c),
        providerDisabled: (c) => t('errors.providerDisabled', undefined, c),
        urlRequired: (c) => t('errors.validation.urlRequired', undefined, c),
        urlInvalid: (c) => t('errors.validation.invalidUrl', undefined, c),
        timeoutInvalid: (c) => t('errors.validation.timeoutInvalid', undefined, c),
        numCtxInvalid: (c) => t('errors.validation.numCtxInvalid', undefined, c),
        retryInvalid: (c) => t('errors.validation.retryInvalid', undefined, c),
        connectionError: (c) => t('errors.connectionError', undefined, c),
        faviconNotFound: (c) => t('errors.notFound.favicon', undefined, c),
        faviconFetchError: (c) => t('errors.faviconFetchError', undefined, c),
      },
    },
  ));

  return app;
}
