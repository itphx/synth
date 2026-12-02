/**
 * Автовозобновление саб-агента после исчерпания ретраев (ADR-149, авто-этап).
 *
 * Проверяем контракт модуля `task/auto-resume.ts`:
 *  - retryable-провал + бюджет ok → **одна** авто-попытка через `runSubagentResume`,
 *    итог родителю — успешный (`auto_resumed: 1`), ручное «Продолжить» не нужно;
 *  - бюджет исчерпан / `autoResume: false` / резолвера бюджета нет — прежнее
 *    поведение (ошибка родителю, без resume);
 *  - невосстановимая причина (`auth_error`) — без resume;
 *  - «Стоп» во время паузы — resume не запускается, исход `stopped_by_user`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolResult } from '@itphx/synth-shared';
import type { AgentRegistry } from '../../agents/registry.js';
import { FileStore } from '../../../storage/file-store.js';
import { SessionManager } from '../../../sessions/manager.js';
import { EventBus } from '../../../events/bus.js';
import type { RecoveryBudgetConfig } from '../../../sessions/recovery.js';
import type { SubagentResumeDeps, SubagentResumeOptions, SubagentResumeResult } from '../task-resume.js';
import {
  isRetryableSubagentFailure,
  maybeAutoResumeSubagent,
  withAutoResumed,
  AUTO_RESUMED_METADATA_KEY,
} from './auto-resume.js';
import type { SubagentRetryConfig, TaskExtra } from './types.js';

const BUDGET: RecoveryBudgetConfig = {
  autoResume: true,
  maxAttempts: 3,
  windowMinutes: 60,
  maxRestarts: 5,
};

let tmpDir: string;
let sessionManager: SessionManager;
let parentId: string;
let childId: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'synth-auto-resume-'));
  sessionManager = new SessionManager(new FileStore({ dataDir: tmpDir }));
  const parent = await sessionManager.createSession({ title: 'P' });
  const child = await sessionManager.createSession({
    title: 'C',
    parentId: parent.id,
    sessionOrigin: 'subagent',
  });
  parentId = parent.id;
  childId = child.id;
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

/** Результат провала прогона в том виде, в каком его отдаёт `run-cycle`. */
function failureResult(over: {
  errorType?: string;
  retryable?: boolean;
  attempts?: number;
} = {}): ToolResult {
  const errorType = over.errorType ?? 'server_error';
  const retryable = over.retryable ?? true;
  const attempts = over.attempts ?? 3;
  return {
    content: [
      '<task_result>',
      '<summary>do it</summary>',
      '<status>error</status>',
      `<child_session_id>${childId}</child_session_id>`,
      `<attempts>${attempts}</attempts>`,
      'provider 502 bad gateway',
      '</task_result>',
    ].join('\n'),
    isError: true,
    metadata: {
      subagent_type: 'explore',
      description: 'do it',
      child_session_id: childId,
      error: true,
      attempts,
      max_retries: 3,
      error_type: errorType,
      retryable,
    },
  };
}

function makeAgentRegistry(): AgentRegistry {
  return {
    get: (id: string) => ({ id, agentMode: ['subagent'], capabilities: [] }),
    getSubagents: () => [],
    getToolsForAgent: () => [],
  } as unknown as AgentRegistry;
}

function makeExtra(over: Partial<TaskExtra> = {}): TaskExtra {
  return {
    agentRegistry: makeAgentRegistry(),
    sessionManager,
    ...over,
  } as unknown as TaskExtra;
}

/** Минимальные deps resume-пути: дальше `validateSubagentResume` сессию только читает. */
function makeResumeDeps(): SubagentResumeDeps {
  return {
    sessionManager,
    eventBus: new EventBus(),
    agentRegistry: makeAgentRegistry(),
    getProvider: () => null,
    getWorkingDir: async () => tmpDir,
  } as unknown as SubagentResumeDeps;
}

const RETRY: SubagentRetryConfig = { maxRetries: 3, delaysMs: [0, 0, 0] };

/** Метки бюджета автовосстановления в durable-состоянии ребёнка. */
async function setChildRecovery(attempts: number): Promise<void> {
  await sessionManager.mutateMeta(childId, (meta) => {
    meta.status.recovery = { attempts, attemptsAt: [] };
  });
}

