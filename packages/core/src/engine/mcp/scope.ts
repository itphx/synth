/**
 * ADR-071 §2.4/§2.5 + PROP-146: разрешение эффективного набора MCP-серверов сессии.
 *
 * Модель per-item для **instance-записей** реестра (`scopeId === null`):
 * системный мастер (`systemEnabled`) → проектный hard-gate (`project.enabled`) →
 * сессионный opt-out (`session.disabled`) → сид (`session.defaultOn`, снапшот)
 * или явное включение (`session.enabled`).
 *
 * PROP-146: **проектные записи** реестра (`origin:'project'`, `scopeId` = id
 * проекта) — отдельная ветка. Они принадлежат проекту и видны только сессиям
 * (шагам) **этого** проекта: проектный allow-list к ним не применяется (они и
 * есть проектный уровень), сессионного сида не требуется (доступны по
 * умолчанию), а уважается только сессионный opt-out. Записи **чужого** проекта
 * в набор не попадают вообще — их нет в результате ни с уровнем, ни с причиной.
 *
 * Системный мастер — только реестровое `McpRegistryEntry.enabled`; `config.enabled`
 * в резолвинге не участвует (лишь сид записи реестра при первичном создании).
 *
 * Уровень сервера: instance-запись (и сервер исполнителя) → `system`; проектная
 * запись своего проекта → `project`. Отключённые серверы не исчезают:
 * возвращается решение с причиной (ADR-071 §2.2).
 *
 * Функция чистая (без I/O и McpManager) — её используют и оркестратор, и API.
 */

import type {
  McpDisabledReason,
  McpRegistryOrigin,
  McpServerLevel,
  ProjectMcpSettings,
} from '@itphx/synth-shared';

/** Вход: сервер реестра/конфига с признаками уровня. */
export interface McpScopeServer {
  name: string;
  origin: McpRegistryOrigin;
  /**
   * PROP-146: скоуп записи реестра — `null` у instance-записи, `projectId` у
   * проектной. Управляет **видимостью**: проектная запись видна только в
   * рамках своего проекта. У серверов исполнителя/гибрида (runtime-записи, не
   * реестр) поля нет — они system-level.
   */
  scopeId?: string | null;
  /**
   * Системный мастер-флаг (hard-gate): `false` — недоступен нигде. Источник —
   * только реестровое `McpRegistryEntry.enabled` (`config.enabled` — сид, не гейт).
   */
  systemEnabled: boolean;
  /**
   * ADR-077 (шаг B2): сервер поднят **исполнителем** (runtime-запись, не реестр).
   *
   * Такой сервер — инфраструктура топологии (system-level), а не curated-запись
   * проекта: проектный allow-list (`project.mcp.enabled`) его не отсекает.
   * Остальные гейты действуют как обычно — мастер-флаг, сессионный opt-out,
   * режимы/политики MCP-инструментов (`mcp.policy`, `mcp.tools`).
   */
  executor?: boolean;
}

/**
 * Вход: проект, в рамках которого считается скоуп (PROP-146).
 *
 * Полный `Project` подходит структурно: `id` отбирает проектные записи реестра
 * (`scopeId === id`), `mcp` — проектный allow-list/сид. `null`/`undefined` —
 * сессия без проекта или шаг без проектного контекста: видны только
 * instance-записи (ADR-040).
 */
export interface McpScopeProject {
  /** id проекта — им отбираются проектные записи реестра (PROP-146). */
  id: string;
  /** Настройки проектного MCP-скоупа (`Project.mcp`): allow-list и сид. */
  mcp?: ProjectMcpSettings;
}

/** Вход: сессионные overrides/снапшот. */
export interface McpScopeSession {
  /** Явно включённые серверы (session level). */
  enabled?: string[];
  /** Явные opt-out (включая системные). */
  disabled?: string[];
  /** СНАПШОТ серверов «по умолчанию» (на момент создания сессии). */
  defaultOn?: string[];
}

export interface McpScopeDecision {
  name: string;
  level: McpServerLevel;
  enabled: boolean;
  reason?: McpDisabledReason;
  origin: McpRegistryOrigin;
}

