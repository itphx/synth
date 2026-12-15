import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { McpServerConfig, McpRegistryEntry, McpRegistryEntryLike, McpRegistryAuthor, McpRegistryOrigin, McpRegistryTrust, McpRemoteMode } from '@itphx/synth-shared';
import { MCP_REGISTRY_SCHEMA_VERSION, MCP_LEGACY_USER_ORIGIN, generateId, nowISO, AsyncLock, atomicWrite, safeJsonParse, findForbiddenMcpSecretHeaders, mcpSecretHeaderErrorMessage, MCP_SECRET_HEADER_ERROR_CODE, findMcpScopeViolation, mcpScopeImmutableMessage, MCP_SCOPE_IMMUTABLE, normalizeMcpRegistryEntry } from '@itphx/synth-shared';
import type { McpRegistryManagerMaps, McpRegistryRepository } from './ports/mcp-registry-repository.js';
import { warning } from '../logger.js';

/**
 * ADR-105 (Ф3): ошибка валидации записи реестра MCP.
 *
 * `code` — машинно-читаемый (в HTTP отдаётся как `error.code`); текст —
 * для оператора. Значения заголовков в тексте **нет** (только их имена).
 */
export class McpRegistryValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'McpRegistryValidationError';
  }
}

/**
 * ADR-105 (Ф3): запрет plaintext-секретов в заголовках коннектора.
 *
 * Значения `authorization`/`proxy-authorization`/`x-api-key`/`cookie` в реестре
 * MCP не принимаются: секрет живёт в слое внешних доступов
 * (`ExternalCredential`), а коннектор ссылается на него по id
 * (`auth: { kind: 'credential', credentialId }`).
 *
 * Бросает `McpRegistryValidationError` с кодом `MCP_SECRET_HEADER_FORBIDDEN`.
 */
export function assertNoMcpSecretHeaders(config: McpServerConfig): void {
  const forbidden = findForbiddenMcpSecretHeaders(config.headers);
  if (forbidden.length === 0) return;
  throw new McpRegistryValidationError(
    MCP_SECRET_HEADER_ERROR_CODE,
    mcpSecretHeaderErrorMessage(forbidden),
  );
}

/**
 * ADR-105 (Ф3): убрать из конфига коннектора заголовки с plaintext-секретом.
 *
 * Используется при сиде из `config.yaml` (legacy-путь): секрет не попадает в
 * реестр (и в бэкап), в лог уходит **только имя** заголовка.
 */
export function stripMcpSecretHeaders(config: McpServerConfig, serverName: string): McpServerConfig {
  const forbidden = findForbiddenMcpSecretHeaders(config.headers);
  if (forbidden.length === 0) return config;
  const headers = { ...(config.headers ?? {}) };
  for (const name of Object.keys(headers)) {
    if (forbidden.some((f) => f.toLowerCase() === name.trim().toLowerCase())) {
      delete headers[name];
    }
  }
  warning(
    'MCP',
    `У коннектора "${serverName}" из конфига убраны заголовки с секретами (${forbidden.join(', ')}) — используйте auth.kind='credential'`,
  );
  return { ...config, headers };
}

/**
 * PROP-146: проверка правил скоупа записи при создании.
 *
 * `origin:'user'` (legacy, личные серверы) на записи нормализуется в `instance`:
 * `user`-скоуп выведен из обращения (данные на диске/в БД читаются как instance).
 *
 * Бросает `McpRegistryValidationError` с машинным кодом:
 * `MCP_PROJECT_STDIO_FORBIDDEN` / `MCP_PROJECT_SCOPE_REQUIRED` /
 * `MCP_INSTANCE_SCOPE_FORBIDDEN`.
 *
 * Возвращает **нормализованную** пару `origin`/`scopeId`, которую пишут все
 * backend'ы хранения (паритет файлового, memory и PG).
 */
export function assertMcpEntryScope(input: {
  origin: McpRegistryOrigin | 'user';
  scopeId?: string | null;
  config?: McpServerConfig | null;
}): { origin: McpRegistryOrigin; scopeId: string | null } {
  const violation = findMcpScopeViolation(input);
  if (violation) throw new McpRegistryValidationError(violation.code, violation.message);
  const origin: McpRegistryOrigin = input.origin === 'project' ? 'project' : 'instance';
  return { origin, scopeId: origin === 'project' ? (input.scopeId ?? null) : null };
}

export interface McpRegistryStoreConfig {
  dataDir: string;
}

