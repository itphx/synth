// Type-only импорт: конфиг-тип MCP нужен для записи реестра (ADR-071 §2.5).
// Runtime-цикла нет — импорт стирается при компиляции.
import type { McpServerConfig } from '../config/types.js';
import type { McpToolDetail } from './prompt.js';

// --- MCP: реестр серверов и сетевой доступ (ADR-071 §2.3.1/§2.5) ---

/**
 * Версия схемы записи реестра MCP — для будущей миграции (ADR-096).
 *
 * 2 (PROP-146): схема записи изменилась — `origin` стал
 * `'instance' | 'project'` (личный `user`-скоуп выведен из обращения), в записи
 * появился `scopeId`.
 */
export const MCP_REGISTRY_SCHEMA_VERSION = 2;

/**
 * PROP-146: скоупы записи реестра MCP.
 *
 * - `instance` — запись инстанса (`scopeId: null`), видна всем аутентифицированным;
 * - `project` — запись проекта (`scopeId` = `projectId`), видна участникам проекта.
 *
 * Личный `user`-скоуп выведен из обращения решением владельца: legacy-записи с
 * `origin:'user'` нормализуются при чтении в `instance`
 * (`normalizeMcpRegistryEntry`), общий тип записи `'user'` не допускает.
 */
export const MCP_REGISTRY_ORIGINS = ['instance', 'project'] as const;
export type McpRegistryOrigin = (typeof MCP_REGISTRY_ORIGINS)[number];

/**
 * PROP-146: legacy-значение `origin` — личные записи (до миграции в `instance`).
 *
 * Живёт только в данных на диске/в БД (и во входных DTO, которые ещё не
 * переведены на `scopeId`). Тип `string` осознанно: значения `'user'` в
 * `McpRegistryOrigin` больше нет, а сравнение с ним должно оставаться
 * синтаксически валидным (иначе TS-сравнение непересекающихся литералов).
 */
export const MCP_LEGACY_USER_ORIGIN: string = 'user';

// --- PROP-146: коды ошибок правил проектного скоупа ---

/**
 * Проектная запись с транспортом `stdio` запрещена: запуск процесса — это
 * произвольный код на инстансе, проектной роли такого права не даётся.
 */
export const MCP_PROJECT_STDIO_FORBIDDEN = 'MCP_PROJECT_STDIO_FORBIDDEN';

/** Проектная запись без `scopeId`: непонятно, какому проекту она принадлежит. */
export const MCP_PROJECT_SCOPE_REQUIRED = 'MCP_PROJECT_SCOPE_REQUIRED';

/** Instance-запись со `scopeId`: у записи инстанса скоупа проекта быть не может. */
export const MCP_INSTANCE_SCOPE_FORBIDDEN = 'MCP_INSTANCE_SCOPE_FORBIDDEN';

/**
 * Скоуп записи неизменяем: `origin` и `scopeId` задаются при создании.
 *
 * Запрет «переездов» записи между скоупами — иначе правка записи тихо меняла бы
 * её видимость (instance ↔ project) и обходила бы права на создание.
 */
export const MCP_SCOPE_IMMUTABLE = 'MCP_SCOPE_IMMUTABLE';

/** Текст ошибки «скоуп записи неизменяем» — единый для всех backend'ов хранения. */
export function mcpScopeImmutableMessage(): string {
  return 'Скоуп записи MCP-реестра неизменяем: origin и scopeId задаются при создании (PROP-146)';
}

export const MCP_REGISTRY_TRUST_LEVELS = ['builtin', 'community'] as const;
export type McpRegistryTrust = (typeof MCP_REGISTRY_TRUST_LEVELS)[number];

/**
 * PROP-125: режим доставки серверного MCP-сервера в локальные сессии гибрида.
 *
 * - `auto` — `relay` для `http`/`sse`, `tools` для `stdio` (дефолт);
 * - `relay` — полноценный MCP-клиент через backend (`/api/v2/mcp/relay/:name`);
 * - `tools` — tool-level proxy (`/api/v2/mcp/remote/*`).
 *
 * Неудачный relay **всегда** деградирует в `tools` (с причиной в статусе) —
 * отказа и «тихого» исчезновения сервера нет.
 */
export const MCP_REMOTE_MODES = ['auto', 'relay', 'tools'] as const;
export type McpRemoteMode = (typeof MCP_REMOTE_MODES)[number];

/** Автор записи реестра (кто добавил сервер). */
export interface McpRegistryAuthor {
  userId: string;
  username: string;
}

/**
 * ADR-071 §2.5: плоская запись единого реестра MCP-серверов.
 *
 * Логическая модель сразу проектируется под PostgreSQL (ADR-097): стабильный
 * `id`, `schemaVersion`, timestamps; вложенность ограничена `config`/`author`
 * (раскладываются в JSONB/отдельные колонки). Instance- и пользовательские
 * записи различаются полем `origin`, не отдельными реестрами.
 */
export interface McpRegistryEntry {
  schemaVersion: number;
  id: string;
  name: string;
  config: McpServerConfig;
  origin: McpRegistryOrigin;
  /**
   * PROP-146: скоуп записи — `null` у instance-записи, `projectId` у проектной.
   *
   * **Уникальность имени — глобальная** (`name UNIQUE` в PostgreSQL, проверка по
   * имени в файловом сторе), а не `(scopeId, name)`, как в PROP-146. Это
   * осознанное отклонение: `name` — ключ менеджера соединений, префикс имён
   * инструментов `<server>_<tool>`, ключ `mcpToolSettings` и цель Authority
   * (`mcp:<server>/<tool>`); ключ по паре `(scopeId, name)` развёл бы все эти
   * потребители. `scopeId` управляет **видимостью**, а не уникальностью.
   */
  scopeId: string | null;
  author: McpRegistryAuthor | null;
  trust: McpRegistryTrust;
  /**
   * Системный мастер-флаг (hard-gate): `false` — сервер недоступен НИГДЕ и НИКОГДА
   * (в т.ч. в старых сессиях). Дефолт `true`.
   */
  enabled: boolean;
  /**
   * Переосмыслено: «включён по умолчанию для НОВЫХ ПРОЕКТОВ» — сид
   * `project.mcp.enabled`/`project.mcp.defaultOn` при создании проекта. Снимок:
   * изменение не влияет на ранее созданные проекты/сессии.
   */
  enabledByDefault: boolean;
  /**
   * PROP-125: как доставлять сервер в локальные сессии гибрида.
   * Отсутствие поля = `auto` (записи, созданные до PROP-125).
   */
  remoteMode?: McpRemoteMode;
  createdAt: string;
  updatedAt: string;
}

