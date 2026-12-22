/**
 * HTTP-контур списка сессий — `GET /` (постранично, сводками без истории).
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S11) вместе с `routes/sessions-crud.ts` и отделён
 * от CRUD на шаге S14 (норма размера). Под-фабрика **монтируется внутрь**
 * приложения сессий (`app.route('/', …)`) ровно на месте прежнего блока —
 * порядок регистрации маршрутов не менялся.
 *
 * Поведение дословно прежнее: список **всегда** пагинируется (`limit` 100 по
 * умолчанию, потолок 500; нечисловой `limit`/`offset` → 400), архив скрыт,
 * пока не задан `include_archived` (PROP-154 Ф1), видимость — ADR-089
 * (`resolveElevated`/`resolveMemberProjectIds`, legacy-владелец через
 * `localOwnerResolver`), `project_id=none` — сессии без проекта, гибрид
 * собирает оба мира и **только потом** режет страницу (ADR-042/ADR-123),
 * `main_total` считается по уже прочитанному набору, история в DTO не идёт
 * (ADR-148).
 *
 * Хелперы с единственным потребителем (`filterByProject`, `listPage`,
 * `LIST_SERIALIZE_OPTS`, константы пагинации) живут здесь; счётчики
 * подтверждений — в `sessions-common.ts` (их читает и `GET /:id`).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Session } from '@itphx/synth-shared';
import type { ChatOrchestrator } from '../../index.js';
// Общие помощники постраничной выдачи (`limit`/`offset`/`next_offset`) — один
// контракт на все списки с пагинацией (сессии, проекты, пайплайны).
import { paginate, parseBoundedInt } from '../pagination.js';
import type { SessionManager } from '../../sessions/manager.js';
import { isRemoteRef, mergeItems, toLocalId, toRemote } from '../../remote/aggregate.js';
// Гибридный merge списков: общий порядок миров + нарезка страницы после merge.
import { localEntries, remoteEntries, sortHybridList } from './hybrid-list.js';
import type { HybridListEntry } from './hybrid-list.js';
import { RemoteError } from '../../remote/types.js';
import type { LocalOwnerResolver } from '../local-owner.js';
// PROP-154 (Ф2): per-user настройки UI — источник списка закреплённых сессий
// для `GET /?pinned=true` (порядок списка = порядок отображения).
import type { UserSettingsRepository } from '../../storage/ports/user-settings-repository.js';
// Общий минимум зависимостей под-фабрик группы и счётчики подтверждений
// (их читают список и сводка `GET /:id` — единственные потребители).
import { pendingApprovalCount, pendingApprovalCounts } from './sessions-common.js';
import type { SerializeSessionForReader, SessionRoutesCommonDeps } from './sessions-common.js';

/**
 * Размер страницы списка сессий по умолчанию и максимум.
 * Решение владельца: список сессий **всегда пагинируется** — полный список
 * (тем более с историей) на больших инстансах давал пик heap и OOM.
 */
export const DEFAULT_SESSIONS_LIMIT = 100;
export const MAX_SESSIONS_LIMIT = 500;

/**
 * Значение `?project_id=`, означающее «сессии **без проекта**».
 *
 * Не id проекта и не remote-ref: пустой параметр = «фильтра нет», поэтому
 * для группы «Без проекта» в дереве нужен отдельный маркер (адресная догрузка
 * страниц проекта, а не глобальная страница всех проектов).
 */
export const NO_PROJECT_FILTER = 'none';

/** Зависимости списка сессий (`GET /`). */
export interface SessionListRoutesDeps extends SessionRoutesCommonDeps {
  orchestrator: ChatOrchestrator;
  /** Ответ сессии с очисткой значений секретов по праву раскрытия. */
  serializeForReader: SerializeSessionForReader;
  /** ADR-089: сквозной обзор (ADMIN/LEAD) — `GET /` возвращает все сессии. */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  /** ADR-089: проекты-участия пользователя (видимость проектных сессий). */
  resolveMemberProjectIds?: (c: Context, userId: string) => Promise<string[]> | string[];
  /** ADR-089 (standalone): нормализация legacy-владельца при чтении. */
  localOwnerResolver?: LocalOwnerResolver;
  /**
   * PROP-154 (Ф2): per-user настройки UI. Нужны `GET /?pinned=true` — список
   * закреплённых сессий в порядке `pinnedSessions`. Не задан — пустая страница.
   */
  userSettings?: UserSettingsRepository;
}

