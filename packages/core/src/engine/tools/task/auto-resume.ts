/**
 * Автовозобновление саб-агента после исчерпания ретраев (retryable-провал).
 *
 * Проблема (факт из эксплуатации): после `LLM_MAX_ATTEMPTS` неудачных попыток
 * прогон ребёнка умирает — в родителя уходит `<task_result><status>error</status>`,
 * и продолжить можно только руками: человек жмёт «Продолжить» в дочерней сессии
 * (`POST /sessions/:id/recovery/retry` → `orchestrator.startSubagentResume`).
 * История ребёнка durable, поэтому продолжение дешевле нового `task`.
 *
 * Решение: **одна** автоматическая попытка возобновления через тот же путь
 * (`runSubagentResume`, `engine/tools/task-resume.ts`) — без второго цикла и без
 * дублирования логики маркера/итога:
 *
 * 1. гейт — провал `isError` с восстановимой причиной (`retryable`, а без поля —
 *    по типу ошибки через `isLlmErrorRecoverable`);
 * 2. бюджет — тот же, что у boot-recovery (ADR-149): `evaluateRecovery` по
 *    `status.recovery` ребёнка; отказ (`disabled`/`attempts`/`crash_loop`) —
 *    прежнее поведение (ошибка родителю + «Продолжить» у человека);
 * 3. пауза — общая политика `retryDelayMs` (Retry-After провайдера приоритетнее
 *    лестницы), **прерывается** отменой прогона («Стоп»);
 * 4. `recordRecoveryAttempt` — попытка фиксируется в durable-состоянии сессии
 *    (точечная мутация, ADR-144), поэтому `recovery.maxAttempts` — абсолютный
 *    предохранитель и для авто-пути;
 * 5. возобновление — один вызов `runSubagentResume`; итог возвращается
 *    родителю как обычный результат тула (`auto_resumed: 1`). **В историю
 *    родителя записи нет** (ADR-155): resume идёт inline внутри хода, а
 *    `user`-сообщение между `assistant(tool_calls)` и `tool`-результатами рвёт
 *    контракт провайдера (`400` на каждом следующем ходе). Диагностика —
 *    события `subagent.resume.*` и debug-запись в `task-resume.ts`.
 *
 * Циклов внутри нет by design: на **один** терминальный провал — не более одного
 * авто-возобновления. Если возобновление тоже упало — ошибка уходит родителю,
 * дальше решает человек.
 */
import type { Session, ToolResult } from '@itphx/synth-shared';
import { t as sm } from '../../system-messages.js';
import { info, warning } from '../../../logger.js';
import { evaluateRecovery, recordRecoveryAttempt } from '../../../sessions/recovery.js';
import {
  isLlmErrorRecoverable,
  LLM_MAX_ATTEMPTS,
  LLM_RETRY_DELAYS_MS,
  retryDelayMs,
} from '../../llm-error.js';
import {
  runSubagentResume,
  validateSubagentResume,
  type SubagentResumeDeps,
  type SubagentResumeOptions,
  type SubagentResumeResult,
} from '../task-resume.js';
import { sleepAbortable } from './run-cycle.js';
import type { SubagentRetryConfig, TaskExtra } from './types.js';

/**
 * Аддитивное поле результата: сколько авто-возобновлений случилось (`0` — поле
 * не добавляется, формат прежних записей не меняется).
 */
export const AUTO_RESUMED_METADATA_KEY = 'auto_resumed';

/**
 * Прогон ребёнка провалился по **восстановимой** причине (повтор имеет смысл).
 *
 * Порядок: явный флаг `metadata.retryable` (его ставит цикл прогона —
 * `isLlmErrorRecoverable` по объекту ошибки, тексту и типу) → тип ошибки
 * (`metadata.error_type`) через ту же таксономию. Отмена человеком
 * (`stopped_by: 'user'`) и жёсткий сбой без типа — не повод возобновлять.
 */
export function isRetryableSubagentFailure(result: ToolResult): boolean {
  if (result.isError !== true) return false;
  const meta = result.metadata ?? {};
  if (meta.stopped_by === 'user') return false;
  if (meta.retryable === true) return true;
  if (meta.retryable === false) return false;
  // Флага нет (старая запись/жёсткий сбой) — классифицируем по типу ошибки и
  // тексту тем же правилом, что и цикл прогона.
  const errorType = typeof meta.error_type === 'string' ? meta.error_type : undefined;
  if (!errorType) return false;
  return isLlmErrorRecoverable(undefined, result.content, errorType);
}

