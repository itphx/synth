/**
 * ACL моделей (`ModelConfig.access`) — матрица единого резолвера доступа.
 *
 * Модуль `models/model-access.ts` — **одна правда** о том, кому доступна модель:
 * его спрашивают список каталога (`GET /models`), приём промпта
 * (`POST /sessions/:id/prompt`, `POST /sessions`, `PATCH /sessions/:id`), WS-кадр
 * `send_message`, шаг подготовки хода (`process-setup`, fail-closed — через него
 * проходят cron/таймеры/фон/steering) и тул `task`. Поэтому проверяется не
 * «функция вернула false», а **правило**:
 *
 * - дефолт — доступна всем; ограничение включается явным непустым списком;
 * - активный ACL = (`allowRoles` пуст или роль в списке) **И** (`allowUsers` пуст
 *   или `userId` в списке) **И** (`allowGroups` пуст или пересечение) **И** роль
 *   не в `denyRoles` (запрет приоритетнее любого `allow*`);
 * - `ADMIN`/`LEAD` — bypass (иначе администратор запирает сам себя);
 * - мусор в записи не превращается в «никому» (`normalizeModelAccess`);
 * - нет владельца сессии / нет записи каталога — не блокируем;
 * - принципал — **владелец** сессии, а не запросивший; у автоматизаций групп нет
 *   (ограничение «только по группам» для них fail-closed — осознанно).
 *
 * Цена ошибки в этом модуле двойная: слишком строго — единственный пользователь
 * теряет свою же модель (`403` на приёме и отказ хода), слишком мягко — ACL не
 * ограничивает ничего (`202`, а потом ход «на чужой модели»).
 */
import { describe, it, expect, vi } from 'vitest';
import type { ModelAccess, ModelConfig } from '@itphx/synth-shared';
import {
  MODEL_ACCESS_BYPASS_ROLES,
  canUseModel,
  filterModelsByAccess,
  findForbiddenModelAccess,
  findForbiddenModelPair,
  isModelAccessRestricted,
  normalizeModelAccess,
  resolveSessionModelAccessPrincipal,
  type ModelAccessGate,
  type ModelAccessPrincipal,
  type ModelPairRef,
} from './model-access.js';

/** Запись каталога в том виде, в каком её видит резолвер (нужен только `access`). */
function model(access?: ModelAccess): Pick<ModelConfig, 'access'> {
  return access === undefined ? {} : { access };
}

/** Принципал обычного пользователя инстанса. */
const USER: ModelAccessPrincipal = { userId: 'u1', roles: ['USER'], groups: [] };

/** Принципал администратора инстанса. */
const ADMIN: ModelAccessPrincipal = { userId: 'a1', roles: ['ADMIN'], groups: [] };

describe('normalizeModelAccess — запись из хранилища читается без доверия к типу', () => {
  it('нет ограничения: undefined/null/{}/пустые списки → undefined', () => {
    expect(normalizeModelAccess(undefined)).toBeUndefined();
    expect(normalizeModelAccess(null)).toBeUndefined();
    expect(normalizeModelAccess({})).toBeUndefined();
    expect(normalizeModelAccess({ allowRoles: [] })).toBeUndefined();
    expect(normalizeModelAccess({ allowUsers: [], allowGroups: [], denyRoles: [] })).toBeUndefined();
  });

  it('не объект (строка/массив/число) → undefined, а не исключение', () => {
    expect(normalizeModelAccess('allowRoles:ADMIN')).toBeUndefined();
    expect(normalizeModelAccess(['ADMIN'])).toBeUndefined();
    expect(normalizeModelAccess(42)).toBeUndefined();
  });

  it('мусор в списке не делает ACL «никому»: нестроковые и пустые значения отброшены', () => {
    // Запись каталога — JSON-файл, его могли править руками. `allowUsers: [123]`
    // не должен означать «доступ запрещён всем»: такого пользователя нет, но и
    // активного списка из этого не получается.
    expect(normalizeModelAccess({ allowUsers: [123] })).toBeUndefined();
    expect(normalizeModelAccess({ allowUsers: ['', '   '] })).toBeUndefined();
    expect(normalizeModelAccess({ allowGroups: [null, undefined, {}] })).toBeUndefined();
  });

  it('строки обрезаются, дубликаты убираются, пустые списки снимаются', () => {
    expect(normalizeModelAccess({
      allowRoles: [' USER ', 'USER', 'LEAD'],
      allowUsers: [' u1 ', ''],
      allowGroups: ['  '],
      denyRoles: ['AUDITOR'],
    })).toEqual({
      allowRoles: ['USER', 'LEAD'],
      allowUsers: ['u1'],
      denyRoles: ['AUDITOR'],
    });
  });

  it('неизвестные поля игнорируются (вперёд-совместимость записи)', () => {
    expect(normalizeModelAccess({ allowRoles: ['USER'], futureField: ['x'] }))
      .toEqual({ allowRoles: ['USER'] });
  });
});

