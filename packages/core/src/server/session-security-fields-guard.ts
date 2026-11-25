// F-P2 (security-аудит, HIGH): security-поля сессии — привилегия на ГРАНИЦЕ, а
// не «общий write-доступ к ресурсу» (инвариант 16 корневого AGENTS.md).
//
// Доступ к самой сессии (403/404) решает ЕДИНЫЙ prefix-guard
// (`session-access-guard.ts`): вид доступа выводится из HTTP-метода, поэтому
// `PATCH /sessions/:id` доступен любому, кто вправе **редактировать содержимое
// проекта** (OWNER/EDITOR). Для обычных полей (заголовок, иконка, температура,
// модель) это верно — это содержимое сессии/проекта.
//
// Security-поля — другой класс: `settings.permission` (правила allow/deny/ask
// инструментов), `settings.mcpToolSettings` (доступность MCP-инструментов по
// режимам), `settings.executorProfile` и `settings.browserProfile` (в каком
// контуре исполняется код). Их правка **ослабляет политику исполнения** чужой
// сессии: ходы владельца начинают идти без подтверждений и вне периметра. Через
// живое наследование (ADR-029, `parentId`) эффект расходится и на потомков
// сессии. Поэтому правило отдельное и уже́: владелец сессии, сессия без
// владельца (legacy/standalone) или сквозной доступ инстанса (ADMIN/LEAD).
//
// Ключевое отличие от «просто наличия ключа»: блокируется только **фактическое
// изменение значения**. UI присылает `settings` целиком снимком
// (`SessionSettingsTab` — `{ ...session.settings, permission: nextPermission }`),
// поэтому «эхо» неизменённого `permission` при правке температуры не должно
// давать 403 — сравнение идёт по значению (порядок ключей не важен).
//
// Guard только решает и отвечает 403; тело читается копией запроса
// (`Request.clone()`), поэтому обработчик разбирает его как обычно.

import { createMiddleware } from 'hono/factory';
import type { Context } from 'hono';
import type { Session } from '@itphx/synth-shared';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * Security-поля настроек сессии — **фиксированный список в одном месте**.
 *
 * Список сознательно короткий и явный (не «всё, кроме разрешённого»): новое
 * поле, влияющее на политику исполнения, должно попасть сюда правкой кода, а не
 * автоматически стать доступным участнику проекта.
 */
export const SESSION_SECURITY_SETTINGS_FIELDS = [
  /** ADR-029: правила allow/deny/ask инструментов (и `askTimeoutMs`). */
  'permission',
  /** ADR-071 §2.3: доступность MCP-инструментов по режимам plan/act. */
  'mcpToolSettings',
  /** PROP-135 Ф4a: профиль исполнения (в каком контуре исполняется код). */
  'executorProfile',
  /** PROP-135: браузерный профиль (в каком браузерном пуле работает агент). */
  'browserProfile',
] as const;

/** Имя security-поля настроек сессии. */
export type SessionSecuritySettingsField = (typeof SESSION_SECURITY_SETTINGS_FIELDS)[number];

/** Локализуемые сообщения guard'а security-полей (core — литералы, backend — i18n). */
export interface SessionSecurityFieldsMessages {
  forbidden: (c: Context) => string;
}

export interface SessionSecurityFieldsGuardOptions {
  /** Имя path-параметра с id сессии (`id` в sessions). */
  param?: string;
  /**
   * Загрузка сессии по id — достаточно **метаданных** (ADR-148: `getSessionMeta`,
   * история не читается: правилу нужны только `ownerId`/`userId`/`settings`).
   */
  resolveSession: (id: string) => Promise<Session | null>;
  /** id пользователя запроса (core — `local`; backend — id из AuthKit). */
  resolveUserId: (c: Context) => string | Promise<string>;
  /**
   * Сквозной доступ инстанса (ADMIN/LEAD): правка security-полей чужой сессии
   * разрешена — то же решение, что у prefix-guard (`opts.resolveElevated`).
   */
  resolveElevated?: (c: Context) => boolean | Promise<boolean>;
  messages: SessionSecurityFieldsMessages;
  /**
   * id, для которых локальная проверка невозможна (remote-ref `remote:<uuid>`) —
   * запрос пропускается: политику меняет удалённая сторона (ADR-042).
   */
  skipForId?: (id: string) => boolean;
}

/**
 * Тело запроса для проверки «меняется ли security-поле». Читается **копия**
 * (`Request.clone()`), поэтому обработчик разбирает тело как обычно.
 */
