import { z } from 'zod';
import type { McpServerConfig, McpNetworkPolicy, McpRegistryAuthor, McpRegistryOrigin, McpRegistryTrust, ResolvedExecutionConfig, ToolDefinition } from '@itphx/synth-shared';
import { ToolCapability } from '@itphx/synth-shared';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolContext, ToolResult, ToolAttachmentRef } from '@itphx/synth-shared';
import { McpClient, type McpClientLike, type McpToolResult } from './client.js';
import type { AttachmentService } from '../attachments/service.js';
import type { McpCredentialSource } from './credential-auth.js';
import type { McpSecretSource } from './secret-auth.js';
import type { SecretConsumer } from '../../security/can-use-secret.js';
import type { ExecutorMcpSource } from './executor-mcp-source.js';
import type { RemoteMcpSource } from './remote-mcp-source.js';
import { evaluateMcpNetworkAccess, hostFromUrl, isHttpMcpConfig } from './network-policy.js';
import { currentEgressLog } from '../net/egress-runtime.js';
import { sanitizeEgressTarget } from '../net/egress-guard.js';
import { debug, info, warning } from '../../logger.js';
import { obfuscationStoreFor } from '../tools/obfuscation.js';
import { obfuscationSessionId, parentSessionIdOf } from '../tools/session-scope.js';
import type { DictionaryRepository } from '../../storage/ports/dictionary-repository.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import { detectPromptInjection } from '../security/prompt-injection.js';

const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 60_000;
/** Кап совпадений на запись флагов (как в IPI-слое). */
const MAX_CONTENT_FLAG_MATCHES = 5;

/** Транспортный статус MCP-сервера (см. `McpManager.getServerStatus`). */
export type McpServerStatus = 'connected' | 'error' | 'circuit-open' | 'disconnected';

/**
 * Слушатель смены транспортного статуса сервера. Вызывается при фактической
 * смене статуса (одно и то же значение дважды не приходит). Payload события
 * несёт только имя и статус — ни конфига, ни секретов.
 */
export type McpStatusListener = (name: string, status: McpServerStatus) => void;

/**
 * Поле MCP-контента, в котором найдены признаки prompt injection.
 * `name` — только имена инструментов (имена серверов в промпт как данные не идут).
 */
export type McpContentFlagField = 'description' | 'instructions' | 'name';

/** Источник совпадения для метрики: описание сервера или его инструмент. */
export type McpContentFlagSource = 'mcp_server' | 'mcp_tool';

/**
 * Advisory-флаги сервера: `matches` — только ключевые слова детектора (без текста
 * описаний), `fields` — где они найдены.
 */
export interface McpServerContentFlags {
  matches: string[];
  fields: McpContentFlagField[];
}

/** Advisory-флаги инструмента (полное имя — `server_tool`). */
export interface McpToolContentFlags {
  server: string;
  tool: string;
  matches: string[];
}

/** Дедуп совпадений с капом на запись (порядок первого вхождения сохраняется). */
function dedupeMatches(matches: readonly string[]): string[] {
  return [...new Set(matches)].slice(0, MAX_CONTENT_FLAG_MATCHES);
}

/** Параметры менеджера (инъекция для тестов/расширений). */
export interface McpManagerOptions {
  /**
   * Фабрика клиента. Нужна, чтобы транспорт был заменяемым (локальный MCP vs
   * HTTP API исполнителя, ADR-077 шаг B2) без дублирования регистрации тулов,
   * вызова и circuit breaker'а.
   */
  createClient?: (name: string, config: McpServerConfig) => McpClientLike;
  /**
   * Серверы, инструменты которых **не** регистрируются в реестре, хотя сам
   * сервер остаётся подключённым (статус/`callServerTool`). Так браузерный
   * MCP-сервер исполнителя (`execution.remote.browserMcpServer`, дефолт
   * `playwright`) не дублирует встроенные `browser_*`-тулы: исполнитель
   * вызывает его прямым HTTP (`POST /mcp/call`), а модели нужны только
   * встроенные тулы.
   */
  hiddenServers?: readonly string[];
  /**
   * Порт словарей: источник ключевых слов категории `injection` (ru+en) для
   * advisory-детекции в описаниях/`instructions` MCP-серверов и инструментов.
   * Не задан — детекция не выполняется (флаги пусты), поведение прежнее.
   */
  dictionaryStore?: DictionaryRepository;
  /**
   * Реестр метрик (`synth_content_filter_hits_total{source,kind}`). Передаётся
   * из сборки зависимостей при `metrics.enabled`; не задан — счётчик не создаётся.
   */
  metrics?: MetricsRegistry;
}

/**
 * Скрытые MCP-серверы по конфигу исполнения: в `remote` — браузерный сервер
 * (его инструменты дублировали бы встроенные `browser_*`), иначе — пусто.
 */
export function hiddenMcpServersForExecution(
  config?: ResolvedExecutionConfig | null,
): string[] {
  if (!config || config.mode !== 'remote') return [];
  const name = config.remote?.browserMcpServer?.trim();
  return name ? [name] : [];
}

interface ServerEntry {
  client: McpClientLike;
  registeredToolNames: string[];
  /** Время установления текущего соединения (ISO) — для «Подробнее» в UI. */
  connectedAt?: string;
}

/** Нормализация списка скрытых серверов: trim, без пустых имён, без дублей. */
function normalizeHiddenServers(names: readonly string[] | undefined): Set<string> {
  const set = new Set<string>();
  for (const name of names ?? []) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (trimmed) set.add(trimmed);
  }
  return set;
}