describe('isModelAccessRestricted — «ограничение включено» ≠ «поле есть»', () => {
  it('непустой access без активных списков ограничением не считается', () => {
    expect(isModelAccessRestricted({})).toBe(false);
    expect(isModelAccessRestricted({ allowUsers: [] })).toBe(false);
    expect(isModelAccessRestricted({ allowRoles: ['' as string] })).toBe(false);
    expect(isModelAccessRestricted(null)).toBe(false);
    expect(isModelAccessRestricted(undefined)).toBe(false);
  });

  it('любой непустой список (включая denyRoles) включает ACL', () => {
    expect(isModelAccessRestricted({ allowRoles: ['USER'] })).toBe(true);
    expect(isModelAccessRestricted({ allowUsers: ['u1'] })).toBe(true);
    expect(isModelAccessRestricted({ allowGroups: ['g1'] })).toBe(true);
    expect(isModelAccessRestricted({ denyRoles: ['USER'] })).toBe(true);
  });
});

describe('canUseModel — матрица правил', () => {
  it('без ACL модель доступна всем', () => {
    expect(canUseModel(model(), USER)).toBe(true);
    expect(canUseModel(model(), ADMIN)).toBe(true);
    expect(canUseModel(model({}), USER)).toBe(true);
    // Мусор в записи — тоже «без ограничения» (нормализация на чтении).
    expect(canUseModel(model({ allowUsers: [7] as never }), USER)).toBe(true);
  });

  it('нет записи каталога → не блокируем (как и у MODEL_DISABLED)', () => {
    expect(canUseModel(undefined, USER)).toBe(true);
    expect(canUseModel(null, USER)).toBe(true);
  });

  it('нет принципала (сессия без владельца, standalone local) → не блокируем', () => {
    expect(canUseModel(model({ allowRoles: ['ADMIN'] }), undefined)).toBe(true);
    expect(canUseModel(model({ allowRoles: ['ADMIN'] }), null)).toBe(true);
  });

  it('allowRoles: роль в списке — доступна, иначе нет', () => {
    const m = model({ allowRoles: ['USER'] });
    expect(canUseModel(m, USER)).toBe(true);
    expect(canUseModel(m, { userId: 'u2', roles: ['AUDITOR'] })).toBe(false);
    // Ролей нет вовсе — тоже отказ (fail-closed).
    expect(canUseModel(m, { userId: 'u3' })).toBe(false);
    expect(canUseModel(m, { userId: 'u4', roles: [] })).toBe(false);
  });

  it('allowUsers: явный список пользователей', () => {
    const m = model({ allowUsers: ['u1'] });
    expect(canUseModel(m, USER)).toBe(true);
    expect(canUseModel(m, { userId: 'u2', roles: ['USER'] })).toBe(false);
    // Принципал без id не проходит по списку пользователей.
    expect(canUseModel(m, { roles: ['USER'] })).toBe(false);
    expect(canUseModel(m, { userId: '  ', roles: ['USER'] })).toBe(false);
  });

  it('allowGroups: нужно пересечение групп', () => {
    const m = model({ allowGroups: ['g1', 'g2'] });
    expect(canUseModel(m, { userId: 'u1', roles: ['USER'], groups: ['g2'] })).toBe(true);
    expect(canUseModel(m, { userId: 'u1', roles: ['USER'], groups: ['g3'] })).toBe(false);
    // Групп нет — отказ (автоматизации групп не получают).
    expect(canUseModel(m, { userId: 'u1', roles: ['USER'] })).toBe(false);
    expect(canUseModel(m, { userId: 'u1', roles: ['USER'], groups: [] })).toBe(false);
  });

  it('denyRoles приоритетнее любого allow*', () => {
    const m = model({ allowRoles: ['USER', 'AUDITOR'], denyRoles: ['AUDITOR'] });
    expect(canUseModel(m, { userId: 'u2', roles: ['AUDITOR'] })).toBe(false);
    expect(canUseModel(m, USER)).toBe(true);
    // Запрет работает и без единого allow-списка.
    expect(canUseModel(model({ denyRoles: ['USER'] }), USER)).toBe(false);
    expect(canUseModel(model({ denyRoles: ['USER'] }), { userId: 'u9', roles: ['AUDITOR'] })).toBe(true);
  });

  it('комбинация allow* — логика И (все заданные условия обязаны выполниться)', () => {
    const m = model({ allowRoles: ['USER'], allowGroups: ['g1'] });
    expect(canUseModel(m, { userId: 'u1', roles: ['USER'], groups: ['g1'] })).toBe(true);
    // Роль подходит, группы нет → отказ.
    expect(canUseModel(m, { userId: 'u1', roles: ['USER'], groups: ['g2'] })).toBe(false);
    // Группа подходит, роли нет → отказ.
    expect(canUseModel(m, { userId: 'u2', roles: ['AUDITOR'], groups: ['g1'] })).toBe(false);

    const both = model({ allowRoles: ['USER'], allowUsers: ['u1'] });
    expect(canUseModel(both, USER)).toBe(true);
    // Пользователь из списка, но роль не та → отказ (условия складываются).
    expect(canUseModel(both, { userId: 'u1', roles: ['AUDITOR'] })).toBe(false);
    // Роль та, пользователь не тот → отказ.
    expect(canUseModel(both, { userId: 'u2', roles: ['USER'] })).toBe(false);
  });

  it('ADMIN и LEAD владельца — bypass: видят и используют модель всегда', () => {
    const m = model({ allowRoles: ['USER'], allowUsers: ['u1'], allowGroups: ['g1'], denyRoles: ['ADMIN', 'LEAD'] });
    // Даже явный запрет не отбирает модель у сквозных ролей: иначе администратор
    // запирает сам себя, а «сквозной обзор» перестаёт быть сквозным.
    expect(canUseModel(m, ADMIN)).toBe(true);
    expect(canUseModel(m, { userId: 'l1', roles: ['LEAD'] })).toBe(true);
    expect(MODEL_ACCESS_BYPASS_ROLES).toEqual(['ADMIN', 'LEAD']);
  });

  it('bypass-роли переопределяются опцией (особые контуры/тесты)', () => {
    const m = model({ allowRoles: ['ADMIN'] });
    expect(canUseModel(m, ADMIN, { bypassRoles: [] })).toBe(true); // роль в allowRoles
    // Без bypass-списка роль ADMIN ограничена обычной матрицей.
    expect(canUseModel(model({ allowRoles: ['USER'] }), ADMIN, { bypassRoles: [] })).toBe(false);
    expect(canUseModel(m, ADMIN, { bypassRoles: ['ADMIN'] })).toBe(true);
    // Список заменяет дефолт целиком: роль вне списка bypass не получает.
    expect(canUseModel(
      model({ allowRoles: ['USER'] }),
      { userId: 'u1', roles: ['USER'] },
      { bypassRoles: ['LEAD'] },
    )).toBe(true);
    expect(canUseModel(
      model({ allowRoles: ['ADMIN'] }),
      { userId: 'u1', roles: ['USER'] },
      { bypassRoles: ['LEAD'] },
    )).toBe(false);
  });
});

