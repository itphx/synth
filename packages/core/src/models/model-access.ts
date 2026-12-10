/**
 * ACL моделей: единый резолвер доступа к модели по ролям/пользователям/группам
 * (п.2 «ограничение доступа к моделям», решение владельца).
 *
 * ## Правило (одно на весь код)
 *
 * Дефолт — **модель доступна всем**. Ограничение включается явным списком:
 * ACL «активен», если задан хотя бы один непустой `allow*` **или** `denyRoles`);
 * неактивный ACL не ограничивает никого.
 *
 * Активный ACL: доступ = (`allowRoles` пуст **или** роль в списке) **И**
 * (`allowUsers` пуст **или** `userId` в списке) **И** (`allowGroups` пуст
 * **или** пересечение групп) **И** роль **не** в `denyRoles`.
 *
 * `ADMIN` и сквозной `LEAD` — **bypass**: видят и используют модель всегда
 * (иначе администратор запирает сам себя, а «сквозной обзор» перестаёт быть
 * сквозным). Сессия без владельца (standalone `local`) — доступна.
 *
 * ## Где применяется
 *
 * Один модуль — одна правда: сервер (список каталога, приём промпта, установка
 * пары в настройки сессии), WS-канал `send_message`, тул `task` и движок
 * (шаг подготовки хода, fail-closed) спрашивают **его**, а не каждый своё
 * правило. Иначе UI показал бы модель, а ход упал (или наоборот).
 *
 * ## Кого проверяем
 *
 * Принципал — **владелец сессии**, а не запросивший (`resolveSessionModelAccessPrincipal`):
 * ход исполняется от имени владельца, и поведение HTTP/WS/движка не должно
 * расходиться («202, а потом отказ»). `ADMIN`/`LEAD`-bypass считается по ролям
 * владельца; автоматизации (cron/таймеры/фон) идут с ролями из профиля и **без
 * групп** — ограничение «только по группам» для них fail-closed (осознанно).
 */
import type { ModelAccess, ModelConfig } from '@itphx/synth-shared';
import { LOCAL_USER_ID } from '../server/local-owner.js';

/**
 * Принципал проверки ACL — кто запрашивает модель.
 *
 * `roles` — роли инстанса (`GlobalRole`), `groups` — снимок групп из claim'а
 * IdP (`User.groups` / `Session`-принципал хода). Группы **не**
 * пересчитываются: тот же снимок, что у прав проекта (ADR-140 Ф2).
 */
export interface ModelAccessPrincipal {
  userId?: string;
  roles?: readonly string[];
  groups?: readonly string[];
}

/**
 * Роли, которым ACL модели не указ: `ADMIN` (управляет каталогом) и `LEAD`
 * (сквозной обзор инстанса — то же правило, что у сессий и проектов).
 */
export const MODEL_ACCESS_BYPASS_ROLES: readonly string[] = ['ADMIN', 'LEAD'];

/** Опции проверки: переопределение bypass-ролей (тесты/особые контуры). */
export interface CanUseModelOptions {
  /** Роли, которые всегда имеют доступ; не заданы — `MODEL_ACCESS_BYPASS_ROLES`. */
  bypassRoles?: readonly string[];
}

/** Модель-носитель ACL: полная запись каталога либо её срез (тесты/движок). */
export type ModelAccessHolder = Pick<ModelConfig, 'access'>;

/** Список строк из «мусора»: нестроковые/пустые значения игнорируются. */
function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (value === '' || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

/**
 * Нормализация ACL из хранилища: запись читается как `unknown` (JSON-файл мог
 * быть правлен руками), нестроковые/пустые id игнорируются, пустые списки
 * снимаются. `undefined` — ограничения нет.
 *
 * Почему нормализуем на чтении, а не доверяем типу: `ModelConfig.access` лежит
 * в JSON-документе каталога; мусор в нём не должен ни падать, ни превращаться
 * в «доступ запрещён всем» (например `allowUsers: [123]` — просто нет такого
 * пользователя, но и не активный список).
 */
export function normalizeModelAccess(raw: unknown): ModelAccess | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const access: ModelAccess = {};
  const allowRoles = stringList(source.allowRoles);
  const allowUsers = stringList(source.allowUsers);
  const allowGroups = stringList(source.allowGroups);
  const denyRoles = stringList(source.denyRoles);
  if (allowRoles.length > 0) access.allowRoles = allowRoles;
  if (allowUsers.length > 0) access.allowUsers = allowUsers;
  if (allowGroups.length > 0) access.allowGroups = allowGroups;
  if (denyRoles.length > 0) access.denyRoles = denyRoles;
  return Object.keys(access).length > 0 ? access : undefined;
}

/**
 * Активен ли ACL: ограничение включено явным списком.
 *
 * Непустой `access` без единого непустого списка (`{}`, `{ allowUsers: [] }`)
 * ограничением **не** считается — это «ограничения нет», а не «никому».
 */
export function isModelAccessRestricted(access: ModelAccess | null | undefined): boolean {
  const normalized = normalizeModelAccess(access);
  return normalized !== undefined;
}

