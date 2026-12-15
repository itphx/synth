/**
 * MCP-контур — доменный сборщик второго шага декомпозиции `app/deps.ts`
 * (ADR-095, шаг B2).
 *
 * ## Зачем вынесено
 *
 * После шага B1 (`app/runtime-policies.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 3 428 строк. Шаг B2 собирает в
 * отдельный модуль **один контур — MCP**: менеджер соединений, его наполнение из
 * единого реестра (сид из конфига + карты), живой резолвер сетевой политики и
 * авторизацию коннекторов (OAuth-доступы ADR-105, секреты vault PROP-145).
 * Правило у этих сущностей общее: они обслуживают **один** менеджер соединений,
 * поэтому собираются в одном порядке — сид реестра **до** первого потребителя,
 * иначе первая же мутация реестра стёрла бы серверы из конфига (регресс, который
 * ловит `mcp-registry.test.ts`).
 *
 * ## Что здесь
 *
 * - `McpManager`: порт словарей (advisory-детекция prompt injection в
 *   описаниях/`instructions`) и реестр метрик;
 * - сид единого реестра `McpRegistryStore` из `mcp.servers` (ADR-071 §2.5) и
 *   заполнение менеджера картами реестра: конфиг, origins, trusts, authors,
 *   дефолты (§2.4) и системный мастер-флаг `enabled`;
 * - доступ коннекторов: живой резолвер сетевой политики MCP (§2.3.1, читается
 *   при каждом подключении/probe), реестр OAuth-провайдеров с регистрацией из
 *   конфига инстанса, сервис доступов с журналом операций (ADR-105 Ф3/Ф4),
 *   источник токена для транспорта (`createRepositoryCredentialSource`) и
 *   источник секрета vault (`createVaultMcpSecretSource`, PROP-145 шаг 2a).
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей менеджера: оркестратора, движка пайплайнов, роутов
 * реестра/сессий и планировщика подключений — они остаются в `deps.ts` и
 * получают `mcpManager`/`oauthProviders`/`oauthCredentialService` отсюда. Нет
 * обращений к `$SYNTH_DATA_DIR` в обход портов (ADR-096): `dataDir` приходит
 * снаружи только для раскладки OAuth-клиентов (`secrets/oauth/<p>.client_secret`),
 * всё остальное — портами слоя хранения. Нет сети и LLM-вызовов. Скрытые серверы
 * исполнителя (`setHiddenServers`, PROP-135 D1/D2) ставятся в `deps.ts` на
 * прежнем месте — они зависят от эффективной секции `execution`, которая
 * разрешается ниже.
 *
 * Порядок инициализации, все проверки/дефолты (`...(metrics ? { metrics } : {})`),
 * обработка ошибок и комментарии — прежние: поведение не меняется (ADR-095).
 */
import type { SynthConfig } from '@itphx/synth-shared';
import type { EgressPolicyResolver, MetricsRegistry, StorageContext } from '@itphx/synth-core';
import {
  McpManager,
  OAuthCredentialService,
  OAuthProviderRegistry,
  createRepositoryCredentialSource,
  createVaultMcpSecretSource,
  registerOAuthProvidersFromConfig,
} from '@itphx/synth-core';

/** Порты хранения, нужные MCP-контуру (остальные не трогаем). */
type McpPorts = Pick<StorageContext, 'mcpRegistry' | 'dictionaries'>;

/** Порты хранения, нужные доступу коннекторов (остальные не трогаем). */
type McpAccessPorts = Pick<
  StorageContext,
  'externalCredentials' | 'credentialAudit' | 'secrets' | 'securityAudit'
>;

/** Зависимости сборки MCP-контура (`deps.ts` — композиционный корень). */
export interface CreateMcpServicesInput {
  /** Разрешённый конфиг инстанса (серверы реестра: `mcp.servers`). */
  config: SynthConfig;
  /** Порты слоя хранения (ADR-096): реестр серверов и словари (IPI-детекция). */
  storage: McpPorts;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
}

/**
 * Собрать MCP-контур: менеджер соединений, сид реестра и его карты.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * менеджер → `seedFromConfig` → карты реестра → `setConfig`…
 * `setServerSystemEnabled`.
 */
