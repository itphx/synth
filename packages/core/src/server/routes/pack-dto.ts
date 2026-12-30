/**
 * PROP-165 §3 / ADR-086 §5: DTO записи пака и UI-часть записи аддона.
 *
 * Вынесено из `packs.ts` (ADR-095 — ратчет размера файлов, «сначала вынос
 * шва»): сборка DTO установки (`GET /`, `GET /:name`) с `provides.ui` и
 * `uiBaseUrl`, разбор/валидация поля `uiBaseUrl` (тело установки и
 * `PUT /:name/ui-base-url`) и сам обработчик правки адреса стенда UI аддона.
 */
import type { Context } from 'hono';
import { packUiProvidesSchema, summarizePackAuthority, nowISO } from '@itphx/synth-shared';
import type { PackAuthoritySummary, PackUiProvides } from '@itphx/synth-shared';
import type { PackInstallation, PackRepository } from '../../storage/ports/pack-repository.js';
import type { PacksChangedHook } from '../../events/packs-events.js';
import { normalizePackUiBaseUrl, rawProvides } from './pack-manifest.js';

/**
 * PROP-165 §3: нормализованный `provides.ui` манифеста — только если панели
 * объявлены (`panels.length > 0`); битый/пустой `ui` → `undefined` (поле в DTO
 * не появляется).
 */
export function uiProvidesOf(manifest: unknown): PackUiProvides | undefined {
  const raw = rawProvides(manifest).ui;
  if (raw === undefined || raw === null) return undefined;
  const parsed = packUiProvidesSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return parsed.data.panels.length > 0 ? parsed.data : undefined;
}

/**
 * Сводка контента полномочий пакета (`provides.authority`, ADR-106 Ф5).
 *
 * `undefined` — пакет полномочий **не** приносит (в ответе поля нет, чтобы не
 * шуметь в списке установок). Иначе — данные (роли/действия/цели/агенты и
 * итоги), из которых видно, **что именно** пакет добавит в политику инстанса.
 */
export function authoritySummaryOf(provides: unknown): PackAuthoritySummary | undefined {
  const summary = summarizePackAuthority(provides);
  const totals = summary.totals;
  if (totals.roles === 0 && totals.actions === 0 && totals.targets === 0 && totals.agents === 0) {
    return undefined;
  }
  return summary;
}

/** DTO одной установки в списке (`GET /`). */
export function packSummaryDtoOf(pack: PackInstallation): Record<string, unknown> {
  // ADR-106 Ф5: сводка контента полномочий пакета (роли/действия/цели).
  const authority = authoritySummaryOf(rawProvides(pack.manifest));
  // PROP-165 §3: UI-панели аддона (только при непустом списке панелей).
  const ui = uiProvidesOf(pack.manifest);
  return {
    name: pack.name,
    version: pack.version,
    kind: pack.kind,
    ...(pack.packType ? { packType: pack.packType } : {}),
    ...(pack.description ? { description: pack.description } : {}),
    status: pack.status,
    requiresApproval: pack.requiresApproval,
    provides: pack.provides,
    ...(authority ? { authority } : {}),
    ...(ui ? { ui } : {}),
    ...(pack.uiBaseUrl ? { uiBaseUrl: pack.uiBaseUrl } : {}),
    ...(pack.secretBindings && pack.secretBindings.length > 0
      ? { secretBindings: pack.secretBindings }
      : {}),
    ...(pack.pendingSecretBindings && pack.pendingSecretBindings.length > 0
      ? { pendingSecretBindings: pack.pendingSecretBindings }
      : {}),
    installedAt: pack.installedAt,
    updatedAt: pack.updatedAt,
    ...(pack.installedBy ? { installedBy: pack.installedBy } : {}),
  };
}

/** DTO одной установки (`GET /:name`, ответ `PUT /:name/ui-base-url`). */
export function packDetailDto(pack: PackInstallation): Record<string, unknown> {
  // ADR-106 Ф5: в деталях видно, какие роли/действия/цели приносит пакет.
  const authority = authoritySummaryOf(rawProvides(pack.manifest));
  const ui = uiProvidesOf(pack.manifest);
  return {
    ...pack,
    ...(authority ? { authority } : {}),
    ...(ui ? { ui } : {}),
    ...(pack.uiBaseUrl ? { uiBaseUrl: pack.uiBaseUrl } : {}),
  };
}

/**
 * PROP-165 §3: разбор поля `uiBaseUrl` (тело установки / `PUT /:name/ui-base-url`):
 * `null`/пустая строка — снять поле; отсутствие допустимо только если
 * `allowAbsent` (установка — сохраняется прежнее значение).
 */
export function parseUiBaseUrlInput(
  raw: unknown,
  opts: { allowAbsent?: boolean } = {},
):
  | { ok: true; provided: boolean; value?: string }
  | { ok: false; problem: string } {
  if (raw === undefined) {
    if (opts.allowAbsent) return { ok: true, provided: false };
    return { ok: false, problem: 'uiBaseUrl: обязательное поле (строка http(s) или null)' };
  }
  if (raw === null || raw === '') return { ok: true, provided: true, value: undefined };
  const normalized = normalizePackUiBaseUrl(raw);
  if ('problem' in normalized) return { ok: false, problem: normalized.problem };
  return { ok: true, provided: true, value: normalized.value };
}

/**
 * PROP-165 §3: вызывающий — администратор инстанса?
 *
 * Дефолт — по ролям пользователя из контекста (`c.get('user')`): без
 * пользователя/ролей — fail-closed (`false`). Standalone `requireAuth`
 * (`createLocalAuth`) кладёт локального владельца с ролью `ADMIN`.
 */
