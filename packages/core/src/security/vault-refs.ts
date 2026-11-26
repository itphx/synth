/**
 * PROP-145 (закрытие долга фазы 4b): **обратный индекс ссылок из сессий на vault**.
 *
 * Сессия хранит не значения секретов, а ссылки (`Session.obfuscationRefs`:
 * «плейсхолдер → `{ scope, projectId, secretId }`», шаг 4a). Пока такого
 * индекса не было, TTL-чистка авто-секретов (`security/vault-gc.ts`) считала
 * ссылками только реестр MCP и могла удалить запись, на которую ссылается
 * сессия: её плейсхолдер после этого перестал бы разворачиваться.
 *
 * Индекс собирается **только из метаданных** сессий (история, вложения, тулы не
 * читаются): источник — лёгкий список (`SessionManager.listSessions`, порт
 * `SessionRepository.listLight`). Значения секретов сюда не попадают по
 * определению: в ссылке их нет — только id записи.
 *
 * Модуль сознательно не знает ни `SessionManager`, ни слоя хранения: он
 * принимает **структурный** источник (объект с `listSessions` либо `listLight`),
 * поэтому им пользуются и doctor/CLI (порт хранения), и тесты (стаб), и любой
 * будущий потребитель без протягивания зависимостей.
 */

import type { ObfuscationSecretRef } from '@itphx/synth-shared';

/** Минимум сведений о сессии, нужный индексу: ссылки на записи vault. */
export interface SessionSecretRefHolder {
  obfuscationRefs?: Record<string, ObfuscationSecretRef> | undefined;
  /** id сессии (для обратного индекса «кто ссылается» — человеку нужен адрес). */
  id?: string;
  /** Заголовок сессии (для показа в UI; значения секрета не касается). */
  title?: string;
}

/**
 * Источник метаданных сессий.
 *
 * - `listSessions` — `SessionManager.listSessions` (лёгкий список, второй
 *   аргумент — `includeArchived`): предпочтительный путь;
 * - `listLight` — порт хранения `SessionRepository.listLight` (когда менеджера
 *   под рукой нет: CLI/doctor собирают стор напрямую).
 *
 * Достаточно любого из методов; оба — лёгкие (без истории).
 */
export interface SessionSecretRefSource {
  /**
   * Метод-стиль (не свойство-стрелка) сознательно: параметры методов в TS
   * бивариантны, поэтому `SessionManager.listSessions` (свой типизированный
   * фильтр) структурно подходит к этому источнику без обёрток/приведений.
   */
  listSessions?(
    filter?: unknown,
    options?: { includeArchived?: boolean },
  ): Promise<readonly SessionSecretRefHolder[]>;
  listLight?(): Promise<readonly SessionSecretRefHolder[]>;
}

export interface CollectSessionSecretRefsOptions {
  /**
   * Учитывать архивные сессии. По умолчанию **да**: архив — это «сессия
   * закрыта», а не «ссылки больше нет»; её плейсхолдеры должны оставаться
   * разворачиваемыми (удаляет записи только явное действие человека).
   */
  includeArchived?: boolean;
}

/**
 * Форма ссылки проверяется на входе: `obfuscationRefs` приходят из документа
 * сессии (файл/БД/импорт), поэтому «мусор» в поле — это «ссылки нет», а не
 * повод упасть или, наоборот, защитить несуществующую запись.
 */
export function isObfuscationSecretRef(value: unknown): value is ObfuscationSecretRef {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as { scope?: unknown; secretId?: unknown };
  const scopeOk = ref.scope === 'instance' || ref.scope === 'project';
  return scopeOk && typeof ref.secretId === 'string' && ref.secretId.trim() !== '';
}

/** Сессия, в метаданных которой есть ссылка на конкретную запись vault. */
export interface SessionSecretRefMatch {
  /** id сессии (пустой у источника без id — тогда запись всё равно не теряется). */
  id: string;
  /** Заголовок сессии (`''`, если его нет). */
  title: string;
}

/**
 * Сессии, ссылающиеся на запись vault ({@link collectSessionSecretRefs}, но в
 * обратную сторону).
 *
 * Используется там, где нужен **список потребителей** секрета, а не только
 * факт «кто-то ссылается» (`GET /api/v2/secrets/:id/refs`, UI-карточка записи).
 * Собирается только по метаданным (лёгкий список сессий): истории, вложения и
 * тулы не читаются, значений секретов в ссылке нет по конструкции.
 */
export async function findSessionsReferencingSecret(
  source: SessionSecretRefSource,
  secretId: string,
  opts: CollectSessionSecretRefsOptions = {},
): Promise<SessionSecretRefMatch[]> {
  if (secretId.trim() === '') return [];
  const sessions = await _listSessions(source, opts);
  const matches: SessionSecretRefMatch[] = [];
  for (const session of sessions) {
    const refs = session?.obfuscationRefs;
    if (!refs || typeof refs !== 'object') continue;
    const hit = Object.values(refs).some(
      (ref) => isObfuscationSecretRef(ref) && ref.secretId === secretId,
    );
    if (!hit) continue;
    const id = (session.id ?? '').trim();
    // Без id сессию нельзя адресовать, но и «ссылки нет» утверждать нельзя:
    // отдаём запись, чтобы удаление не прошло молча.
    matches.push({ id, title: (session.title ?? '').trim() });
  }
  return matches;
}

/**
 * Ссылки на записи vault из метаданных **всех** сессий (`Set<secretId>`).
 *
 * Ошибки источника не глотаются: fail-open («ссылок нет») разрешил бы удалить
 * живые записи, поэтому решение об обработке (skipped/ошибка) принимает
 * вызывающий.
 */
export async function collectSessionSecretRefs(
  source: SessionSecretRefSource,
  opts: CollectSessionSecretRefsOptions = {},
): Promise<Set<string>> {
  const sessions = await _listSessions(source, opts);
  const ids = new Set<string>();
  for (const session of sessions) {
    const refs = session?.obfuscationRefs;
    if (!refs || typeof refs !== 'object') continue;
    for (const ref of Object.values(refs)) {
      if (isObfuscationSecretRef(ref)) ids.add(ref.secretId);
    }
  }
  return ids;
}

/** Лёгкий список сессий из источника (менеджер приоритетнее порта). */
async function _listSessions(
  source: SessionSecretRefSource,
  opts: CollectSessionSecretRefsOptions,
): Promise<readonly SessionSecretRefHolder[]> {
  const includeArchived = opts.includeArchived !== false;
  if (typeof source?.listSessions === 'function') {
    return await source.listSessions(undefined, { includeArchived });
  }
  if (typeof source?.listLight === 'function') {
    return await source.listLight();
  }
  // Источник без методов — ошибка программиста: «пустой индекс» здесь означал бы
  // «можно удалять всё», то есть тихую потерю ссылок.
  throw new Error(
    'collectSessionSecretRefs: источник не предоставляет listSessions/listLight',
  );
}