export interface AddMcpRegistryEntryInput {
  name: string;
  config: McpServerConfig;
  /**
   * Скоуп записи (PROP-146). Legacy `'user'` допускается во входе (HTTP-слой и
   * UI переводятся на `scopeId` отдельной задачей) и на записи нормализуется в
   * `'instance'`.
   */
  origin: McpRegistryOrigin | 'user';
  /** `projectId` для проектной записи; `null`/отсутствие — instance-запись. */
  scopeId?: string | null;
  author?: McpRegistryAuthor | null;
  trust?: McpRegistryTrust;
  /** Системный мастер-флаг (дефолт `true`). */
  enabled?: boolean;
  /** Сид «включён по умолчанию для новых проектов». */
  enabledByDefault?: boolean;
  /** PROP-125: режим доставки сервера в локальные сессии гибрида (дефолт `auto`). */
  remoteMode?: McpRemoteMode;
  /** Явный id (для миграций/детерминированного сида); иначе генерируется. */
  id?: string;
}

export interface UpdateMcpRegistryEntryInput {
  name?: string;
  config?: McpServerConfig;
  /** Системный мастер-флаг. */
  enabled?: boolean;
  enabledByDefault?: boolean;
  /** PROP-125: режим доставки сервера в локальные сессии гибрида. */
  remoteMode?: McpRemoteMode;
  trust?: McpRegistryTrust;
  /**
   * PROP-146: скоуп записи неизменяем — правка `origin`/`scopeId` на другое
   * значение отвергается (`MCP_SCOPE_IMMUTABLE`), иначе запись «переезжала» бы
   * между скоупами в обход прав на создание.
   */
  origin?: McpRegistryOrigin | 'user';
  scopeId?: string | null;
}

interface RegistryFile {
  schemaVersion: number;
  entries: McpRegistryEntry[];
}

/**
 * ADR-071 §2.5: единый реестр MCP-серверов.
 *
 * Хранится одним JSON-файлом `{dataDir}/mcp/registry.json` (ADR-005, атомарная
 * запись tmp→rename). Логическая модель PG-ready (ADR-097): плоские записи со
 * стабильным `id`, `schemaVersion`, timestamps; instance/пользовательские
 * записи различаются полем `origin`.
 *
 * Instance-серверы из `config.mcp.servers` подтягиваются в реестр при старте
 * (`seedFromConfig`) — без дублирования по имени.
 */
export class McpRegistryStore implements McpRegistryRepository {
  private _lock = new AsyncLock();

  /** PROP-146: отчёт о миграции `origin:'user'` → `instance` пишется один раз. */
  private _legacyUserReported = false;

  constructor(private _config: McpRegistryStoreConfig) {}

  private _filePath(): string {
    return join(this._config.dataDir, 'mcp', 'registry.json');
  }

  private async _load(): Promise<RegistryFile> {
    try {
      const raw = await readFile(this._filePath(), 'utf-8');
      const parsed = safeJsonParse<RegistryFile | null>(raw, null);
      if (!parsed || !Array.isArray(parsed.entries)) {
        return { schemaVersion: MCP_REGISTRY_SCHEMA_VERSION, entries: [] };
      }
      const rawEntries = parsed.entries as McpRegistryEntryLike[];
      const file: RegistryFile = {
        schemaVersion: parsed.schemaVersion ?? MCP_REGISTRY_SCHEMA_VERSION,
        // ADR-071 §2.4 + PROP-146: нормализация legacy-записей (`enabled` нет —
        // мастер включён; `origin:'user'` → `'instance'`, `scopeId` → `null`).
        entries: rawEntries.map((e) => ({
          ...normalizeMcpRegistryEntry(e),
          enabled: e.enabled !== false,
          enabledByDefault: e.enabledByDefault === true,
        })),
      };
      // PROP-146: однократный отчёт ADMIN о миграции личных записей в instance.
      // Файл перезаписывается сразу, поэтому записей `origin:'user'` в хранилище
      // больше не остаётся и отчёт не повторяется. Значения секретов в лог не
      // попадают — только имена серверов.
      const legacy = rawEntries.filter((e) => e.origin === MCP_LEGACY_USER_ORIGIN);
      if (legacy.length > 0 && !this._legacyUserReported) {
        this._legacyUserReported = true;
        warning(
          'MCP',
          `PROP-146: ${legacy.length} записей личного скоупа перенесены в instance (${legacy.map((e) => e.name).join(', ')})`,
        );
        await this._save(file);
      }
      return file;
    } catch {
      return { schemaVersion: MCP_REGISTRY_SCHEMA_VERSION, entries: [] };
    }
  }

  private async _save(file: RegistryFile): Promise<void> {
    const path = this._filePath();
    await mkdir(dirname(path), { recursive: true });
    const data = JSON.stringify({ schemaVersion: MCP_REGISTRY_SCHEMA_VERSION, entries: file.entries }, null, 2);
    await atomicWrite(
      (p, d) => writeFile(p, d, 'utf-8'),
      (o, n) => rename(o, n),
      path,
      data,
    );
  }