export function resolveMcpScope(
  servers: McpScopeServer[],
  project: McpScopeProject | null | undefined,
  session: McpScopeSession,
): McpScopeDecision[] {
  const sessionEnabled = new Set(session.enabled ?? []);
  const sessionDisabled = new Set(session.disabled ?? []);
  const sessionDefaultOn = new Set(session.defaultOn ?? []);
  // Проект без настроек (`project.mcp` отсутствует) — гейт не задан (legacy,
  // доступно всё). Явные настройки (даже `enabled: []`) — allow-list.
  const projectGate = project?.mcp ? new Set(project.mcp.enabled ?? []) : null;
  const projectId = project?.id ?? null;
  const decisions: McpScopeDecision[] = [];

  for (const server of servers) {
    const { name } = server;
    // ADR-077 (шаг B2): сервер исполнителя — system-level инфраструктура, а не
    // curated-запись проекта (см. тип `McpScopeServer.executor`).
    const isExecutor = server.executor === true;
    // PROP-146: запись реестра, принадлежащая проекту (`origin:'project'`).
    const isProjectEntry = !isExecutor && server.origin !== 'instance';

    if (isProjectEntry) {
      // Видна только сессии/шагу **своего** проекта. Запись чужого проекта не
      // попадает в набор вообще (fail-closed), запись без `scopeId` — битые
      // данные и тоже не видна: «повышать» её до instance молча нельзя.
      if (!projectId || !server.scopeId || server.scopeId !== projectId) continue;
    }

    const systemOn = server.systemEnabled;
    const sessionOff = sessionDisabled.has(name);

    if (isProjectEntry) {
      // PROP-146: проектная запись своего проекта. Проектный allow-list не
      // применяется (запись и есть проектный уровень); сессиям проекта она
      // доступна по умолчанию — явное `session.enabled` не требуется, а
      // сессионный opt-out уважается.
      const enabled = systemOn && !sessionOff;
      const reason: McpDisabledReason | undefined = !systemOn
        ? 'system_disabled'
        : sessionOff
          ? 'session_optout'
          : undefined;
      decisions.push({
        name,
        level: 'project',
        enabled,
        ...(reason ? { reason } : {}),
        origin: server.origin,
      });
      continue;
    }

    // instance-запись и сервер исполнителя — прежняя модель гейтов.
    const projectOn = isExecutor
      ? true
      : projectGate === null
        ? true
        : projectGate.has(name);
    const seedOn = sessionDefaultOn.has(name);
    const sessionOn = sessionEnabled.has(name);
    const enabled = systemOn && projectOn && !sessionOff && (seedOn || sessionOn);

    let reason: McpDisabledReason | undefined;
    if (!enabled) {
      if (!systemOn) reason = 'system_disabled';
      else if (!projectOn) reason = 'project_disabled';
      else if (sessionOff) reason = 'session_optout';
      else reason = 'not_default';
    }

    decisions.push({
      name,
      level: 'system',
      enabled,
      ...(reason ? { reason } : {}),
      origin: server.origin,
    });
  }

  return decisions;
}

/**
 * ADR-071 §2.4: эффективный набор MCP-серверов **проекта** — без сессионного
 * слоя (сессионного снапшота нет: у шага пайплайна нет сессии, ADR-101 §1).
 *
 * Модель per-item та же: системный мастер (`systemEnabled`) → проектный
 * hard-gate (`project.enabled`) → «включён» (проект разрешил сервер). Сессионные
 * `enabled`/`disabled`/`defaultOn` **не участвуют**: проектного скоупа шага
 * достаточно, чтобы решить, какие серверы проекту доступны.
 *
 * PROP-146: проектные записи **этого** проекта доступны без записи в
 * `project.enabled` — они и есть проектный уровень (allow-list остаётся гейтом
 * для instance-записей); записи чужого проекта в набор не попадают. Без
 * проекта видны только instance-записи.
 *
 * Логика не дублируется — считается тем же `resolveMcpScope`:
 * - проектный скоуп задан → сессионным «включением» считается проектный
 *   allow-list (`project.enabled`), сида/`opt-out` сессии нет;
 * - проектного скоупа нет (legacy) → гейт не задан, доступны все
 *   системно-включённые серверы.
 */
export function resolveMcpProjectScope(
  servers: McpScopeServer[],
  project: McpScopeProject | null | undefined,
): McpScopeDecision[] {
  // ADR-077 (шаг B2): серверы исполнителя доступны и без записи в проектном
  // allow-list (они не редактируются пользователем, см. `McpScopeServer.executor`).
  const executorNames = servers.filter((server) => server.executor === true).map((server) => server.name);
  // Проектного MCP-скоупа нет (нет проекта или `project.mcp` не задан) — гейт не
  // задан: доступны все системно-включённые серверы (сессионного слоя у шага нет).
  // Отбор проектных записей по `scopeId` при этом действует и здесь.
  const enabled = project?.mcp
    ? [...(project.mcp.enabled ?? []), ...executorNames]
    : servers.map((server) => server.name);
  return resolveMcpScope(servers, project, { enabled });
}
