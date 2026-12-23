/**
 * Шаги правки сессии (`PATCH /:id`), вынесенные из обработчика (ADR-095,
 * объект 2 — шаг S14): «архив — read-only, кроме переноса» (PROP-154),
 * проверка проекта-цели переноса (инвариант 32, ADR-142), каталоги и потолки
 * профилей (PROP-135/ADR-135), пересчёт кэша занятости контекста
 * (ADR-119/ADR-148) и журнал allow-правил (инвариант 34). Здесь же разбор
 * согласия на перенос и резолв привязки к worktree (ADR-114).
 *
 * Вынесены **без изменения поведения**: у каждого шага явные входы и один
 * результат (`Response | null` — отказ HTTP, значение — вычисление, `void` —
 * побочная запись), тела перенесены посимвольно, а обработчик остаётся
 * последовательностью шагов, а не полотном на семьсот строк.
 */
import type { Context } from 'hono';
import type { Session, SessionSettings, SessionUpdateRequest, SessionWorktree } from '@itphx/synth-shared';
import type { ChatOrchestrator, ContextOptimizer } from '../../index.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { ExecutionProfileCatalog } from '../../execution/profile-binding.js';
import type { SessionMoveConsent } from '../../sessions/move-service.js';
import type { WorktreeService } from '../../engine/worktree/service.js';
// P3.2: окно модели и его источник для пересчёта кэша занятости контекста.
import { resolveContextWindowInfo } from '../../engine/context/context-fit.js';
import { recordPermissionAudit } from '../../engine/permission/permission-audit.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import { resolveAgentRoleAlias } from '../../engine/agents/migrations.js';
import { LOCAL_USER_ID } from './sessions-common.js';
import type { AddedAllowRule, RevokedAllowRule } from './sessions-permission-rules.js';

/**
 * Источники потолков профилей сессии (ADR-135, аддендум): реестр агентов (по
 * роли сессии, с алиасами прежнего набора ролей) и проект сессии.
 */
export interface SessionProfileCeilingSources {
  orchestrator?: ChatOrchestrator;
  projectStore?: ProjectStoreLike;
}

/**
 * ADR-135 (аддендум): потолки профилей сессии — агент (по роли) ∩ проект.
 *
 * Список, **заданный** областью, — потолок (пустой = «профилей нет»); не
 * заданный — ограничения от области нет. Эффективный потолок — пересечение
 * заданных списков; ни один не задан — потолка нет (`undefined`).
 */
interface SessionProfileCeilings {
  execAllowed?: string[];
  browserAllowed?: string[];
}

/** Пересечение двух списков потолка (`undefined` — ограничения нет). */
function intersectCeilings(
  agent: readonly string[] | undefined,
  project: readonly string[] | undefined,
): string[] | undefined {
  if (agent === undefined && project === undefined) return undefined;
  const base = agent ?? project ?? [];
  const other = agent === undefined ? project : agent;
  if (other === undefined) return [...base];
  return base.filter((name) => other.includes(name));
}

/**
 * Потолки профилей сессии: агент (по `settings.agentRole`, с алиасами прежнего
 * набора ролей) и проект сессии. Недоступные источники (нет реестра/стора,
 * ошибка чтения) — ограничения не добавляют (fail-closed на неизвестном
 * запрете не ломает правку сессии).
 */
async function resolveSessionProfileCeilings(
  session: Session,
  deps: SessionProfileCeilingSources,
): Promise<SessionProfileCeilings> {
  let agentAllowed: string[] | undefined;
  let agentBrowserAllowed: string[] | undefined;
  const registry = deps.orchestrator?.agentRegistry ?? null;
  const role = session.settings.agentRole;
  if (registry && role) {
    const found = registry.get(role)
      ?? (resolveAgentRoleAlias(role) ? registry.get(resolveAgentRoleAlias(role)!) : undefined);
    agentAllowed = found?.allowedProfiles;
    agentBrowserAllowed = found?.allowedBrowserProfiles;
  }
  let projectAllowed: string[] | undefined;
  let projectBrowserAllowed: string[] | undefined;
  if (deps.projectStore && session.projectId) {
    try {
      const project = await deps.projectStore.load(session.projectId);
      projectAllowed = project?.executor?.allowedProfiles;
      projectBrowserAllowed = project?.executor?.allowedBrowserProfiles;
    } catch {
      // Проект недоступен — ограничения проекта не применяются.
    }
  }
  return {
    execAllowed: intersectCeilings(agentAllowed, projectAllowed),
    browserAllowed: intersectCeilings(agentBrowserAllowed, projectBrowserAllowed),
  };
}

