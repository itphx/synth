/**
 * HTTP-контур вопросов пользователю (`ask_user`) — `GET /:id/questions`,
 * `POST /:id/questions/:qid/answer`, `POST /:id/questions/:qid/cancel`.
 *
 * Вынесен из `routes/sessions.ts` (ADR-095, объект 2 — декомпозиция
 * роут-фабрики сессий, шаг S1). Под-фабрика **монтируется внутрь** приложения
 * сессий (`app.route('/', …)`), поэтому:
 * - пути, коды ответов, scope-гейты и форвард гибрида — дословно прежние;
 * - доступ решает **существующий** prefix-guard сессий
 *   (`server/session-access-guard.ts`), проверок доступа в обработчиках нет
 *   (инвариант 16) — вид доступа `read`/`write` выводится из HTTP-метода.
 *
 * Зависимости переданы явным объектом (`SessionQuestionsRoutesDeps`) — только
 * то, что реально нужно группе: auth-middleware, scope-гейт service-key,
 * гибридный форвард к `remote:`-сессии, сервис вопросов, шов продолжения хода
 * после ответа (ADR-155 аддендум B1) и резолвер userId запроса.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import { questionAnswerSchema, questionCancelSchema } from '@itphx/synth-shared';
import type { QuestionStatus } from '@itphx/synth-shared';
import type { QuestionService } from '../../engine/question/service.js';
import {
  QuestionAlreadySettledError,
  QuestionInvalidAnswerError,
  QuestionNotFoundError,
} from '../../engine/question/types.js';
import { toRemoteRef } from '../../remote/aggregate.js';
import { warning } from '../../logger.js';
import type { ScopeGuardFactory } from '../service-scope.js';
import type { SessionRemoteForward } from './remote-forward.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Зависимости контура вопросов сессии (узкий интерфейс группы роутов). */
export interface SessionQuestionsRoutesDeps {
  /** Auth-middleware фабрики сессий (core и backend — общий контракт). */
  requireAuth: Middleware;
  /** Scope-гейт service-key (`opts.scopeGuard ?? requireScope`, ADR-052). */
  scope: ScopeGuardFactory;
  /** Гибридный форвард к `remote:`-сессии (ADR-042) — общий шов фабрики сессий. */
  forwardRemoteSession: SessionRemoteForward;
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
   * Не задан — вопросы в этой сборке не работают (503).
   */
  questionService?: QuestionService;
  /**
   * ADR-155 (аддендум B1): продолжение хода после ответа на вопрос (вызов
   * только если шов задан; сбой шва не превращает принятый ответ в 500).
   */
  resumeAfterQuestion?: (sessionId: string) => Promise<boolean>;
  /** userId запроса. Core — `local`; backend — `user.id`. */
  resolveUserId: (c: Context) => string | Promise<string>;
}

/**
 * API вопросов пользователю (этап 1 roadmap 0.13). Монтируется **внутрь**
 * приложения сессий (`app.route('/', …)`), чтобы доступ решал единый
 * prefix-guard.
 */
