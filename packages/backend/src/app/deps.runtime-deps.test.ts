/**
 * `createBackendDeps`: fail-open детекта зависимостей окружения (ADR-070
 * §2.9.1/ADR-078). При недоступности instance-пула (remote-режим, `pooling:
 * project`, `fallback: instance`) `detectRuntimeDeps` бросает — старт backend'а
 * не должен падать: предупреждение в лог и безопасный снимок «все доступны».
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@itphx/synth-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@itphx/synth-core')>();
  return {
    ...actual,
    detectRuntimeDeps: vi.fn(async () => {
      throw new Error('instance-пул недоступен');
    }),
  };
});

import { loadBackendConfig } from '../lib/app-config.js';
import { createBackendDeps } from './deps.js';

describe('createBackendDeps: детект зависимостей окружения — fail-open', () => {
  let dataDir: string;
  let savedDataDir: string | undefined;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'synth-backend-deps-runtime-'));
    savedDataDir = process.env.SYNTH_DATA_DIR;
    process.env.SYNTH_DATA_DIR = dataDir;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockClear();
  });

  afterAll(async () => {
    warn.mockRestore();
    if (savedDataDir === undefined) delete process.env.SYNTH_DATA_DIR;
    else process.env.SYNTH_DATA_DIR = savedDataDir;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('ошибка detectRuntimeDeps не роняет сборку deps: лог и снимок «все доступны»', async () => {
    const config = await loadBackendConfig();
    const deps = await createBackendDeps(config);
    try {
      // Оркестратор получил fail-open снимок (поля зависимостей — доступны).
      const internal = deps.orchestrator as unknown as {
        _runtimeDeps: Record<string, unknown>;
      };
      expect(internal._runtimeDeps).toMatchObject({
        git: true,
        rg: true,
        sh: true,
        bash: true,
      });
      // Причина попала в лог (без секретов).
      const calls = warn.mock.calls as unknown[][];
      const messages: string[] = calls.map((call) => String(call[0] ?? ''));
      expect(messages.some((message) => message.includes('[runtime-deps]'))).toBe(true);
      expect(messages.some((message) => message.includes('instance-пул недоступен'))).toBe(true);
    } finally {
      deps.schedulerService.stop();
      deps.webhookService.stop();
      deps.stopEphemeralSweeper();
      deps.stopEventJournalPruner();
      deps.stopWebhookDeliveryPruner();
    }
  });
});