/**
 * Список сессий (`GET /`). Монтируется **внутрь** приложения сессий — доступ
 * решает единый prefix-guard (`server/session-access-guard.ts`, инвариант 16).
 */
export function createSessionListRoutes(deps: SessionListRoutesDeps): Hono {
  const app = new Hono();
  const {
    sessionManager,
    orchestrator,
    serializeForReader,
    hasRemoteGetter,
    resolveClient,
    requireAuth,
    scoped,
    resolveUserId,
    resolveElevated,
    resolveMemberProjectIds,
    localOwnerResolver,
    userSettings,
  } = deps;

  /**
   * Ответ списка `GET /`: история сообщений и состояние промпта не отдаются.
   * `listSessions(...)` **всегда лёгкий** (метаданные без истории), а этот DTO
   * не добавляет её обратно. Очередь (`pending_messages`/`pending_count`),
   * статус, `current_stream`, настройки и счётчики сохраняются.
   */
  const LIST_SERIALIZE_OPTS = { includeMessages: false, includePromptStates: false } as const;

  /**
   * Локальная фильтрация списка по project_id. remote-ref (`remote:<uuid>`)
   * фильтровать локально нельзя — его обрабатывает remote-ветка/вызывающая сторона.
   *
   * `project_id=none` — **сессии без проекта**. Отдельное значение нужно потому, что
   * у `GET /sessions?project_id=` нет другого способа выразить «без проекта»
   * (пустой параметр = «фильтра нет»), а дереву сессий нужна **адресная**
   * догрузка каждой группы, включая «Без проекта»: глобальная страница приносила
   * строки всех проектов сразу (растут все группы, текущая получает только
   * попавшее в страницу). `none` — не id проекта, поэтому remote-ref-ветка
   * (`isRemoteRef`) его не перехватывает и `REMOTE_UNAVAILABLE` не возникает.
   */
  const filterByProject = (items: Session[], projectId?: string): Session[] => {
    if (!projectId) return items;
    if (projectId === NO_PROJECT_FILTER) return items.filter((s) => !s.projectId);
    return isRemoteRef(projectId) ? items : items.filter((s) => s.projectId === projectId);
  };

  /**
   * Страница списка сессий: `{sessions, total, main_total, offset, limit, next_offset}`.
   *
   * - `total` — число видимых сессий (после фильтра видимости и `project_id`);
   * - `main_total` — число **основных** (не саб-агентских) сессий в том же
   *   фильтре, **не зависит** от `limit`/`offset`. Считается на сервере, потому
   *   что бейдж группы в дереве не должен зависеть от пагинации: клиент знает
   *   только загруженные страницы, а обещание «Показать ещё N» должно совпадать
   *   с числом реально добавляемых строк. Счёт — по уже прочитанному набору
   *   (`visible`/объединённый гибридный), без дополнительных чтений хранилища;
   * - `next_offset` — курсор следующей страницы (`null`, если страница последняя);
   * - `remote_offline` — аддитивный признак offline-деградации гибрида: удалённая
   *   сторона недоступна, в странице только локальный мир (ADR-123).
   */
  const listPage = <T>(
    sessions: T[],
    total: number,
    mainTotal: number,
    offset: number,
    limit: number,
    nextOffset: number | null,
    options: { remoteOffline?: boolean } = {},
  ) => ({
    sessions,
    total,
    main_total: mainTotal,
    offset,
    limit,
    next_offset: nextOffset,
    ...(options.remoteOffline ? { remote_offline: true } : {}),
  });

  app.get('/', requireAuth, scoped('sessions:read'), async (c) => {
    const projectId = c.req.query('project_id') || undefined;
    // Пагинация списка (решение владельца): страница по умолчанию 100, максимум
    // 500. Нечисловой/отрицательный `limit`/`offset` → 400 (не молча правим).
    const limit = parseBoundedInt(c.req.query('limit'), DEFAULT_SESSIONS_LIMIT, MAX_SESSIONS_LIMIT);
    if (limit === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'limit должен быть целым числом' } }, 400);
    }
    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    if (offset === null) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: 'offset должен быть целым числом' } }, 400);
    }
    const userId = await resolveUserId(c);
    // PROP-154 (Ф1): `include_archived` — список «Архив» показывает архив вместе
    // с активными (`true`/`1`). Без параметра поведение прежнее — архив скрыт
    // (фильтр живёт в `SessionManager.listSessions`, пагинация — после него).
    const includeArchivedRaw = c.req.query('include_archived');
    const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';
    // PROP-154 (Ф2): `pinned=true`/`1` — список закреплённых сессий текущего
    // пользователя в порядке `pinnedSessions` (per-user документ настроек).
    // Нужен дереву: закреплённая сессия могла не попасть в глобальную первую
    // страницу (`limit=100`), и её не было среди первых строк группы.
    const pinnedRaw = c.req.query('pinned');
    const pinnedOnly = pinnedRaw === 'true' || pinnedRaw === '1';
    // Без параметра вызов остаётся прежним (один аргумент): архив скрыт самим
    // `SessionManager.listSessions`.
    const listSessions = (filter: Parameters<SessionManager['listSessions']>[0]) =>
      includeArchived
        ? sessionManager.listSessions(filter, { includeArchived: true })
        : sessionManager.listSessions(filter);
    // ADR-089: видимость списка. elevated (ADMIN/LEAD) — все сессии; иначе свои
    // личные + сессии проектов-участий (командная видимость).
    const elevated = (await resolveElevated?.(c)) ?? false;
    const memberProjectIds = elevated
      ? []
      : (await resolveMemberProjectIds?.(c, userId)) ?? [];
    let sessions: Session[];
    if (elevated) {
      // Список **всегда лёгкий** (метаданные без истории): список не должен
      // загружать `messages` всех сессий (на больших инстансах это OOM).
      sessions = await listSessions({});
    } else {
      // ADR-089 (standalone): legacy-владелец (UUID профиля `local`) трактуется
      // как локальный — иначе такие сессии выпадают из списка `local`.
      const ownerIds = localOwnerResolver
        ? [...(await localOwnerResolver.resolveLocalOwnerIds())]
        : undefined;
      sessions = memberProjectIds.length > 0
        ? await listSessions({ userId, projectIds: memberProjectIds, ownerIds })
        : await listSessions({ userId, ownerIds });
    }

    // Видимость уже применена менеджером; дальше — фильтр проекта.
    const visible = filterByProject(sessions, projectId);

    /**
     * Число **основных** (не саб-агентских) сессий в наборе — поле `main_total`.
     *
     * Считается по уже прочитанному набору (дополнительных чтений хранилища
     * нет) и не зависит от `limit`/`offset`: дерево берёт из него бейдж группы и
     * итог порционной догрузки, а размер страницы к этому счёту отношения не имеет.
     * Саб-агенты в счёт не входят: они живут строками под родителем, а не
     * самостоятельными строками группы.
     */
    const isMainSession = (s: Session): boolean => s.sessionOrigin !== 'subagent';
    const mainCountOf = (items: Session[]): number => items.filter(isMainSession).length;
    /** То же по объединённому гибридному набору (локальные сущности + DTO). */
    const mainCountOfEntries = (entries: HybridListEntry<unknown>[]): number =>
      entries.filter((entry) => (entry.origin === 'local'
        ? (entry.value as Session).sessionOrigin !== 'subagent'
        : (entry.value as Record<string, unknown>).session_origin !== 'subagent')).length;

    // ADR-029: число висящих подтверждений по сессиям — **один раз на запрос**
    // (один проход по реестру ожиданий), не на каждую сессию страницы.
    // Нужно дереву сессий: после перезагрузки страницы живой стор клиента
    // пуст, а метка «ждёт подтверждения прав» должна остаться.
    const pendingCounts = pendingApprovalCounts(orchestrator);
    const serializeLocalPage = (items: Session[]) =>
      Promise.all(
        items.map((s) => serializeForReader(c, s, userId, {
          ...LIST_SERIALIZE_OPTS,
          pendingApprovals: pendingApprovalCount(s, pendingCounts),
        })),
      );

    if (pinnedOnly) {
      // PROP-154 (Ф2): закреплённые сессии — **один запрос** вместо чтения
      // страниц, пока закреплённая не попадёт в загруженное. Порядок ответа =
      // порядок `pinnedSessions` (порядок отображения), а не `updated_at`.
      //
      // Видимость — тот же набор, что у обычного списка (`visible`: свои +
      // проекты-участия либо все для elevated, фильтр `project_id`, архив по
      // `include_archived`). Закреплённые id, которых пользователь не видит,
      // молча выпадают (список закрепа per-user и ресурсы не проверяет).
      //
      // `userSettings` не задан (старая сборка/тесты) — пустая страница, не 500.
      const record = userSettings ? await userSettings.get(userId) : null;
      const pinnedIds = record?.settings.pinnedSessions ?? [];
      if (pinnedIds.length === 0) {
        return c.json(listPage([], 0, 0, 0, 0, null));
      }

      const localById = new Map(visible.map((s) => [s.id, s] as const));
      // Гибрид: удалённая сторона нужна только для id вида `remote:<uuid>`.
      const pinnedRemoteClient = hasRemoteGetter ? resolveClient() : undefined;
      type PinnedEntry =
        | { kind: 'local'; session: Session }
        | { kind: 'remote'; dto: Record<string, unknown> };
      const ordered: PinnedEntry[] = [];
      // Удалённая сторона недоступна (RemoteError) — дальше только локальные.
      let remoteBroken = false;
      // Дедуп защитный: документ настроек нормализуется сервисом, но запись
      // могла быть сделана в обход (repo.put) — дубль id не должен дать дубль строки.
      const seen = new Set<string>();
      for (const id of pinnedIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (isRemoteRef(id)) {
          if (!pinnedRemoteClient || remoteBroken) continue;
          try {
            const remote = (await pinnedRemoteClient.getSession(toLocalId(id))) as Record<string, unknown>;
            if (!remote) continue;
            const dto = toRemote(remote) as Record<string, unknown>;
            // Фильтр проекта — тот же, что у обычного списка (`project_id`).
            if (projectId) {
              const pid = typeof dto.project_id === 'string' ? dto.project_id : undefined;
              const matches = projectId === NO_PROJECT_FILTER ? pid === undefined : pid === projectId;
              if (!matches) continue;
            }
            ordered.push({ kind: 'remote', dto });
          } catch (err) {
            // Недоступность/ошибка удалённой записи не валит запрос: запись
            // пропускается (при RemoteError — только локальные записи).
            if (err instanceof RemoteError) remoteBroken = true;
            console.warn(
              `[hybrid] закреплённая сессия ${id} не прочитана: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          continue;
        }
        const local = localById.get(id);
        if (local) ordered.push({ kind: 'local', session: local });
      }

      const items = await Promise.all(
        ordered.map(async (entry) => (entry.kind === 'local'
          ? serializeForReader(c, entry.session, userId, {
            ...LIST_SERIALIZE_OPTS,
            pendingApprovals: pendingApprovalCount(entry.session, pendingCounts),
          })
          : entry.dto)),
      );
      const mainTotal = ordered.filter((entry) => (entry.kind === 'local'
        ? entry.session.sessionOrigin !== 'subagent'
        : entry.dto.session_origin !== 'subagent')).length;
      return c.json(listPage(items, items.length, mainTotal, 0, items.length, null));
    }

    if (!hasRemoteGetter) {
      // Локальный мир: страница нарезается сразу (сериализуем только страницу).
      const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
      const localDto = await serializeLocalPage(page);
      return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset));
    }

    const remoteClient = resolveClient();

    // Запрос удалённого мира без настроенного гибрида — ошибка, а не локальный список.
    if (projectId && isRemoteRef(projectId) && !remoteClient) {
      return c.json({ error: { code: 'REMOTE_UNAVAILABLE', message: 'Гибридный режим не настроен' } }, 502);
    }

    if (!remoteClient) {
      const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
      const localDto = await serializeLocalPage(page);
      return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset));
    }

    try {
      // Гибрид: список **обоих** миров. Удалённая сторона забирается целиком
      // (обход страниц), merge сортируется по времени записи, и только потом
      // нарезается страница — иначе порядок «новые сверху» ломался бы на
      // границе миров, а курсор `next_offset` нельзя было бы выдать.
      // `none` (сессии без проекта) уходит удалённой стороне как есть: это тот
      // же маркер фильтра, а не id проекта — локального id у него нет.
      const remoteProjectId = projectId && isRemoteRef(projectId) ? toLocalId(projectId) : projectId;
      const remoteAll = await remoteClient.listAllSessions(remoteProjectId);
      // Локальные сессии удалённого проекта не существуют — мир «local» пуст.
      const localList = projectId && isRemoteRef(projectId) ? [] : visible;
      // Фильтр по проекту на клиенте нужен только для remote-ref проекта
      // (удалённая сторона фильтрует сама по локальному id проекта).
      const remoteFilter = projectId && isRemoteRef(projectId) ? { remoteProjectId: projectId } : undefined;
      const entries: HybridListEntry<unknown>[] = [
        ...localEntries(localList),
        ...remoteEntries(mergeItems([], remoteAll.items, remoteFilter)),
      ];
      const sorted = sortHybridList(entries);
      const { page, total, next_offset } = paginate(sorted, offset, limit);
      // `main_total` — по объединённому (локальные + удалённые) набору: бейдж
      // группы не должен зависеть от пагинации ни одного из миров.
      const mainTotal = mainCountOfEntries(sorted);
      // Локальные записи сериализуем только для страницы (история в DTO не идёт).
      // Локальные сессии получают счётчик подтверждений; удалённые — DTO
      // приходит от удалённой стороны (там же считается свой счётчик).
      const items = await Promise.all(
        page.map((entry) => (entry.origin === 'local'
          ? serializeForReader(c, entry.value as Session, userId, {
            ...LIST_SERIALIZE_OPTS,
            pendingApprovals: pendingApprovalCount(entry.value as Session, pendingCounts),
          })
          : entry.value as Record<string, unknown>)),
      );
      // Кап страниц удалённого обхода: список неполон — курсор выдавать нельзя.
      if (remoteAll.truncated) {
        console.warn('[hybrid] удалённый список сессий обрезан капом страниц — next_offset не выдаётся');
        return c.json(listPage(items, total, mainTotal, offset, limit, null));
      }
      return c.json(listPage(items, total, mainTotal, offset, limit, next_offset));
    } catch (err) {
      // Offline-деградация: сервер недоступен — отдаём локальный мир и
      // отмечаем это аддитивным `remote_offline` (UI не должен выглядеть так,
      // будто удалённые сессии пропали).
      if (err instanceof RemoteError) {
        console.warn(`[hybrid] удалённый backend недоступен (${err.code}): ${err.message}`);
        if (projectId && isRemoteRef(projectId)) {
          return c.json(listPage([], 0, 0, offset, limit, null, { remoteOffline: true }));
        }
        const { page, total, next_offset: localNextOffset } = paginate(visible, offset, limit);
        const localDto = await serializeLocalPage(page);
        return c.json(listPage(localDto, total, mainCountOf(visible), offset, limit, localNextOffset, { remoteOffline: true }));
      }
      throw err;
    }
  });

  return app;
}
