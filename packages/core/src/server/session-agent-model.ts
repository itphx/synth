/**
 * Резолвер пары агента для политики настроек сессии (`agent-model-policy`).
 *
 * Использует тот же модульный резолвер, что и DTO (`getAgentModelResolver` из
 * `server/serialize.ts`): правило достройки половины пары одно — движковое
 * (`resolveAgentModelPair`), подключённое boot-контуром. Резолвер не задан —
 * возвращаются объявленные половины.
 */
import type {
  AgentModelPairFailureCode,
  AgentModelPairResolution,
} from '../engine/orchestrator/routing.js';
import { getAgentModelResolver } from './serialize.js';

/** Разрешить пару агента для политики настроек (объявленные половины → пара/отказ). */
export function resolveAgentPairForPolicy(pair: {
  provider?: string;
  model?: string;
}): AgentModelPairResolution {
  const declaredProvider = pair.provider?.trim() || undefined;
  const declaredModel = pair.model?.trim() || undefined;
  const declared = {
    ...(declaredProvider ? { provider: declaredProvider } : {}),
    ...(declaredModel ? { model: declaredModel } : {}),
  };
  const resolver = getAgentModelResolver();
  if (!resolver) return declared;
  const resolved = resolver(declared);
  if (resolved.failure) {
    return {
      ...declared,
      failure: {
        code: resolved.failure.code as AgentModelPairFailureCode,
        ...(declaredProvider ? { provider: declaredProvider } : {}),
        ...(declaredModel ? { model: declaredModel } : {}),
      },
    };
  }
  const provider = resolved.provider?.trim() || declaredProvider;
  const model = resolved.model?.trim() || declaredModel;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}
