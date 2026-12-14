import type { MemoryFact, MemoryFactAudience, MemoryFactScope } from '@/lib/api/synthApi'

/** Аудитория факта (старые записи без поля — `shared`). */
export function factAudienceOf(fact: MemoryFact): MemoryFactAudience {
  return fact.audience === 'agent' ? 'agent' : 'shared'
}

/** Область видимости факта (старые записи без поля — из `projectId`). */
export function factScopeOf(fact: MemoryFact): MemoryFactScope {
  if (fact.scope === 'project' || fact.scope === 'projects' || fact.scope === 'instance') {
    return fact.scope
  }
  return fact.projectId ? 'project' : 'instance'
}
