/**
 * ADR-160: политика памяти проекта — какой провайдер памяти действует в сессии.
 *
 * Правила (ADR-160 «Политика проекта»):
 * - непустой `project.memory.provider` → он (имя провайдера не проверяется на
 *   существование: висячее имя = `missing: true`, не ошибка);
 * - иначе непустой `plugins.memory.defaultProvider` → он (`instance-default`);
 * - иначе провайдера нет (`none`).
 *
 * Сессия без проекта (`project: null`) получает тот же дефолт инстанса.
 *
 * `active` — провайдер есть в реестре активных плагинов с `provides.memory`
 * (`MemoryProviderRegistry.isProvider`); `missing` — имя задано, но активного
 * провайдера нет.
 */
import type { Project } from '@itphx/synth-shared';

import type { MemoryProviderRegistry } from './providers.js';

/** Источник решения политики памяти. */
export type MemoryProviderSourceKind = 'project' | 'instance-default' | 'none';

/** Результат резолва политики памяти. */
export interface MemoryProviderResolution {
  /** Выбранное имя провайдера (`null` — памяти нет). */
  provider: string | null;
  /** Провайдер есть в реестре активных провайдеров памяти. */
  active: boolean;
  /** Имя задано, но активного провайдера нет (плагин не установлен/не активен). */
  missing: boolean;
  /** Откуда взято имя. */
  source: MemoryProviderSourceKind;
}

/** Минимум реестра, нужный резолверу (структурно совместим с `MemoryProviderRegistry`). */
export type MemoryProviderLookup = Pick<MemoryProviderRegistry, 'isProvider'>;

/**
 * Резолв провайдера памяти для проекта/сессии.
 *
 * `registry` — реестр активных провайдеров (или его `isProvider`): непустой
 * `project.memory.provider` имеет приоритет над инстансным дефолтом.
 */
export function resolveMemoryProvider(input: {
  project?: Pick<Project, 'memory'> | null;
  defaultProvider?: string | null;
  registry: MemoryProviderLookup;
}): MemoryProviderResolution {
  const explicit = input.project?.memory?.provider?.trim() ?? '';
  const instanceDefault = (input.defaultProvider ?? '').trim();

  let provider: string | null;
  let source: MemoryProviderSourceKind;
  if (explicit !== '') {
    provider = explicit;
    source = 'project';
  } else if (instanceDefault !== '') {
    provider = instanceDefault;
    source = 'instance-default';
  } else {
    return { provider: null, active: false, missing: false, source: 'none' };
  }

  const active = input.registry.isProvider(provider);
  return {
    provider,
    active,
    missing: !active,
    source,
  };
}
