/**
 * Таблицы allow-правил для журнала решений `scope:'permission'`
 * (инвариант 34): какие разрешения сняты (`revoke`) и какие выданы
 * (`allow`) при замене секции `permission` в `PATCH /:id`.
 *
 * Вынесены из `routes/sessions.ts` (ADR-095, объект 2, шаг S11) и отделены от
 * CRUD на шаге S14: единственный потребитель — правка сессии
 * (`routes/sessions-update.ts`), но правила читаются и тестами через
 * реэкспорт `routes/sessions.ts` — поэтому модуль отдельный, а не приватный
 * хелпер одной фабрики.
 *
 * Правило одно на снятие и выдачу: сравнение по канонической форме
 * (строковое `'allow'` — правило тула целиком, объект — паттерны). `ask`/`deny`
 * не журналируются: событием считается только разрешение.
 */
import type { PermissionRule } from '@itphx/synth-shared';

/**
 * Изменение allow-записи правил (для журнала решений `scope:'permission'`).
 *
 * `pattern` не задан — правило тула целиком (`execute_shell: 'allow'`); задан —
 * паттерн объектного правила (`read_file: { '/x/a.txt': 'allow' }`).
 */
export interface AllowRuleDelta {
  tool: string;
  pattern?: string;
  action: 'allow';
}

/** Снятая allow-запись правил (для аудита `action:'revoke'`). */
export type RevokedAllowRule = AllowRuleDelta;

/** Добавленная allow-запись правил (для аудита `action:'allow'`, F-P3). */
export type AddedAllowRule = AllowRuleDelta;

/**
 * Карта правил из значения `permission` неизвестной формы.
 *
 * Тело `PATCH /:id` приходит из частичной схемы настроек, поэтому `permission`
 * там `unknown` (`{} | null`), а не `PermissionConfig`: сужаем аккуратно, форма
 * вне контракта считается «правил нет».
 */
function rulesOfPermission(value: unknown): Record<string, PermissionRule> {
  if (!value || typeof value !== 'object') return {};
  const rules = (value as { rules?: unknown }).rules;
  if (!rules || typeof rules !== 'object') return {};
  return rules as Record<string, PermissionRule>;
}

/**
 * Какие **allow**-правила исчезли при замене секции `permission` в `PATCH /:id`.
 *
 * Сравнение по канонической форме: строковое `'allow'` — правило тула целиком,
 * объект — паттерны. Паттерн считается живым, если после правки allow-ит либо
 * он сам, либо правило тула целиком (последнее шире). `ask`/`deny` в before не
 * интересуют: `revoke` пишется только для выданных разрешений.
 */
export function revokedAllowRules(before: unknown, after: unknown): RevokedAllowRule[] {
  const beforeRules = rulesOfPermission(before);
  const afterRules = rulesOfPermission(after);
  const revoked: RevokedAllowRule[] = [];
  for (const [tool, rule] of Object.entries(beforeRules)) {
    const next = afterRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow') continue;
      // Та же строка `allow` — правило осталось.
      if (next === 'allow') continue;
      revoked.push({ tool, action: 'allow' });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow') continue;
      // Правило тула целиком осталось `allow` — паттерн всё ещё разрешён.
      if (next === 'allow') continue;
      if (typeof next === 'object' && next !== null && next[pattern] === 'allow') continue;
      revoked.push({ tool, pattern, action: 'allow' });
    }
  }
  return revoked;
}

/**
 * Какие **allow**-правила появились при замене секции `permission` в `PATCH /:id`
 * (F-P3: журнал решений должен фиксировать и выдачу разрешения).
 *
 * Симметрично {@link revokedAllowRules}: пара `tool`/`pattern`, у которой в
 * `after` стоит `allow`, а в `before` её не было. Правило тула целиком
 * (`execute_shell: 'allow'`) считается добавленным, только если раньше allow не
 * было ни целиком, ни для паттернов — иначе это расширение существующего
 * гранта и оно тоже попадает в журнал (паттерны нового правила перечисляются
 * отдельными записями). `ask`/`deny` в `after` не интересуют: выдачей считается
 * только разрешение.
 */
export function addedAllowRules(before: unknown, after: unknown): AddedAllowRule[] {
  const beforeRules = rulesOfPermission(before);
  const afterRules = rulesOfPermission(after);
  const added: AddedAllowRule[] = [];
  for (const [tool, rule] of Object.entries(afterRules)) {
    const prev = beforeRules[tool];
    if (typeof rule === 'string') {
      if (rule !== 'allow') continue;
      // Тул целиком уже был разрешён — новых прав не выдано.
      if (prev === 'allow') continue;
      added.push({ tool, action: 'allow' });
      continue;
    }
    for (const [pattern, action] of Object.entries(rule)) {
      if (action !== 'allow') continue;
      // Тул целиком уже был `allow` — паттерн уже был разрешён (шире).
      if (prev === 'allow') continue;
      if (typeof prev === 'object' && prev !== null && prev[pattern] === 'allow') continue;
      added.push({ tool, pattern, action: 'allow' });
    }
  }
  return added;
}