/**
 * PROP-141 (Часть D): разбор согласия на последствия переноса сессии.
 *
 * Флаги явные: «согласиться на всё» одним `force` нельзя. Необъектное
 * значение — `'invalid'` (роут отвечает 400), `undefined`/`null` — согласия
 * нет (перенос без согласия блокируется при блокерах).
 */
export function parseMoveConsent(raw: unknown): SessionMoveConsent | 'invalid' | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const value = raw as Record<string, unknown>;
  const result: SessionMoveConsent = {};
  if (value.stop_running !== undefined) {
    if (typeof value.stop_running !== 'boolean') return 'invalid';
    result.stop_running = value.stop_running;
  }
  if (value.cancel_automations !== undefined) {
    if (typeof value.cancel_automations !== 'boolean') return 'invalid';
    result.cancel_automations = value.cancel_automations;
  }
  return result;
}

/**
 * ADR-114 §5.2: резолв записи worktree для привязки сессии.
 *
 * Запись чужого проекта выглядит как отсутствующая (существование не
 * выдаётся). Резолв вынесен из тела PATCH: при переносе проекта запись
 * ищется **до** переноса (проект-цель известен из запроса), иначе неудачная
 * привязка откатила бы уже выполненный перенос.
 */
export const resolveWorktreeBinding = async (
  worktreeService: WorktreeService | undefined,
  projectId: string | undefined,
  worktreeId: string,
): Promise<
  | { binding: SessionWorktree }
  | { error: { status: 400 | 404 | 409; code: string; message: string } }
> => {
  if (!projectId) {
    return {
      error: {
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Привязать worktree можно только сессии с проектом',
      },
    };
  }
  if (!worktreeService) {
    return {
      error: {
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'Привязка к worktree в этом инстансе недоступна',
      },
    };
  }
  const summaries = await worktreeService.list(projectId);
  const found = summaries.find((item) => item.id === worktreeId);
  if (!found) {
    return { error: { status: 404, code: 'WORKTREE_NOT_FOUND', message: 'Worktree не найден' } };
  }
  if (found.exists === false) {
    return {
      error: {
        status: 409,
        code: 'WORKTREE_DIRECTORY_MISSING',
        message: `Каталог worktree не найден: ${found.directory}`,
      },
    };
  }
  return {
    binding: {
      worktreeId: found.id,
      projectId: found.projectId,
      ...(found.repoPath !== undefined ? { repoPath: found.repoPath } : {}),
      directory: found.directory,
      branch: found.branch,
    },
  };
};

/**
 * PROP-154 (Ф1): блокирует ли правку архивной сессии её тело.
 *
 * Архив — read-only; единственное исключение — **перенос** (guard тело не
 * читает, поэтому различает обработчик). Разрешён только перенос: в теле нет
 * ключей, кроме `projectId`/`project_id` (хотя бы один присутствует,
 * значение — в т.ч. `null` = «в проект по умолчанию»). Иначе это правка
 * архивной сессии (`name`/`title`/`mode`/`settings`/`icon`/…) → 409.
 * Проверка по набору ключей, а не по факту «есть projectId»: иначе
 * `{project_id, name}` прошёл бы и переименовал.
 */
export function isArchivedSessionWriteBlocked(
  session: Pick<Session, 'archivedAt'>,
  body: unknown,
): boolean {
  const patchBody = (typeof body === 'object' && body !== null && !Array.isArray(body))
    ? body as Record<string, unknown>
    : {};
  const hasProjectKey = 'projectId' in patchBody || 'project_id' in patchBody;
  const moveOnly = Object.keys(patchBody).every((key) => key === 'projectId' || key === 'project_id');
  return Boolean(session.archivedAt) && (!hasProjectKey || !moveOnly);
}

