/**
 * ADR-149 (остаток п.2): настройки секции `recovery` — бюджет
 * автовосстановления прерванных ходов после рестарта инстанса —
 * `/api/v2/settings/recovery`.
 *
 * Контракт:
 * - `GET    /api/v2/settings/recovery` — эффективные значения секции
 *   (`autoResume`, `maxAttempts`, `crashLoop.windowMinutes`,
 *   `crashLoop.maxRestarts`), источник по каждому полю (`sources`) и общий
 *   (`source`), сохранённый runtime-патч (`saved`), база без runtime
 *   (`defaults`), env-фиксация (`envLocked` + `envLockedFields`);
 * - `PUT    /api/v2/settings/recovery` `{…частичный патч…}` — runtime-override
 *   (**частичное** обновление, в т.ч. вложенный `crashLoop`), применяется при
 *   **следующем** старте процесса: бюджет читается один раз в boot-контуре
 *   (`resolveRecoveryBudgetFrom`), поэтому `restartRequired: true`
 *   (инвариант 24 — переинициализация «на лету» не делается);
 * - `DELETE /api/v2/settings/recovery` — сброс runtime всех полей к
 *   env/config/default.
 *
 * ## Приоритет
 *
 * У каждого поля **свой** слой: env (`SYNTH_RECOVERY_*`) > runtime
 * (`settings.json`/PG) > config.yaml `recovery.*` > дефолт схемы (ADR-023,
 * инвариант 10). Env-фиксация проверяется **по полю**: зафиксированный
 * `maxAttempts` блокирует только свою настройку (`PUT {autoResume}` проходит).
 *
 * ## Коды ошибок
 *
 * - `400 VALIDATION_ERROR` — неизвестный ключ, неверный тип/границы
 *   (`autoResume` — boolean; `maxAttempts`/`windowMinutes`/`maxRestarts` —
 *   целые ≥ 1; `crashLoop` — объект, а не массив/скаляр), пустое тело;
 * - `409 ENV_LOCKED` с `fields: RecoverySettingsField[]` — поле зафиксировано
 *   env; **ни одно** поле запроса при этом не применяется (частичный отказ не
 *   оставляет «половину» изменений).
 *
 * Образец — `settings-background.ts` (та же структура deps/options/view/
 * messages и тот же код 409 для env-фиксации).
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { RecoveryConfig } from '@itphx/synth-shared/config';
import { generateId, nowISO } from '@itphx/synth-shared';
import type { SettingsRepository } from '../../storage/ports/settings-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import {
  resolveRecoverySettings,
  type RecoveryBudgetSettings,
  type RecoveryRuntimeSettings,
  type RecoverySettingsField,
  type RecoverySettingsSource,
} from '../../storage/runtime-settings.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Зависимости фабрики. */
export interface RecoverySettingsDeps {
  /** Порт runtime-настроек (`{dataDir}/settings.json` / PG). */
  settingsStore: SettingsRepository;
  /** Секция `recovery` из config.yaml (без runtime; может быть частичной). */
  config?: Partial<RecoveryConfig>;
  /** Аудит изменений (best-effort). */
  securityAudit?: SecurityAuditRepository;
  /** Актор (id пользователя) для записей аудита. */
  resolveActor?: (c: { get(key: 'user'): unknown }) => string;
  /** Env (для env-фиксации значения). */
  env?: NodeJS.ProcessEnv;
}

/** i18n-сообщения (backend передаёт `t(...)`; core — русские дефолты). */
export interface RecoverySettingsMessages {
  /** Общее сообщение валидации поля (`field` — имя поля запроса). */
  invalidField?: (c: Context, field: RecoverySettingsField) => string;
  envLocked?: (c: Context) => string;
}

/** Опции фабрики: guard'ы и сообщения. */
export interface RecoverySettingsOptions {
  /** Guard чтения; по умолчанию — `auth.requireAuth`. Managed — ADMIN. */
  readGuard?: Middleware;
  /** Guard мутаций; по умолчанию — `auth.requireAuth`. Managed — ADMIN. */
  writeGuard?: Middleware;
  messages?: RecoverySettingsMessages;
}

/** Ответ GET/PUT/DELETE — контракт с UI. */
export interface RecoverySettingsView {
  /** Мастер-выключатель автовосстановления прерванных ходов. */
  autoResume: boolean;
  /** Максимум автовосстановлений одного хода. */
  maxAttempts: number;
  /** Детект crash-loop: окно (минуты) и число рестартов в нём. */
  crashLoop: { windowMinutes: number; maxRestarts: number };
  /** Сохранённый runtime-патч (`null` — не задан). */
  saved: RecoveryRuntimeSettings | null;
  /** База без runtime (к чему вернёт `DELETE`). */
  defaults: RecoveryBudgetSettings;
  /** Источник эффективных значений — наиболее специфичный слой среди полей. */
  source: RecoverySettingsSource;
  /** Источник **каждого** поля секции. */
  sources: Record<RecoverySettingsField, RecoverySettingsSource>;
  /** Env зафиксировал хотя бы одно из значений (runtime его не перекрывает). */
  envLocked: boolean;
  /** Поля, зафиксированные env: из UI они `disabled` и не уходят в `PUT`. */
  envLockedFields: RecoverySettingsField[];
  /** Бюджет читается при следующем старте процесса — рестарт требуется. */
  restartRequired: true;
}