/** Итог авто-возобновления — результат прогона + признак, что resume был. */
export interface AutoResumeSubagentOptions {
  /** Результат только что завершившегося прогона ребёнка. */
  result: ToolResult;
  /** Описание задачи (идёт в `<summary>` конверта `task_result`). */
  description: string;
  /** Роль саб-агента (в `metadata.subagent_type`). */
  subagentType: string;
  /** Зависимости прогона (резолвер бюджета, менеджер сессий, шина). */
  extra: TaskExtra;
  /**
   * Зависимости resume-пути (`runSubagentResume`). `undefined`/`null` —
   * возобновление недоступно (нет `sessionManager`), поведение прежнее.
   */
  resumeDeps?: SubagentResumeDeps | null;
  /** Retry-конфиг саб-агента: `autoResume: false` выключает автовозобновление. */
  retry?: SubagentRetryConfig;
  /** Сигнал отмены прогона: «Стоп» прерывает и паузу, и resume. */
  abortSignal?: AbortSignal;
  /** Инъекция прогона resume (тесты); по умолчанию — `runSubagentResume`. */
  resume?: (deps: SubagentResumeDeps, options: SubagentResumeOptions) => Promise<SubagentResumeResult>;
  /** Инъекция паузы (тесты); по умолчанию — `sleepAbortable`. */
  sleep?: (ms: number, isAborted: () => boolean) => Promise<boolean>;
}

/**
 * Одна автоматическая попытка возобновления ребёнка после retryable-провала.
 *
 * Возвращает результат для родителя: итог возобновления (успех/ошибка/отмена)
 * либо — без изменений — исходный провал, если гейт/бюджет не пропустили.
 * Исключений не бросает: авто-возобновление не должно ломать ход родителя.
 *
 * В историю родителя ничего не пишется (ADR-155): итог — только результат
 * тула, который записывается штатным парным `tool`-сообщением.
 */
export async function maybeAutoResumeSubagent(
  opts: AutoResumeSubagentOptions,
): Promise<ToolResult> {
  const { result, description, subagentType, extra } = opts;

  // ─── 1. Гейты: провал восстановимый, авто-путь включён и настроен ─────
  if (!isRetryableSubagentFailure(result)) return result;
  const retryCfg = opts.retry ?? extra.retry
    ?? { maxRetries: LLM_MAX_ATTEMPTS, delaysMs: LLM_RETRY_DELAYS_MS };
  if (retryCfg.autoResume === false) return result;
  const getBudget = extra.getRecoveryBudget;
  // Резолвера бюджета нет — авто-возобновление выключено (fail-open на
  // прежнее поведение: ошибка родителю + «Продолжить» у человека).
  if (!getBudget) return result;
  const deps = opts.resumeDeps;
  if (!deps) return result;

  const meta = result.metadata ?? {};
  const childSessionId = typeof meta.child_session_id === 'string' ? meta.child_session_id : undefined;
  if (!childSessionId) return result;

  // ─── 2. Валидация ребёнка и бюджет (тот же, что у boot-recovery) ───────
  let child: Session;
  let parent: Session;
  try {
    const validated = await validateSubagentResume(deps, childSessionId);
    child = validated.child;
    parent = validated.parent;
  } catch (err) {
    // Ребёнок занят/удалён (LOCKED/NOT_FOUND) — возобновлять нечего, поведение
    // прежнее. Ошибка доступа к хранилищу тоже не должна ломать ход родителя.
    info(
      'TASK',
      `автовозобновление ${childSessionId} не начато: ${err instanceof Error ? err.message : String(err)}`,
    );
    return result;
  }

  const decision = evaluateRecovery(child.status.recovery, getBudget());
  if (!decision.allowed) {
    info('TASK', `автовозобновление ${childSessionId} отклонено бюджетом (${decision.reason})`);
    return result;
  }

  // ─── 3. Пауза по общей политике (прерывается отменой) ─────────────────
  const isAborted = () => opts.abortSignal?.aborted === true;
  const attempts = typeof meta.attempts === 'number' ? meta.attempts : 1;
  const errorType = typeof meta.error_type === 'string' ? meta.error_type : undefined;
  const retryAfterMs = typeof meta.retry_after_ms === 'number' ? meta.retry_after_ms : undefined;
  const delay = retryDelayMs({ attempt: attempts, errorType, retryAfterMs });
  const sleep = opts.sleep ?? sleepAbortable;
  if (await sleep(delay, isAborted)) {
    // «Стоп» во время паузы: resume не запускаем, прогон завершён пользователем.
    return stoppedByUserResult({ description, subagentType, childSessionId });
  }

  // ─── 4. Попытка фиксируется ДО запуска (бюджет — абсолютный счётчик) ──
  try {
    await recordRecoveryAttempt(deps.sessionManager, childSessionId);
  } catch (err) {
    warning(
      'TASK',
      `попытка автовозобновления ${childSessionId} не зафиксирована: ${err instanceof Error ? err.message : String(err)}`,
    );
    return result;
  }

  // ─── 5. Возобновление через общий путь (маркер/итог — как у «Продолжить») ─
  const resume = opts.resume ?? runSubagentResume;
  const streamId = `${childSessionId}:auto-resume:${Date.now().toString(36)}`;
  let resumed: SubagentResumeResult;
  try {
    resumed = await resume(deps, {
      child,
      parent,
      streamId,
      // Отмена прогона родителя останавливает и resume (как у «Продолжить»).
      abortSignal: opts.abortSignal ?? new AbortController().signal,
      // Тот же retry-конфиг прогона (попытки/лестница) — resume-цикл не должен
      // расходиться с исходным прогоном.
      retry: retryCfg,
    });
  } catch (err) {
    // Непредвиденный сбой resume: родителю уходит прежняя ошибка прогона.
    warning(
      'TASK',
      `автовозобновление ${childSessionId} сорвалось: ${err instanceof Error ? err.message : String(err)}`,
    );
    return withAutoResumed(result, 1);
  }

  if (resumed.status === 'completed') {
    return autoResumedSuccess({ resumed, description, subagentType, childSessionId });
  }
  if (resumed.status === 'aborted') {
    return withAutoResumed(
      stoppedByUserResult({ description, subagentType, childSessionId }),
      1,
    );
  }
  // Возобновление тоже провалилось: ошибка родителю (дальше решает человек) —
  // но факт авто-попытки виден в `auto_resumed`.
  return withAutoResumed(result, 1);
}