export function isPackAdminCaller(
  c: Context,
  isAdminCaller?: (c: Context) => boolean,
): boolean {
  if (isAdminCaller) return isAdminCaller(c);
  const user = c.get('user') as { roles?: unknown } | undefined;
  return Array.isArray(user?.roles) && user.roles.includes('ADMIN');
}

/** Сообщения валидации/прав `uiBaseUrl` при установке пакета. */
export interface UiBaseUrlInstallMessages {
  invalidBody: (c: Context) => string;
  uiBaseUrlAdminOnly: (c: Context) => string;
}

/**
 * ADR-164: `secretValues` в теле установки/одобрения — только ADMIN.
 *
 * Значения создают/ротируют **instance**-секрет vault
 * (`pack-<slug>-<hash>-<secretName>`), а `writeGuard` установки пропускает
 * и scoped-кредит (`automation:install`): без ADMIN-гейта установщик мог бы
 * записать секрет инстанса в обход прав (как и `uiBaseUrl` в том же теле).
 * Пустой `secretValues` (нет ни одного значения) — не ошибка.
 */
export function resolveInstallSecretValues(
  c: Context,
  secretValues: Record<string, string>,
  messages: { secretValuesAdminOnly: (c: Context) => string },
  isAdminCaller?: (c: Context) => boolean,
): Response | null {
  if (Object.keys(secretValues).length === 0) return null;
  if (isPackAdminCaller(c, isAdminCaller)) return null;
  return c.json(
    { error: { code: 'FORBIDDEN', message: messages.secretValuesAdminOnly(c) } },
    403,
  );
}

/**
 * PROP-165 §3: разбор `uiBaseUrl` в теле установки (`POST /api/v2/packs`).
 *
 * Поле `uiBaseUrl` (в т.ч. `null`/пустая строка) в теле установки допускается
 * **только** от ADMIN: `writeGuard` установки пропускает и scoped-кредит
 * (`automation:install`), а адрес стенда UI включает SSRF-прокси для всех
 * пользователей. Без поля — установка как раньше.
 */
export function resolveInstallUiBaseUrl(
  c: Context,
  body: unknown,
  messages: UiBaseUrlInstallMessages,
  isAdminCaller?: (c: Context) => boolean,
):
  | { ok: true; provided: boolean; value?: string }
  | { ok: false; response: Response } {
  const raw =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as { uiBaseUrl?: unknown }).uiBaseUrl
      : undefined;
  if (raw !== undefined && !isPackAdminCaller(c, isAdminCaller)) {
    return {
      ok: false,
      response: c.json(
        { error: { code: 'FORBIDDEN', message: messages.uiBaseUrlAdminOnly(c) } },
        403,
      ),
    };
  }
  const parsed = parseUiBaseUrlInput(raw, { allowAbsent: true });
  if (!parsed.ok) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.invalidBody(c),
            problems: [parsed.problem],
          },
        },
        400,
      ),
    };
  }
  return parsed;
}

/** Зависимости обработчика правки адреса стенда UI аддона. */
export interface PackUiBaseUrlDeps {
  /** Реестр установок пакетов (ADR-086 §5). */
  packs: PackRepository;
  /** Локализуемые сообщения (backend — i18n, core — литералы). */
  messages: {
    invalidBody: (c: Context) => string;
    packNotFound: (c: Context) => string;
  };
  /**
   * Инвариант 27: мутация записи пака видна второму клиенту (вкладка
   * `addon-panel` перечитывает DTO пака без перезагрузки).
   */
  onPacksChanged?: PacksChangedHook;
}

/**
 * PROP-165 §3: обработчик `PUT /api/v2/packs/:name/ui-base-url` — адрес стенда
 * UI аддона правится в записи пака (`null`/пустая строка — снять поле).
 * Guard (`uiGuard ?? approveGuard`) вешается на маршрут в `packs.ts`.
 */
export function packUiBaseUrlHandler(deps: PackUiBaseUrlDeps): (c: Context) => Promise<Response> {
  const { packs, messages, onPacksChanged } = deps;
  return async (c: Context): Promise<Response> => {
    const body = await c.req.json().catch(() => null);
    const raw =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? (body as { uiBaseUrl?: unknown }).uiBaseUrl
        : undefined;
    if (raw === undefined) {
      return c.json(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: messages.invalidBody(c),
            problems: ['uiBaseUrl: обязательное поле (строка http(s) или null)'],
          },
        },
        400,
      );
    }
    const parsed = parseUiBaseUrlInput(raw);
    if (!parsed.ok) {
      return c.json({ error: { code: 'VALIDATION_ERROR', message: parsed.problem } }, 400);
    }
    const name = c.req.param('name') ?? '';
    const record = await packs.get(name);
    if (!record) {
      return c.json({ error: { code: 'NOT_FOUND', message: messages.packNotFound(c) } }, 404);
    }
    const updated: PackInstallation = { ...record, updatedAt: nowISO() };
    if (parsed.value === undefined) {
      delete updated.uiBaseUrl;
    } else {
      updated.uiBaseUrl = parsed.value;
    }
    await packs.save(updated);
    // Инвариант 27: адрес UI виден второму клиенту (вкладка `addon-panel`
    // перечитывает DTO пака без перезагрузки).
    onPacksChanged?.({ packName: name, action: 'update' });
    const saved = (await packs.get(name)) ?? updated;
    return c.json(packDetailDto(saved));
  };
}