/**
 * Инвариант 32: проверка проекта-цели переноса `PATCH /:id` (ADR-142).
 *
 * `projectId` — идентификатор чужого ресурса **в теле** запроса: проверка
 * нужна только при **фактической смене** проекта («эхо» текущего `projectId`
 * не должно давать 403 и лишних чтений). Уровень — редактирование целевого
 * проекта (инвариант 21), а перенос **в** архивный проект запрещён
 * (PROP-154 Ф4) — иначе в замороженном проекте появилась бы активная сессия.
 */
export async function ensureSessionProjectTarget(
  c: Context,
  args: {
    session: Session;
    projectParam: string;
    projectStore?: ProjectStoreLike;
    ensureProjectEditAccess: (
      c: Context,
      projectId: string | undefined,
      userId: string,
      checkOpts?: { rejectArchived?: boolean },
    ) => Promise<Response | null>;
    resolveUserId: (c: Context) => string | Promise<string>;
  },
): Promise<Response | null> {
  const { session, projectParam, projectStore, ensureProjectEditAccess, resolveUserId } = args;
  if (!projectStore) {
    return c.json({
      error: { code: 'INTERNAL_ERROR', message: 'Хранилище проектов недоступно' },
    }, 500);
  }
  const existing = await projectStore.load(projectParam);
  if (!existing) {
    return c.json({
      error: { code: 'PROJECT_NOT_FOUND', message: 'Проект не найден' },
    }, 400);
  }
  // F-P1b (security-аудит): `projectId` — идентификатор чужого ресурса в
  // теле запроса; проверка нужна только при **фактической смене** проекта
  // ("эхо" текущего `projectId` в теле не должно давать 403 и лишних
  // чтений). Уровень — редактирование целевого проекта (инвариант 21).
  if (projectParam !== session.projectId) {
    // PROP-154 (Ф4): перенос **в** архивный проект запрещён — иначе
    // в замороженном проекте появилась бы активная сессия (каскад
    // архивации гасит все его сессии, а эта попала бы после каскада).
    // Проверка — по цели: перенос **из** архивного проекта в активный
    // остаётся разрешённым (whitelist ADR-154).
    const targetProjectDenied = await ensureProjectEditAccess(
      c,
      typeof projectParam === 'string' ? projectParam : undefined,
      await resolveUserId(c),
      { rejectArchived: true },
    );
    if (targetProjectDenied) return targetProjectDenied;
  }
  return null;
}

/** Входные данные шага профилей: каталоги и потолки областей. */
export interface SessionProfilePatchDeps extends SessionProfileCeilingSources {
  executionProfileCatalog?: ExecutionProfileCatalog;
  browserProfileCatalog?: ExecutionProfileCatalog;
}

/**
 * PROP-135 Ф6a/ADR-135: профили сессии — каталог исполнения, каталог
 * браузерных профилей и потолки областей (агент ∩ проект).
 *
 * Каталога нет (inline/instance-пул/тесты) — проверка существования
 * пропускается; пустая строка — явный сброс (ключ снимается, binding возьмёт
 * профиль агента/проекта/инстанса). Потолок задан (в т.ч. пустой — «профилей
 * нет») — профиль обязан в него входить (fail-closed). Сброс делает **тот же
 * объект** настроек, что пришёл в обработчик (`settings`): иначе downstream-
 * мутация сохранила бы снятый ключ.
 */