/**
 * Доступна ли модель принципалу.
 *
 * `model` пуст (нет записи каталога) — `true`: не блокируем (как и у
 * `MODEL_DISABLED`: нет записи — не повод отказывать).
 * `principal` не задан (сессия без владельца — standalone `local`) — `true`.
 */
export function canUseModel(
  model: ModelAccessHolder | null | undefined,
  principal: ModelAccessPrincipal | null | undefined,
  opts?: CanUseModelOptions,
): boolean {
  const access = normalizeModelAccess(model?.access);
  if (!access) return true;
  if (!principal) return true;

  const bypass = opts?.bypassRoles ?? MODEL_ACCESS_BYPASS_ROLES;
  const roles = principal.roles ?? [];
  if (bypass.length > 0 && roles.some((role) => bypass.includes(role))) return true;

  const denyRoles = access.denyRoles ?? [];
  if (denyRoles.length > 0 && roles.some((role) => denyRoles.includes(role))) return false;

  const allowRoles = access.allowRoles ?? [];
  if (allowRoles.length > 0 && !roles.some((role) => allowRoles.includes(role))) return false;

  const allowUsers = access.allowUsers ?? [];
  if (allowUsers.length > 0) {
    const userId = principal.userId?.trim();
    if (!userId || !allowUsers.includes(userId)) return false;
  }

  const allowGroups = access.allowGroups ?? [];
  if (allowGroups.length > 0) {
    const groups = principal.groups ?? [];
    if (!groups.some((group) => allowGroups.includes(group))) return false;
  }

  return true;
}

/**
 * Фильтр списка моделей для принципала (`GET /api/v2/models`, тул
 * `list_models`, селект модели в чате).
 */
export function filterModelsByAccess<T extends ModelAccessHolder>(
  models: readonly T[],
  principal: ModelAccessPrincipal | null | undefined,
  opts?: CanUseModelOptions,
): T[] {
  return models.filter((model) => canUseModel(model, principal, opts));
}

/** Пара «провайдер/модель» — то, что реально уходит в LLM-вызов. */
export interface ModelPairRef {
  provider?: string;
  model?: string;
}

/** Резолв записи каталога по паре (любая половина может отсутствовать). */
export type ModelAccessLookup = (
  providerName: string,
  modelName: string,
) => ModelAccessHolder | null | undefined;

/**
 * Первая **запрещённая** пара из списка — либо `undefined`, если все доступны.
 *
 * Один вызов на несколько пар сразу: у приёма промпта их две (пара сессии/тела
 * и авторитетная пара агента). Пары с недостающей половиной и пары, которых нет
 * в каталоге, не блокируются (резолв/`MODEL_NOT_IN_CATALOG` — не наша забота:
 * отсутствие записи не повод отказывать, как и у `MODEL_DISABLED`).
 */
export function findForbiddenModelPair(
  pairs: readonly ModelPairRef[],
  lookup: ModelAccessLookup,
  principal: ModelAccessPrincipal | null | undefined,
  opts?: CanUseModelOptions,
): ModelPairRef | undefined {
  for (const pair of pairs) {
    const providerName = pair.provider?.trim();
    const modelName = pair.model?.trim();
    if (!providerName || !modelName) continue;
    const model = lookup(providerName, modelName);
    if (!model) continue;
    if (!canUseModel(model, principal, opts)) {
      return { provider: providerName, model: modelName };
    }
  }
  return undefined;
}

/**
 * Роли локального владельца standalone-инстанса.
 *
 * Инвариант 19: в single-user инстансе человек один и он — администратор
 * (`resolveUserId` → `local`, единственный ключ API = `ADMIN`). Без этого ACL
 * мог бы запереть единственного пользователя модели, которую он же и настроил.
 */
export const LOCAL_OWNER_ROLES: readonly string[] = ['ADMIN'];

/**
 * Носитель владельца для ACL: сессия (или её метаданные) либо «сессия, которую
 * ещё предстоит создать» (`POST /sessions` — владелец известен, документа нет).
 *
 * Владелец — `ownerId` (ADR-075/D5), `userId` — совместимость со старыми
 * записями (сессии, созданные до появления `ownerId`).
 */
export interface ModelAccessOwnerSubject {
  ownerId?: string;
  userId?: string;
}

/**
 * Снимок «кто обращается» — роли и группы из запроса (HTTP/WS) либо из
 * принципала сообщения (движок, ADR-140 Ф2).
 *
 * Снимок применяется **только** если его `userId` совпадает с владельцем: ACL
 * моделей проверяется по принципалу **владельца сессии**, а не запросившего
 * (ADMIN, открывший чужую сессию, не «одалживает» ей свои роли, и наоборот —
 * «202, а потом отказ» на ходе получить нельзя).
 */
export interface ModelAccessPrincipalSnapshot {
  userId?: string;
  roles?: readonly string[];
  groups?: readonly string[];
}