/**
 * PROP-146: запись реестра «как она лежит в хранилище».
 *
 * Отличие от `McpRegistryEntry` — только `origin`: в данных на диске/в БД
 * остались legacy-записи `'user'` (личные серверы), и читатель обязан их
 * нормализовать (`normalizeMcpRegistryEntry`), а не падать.
 */
export type McpRegistryEntryLike = Omit<McpRegistryEntry, 'origin' | 'scopeId'> & {
  /** Legacy `'user'` допустим на чтении. */
  origin: McpRegistryOrigin | 'user';
  /** Отсутствует у записей, созданных до PROP-146. */
  scopeId?: string | null;
};

/**
 * PROP-146: нормализация записи реестра при чтении (файл, memory, PostgreSQL).
 *
 * - `origin:'user'` (личные серверы) → `origin:'instance'`, `scopeId: null`:
 *   `user`-скоуп выведен из обращения, ADMIN решает, что включать;
 * - instance-запись всегда без `scopeId`;
 * - проектная запись сохраняет `scopeId` (в т.ч. `null` у битых данных —
 *   «повышать» такую запись до instance молча нельзя: это расширило бы видимость).
 *
 * Побочных эффектов нет: исходный объект не мутируется.
 */
export function normalizeMcpRegistryEntry(entry: McpRegistryEntryLike): McpRegistryEntry {
  const origin: McpRegistryOrigin = entry.origin === 'project' ? 'project' : 'instance';
  const scopeId = origin === 'project' ? (entry.scopeId ?? null) : null;
  const normalized: McpRegistryEntry = { ...entry, origin, scopeId };
  return normalized;
}

/**
 * PROP-146: запись принадлежит проекту (видимость — участникам проекта).
 *
 * Требуется **и** `origin:'project'`, **и** непустой `scopeId`: запись без
 * проекта отфильтровать не по чему, поэтому такие данные проектом не считаются.
 */
export function isMcpProjectEntry(
  entry: Pick<McpRegistryEntryLike, 'origin' | 'scopeId'>,
): boolean {
  return (
    entry.origin === 'project'
    && typeof entry.scopeId === 'string'
    && entry.scopeId.length > 0
  );
}

/** Нарушение правил скоупа записи (PROP-146): машинный код + текст для оператора. */
export interface McpScopeViolation {
  code: string;
  message: string;
}

/**
 * PROP-146: проверка правил скоупа при создании записи.
 *
 * - проектная запись требует `scopeId` (`MCP_PROJECT_SCOPE_REQUIRED`);
 * - проектная запись не может быть `stdio` (`MCP_PROJECT_STDIO_FORBIDDEN`):
 *   запуск процесса = произвольный код на инстансе;
 * - instance-запись не может иметь `scopeId` (`MCP_INSTANCE_SCOPE_FORBIDDEN`).
 *
 * Legacy `origin:'user'` нормализуется к `instance` (см. `McpRegistryEntryLike`).
 * Побочных эффектов нет — возвращает описание нарушения либо `null`.
 */
export function findMcpScopeViolation(input: {
  origin: McpRegistryOrigin | 'user';
  scopeId?: string | null;
  config?: McpServerConfig | null;
}): McpScopeViolation | null {
  const origin: McpRegistryOrigin = input.origin === 'project' ? 'project' : 'instance';
  const scopeId = input.scopeId ?? null;

  if (origin === 'project') {
    if (!scopeId) {
      return {
        code: MCP_PROJECT_SCOPE_REQUIRED,
        message: 'Проектная запись MCP-реестра требует scopeId (projectId) — PROP-146',
      };
    }
    if (input.config?.type === 'stdio') {
      return {
        code: MCP_PROJECT_STDIO_FORBIDDEN,
        message:
          'Проектная запись MCP-реестра не может быть stdio: запуск процесса — произвольный код на инстансе (PROP-146)',
      };
    }
    return null;
  }

  if (scopeId) {
    return {
      code: MCP_INSTANCE_SCOPE_FORBIDDEN,
      message: 'Instance-запись MCP-реестра не может иметь scopeId — PROP-146',
    };
  }
  return null;
}

export const MCP_NETWORK_POLICY_MODES = ['allow', 'deny'] as const;
export type McpNetworkPolicyMode = (typeof MCP_NETWORK_POLICY_MODES)[number];

/**
 * ADR-071 §2.3.1: политика сетевого доступа пользовательских HTTP MCP-серверов.
 * - `deny` — перечисленные адреса/CIDR запрещены (дефолт: приватные диапазоны);
 * - `allow` — разрешены только перечисленные адреса/CIDR (всё прочее запрещено).
 */
export interface McpNetworkPolicy {
  mode: McpNetworkPolicyMode;
  list: string[];
  /**
   * Allow-правила-исключения (точный hostname, `*.suffix`, CIDR/IP).
   * Проверяются первыми; формат/семантика общие с `egress.tools`/`egress.webhooks`.
   */
  exceptions?: string[];
}

