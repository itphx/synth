/**
 * ADR-029: метаданные сессионных allow-правил (`settings.permissionRuleMeta`) —
 * автор и время выдачи. Один шов для всех точек, меняющих allow-правила
 * сессии: `PATCH /:id` (замена секции `permission`), «Разрешить в сессии» в
 * ходе (`engine/orchestrator/grants.ts`) и материализация правил родителя
 * (`sessions/parent-policy.ts`).
 *
 * Метаданные — часть настройки сессии (аддитивное поле): permission-аудит для
 * не-shell грантов неполон, а UI показывает автора/время в карточке
 * «Сессионные одобрения». У старых (legacy) allow-правил записей нет — UI
 * показывает «—».
 */
import type {
  PermissionConfig,
  PermissionRule,
  PermissionRuleMeta,
} from '@itphx/synth-shared';

/** Ключ allow-правила: `tool` + необязательный `pattern`. */
export interface AllowKey {
  tool: string;
  pattern?: string;
}

/** Карта правил из значения `permission` (устойчиво к `unknown` из HTTP-тела). */
function rulesOf(value: unknown): Record<string, PermissionRule> {
  if (!value || typeof value !== 'object') return {};
  const rules = (value as { rules?: unknown }).rules;
  if (!rules || typeof rules !== 'object') return {};
  return rules as Record<string, PermissionRule>;
}

/** Allow-ит ли правило `tool` указанный `pattern` (без учёта tool-wide). */
function allowsPattern(rule: PermissionRule | undefined, pattern: string): boolean {
  return typeof rule === 'object' && rule !== null && rule[pattern] === 'allow';
}

/**
 * Разница allow-правил между `before` и `after` (сравнение по канонической
 * форме, как у `addedAllowRules`/`revokedAllowRules`): выданные и снятые пары
 * `tool`/`pattern`. Tool-wide (`pattern === undefined`) — правило тула целиком.
 */
export function diffAllowRules(
  before: unknown,
  after: unknown,
): { added: AllowKey[]; revoked: AllowKey[] } {
  const beforeRules = rulesOf(before);
  const afterRules = rulesOf(after);
  const added: AllowKey[] = [];
  const revoked: AllowKey[] = [];

  for (const [tool, rule] of Object.entries(afterRules)) {
    const prev = beforeRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow' || prev === 'allow') continue;
      added.push({ tool });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow' || prev === 'allow' || allowsPattern(prev, pattern)) continue;
      added.push({ tool, pattern });
    }
  }

  for (const [tool, rule] of Object.entries(beforeRules)) {
    const next = afterRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow' || next === 'allow') continue;
      revoked.push({ tool });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow' || next === 'allow' || allowsPattern(next, pattern)) continue;
      revoked.push({ tool, pattern });
    }
  }

  return { added, revoked };
}

/** Соответствует ли запись меты allow-правилу итогового конфига. */
function matchesAllowRule(
  rules: Record<string, PermissionRule>,
  entry: PermissionRuleMeta,
): boolean {
  const rule = rules[entry.tool];
  if (entry.pattern === undefined) return rule === 'allow';
  // Tool-wide правило шире паттерна — запись паттерна больше не нужна.
  if (rule === 'allow') return false;
  return allowsPattern(rule, entry.pattern);
}

/** Одна запись на `tool`+`pattern`; при дублях побеждает свежая (`at`). */
function dedupeMeta(entries: readonly PermissionRuleMeta[]): PermissionRuleMeta[] {
  const byKey = new Map<string, PermissionRuleMeta>();
  for (const entry of entries) {
    const key = `${entry.tool}\u0000${entry.pattern ?? ''}`;
    const prev = byKey.get(key);
    if (!prev || entry.at >= prev.at) byKey.set(key, entry);
  }
  return [...byKey.values()];
}

/**
 * Обновить мету под итоговый конфиг: `added` получают `by`/`at` (повторная
 * выдача обновляет запись), `revoked` удаляются (tool-wide снимает и покрытые
 * паттерны), записи несуществующих allow-правил отбрасываются.
 *
 * Возвращает новый массив; пустой — мету нужно очистить.
 */
export function applyRuleMetaDelta(
  meta: readonly PermissionRuleMeta[] | undefined,
  delta: { added: readonly AllowKey[]; revoked: readonly AllowKey[] },
  applied: unknown,
  actor: string,
  at: string,
): PermissionRuleMeta[] {
  let entries = [...(meta ?? [])];
  for (const key of delta.revoked) {
    if (key.pattern === undefined) {
      entries = entries.filter((m) => m.tool !== key.tool);
    } else {
      entries = entries.filter((m) => !(m.tool === key.tool && m.pattern === key.pattern));
    }
  }
  for (const key of delta.added) {
    if (key.pattern === undefined) {
      // Tool-wide правило покрывает паттерны — их записи больше не нужны.
      entries = entries.filter((m) => m.tool !== key.tool);
      entries.push({ tool: key.tool, by: actor, at });
    } else {
      entries = entries.filter((m) => !(m.tool === key.tool && m.pattern === key.pattern));
      entries.push({ tool: key.tool, pattern: key.pattern, by: actor, at });
    }
  }
  const rules = rulesOf(applied);
  return dedupeMeta(entries.filter((entry) => matchesAllowRule(rules, entry)));
}

/** Пересобрать мету после замены секции `permission` (`PATCH /:id`). */
export function reconcilePermissionRuleMeta(
  meta: readonly PermissionRuleMeta[] | undefined,
  before: unknown,
  after: unknown,
  actor: string,
  at: string,
): PermissionRuleMeta[] {
  return applyRuleMetaDelta(meta, diffAllowRules(before, after), after, actor, at);
}

/** Пересобрать мету после гранта (переход `PermissionConfig` до/после). */
export function reconcileGrantRuleMeta(
  meta: readonly PermissionRuleMeta[] | undefined,
  before: PermissionConfig | undefined,
  after: PermissionConfig,
  actor: string,
  at: string,
): PermissionRuleMeta[] {
  return applyRuleMetaDelta(meta, diffAllowRules(before, after), after, actor, at);
}
