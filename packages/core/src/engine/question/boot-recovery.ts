/**
 * Boot: восстановление вопросов пользователю (ADR-155, аддендум B1).
 *
 * До этого слайса boot снимал **все** открытые вопросы с причиной `interrupted`
 * (`QuestionService.recoverOnStart()` без аргументов): ожидание ответа живёт в
 * памяти процесса и рестарт не переживает. Цена — рестарт во время вопроса
 * убивал сам вопрос: агент продолжал работу без ответа человека.
 *
 * Теперь boot **сначала** планирует восстановление ходов (`planBootRecovery`), и
 * только потом решает судьбу вопросов:
 *
 *  - сессия будет возобновлена (`resume-main` — корень, `replay-by-parent` —
 *    ребёнок, которого доигрывает родитель) → запись остаётся `pending`, а
 *    ожидание **перевзводится** (`QuestionService.rearmPending`): ход встаёт и
 *    ждёт ответа, как будто рестарта не было;
 *  - прочие сессии (архив/удалена/сирота/отказ по бюджету) → прежнее поведение:
 *    вопрос снимается с `interrupted`.
 *
 * Перевзвод — **fire-and-forget**: boot не ждёт ответа человека (ожидание может
 * длиться часами) и не пишет tool-результат сам. Результат в историю пишет
 * начало хода (`repairOpenCallsBeforeTurn` → `createQuestionResolver`): резолвер
 * дождётся исхода уже перевзведённого ожидания (то же обещание) и закроет вызов.
 *
 * Плана нет вовсе (сбой хранилища на этапе планирования) — `plans` пуст, и
 * вызывающий получает ровно прежнее поведение: «снять всё».
 */
import type { BootRecoveryPlan } from '../../sessions/recovery-boot.js';
import type { QuestionService } from './service.js';

/** Предел выборки открытых вопросов при перевзводе (максимум порта). */
const REARM_LIMIT = 1000;

/** Итог восстановления вопросов на старте. */
export interface QuestionBootRecoveryResult {
  /** Снято с причиной `interrupted` (сессии не возобновляются). */
  cancelled: number;
  /** Оставлено `pending` (сессия возобновляется). */
  kept: number;
  /** Перевзведено ожиданий (waiter + повторный `user_question.asked`). */
  rearmed: number;
}

/**
 * Восстановить вопросы на старте инстанса по готовому плану восстановления.
 *
 * Ошибки перевзвода не роняют boot (ожидание можно поднять и позже — резолвером
 * начала хода); ошибка самого `recoverOnStart` пробрасывается вызывающему —
 * boot-контур оборачивает её в best-effort `try/catch`.
 */
export async function recoverQuestionsOnBoot(params: {
  questionService: QuestionService;
  plans: readonly BootRecoveryPlan[];
  /** Диагностика (у boot-контуров — `console.warn`). */
  warn?: (message: string) => void;
}): Promise<QuestionBootRecoveryResult> {
  const warn = params.warn ?? (() => {});
  const { questionService } = params;

  // Возобновляемые сессии: корень (продолжается процессором) и ребёнок, чей
  // вызов доигрывает родитель (ребёнок продолжится по завершении вызова).
  const keep = new Set<string>();
  for (const plan of params.plans) {
    if (plan.action === 'resume-main' || plan.action === 'replay-by-parent') {
      keep.add(plan.sessionId);
    }
  }

  const { cancelled, kept } = await questionService.recoverOnStart({ keepSessionIds: keep });
  if (keep.size === 0) return { cancelled, kept, rearmed: 0 };

  let pending: Awaited<ReturnType<QuestionService['list']>> = [];
  try {
    pending = await questionService.list({ status: 'pending', limit: REARM_LIMIT });
  } catch (err) {
    warn(
      `[questions] перевзвод ожиданий не выполнен (чтение открытых вопросов): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return { cancelled, kept, rearmed: 0 };
  }

  let rearmed = 0;
  for (const record of pending) {
    if (!keep.has(record.sessionId)) continue;
    // Вопрос без привязки к вызову перевзводить не для чего: результат
    // записывается на `tool_call_id`, и без него исход некуда положить.
    if (!record.toolCallId) continue;
    rearmed += 1;
    // Fire-and-forget: ожидание может длиться часами — boot его не держит.
    // Исход заберёт резолвер начала хода (он получит то же обещание).
    void questionService.rearmPending(record.id).catch((err: unknown) => {
      warn(
        `[questions] не удалось перевзвести вопрос ${record.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  return { cancelled, kept, rearmed };
}