export function createSessionQuestionsRoutes(deps: SessionQuestionsRoutesDeps): Hono {
  const app = new Hono();

  // ===========================================================================
  // Этап 1 roadmap 0.13 (блок 3): вопросы пользователю (`ask_user`).
  //
  // Вопрос — персистентная запись сессии: агент задал вопрос и ждёт ответа.
  // Ответ приходит по `id` вопроса (`POST /:id/questions/:qid/answer`), поэтому
  // маршруты живут внутри фабрики сессий — под тем же prefix-guard'ом доступа
  // (инвариант 16: проверок доступа в обработчиках нет).
  //
  // Вид доступа выводится из HTTP-метода самим guard'ом:
  // - `GET /:id/questions` — **чтение** (владелец сессии, ADMIN/LEAD, участник
  //   проекта с правом чтения);
  // - `POST /:id/questions/:qid/answer|cancel` — **write** (владелец сессии,
  //   ADMIN/LEAD, участник проекта с правом изменения содержимого).
  //
  // Осознанное решение: ответ на вопрос отнесён к write-уровню, хотя сам
  // ответ не меняет проект — это действие **пользователя** в ходе сессии
  // (как `POST /:id/prompt`), поэтому VIEWER-участник проекта не отвечает.
  // ===========================================================================

  /** Статусы вопроса в фильтре `GET /:id/questions`. */
  const QUESTION_STATUSES: readonly QuestionStatus[] = ['pending', 'answered', 'cancelled'];
  /** Дефолтный лимит выборки вопросов. */
  const DEFAULT_QUESTIONS_LIMIT = 50;
  /** Верхняя граница лимита выборки вопросов. */
  const MAX_QUESTIONS_LIMIT = 200;

  /** Ответ 503 — сервис вопросов не подключён (сборка без подсистемы). */
  const questionsUnavailable = (c: Context) =>
    c.json({ error: { code: 'QUESTION_UNAVAILABLE', message: 'Вопросы пользователю недоступны' } }, 503);

  /** Вопрос удалённой сессии: `sessionId`/`session_id` → `remote:` (id вопроса — как есть). */
  const toRemoteQuestion = (question: unknown): unknown => {
    if (!question || typeof question !== 'object' || Array.isArray(question)) return question;
    const out = { ...(question as Record<string, unknown>) };
    if (typeof out.sessionId === 'string') out.sessionId = toRemoteRef(out.sessionId);
    if (typeof out.session_id === 'string') out.session_id = toRemoteRef(out.session_id);
    return out;
  };

  // GET /api/v2/sessions/:id/questions — вопросы сессии.
  app.get('/:id/questions', deps.requireAuth, deps.scope('sessions:read'), async (c) => {
    const id = c.req.param('id');
    const status = c.req.query('status');
    const limitRaw = c.req.query('limit');
    // Гибрид: вопросы и их ожидание живут на стороне сессии; query — как есть
    // (валидацию делает удалённая сторона, локальная проверка ниже не меняется).
    const forwarded = await deps.forwardRemoteSession(
      c, id, (client, localId) => client.listSessionQuestions(localId, {
        ...(status !== undefined ? { status } : {}),
        ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
      }),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return {
          ...dto,
          questions: Array.isArray(dto.questions) ? dto.questions.map(toRemoteQuestion) : [],
        };
      },
    );
    if (forwarded) return forwarded;
    const questionService = deps.questionService;
    if (!questionService) return questionsUnavailable(c);

    if (status !== undefined && !QUESTION_STATUSES.includes(status as QuestionStatus)) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: `Недопустимый status: ${status}` },
      }, 400);
    }
    let limit = DEFAULT_QUESTIONS_LIMIT;
    if (limitRaw !== undefined) {
      const parsedLimit = Number(limitRaw);
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: 'limit должен быть положительным числом' },
        }, 400);
      }
      limit = Math.min(Math.floor(parsedLimit), MAX_QUESTIONS_LIMIT);
    }

    const questions = await questionService.list({
      sessionId: id,
      ...(status ? { status: status as QuestionStatus } : {}),
      limit,
    });
    return c.json({ questions });
  });

  // POST /api/v2/sessions/:id/questions/:qid/answer — ответ пользователя.
  app.post('/:id/questions/:qid/answer', deps.requireAuth, deps.scope('sessions:prompt'), async (c) => {
    const sessionId = c.req.param('id');
    const questionId = c.req.param('qid');
    const body = await c.req.json().catch(() => null);
    // Гибрид: ответ принимает сторона, где ждёт вопрос (до проверки сервиса —
    // иначе удалённая сессия получила бы 503).
    const forwarded = await deps.forwardRemoteSession(
      c, sessionId,
      (client, localId) => client.answerSessionQuestion(localId, questionId, (body ?? {}) as Record<string, unknown>),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, ...(dto.question ? { question: toRemoteQuestion(dto.question) } : {}) };
      },
    );
    if (forwarded) return forwarded;
    const questionService = deps.questionService;
    if (!questionService) return questionsUnavailable(c);

    const parsed = questionAnswerSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'answers должен быть массивом массивов строк' },
      }, 400);
    }

    // Вопрос другой сессии не виден — 404 (не 403: не выдаём факт существования).
    const record = await questionService.get(questionId);
    if (!record || record.sessionId !== sessionId) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
    }

    try {
      const answeredBy = await deps.resolveUserId(c);
      const question = await questionService.answer(questionId, parsed.data.answers, answeredBy);
      // ADR-155 (аддендум B1): ответ сам ход не поднимает — его ждёт только живой
      // waiter. После рестарта ожидание могло быть перевзведено без хода (или не
      // перевзведено вовсе): если процессора нет и вызов `question` в истории
      // всё ещё открыт, поднимаем ход штатным funnel'ом очереди — иначе агент
      // никогда не узнает ответ. Сбой шва не превращает принятый ответ в 500.
      if (deps.resumeAfterQuestion) {
        try {
          await deps.resumeAfterQuestion(sessionId);
        } catch (err) {
          warning(
            'ROUTES',
            `продолжение хода после ответа на вопрос ${questionId} не запущено: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return c.json({ question });
    } catch (err) {
      if (err instanceof QuestionAlreadySettledError) {
        return c.json({
          error: { code: 'CONFLICT', message: 'Вопрос уже закрыт (отвечен или отменён)' },
        }, 409);
      }
      if (err instanceof QuestionInvalidAnswerError) {
        return c.json({
          error: { code: 'VALIDATION_ERROR', message: `Некорректный ответ: ${err.reason}` },
        }, 400);
      }
      if (err instanceof QuestionNotFoundError) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
      }
      throw err;
    }
  });

  // POST /api/v2/sessions/:id/questions/:qid/cancel — отмена вопроса.
  app.post('/:id/questions/:qid/cancel', deps.requireAuth, deps.scope('sessions:prompt'), async (c) => {
    const sessionId = c.req.param('id');
    const questionId = c.req.param('qid');
    const body = await c.req.json().catch(() => ({}));
    // Гибрид: отмена — на стороне сессии (до проверки сервиса).
    const forwarded = await deps.forwardRemoteSession(
      c, sessionId,
      (client, localId) => client.cancelSessionQuestion(localId, questionId, body as Record<string, unknown>),
      (result) => {
        const dto = (result ?? {}) as Record<string, unknown>;
        return { ...dto, ...(dto.question ? { question: toRemoteQuestion(dto.question) } : {}) };
      },
    );
    if (forwarded) return forwarded;
    const questionService = deps.questionService;
    if (!questionService) return questionsUnavailable(c);

    const parsed = questionCancelSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({
        error: { code: 'VALIDATION_ERROR', message: 'reason должен быть строкой' },
      }, 400);
    }

    const record = await questionService.get(questionId);
    if (!record || record.sessionId !== sessionId) {
      return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
    }

    try {
      const question = await questionService.cancel(
        questionId,
        parsed.data.reason ?? 'user',
        await deps.resolveUserId(c),
      );
      return c.json({ question });
    } catch (err) {
      if (err instanceof QuestionAlreadySettledError) {
        return c.json({
          error: { code: 'CONFLICT', message: 'Вопрос уже закрыт (отвечен или отменён)' },
        }, 409);
      }
      if (err instanceof QuestionNotFoundError) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Вопрос не найден' } }, 404);
      }
      throw err;
    }
  });

  return app;
}