describe('maybeAutoResumeSubagent: бюджет и гейты (ADR-149)', () => {
  it('retryable-провал + бюджет ok → одно авто-возобновление, итог родителю успешный', async () => {
    const calls: Array<{ options: SubagentResumeOptions }> = [];
    const resume = async (
      _deps: SubagentResumeDeps,
      options: SubagentResumeOptions,
    ): Promise<SubagentResumeResult> => {
      calls.push({ options });
      return {
        status: 'completed',
        child_session_id: childId,
        parent_session_id: parentId,
        summary: 'готово: отчёт ребёнка',
      };
    };

    const result = await maybeAutoResumeSubagent({
      result: failureResult(),
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      resume,
      // Пауза не должна тормозить тест: фиксируем её длительность.
      sleep: async () => false,
    });

    // Ровно одна авто-попытка — без циклов.
    expect(calls).toHaveLength(1);
    expect(result.isError).toBeFalsy();
    expect(result.metadata?.[AUTO_RESUMED_METADATA_KEY]).toBe(1);
    expect(result.content).toContain('<auto_resumed>1</auto_resumed>');
    expect(result.content).toContain('готово: отчёт ребёнка');
    expect(result.content).toContain(`<child_session_id>${childId}</child_session_id>`);

    // Попытка зафиксирована в durable-состоянии ребёнка (бюджет — источник истины).
    const child = await sessionManager.getSession(childId);
    expect(child?.status.recovery?.attempts).toBe(1);
  });

  it('бюджет исчерпан (attempts >= maxAttempts) → прежняя ошибка, resume не запускается', async () => {
    await setChildRecovery(BUDGET.maxAttempts);
    const failure = failureResult();
    let resumeCalls = 0;

    const result = await maybeAutoResumeSubagent({
      result: failure,
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      resume: async () => {
        resumeCalls += 1;
        return { status: 'completed', child_session_id: childId, parent_session_id: parentId };
      },
      sleep: async () => false,
    });

    expect(resumeCalls).toBe(0);
    expect(result).toBe(failure);
    expect(result.metadata?.[AUTO_RESUMED_METADATA_KEY]).toBeUndefined();
  });

  it('autoResume: false → resume не запускается', async () => {
    let resumeCalls = 0;
    const failure = failureResult();

    const result = await maybeAutoResumeSubagent({
      result: failure,
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: { ...RETRY, autoResume: false },
      resume: async () => {
        resumeCalls += 1;
        return { status: 'completed', child_session_id: childId, parent_session_id: parentId };
      },
      sleep: async () => false,
    });

    expect(resumeCalls).toBe(0);
    expect(result).toBe(failure);
  });

  it('невосстановимая причина (auth_error) → resume не запускается', async () => {
    let resumeCalls = 0;
    const failure = failureResult({ errorType: 'auth_error', retryable: false });

    const result = await maybeAutoResumeSubagent({
      result: failure,
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      resume: async () => {
        resumeCalls += 1;
        return { status: 'completed', child_session_id: childId, parent_session_id: parentId };
      },
      sleep: async () => false,
    });

    expect(resumeCalls).toBe(0);
    expect(result).toBe(failure);
  });

  it('«Стоп» во время паузы → resume не запускается, исход stopped_by_user', async () => {
    const abort = new AbortController();
    let resumeCalls = 0;

    // Отмена пришла до начала паузы: настоящий `sleepAbortable` вернёт `true`
    // сразу (проверка сигнала — первым шагом).
    abort.abort();

    const result = await maybeAutoResumeSubagent({
      result: failureResult(),
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      abortSignal: abort.signal,
      resume: async () => {
        resumeCalls += 1;
        return { status: 'completed', child_session_id: childId, parent_session_id: parentId };
      },
    });

    expect(resumeCalls).toBe(0);
    expect(result.metadata?.stopped_by).toBe('user');
    expect(result.content).toContain('<status>stopped_by_user</status>');
    expect(result.isError).toBeFalsy();
    // Бюджет не тратится: resume не начинался.
    const child = await sessionManager.getSession(childId);
    expect(child?.status.recovery?.attempts ?? 0).toBe(0);
  });

  it('резолвер бюджета не передан → авто-возобновление выключено', async () => {
    let resumeCalls = 0;
    const failure = failureResult();

    const result = await maybeAutoResumeSubagent({
      result: failure,
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra(),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      resume: async () => {
        resumeCalls += 1;
        return { status: 'completed', child_session_id: childId, parent_session_id: parentId };
      },
      sleep: async () => false,
    });

    expect(resumeCalls).toBe(0);
    expect(result).toBe(failure);
  });

  it('возобновление тоже провалилось → ошибка родителю + auto_resumed: 1 (без циклов)', async () => {
    let resumeCalls = 0;

    const result = await maybeAutoResumeSubagent({
      result: failureResult(),
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      resume: async () => {
        resumeCalls += 1;
        return {
          status: 'failed',
          child_session_id: childId,
          parent_session_id: parentId,
          error: 'снова 502',
        };
      },
      sleep: async () => false,
    });

    expect(resumeCalls).toBe(1);
    expect(result.isError).toBe(true);
    expect(result.metadata?.[AUTO_RESUMED_METADATA_KEY]).toBe(1);
    expect(result.content).toContain('<auto_resumed>1</auto_resumed>');
    expect(result.content).toContain('<status>error</status>');
  });

  it('успешный прогон (не isError) → resume не запускается', async () => {
    let resumeCalls = 0;
    const ok: ToolResult = { content: '<task_result>\nготово\n</task_result>', metadata: {} };

    const result = await maybeAutoResumeSubagent({
      result: ok,
      description: 'do it',
      subagentType: 'explore',
      extra: makeExtra({ getRecoveryBudget: () => BUDGET }),
      resumeDeps: makeResumeDeps(),
      retry: RETRY,
      resume: async () => {
        resumeCalls += 1;
        return { status: 'completed', child_session_id: childId, parent_session_id: parentId };
      },
      sleep: async () => false,
    });

    expect(resumeCalls).toBe(0);
    expect(result).toBe(ok);
  });
});