export async function applySessionProfilePatch(
  c: Context,
  args: {
    session: Session;
    settings: SessionUpdateRequest['settings'];
    deps: SessionProfilePatchDeps;
  },
): Promise<Response | null> {
  const { session, settings, deps } = args;
  if (settings === undefined) return null;
  // PROP-135 Ф6a: профиль исполнения сессии должен существовать в каталоге
  // (`execution.remote.profiles`). Каталога нет (inline/instance-пул/тесты) —
  // проверка пропускается, значение сохраняется как раньше. Пустая строка —
  // явный сброс (роутер возьмёт профиль агента/проекта/инстанса).
  const requestedExecutorProfile = settings?.executorProfile;
  if (requestedExecutorProfile !== undefined) {
    const profile = requestedExecutorProfile.trim();
    if (profile === '') {
      // Явный сброс (`executorProfile: ""`): ключ не сохраняем — binding
      // возьмёт профиль агента/проекта/инстанса.
      settings.executorProfile = undefined;
    } else {
      const catalog = deps.executionProfileCatalog;
      if (catalog && catalog.profiles.length > 0 && !catalog.profiles.includes(profile)) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Неизвестный профиль исполнения: "${profile}". Доступные: ${catalog.profiles.join(', ')}`,
          },
        }, 400);
      }
    }
  }

  // PROP-135 (браузерный контур): браузерный профиль сессии — отдельный
  // каталог. Пустая строка — явный сброс (наследование агент→проект→инстанс).
  const requestedBrowserProfile = settings?.browserProfile;
  if (requestedBrowserProfile !== undefined) {
    const profile = requestedBrowserProfile.trim();
    if (profile === '') {
      settings.browserProfile = undefined;
    } else {
      const browserCatalog = deps.browserProfileCatalog;
      if (
        browserCatalog
        && browserCatalog.profiles.length > 0
        && !browserCatalog.profiles.includes(profile)
      ) {
        return c.json({
          error: {
            code: 'VALIDATION_ERROR',
            message: `Профиль браузера не найден: "${profile}". Доступные: ${browserCatalog.profiles.join(', ')}`,
          },
        }, 400);
      }
    }
  }

  // ADR-135 (аддендум): профиль сессии обязан входить в список разрешённых
  // (потолок агента/проекта). Список задан (в том числе пустой) — это потолок;
  // пустой список = «профилей нет» (fail-closed).
  if (
    requestedExecutorProfile !== undefined
    && requestedExecutorProfile.trim() !== ''
    || requestedBrowserProfile !== undefined
    && requestedBrowserProfile.trim() !== ''
  ) {
    const ceilings = await resolveSessionProfileCeilings(session, deps);
    const execProfile = (requestedExecutorProfile ?? '').trim();
    const browserProfile = (requestedBrowserProfile ?? '').trim();
    if (execProfile !== '' && ceilings.execAllowed !== undefined
      && !ceilings.execAllowed.includes(execProfile)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `Профиль исполнения должен входить в список разрешённых: ${execProfile}`,
        },
      }, 400);
    }
    if (browserProfile !== '' && ceilings.browserAllowed !== undefined
      && !ceilings.browserAllowed.includes(browserProfile)) {
      return c.json({
        error: {
          code: 'VALIDATION_ERROR',
          message: `Профиль браузера должен входить в список разрешённых: ${browserProfile}`,
        },
      }, 400);
    }
  }
  return null;
}

/**
 * ADR-071 §2.3: пустая строка в `toolsPolicy`/`mcpPolicy`/`toolsMode` — явный
 * сброс per-session override (сессия наследует глобальную политику/режим).
 * Нормализует `''` → `undefined` до merge и возвращает ключи, которые нужно
 * снять с `session.settings` после слияния: shallow merge сам по себе оставил
 * бы старое значение (и UI зациклил бы автосохранение).
 */
export function normalizeSessionPolicyPatch(
  settings: SessionUpdateRequest['settings'],
): Array<'toolsPolicy' | 'mcpPolicy' | 'toolsMode'> {
  if (settings === undefined) return [];
  const record = settings as unknown as Record<string, unknown>;
  const reset: Array<'toolsPolicy' | 'mcpPolicy' | 'toolsMode'> = [];
  for (const key of ['toolsPolicy', 'mcpPolicy', 'toolsMode'] as const) {
    if (record[key] === '') {
      record[key] = undefined;
      reset.push(key);
    }
  }
  return reset;
}

/**
 * P3.2 × ADR-148 (этап 5): кэш занятости контекста (`contextTokens`/
 * `contextWindow`) при смене модели/провайдера **пересчитывается**, а не
 * удаляется.
 *
 * Зачем: pre-flight приёма сообщения (`POST /:id/prompt` →
 * `orchestrator.checkContextFit`) берёт базу оценки из этого кэша — в роуте
 * `session` это `SessionMeta` без истории, считать `estimatePromptTokens`
 * там нечем. Удаление кэша делало проверку **слепой ровно после смены
 * модели**: pre-flight видел ≈0 токенов и пропускал отправку в историю,
 * которая в новое (меньшее) окно не влезает — тот самый сценарий, ради
 * которого предохранитель и делался («история 500k, новая модель 200k»).
 *
 * Считается **до** мутации: `mutateMeta` строго синхронный, а оценка
 * проходит по всей истории. Настройки слиты (`...session.settings,
 * ...body.settings`): база замера берётся только у сообщения **новой**
 * модели, иначе оценка осталась бы замером прежней.
 *
 * Считается только когда запрос **фактически** меняет пару (сравнение с
 * предварительным чтением — источник «до»; свежее значение под локом
 * перепроверяет мутатор). «Эхо» той же пары историю не читает вовсе.
 *
 * Оптимизатора нет (тесты/альтернативные сборки) — прежнее поведение:
 * кэш удаляется (DTO и pre-flight посчитают своим путём).
 */
export function resolveContextCacheRecompute(args: {
  session: Session;
  settings: Partial<SessionSettings> | undefined;
  contextOptimizer?: ContextOptimizer;
}): { tokens: number; windowTokens: number } | undefined {
  const { session, settings, contextOptimizer } = args;
  const requestedModel = settings?.model;
  const requestedProvider = settings?.provider;
  const modelPairRequested = (requestedModel !== undefined && requestedModel !== session.settings.model)
    || (requestedProvider !== undefined && requestedProvider !== session.settings.provider);
  return modelPairRequested
    && typeof contextOptimizer?.estimatePromptTokens === 'function'
    ? (() => {
      const optimizer = contextOptimizer!;
      const estimateSession: Session = {
        ...session,
        settings: { ...session.settings, ...settings },
      };
      return {
        tokens: optimizer.estimatePromptTokens(estimateSession),
        // Окно — из каталога моделей (как у pre-flight: блокировать можно
        // только по окну из каталога), иначе справочное/`0` (неизвестно).
        windowTokens: resolveContextWindowInfo(optimizer, estimateSession.settings.model).windowTokens,
      };
    })()
    : undefined;
}

/**
 * Инвариант 34: журнал решений `scope:'permission'` — по одной записи на
 * каждое изменение allow-правила (`revoke` — снятие, `allow` — выдача).
 *
 * Best-effort: ошибка порта не ломает PATCH. F-P3: актор — **запросивший**
 * (`resolveUserId`), а не владелец сессии: иначе действие ADMIN'а/участника
 * проекта приписывалось бы владельцу и расследование по журналу было бы
 * бесполезным.
 */
export async function recordSessionAllowRuleAudit(
  c: Context,
  args: {
    sessionId: string;
    revoked: readonly RevokedAllowRule[];
    added: readonly AddedAllowRule[];
    securityAudit?: SecurityAuditRepository;
    resolveUserId: (c: Context) => string | Promise<string>;
  },
): Promise<void> {
  const { sessionId, securityAudit, resolveUserId } = args;
  const revokedRules = args.revoked;
  const addedRules = args.added;
  if (revokedRules.length === 0 && addedRules.length === 0) return;
  if (!securityAudit) return;
  const actor = (await resolveUserId(c)) || LOCAL_USER_ID;
  for (const rule of revokedRules) {
    await recordPermissionAudit(
      { repository: securityAudit },
      {
        action: 'revoke',
        actor,
        before: { sessionId, tool: rule.tool, ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}), action: rule.action },
        after: null,
      },
    );
  }
  for (const rule of addedRules) {
    await recordPermissionAudit(
      { repository: securityAudit },
      {
        action: 'allow',
        actor,
        before: null,
        // `via:'api'` — выдача пришла правкой настроек сессии через API
        // (в отличие от ответа «Разрешить в сессии» в ходе).
        after: {
          sessionId,
          tool: rule.tool,
          ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
          action: rule.action,
          via: 'api',
        },
      },
    );
  }
}