/**
 * Шов ACL моделей для точки входа: запись каталога по паре + источники
 * принципала владельца.
 *
 * Один объект собирается композиционным корнем (`server/app/deps.ts`) и
 * передаётся и HTTP-фабрике сессий, и WS-каналу, и движку — правило доступа не
 * может разъехаться между путями.
 */
export interface ModelAccessGate {
  /** Запись каталога по паре (`undefined`/`null` — записи нет, не блокируем). */
  lookup: ModelAccessLookup;
  /**
   * Роли владельца из профиля (`ProfileStore.loadProfile`) — нужны путям без
   * снимка запроса: cron/таймеры/фон и «чужой» ADMIN в сессии пользователя.
   * Не задан — у владельца-не-`local` ролей нет (fail-closed).
   */
  ownerRoles?: (
    ownerId: string,
  ) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
  /**
   * Является ли id локальным владельцем standalone (в т.ч. legacy-UUID профиля
   * `local`). Не задан — сравнивается с литералом `local`.
   */
  isLocalOwner?: (ownerId: string) => boolean | Promise<boolean>;
}

/** Аргументы резолва принципала владельца сессии для ACL моделей. */
export interface SessionModelAccessPrincipalArgs {
  /** Сессия (или её метаданные) — источник владельца. */
  session: ModelAccessOwnerSubject;
  /** Снимок ролей/групп запросившего либо принципала сообщения. */
  snapshot?: ModelAccessPrincipalSnapshot | null;
  /** Источники принципала (те же, что у точки входа). */
  gate: Pick<ModelAccessGate, 'ownerRoles' | 'isLocalOwner'>;
}

/**
 * Принципал владельца сессии для ACL моделей — **единственное** правило
 * («кто проверяется»), общее для HTTP, WS и движка.
 *
 * - владельца нет (`ownerId`/`userId` пусты) → `null`: не блокируем (сессия без
 *   владельца — standalone `local` до ADR-075/D5, импорт без owner);
 * - снимок относится к самому владельцу (тот же человек) → его роли и группы
 *   берутся из снимка: у запроса это IdP-claim, у хода — принципал сообщения
 *   (ADR-140 Ф2, зафиксирован при приёме ввода);
 * - иначе (ADMIN/LEAD в чужой сессии, cron/таймер/фон) → роли из профиля
 *   владельца, **групп нет** (их взять неоткуда — fail-closed; осознанно:
 *   автоматизация не получает групповой доступ «за человека»);
 * - локальный владелец standalone → роли `ADMIN` (инвариант 19), если снимок
 *   своих ролей не дал.
 */
export async function resolveSessionModelAccessPrincipal(
  args: SessionModelAccessPrincipalArgs,
): Promise<ModelAccessPrincipal | null> {
  const ownerId = args.session.ownerId?.trim() || args.session.userId?.trim();
  if (!ownerId) return null;

  const snapshot = args.snapshot;
  const samePerson = typeof snapshot?.userId === 'string' && snapshot.userId.trim() === ownerId;

  const snapshotRoles = samePerson ? (snapshot?.roles ?? []) : [];
  let roles: readonly string[] = snapshotRoles;
  if (roles.length === 0) {
    const isLocal = args.gate.isLocalOwner
      ? await args.gate.isLocalOwner(ownerId)
      : ownerId === LOCAL_USER_ID;
    roles = isLocal
      ? LOCAL_OWNER_ROLES
      : ((await args.gate.ownerRoles?.(ownerId)) ?? []);
  }

  // Группы — только из снимка самого владельца: иного источника у владельца нет
  // (claim IdP живёт в запросе/принципале сообщения, не в профиле).
  const groups = samePerson ? (snapshot?.groups ?? []) : [];

  return { userId: ownerId, roles: [...roles], groups: [...groups] };
}

/** Аргументы проверки пары (пар) на доступ владельцу сессии. */
export interface FindForbiddenModelAccessArgs {
  gate: ModelAccessGate;
  /** Сессия (или её метаданные, либо «будущая» сессия с известным владельцем»). */
  session: ModelAccessOwnerSubject;
  /** Снимок ролей/групп запросившего либо принципала сообщения. */
  snapshot?: ModelAccessPrincipalSnapshot | null;
  /** Проверяемые пары: первая запрещённая — причина отказа. */
  pairs: readonly ModelPairRef[];
}

/**
 * Первая **запрещённая** пара для владельца сессии (`undefined` — доступ есть).
 *
 * Один вызов на все точки принуждения (приём промпта, установка пары в
 * настройки, WS `send_message`, шаг подготовки хода, тул `task`): принципал
 * выводится здесь, а не в каждом вызывающем.
 */
export async function findForbiddenModelAccess(
  args: FindForbiddenModelAccessArgs,
): Promise<ModelPairRef | undefined> {
  const principal = await resolveSessionModelAccessPrincipal({
    session: args.session,
    gate: args.gate,
    ...(args.snapshot ? { snapshot: args.snapshot } : {}),
  });
  return findForbiddenModelPair(args.pairs, args.gate.lookup, principal);
}