describe('isRetryableSubagentFailure', () => {
  it('флаг retryable решает без классификации текста', () => {
    expect(isRetryableSubagentFailure(failureResult({ retryable: true }))).toBe(true);
    expect(isRetryableSubagentFailure(failureResult({ retryable: false }))).toBe(false);
  });

  it('без флага — классификация по типу ошибки (единая таксономия ядра)', () => {
    const noFlag = (errorType: string): ToolResult => {
      const base = failureResult({ errorType });
      delete (base.metadata as Record<string, unknown>).retryable;
      return base;
    };
    expect(isRetryableSubagentFailure(noFlag('rate_limit'))).toBe(true);
    expect(isRetryableSubagentFailure(noFlag('timeout'))).toBe(true);
    expect(isRetryableSubagentFailure(noFlag('auth_error'))).toBe(false);
    expect(isRetryableSubagentFailure(noFlag('context_length'))).toBe(false);
  });

  it('отмена человеком и успех — не повод возобновлять', () => {
    const stopped = failureResult();
    stopped.metadata = { ...stopped.metadata, stopped_by: 'user' };
    expect(isRetryableSubagentFailure(stopped)).toBe(false);
    expect(isRetryableSubagentFailure({ content: 'ok', metadata: {} })).toBe(false);
  });
});

describe('withAutoResumed', () => {
  it('0 — поле не добавляется (формат прежних записей не меняется)', () => {
    const base: ToolResult = { content: '<task_result>\nx\n</task_result>', metadata: { a: 1 } };
    expect(withAutoResumed(base, 0)).toBe(base);
  });

  it('n > 0 — строка в конверте и поле в metadata', () => {
    const base: ToolResult = { content: '<task_result>\nx\n</task_result>', metadata: { a: 1 } };
    const patched = withAutoResumed(base, 2);
    expect(patched.content.endsWith('<auto_resumed>2</auto_resumed>\n</task_result>')).toBe(true);
    expect(patched.metadata).toMatchObject({ a: 1, auto_resumed: 2 });
  });
});
