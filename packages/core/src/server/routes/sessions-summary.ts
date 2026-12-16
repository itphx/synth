/**
 * HTTP-контур сводок сессии: `GET /:id/status`, `GET /:id/prompt`,
 * `GET /:id/memory` и `GET /:id/stats`.
 *
 * Вынесен из `routes/sessions-crud.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S13: разделение по нормам размера; до шага S11 жил в
 * `routes/sessions.ts`). Две под-фабрики в одном файле потому, что вместе
 * заметно меньше порога бюджета (`scripts/size-budget.json`, 800), а группы
 * роутов не соседние: между ними стоят монтирования `notes`, `prompt`,
 * `messages` — поэтому в `sessions.ts` каждая монтируется **на своём месте**, и
 * порядок регистрации не менялся.
 *
 * Поведение дословно прежнее:
 * - доступ к сессии решает прежний prefix-guard (инвариант 16) — повторных
 *   проверок в обработчиках нет; проекция service-key
 *   (`checkServiceProjectProjection`, ADR-052) применяется до порта;
 * - сводки — **без истории** (ADR-148): `status` читает метаданные записи
 *   сессии (`getSessionMeta`: `blocked`/очередь) и живой процессор сессии,
 *   `prompt` — состав системного промпта (ADR-070 §2.5), `memory` — только
 *   агрегаты памяти (ADR-107: текстов фактов и чанков в ответе нет);
 * - гибрид форвардится на сторону сессии (ADR-042) общим швом фабрики
 *   `forwardRemoteSession` (`SessionRemoteForward` из `routes/remote-forward.ts`),
 *   id в ответе памяти нормализуются в `remote:` (инвариант 7);
 * - `stats` — usage по агентам/пользователям с рекурсивным usage саб-агентов
 *   (`computeSessionStats`, ADR-070 §2.6); имя автора резолвится тем же
 *   `createResolveAuthorName`, что у приёма сообщения.
 */
import { Hono } from 'hono';
import { createResolveAuthorName } from '@itphx/synth-shared';
import type { ProfileStore } from '@itphx/synth-shared';
import { computeSessionStats } from '../../index.js';
import type { ChatOrchestrator, ContextOptimizer, QueueProcessorManager } from '../../index.js';
import { isRemoteRef, toLocalId, toRemoteSessionMemory } from '../../remote/aggregate.js';
// Инвариант 21/31 (проекция service-key): доступ к проекту сессии — до порта и RBAC.
import { checkServiceProjectProjection } from '../service-scope.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import { pluginMemoryNamespace } from '../../engine/plugins/scoped-memory.js';
import { factScopeOf, factVisibleInProject } from '../../memory/fact-visibility.js';
import { resolveMemoryProvider } from '../../engine/memory/policy.js';
import type { MemoryFactRepository } from '../../storage/ports/memory-fact-repository.js';
import type { MemoryIndexRepository } from '../../storage/ports/memory-index-repository.js';
// Гибридный форвард к `remote:`-сессии — один шов на все группы роутов сессий
// (тип объявлен в `routes/remote-forward.ts`, под-фабрика получает его полем).
import type { SessionRemoteForward } from './remote-forward.js';
// Общий минимум зависимостей под-фабрик группы — только тип (значения не
// берём: цикла «фабрика ↔ под-фабрика» нет).
import type { SessionRoutesCommonDeps } from './sessions-common.js';

/**
 * Размер хвоста истории, в котором ищется `promptMeta.memory` последнего хода
 * (`GET /:id/memory`, ADR-148 этап 4): полная история не читается — метаданные
 * хода всегда в хвосте (последний ход — последние сообщения). Значение ниже
 * потолка порта `getMessagesTail` (`MESSAGES_TAIL_MAX = 1000`).
 */
const MEMORY_LAST_CONTEXT_TAIL = 100;

/** Зависимости сводок сессии (`GET /:id/status|prompt|memory`). */
export interface SessionSummaryRoutesDeps extends SessionRoutesCommonDeps {
  orchestrator: ChatOrchestrator;
  /** Живой процессор сессии (`processor_running` в ответе `GET /:id/status`). */
  queueManager: QueueProcessorManager;
  contextOptimizer?: ContextOptimizer;
  /** ADR-107 / ADR-160: память сессии (вкладка «Память»); не задан — `provider.active:false`. */
  memory?: {
    facts: MemoryFactRepository;
    indexes: MemoryIndexRepository;
    /** ADR-160: активен ли плагин-провайдер памяти с данным именем. */
    isPluginActive: (providerName: string) => boolean;
    /** ADR-160: инстансный дефолт провайдера (`plugins.memory.defaultProvider`). */
    defaultProvider?: string;
  };
  projectStore?: ProjectStoreLike;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
}