  async list(): Promise<McpRegistryEntry[]> {
    const file = await this._load();
    return [...file.entries].sort((a, b) => a.name.localeCompare(b.name));
  }

  async get(id: string): Promise<McpRegistryEntry | null> {
    const file = await this._load();
    return file.entries.find((e) => e.id === id) ?? null;
  }

  async getByName(name: string): Promise<McpRegistryEntry | null> {
    const file = await this._load();
    return file.entries.find((e) => e.name === name) ?? null;
  }

  async add(input: AddMcpRegistryEntryInput): Promise<McpRegistryEntry> {
    await this._lock.acquire();
    try {
      // ADR-105 (Ф3): plaintext-секрет в заголовках не принимается.
      assertNoMcpSecretHeaders(input.config);
      // PROP-146: правила скоупа (instance ⇔ `scopeId: null`); legacy `user` → instance.
      const scope = assertMcpEntryScope(input);
      const file = await this._load();
      if (file.entries.some((e) => e.name === input.name)) {
        throw new Error(`MCP-сервер "${input.name}" уже существует в реестре`);
      }
      const now = nowISO();
      const entry: McpRegistryEntry = {
        schemaVersion: MCP_REGISTRY_SCHEMA_VERSION,
        id: input.id ?? generateId(),
        name: input.name,
        config: input.config,
        origin: scope.origin,
        scopeId: scope.scopeId,
        author: input.author ?? null,
        trust: input.trust ?? (scope.origin === 'instance' ? 'builtin' : 'community'),
        enabled: input.enabled ?? true,
        enabledByDefault: input.enabledByDefault ?? input.config.enabledByDefault ?? false,
        // PROP-125: режим доставки в локальные сессии гибрида (дефолт `auto`).
        remoteMode: input.remoteMode ?? 'auto',
        createdAt: now,
        updatedAt: now,
      };
      file.entries.push(entry);
      await this._save(file);
      return entry;
    } finally {
      this._lock.release();
    }
  }

  async update(id: string, patch: UpdateMcpRegistryEntryInput): Promise<McpRegistryEntry | null> {
    await this._lock.acquire();
    try {
      // ADR-105 (Ф3): plaintext-секрет в заголовках не принимается.
      if (patch.config) assertNoMcpSecretHeaders(patch.config);
      const file = await this._load();
      const index = file.entries.findIndex((e) => e.id === id);
      if (index === -1) return null;

      const current = file.entries[index]!;
      if (patch.name && patch.name !== current.name && file.entries.some((e) => e.name === patch.name)) {
        throw new Error(`MCP-сервер "${patch.name}" уже существует в реестре`);
      }

      // PROP-146: скоуп записи неизменяем — никаких «переездов» instance ↔ project.
      if (patch.origin !== undefined || patch.scopeId !== undefined) {
        const nextOrigin: McpRegistryOrigin = (patch.origin ?? current.origin) === 'project' ? 'project' : 'instance';
        const nextScopeId = nextOrigin === 'project' ? (patch.scopeId ?? current.scopeId) : null;
        if (nextOrigin !== current.origin || nextScopeId !== current.scopeId) {
          throw new McpRegistryValidationError(MCP_SCOPE_IMMUTABLE, mcpScopeImmutableMessage());
        }
      }

      const updated: McpRegistryEntry = {
        ...current,
        name: patch.name ?? current.name,
        config: patch.config ?? current.config,
        origin: current.origin,
        scopeId: current.scopeId,
        trust: patch.trust ?? current.trust,
        enabled: patch.enabled ?? current.enabled,
        enabledByDefault: patch.enabledByDefault ?? current.enabledByDefault,
        remoteMode: patch.remoteMode ?? current.remoteMode ?? 'auto',
        schemaVersion: MCP_REGISTRY_SCHEMA_VERSION,
        updatedAt: nowISO(),
      };
      file.entries[index] = updated;
      await this._save(file);
      return updated;
    } finally {
      this._lock.release();
    }
  }

  async remove(id: string): Promise<boolean> {
    await this._lock.acquire();
    try {
      const file = await this._load();
      const next = file.entries.filter((e) => e.id !== id);
      if (next.length === file.entries.length) return false;
      file.entries = next;
      await this._save(file);
      return true;
    } finally {
      this._lock.release();
    }
  }