/**
 * Служебные/специальные адресные диапазоны, запрещённые по умолчанию (SSRF/egress).
 *
 * **Единственный источник истины** для всех egress-политик: `mcp.networkPolicy`,
 * `egress.tools`, `egress.webhooks` (`types/egress.ts`) и встроенный fallback
 * guard'а (`core/engine/net/egress-guard.ts` → `isBlockedIp` без политики).
 * Отдельных списков «заблокированных адресов» в коде больше нет: расширять
 * нужно этот список, иначе политика и guard разойдутся (промис не будет
 * подкреплён кодом).
 *
 * **Правило отбора:** диапазоны, которые не маршрутизируются в публичном
 * интернете (IANA IPv4/IPv6 Special-Purpose Address Registry) либо непригодны
 * как цель исходящего HTTP-запроса (multicast, limited broadcast).
 *
 * IPv4:
 * - `0.0.0.0/8` — «this network»; `0.0.0.0` на Linux ведёт на localhost;
 * - `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` — RFC1918 (private);
 * - `100.64.0.0/10` — CGNAT (RFC 6598); в ряде облаков это адрес метаданных
 *   (напр. Alibaba `100.100.100.200`);
 * - `127.0.0.0/8` — loopback;
 * - `169.254.0.0/16` — link-local (в т.ч. `169.254.169.254` — метаданные облака);
 * - `192.0.0.0/24` — IETF protocol assignments (RFC 6890), включая well-known
 *   NAT64-префиксы `192.0.0.170/171` (RFC 6052): через них внутренний IPv4
 *   достигается по IPv6-адресу и v4-список его не ловит;
 * - `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24` — TEST-NET-1/2/3
 *   (RFC 5737): SSRF-риска не несут (не маршрутизируются), но заблокированы
 *   вместе со всеми прочими служебными диапазонами — список самосогласован
 *   («всё специальное»), риск-оценка не нужна по каждому адресу, а вернуть
 *   конкретный адрес можно явным exception политики;
 * - `192.88.99.0/24` — 6to4 relay anycast (RFC 7526, deprecated);
 * - `198.18.0.0/15` — benchmarking (RFC 2544);
 * - `224.0.0.0/4` — multicast: цель для SSRF во внутренние multicast-группы
 *   (mDNS/SSDP и т.п.);
 * - `240.0.0.0/4` — reserved (RFC 1112);
 * - `255.255.255.255/32` — limited broadcast.
 *
 * IPv6:
 * - `::/128` — unspecified, на части стеков эквивалентен loopback;
 * - `::1/128` — loopback;
 * - `::ffff:0:0/96` — IPv4-mapped IPv6. Mapped-запись — типичная попытка обхода
 *   (v4-диапазоны её не ловят), легитимные адреса приходят обычным v4/v6,
 *   поэтому mapped-форма блокируется целиком; `isIpInCidr` дополнительно
 *   приводит mapped к вложенному IPv4 (`::ffff:127.0.0.1` ← `127.0.0.0/8`);
 * - `100::/64` — discard-only (RFC 6666);
 * - `2001:2::/48` — benchmarking (IPv6);
 * - `2001:db8::/32` — documentation (IPv6);
 * - `2002::/16` — 6to4 (RFC 7526, deprecated): адрес вшивает IPv4, поэтому
 *   недостижим для v4-списка;
 * - `fc00::/7` — ULA;
 * - `fe80::/10` — link-local;
 * - `ff00::/8` — multicast.
 *
 * Осознанно НЕ включены (иначе ломается легитимный egress):
 * - `64:ff9b::/96` (NAT64 well-known prefix) и `64:ff9b:1::/48` (local-use
 *   NAT64, RFC 8215) — на IPv6-only сетях с DNS64 резолвер отдаёт
 *   синтезированные AAAA именно из этих префиксов; их блокировка заблокировала
 *   бы весь исходящий трафик к публичным хостам;
 * - глобально маршрутизируемые служебные блоки (`192.31.196.0/24` AS112-v4,
 *   `192.52.193.0/24` AMT, `192.175.48.0/24` AS112, `2001:4860::/32` и т.п.) —
 *   это обычные публичные адреса.
 */
export const DEFAULT_MCP_PRIVATE_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
  '255.255.255.255/32',
  '::/128',
  '::1/128',
  '::ffff:0:0/96',
  '100::/64',
  '2001:2::/48',
  '2001:db8::/32',
  '2002::/16',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
] as const;

/** Дефолтная политика: deny служебных диапазонов (ADR-071 §2.3.1). */
export const DEFAULT_MCP_NETWORK_POLICY: McpNetworkPolicy = {
  mode: 'deny',
  list: [...DEFAULT_MCP_PRIVATE_CIDRS],
  exceptions: [],
};

// --- MCP: уровни/скоуп и эффективный набор (ADR-071 §2.2/§2.4) ---

export const MCP_SERVER_LEVELS = ['system', 'project', 'session'] as const;
export type McpServerLevel = (typeof MCP_SERVER_LEVELS)[number];

/**
 * ADR-071 §2.2: почему сервер отключён в эффективном наборе сессии:
 * - `system_disabled` — выключен системным мастер-флагом (`McpRegistryEntry.enabled === false`);
 * - `project_disabled` — не разрешён проектом (`project.enabled` — hard-gate);
 * - `session_optout` — явный opt-out в сессии (`mcpDisabledServers`);
 * - `not_default` — нет в снапшоте сессии (`mcpDefaultOn`) и не включён явно.
 *
 * Причина `config` отсутствует: `McpServerConfig.enabled` — только сид записи
 * реестра (`seedFromConfig`), в резолвинге/подключении не участвует.
 */
export const MCP_DISABLED_REASONS = [
  'system_disabled',
  'project_disabled',
  'session_optout',
  'not_default',
] as const;
export type McpDisabledReason = (typeof MCP_DISABLED_REASONS)[number];

/**
 * ADR-071 §2.4: эффективное состояние MCP-сервера для сессии. Отдаётся API
 * `GET /api/v2/sessions/:id/mcp`; отключённые серверы не исчезают из выдачи.
 */