/** Зависимости статистики сессии (`GET /:id/stats`). */
export interface SessionStatsRoutesDeps extends SessionRoutesCommonDeps {
  orchestrator: ChatOrchestrator;
  /** Профили (имена авторов в статистике). */
  profilesStore?: ProfileStore;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
}

/**
 * Сводки сессии (`GET /:id/status|prompt|memory`). Монтируется **внутрь**
 * приложения сессий — доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionSummaryRoutes(deps: SessionSummaryRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    orchestrator,
    queueManager,
    messages,
    forwardRemoteSession,
    hasRemoteGetter,
    resolveClient,
    mapRemoteError,
    requireAuth,
    scoped,
  } = deps;

  app.get('/:id/status', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: состояние удалённой сессии (очередь/ход) знает только её backend.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionStatus(localId));
    if (forwarded) return forwarded;
    // ADR-148 этап 2: состояние хода/очереди — атрибуты записи сессии:
    // метаданные с очередью вместо полного документа (история не нужна).
    const session = await sessionManager.getSessionMeta(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const statusDenied = checkServiceProjectProjection(c, session.projectId);
    if (statusDenied) return statusDenied;
    // Доступ к сессии — единственная точка истины: prefix-guard выше. Повторная
    // проверка здесь недопустима (давала разные правила: guard учитывает elevated
    // ADMIN/LEAD, а handler — нет → ложный 403 для LEAD).
    return c.json({
      blocked: !!session.status.blocked,
      pending_count: session.pendingMessages.length,
      processor_running: queueManager.isRunning(session.id),
    });
  });

  // GET /api/v2/sessions/:id/prompt — состав системного промпта (ADR-070 §2.5):
  // манифест источников + состояние промпта активного агента + последний promptMeta.
  app.get('/:id/prompt', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: состав промпта собирается на стороне сессии (её история/модель).
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionPrompt(localId));
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = checkServiceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;
    // Доступ — у prefix-guard (единая точка истины); здесь не дублируем.
    const info = await orchestrator.getPromptInfo(session);
    return c.json(info);
  });

  /**
   * GET /api/v2/sessions/:id/memory — память сессии (ADR-107, вкладка «Память»).
   *
   * Только агрегаты: блоки памяти из **последнего** хода (`promptMeta.memory`),
   * число активных фактов в скоупе и индексы в скоупе. Текстов фактов/чанков
   * нет — доступ к содержимому остаётся у портала (ADMIN).
   *
   * Доступ — у prefix-guard (инвариант 16); здесь не дублируем.
   */
  app.get('/:id/memory', requireAuth, scoped('sessions:read'), async (c) => {
    const memoryId = c.req.param('id');
    // Гибрид (ADR-042): память удалённой сессии живёт на сервере — проксируем
    // запрос целиком (локальных портов памяти у неё нет). id в ответе
    // переписываются в `remote:` (индексы адресуются на сервере).
    if (hasRemoteGetter && isRemoteRef(memoryId)) {
      const remoteClient = resolveClient();
      if (!remoteClient) {
        return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
      }
      try {
        const remote = (await remoteClient.getSessionMemory(toLocalId(memoryId))) as Record<string, unknown>;
        return c.json(toRemoteSessionMemory(remote));
      } catch (err) {
        const mapped = mapRemoteError(c, err);
        if (mapped) return mapped;
        throw err;
      }
    }
    // ADR-148 этап 4: существование и `projectId` — из метаданных записи сессии;
    // история целиком не читается (на длинной сессии это десятки секунд).
    const session = await sessionManager.getSessionMeta(memoryId);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = checkServiceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;

    const memory = deps.memory;
    // ADR-160: политика памяти проекта — `project.memory.provider` →
    // `plugins.memory.defaultProvider` → ничего. Сессия без проекта — дефолт инстанса.
    let project: Awaited<ReturnType<NonNullable<typeof deps.projectStore>['load']>> | null = null;
    if (session.projectId && deps.projectStore) {
      try {
        project = await deps.projectStore.load(session.projectId);
      } catch {
        project = null;
      }
    }
    const resolution = resolveMemoryProvider({
      project: project ?? null,
      defaultProvider: memory?.defaultProvider ?? '',
      registry: { isProvider: (name) => memory?.isPluginActive(name) ?? false },
    });
    const providerName = resolution.provider;
    const providerActive = resolution.active;
    const projectMemory = session.projectId
      ? { provider: project?.memory?.provider ?? null }
      : null;

    // ADR-148 этап 4: полная история не читается — блоки последнего хода ищем в
    // хвосте истории (`getMessagesTail` отдаёт его в порядке истории, старые→новые,
    // поэтому сканируем с конца). Сессии нет/хвост недоступен → `null`.
    const tail = await sessionManager.getMessagesTail(memoryId, MEMORY_LAST_CONTEXT_TAIL);
    const lastContext = (() => {
      if (!tail) return null;
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        const meta = tail[i]?.promptMeta?.memory;
        if (meta) return meta;
      }
      return null;
    })();

    if (!memory || !providerActive || !providerName) {
      return c.json({
        provider: {
          name: providerName,
          active: false,
          readiness: 'unavailable',
          ...(resolution.missing ? { missing: true } : {}),
        },
        scope: { ...(session.projectId ? { projectId: session.projectId } : {}) },
        projectMemory,
        lastContext,
        facts: { active: 0 },
        indexes: {
          total: 0, project: 0, instance: 0, ready: 0, building: 0, failed: 0,
          items: [],
        },
        readiness: 'unavailable',
      });
    }

    const namespace = pluginMemoryNamespace(providerName);
    let activeFacts = 0;
    try {
      const facts = await memory.facts.list({
        namespace,
        status: 'active',
        limit: 1000,
      });
      activeFacts = facts.filter((fact) =>
        session.projectId
          ? factVisibleInProject(fact, session.projectId)
          : factScopeOf(fact) === 'instance',
      ).length;
    } catch {
      // Порт недоступен — показываем 0, но readiness не притворяется healthy.
    }

    /** Индекс в скоупе сессии для вкладки «Память». */
    type SessionMemoryIndexItem = {
      id: string;
      name: string;
      scope: 'project' | 'instance';
      state: string;
      enabled: boolean;
      projectId?: string;
    };
    const items: SessionMemoryIndexItem[] = [];
    try {
      const records = await memory.indexes.listIndexes({ namespace, limit: 1000 });
      for (const index of records) {
        const inScope = index.scope === 'instance'
          || (session.projectId ? index.projectId === session.projectId : index.projectId === undefined);
        if (!inScope) continue;
        items.push({
          id: index.id,
          name: index.name,
          scope: index.scope,
          state: index.state,
          // Инстансный индекс отключить нельзя — он всегда включён.
          enabled: index.scope === 'instance' ? true : index.enabled !== false,
          ...(index.projectId ? { projectId: index.projectId } : {}),
        });
      }
    } catch {
      // см. выше — агрегаты деградируют, ответ остаётся валидным.
    }
    // Детерминированный порядок — по имени, тайбрейкер — id.
    items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    // Агрегаты считаются из `items` (один проход, не два).
    const indexes = {
      total: items.length,
      project: 0,
      instance: 0,
      ready: 0,
      building: 0,
      failed: 0,
      items,
    };
    for (const index of items) {
      if (index.scope === 'instance') indexes.instance += 1;
      else indexes.project += 1;
      if (index.state === 'ready') indexes.ready += 1;
      else if (index.state === 'building') indexes.building += 1;
      else if (index.state === 'failed') indexes.failed += 1;
    }

    const readiness = indexes.failed > 0 ? 'degraded' : 'ready';
    return c.json({
      provider: { name: providerName, active: true, readiness },
      scope: { ...(session.projectId ? { projectId: session.projectId } : {}) },
      projectMemory,
      lastContext,
      facts: { active: activeFacts },
      indexes,
      readiness,
    });
  });
  return app;
}