async function readRequestBody(c: Context): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = c.req.raw;
    if (!raw.body) return undefined;
    const parsed = (await raw.clone().json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Нормализация значения security-поля перед сравнением.
 *
 * Профили (`executorProfile`/`browserProfile`) нормализуются обработчиком
 * `PATCH /:id`: пустая строка — явный **сброс** до `undefined` (наследование
 * агент→проект→инстанс). Сравнивать `''` и `undefined` как разные значения
 * значило бы отвечать 403 на no-op сброс, поэтому обе формы — «не задано».
 */
function normalizeSecurityFieldValue(field: SessionSecuritySettingsField, value: unknown): unknown {
  if (field === 'executorProfile' || field === 'browserProfile') {
    if (value === undefined || value === null || value === '') return undefined;
    return value;
  }
  return value;
}

/**
 * Канонический ключ значения для сравнения по значению.
 *
 * Порядок ключей объекта не важен (сортировка), `undefined`-значения
 * эквивалентны отсутствию ключа (снимок из хранилища/JSON их не содержит).
 * Собственная нормализация, а не `JSON.stringify` напрямую: последний зависит от
 * порядка вставки, и «эхо» снимка с другим порядком ключей выглядело бы
 * изменением. Новых зависимостей не требуется.
 */
export function canonicalSettingsValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalSettingsValue).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const parts = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalSettingsValue(record[key])}`);
    return `{${parts.join(',')}}`;
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  // function/symbol/bigint в теле HTTP-запроса не встречаются — сравниваем как есть.
  return String(value);
}

/**
 * Какие security-поля запроса **фактически меняют** значение сессии.
 *
 * Возвращает только реальные изменения: `settings` UI присылает снимком, и
 * неизменённое значение в теле — не повод для 403 (регресс на «эхо» снимка).
 */
export function changedSecurityFields(
  current: Record<string, unknown> | undefined,
  requested: Record<string, unknown>,
): SessionSecuritySettingsField[] {
  const changed: SessionSecuritySettingsField[] = [];
  for (const field of SESSION_SECURITY_SETTINGS_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(requested, field)) continue;
    const next = canonicalSettingsValue(normalizeSecurityFieldValue(field, requested[field]));
    const prev = canonicalSettingsValue(normalizeSecurityFieldValue(field, current?.[field]));
    if (next !== prev) changed.push(field);
  }
  return changed;
}

/**
 * Guard уровня маршрута: кто вправе менять security-поля сессии
 * (`PATCH /api/v2/sessions/:id`).
 *
 * Правило: владелец сессии, сессия без владельца (legacy/standalone) либо
 * сквозной доступ инстанса (ADMIN/LEAD). Иначе — `403 FORBIDDEN`, значение в
 * сессии не меняется (проверка стоит до обработчика, до мутации).
 *
 * Не `mode`-поля и не «наличие ключа»: запрос без security-полей и запрос с
 * неизменённым снимком проходят как раньше (прежнее поведение PATCH — в силе).
 */
export function createSessionSecurityFieldsGuard(opts: SessionSecurityFieldsGuardOptions): Middleware {
  const param = opts.param ?? 'id';
  return createMiddleware(async (c, next) => {
    const id = c.req.param(param);
    if (!id || opts.skipForId?.(id)) {
      await next();
      return;
    }
    const body = await readRequestBody(c);
    const settings = body?.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      // Security-поля не передаются — правило не применяется.
      await next();
      return;
    }
    const session = await opts.resolveSession(id);
    if (!session) {
      // Сессии нет — 404 отдаёт обработчик (код ответа не подменяем).
      await next();
      return;
    }
    const changed = changedSecurityFields(
      session.settings as unknown as Record<string, unknown> | undefined,
      settings as Record<string, unknown>,
    );
    if (changed.length === 0) {
      await next();
      return;
    }
    const owner = session.ownerId ?? session.userId;
    // Сессия без владельца (legacy-данные/standalone) — распоряжается запрос.
    if (!owner) {
      await next();
      return;
    }
    if (owner === (await opts.resolveUserId(c))) {
      await next();
      return;
    }
    // Сквозной доступ инстанса (ADMIN/LEAD) — осознанное решение (матрица IDOR).
    if ((await opts.resolveElevated?.(c)) ?? false) {
      await next();
      return;
    }
    return c.json({ error: { code: 'FORBIDDEN', message: opts.messages.forbidden(c) } }, 403);
  });
}
