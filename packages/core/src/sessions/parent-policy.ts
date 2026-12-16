/**
 * F-P4 (REPORT.md): удаление сессии-родителя **не должно** молча снимать
 * унаследованную политику с живых детей.
 *
 * Наследование прав по `parentId` — живое (ADR-029, chain-no-copy): правила
 * предков читаются в момент проверки, в `settings.permission` ребёнка их нет.
 * Поэтому при удалении родителя `resolveEffectivePermission` на висячем
 * `parentId` делает `break` (fail-open — иначе одна битая ссылка гасила бы
 * весь ход), и ребёнок продолжает работать уже с базой инстанса, то есть его
 * политика **ослабляется** — без события и без записи в аудит.
 *
 * Решение: материализация. Перед удалением сессии её **эффективные** правила
 * (собственные + предковые, root→leaf, **без** `fallback` инстанса — иначе
 * дефолты «замёрзли» бы в сессии) вливаются в `settings.permission.rules`
 * детей снимком на момент удаления. Итог:
 * - эффективные правила детей не меняются (проверка прав видит то же самое);
 * - `parentId` у детей остаётся как есть — структуру дерева не меняем;
 * - собственные правила ребёнка приоритетнее предковых по тому же ключу —
 *   ровно как при слиянии root→leaf в резолвере.
 *
 * Модуль не импортируется `SessionManager` (иначе цикл): менеджер только
 * вызывает хук `onSessionDeleting` из опций, а сборка зависимостей связывает
 * их вместе.
 */
import type {
  PermissionConfig,
  PermissionRule,
  PermissionRuleMeta,
  Session,
  SessionSettings,
} from '@itphx/synth-shared';

import { warning } from '../logger.js';
import {
  resolveEffectivePermission,
} from '../engine/permission/effective.js';
import type {
  MutateMetaOptions,
  MutateMetaResult,
  SessionMeta,
} from '../storage/ports/session-repository.js';

/**
 * Минимум, который нужен материализации от менеджера сессий (структурный
 * контракт: `SessionManager` подходит целиком, тесты подставляют фейк).
 */
export interface SessionManagerLike {
  getSession(sessionId: string): Promise<Session | null>;
  /** ADR-148: метаданные без истории (у `SessionManager` есть). */
  getSessionMeta?(sessionId: string): Promise<Session | null>;
  getChildren(parentId: string, options?: { light?: boolean }): Promise<Array<Pick<Session, 'id'>>>;
  mutateMeta<T>(
    sessionId: string,
    mutator: (meta: SessionMeta) => T,
    opts?: MutateMetaOptions<T>,
  ): Promise<MutateMetaResult<T>>;
}

export interface MaterializeInheritedPolicyParams {
  sessionManager: SessionManagerLike;
  /** Сессия, которая **сейчас** будет удалена (ещё существует в хранилище). */
  parentId: string;
  /**
   * Вызывается по каждому **изменённому** ребёнку с его новыми настройками:
   * событие `session.updated` и запись в журнал решений — снаружи
   * (событийная шина и порт аудита в этот модуль не тянутся).
   */
  onApplied?: (childId: string, settings: SessionSettings) => void | Promise<void>;
}

/** Результат мутатора: изменилось ли что-то и какими стали настройки. */
interface PermissionMerge {
  changed: boolean;
  settings: SessionSettings;
}

/**
 * Канонический вид значения для сравнения «эквивалентно ли»: ключи объектов
 * сортируются рекурсивно — порядок ключей в правилах (`execute_shell` — объект
 * паттернов) не должен выглядеть изменением.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source).sort().map((key) => [key, canonical(source[key])]),
    );
  }
  return value;
}

/** Эквивалентны ли два конфига прав (правила + `askTimeoutMs`). */
function isSamePermission(
  current: PermissionConfig | undefined,
  next: PermissionConfig,
): boolean {
  const shape = (config: PermissionConfig | undefined): string =>
    JSON.stringify(
      canonical({
        rules: config?.rules ?? {},
        askTimeoutMs: config?.askTimeoutMs ?? null,
      }),
    );
  return shape(current) === shape(next);
}

/**
 * Материализовать правила предков удаляемой сессии в её живых детей.
 *
 * Возвращает число изменённых детей. Best-effort: сбой по ребёнку не
 * прерывает обход и **не отменяет** удаление сессии (только warn) — удаление
 * важнее, а политика ребёнка, которую не удалось зафиксировать, останется
 * прежней (fail-open резолвера, как и был).
 */
