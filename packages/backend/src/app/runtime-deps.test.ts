/**
 * `detectRuntimeDepsFailOpen` (`app/runtime-deps.ts`) — fail-open детекция
 * зависимостей окружения при старте backend'а (ADR-070 §2.9.1/ADR-078).
 *
 * Недоступность пула исполнителей (проба через порт бросает) не должна ронять
 * старт control plane: предупреждение в лог и снимок «все зависимости
 * доступны» (fail-open — как для любой неизвестной зависимости).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_RUNTIME_DEPS_AVAILABLE } from '@itphx/synth-core';
import type { ExecutionPort } from '@itphx/synth-core';
import { detectRuntimeDepsFailOpen } from './runtime-deps.js';

describe('detectRuntimeDepsFailOpen', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ошибка детекции — предупреждение в лог и fail-open снимок (все доступны)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failingPort = {
      probe: async (): Promise<boolean> => {
        throw new Error('instance-пул недоступен');
      },
    } as unknown as ExecutionPort;

    const deps = await detectRuntimeDepsFailOpen(failingPort);

    expect(deps).toEqual(ALL_RUNTIME_DEPS_AVAILABLE);
    // Снимок — копия: живое обновление (`refreshRuntimeDeps`) не должно менять
    // общий fail-open дефолт модуля.
    expect(deps).not.toBe(ALL_RUNTIME_DEPS_AVAILABLE);
    expect(warn).toHaveBeenCalled();
    const message = String(warn.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('[runtime-deps]');
    expect(message).toContain('instance-пул недоступен');
  });
});