describe('filterModelsByAccess — список каталога для принципала', () => {
  const models = [
    { id: 'p/open', access: undefined },
    { id: 'p/users', access: { allowRoles: ['USER'] } as ModelAccess },
    { id: 'p/admin', access: { allowRoles: ['ADMIN'] } as ModelAccess },
    { id: 'p/denied', access: { denyRoles: ['USER'] } as ModelAccess },
  ];

  it('порядок сохраняется, недоступные выпадают', () => {
    expect(filterModelsByAccess(models, USER).map((m) => m.id)).toEqual(['p/open', 'p/users']);
    expect(filterModelsByAccess(models, ADMIN).map((m) => m.id))
      .toEqual(['p/open', 'p/users', 'p/admin', 'p/denied']);
  });

  it('принципал не задан — фильтра нет (поведение прежних версий)', () => {
    expect(filterModelsByAccess(models, undefined)).toHaveLength(4);
    expect(filterModelsByAccess(models, null)).toHaveLength(4);
  });
});

describe('findForbiddenModelPair — первая запрещённая пара из списка', () => {
  /** Каталог: `p/blocked` — только для ADMIN, `p/open` — без ограничений. */
  const lookup = (provider: string, name: string): Pick<ModelConfig, 'access'> | undefined => {
    if (provider === 'p' && name === 'blocked') return model({ allowRoles: ['ADMIN'] });
    if (provider === 'p' && name === 'open') return model();
    return undefined;
  };

  it('все пары доступны → undefined', () => {
    expect(findForbiddenModelPair([{ provider: 'p', model: 'open' }], lookup, USER)).toBeUndefined();
  });

  it('возвращает первую запрещённую (а не последнюю/все)', () => {
    const pairs: ModelPairRef[] = [
      { provider: 'p', model: 'open' },
      { provider: 'p', model: 'blocked' },
      { provider: 'p', model: 'blocked' },
    ];
    expect(findForbiddenModelPair(pairs, lookup, USER)).toEqual({ provider: 'p', model: 'blocked' });
    // Порядок важен: у приёма промпта сначала пара сессии/тела, потом пара агента.
    const reversed: ModelPairRef[] = [
      { provider: 'p', model: 'blocked' },
      { provider: 'p', model: 'open' },
    ];
    expect(findForbiddenModelPair(reversed, lookup, USER)).toEqual({ provider: 'p', model: 'blocked' });
  });

  it('пары с недостающей половиной пропускаются (проверка не подменяет резолв)', () => {
    const spy = vi.fn(lookup);
    expect(findForbiddenModelPair([
      { provider: 'p' },
      { model: 'blocked' },
      {},
      { provider: '   ', model: 'blocked' },
    ], spy, USER)).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('пары нет в каталоге → не блокируем (как и `undefined` из резолвера)', () => {
    expect(findForbiddenModelPair([{ provider: 'p', model: 'unknown' }], lookup, USER)).toBeUndefined();
    expect(findForbiddenModelPair([{ provider: 'p', model: 'blocked' }], () => null, USER)).toBeUndefined();
  });

  it('половины пары обрезаются: в резолв и в результат идут нормализованные значения', () => {
    const spy = vi.fn(lookup);
    expect(findForbiddenModelPair([{ provider: ' p ', model: ' blocked ' }], spy, USER))
      .toEqual({ provider: 'p', model: 'blocked' });
    expect(spy).toHaveBeenCalledWith('p', 'blocked');
  });

  it('нет принципала → ни одна пара не запрещена', () => {
    expect(findForbiddenModelPair([{ provider: 'p', model: 'blocked' }], lookup, null)).toBeUndefined();
    expect(findForbiddenModelPair([{ provider: 'p', model: 'blocked' }], lookup, undefined)).toBeUndefined();
  });

  it('bypass ADMIN/LEAD действует и здесь (ADMIN не получает 403 за чужую модель)', () => {
    expect(findForbiddenModelPair([{ provider: 'p', model: 'blocked' }], lookup, ADMIN)).toBeUndefined();
  });
});

describe('resolveSessionModelAccessPrincipal — кто проверяется', () => {
  /** Шов с источниками принципала: профиль владельца и «локальный владелец». */
  function gate(overrides: Partial<Pick<ModelAccessGate, 'ownerRoles' | 'isLocalOwner'>> = {}): Pick<ModelAccessGate, 'ownerRoles' | 'isLocalOwner'> {
    return { ...overrides };
  }

  it('владельца нет → null (не блокируем: сессия без владельца — standalone/импорт)', async () => {
    expect(await resolveSessionModelAccessPrincipal({ session: {}, gate: gate() })).toBeNull();
    expect(await resolveSessionModelAccessPrincipal({ session: { ownerId: '  ' }, gate: gate() })).toBeNull();
  });

  it('ownerId приоритетнее legacy userId', async () => {
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'owner', userId: 'legacy' },
      gate: gate({ ownerRoles: () => ['USER'] }),
    });
    expect(principal).toEqual({ userId: 'owner', roles: ['USER'], groups: [] });
  });

  it('снимок самого владельца даёт его роли и группы (claim IdP / принципал сообщения)', async () => {
    const ownerRoles = vi.fn(() => ['AUDITOR'] as const);
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'u1' },
      snapshot: { userId: 'u1', roles: ['USER', 'AUDITOR'], groups: ['g1'] },
      gate: gate({ ownerRoles }),
    });
    expect(principal).toEqual({ userId: 'u1', roles: ['USER', 'AUDITOR'], groups: ['g1'] });
    // Профиль не читаем: у запроса/сообщения роли точнее.
    expect(ownerRoles).not.toHaveBeenCalled();
  });

  it('снимок ЧУЖОГО пользователя игнорируется (ADMIN в сессии пользователя не «одалживает» роли)', async () => {
    const ownerRoles = vi.fn(() => ['USER'] as const);
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'u1' },
      // Запросивший — администратор; его роль и группы владельцу не передаются.
      snapshot: { userId: 'a1', roles: ['ADMIN'], groups: ['g-admin'] },
      gate: gate({ ownerRoles }),
    });
    expect(principal).toEqual({ userId: 'u1', roles: ['USER'], groups: [] });
    expect(ownerRoles).toHaveBeenCalledWith('u1');
    // Следствие: ACL «только для ADMIN» не пропустит ход в сессии пользователя.
    expect(canUseModel(model({ allowRoles: ['ADMIN'] }), principal)).toBe(false);
  });

  it('локальный владелец standalone → ADMIN (инвариант 19), профиль не нужен', async () => {
    const ownerRoles = vi.fn(() => undefined);
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'local' },
      gate: gate({ ownerRoles, isLocalOwner: (id) => id === 'local' }),
    });
    expect(principal).toEqual({ userId: 'local', roles: ['ADMIN'], groups: [] });
    expect(ownerRoles).not.toHaveBeenCalled();
    // Иначе ACL мог бы запереть единственного пользователя его же модели.
    expect(canUseModel(model({ allowRoles: ['ADMIN'] }), principal)).toBe(true);
  });

  it('isLocalOwner не задан — сравнивается с литералом `local`', async () => {
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'local' },
      gate: gate(),
    });
    expect(principal?.roles).toEqual(['ADMIN']);
  });

  it('нелокальный владелец без профиля → ролей нет (fail-closed)', async () => {
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'u1' },
      gate: gate({ ownerRoles: () => undefined, isLocalOwner: () => false }),
    });
    expect(principal).toEqual({ userId: 'u1', roles: [], groups: [] });
    expect(canUseModel(model({ denyRoles: ['USER'] }), principal)).toBe(true);
    expect(canUseModel(model({ allowRoles: ['USER'] }), principal)).toBe(false);
  });

  it('автоматизация (нет снимка) → роли профиля, групп нет: «только по группам» fail-closed', async () => {
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'u1' },
      gate: gate({ ownerRoles: () => ['USER'], isLocalOwner: () => false }),
    });
    expect(principal).toEqual({ userId: 'u1', roles: ['USER'], groups: [] });
    // Осознанное решение: cron/таймер/фон не получает групповой доступ «за человека».
    expect(canUseModel(model({ allowGroups: ['g1'] }), principal)).toBe(false);
    expect(canUseModel(model({ allowRoles: ['USER'] }), principal)).toBe(true);
  });

  it('снимок владельца без ролей → роли из профиля, группы из снимка', async () => {
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'u1' },
      snapshot: { userId: 'u1', roles: [], groups: ['g1'] },
      gate: gate({ ownerRoles: () => ['USER'], isLocalOwner: () => false }),
    });
    expect(principal).toEqual({ userId: 'u1', roles: ['USER'], groups: ['g1'] });
    expect(canUseModel(model({ allowGroups: ['g1'] }), principal)).toBe(true);
  });

  it('ownerRoles может быть асинхронным (чтение профиля)', async () => {
    const principal = await resolveSessionModelAccessPrincipal({
      session: { ownerId: 'u1' },
      gate: gate({ ownerRoles: async () => ['LEAD'], isLocalOwner: async () => false }),
    });
    expect(principal?.roles).toEqual(['LEAD']);
  });
});