export interface McpServerEffective {
  name: string;
  level: McpServerLevel;
  enabled: boolean;
  /** Причина отключения (только при `enabled === false`). */
  reason?: McpDisabledReason;
  connected?: boolean;
  origin: McpRegistryOrigin;
  trust: McpRegistryTrust;
  /**
   * PROP-125: источник для UI — локальный инстанс или сервер гибрида.
   * Не путать с `origin` (про реестр записи: instance/project, PROP-146).
   */
  source?: 'local' | 'server';
  /**
   * ADR-071 §2.2/§2.6: транспортный статус для таблицы «MCP» в статистике:
   * `disabled` — выключен в эффективном наборе, `connected`/`error`/`circuit-open`
   * — состояние подключения активного сервера, `disconnected` — сервер ещё ни
   * разу не подключался (соединения MCP живут в памяти и поднимаются лениво, в
   * начале хода; после рестарта инстанса это нормальное состояние, не ошибка).
   */
  status?: 'connected' | 'error' | 'disabled' | 'circuit-open' | 'disconnected';
  /**
   * PROP-125: причина недоступности/деградации сервера (без секретов).
   *
   * Для серверных MCP-серверов гибрида — причина, по которой сервер не
   * работает: backend офлайн, сервер упал или relay не поднялся и клиент
   * деградировал в режим `tools`. Для локальных серверов поле отсутствует —
   * ошибки там не ведутся.
   */
  error?: string;
  /**
   * Описание сервера из конфига/менеджера (`McpManager.getServerDescription`).
   * Необязательно: пустое/отсутствующее описание не отдаётся (UI показывает
   * «Подробности» карточки сервера только когда описание есть).
   */
  description?: string;
  /** ADR-071 §2.5/§2.6: автор записи реестра (null для instance/config-серверов). */
  author?: McpRegistryAuthor | null;
  /**
   * Когда запись добавлена в реестр MCP (ISO). Для instance/config-серверов
   * может отсутствовать (legacy-запись без времени создания).
   */
  createdAt?: string;
  /**
   * Время установления текущего соединения (ISO). Только если сервер реально
   * подключён; при отключении/переподключении обновляется.
   */
  connectedAt?: string;
  /** ADR-071 §2.2/§2.6: имена инструментов сервера (пусто, если не подключён). */
  tools?: string[];
  /** ADR-071 §2.6: суммарные символы JSON-определений тулов сервера. */
  chars?: number;
  /** ADR-071 §2.6: оценка токенов сервера (`ceil(chars / ratio)`). */
  estTokens?: number;
  /** ADR-071 §2.6: chars-per-token, применённый к оценке (4 — без калибровки). */
  ratio?: number;
  /** ADR-071 §2.6: пер-тульные chars/estTokens/ratio + признак admin_disabled. */
  toolDetails?: McpToolDetail[];
}

// --- PROP-125: контракт удалённого MCP (сервер гибрида → локальный core) ---

/**
 * PROP-125: вложение в результате удалённого MCP-вызова (base64, как в
 * протоколе исполнителя 5 — ADR-077).
 */
export interface McpRemoteAttachment {
  mime: string;
  name?: string;
  base64: string;
}

/**
 * PROP-125: описание серверного MCP-сервера для локального клиента.
 *
 * Секреты и URL с креденшелами в выдачу не попадают (ADR-105).
 */
export interface RemoteMcpServerInfo {
  name: string;
  type: 'stdio' | 'sse' | 'http';
  /**
   * Скоуп записи реестра сервера (PROP-146): `instance` — общий сервер
   * инстанса, `project` — запись проекта.
   */
  origin: McpRegistryOrigin;
  trust: McpRegistryTrust;
  /** Системный мастер-флаг (hard-gate): `false` — сервер недоступен нигде. */
  enabled: boolean;
  /** «Включён по умолчанию для новых проектов» (сид `project.mcp`). */
  enabledByDefault: boolean;
  /** Фактический режим доставки в локальные сессии (PROP-125). */
  remoteMode: McpRemoteMode;
  status: 'idle' | 'up' | 'down';
  toolCount: number;
  error?: string;
  instructions?: string;
}

