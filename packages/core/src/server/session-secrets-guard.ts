// ADR-151 (аудит F-4): привилегия карты обфускации сессии — ОТДЕЛЬНЫЙ guard
// уровня маршрута, а НЕ условие внутри обработчика.
//
// Было: маршрут `GET /api/v2/sessions/:id/secrets` закрывался ролевым гейтом
// (`requirePermission('ADMIN','AUDITOR')`), а раскрытие legacy-значений решал
// query-параметр `?with_secrets=1` в обработчике. Гейт не различал «маски» и
// «значения», поэтому роль `AUDITOR` получала реальные значения любой сессии.
//
// Стало: **две привилегии** (правило — одно, `decideSessionSecretsAccess` в
// `session-secrets.ts`):
//
// - **маски** (состав карты: плейсхолдеры + источник) — владелец сессии,
//   `ADMIN`, `AUDITOR`;
// - **значения** (`with_secrets`) — владелец сессии и `ADMIN`; `AUDITOR`
//   наблюдает, но материал не раскрывает.
//
// `with_secrets` — намерение клиента, а не право: запрос с намерением раскрыть
// без права отклоняется (403), а не «тихо» отдаёт маски — иначе клиент считает,
// что значения у него есть.
//
// Guard резолвит сессию, решает обе привилегии и кладёт решение в контекст
// Hono; обработчик только собирает ответ (`buildSessionSecretsPayload`).
// Проверок доступа в обработчике нет — иначе правило разошлось бы с границей
// (инвариант 16).
//
// Живой сценарий: `GET /api/v2/sessions/:id/secrets` (backend). Core-фабрика
// (standalone/гибрид) решает то же правило через `resolveCanRevealSecrets` +
// `resolveAuditor` — там владелец/политика уже разложены по ролям.

import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import type { Session } from '@itphx/synth-shared';

import {
  decideSessionSecretsAccess,
  wantsSessionSecretValues,
  type SessionSecretsAccess,
} from './session-secrets.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Ключ в контексте Hono, где лежит решение guard'а карты обфускации. */
export const SESSION_SECRETS_CONTEXT_KEY = 'sessionSecretsAccess';

/** Решение guard'а: сессия для ответа + обе привилегии. */
export interface SessionSecretsDecision extends SessionSecretsAccess {
  /** Сессия, карту которой разрешено читать. */
  session: Session;
  /**
   * Отдавать значения в ответе: клиент просил (`?with_secrets=1`/`=true`) **и**
   * право раскрытия есть. Намерение без права до обработчика не доходит (403).
   */
  withSecrets: boolean;
}

/** Локализуемые сообщения guard'а. */
export interface SessionSecretsMessages {
  sessionNotFound: (c: Context) => string;
  forbidden: (c: Context) => string;
}

export interface SessionSecretsGuardOptions {
  /** Имя path-параметра с id сессии (`id` в sessions). */
  param?: string;
  /** Загрузка сессии по id (обычно `sessionManager.getSession`). */
  resolveSession: (id: string) => Promise<Session | null>;
  /** id пользователя запроса (core — `local`; backend — id из AuthKit). */
  resolveUserId: (c: Context) => string | Promise<string>;
  /**
   * Роль администратора инстанса (`ADMIN`). Не задана — роли нет
   * (fail-closed: остаются только владелец и `AUDITOR` для масок).
   */
  isAdmin?: (c: Context) => boolean | Promise<boolean>;
  /** Роль аудита инстанса (`AUDITOR`) — маски без значений. Не задана — роли нет. */
  isAuditor?: (c: Context) => boolean | Promise<boolean>;
  messages: SessionSecretsMessages;
}

/**
 * Guard уровня маршрута для карты обфускации сессии: резолвит сессию, решает
 * обе привилегии и записывает решение в контекст Hono
 * (`SESSION_SECRETS_CONTEXT_KEY`).
 *
 * Доступ к самой сессии (кто её читает) этим guard'ом не решается — на backend его
 * решает маршрут-владелец привилегии; здесь — только карта обфускации.
 */
export function createSessionSecretsGuard(opts: SessionSecretsGuardOptions): Middleware {
  const param = opts.param ?? 'id';
  return createMiddleware(async (c, next) => {
    const id = c.req.param(param);
    if (!id) {
      await next();
      return;
    }
    // Неизвестная сессия — 404 (как у `:id`-маршрутов): существование чужой
    // сессии отдельным кодом не подтверждаем.
    const session = await opts.resolveSession(id);
    if (!session) {
      return c.json(
        { error: { code: 'NOT_FOUND', message: opts.messages.sessionNotFound(c) } },
        404,
      );
    }

    const userId = await opts.resolveUserId(c);
    const owner = session.ownerId ?? session.userId;
    const access = decideSessionSecretsAccess({
      isOwner: !!owner && owner === userId,
      isAdmin: opts.isAdmin ? (await opts.isAdmin(c)) === true : false,
      isAuditor: opts.isAuditor ? (await opts.isAuditor(c)) === true : false,
    });
    if (!access.masks) {
      return c.json({ error: { code: 'FORBIDDEN', message: opts.messages.forbidden(c) } }, 403);
    }

    // Намерение раскрыть без права — отказ (не «тихие маски»): клиент не должен
    // думать, что значения получены.
    const intent = wantsSessionSecretValues(c.req.query('with_secrets'));
    if (intent && !access.reveal) {
      return c.json({ error: { code: 'FORBIDDEN', message: opts.messages.forbidden(c) } }, 403);
    }

    const decision: SessionSecretsDecision = {
      session,
      masks: access.masks,
      reveal: access.reveal,
      withSecrets: intent && access.reveal,
    };
    c.set(SESSION_SECRETS_CONTEXT_KEY as never, decision as never);
    await next();
  });
}

/**
 * Решение guard'а из контекста Hono. `undefined` — guard не отработал (маршрут
 * зарегистрирован без него): вызывающий обязан ответить fail-closed, а не
 * собирать ответ «по умолчанию».
 */
export function getSessionSecretsDecision(c: Context): SessionSecretsDecision | undefined {
  return c.get(SESSION_SECRETS_CONTEXT_KEY as never) as SessionSecretsDecision | undefined;
}