/**
 * Статистика сессии (`GET /:id/stats`, ADR-070 §2.6). Монтируется **внутрь**
 * приложения сессий — доступ решает единый prefix-guard (инвариант 16).
 */
export function createSessionStatsRoutes(deps: SessionStatsRoutesDeps): Hono {
  const app = new Hono();
  const { sessionManager, orchestrator, messages, forwardRemoteSession, requireAuth, scoped } = deps;
  /**
   * Имя автора сообщения для статистики: тот же резолвер, что у приёма
   * сообщения (`createResolveAuthorName` по стора профилей инстанса).
   */
  const resolveAuthorName = createResolveAuthorName(deps.profilesStore);

  // GET /api/v2/sessions/:id/stats — статистика по агентам/пользователям
  // (ADR-070 §2.6): usage сообщений + рекурсивный usage саб-агентов (tool `task`).
  app.get('/:id/stats', requireAuth, scoped('sessions:read'), async (c) => {
    const id = c.req.param('id');
    // Гибрид: usage считается по истории сессии на её стороне.
    const forwarded = await forwardRemoteSession(c, id, (client, localId) => client.getSessionStats(localId));
    if (forwarded) return forwarded;
    const session = await sessionManager.getSession(id);
    if (!session) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.sessionNotFound(c) } }, 404);
    }
    const accessDenied = checkServiceProjectProjection(c, session.projectId);
    if (accessDenied) return accessDenied;
    // Доступ — у prefix-guard (единая точка истины); здесь не дублируем.
    const stats = await computeSessionStats(session, {
      getSession: (id) => sessionManager.getSession(id),
      getModelPricing: (model) => orchestrator.getModelPricing(model),
      resolveAuthorName,
    });
    return c.json(stats);
  });
  return app;
}
