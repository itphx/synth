/**
 * Конверт `<task_result>` продолжения дочерней сессии — **один** на все пути.
 *
 * ADR-155 п. 4: итог возобновлённого ребёнка приходит вызывающему
 * tool-результатом (не записью в историю родителя), поэтому формат конверта
 * собирается в одном месте и используется:
 *
 *  - тулом `task({resume_session_id})` — модель просит продолжить ребёнка
 *    (`tool.ts`, `resumeExistingChildSession`);
 *  - доигрыванием открытых `task`-вызовов (`orchestrator.replayOpenTaskCalls` →
 *    шов `turn-repair`): при boot-восстановлении и ручном «Продолжить» итог
 *    ребёнка пишется результатом **того же** `tool_call_id`.
 *
 * Второй копии формата быть не должно: расхождение в разметке (или в наборе
 * метк) ломает разбор у модели и UI-бар саб-агента.
 */
import { t as sm } from '../../system-messages.js';
import type { SubagentResumeResult } from '../task-resume.js';

/** Собранный конверт: текст результата, метаданные и признак ошибки. */
export interface ResumeEnvelope {
  content: string;
  metadata: Record<string, unknown>;
  /** Прогон ребёнка завершился ошибкой — тул-результат считается ошибочным. */
  isError: boolean;
}

/**
 * Конверт итога resume-прогона ребёнка.
 *
 * `summary`/`error` — как у `SubagentResumeResult`, плюс аддитивная метка
 * `<resumed>1</resumed>`: модель и UI видят, что нового прогона не создавали, а
 * продолжили существующую дочернюю сессию.
 */
export function buildResumeEnvelope(opts: {
  /** Описание задачи (у доигрывания неизвестно — пустая строка). */
  description?: string;
  childSessionId: string;
  resumed: SubagentResumeResult;
}): ResumeEnvelope {
  const { childSessionId, resumed } = opts;
  const description = opts.description ?? '';
  const summary = resumed.status === 'completed' && resumed.summary && resumed.summary.trim() !== ''
    ? resumed.summary
    : (resumed.status === 'completed' ? sm('task.empty_response') : '');
  const error = resumed.status === 'failed' ? (resumed.error ?? '') : '';

  const lines = [
    '<task_result>',
    `<summary>${description}</summary>`,
    `<child_session_id>${childSessionId}</child_session_id>`,
    // Аддитивная метка: существующая дочерняя сессия продолжена, новая не создавалась.
    '<resumed>1</resumed>',
  ];
  if (resumed.status === 'aborted') lines.push('<status>stopped_by_user</status>');
  if (resumed.status === 'failed') lines.push('<status>error</status>');
  if (summary !== '') lines.push('', summary);
  if (error !== '') lines.push('', error);
  lines.push('</task_result>');

  return {
    content: lines.join('\n'),
    isError: resumed.status === 'failed',
    metadata: {
      child_session_id: childSessionId,
      description,
      resumed: true,
      resume_status: resumed.status,
      ...(summary !== '' ? { final_content: summary } : {}),
      ...(error !== '' ? { error } : {}),
      ...(resumed.status === 'aborted' ? { stopped_by: 'user' } : {}),
    },
  };
}

/**
 * Конверт **неудавшегося** доигрывания: ребёнок найден, но resume невозможен
 * (занят, провайдер недоступен, ошибка хранилища).
 *
 * Форма — та же разметка `<task_result>`, что у шва `turn-repair`
 * (`taskErrorEnvelope`): разрыв протокола закрывается, а модель видит, что отчёт
 * недоступен и вызов можно повторить (`resumable`).
 */
export function buildResumeFailureEnvelope(opts: {
  childSessionId: string;
  /** Причина (уже локализованный текст ошибки). */
  reason: string;
}): ResumeEnvelope {
  const { childSessionId, reason } = opts;
  return {
    content: [
      '<task_result>',
      `<child_session_id>${childSessionId}</child_session_id>`,
      '<resumed>1</resumed>',
      '<status>error</status>',
      '<resumable>true</resumable>',
      '',
      reason,
      '</task_result>',
    ].join('\n'),
    isError: true,
    metadata: {
      child_session_id: childSessionId,
      resume_failed: true,
    },
  };
}
