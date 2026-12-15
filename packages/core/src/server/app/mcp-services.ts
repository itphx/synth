/**
 * MCP-контур — доменный сборщик пятого шага декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После четвёртого шага (`app/provider-catalog.ts`) контейнер зависимостей
 * остался god-объектом: `createStandaloneDeps` — 3 125 строк. Пятый шаг собирает
 * в отдельный модуль **один контур — MCP**: менеджер соединений, его наполнение
 * из единого реестра (сид из конфига + карты), живой резолвер сетевой политики и
 * авторизацию коннекторов (OAuth-доступы ADR-105, секреты vault PROP-145).
 * Правило у этих сущностей общее: они обслуживают **один** менеджер соединений,
 * поэтому собираются вместе и в одном порядке — сид реестра **до** `setConfig`,
 * иначе первая же мутация реестра стёрла бы серверы из конфига (регресс, который
 * ловит `mcp-registry.test.ts`).
 *
 * ## Что здесь
 *
 * - `McpManager`: скрытые серверы исполнителя (PROP-135 D1/D2), порт словарей
 *   (advisory-детекция prompt injection в описаниях/`instructions`) и реестр
 *   метрик; `effectiveExecutionConfig` читается здесь же, потому что состав
 *   скрытых серверов зависит от режима исполнения;
 * - сид единого реестра `McpRegistryStore` из `config.mcpServers` (ADR-071 §2.5)
 *   и заполнение менеджера картами реестра: конфиг, origins, trusts, authors,
 *   дефолты (`§2.4`) и системный мастер-флаг `enabled`;
 * - живой резолвер сетевой политики MCP (`§2.3.1`): читается при каждом
 *   подключении/probe, живые соединения остаются на политике коннекта;
 * - OAuth/credential-контур (ADR-105 Ф3/Ф4): реестр OAuth-провайдеров с
 *   регистрацией из конфига инстанса, сервис доступов с журналом операций,
 *   источник токена для транспорта (`createRepositoryCredentialSource`) и
 *   источник секрета vault (`createVaultMcpSecretSource`, PROP-145 шаг 2a);
 * - второй этап — источник состава MCP-серверов исполнителя (ADR-077 шаг B2,
 *   PROP-135 слайс 5b-2): он собирается **позже** (нужен резолвер проектного
 *   пула из контура исполнения), поэтому вынесен в отдельную функцию
 *   `attachExecutorMcpServices`, а не в общий сборщик.
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей менеджера: оркестратора, роутов реестра/сессий, гибридных
 * зеркал MCP (`app/hybrid-remote.ts`) и планировщика подключений — они остаются
 * в `deps.ts` и получают `mcpManager` отсюда. Нет обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): `dataDir` приходит снаружи только
 * для раскладки OAuth-клиентов (`secrets/oauth/<p>.client_secret`), всё
 * остальное — портами слоя хранения. Нет сети и LLM-вызовов.
 *
 * Порядок инициализации, все проверки/дефолты (`...(metrics ? … : {})`,
 * `?? {}`, `...(executorMcpResolvePool ? … : {})`), обработка ошибок и
 * комментарии — прежние: поведение не меняется (ADR-095).
 */
import type { ResolvedExecutionConfig } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { EgressPolicyResolver } from '../../engine/net/egress-policy.js';
import type { ExecutorMcpPoolResolver } from '../../engine/mcp/executor-mcp-client.js';
import type { StandaloneConfig } from '../app.js';
import { hiddenMcpServersForExecution, McpManager } from '../../engine/mcp/manager.js';
import { createRepositoryCredentialSource } from '../../engine/mcp/credential-auth.js';
import { createVaultMcpSecretSource } from '../../engine/mcp/secret-auth.js';
import { attachExecutorMcpSource } from '../../engine/mcp/executor-mcp-source.js';
import { OAuthCredentialService } from '../../engine/oauth/service.js';
import {
  OAuthProviderRegistry,
  registerOAuthProvidersFromConfig,
} from '../../engine/oauth/registry.js';

/** Порты хранения, нужные MCP-контуру (остальные не трогаем). */
type McpPorts = Pick<
  StorageContext,
  'mcpRegistry' | 'externalCredentials' | 'credentialAudit' | 'secrets' | 'securityAudit' | 'dictionaries'
>;

/** Зависимости сборки MCP-контура (`deps.ts` — композиционный корень). */
export interface CreateMcpServicesInput {
  /** Разрешённый конфиг standalone-инстанса (серверы реестра, OAuth-провайдеры). */
  config: StandaloneConfig;
  /** Каталог данных инстанса: раскладка OAuth-клиентов (`secrets/oauth/…`). */
  dataDir: string;
  /**
   * Порты слоя хранения (ADR-096): реестр серверов, внешние доступы и их журнал,
   * vault-секреты (подстановка в транспорт), security-аудит и словари.
   */
  storage: McpPorts;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /**
   * Живой резолвер egress-политики (ADR-071 §2.3.1): берётся только ветка MCP —
   * другие ветки резолвера MCP-контуру не нужны.
   */
  egressResolver: Pick<EgressPolicyResolver, 'resolveMcp'>;
  /**
   * Эффективная секция `execution` (env/CLI > runtime > config.yaml, ADR-135):
   * от режима зависит состав скрытых серверов (PROP-135 D1/D2).
   */
  effectiveExecutionConfig: ResolvedExecutionConfig | undefined;
}

/**
 * Собрать MCP-контур: менеджер соединений, сид реестра и его карты, авторизацию
 * коннекторов.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * менеджер → `seedFromConfig` → карты реестра → `setConfig`…`setServerSystemEnabled`
 * → резолвер сетевой политики → OAuth-контур → источники токена/секрета.
 */