describe('findForbiddenModelAccess — сквозной шов точки принуждения', () => {
  /** Каталог: `p/admin-only` — только для ADMIN. */
  const lookup = (provider: string, name: string): Pick<ModelConfig, 'access'> | undefined =>
    (provider === 'p' && name === 'admin-only' ? model({ allowRoles: ['ADMIN'] }) : undefined);

  it('принципал выводится здесь: владелец — обычный пользователь → пара запрещена', async () => {
    const forbidden = await findForbiddenModelAccess({
      gate: { lookup, ownerRoles: () => ['USER'], isLocalOwner: () => false },
      session: { ownerId: 'u1' },
      pairs: [{ provider: 'p', model: 'admin-only' }],
    });
    expect(forbidden).toEqual({ provider: 'p', model: 'admin-only' });
  });

  it('локальный владелец standalone → bypass ADMIN, отказа нет', async () => {
    const forbidden = await findForbiddenModelAccess({
      gate: { lookup },
      session: { ownerId: 'local' },
      pairs: [{ provider: 'p', model: 'admin-only' }],
    });
    expect(forbidden).toBeUndefined();
  });

  it('сессия без владельца → отказа нет (не блокируем)', async () => {
    const forbidden = await findForbiddenModelAccess({
      gate: { lookup },
      session: {},
      pairs: [{ provider: 'p', model: 'admin-only' }],
    });
    expect(forbidden).toBeUndefined();
  });

  it('снимок запросившего-владельца с нужной ролью проходит (ADMIN у себя — не нарушение)', async () => {
    const forbidden = await findForbiddenModelAccess({
      gate: { lookup, ownerRoles: () => ['USER'], isLocalOwner: () => false },
      session: { ownerId: 'a1' },
      snapshot: { userId: 'a1', roles: ['ADMIN'], groups: [] },
      pairs: [{ provider: 'p', model: 'admin-only' }],
    });
    expect(forbidden).toBeUndefined();
  });

  it('две пары сразу: запрещённой считается первая (пара сессии раньше пары агента)', async () => {
    const gate: ModelAccessGate = {
      lookup: (provider, name) => {
        if (provider !== 'p') return undefined;
        return name === 'blocked' ? model({ allowRoles: ['ADMIN'] }) : undefined;
      },
      ownerRoles: () => ['USER'],
      isLocalOwner: () => false,
    };
    await expect(findForbiddenModelAccess({
      gate,
      session: { ownerId: 'u1' },
      pairs: [{ provider: 'p', model: 'blocked' }, { provider: 'p', model: 'open' }],
    })).resolves.toEqual({ provider: 'p', model: 'blocked' });

    await expect(findForbiddenModelAccess({
      gate,
      session: { ownerId: 'u1' },
      pairs: [{ provider: 'p', model: 'open' }, { provider: 'p', model: 'blocked' }],
    })).resolves.toEqual({ provider: 'p', model: 'blocked' });
  });
});
