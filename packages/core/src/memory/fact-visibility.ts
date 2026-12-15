/**
 * ADR-160: видимость факта памяти (аудитория / область видимости / проект).
 *
 * Один источник истины для портала памяти (`routes/memory.ts`: список и
 * статистика) и сводки сессии (`routes/sessions-summary.ts`: `facts.active`):
 * раньше сводка считала видимые факты своим упрощённым фильтром и теряла
 * `scope: 'projects'`, из-за чего счётчик расходился со списком.
 */
import type {
  MemoryFactAudience,
  MemoryFactRecord,
  MemoryFactScope,
} from '../storage/ports/memory-fact-repository.js';

/** Аудитория факта (старые записи без поля — `shared`). */
export function factAudienceOf(fact: MemoryFactRecord): MemoryFactAudience {
  return fact.audience === 'agent' ? 'agent' : 'shared';
}

/** Область видимости факта (старые записи без поля — из `projectId`). */
export function factScopeOf(fact: MemoryFactRecord): MemoryFactScope {
  if (fact.scope === 'project' || fact.scope === 'projects' || fact.scope === 'instance') {
    return fact.scope;
  }
  return fact.projectId ? 'project' : 'instance';
}

/** Видим ли факт в проекте (projectId матч / scope projects содержит projectId / instance). */
export function factVisibleInProject(fact: MemoryFactRecord, projectId: string): boolean {
  const scope = factScopeOf(fact);
  if (scope === 'instance') return true;
  if (scope === 'projects') return (fact.projectIds ?? []).includes(projectId);
  return fact.projectId === projectId;
}
