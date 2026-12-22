/**
 * Единое правило чтения сессии для тулов диагностики/search — **то же, что у
 * HTTP-границы** (ADR-089, инвариант 16): тонкая обёртка над `isSessionVisible`.
 *
 * Раньше тулы диагностики пускали роль `AUDITOR` к любой сессии (своя проверка
 * `canReadSession` в обработчиках), а HTTP-граница на `:id`-маршрутах `AUDITOR`
 * отказывала (матрица `routes/session-idor-matrix.test.ts`; исключения — только
 * `GET /:id/export` (очищенный) и `GET /:id/secrets` (маски)). Аудит F-1:
 * правило чтения сессии должно быть **одно** — без глобального доступа
 * `AUDITOR` к чужим сессиям.
 *
 * Правило (порядок проверок — в `isSessionVisible`):
 * - `elevated` — сквозной обзор: `ADMIN`/`LEAD` (`viewer.elevated`) и локальный
 *   владелец standalone (`isInstanceAdmin`) → видит любую сессию;
 * - владелец сессии (`ownerId ?? userId`) → видит свою;
 * - сессия без владельца → видит (паритет с legacy `canAccessSession`);
 * - `localOwnerResolver` (standalone-нормализация legacy-владельца) — если задан;
 * - участник проекта сессии с правом чтения (`resolveProjectAccess(...).read`:
 *   `VIEWER`/`EDITOR`/`OWNER`, грант по группе, режим «всем пользователям») →
 *   видит;
 * - иначе — не видит.
 *
 * `AUDITOR` — **не** elevated: чужие сессии закрыты (как и на HTTP; для аудита
 * есть `/api/v2/audit*`, `GET /:id/export` (очищенный) и `GET /:id/secrets`
 * (маски)).
 */
import type { Project, Session, ToolContext } from '@itphx/synth-shared';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import { isSessionVisible } from '../../server/session-visibility.js';
import type { InstanceRuntimeMeta } from '../instance/meta.js';
import { isInstanceAdmin } from './instance-auth.js';
import type { PrincipalExtra, ProjectViewer } from './project-resolve.js';

/** Поля `extra`, которые читает правило чтения сессии тулов. */
export interface SessionReadExtra extends PrincipalExtra {
  projectStore?: ProjectStoreLike;
  instanceMeta?: InstanceRuntimeMeta;
}

/**
 * Сквозной обзор: `ADMIN`/`LEAD` принципала (`viewer.elevated`) или локальный
 * владелец standalone (`isInstanceAdmin`). `AUDITOR` сюда не входит.
 */
export function isSessionReadElevated(ctx: ToolContext, viewer: ProjectViewer): boolean {
  return isInstanceAdmin(ctx) || viewer.elevated;
}

/**
 * Можно ли вызывающему прочитать сессию (fail-closed): правило HTTP-границы
 * (`isSessionVisible`) с `elevated` = `isInstanceAdmin(ctx) || viewer.elevated`.
 *
 * `projectCache` — необязательный кэш загрузки проектов на один вызов тула
 * (списки: проект читается один раз на несколько сессий).
 */
export async function canReadSession(
  ctx: ToolContext,
  session: Session,
  viewer: ProjectViewer,
  projectCache?: Map<string, Project | null>,
): Promise<boolean> {
  const extra = (ctx.extra ?? {}) as SessionReadExtra;
  return isSessionVisible(
    session,
    extra.projectStore,
    {
      userId: viewer.userId,
      elevated: isSessionReadElevated(ctx, viewer),
      ...(viewer.groups ? { groups: viewer.groups } : {}),
    },
    projectCache,
  );
}