export async function createMcpServices(input: CreateMcpServicesInput) {
  const { config, metrics } = input;
  const { mcpRegistry: mcpRegistryStore, dictionaries: dictionaryStore } = input.storage;

  // MCP: единый источник истины — реестр `McpRegistryStore` (ADR-071 §2.5).
  // Legacy `YamlMcpConfigStore` удалён: instance-серверы из config.mcp.servers
  // сидируются в реестр при старте (seed без дублирования по имени).
  const mcpManager = new McpManager({
    // Advisory-детекция prompt injection в описаниях/`instructions` MCP
    // (ru+en словарь `injection`) — только пометка в промпте, без блокировки.
    dictionaryStore,
    ...(metrics ? { metrics } : {}),
  });
  await mcpRegistryStore.seedFromConfig(config.mcp.servers);
  // Одно чтение реестра на все карты менеджера (вместо пяти).
  const mcpMaps = await mcpRegistryStore.toManagerMaps();
  mcpManager.setConfig(mcpMaps.servers);
  mcpManager.setServerOrigins(mcpMaps.origins);
  mcpManager.setServerTrusts(mcpMaps.trusts);
  mcpManager.setServerAuthors(mcpMaps.authors);
  mcpManager.setServerCreatedAts(mcpMaps.createdAt ?? {});
  mcpManager.setDefaultServers(mcpMaps.defaults);
  // ADR-071 §2.4: системный мастер-флаг серверов (реестр `enabled`).
  mcpManager.setServerSystemEnabled(mcpMaps.systemEnabled);

  return { mcpManager };
}

/** Зависимости второго этапа: доступ коннекторов (`deps.ts` — корень). */
export interface CreateMcpAccessServicesInput {
  /** Разрешённый конфиг инстанса (OAuth-провайдеры: `oauth.providers`). */
  config: SynthConfig;
  /** Каталог данных инстанса: раскладка OAuth-клиентов (`secrets/oauth/…`). */
  dataDir: string;
  /** Порты слоя хранения (ADR-096): доступы и их журнал, vault-секреты, аудит. */
  storage: McpAccessPorts;
  /** Менеджер MCP из `createMcpServices` (источники пишутся в него). */
  mcpManager: McpManager;
  /**
   * Живой резолвер egress-политики (ADR-071 §2.3.1): берётся только ветка MCP —
   * другие ветки резолвера MCP-контуру не нужны.
   */
  egressResolver: Pick<EgressPolicyResolver, 'resolveMcp'>;
}

/**
 * Подключить доступ коннекторов — **второй этап**, после сборки egress-политик
 * (резолвер сетевой политики приходит оттуда), на прежнем месте `deps.ts`.
 *
 * Возвращает реестр OAuth-провайдеров и сервис доступов (HTTP-контур
 * `/api/v2/oauth/credentials`); источники токена/секрета ставятся в менеджер.
 */
export async function createMcpAccessServices(input: CreateMcpAccessServicesInput) {
  const { config, dataDir, mcpManager, egressResolver } = input;
  const {
    externalCredentials,
    credentialAudit,
    secrets,
    securityAudit,
  } = input.storage;

  // ADR-071 §2.3.1: политика сетевого доступа HTTP-серверов (SSRF/egress)
  // резолвится при каждом connect/probe (live; без стартового снимка).
  mcpManager.setNetworkPolicyResolver(() => egressResolver.resolveMcp());

  // ADR-105 (Ф3): коннекторы с `auth.kind='credential'` авторизуются токеном
  // из слоя доступов (подстановка в транспорт, refresh при 401).
  const oauthProviders = new OAuthProviderRegistry();
  // Каталог OAuth-провайдеров из конфига инстанса (`oauth.providers`): без него
  // refresh живого доступа не работает — провайдера не найти.
  await registerOAuthProvidersFromConfig(oauthProviders, config.oauth.providers, {
    dataDir,
  });
  const oauthCredentialService = new OAuthCredentialService({
    repo: externalCredentials,
    clientFor: (provider: string) => oauthProviders.clientFor(provider),
    // ADR-105 (Ф4): журнал операций со слоем доступов (append-only).
    audit: credentialAudit,
  });
  mcpManager.setCredentialSource(
    createRepositoryCredentialSource({
      repo: externalCredentials,
      refresh: async (credentialId: string) => {
        await oauthCredentialService.refresh(credentialId);
      },
      // ADR-105 (Ф4): подстановка токена в транспорт журналируется (`use`).
      audit: credentialAudit,
    }),
  );

  // PROP-145 (шаг 2a): коннекторы с `auth.kind='secret'` авторизуются секретом
  // vault — значение подставляется в рантайм-транспорт (в реестре — ссылка),
  // подстановка журналируется в security-аудит (`scope:'mcp'`, `action:'use'`).
  mcpManager.setSecretSource(
    createVaultMcpSecretSource({
      secrets,
      audit: securityAudit,
    }),
  );

  return { oauthProviders, oauthCredentialService };
}