/** PROP-125: описание одного инструмента удалённого MCP-сервера. */
export interface RemoteMcpToolInfo {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** PROP-125: ответ `GET /api/v2/mcp/remote/tools?server=…`. */
export interface RemoteMcpToolsResponse {
  server: string;
  instructions?: string;
  tools: RemoteMcpToolInfo[];
}

/** PROP-125: тело `POST /api/v2/mcp/remote/call`. */
export interface RemoteMcpCallRequest {
  server: string;
  tool: string;
  arguments?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

/**
 * PROP-125: результат удалённого MCP-вызова — тот же шейп, что у протокола
 * исполнителя 5 (`docs/EXECUTION.md`): один формат на два «MCP вне процесса».
 */
export interface RemoteMcpCallResult {
  content: string;
  isError: boolean;
  attachments?: McpRemoteAttachment[];
}

// --- ADR-105 (Ф3): запрет plaintext-секретов в заголовках MCP-коннектора ---

/**
 * Машинно-читаемый код ошибки записи реестра MCP с plaintext-секретом
 * в заголовках (ADR-105 §5, Ф3).
 *
 * HTTP: `400` с `error.code = "MCP_SECRET_HEADER_FORBIDDEN"`.
 */
export const MCP_SECRET_HEADER_ERROR_CODE = 'MCP_SECRET_HEADER_FORBIDDEN';

/**
 * Заголовки, значение которых — **секрет**. В реестре MCP (и в конфиге
 * коннектора) им не место: токен лежит в слое внешних доступов
 * (`ExternalCredential`, ADR-105), а коннектор ссылается на него по id
 * (`auth: { kind: 'credential', credentialId }`).
 *
 * Сравнение — регистронезависимое (HTTP-заголовки нечувствительны к регистру).
 */
export const FORBIDDEN_MCP_SECRET_HEADERS = [
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
] as const;

export type ForbiddenMcpSecretHeader = (typeof FORBIDDEN_MCP_SECRET_HEADERS)[number];

/**
 * Найти запрещённые (секретные) заголовки в словаре `headers`.
 *
 * Возвращает **исходные имена** заголовков (как их записал пользователь) —
 * они уходят в сообщение об ошибке (значения — никогда).
 */
export function findForbiddenMcpSecretHeaders(
  headers: Record<string, string> | undefined | null,
): string[] {
  if (!headers) return [];
  const forbidden = new Set<string>(FORBIDDEN_MCP_SECRET_HEADERS);
  return Object.keys(headers).filter((name) => forbidden.has(name.trim().toLowerCase()));
}

/**
 * Текст ошибки «секретный заголовок в коннекторе» — **единый** для слоя
 * хранилища, HTTP-роутов (core/backend) и probe (ADR-105 §5, Ф3).
 *
 * Значений заголовков в тексте нет — только их имена.
 */
export function mcpSecretHeaderErrorMessage(forbidden: string[]): string {
  return `Заголовки с секретами (${forbidden.join(', ')}) в MCP-коннекторе запрещены — используйте auth.kind='credential' (доступ к внешнему сервису)`;
}

// --- PROP-145: ссылка MCP-коннектора на секрет vault ---
//
// Коннектор не хранит значение: в реестре (`mcp/registry.json`) лежит только
// ссылка `auth: { kind: 'secret', secretId, scope?, projectId? }`, значение
// читается из единого слоя секретов в момент подключения и подставляется в
// **рантайм-конфиг транспорта** (`engine/mcp/client.ts`). Правило — PROP-145
// «Ссылки из потребителей»; прежняя форма `auth.kind='credential'` (ADR-105)
// сохраняется до миграции OAuth в vault.

/** Секрет не найден в указанном скоупе (id неизвестен). */
export const MCP_SECRET_NOT_FOUND = 'MCP_SECRET_NOT_FOUND';

/**
 * Секрет есть, но использовать его нельзя: нет права (`no_grant`), материал
 * отозван (`revoked`) либо истёк (`expired`). Точная причина — в
 * `error.reason` (код решения `canUseSecret`).
 */
export const MCP_SECRET_FORBIDDEN = 'MCP_SECRET_FORBIDDEN';

/**
 * Секрет создан **без значения** (ADR-151): запись в состоянии `pending` ждёт,
 * чтобы человек вписал значение (`POST /secrets/:id/rotate` или UI). До этого
 * подставлять в транспорт нечего — отдельный код, а не `FORBIDDEN`: починка
 * другая (вписать значение, а не выдать право).
 */
export const MCP_SECRET_NOT_INITIALIZED = 'MCP_SECRET_NOT_INITIALIZED';

/**
 * Секрет **отозван** (ADR-151, `revokedAt`): материал сохранён, но использование
 * запрещено. Починка — вернуть запись в строй (`POST /secrets/:id/restore`) или
 * перепривязать коннектор к другой записи.
 */
export const MCP_SECRET_REVOKED = 'MCP_SECRET_REVOKED';

/**
 * Вид секрета не поддерживается коннектором: в шаге 2a PROP-145 подставляются
 * только `token` и `basic`; `oauth2` (перенос OAuth в vault), `dsn`, `pem`,
 * `keypair` и необратимый `hash` — отдельные шаги.
 */
export const MCP_SECRET_KIND_UNSUPPORTED = 'MCP_SECRET_KIND_UNSUPPORTED';

/**
 * Два секрета `config.envSecrets` дают одну и ту же **переменную окружения**
 * (ADR-153, волна C): подставлять нечего — неясно, чьё значение главнее.
 *
 * Возможно только у `kv`-записи: у остальных видов имя переменной задаёт ключ
 * ссылки, а `findMcpEnvSecretViolations` такую коллизию отсекает на записи.
 * У `kv` имена переменных приходят из материала секрета и на момент записи
 * конфига неизвестны — коллизия обнаруживается в момент подключения, поэтому
 * это ошибка подключения (`det`-правило: явные `env` не перекрываются, а
 * коллизия секрет↔секрет — отказ).
 */
export const MCP_SECRET_ENV_CONFLICT = 'MCP_SECRET_ENV_CONFLICT';

/** Ссылка со `scope: 'project'` без `projectId`: непонятно, где искать секрет. */
export const MCP_SECRET_SCOPE_REQUIRED = 'MCP_SECRET_SCOPE_REQUIRED';

/**
 * Скоуп секрета не совпадает со скоупом записи реестра: instance-запись не
 * может использовать проектный секрет (fail-closed, PROP-145 решение 3), а
 * проектная — секрет **чужого** проекта.
 */
export const MCP_SECRET_SCOPE_MISMATCH = 'MCP_SECRET_SCOPE_MISMATCH';

/**
 * Виды секретов, которые коннектор умеет подставить в транспорт на шаге 2a
 * PROP-145: `token` (заголовок из `kindSpec`) и `basic`
 * (`Authorization: Basic base64(login:password)` из материала).
 *
 * Это набор именно для **заголовков** (`auth.kind: 'secret'`): в заголовок
 * кладётся готовая строка аутентификации, поэтому `text`/`kv` там не имеют
 * смысла (ADR-151).
 */
export const MCP_SECRET_SUPPORTED_KINDS = ['token', 'basic'] as const;
export type McpSecretSupportedKind = (typeof MCP_SECRET_SUPPORTED_KINDS)[number];

/** Вид секрета поддержан коннектором (шаг 2a PROP-145). */
export function isMcpSecretSupportedKind(kind: string): kind is McpSecretSupportedKind {
  return (MCP_SECRET_SUPPORTED_KINDS as readonly string[]).includes(kind);
}

/**
 * Виды секретов, допустимые в `config.envSecrets` (переменные окружения
 * stdio-сервера, PROP-145 шаг 3a + ADR-151).
 *
 * Здесь в переменную окружения кладётся **материал как он есть**, поэтому
 * кроме `token`/`basic` допустим документ без собственной структуры — `text`.
 *
 * `kv` (ADR-153, волна C) раскрывается в **несколько** переменных сразу: имена
 * берутся из самого материала (`parseVaultKvValue`), поэтому переменная
 * окружения — каждая пара записи, а ключ ссылки `envSecrets` служит адресом
 * записи (не именем единственной переменной). Ключи `kv` по шаблону
 * (`VAULT_KV_KEY_PATTERN`) — валидные имена переменных окружения, так что
 * отображение всегда возможно. `hash` недопустим всегда (необратим).
 */
export const MCP_ENV_SECRET_SUPPORTED_KINDS = ['token', 'basic', 'text', 'kv'] as const;
export type McpEnvSecretSupportedKind = (typeof MCP_ENV_SECRET_SUPPORTED_KINDS)[number];

/** Вид секрета подставляется в env stdio-сервера. */
export function isMcpEnvSecretSupportedKind(kind: string): kind is McpEnvSecretSupportedKind {
  return (MCP_ENV_SECRET_SUPPORTED_KINDS as readonly string[]).includes(kind);
}

/**
 * Нормализованная ссылка на секрет: `scope` по умолчанию `instance`,
 * `projectId` есть только у проектной ссылки.
 */
export interface McpSecretAuthRef {
  secretId: string;
  scope: 'instance' | 'project';
  projectId: string | null;
}

/**
 * PROP-145 (шаг 3a): **единая** форма ссылки потребителя на секрет vault.
 *
 * Одна форма на два места коннектора — значения в них нет никогда:
 * - `auth.kind: 'secret'` (шаг 2a) — коннектор авторизуется секретом;
 * - `config.envSecrets` (шаг 3a) — переменная окружения `stdio`-сервера берёт
 *   значение из vault, а `config.env` остаётся для **не-секретных** значений.
 *
 * `scope` не задан — `instance`; для `scope: 'project'` `projectId` обязателен.
 * Значение читается только в момент подключения
 * (`engine/mcp/secret-auth.ts`), в реестре и в выдаче API — лишь ссылка
 * (`envSecrets` отдаётся как есть: это не секрет).
 */
export interface McpVaultSecretRef {
  secretId: string;
  scope?: 'instance' | 'project';
  projectId?: string;
}

/**
 * Нормализованная ссылка на секрет — общая для `auth` и `envSecrets`
 * (PROP-145). Отдельное имя оставлено ради читаемости потребителей.
 */
export type McpNormalizedSecretRef = McpSecretAuthRef;

/**
 * Разбор **любой** ссылки на секрет vault (PROP-145 шаг 3a): `auth.kind='secret'`
 * и элемент `config.envSecrets`.
 *
 * `null` — ссылки нет либо `secretId` пуст (схема такое не пропустит, но
 * потребители должны быть fail-closed и без неё).
 */
export function resolveMcpVaultSecretRef(
  ref: { secretId?: unknown; scope?: unknown; projectId?: unknown } | null | undefined,
): McpNormalizedSecretRef | null {
  if (!ref || typeof ref.secretId !== 'string') return null;
  const secretId = ref.secretId.trim();
  if (secretId === '') return null;
  const scope: 'instance' | 'project' = ref.scope === 'project' ? 'project' : 'instance';
  const rawProjectId = typeof ref.projectId === 'string' ? ref.projectId.trim() : '';
  return {
    secretId,
    scope,
    projectId: scope === 'project' && rawProjectId !== '' ? rawProjectId : null,
  };
}

/**
 * Разбор ссылки `auth.kind='secret'` (PROP-145 шаг 2a).
 *
 * Тонкая обёртка над `resolveMcpVaultSecretRef`: форма ссылки одна на `auth` и
 * `envSecrets`, поэтому и разбор один.
 */
export function resolveMcpSecretAuthRef(
  auth: { secretId?: unknown; scope?: unknown; projectId?: unknown } | null | undefined,
): McpSecretAuthRef | null {
  return resolveMcpVaultSecretRef(auth);
}

/** Текст ошибки «вид секрета не поддержан» (значения секрета в тексте нет). */
export function mcpSecretKindUnsupportedMessage(kind: string): string {
  return `Вид секрета «${kind}» не поддерживается MCP-коннектором: `
    + 'в заголовки (auth.kind=secret) подставляются только token и basic; '
    + 'в envSecrets (stdio) допустимы token, basic, text и kv '
    + '(kv раскрывается во все свои ключи; oauth2, keypair, pem и dsn '
    + 'раскрываются в env отдельными шагами PROP-145); '
    + 'hash — нельзя (материал необратим)';
}

/**
 * Текст ошибки «два секрета дают одну переменную окружения» (ADR-153, волна C).
 *
 * В тексте — **имена переменной и записей** (id секретов), значений нет.
 */
export function mcpSecretEnvConflictMessage(
  envKey: string,
  secretIds: readonly string[],
): string {
  return `${MCP_SECRET_ENV_CONFLICT}: переменную окружения «${envKey}» дают сразу `
    + `несколько секретов (${secretIds.join(', ')}) — оставьте её за одной записью `
    + '(ADR-153)';
}

/** Текст ошибки «ссылка на секрет без secretId» (значения секрета в тексте нет). */
export function mcpSecretIdRequiredMessage(): string {
  return 'Ссылка на секрет vault без secretId: укажите id записи (auth.kind=\'secret\'/envSecrets, PROP-145)';
}

/** Текст ошибки «проектная ссылка без проекта» (несёт машинный код). */
export function mcpSecretScopeRequiredMessage(): string {
  return `${MCP_SECRET_SCOPE_REQUIRED}: секрет со скоупом «project» требует projectId (PROP-145)`;
}

/** Текст ошибки «скоуп секрета не совпадает со скоупом записи» (без секретов). */
export function mcpSecretScopeMismatchMessage(): string {
  return 'Скоуп секрета не совпадает со скоупом записи реестра MCP: instance-запись не использует '
    + 'проектный секрет, проектная — секрет чужого проекта (PROP-145)';
}

/** Текст ошибки «секрет не найден» — только id записи, значения нет. */
export function mcpSecretNotFoundMessage(secretId: string): string {
  return `Секрет «${secretId}» не найден в указанном скоупе (PROP-145)`;
}

/**
 * Текст отказа «значение секрета ещё не вписано» (ADR-151): запись создана без
 * значения. Несёт машинный код, значения секрета в тексте нет.
 */
export function mcpSecretNotInitializedMessage(secretId: string): string {
  return `${MCP_SECRET_NOT_INITIALIZED}: секрет «${secretId}» создан без значения — `
    + 'впишите его (POST /api/v2/secrets/:id/rotate) или перепривяжите коннектор (ADR-151)';
}

/**
 * Текст отказа «секрет отозван» (ADR-151): материал есть, но использование
 * запрещено до восстановления записи.
 */
export function mcpSecretRevokedMessage(secretId: string): string {
  return `${MCP_SECRET_REVOKED}: секрет «${secretId}» отозван — `
    + 'верните его в строй (POST /api/v2/secrets/:id/restore) или перепривяжите коннектор (ADR-151)';
}

/**
 * Текст отказа «использовать секрет нельзя»: причина — машинный код решения
 * `canUseSecret` (`no_grant`/`revoked`/`expired`/`hash_not_usable`/
 * `scope_mismatch`). Значения секрета в тексте нет.
 */
export function mcpSecretForbiddenMessage(reason: string): string {
  return `Использовать секрет нельзя (${reason}): нет права, срок истёк либо вид не подходит (PROP-145)`;
}

/**
 * Текст отказа «Authority-слой запретил использование секрета» (PROP-145 фаза
 * 5d, ADR-106). База разрешила, сужение дало `deny` — оператору нужно понять,
 * что дело в политике полномочий, а не в правах на секрет.
 */
export function mcpSecretAuthorityDeniedMessage(): string {
  return 'Authority-слой запретил использование секрета (authority_denied): '
    + 'базовые права есть, но политика полномочий не разрешает это назначение (ADR-106/PROP-145)';
}

/**
 * Текст отказа «требуется подтверждение» (PROP-145 фаза 5d): Authority вернул
 * `ask`. Фактический UI-ask — отдельный шаг, сейчас это отказ с машинным кодом
 * `authority_approval_required`.
 */
export function mcpSecretAuthorityApprovalRequiredMessage(): string {
  return 'Использовать секрет сейчас нельзя: требуется подтверждение — Authority-слой вернул '
    + 'ask (authority_approval_required, ADR-106/PROP-145)';
}

// --- PROP-145 (шаг 3a): `config.envSecrets` — переменные окружения из vault ---
//
// `config.env` stdio-сервера хранит **не-секретные** значения; секреты
// (`GITEA_TOKEN` и т.п.) лежат в vault, а в реестре — только ссылки
// `envSecrets: { KEY: { secretId, scope?, projectId? } }`. Значения читаются в
// момент подключения (`engine/mcp/secret-auth.ts`), в выдаче API `envSecrets`
// отдаётся как есть (это ссылки, а не значения), а `env` по-прежнему
// маскируется.

/** Ключ есть и в `env`, и в `envSecrets`: непонятно, что подставлять. */
export const MCP_ENV_SECRET_DUPLICATE = 'MCP_ENV_SECRET_DUPLICATE';

/** `envSecrets` у `http`/`sse`: переменные окружения есть только у `stdio`. */
export const MCP_ENV_SECRET_NOT_ALLOWED = 'MCP_ENV_SECRET_NOT_ALLOWED';

/** Пустой `secretId` — ссылка никуда не ведёт (значение взять неоткуда). */
export const MCP_ENV_SECRET_EMPTY = 'MCP_ENV_SECRET_EMPTY';

/** Нарушение правил `envSecrets`: машинный код + текст для оператора. */
export interface McpEnvSecretViolation {
  code: string;
  message: string;
}

/** Текст ошибки «ключ и в `env`, и в `envSecrets`» (значений в тексте нет). */
export function mcpEnvSecretDuplicateMessage(keys: readonly string[]): string {
  return `${MCP_ENV_SECRET_DUPLICATE}: ключи (${keys.join(', ')}) заданы и в env, и в envSecrets: `
    + 'оставьте значение в чём-то одном — секрет в vault (envSecrets), обычное значение в env (PROP-145)';
}

/** Текст ошибки «envSecrets только для stdio» (значений в тексте нет). */
export function mcpEnvSecretNotAllowedMessage(type: string): string {
  return `${MCP_ENV_SECRET_NOT_ALLOWED}: envSecrets допустим только для stdio-сервера `
    + `(передан type=${type || 'unknown'}): у http/sse переменных окружения нет — `
    + 'используйте auth.kind=\'secret\' (PROP-145)';
}

/** Текст ошибки «пустой secretId в envSecrets» (значений в тексте нет). */
export function mcpEnvSecretEmptyMessage(keys: readonly string[]): string {
  return `${MCP_ENV_SECRET_EMPTY}: в envSecrets у ключей (${keys.join(', ')}) пустой secretId — `
    + 'ссылка на секрет не задана (PROP-145)';
}

/**
 * Проверка правил `config.envSecrets` (PROP-145 шаг 3a).
 *
 * - `envSecrets` у `http`/`sse` — `MCP_ENV_SECRET_NOT_ALLOWED`;
 * - ключ есть и в `env`, и в `envSecrets` — `MCP_ENV_SECRET_DUPLICATE`;
 * - пустой `secretId` — `MCP_ENV_SECRET_EMPTY`.
 *
 * Побочных эффектов нет; значения секретов здесь не участвуют вообще.
 */
export function findMcpEnvSecretViolations(
  config: {
    type?: unknown;
    env?: Record<string, string> | undefined;
    envSecrets?: Record<string, McpVaultSecretRef> | undefined;
  } | null | undefined,
): McpEnvSecretViolation[] {
  const envSecrets = config?.envSecrets;
  if (!envSecrets || typeof envSecrets !== 'object') return [];
  const keys = Object.keys(envSecrets);
  if (keys.length === 0) return [];

  if (config?.type !== 'stdio') {
    return [
      {
        code: MCP_ENV_SECRET_NOT_ALLOWED,
        message: mcpEnvSecretNotAllowedMessage(String(config?.type ?? '')),
      },
    ];
  }

  const violations: McpEnvSecretViolation[] = [];
  const envKeys = new Set(Object.keys(config?.env ?? {}));
  const duplicates = keys.filter((key) => envKeys.has(key));
  if (duplicates.length > 0) {
    violations.push({
      code: MCP_ENV_SECRET_DUPLICATE,
      message: mcpEnvSecretDuplicateMessage(duplicates),
    });
  }

  const empty = keys.filter((key) => resolveMcpVaultSecretRef(envSecrets[key]) === null);
  if (empty.length > 0) {
    violations.push({ code: MCP_ENV_SECRET_EMPTY, message: mcpEnvSecretEmptyMessage(empty) });
  }
  return violations;
}

/**
 * Нормализованные ссылки `envSecrets` — пары «имя переменной окружения → ссылка».
 *
 * Ссылки с пустым `secretId` пропускаются (их отсекает схема конфига; для
 * потребителя «ссылки нет» = fail-closed, а не подстановка пустого значения).
 */
export function resolveMcpEnvSecretRefs(
  envSecrets: Record<string, McpVaultSecretRef> | null | undefined,
): Array<{ key: string; ref: McpNormalizedSecretRef }> {
  if (!envSecrets || typeof envSecrets !== 'object') return [];
  const resolved: Array<{ key: string; ref: McpNormalizedSecretRef }> = [];
  for (const key of Object.keys(envSecrets)) {
    const ref = resolveMcpVaultSecretRef(envSecrets[key]);
    if (ref) resolved.push({ key, ref });
  }
  return resolved;
}

// --- ADR-105: маскирование секретов `config.env` в выдаче API ---

/**
 * Маска значения секрета в выдаче MCP-конфига (`config.env`).
 *
 * Через API значения `env` не отдаются никогда: в stdio-серверах там лежат
 * токены (`GITEA_TOKEN=…` и т.п.). Секрет реально нужен только транспорту
 * внутри процесса (`McpRegistryStore`/`McpManager`), наружу уходит маска.
 *
 * Round-trip из UI сохраняется: значение, равное маске, при записи означает
 * «оставить как было» (`resolveMcpServerConfigEnvMasks`).
 */
export const MCP_REDACTED_VALUE = '••••••';

/** Значение `env` — маска (`MCP_REDACTED_VALUE`), а не реальный секрет. */
export function isRedactedMcpValue(value: string): boolean {
  return value.trim() === MCP_REDACTED_VALUE;
}

/** `config.env` без привязки к конкретному типу конфига — утилиты маски generic. */
function envOf(config: unknown): Record<string, string> | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const env = (config as { env?: unknown }).env;
  if (!env || typeof env !== 'object') return undefined;
  return env as Record<string, string>;
}

/**
 * Конфиг MCP для выдачи наружу: значения `config.env` заменены маской.
 *
 * Неглубокая копия: ключи `env` и их порядок сохраняются, прочие поля — как
 * есть. `env` отсутствует или пуст — возвращается тот же объект (лишних копий
 * не делаем: подавляющее большинство конфигов секретов не содержит).
 *
 * Тип конфига — дженерик без структурного ограничения: утилита применима и к
 * `McpServerConfig` с его расширениями (`McpRegistryEntry` и т.п.), и к
 * производным DTO без поля `env` — форма возврата сохраняется.
 */
export function redactMcpServerConfigSecrets<C extends object>(config: C): C {
  const env = envOf(config);
  if (!env) return config;
  const keys = Object.keys(env);
  if (keys.length === 0) return config;
  const redacted: Record<string, string> = {};
  for (const key of keys) redacted[key] = MCP_REDACTED_VALUE;
  return { ...config, env: redacted };
}

/**
 * Ключи `config.env`, значение которых — маска (конфиг пришёл из выдачи API).
 *
 * Нужно на записи: создать запись с маской нельзя — реального значения за ней
 * нет.
 */
export function findRedactedMcpEnvKeys(
  config: { env?: Record<string, string> } | undefined | null,
): string[] {
  const env = config?.env;
  if (!env) return [];
  return Object.keys(env).filter((key) => {
    const value = env[key];
    return typeof value === 'string' && isRedactedMcpValue(value);
  });
}

/**
 * Разрешить маски `env` при **обновлении** конфига: маска = «оставить как было».
 *
 * Значение маски заменяется сохранённым значением по тому же ключу — иначе
 * round-trip из UI (форма шлёт конфиг, прочитанный из API, с маской вместо
 * токена) затирал бы реальный секрет. Ключ с маской, которого нет в сохранённом
 * конфиге, — `unknownKeys` (значения неизвестны, писать маску нельзя → 400).
 *
 * Мутаций нет: нет масок — возвращается тот же объект.
 */
export function resolveMcpServerConfigEnvMasks<C extends object>(
  incoming: C,
  previous: { env?: Record<string, string> } | undefined | null,
): { config: C; unknownKeys: string[] } {
  const env = envOf(incoming);
  if (!env) return { config: incoming, unknownKeys: [] };

  const previousEnv = previous?.env;
  const unknownKeys: string[] = [];
  const next: Record<string, string> = {};
  let resolved = false;

  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || !isRedactedMcpValue(value)) {
      next[key] = value as string;
      continue;
    }
    const preserved = previousEnv?.[key];
    if (preserved === undefined) {
      unknownKeys.push(key);
      continue;
    }
    next[key] = preserved;
    resolved = true;
  }

  if (unknownKeys.length > 0) return { config: incoming, unknownKeys };
  if (!resolved) return { config: incoming, unknownKeys: [] };
  return { config: { ...incoming, env: next }, unknownKeys: [] };
}