export async function materializeInheritedPolicyForChildren(
  params: MaterializeInheritedPolicyParams,
): Promise<number> {
  const { sessionManager, parentId, onApplied } = params;

  /** Загрузчик сессий для резолвера цепочки (метаданные, без истории). */
  const load = async (sessionId: string): Promise<Session | null> => {
    const meta = sessionManager.getSessionMeta
      ? await sessionManager.getSessionMeta(sessionId)
      : await sessionManager.getSession(sessionId);
    return meta ?? null;
  };

  let deleted: Session | null;
  try {
    deleted = await load(parentId);
  } catch (err) {
    warning(
      'PERMISSION',
      `F-P4: сессию ${parentId} не прочитали перед удалением — правила детей не материализованы: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return 0;
  }
  // Сессии уже нет — материализовать нечего.
  if (!deleted) return 0;

  // Резолв **самой удаляемой** сессии: её эффективные правила — ровно то, что
  // дети наследуют от неё сегодня (её собственные `rules` + правила её предков,
  // root→leaf). Без её собственных правил материализация не закрывала бы
  // главную дыру F-P4: дети потеряли бы то, что унаследовали от удаляемого
  // родителя.
  //
  // `fallback` **не** передаём: нужны только правила цепочки — дефолты
  // инстанса в сессию не «замораживаем» (иначе база политики разошлась бы с
  // инстансом). Ошибки/циклы цепочки резолвер гасит сам (fail-open +
  // `warning`), поэтому здесь исключений не ждём.
  const inherited = await resolveEffectivePermission({ session: deleted, getSession: load });
  const inheritedRules: Record<string, PermissionRule> = inherited.rules ?? {};
  if (Object.keys(inheritedRules).length === 0) return 0;
  // ADR-029: метаданные унаследованных allow-правил (автор/время) переносятся
  // вместе с правилами — только для тулов, которые реально пришли от
  // предка (собственное правило ребёнка приоритетнее и заменяет тул целиком).
  const inheritedRuleMeta: PermissionRuleMeta[] = deleted.settings.permissionRuleMeta ?? [];

  let children: Array<Pick<Session, 'id'>>;
  try {
    children = await sessionManager.getChildren(parentId, { light: true });
  } catch (err) {
    warning(
      'PERMISSION',
      `F-P4: дети сессии ${parentId} не прочитаны — правила не материализованы: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return 0;
  }

  let applied = 0;
  for (const child of children) {
    try {
      const result = await sessionManager.mutateMeta<PermissionMerge>(
        child.id,
        (meta) => {
          const own = meta.settings?.permission;
          // Слияние root→leaf: предковые ключи, затем собственные (ребёнок
          // приоритетнее). Правило-объект (`execute_shell`) заменяется целиком —
          // ровно как в `resolveEffectivePermission`.
          const next: PermissionConfig = {
            rules: { ...inheritedRules, ...(own?.rules ?? {}) },
            askTimeoutMs: own?.askTimeoutMs ?? inherited.askTimeoutMs,
          };
          if (isSamePermission(own, next)) {
            return { changed: false, settings: meta.settings };
          }
          const ownTools = new Set(Object.keys(own?.rules ?? {}));
          const nextMeta = new Map<string, PermissionRuleMeta>();
          for (const entry of meta.settings.permissionRuleMeta ?? []) {
            nextMeta.set(`${entry.tool}\u0000${entry.pattern ?? ''}`, entry);
          }
          for (const entry of inheritedRuleMeta) {
            if (ownTools.has(entry.tool)) continue;
            if (inheritedRules[entry.tool] === undefined) continue;
            const key = `${entry.tool}\u0000${entry.pattern ?? ''}`;
            if (!nextMeta.has(key)) nextMeta.set(key, { ...entry });
          }
          const settings: SessionSettings = { ...meta.settings, permission: next };
          if (nextMeta.size > 0) settings.permissionRuleMeta = [...nextMeta.values()];
          else delete settings.permissionRuleMeta;
          meta.settings = settings;
          return { changed: true, settings: meta.settings };
        },
        // Пустая запись не нужна: без изменения — ни строки, ни `updatedAt`
        // (служебная материализация не «оживляет» сессию в списках).
        { shouldWrite: (value) => value.changed, touchUpdatedAt: false },
      );
      if (!result.found || !result.value.changed) continue;
      applied += 1;
      await onApplied?.(child.id, result.value.settings);
    } catch (err) {
      // Один ребёнок не должен мешать остальным (и тем более — удалению).
      warning(
        'PERMISSION',
        `F-P4: унаследованные правила не материализованы в сессию ${child.id}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return applied;
}