const DEFAULT_INVALID_FIELD = (_c: Context, field: RecoverySettingsField): string =>
  `recovery.${field}: некорректное значение`;
const DEFAULT_ENV_LOCKED = (): string =>
  'recovery: задано через переменную окружения — изменение из UI недоступно';

/** Разбор патча: либо валидное частичное обновление, либо ошибка валидации. */
type ParsedPatch =
  | { ok: true; patch: RecoveryRuntimeSettings; fields: RecoverySettingsField[] }
  | { ok: false; field: RecoverySettingsField | null; unknownKey: string | null };

/** Верхнеуровневые ключи тела `PUT` (вложенный `crashLoop` — отдельно). */
const TOP_LEVEL_KEYS = ['autoResume', 'maxAttempts', 'crashLoop'] as const;

/** Вложенные ключи `crashLoop`. */
const CRASH_LOOP_KEYS = ['windowMinutes', 'maxRestarts'] as const;

/**
 * Валидация значения плоского поля секции.
 *
 * `autoResume` — boolean; числовые поля — целые ≥ 1 (границы схемы
 * `recoveryConfigSchema`: `0`/дробное/строка отклоняются).
 */
function isValidFieldValue(field: RecoverySettingsField, value: unknown): boolean {
  if (field === 'autoResume') return typeof value === 'boolean';
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 1;
}

/**
 * Разобрать тело `PUT`: только известные поля, строгие типы и границы.
 *
 * Неизвестный ключ (в т.ч. внутри `crashLoop`) — ошибка: иначе опечатка
 * (`maxAttempt`) молча не применялась бы, а ответ выглядел бы успешным.
 */
function parsePatch(body: unknown): ParsedPatch {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, field: null, unknownKey: null };
  }
  const raw = body as Record<string, unknown>;
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (!(TOP_LEVEL_KEYS as readonly string[]).includes(key)) {
      return { ok: false, field: null, unknownKey: key };
    }
  }
  if (keys.length === 0) return { ok: false, field: null, unknownKey: null };

  const patch: RecoveryRuntimeSettings = {};
  const fields: RecoverySettingsField[] = [];

  if ('autoResume' in raw) {
    if (!isValidFieldValue('autoResume', raw.autoResume)) {
      return { ok: false, field: 'autoResume', unknownKey: null };
    }
    patch.autoResume = raw.autoResume as boolean;
    fields.push('autoResume');
  }

  if ('maxAttempts' in raw) {
    if (!isValidFieldValue('maxAttempts', raw.maxAttempts)) {
      return { ok: false, field: 'maxAttempts', unknownKey: null };
    }
    patch.maxAttempts = raw.maxAttempts as number;
    fields.push('maxAttempts');
  }

  if ('crashLoop' in raw) {
    const crashLoop = raw.crashLoop;
    if (typeof crashLoop !== 'object' || crashLoop === null || Array.isArray(crashLoop)) {
      // Само поле `crashLoop` невалидно — сообщаем первым его плоским ключом.
      return { ok: false, field: 'crashLoop.windowMinutes', unknownKey: null };
    }
    const nested = crashLoop as Record<string, unknown>;
    const nestedKeys = Object.keys(nested);
    for (const key of nestedKeys) {
      if (!(CRASH_LOOP_KEYS as readonly string[]).includes(key)) {
        return { ok: false, field: null, unknownKey: `crashLoop.${key}` };
      }
    }
    if (nestedKeys.length === 0) return { ok: false, field: null, unknownKey: null };
    const next: { windowMinutes?: number; maxRestarts?: number } = {};
    for (const key of nestedKeys) {
      const field = `crashLoop.${key}` as RecoverySettingsField;
      if (!isValidFieldValue(field, nested[key])) {
        return { ok: false, field, unknownKey: null };
      }
      if (key === 'windowMinutes') next.windowMinutes = nested[key] as number;
      else next.maxRestarts = nested[key] as number;
      fields.push(field);
    }
    patch.crashLoop = next;
  }

  return { ok: true, patch, fields };
}

/**
 * Фабрика роутов `/api/v2/settings/recovery`.
 * `auth.requireAuth` — обязательный guard по умолчанию (core, single-user);
 * managed backend передаёт `requirePermission('ADMIN')`.
 */