  /**
   * Сид instance-серверов из `config.mcp.servers`. Существующие записи по имени
   * не дублируются. Возвращает число добавленных записей.
   *
   * ADR-105 (Ф3): конфиг из `config.yaml` может содержать legacy-plaintext
   * секрет в заголовках. Такой заголовок **не переносится** в реестр (иначе
   * секрет уедет в бэкап и в выдачу реестра) — он отбрасывается с
   * предупреждением в лог (только имя заголовка, значение не логируется).
   * Авторизация такого коннектора задаётся через
   * `auth: { kind: 'credential', credentialId }` (слой внешних доступов).
   */
  async seedFromConfig(servers: Record<string, McpServerConfig>): Promise<number> {
    await this._lock.acquire();
    try {
      const file = await this._load();
      let added = 0;
      for (const [name, rawConfig] of Object.entries(servers)) {
        if (file.entries.some((e) => e.name === name)) continue;
        const config = stripMcpSecretHeaders(rawConfig, name);
        const now = nowISO();
        file.entries.push({
          schemaVersion: MCP_REGISTRY_SCHEMA_VERSION,
          id: generateId(),
          name,
          config,
          origin: 'instance',
          // PROP-146: сид из `config.yaml` — записи инстанса.
          scopeId: null,
          author: null,
          trust: 'builtin',
          enabled: config.enabled !== false,
          enabledByDefault: config.enabledByDefault ?? false,
          createdAt: now,
          updatedAt: now,
        });
        added++;
      }
      if (added > 0) await this._save(file);
      return added;
    } finally {
      this._lock.release();
    }
  }

  /** Актуальный набор конфигов для `McpManager.setConfig` (имя → конфиг). */
  async toServerConfigMap(): Promise<Record<string, McpServerConfig>> {
    const entries = await this.list();
    const map: Record<string, McpServerConfig> = {};
    for (const entry of entries) {
      map[entry.name] = entry.config;
    }
    return map;
  }

  /** Карта origin для `McpManager.setServerOrigins` (имя → instance|project). */
  async toOriginMap(): Promise<Record<string, McpRegistryOrigin>> {
    const entries = await this.list();
    const map: Record<string, McpRegistryOrigin> = {};
    for (const entry of entries) {
      map[entry.name] = entry.origin;
    }
    return map;
  }

  /** PROP-146: карта скоупов (имя → `projectId` | `null`) — видимость записи. */
  async toScopeMap(): Promise<Record<string, string | null>> {
    const entries = await this.list();
    const map: Record<string, string | null> = {};
    for (const entry of entries) {
      map[entry.name] = entry.scopeId;
    }
    return map;
  }

  /** Карта trust для `McpManager.setServerTrusts` (имя → builtin|community). */
  async toTrustMap(): Promise<Record<string, McpRegistryTrust>> {
    const entries = await this.list();
    const map: Record<string, McpRegistryTrust> = {};
    for (const entry of entries) {
      map[entry.name] = entry.trust;
    }
    return map;
  }

  /** ADR-071 §2.5: карта авторов для `McpManager.setServerAuthors` (имя → автор). */
  async toAuthorMap(): Promise<Record<string, McpRegistryAuthor>> {
    const entries = await this.list();
    const map: Record<string, McpRegistryAuthor> = {};
    for (const entry of entries) {
      if (entry.author) map[entry.name] = entry.author;
    }
    return map;
  }

  /**
   * ADR-071 §2.4: instance-серверы, включённые по умолчанию (`enabledByDefault`)
   * для `McpManager.setDefaultServers`. Проектные записи не входят: они уже
   * принадлежат проекту (PROP-146).
   */
  async toDefaultServers(): Promise<string[]> {
    const entries = await this.list();
    return entries
      .filter((e) => e.origin === 'instance' && e.enabledByDefault)
      .map((e) => e.name);
  }

  /**
   * ADR-071 §2.5: все карты для `McpManager` за одно чтение реестра (вместо
   * пяти независимых `list()` — readFile+parse+sort на каждую мутацию).
   */
  async toManagerMaps(): Promise<McpRegistryManagerMaps> {
    const entries = await this.list();
    const servers: Record<string, McpServerConfig> = {};
    const origins: Record<string, McpRegistryOrigin> = {};
    const scopes: Record<string, string | null> = {};
    const trusts: Record<string, McpRegistryTrust> = {};
    const authors: Record<string, McpRegistryAuthor> = {};
    const createdAt: Record<string, string> = {};
    const systemEnabled: Record<string, boolean> = {};
    const defaults: string[] = [];
    for (const entry of entries) {
      servers[entry.name] = entry.config;
      origins[entry.name] = entry.origin;
      scopes[entry.name] = entry.scopeId;
      trusts[entry.name] = entry.trust;
      createdAt[entry.name] = entry.createdAt;
      systemEnabled[entry.name] = entry.enabled !== false;
      if (entry.author) authors[entry.name] = entry.author;
      if (entry.origin === 'instance' && entry.enabledByDefault) defaults.push(entry.name);
    }
    return { servers, origins, scopes, trusts, authors, createdAt, systemEnabled, defaults };
  }
}
