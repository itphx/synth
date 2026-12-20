/**
 * Детекция зависимостей окружения (`git`/`rg`/`sh`/`bash`/…) при старте
 * backend'а — fail-open (ADR-070 §2.9.1/ADR-078).
 *
 * `detectRuntimeDeps` пробинет бинарники через порт исполнения (ADR-077): в
 * remote-режиме пул может быть недоступен (provisioner/под ещё поднимается,
 * `fallback: instance` и т.п.) и проба бросает. Недоступность окружения не
 * должна ронять старт control plane: причину пишем в лог (без секретов) и
 * продолжаем со снимком «все зависимости доступны» — fail-open, как для любой
 * неизвестной зависимости: не блокируем тулы из-за неоднозначной ошибки детекта.
 */
import {
  ALL_RUNTIME_DEPS_AVAILABLE,
  detectRuntimeDeps,
  type ExecutionPort,
  type RuntimeDeps,
} from '@itphx/synth-core';

/** Детекция зависимостей окружения с fail-open при ошибке порта/пробы. */
export async function detectRuntimeDepsFailOpen(
  executionPort: ExecutionPort,
): Promise<RuntimeDeps> {
  try {
    return await detectRuntimeDeps(executionPort);
  } catch (err) {
    console.warn(
      '[runtime-deps] детекция зависимостей окружения не удалась — продолжаем fail-open ' +
        '(все зависимости считаются доступными): ' +
        (err instanceof Error ? err.message : String(err)),
    );
    return { ...ALL_RUNTIME_DEPS_AVAILABLE };
  }
}