/** Итог успешного авто-возобновления — обычный `task_result` родителю. */
function autoResumedSuccess(opts: {
  resumed: SubagentResumeResult;
  description: string;
  subagentType: string;
  childSessionId: string;
}): ToolResult {
  const { resumed, description, subagentType, childSessionId } = opts;
  const summary = resumed.summary && resumed.summary.trim() !== ''
    ? resumed.summary
    : sm('task.empty_response');
  return {
    content: [
      '<task_result>',
      `<summary>${description}</summary>`,
      `<child_session_id>${childSessionId}</child_session_id>`,
      // Аддитивное поле: прогон был автоматически возобновлён (1 попытка).
      `<${AUTO_RESUMED_METADATA_KEY}>1</${AUTO_RESUMED_METADATA_KEY}>`,
      '',
      summary,
      '</task_result>',
    ].join('\n'),
    metadata: {
      subagent_type: subagentType,
      description,
      child_session_id: childSessionId,
      final_content: summary,
      [AUTO_RESUMED_METADATA_KEY]: 1,
    },
  };
}

/**
 * Исход «остановлено пользователем» (отмена во время паузы или самого resume):
 * конверт того же вида, что у ветки отмены цикла прогона
 * (`run-cycle.ts` → `finishAborted`), — UI и родительская модель видят
 * `stopped_by_user`, а не провал провайдера.
 */
function stoppedByUserResult(opts: {
  description: string;
  subagentType: string;
  childSessionId?: string;
}): ToolResult {
  return {
    content: [
      '<task_result>',
      `<summary>${opts.description}</summary>`,
      '<status>stopped_by_user</status>',
      ...(opts.childSessionId ? [`<child_session_id>${opts.childSessionId}</child_session_id>`] : []),
      sm('task.stopped_before_completion'),
      '</task_result>',
    ].join('\n'),
    metadata: {
      subagent_type: opts.subagentType,
      description: opts.description,
      child_session_id: opts.childSessionId,
      stopped_by: 'user',
      interrupted: true,
    },
  };
}

/**
 * Добавить аддитивное поле `auto_resumed` в результат прогона.
 *
 * `0` — поле не добавляется вовсе (формат прежних записей не меняется).
 * Строка `<auto_resumed>` вставляется в конец конверта `task_result`; если
 * конверта нет (служебный текст) — правится только `metadata`.
 */
export function withAutoResumed(result: ToolResult, count: number): ToolResult {
  if (count <= 0) return result;
  const content = result.content.includes('</task_result>')
    ? result.content.replace(
      '</task_result>',
      `<${AUTO_RESUMED_METADATA_KEY}>${count}</${AUTO_RESUMED_METADATA_KEY}>\n</task_result>`,
    )
    : result.content;
  return {
    ...result,
    content,
    metadata: { ...(result.metadata ?? {}), [AUTO_RESUMED_METADATA_KEY]: count },
  };
}