export function createRecoverySettingsRoutes(
  auth: { requireAuth: Middleware },
  deps: RecoverySettingsDeps,
  opts: RecoverySettingsOptions = {},
): Hono {
  const app = new Hono();
  const env = deps.env ?? process.env;
  const readGuard = opts.readGuard ?? auth.requireAuth;
  const writeGuard = opts.writeGuard ?? auth.requireAuth;
  const invalidField = opts.messages?.invalidField ?? DEFAULT_INVALID_FIELD;
  const envLockedMessage = opts.messages?.envLocked ?? ((_c: Context) => DEFAULT_ENV_LOCKED());

  /** Эффективные значения секции по runtime-снимку (config + env — из deps). */
  const resolveWith = (runtime: RecoveryRuntimeSettings) =>
    resolveRecoverySettings({
      ...(deps.config !== undefined ? { config: deps.config } : {}),
      runtime,
      env,
    });

  const actorOf = (c: { get(key: 'user'): unknown }): string => {
    if (deps.resolveActor) return deps.resolveActor(c);
    const user = c.get('user') as { id?: unknown } | undefined;
    return typeof user?.id === 'string' && user.id ? user.id : 'local';
  };

  /** Best-effort аудит изменения: ошибка записи не ломает операцию. */
  const audit = async (
    c: { get(key: 'user'): unknown },
    action: 'update' | 'reset',
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    if (!deps.securityAudit) return;
    try {
      await deps.securityAudit.append({
        id: `sa_${generateId()}`,
        ts: nowISO(),
        actor: actorOf(c),
        scope: 'recovery',
        action,
        source: 'runtime',
        before,
        after,
        version: 1,
      });
    } catch (err) {
      console.warn(
        `[settings] аудит настроек автовосстановления не записан: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /** Снимок: эффективные значения, источники, база без runtime, env-фиксация. */
  const buildView = async (): Promise<RecoverySettingsView> => {
    const runtime = await deps.settingsStore.getRecovery();
    const resolved = resolveWith(runtime);
    return {
      autoResume: resolved.effective.autoResume,
      maxAttempts: resolved.effective.maxAttempts,
      crashLoop: { ...resolved.effective.crashLoop },
      saved: resolved.saved,
      defaults: { ...resolved.defaults, crashLoop: { ...resolved.defaults.crashLoop } },
      source: resolved.source,
      sources: resolved.sources,
      envLocked: resolved.envLocked,
      envLockedFields: resolved.envLockedFields,
      // Бюджет читается один раз в boot-контуре — рестарт обязателен.
      restartRequired: true,
    };
  };

  app.get('/recovery', readGuard, async (c) => c.json(await buildView()));

  app.put('/recovery', writeGuard, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = parsePatch(body);
    if (!parsed.ok) {
      const message =
        parsed.unknownKey !== null
          ? `recovery: неизвестное поле "${parsed.unknownKey}"`
          : parsed.field !== null
            ? invalidField(c, parsed.field)
            : 'recovery: ожидается объект с полями настроек';
      return c.json({ error: { code: 'VALIDATION_ERROR', message } }, 400);
    }

    const runtime = await deps.settingsStore.getRecovery();
    const before = resolveWith(runtime);

    // Env-фиксация — **по полю**: отказ перечисляет все зафиксированные поля
    // запроса, и ничего не применяется (частичное изменение оставило бы UI с
    // «половиной» патча).
    const locked = parsed.fields.filter((field) => before.envLockedFields.includes(field));
    if (locked.length > 0) {
      return c.json(
        { error: { code: 'ENV_LOCKED', message: envLockedMessage(c), fields: locked } },
        409,
      );
    }

    // Runtime-override — **частичный**: незаданное поле сохраняется. Вложенный
    // `crashLoop` мёржится по своим полям (патч `{crashLoop:{maxRestarts}}` не
    // сбрасывает `windowMinutes`).
    const merged: RecoveryRuntimeSettings = {
      ...runtime,
      ...(parsed.patch.autoResume !== undefined ? { autoResume: parsed.patch.autoResume } : {}),
      ...(parsed.patch.maxAttempts !== undefined ? { maxAttempts: parsed.patch.maxAttempts } : {}),
      ...(parsed.patch.crashLoop !== undefined
        ? { crashLoop: { ...(runtime.crashLoop ?? {}), ...parsed.patch.crashLoop } }
        : {}),
    };
    await deps.settingsStore.setRecovery(merged);

    const view = await buildView();
    await audit(c, 'update', before.effective, resolveWith(merged).effective);
    return c.json(view);
  });

  app.delete('/recovery', writeGuard, async (c) => {
    const runtime = await deps.settingsStore.getRecovery();
    const before = resolveWith(runtime);

    // Сброс runtime: env-зафиксированные поля продолжат действовать (env
    // приоритетнее), остальные вернутся к config/default — частичного отказа
    // здесь не нужно, как и у `settings-background`.
    await deps.settingsStore.clearRecovery();

    const view = await buildView();
    await audit(c, 'reset', before.effective, null);
    return c.json(view);
  });

  return app;
}