export async function createMcpServices(input: CreateMcpServicesInput) {
  const { config, dataDir, metrics, egressResolver, effectiveExecutionConfig } = input;
  const {
    mcpRegistry: mcpRegistryStore,
    externalCredentials,
    credentialAudit,
    secrets,
    securityAudit,
    dictionaries: dictionaryStore,
  } = input.storage;

  const mcpManager = new McpManager({
    // PROP-135 D1/D2: браузерный MCP-сервер исполнителя остаётся подключённым
    // (его вызывает `ExecutionPort.browserCall` → `POST /mcp/call`), но его
    // инструменты не регистрируются — у модели есть встроенные `browser_*`.
    // `inline` → пусто (`browserMcpServer` там ни при чём).
    hiddenServers: hiddenMcpServersForExecution(effectiveExecutionConfig),
    // Advisory-детекция prompt injection в описаниях/`instructions` MCP
    // (ru+en словарь `injection`) — только пометка в промпте, без блокировки.
    dictionaryStore,
    ...(metrics ? { metrics } : {}),
  });
  // ADR-071 §2.5: единый источник истины для конфигурации MCP-серверов —
  // реестр `McpRegistryStore` (в standalone так же, как в managed). Instance-
  // серверы из `config.mcpServers` сидируются в реестр при старте (идемпотентно
  // по имени), менеджер заполняется картами реестра. Правка записи реестра
  // перечитывает карты (`syncMcpManagerFromRegistry`) — серверы из конфига при
  // этом не исчезают: они уже в реестре.
  await mcpRegistryStore.seedFromConfig(config.mcpServers ?? {});
  const mcpMaps = await mcpRegistryStore.toManagerMaps();
  mcpManager.setConfig(mcpMaps.servers);
  mcpManager.setServerOrigins(mcpMaps.origins);
  mcpManager.setServerTrusts(mcpMaps.trusts);
  mcpManager.setServerAuthors(mcpMaps.authors);
  mcpManager.setServerCreatedAts(mcpMaps.createdAt ?? {});
  mcpManager.setDefaultServers(mcpMaps.defaults);
  // ADR-071 §2.4: системный мастер-флаг серверов (реестр `enabled`).
  mcpManager.setServerSystemEnabled(mcpMaps.systemEnabled);

  // ADR-071 §2.3.1: политика сетевого доступа MCP резолвится при каждом
  // подключении/probe (live; живые соединения остаются на политике коннекта).
  mcpManager.setNetworkPolicyResolver(() => egressResolver.resolveMcp());

  // ADR-105 (Ф3): коннекторы с `auth.kind='credential'` авторизуются токеном
  // из слоя доступов (подстановка в транспорт, refresh при 401).
  const oauthProviders = new OAuthProviderRegistry();
  // Каталог OAuth-провайдеров из конфига инстанса (`oauth.providers`): без него
  // refresh живого доступа не работает — провайдера не найти.
  await registerOAuthProvidersFromConfig(oauthProviders, config.oauthProviders, { dataDir });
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
  // vault — значение подставляется в рантайм-транспорт (в реестре остаётся
  // ссылка), подстановка журналируется в security-аудит (`scope:'mcp'`,
  // `action:'use'`) без значения.
  mcpManager.setSecretSource(
    createVaultMcpSecretSource({
      secrets,
      audit: securityAudit,
    }),
  );

  return { mcpManager, oauthProviders, oauthCredentialService };
}

/** Зависимости второго этапа: источник состава серверов исполнителя (ADR-077). */
export interface AttachExecutorMcpServicesInput {
  /** Менеджер MCP из `createMcpServices` (источник пишет в него состав). */
  mcpManager: McpManager;
  /** Эффективная секция `execution`: источник создаётся только в `mode=remote`. */
  effectiveExecutionConfig: ResolvedExecutionConfig | undefined;
  /**
   * Резолвер пула для вызовов MCP-инструментов исполнителя (PROP-135 слайс
   * 5b-2); `undefined` — роутер не умеет `poolRefFor`, вызовы идут с
   * инстанс-пула.
   */
  executorMcpResolvePool: ExecutorMcpPoolResolver | undefined;
}

/**
 * Подключить источник MCP-серверов исполнителя — **после** контура исполнения
 * (резолвер проектного пула приходит из `createExecutionServices`).
 *
 * Возвращает источник (для остановки на shutdown) либо `null`; ошибки discovery
 * не валят старт — это поведение `attachExecutorMcpSource`.
 */
export async function attachExecutorMcpServices(input: AttachExecutorMcpServicesInput) {
  const { mcpManager, effectiveExecutionConfig, executorMcpResolvePool } = input;
  // ADR-077 (шаг B2): в split-режиме MCP-серверы поднимаются **в исполнителе**
  // (браузерные/tier-4 тулы) — control plane забирает их состав и инструменты
  // по HTTP API исполнителя. Только `mode=remote`: в `inline` источник не
  // создаётся, поведение прежнее. Ошибки discovery не валят старт (fail-closed
  // режима уже проверен сборкой порта исполнения выше).
  //
  // PROP-135 слайс 5b-2: состав читается с **инстанс-пула**, а вызовы
  // инструментов уходят в **проектный** (браузерный) пул — резолвер
  // `executorMcpResolvePool` (см. выше).
  return attachExecutorMcpSource(mcpManager, effectiveExecutionConfig, {
    ...(executorMcpResolvePool ? { resolvePool: executorMcpResolvePool } : {}),
  });
}
