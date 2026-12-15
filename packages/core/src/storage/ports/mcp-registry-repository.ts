import type {
  McpRegistryAuthor,
  McpRegistryEntry,
  McpRegistryOrigin,
  McpRegistryTrust,
  McpServerConfig,
} from '@itphx/synth-shared';
import type {
  AddMcpRegistryEntryInput,
  UpdateMcpRegistryEntryInput,
} from '../mcp-registry-store.js';

/** Сводные карты реестра для `McpManager` — из одного чтения (`toManagerMaps`). */
export interface McpRegistryManagerMaps {
  servers: Record<string, McpServerConfig>;
  origins: Record<string, McpRegistryOrigin>;
  /** PROP-146: скоуп записи (`null` — instance, `projectId` — проектная). */
  scopes: Record<string, string | null>;
  trusts: Record<string, McpRegistryTrust>;
  authors: Record<string, McpRegistryAuthor>;
  /** Имя → ISO-время создания записи реестра (для `McpManager.setServerCreatedAts`). */
  createdAt: Record<string, string>;
  systemEnabled: Record<string, boolean>;
  defaults: string[];
}

/**
 * Порт единого реестра MCP-серверов (ADR-071 §2.5, реализация — `McpRegistryStore`).
 *
 * PROP-146: запись несёт `origin: 'instance' | 'project'` и `scopeId`
 * (`null` у instance-записи, `projectId` у проектной). `scopeId` управляет
 * **видимостью** записи; уникальность имени остаётся **глобальной** — `name`
 * служит ключом менеджера соединений, префиксом имён инструментов
 * (`<server>_<tool>`), ключом `mcpToolSettings` и целью Authority
 * (`mcp:<server>/<tool>`), поэтому пара `(scopeId, name)` ключом не является
 * (осознанное отклонение от PROP-146, подробности — `McpRegistryEntry`).
 */
export interface McpRegistryRepository {
  list(): Promise<McpRegistryEntry[]>;
  get(id: string): Promise<McpRegistryEntry | null>;
  /** Поиск записи по имени (имя уникально глобально). */
  getByName(name: string): Promise<McpRegistryEntry | null>;
  add(input: AddMcpRegistryEntryInput): Promise<McpRegistryEntry>;
  update(id: string, patch: UpdateMcpRegistryEntryInput): Promise<McpRegistryEntry | null>;
  remove(id: string): Promise<boolean>;
  /** Идемпотентный сид instance-серверов из `config.mcp.servers`; число добавленных. */
  seedFromConfig(servers: Record<string, McpServerConfig>): Promise<number>;
  toServerConfigMap(): Promise<Record<string, McpServerConfig>>;
  toOriginMap(): Promise<Record<string, McpRegistryOrigin>>;
  /** PROP-146: карта скоупов (имя → `projectId` | `null`) для `McpManager`. */
  toScopeMap(): Promise<Record<string, string | null>>;
  toTrustMap(): Promise<Record<string, McpRegistryTrust>>;
  toAuthorMap(): Promise<Record<string, McpRegistryAuthor>>;
  toDefaultServers(): Promise<string[]>;
  toManagerMaps(): Promise<McpRegistryManagerMaps>;
}