export class McpManager {
  private _servers = new Map<string, ServerEntry>();
  private _config: Record<string, McpServerConfig> = {};
  /** ADR-071 §2.3.1: политика сетевого доступа HTTP-серверов (статический fallback). */
  private _networkPolicy: McpNetworkPolicy | undefined;
  /** Живой резолвер политики (читается при подключении/probe; live без рестарта). */
  private _networkPolicyResolver: (() => Promise<McpNetworkPolicy>) | undefined;
  /** ADR-071 §2.5: origin серверов (сетевая политика применяется не к `instance`). */
  private _serverOrigins = new Map<string, McpRegistryOrigin>();
  /**
   * PROP-146: скоуп записей реестра (`null` — instance-запись, `projectId` —
   * проектная). Управляет **видимостью** записи в резолве скоупа
   * (`engine/mcp/scope.ts`): проектный сервер попадает только в сессии своего
   * проекта. Ключом соединений остаётся имя (оно глобально уникально).
   */
  private _serverScopeIds = new Map<string, string | null>();
  /** ADR-071 §2.5: trust записей реестра (builtin|community) для отображения. */
  private _serverTrusts = new Map<string, McpRegistryTrust>();
  /** ADR-071 §2.5: авторы записей реестра (имя → автор) для отображения. */
  private _serverAuthors = new Map<string, McpRegistryAuthor>();
  /** Имя → ISO-время добавления записи в реестр MCP (для «Подробнее»). */
  private _serverCreatedAts = new Map<string, string>();
  /**
   * ADR-071 §2.4: instance-серверы, включённые по умолчанию (`enabledByDefault`).
   * Переосмыслено: сид для НОВЫХ ПРОЕКТОВ. `null` — явный набор не задан, берётся
   * из `config.enabledByDefault`.
   */
  private _defaultServers: Set<string> | null = null;
  /**
   * ADR-071 §2.4: системный мастер-флаг серверов (реестр `enabled`). `null` — не
   * задан (реестр не подключён); `config.enabled` — лишь сид записи реестра, не гейт.
   */
  private _serverSystemEnabled: Map<string, boolean> | null = null;
  /** Фабрика клиента (тесты/расширения; по умолчанию — `McpClient`). */
  private readonly _createClientFactory: McpManagerOptions['createClient'];
  /**
   * Серверы, чьи инструменты не регистрируются (например, браузерный сервер
   * исполнителя — его роль играют встроенные `browser_*`-тулы). Сам сервер
   * остаётся подключённым и вызываемым.
   */
  private _hiddenServers: Set<string>;
  /**
   * Серверы пула исполнителей (ADR-077 шаг B2): **runtime-записи**, не
   * персистятся в реестр и не редактируются пользователем. Живут только в
   * памяти процесса; после рестарта состав перечитывается источником.
   */
  private _executorServers = new Set<string>();
  /** Источник состава серверов исполнителя (только `execution.mode=remote`). */
  private _executorSource: ExecutorMcpSource | null = null;
  /**
   * PROP-125: серверные MCP-серверы гибрида (режим `tools`) — **runtime-записи**,
   * как и серверы исполнителя: не персистятся в реестр `McpRegistryStore`, не
   * редактируются пользователем, живут только в памяти процесса.
   */
  private _remoteSource: RemoteMcpSource | null = null;
  /** Имена серверных MCP-серверов в текущем снимке. */
  private readonly _remoteServers = new Set<string>();
  /**
   * Системный мастер-флаг серверных MCP-серверов (`enabled` из ответа сервера).
   * Отдельная карта: `_serverSystemEnabled` — про реестр локального инстанса.
   */
  private readonly _remoteSystemEnabled = new Map<string, boolean>();
  /**
   * ADR-105 (Ф3): источник access-токена внешнего доступа — для коннекторов
   * с `auth: { kind: 'credential' }` (подстановка в транспорт).
   */
  private _credentialSource: McpCredentialSource | undefined;
  /**
   * PROP-145 (шаг 2a): источник секрета vault — для коннекторов с
   * `auth: { kind: 'secret' }` (значение подставляется в транспорт, в реестре
   * остаётся ссылка).
   */
  private _secretSource: McpSecretSource | undefined;
  /** Порт словарей для advisory-детекции MCP-контента (инъекция из сборки). */
  private readonly _dictionaryStore: DictionaryRepository | undefined;
  /** Счётчик `synth_content_filter_hits_total` (создаётся только при включённых метриках). */
  private readonly _contentHits: { inc(labels: Record<string, string>): void } | null;
  /** Advisory-флаги серверов: имя → совпадения + поля (текст описаний не хранится). */
  private readonly _suspiciousServers = new Map<string, McpServerContentFlags>();
  /** Advisory-флаги инструментов: полное имя `server_tool` → совпадения. */
  private readonly _suspiciousTools = new Map<string, McpToolContentFlags>();
  /**
   * Ошибки подключения по имени сервера (счётчик + время последней).
   *
   * Отдельная карта, а не поле `ServerEntry`: при неудачном `connectServer`
   * запись в `_servers` не создаётся (и при подключённом сервере ошибки тоже
   * должны считаться), поэтому иначе circuit breaker никогда не открывался
   * бы, а статус упавшего сервера был бы `disconnected` вместо `error`.
   */
  private readonly _failures = new Map<string, { count: number; lastAt: number }>();
  /** Слушатель смены транспортного статуса (событие `mcp.updated` `action: 'status'`). */
  private _statusListener: McpStatusListener | undefined;
  /** Последний известный статус по имени — дедуп уведомлений слушателя. */
  private readonly _lastStatus = new Map<string, McpServerStatus>();

  constructor(opts: McpManagerOptions = {}) {
    this._createClientFactory = opts.createClient;
    this._hiddenServers = normalizeHiddenServers(opts.hiddenServers);
    this._dictionaryStore = opts.dictionaryStore;
    this._contentHits = opts.metrics
      ? opts.metrics.counter(
          'synth_content_filter_hits_total',
          'MCP content fields with prompt-injection signs (advisory).',
          ['source', 'kind'],
        )
      : null;
  }

  /**
   * Слушатель смены транспортного статуса сервера (подключён / ошибка /
   * circuit-open / не подключался) — провод события `mcp.updated` со
   * `action: 'status'` в шину (`server/app/deps.ts`). `null` — снять.
   */
  setStatusListener(listener: McpStatusListener | null): void {
    this._statusListener = listener ?? undefined;
  }

