/**
 * Снимок диагностики сессии: чистые помощники представления (без портов и
 * обращений к ФС) — вынесены из `instance-diagnostics.ts` (ADR-095: размер
 * файла).
 */
import type { Session } from '@itphx/synth-shared';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import { STOP_MESSAGE_TYPE } from '../stop-reason.js';

/** Последняя durable-запись причины остановки хода (ADR-150) — метаданные. */
export function stopReasonOf(session: Session): Record<string, unknown> | null {
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index]!;
    if (message.metadata?.type !== STOP_MESSAGE_TYPE) continue;
    const meta = message.metadata ?? {};
    const str = (key: string): string | undefined =>
      typeof meta[key] === 'string' ? (meta[key] as string) : undefined;
    return {
      reason: str('reason') ?? null,
      stopped_at: str('stopped_at') ?? message.createdAt ?? null,
      ...(str('error_type') !== undefined ? { error_type: str('error_type') } : {}),
      ...(str('finish_reason') !== undefined ? { finish_reason: str('finish_reason') } : {}),
      ...(typeof meta.retryable === 'boolean' ? { retryable: meta.retryable } : {}),
      ...(typeof meta.attempts === 'number' ? { attempts: meta.attempts } : {}),
      turn_id: str('turn_id') ?? null,
    };
  }
  return null;
}

/** Счётчики сообщений истории: всего и по ролям (без текста). */
export function messageCounters(session: Session): { total: number; by_role: Record<string, number> } {
  const byRole: Record<string, number> = {};
  const messages = Array.isArray(session.messages) ? session.messages : [];
  for (const message of messages) {
    const role = String(message.role);
    byRole[role] = (byRole[role] ?? 0) + 1;
  }
  return { total: messages.length, by_role: byRole };
}

/** Краткая запись ожидания подтверждения (без аргументов вызова). */
export function pendingBrief(record: PendingApprovalRecord): Record<string, unknown> {
  return {
    approval_id: record.approvalId,
    tool_name: record.toolName,
    reason: record.reason,
    asked_at: record.askedAt,
    timeout_ms: record.timeoutMs,
    ...(record.trigger?.matchedRule ? { matched_rule: record.trigger.matchedRule } : {}),
    ...(record.trigger?.askKind ? { ask_kind: record.trigger.askKind } : {}),
  };
}

/** Компактный статус сессии (без истории). */
export function statusOf(session: Session): Record<string, unknown> {
  return {
    blocked: session.status?.blocked ?? null,
    cancel_requested: Boolean(session.status?.cancelRequested),
    queue_stopped: Boolean(session.status?.queueStopped),
  };
}