  /**
   * Уведомить слушателя, если статус сервера фактически изменился.
   * Ошибки слушателя не должны ронять подключение/отключение — best-effort.
   */
  private _notifyStatus(name: string): void {
    const status = this.getServerStatus(name);
    if (this._lastStatus.get(name) === status) return;
    this._lastStatus.set(name, status);
    try {
      this._statusListener?.(name, status);
    } catch (err) {
      warning('MCP', `Слушатель статуса "${name}" бросил исключение: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Транспорт клиента закрылся сам (stdio-процесс умер, HTTP-сессия закрыта):
   * запись в `_servers` больше не жива — уведомляем о смене статуса (`error`).
   * Счётчик ошибок не трогаем: это не отказ подключения (circuit breaker — про
   * повторные неудачные `connectServer`).
   */
  private _onClientTransportClose(name: string): void {
    const entry = this._servers.get(name);
    if (!entry) return;
    // Клиент ещё считает себя подключённым — закрытие было нашим (disconnect).
    if (entry.client.isConnected) return;
    this._notifyStatus(name);
  }

  /**
   * Advisory-флаги MCP-контента (копии карт): описания/`instructions` серверов и
   * описания/имена инструментов приходят от третьей стороны и попадают в
   * системный промпт. Ничего не блокируется — только пометка (`mcp.servers`).
   */
  getContentFlags(): {
    servers: Map<string, McpServerContentFlags>;
    tools: Map<string, McpToolContentFlags>;
  } {
    return {
      servers: new Map(this._suspiciousServers),
      tools: new Map(this._suspiciousTools),
    };
  }

  /** Флаги одного сервера (нет — `undefined`). */
  getServerContentFlags(name: string): McpServerContentFlags | undefined {
    return this._suspiciousServers.get(name);
  }

  /** Флаги инструмента по полному имени (`server_tool`). */
  getToolContentFlags(fullName: string): McpToolContentFlags | undefined {
    return this._suspiciousTools.get(fullName);
  }

  /**
   * Прогоняет словарный детектор (ru+en, как в IPI-слое) по описанию и
   * `instructions` сервера и по описаниям/именам его инструментов.
   *
   * Единственная точка: вызывается из `registerTools` — там, где состав тулов
   * клиента становится известен (connect/probe не регистрируют). Повторный
   * вызов перезаписывает флаги сервера целиком — старые не залипают.
   */
  private _scanContentFlags(serverName: string, client: McpClientLike): void {
    // Перерегистрация: прежние флаги этого сервера и его инструментов снимаются.
    this._clearContentFlags(serverName);

    const dictionaryStore = this._dictionaryStore;
    if (!dictionaryStore) return;

    const serverMatches: string[] = [];
    const serverFields: McpContentFlagField[] = [];
    const scanServerField = (
      field: 'description' | 'instructions',
      text: string | undefined,
    ): void => {
      const matches = this._detectInjection(text, dictionaryStore);
      if (matches.length === 0) return;
      serverFields.push(field);
      serverMatches.push(...matches);
      this._contentHits?.inc({ source: 'mcp_server', kind: field });
    };
    scanServerField('description', this.getServerDescription(serverName));
    scanServerField('instructions', client.instructions);

    const uniqueServerMatches = dedupeMatches(serverMatches);
    if (uniqueServerMatches.length > 0) {
      this._suspiciousServers.set(serverName, { matches: uniqueServerMatches, fields: serverFields });
      this._logContentFlags({ server: serverName, matches: uniqueServerMatches });
    }

    for (const tool of client.tools) {
      const toolMatches: string[] = [];
      const descriptionMatches = this._detectInjection(tool.description, dictionaryStore);
      if (descriptionMatches.length > 0) {
        toolMatches.push(...descriptionMatches);
        this._contentHits?.inc({ source: 'mcp_tool', kind: 'description' });
      }
      const nameMatches = this._detectInjection(tool.name, dictionaryStore);
      if (nameMatches.length > 0) {
        toolMatches.push(...nameMatches);
        this._contentHits?.inc({ source: 'mcp_tool', kind: 'name' });
      }
      const uniqueMatches = dedupeMatches(toolMatches);
      if (uniqueMatches.length === 0) continue;
      this._suspiciousTools.set(`${serverName}_${tool.name}`, {
        server: serverName,
        tool: tool.name,
        matches: uniqueMatches,
      });
      this._logContentFlags({ server: serverName, tool: tool.name, matches: uniqueMatches });
    }
  }

  /** Детекция по обоим словарям (ru+en) — контент MCP бывает на любом языке. */
  private _detectInjection(text: string | undefined, dictionaryStore: DictionaryRepository): string[] {
    if (!text) return [];
    const matches: string[] = [];
    for (const lang of ['ru', 'en']) {
      const found = detectPromptInjection(text, dictionaryStore, lang);
      if (found.suspicious) matches.push(...found.matches);
    }
    return dedupeMatches(matches);
  }

  /** Журнал флагов: только ключевые слова детектора, без текста описаний. */
  private _logContentFlags(entry: { server: string; tool?: string; matches: string[] }): void {
    warning('MCP', `MCP content flags: ${JSON.stringify(entry)}`);
  }

  /** Снимает advisory-флаги сервера и его инструментов. */
  private _clearContentFlags(serverName: string): void {
    this._suspiciousServers.delete(serverName);
    for (const [fullName, flag] of [...this._suspiciousTools]) {
      if (flag.server === serverName) this._suspiciousTools.delete(fullName);
    }
  }

  /**
   * Серверы, инструменты которых не регистрируются (встроенные тулы вместо
   * MCP-дублей). Сервер от этого не отключается: статус и `callServerTool`
   * продолжают работать.
   */
  setHiddenServers(names: readonly string[] | undefined): void {
    this._hiddenServers = normalizeHiddenServers(names);
  }

  /** Скрыт ли сервер (его инструменты не попадают в реестр)? */
  isHiddenServer(name: string): boolean {
    return this._hiddenServers.has(name);
  }

  /**
   * Подключить источник серверов исполнителя (ADR-077 шаг B2).
   *
   * `null` — отключить (inline-режим и тесты): серверы исполнителя из
   * `_config` снимаются, поведение остаётся прежним.
   */
  setExecutorMcpSource(source: ExecutorMcpSource | null): void {
    this._executorSource = source;
    if (!source) {
      for (const name of this._executorServers) {
        delete this._config[name];
        this._serverOrigins.delete(name);
      }
      this._executorServers.clear();
    }
  }

  /** Сервер поднят исполнителем (а не реестром/config)? */
  isExecutorServer(name: string): boolean {
    return this._executorServers.has(name);
  }

  /** Источник серверов исполнителя уже подключён? (идемпотентность проводки) */
  hasExecutorMcpSource(): boolean {
    return this._executorSource !== null;
  }

  /** Имена серверов исполнителя в текущем снимке. */
  getExecutorServerNames(): string[] {
    return [...this._executorServers];
  }

  /**
   * Перечитать состав серверов исполнителя и внести их в `_config` как
   * runtime-записи (помечены `_executorServers`, origin `instance` →
   * system-level, ADR-071).
   *
   * Коллизия имён: сервер с тем же именем, что локальный/реестровый,
   * **не подменяет** его — локальный приоритетнее, в лог идёт warning (тулы
   * исполнителя в этом случае не теряются молча: о них сообщается).
   * Исчезнувшие серверы снимаются вместе с зарегистрированными тулами.
   */
  async refreshExecutorServers(toolRegistry?: ToolRegistry): Promise<void> {
    const source = this._executorSource;
    if (!source) return;

    const servers = await source.ensureFresh();
    const seen = new Set<string>();

    for (const server of servers) {
      const name = server.name;
      const local = this._config[name];
      if (local && !this._executorServers.has(name)) {
        warning(
          'MCP',
          `Сервер исполнителя "${name}" конфликтует с локальным/реестровым — ` +
            `оставлен локальный (тулы исполнителя не подключены)`,
        );
        continue;
      }
      seen.add(name);
      if (!this._executorServers.has(name)) {
        this._config[name] = this._executorRuntimeConfig(name);
        this._executorServers.add(name);
        // System-level (ADR-071): origin `instance`, чтобы сетевая политика
        // пользовательских серверов и уровень скоупа были как у системных.
        this._serverOrigins.set(name, 'instance');
      } else if (!this._config[name]) {
        // `setConfig` (реестр) мог заменить конфиг целиком — возвращаем
        // runtime-запись исполнителя, иначе `connectServer` скажет «не настроен».
        this._config[name] = this._executorRuntimeConfig(name);
        this._serverOrigins.set(name, 'instance');
      }
    }

    // Сервер исчез у исполнителя — снять runtime-запись (и тулы, если передали реестр).
    for (const name of [...this._executorServers]) {
      if (seen.has(name)) continue;
      if (toolRegistry) await this.deregisterTools(name, toolRegistry);
      await this.disconnectServer(name);
      delete this._config[name];
      this._serverOrigins.delete(name);
      this._executorServers.delete(name);
    }
  }

  /** Ленивое обновление состава исполнителя по TTL (перед загрузкой тулов). */
  private async _refreshExecutorIfStale(toolRegistry?: ToolRegistry): Promise<void> {
    const source = this._executorSource;
    if (!source || !source.isStale()) return;
    try {
      await this.refreshExecutorServers(toolRegistry);
    } catch (err) {
      warning(
        'MCP',
        `Не удалось обновить состав серверов исполнителя: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Runtime-конфиг сервера исполнителя (не персистится, ADR-077 шаг B2). */
  private _executorRuntimeConfig(name: string): McpServerConfig {
    return {
      type: 'http',
      description: `MCP-сервер исполнителя "${name}" (ADR-077)`,
      enabledByDefault: true,
    };
  }

  /**
   * PROP-125: подключить источник состава серверных MCP-серверов гибрида.
   *
   * `null` — отключить (standalone/тесты): серверные runtime-записи снимаются,
   * поведение остаётся прежним (как у источника исполнителя).
   */
  setRemoteMcpSource(source: RemoteMcpSource | null): void {
    this._remoteSource = source;
    if (!source) {
      for (const name of this._remoteServers) {
        delete this._config[name];
        this._serverOrigins.delete(name);
      }
      this._remoteServers.clear();
      this._remoteSystemEnabled.clear();
    }
  }

  /** Источник серверных MCP-серверов подключён? (идемпотентность проводки) */
  hasRemoteMcpSource(): boolean {
    return this._remoteSource !== null;
  }

  /** Имена серверных MCP-серверов в текущем снимке. */
  getRemoteServerNames(): string[] {
    return [...this._remoteServers];
  }

  /** Сервер пришёл из состава сервера гибрида (а не из локального реестра)? */
  isRemoteServer(name: string): boolean {
    return this._remoteServers.has(name);
  }

  /**
   * Серверные MCP-серверы, включённые по умолчанию (`enabledByDefault`) —
   * сид `project.mcp` для новых проектов (PROP-125, решение 7).
   */
  getRemoteDefaultServerNames(): string[] {
    if (!this._remoteSource) return [];
    return this._remoteSource.getDefaultServerNames();
  }

  /**
   * Причина последней ошибки серверного MCP-сервера (без секретов).
   *
   * Источник отдаёт и причину деградации `relay → tools` (PROP-125, решение 8),
   * и причину со стороны backend'а (`error` в снимке). Для локальных/реестровых
   * серверов причина не ведётся — `undefined`.
   */
  getServerError(name: string): string | undefined {
    if (!this._remoteServers.has(name)) return undefined;
    return this._remoteSource?.getServerError(name);
  }

  /**
   * Перечитать состав серверных MCP-серверов и внести их в `_config` как
   * runtime-записи (помечены `_remoteServers`, origin `instance`).
   *
   * По образцу `refreshExecutorServers` (ADR-077 шаг B2), но с двумя отличиями
   * (PROP-125):
   * - **коллизия имён** — локальный/реестровый сервер приоритетнее, серверный
   *   пропускается с предупреждением (как у исполнителя);
   * - **недоступный сервер** (`status: 'down'`) остаётся в составе (решение 4:
   *   «показывать ошибку с причиной»), но его тулы снимаются и клиент
   *   отключается — до восстановления тулы не предлагаются; после
   *   восстановления `ensureToolsLoaded` переподключит сервер.
   */
  async refreshRemoteServers(toolRegistry?: ToolRegistry): Promise<void> {
    const source = this._remoteSource;
    if (!source) return;

    await source.ensureFresh();
    const servers = source.listServers();
    const seen = new Set<string>();

    for (const server of servers) {
      const name = server.name;
      const local = this._config[name];
      if (local && !this._remoteServers.has(name)) {
        warning(
          'MCP',
          `Серверный MCP-сервер "${name}" конфликтует с локальным/реестровым — ` +
            `оставлен локальный (тулы серверного сервера не подключены)`,
        );
        continue;
      }
      seen.add(name);
      if (!this._remoteServers.has(name)) {
        this._config[name] = this._remoteRuntimeConfig(name);
        this._remoteServers.add(name);
        // System-level (ADR-071): origin `instance`.
        this._serverOrigins.set(name, 'instance');
      } else if (!this._config[name]) {
        // `setConfig` (реестр) мог заменить конфиг целиком — возвращаем
        // runtime-запись, иначе `connectServer` скажет «не настроен».
        this._config[name] = this._remoteRuntimeConfig(name);
        this._serverOrigins.set(name, 'instance');
      }
      // Системный мастер-флаг сервера (из ответа сервера), а не из реестра.
      this._remoteSystemEnabled.set(name, server.enabled);

      if (server.status === 'down') {
        // Решение 4: сервер недоступен — тулы не предлагаются, причина видна
        // в `getServerError`/`getServerStatus`.
        if (toolRegistry) await this.deregisterTools(name, toolRegistry);
        await this.disconnectServer(name);
      }
    }

    // Сервер исчез из состава — снять runtime-запись (и тулы, если передали реестр).
    for (const name of [...this._remoteServers]) {
      if (seen.has(name)) continue;
      if (toolRegistry) await this.deregisterTools(name, toolRegistry);
      await this.disconnectServer(name);
      delete this._config[name];
      this._serverOrigins.delete(name);
      this._remoteServers.delete(name);
      this._remoteSystemEnabled.delete(name);
    }
  }

  /** Ленивое обновление состава серверных MCP-серверов по TTL (перед загрузкой тулов). */
  private async _refreshRemoteIfStale(toolRegistry?: ToolRegistry): Promise<void> {
    const source = this._remoteSource;
    if (!source || !source.isStale()) return;
    try {
      await this.refreshRemoteServers(toolRegistry);
    } catch (err) {
      warning(
        'MCP',
        `Не удалось обновить состав серверных MCP-серверов: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Runtime-конфиг серверного MCP-сервера (не персистится, PROP-125). */
  private _remoteRuntimeConfig(name: string): McpServerConfig {
    return {
      type: 'http',
      description: `MCP-сервер гибрида "${name}" (PROP-125)`,
      enabledByDefault: true,
    };
  }

  /**
   * Фабрика клиента: серверный MCP-сервер → `RemoteBackendMcpClient`,
   * сервер исполнителя → `ExecutorMcpClient`, иначе инъекция из опций/`McpClient`.
   * Единственная точка выбора транспорта.
   */
  private _createClient(name: string, config: McpServerConfig): McpClientLike {
    if (this._remoteServers.has(name) && this._remoteSource) {
      return this._remoteSource.createClient(name);
    }
    if (this._executorServers.has(name) && this._executorSource) {
      return this._executorSource.createClient(name);
    }
    if (this._createClientFactory) return this._createClientFactory(name, config);
    // PROP-100: запись под сетевой политикой (пользовательская/community) получает
    // живой резолвер политики — транспорт пиннит проверенный адрес в `connect.lookup`.
    // Instance-серверы/серверы исполнителя доверенные (`_assertNetworkAllowed` их
    // не проверяет) — пиннинг к ним не применяется.
    const origin = this._serverOrigins.get(name);
    const policyScoped = origin !== undefined && origin !== 'instance';
    return new McpClient(name, config, {
      credentialSource: this._credentialSource,
      // PROP-145: секрет vault + скоуп записи реестра (проверка «instance-запись
      // не использует проектный секрет» — правило в `secret-auth.ts`).
      secretSource: this._secretSource,
      recordScope: this._recordScopeOf(name),
      // Обрыв транспорта (умер stdio-процесс, закрыта HTTP-сессия) — статус
      // должен смениться на `error` и уйти клиентам событием `mcp.updated`.
      onTransportClose: () => this._onClientTransportClose(name),
      ...(policyScoped ? { networkPolicy: () => this._resolveNetworkPolicy() } : {}),
    });
  }

  /**
   * PROP-145: скоуп записи реестра для коннектора (потребитель секрета).
   *
   * `null`/отсутствие в карте — instance-запись (в т.ч. сервер из
   * `config.mcp.servers`: у него нет проектного скоупа — PROP-146).
   */
  private _recordScopeOf(name: string): SecretConsumer {
    const scopeId = this._serverScopeIds.get(name) ?? null;
    return scopeId ? { scope: 'project', projectId: scopeId } : { scope: 'instance', projectId: null };
  }

  /**
   * PROP-145 (шаг 2a): источник секрета vault для коннекторов с
   * `auth: { kind: 'secret' }`. Без него такой коннектор не подключится.
   */
  setSecretSource(source: McpSecretSource | null): void {
    this._secretSource = source ?? undefined;
  }

  /**
   * ADR-105 (Ф3): источник access-токена для коннекторов с
   * `auth: { kind: 'credential' }`. Без него такой коннектор не подключится.
   */
  setCredentialSource(source: McpCredentialSource | null): void {
    this._credentialSource = source ?? undefined;
  }

  setConfig(servers: Record<string, McpServerConfig>): void {
    this._config = servers;
  }

  getConfig(): Record<string, McpServerConfig> {
    return this._config;
  }

  /**
   * ADR-071 §2.3.1: статическая политика (fallback). `undefined` — без проверки
   * (совместимость встраивания; домен передаёт резолвер).
   */
  setNetworkPolicy(policy: McpNetworkPolicy | undefined): void {
    this._networkPolicy = policy;
  }

  /** Живой резолвер политики: вызывается при каждом connect/probe. */
  setNetworkPolicyResolver(resolver: (() => Promise<McpNetworkPolicy>) | undefined): void {
    this._networkPolicyResolver = resolver;
  }

  private async _resolveNetworkPolicy(): Promise<McpNetworkPolicy | undefined> {
    if (this._networkPolicyResolver) return this._networkPolicyResolver();
    return this._networkPolicy;
  }

  /** ADR-071 §2.5: origin серверов (instance — доверенные, user — community). */
  setServerOrigins(origins: Record<string, McpRegistryOrigin>): void {
    this._serverOrigins = new Map(Object.entries(origins));
  }

  /** ADR-071 §2.5: origin одного сервера (по умолчанию `instance` — config). */
  getServerOrigin(name: string): McpRegistryOrigin {
    return this._serverOrigins.get(name) ?? 'instance';
  }

  /**
   * PROP-146: скоупы записей реестра (имя → `projectId` | `null`).
   *
   * Карта нужна резолву скоупа сессии: проектная запись видна только в рамках
   * своего проекта. Серверы исполнителя/гибрида (runtime-записи) в карте
   * отсутствуют — они system-level.
   */
  setServerScopeIds(scopes: Record<string, string | null>): void {
    this._serverScopeIds = new Map(Object.entries(scopes));
  }

  /**
   * PROP-146: скоуп записи реестра (`null` — instance-запись или runtime-сервер,
   * `projectId` — проектная запись).
   */
  getServerScopeId(name: string): string | null {
    return this._serverScopeIds.get(name) ?? null;
  }

  /** PROP-146: проектная ли запись реестра (принадлежит проекту, не инстансу). */
  isServerProjectScoped(name: string): boolean {
    return this.getServerScopeId(name) !== null;
  }

  /** ADR-071 §2.5: trust записей реестра (по умолчанию `builtin`). */
  setServerTrusts(trusts: Record<string, McpRegistryTrust>): void {
    this._serverTrusts = new Map(Object.entries(trusts));
  }

  getServerTrust(name: string): McpRegistryTrust {
    return this._serverTrusts.get(name) ?? 'builtin';
  }

  /** ADR-071 §2.5: авторы записей реестра (для таблицы «MCP» в статистике). */
  setServerAuthors(authors: Record<string, McpRegistryAuthor>): void {
    this._serverAuthors = new Map(Object.entries(authors));
  }

  /** ADR-071 §2.5: автор сервера (null — instance/config без автора). */
  getServerAuthor(name: string): McpRegistryAuthor | null {
    return this._serverAuthors.get(name) ?? null;
  }

  /** Время добавления записи в реестр (ISO; undefined — legacy/внереестровый). */
  setServerCreatedAts(map: Record<string, string>): void {
    this._serverCreatedAts = new Map(Object.entries(map ?? {}));
  }

  /** Время добавления записи в реестр (`undefined` — нет записи/времени). */
  getServerCreatedAt(name: string): string | undefined {
    return this._serverCreatedAts.get(name);
  }

  /**
   * ADR-071 §2.4: instance default-on набор (`enabledByDefault` из реестра).
   * Если не задан явно — деривируется из `config.enabledByDefault`.
   */
  setDefaultServers(names: string[]): void {
    this._defaultServers = new Set(names);
  }

  isDefaultServer(name: string): boolean {
    // ADR-077 (шаг B2): серверы исполнителя — системные и включены по умолчанию
    // (их состав задаёт оператор топологии, а не проект).
    if (this._executorServers.has(name)) return true;
    if (this._defaultServers) return this._defaultServers.has(name);
    return this._config[name]?.enabledByDefault === true;
  }

  /**
   * ADR-071 §2.4: системный мастер-флаг сервера — только реестровое `enabled`.
   * Не задан (реестр не подключён) — считаем сервер включённым; `config.enabled`
   * — лишь сид записи реестра (`seedFromConfig`), не гейт.
   */
  setServerSystemEnabled(states: Record<string, boolean>): void {
    this._serverSystemEnabled = new Map(Object.entries(states));
  }

  isServerSystemEnabled(name: string): boolean {
    // PROP-125: у серверных MCP-серверов мастер-флаг приходит из ответа
    // сервера (`enabled`), а не из локального реестра.
    if (this._remoteServers.has(name)) {
      return this._remoteSystemEnabled.get(name) ?? true;
    }
    return this._serverSystemEnabled?.get(name) ?? true;
  }

  /**
   * ADR-071 §2.3.1: проверка HTTP-сервера, заведённого пользователем (legacy
   * `origin:'user'`, с PROP-146 — проектная запись), по сетевой политике перед
   * подключением. `stdio` и instance-серверы не проверяются (RCE-риск и
   * приватные сети инстанса регулируются иначе).
   */
  private async _assertNetworkAllowed(name: string, config: McpServerConfig): Promise<void> {
    if (!isHttpMcpConfig(config)) return;
    // instance/stdio — доверенные (RCE/приватные сети инстанса регулируются иначе);
    // сервер без записи в карте origin (серверы исполнителя/гибрида) не проверяется.
    const origin = this._serverOrigins.get(name);
    if (origin === undefined || origin === 'instance') return;
    if (!config.url) {
      throw new Error(`MCP-сервер "${name}" (${config.type}) не содержит url`);
    }
    // Fail-closed: пользовательский HTTP/SSE-сервер без доступной политики не
    // подключается (раньше `undefined` означал «проверять нечем — пускаем»).
    let policy: McpNetworkPolicy;
    try {
      const resolved = await this._resolveNetworkPolicy();
      if (!resolved) {
        throw new Error('политика не задана');
      }
      policy = resolved;
    } catch (err) {
      throw new Error(
        `MCP-сервер "${name}" не подключён: egress-политика недоступна (fail-closed): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const started = Date.now();
    const result = await evaluateMcpNetworkAccess(config.url, policy);
    await this._recordEgress(config.url, result.allowed, started, result.reason, result.matchedRule);
    if (!result.allowed) {
      throw new Error(`MCP-сервер "${name}" заблокирован сетевой политикой: ${result.reason}`);
    }
  }

  /** Журнал egress для connect/probe (best-effort; тела/заголовки не пишутся). */
  private async _recordEgress(
    url: string,
    allowed: boolean,
    started: number,
    reason?: string,
    matchedRule?: string,
  ): Promise<void> {
    const log = currentEgressLog();
    if (!log) return;
    const target = sanitizeEgressTarget(url);
    try {
      await log({
        scope: 'mcp',
        host: target.host || hostFromUrl(url) || '',
        url: target.url,
        method: 'CONNECT',
        status: allowed ? 'allowed' : 'blocked',
        durationMs: Math.max(0, Date.now() - started),
        ...(reason ? { reason } : {}),
        ...(matchedRule ? { matchedRule } : {}),
      });
    } catch (err) {
      console.warn(`[egress] mcp log: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Настроенные серверы со статусом подключения.
   *
   * PROP-146: в описании записи отдаются `origin` и `scopeId` — по ним API/UI
   * отличают проектную запись реестра от instance-записи (и знают, чей это
   * проект). Сам снимок остаётся сводным: конфиг сервера не маскируется здесь,
   * это делает роут выдачи (ADR-071 §2.5, PROP-146 фаза 0).
   */
  getConfiguredServers(): Array<{
    name: string;
    config: McpServerConfig;
    connected: boolean;
    origin: McpRegistryOrigin;
    scopeId: string | null;
  }> {
    return Object.entries(this._config).map(([name, config]) => ({
      name,
      config,
      connected: this._servers.has(name) && this._servers.get(name)!.client.isConnected,
      origin: this.getServerOrigin(name),
      scopeId: this.getServerScopeId(name),
    }));
  }

  isServerConfigured(name: string): boolean {
    return name in this._config;
  }

  getServerConfig(name: string): McpServerConfig | undefined {
    return this._config[name];
  }

  getServerTools(name: string): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> | null {
    const entry = this._servers.get(name);
    if (!entry) return null;
    return entry.client.tools;
  }

  /** ADR-071 §2.2: `instructions` подключённого сервера (undefined, если нет). */
  getServerInstructions(name: string): string | undefined {
    return this._servers.get(name)?.client.instructions;
  }

  /** ADR-071 §2.2: описание сервера из конфига (заполняется человеком). */
  getServerDescription(name: string): string | undefined {
    return this._config[name]?.description;
  }

  /**
   * Время установления **текущего** соединения (ISO). `undefined` — сервер не
   * подключён или соединение установлено до появления поля.
   */
  getServerConnectedAt(name: string): string | undefined {
    const entry = this._servers.get(name);
    if (!entry || !entry.client.isConnected) return undefined;
    return entry.connectedAt;
  }

  /**
   * ADR-071 §2.2: статус подключения сервера для volatile-блока `mcp.status`.
   * `disabled` (opt-out/конфиг) определяется вызывающей стороной — менеджер
   * знает только транспортное состояние. Возвращает:
   * - `circuit-open` — сервер заблокирован circuit breaker'ом;
   * - `connected` — клиент подключён;
   * - `error` — сервер известен, но не подключён (ошибка подключения/обрыв);
   * - `disconnected` — сервер не подключался (ещё ни разу, либо штатно отключён).
   */
  getServerStatus(name: string): McpServerStatus {
    // PROP-125 (решение 4): серверный MCP-сервер, помеченный источником как
    // `down`, — это ошибка с причиной (`getServerError`), а не «неизвестен».
    if (this._remoteServers.has(name)) {
      const snapshot = this._remoteSource?.getServer(name);
      if (snapshot?.status === 'down') return 'error';
    }
    if (this._isCircuitOpen(name)) return 'circuit-open';
    const entry = this._servers.get(name);
    if (entry) return entry.client.isConnected ? 'connected' : 'error';
    // Записи соединения нет: если была неудачная попытка подключения — `error`,
    // иначе сервер ещё не подключался (`disconnected` — норма после рестарта:
    // соединения MCP поднимаются лениво, в начале первого хода).
    return this._failures.has(name) ? 'error' : 'disconnected';
  }

  async connectServer(name: string): Promise<void> {
    let config = this._config[name];
    if (!config && this._executorServers.has(name)) {
      // runtime-запись исполнителя могла быть снята `setConfig` (реестр) —
      // восстанавливаем, иначе сервер «не настроен» до следующего refresh.
      config = this._executorRuntimeConfig(name);
      this._config[name] = config;
    }
    if (!config && this._remoteServers.has(name)) {
      // То же для runtime-записи серверного MCP-сервера (PROP-125).
      config = this._remoteRuntimeConfig(name);
      this._config[name] = config;
    }
    if (!config) {
      throw new Error(`MCP-сервер "${name}" не настроен`);
    }

    const existing = this._servers.get(name);
    if (existing?.client.isConnected) {
      return;
    }

    await this._assertNetworkAllowed(name, config);

    const client = this._createClient(name, config);

    try {
      await client.connect();
      this._servers.set(name, {
        client,
        registeredToolNames: [],
        connectedAt: new Date().toISOString(),
      });
      // Успешное подключение снимает прошлые ошибки (счётчик circuit breaker'а).
      this._failures.delete(name);
      this._notifyStatus(name);
    } catch (err) {
      this._recordError(name);
      this._notifyStatus(name);
      throw err;
    }
  }

  async disconnectServer(name: string): Promise<void> {
    const entry = this._servers.get(name);
    if (!entry) return;

    await entry.client.disconnect();
    this._servers.delete(name);
    this._notifyStatus(name);
  }

  /**
   * Проверяет подключение к серверу и возвращает его инструменты без регистрации.
   * Создаёт временное подключение, получает инструменты, и отключается.
   */
  async probeServer(name: string): Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>> {
    const config = this._config[name];
    if (!config) {
      throw new Error(`MCP-сервер "${name}" не настроен`);
    }

    await this._assertNetworkAllowed(name, config);

    const client = this._createClient(name, config);
    try {
      await client.connect();
      return client.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
    } finally {
      await client.disconnect();
    }
  }

  async registerTools(
    serverName: string,
    toolRegistry: ToolRegistry,
  ): Promise<string[]> {
    const entry = this._servers.get(serverName);
    if (!entry || !entry.client.isConnected) {
      // Пытаемся подключиться
      try {
        await this.connectServer(serverName);
      } catch {
        return [];
      }
    }

    const serverEntry = this._servers.get(serverName);
    if (!serverEntry) return [];

    // Advisory-скан описаний/`instructions`/тулов сервера (третья сторона):
    // единственная точка, где состав тулов клиента известен. Ничего не блокирует.
    this._scanContentFlags(serverName, serverEntry.client);

    // Скрытый сервер: подключение состоялось (статус/`callServerTool` работают),
    // но инструменты в реестр не идут — их роль играют встроенные тулы
    // (например, `browser_*` вместо инструментов Playwright MCP).
    if (this._hiddenServers.has(serverName)) {
      serverEntry.registeredToolNames = [];
      debug('MCP', `Инструменты сервера "${serverName}" скрыты — регистрация пропущена`);
      return [];
    }

    const prefixedName = (toolName: string) => `${serverName}_${toolName}`;
    const client = serverEntry.client;
    const registeredNames: string[] = [];

    for (const tool of client.tools) {
      const fullName = prefixedName(tool.name);

      const existing = toolRegistry.get(fullName);
      if (existing) {
        // ADR-071 §2.1: инструмент этого же сервера уже зарегистрирован (ленивая
        // регистрация при первой активации) — повторный вызов идемпотентен, не
        // теряем имя для deregister. Коллизия с чужим тулом — пропускаем.
        if ((existing.source ?? 'builtin') === 'mcp' && existing.mcpServer === serverName) {
          registeredNames.push(fullName);
          continue;
        }
        warning(`MCP`, `Инструмент "${fullName}" конфликтует с существующим — пропускаем`);
        continue;
      }

      const mcpToolDef: ToolDefinition = {
        name: fullName,
        description: `[MCP:${serverName}] ${tool.description}`,
        parameters: z.object({}).passthrough(),
        capabilities: [ToolCapability.MCP],
        source: 'mcp',
        mcpServer: serverName,
        execute: async (params: unknown, ctx: ToolContext): Promise<ToolResult> => {
          const args = params as Record<string, unknown>;
          // Контекст Synth-сессии для внешнего MCP-сервера: `_meta['synth/session_id']`
          // (не путать с transport session id Streamable HTTP). Без сессии — без `_meta`.
          // У саб-агента это **родительская** сессия (сессия хода/человека): внешнему
          // серверу осмысленен диалог, а не внутренняя дочерняя сессия.
          const mcpSessionId = parentSessionIdOf(ctx);
          const meta = mcpSessionId ? { 'synth/session_id': mcpSessionId } : undefined;
          // PROP-135 слайс 5b-2: цель вызова — проект сессии. Транспорт
          // исполнителя по нему резолвит **проектный** (браузерный) пул; остальные
          // транспорты параметр игнорируют.
          const target = ctx.projectId ? { projectId: ctx.projectId } : undefined;
          // ADR-036: деобфускация в точке потребления — аргументы могут содержать токен секрета (⟦SYNTH_SECRET_N⟧ либо ⟦SYNTH_SECRET:<адрес>⟧).
          // Карта обфускации — у сессии хода (`extra.sessionId`), не у ребёнка.
          const store = obfuscationStoreFor(ctx);
          if (store) {
            const restored = await store.restoreForArgs(obfuscationSessionId(ctx), args);
            const result = await client.callTool(tool.name, restored as Record<string, unknown>, meta, target);
            return this._withAttachments(result, ctx, fullName);
          }
          const result = await client.callTool(tool.name, args, meta, target);
          return this._withAttachments(result, ctx, fullName);
        },
        jsonSchema: tool.inputSchema,
      };

      toolRegistry.register(mcpToolDef);

      registeredNames.push(fullName);
    }

    serverEntry.registeredToolNames = registeredNames;
    info(
      `MCP`,
      `Зарегистрировано ${registeredNames.length} инструментов сервера "${serverName}"`,
    );
    return registeredNames;
  }

  /**
   * ADR-115 §«Медиа из инструментов»: вложения MCP-результата → blob-хранилище.
   *
   * Клиент отдаёт base64 (транспорт), а в `ToolResult` уходят **ссылки**
   * (`ToolAttachmentRef`): байты пишет единственная точка записи —
   * `AttachmentService.upload` (content-addressed дедуп, MIME по сигнатуре,
   * модальности и лимиты `attachments.*`).
   *
   * Деградация (никогда не роняет вызов инструмента):
   * - `isError` — вложения не собираются (мусор сбоя в контекст не тащим);
   * - нет `ctx.extra.attachmentService` — возвращается только текст, причина в лог;
   * - ошибка/лимит `upload` — блок пропускается, причина в лог.
   */
  private async _withAttachments(
    result: McpToolResult,
    ctx: ToolContext,
    toolName: string,
  ): Promise<ToolResult> {
    const payloads = result.isError ? [] : (result.attachments ?? []);
    if (payloads.length === 0) {
      return { content: result.content, isError: result.isError };
    }

    const service = ctx.extra?.attachmentService as AttachmentService | undefined;
    if (!service) {
      warning(
        `MCP`,
        `"${toolName}": вложений ${payloads.length}, но сервис вложений недоступен — возвращён только текст`,
      );
      return { content: result.content, isError: result.isError };
    }

    const refs: ToolAttachmentRef[] = [];
    const seen = new Set<string>();
    for (const item of payloads) {
      try {
        const bytes = Buffer.from(item.base64, 'base64');
        if (bytes.length === 0) {
          warning(`MCP`, `"${toolName}": пустое вложение ${item.mime} пропущено`);
          continue;
        }
        const meta = await service.upload({
          sessionId: ctx.sessionId,
          bytes,
          declaredMime: item.mime,
          ...(item.name ? { name: item.name } : {}),
        });
        // Дедуп по blobPath: одинаковые байты — один объект (content-addressed).
        if (seen.has(meta.blobPath)) continue;
        seen.add(meta.blobPath);
        refs.push({
          blobPath: meta.blobPath,
          sha256: meta.sha256,
          mime: meta.mime,
          size: meta.size,
          ...(meta.name ? { name: meta.name } : {}),
        });
      } catch (err) {
        warning(
          `MCP`,
          `"${toolName}": вложение ${item.mime} не сохранено: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      content: result.content,
      isError: result.isError,
      ...(refs.length > 0 ? { attachments: refs } : {}),
    };
  }

  async deregisterTools(serverName: string, toolRegistry: ToolRegistry): Promise<void> {
    // Состав снят — advisory-флаги сервера больше не относятся к активному набору
    // (перерегистрация пересчитает их заново).
    this._clearContentFlags(serverName);
    const entry = this._servers.get(serverName);
    if (entry) {
      for (const name of entry.registeredToolNames) {
        toolRegistry.deregister(name);
      }
      entry.registeredToolNames = [];
    } else {
      // Сервер не в кеше — пробуем удалить по префиксу
      const prefix = `${serverName}_`;
      const allTools = toolRegistry.list();
      for (const tool of allTools) {
        if (tool.name.startsWith(prefix)) {
          toolRegistry.deregister(tool.name);
        }
      }
    }
  }

  async ensureToolsLoaded(
    serverNames: string[],
    toolRegistry: ToolRegistry,
  ): Promise<void> {
    // ADR-077 (шаг B2): состав серверов исполнителя обновляется по TTL 120 с.
    await this._refreshExecutorIfStale(toolRegistry);
    // PROP-125: состав серверных MCP-серверов — тот же ленивый refresh.
    await this._refreshRemoteIfStale(toolRegistry);
    for (const name of serverNames) {
      if (this._isCircuitBroken(name)) continue;
      try {
        await this.connectServer(name);
        await this.registerTools(name, toolRegistry);
      } catch (err) {
        warning(`MCP`, `Не удалось загрузить инструменты сервера "${name}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async refreshServer(name: string, toolRegistry: ToolRegistry): Promise<void> {
    await this.deregisterTools(name, toolRegistry);
    await this.disconnectServer(name);
    try {
      await this.connectServer(name);
      await this.registerTools(name, toolRegistry);
    } catch (err) {
      warning(`MCP`, `Не удалось обновить сервер "${name}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async disconnectAll(): Promise<void> {
    const names = [...this._servers.keys()];
    for (const name of names) {
      await this.disconnectServer(name);
    }
  }

  private _recordError(serverName: string): void {
    const current = this._failures.get(serverName);
    this._failures.set(serverName, {
      count: (current?.count ?? 0) + 1,
      lastAt: Date.now(),
    });
  }

  /** Чистая проверка «сервер сейчас заблокирован» (без сброса счётчика и логов). */
  private _isCircuitOpen(serverName: string): boolean {
    const failure = this._failures.get(serverName);
    if (!failure || failure.count < CIRCUIT_BREAKER_THRESHOLD) return false;
    return Date.now() - failure.lastAt < CIRCUIT_BREAKER_COOLDOWN_MS;
  }

  private _isCircuitBroken(serverName: string): boolean {
    const failure = this._failures.get(serverName);
    if (!failure || failure.count < CIRCUIT_BREAKER_THRESHOLD) return false;

    const elapsed = Date.now() - failure.lastAt;
    if (elapsed < CIRCUIT_BREAKER_COOLDOWN_MS) {
      warning(
        `MCP`,
        `Сервер "${serverName}" заблокирован circuit breaker'ом (${failure.count} ошибок, осталось ~${Math.ceil((CIRCUIT_BREAKER_COOLDOWN_MS - elapsed) / 1000)}c)`,
      );
      return true;
    }

    // Cooldown истёк — сбрасываем счётчик ошибок (статус меняется с circuit-open)
    this._failures.delete(serverName);
    this._notifyStatus(serverName);
    return false;
  }

  /**
   * PROP-125: вызов инструмента по имени сервера/инструмента (без разбора fullName).
   *
   * Точка вызова для backend-контракта удалённого MCP (`/api/v2/mcp/remote/call`):
   * имя сервера и имя инструмента приходят отдельными полями, поэтому разбор
   * `server_tool` здесь неуместен (склейка неоднозначна, если в имени сервера
   * есть `_`). `meta` — `_meta` вызова MCP (PROP-125 §1).
   */
  async callServerTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<McpToolResult> {
    const entry = this._servers.get(serverName);
    if (!entry || !entry.client.isConnected) {
      return { content: `MCP-сервер "${serverName}" не подключён`, isError: true };
    }
    return entry.client.callTool(toolName, args, meta);
  }

  /**
   * Вызывает инструмент MCP-сервера по полному имени (serverName_toolName).
   */
  async callTool(
    fullName: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError: boolean }> {
    const underscoreIdx = fullName.indexOf('_');
    if (underscoreIdx === -1) {
      return { content: `Неизвестный формат имени MCP-инструмента: "${fullName}"`, isError: true };
    }

    const serverName = fullName.slice(0, underscoreIdx);
    const toolName = fullName.slice(underscoreIdx + 1);

    // TODO(ADR-036): здесь нет sessionId — деобфускация аргументов невозможна.
    // В основном цикле MCP-тулы вызываются через registerTools() → mcpToolDef.execute(),
    // где деобфускация выполняется на основе ctx.extra.sessionManager.
    return this.callServerTool(serverName, toolName, args);
  }
}
