/**
 * ADR-164: секретный доступ MCP-сервера **пакета расширения**
 * (`provides.mcp[].auth`) — контракт и проверки.
 *
 * Вынесено из `types/pack.ts` (ADR-095: шов вместо роста god-объекта).
 *
 * Правило (инвариант 13/36, ADR-151/PROP-145): в манифесте — **только ссылка
 * по имени** (`secretName`), значения секрета там нет и быть не может. Значение
 * передаётся write-only при установке (`POST /api/v2/packs` → `secretValues`)
 * либо секрет привязывается оператором; ядро ставит в запись реестра MCP
 * `config.auth = { kind: 'secret', secretId, scope: 'instance' }`.
 */
import { z } from 'zod';
import { FORBIDDEN_MCP_SECRET_HEADERS } from './mcp.js';
import { VAULT_SECRET_NAME_MAX, isVaultSecretName } from './vault-secrets.js';

/**
 * ADR-164: имя секрета пакета (логическое, в манифесте — только оно).
 *
 * Ограничения — те же, что у имени записи vault (латиница/цифры/`.`/`_`/`-`,
 * без `:` и `/`), но короче: полное имя vault-записи собирается как
 * `pack-<slug пакета>-<hash8 пакета>-<secretName>` и обязано влезть в
 * `VAULT_SECRET_NAME_MAX`.
 */
export const PACK_SECRET_NAME_MAX = 64;
export const PACK_SECRET_NAME_PATTERN = `^[A-Za-z0-9][A-Za-z0-9._-]{0,${PACK_SECRET_NAME_MAX - 1}}$`;
const PACK_SECRET_NAME_RE = new RegExp(PACK_SECRET_NAME_PATTERN);

/** Виды материала vault, которые пакет может запросить для MCP-коннектора. */
export const PACK_MCP_SECRET_KINDS = ['token', 'basic'] as const;
export type PackMcpSecretKind = (typeof PACK_MCP_SECRET_KINDS)[number];

/**
 * ADR-164: `provides.mcp[].auth` — **только ссылка** на секрет по имени.
 *
 * Схема `.strict()`: лишнее поле (в том числе попытка положить `value` или
 * `secretId`) — ошибка разбора манифеста, а не молчаливый проход. Значение
 * секрета в манифесте не живёт никогда.
 */
export const packMcpSecretAuthSchema = z
  .object({
    kind: z.literal('secret'),
    /** Логическое имя секрета пакета (в vault — `pack-<пакет>-<hash>-<имя>`). */
    secretName: z
      .string()
      .min(1)
      .max(PACK_SECRET_NAME_MAX)
      .regex(PACK_SECRET_NAME_RE, 'имя секрета: латиница/цифры/._-, до 64 символов'),
    /** Вид материала в vault: `token` (заголовок с префиксом) | `basic`. */
    secretKind: z.enum(PACK_MCP_SECRET_KINDS).default('token'),
    /** Заголовок для `secretKind: 'token'` (по умолчанию `Authorization`). */
    header: z.string().min(1).max(64).optional(),
    /** Префикс значения заголовка для `secretKind: 'token'` (по умолчанию `Bearer `; `''` — без префикса). */
    prefix: z.string().max(64).optional(),
  })
  .strict();

/**
 * ADR-164: доступы MCP-сервера пакета. Пока один вид — `secret` (ссылка по
 * имени); остальные (OAuth-внешний доступ `credential`) в пакетах не
 * выдаются — это ручная привязка администратора.
 */
export const packMcpAuthSchema = z.union([packMcpSecretAuthSchema]);
export type PackMcpAuth = z.infer<typeof packMcpAuthSchema>;
/** ADR-164: `provides.mcp[].auth` вида `secret` (ссылка на секрет vault по имени). */
export type PackMcpSecretAuth = z.infer<typeof packMcpSecretAuthSchema>;

/**
 * MCP-предоставление: MCP-сервер, который расширение регистрирует в инстансе
 * (ADR-071). `transport: 'http'` — сервер в контуре расширения (адрес собирается
 * из `url`/`port`+`path`), `transport: 'stdio'` — локальный процесс.
 */
export const packMcpProvideSchema = z.object({
  /** Имя MCP-сервера (как в реестре MCP). */
  name: z.string().min(1),
  transport: z.enum(['http', 'stdio']),
  /** Порт HTTP-сервера. */
  port: z.number().int().positive().optional(),
  /** Путь HTTP-сервера (может быть шаблоном, напр. `/mcp/{tenant}`). */
  path: z.string().min(1).optional(),
  /** Полный URL HTTP-сервера. */
  url: z.string().min(1).optional(),
  /** Человекочитаемое описание. */
  description: z.string().optional(),
  /** Заголовки HTTP-сервера (без секретов — инвариант 13). */
  headers: z.record(z.string(), z.string()).optional(),
  /**
   * ADR-164: секретный доступ MCP-сервера — **ссылка по имени** на секрет
   * vault (`secretName`), значения в манифесте нет (инвариант 13).
   *
   * Значение передаётся отдельно и write-only при установке
   * (`POST /api/v2/packs` → `secretValues`) либо привязывается оператором
   * (`POST /api/v2/packs/:name/bind-secret`); ядро ставит в запись реестра
   * `config.auth = { kind: 'secret', secretId, scope: 'instance' }`.
   * Допустимо только для `transport: 'http'`.
   */
  auth: packMcpAuthSchema.optional(),
});
export type PackMcpProvide = z.infer<typeof packMcpProvideSchema>;

/**
 * `provides.mcp` — массив MCP-серверов **или** одиночный объект.
 *
 * Объектная форма — обратная совместимость: уже выпущенные манифесты
 * (`synth-media`, `synth-gateway-telegram`) объявляют `provides.mcp` объектом.
 * Форма нормализуется в массив, чтобы один пак мог регистрировать несколько
 * MCP-серверов; `normalizePackProvides` делает то же для сырого JSON.
 */
export const packMcpProvidesSchema = z
  .union([z.array(packMcpProvideSchema), packMcpProvideSchema])
  .transform((value) => (Array.isArray(value) ? value : [value]));



/** Длина «слага» имени пакета в имени vault-записи (остальное — хеш). */
const PACK_SECRET_VAULT_SLUG_MAX = 40;

/** Стабильный 8-hex хеш имени пакета (FNV-1a 32) — разводит коллизии слагов. */
function packNameHash(packName: string): string {
  let hash = 0x811c9dc5;
  for (const ch of packName) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Слаг имени пакета для имени vault-записи (`@scope/name` → `scope-name`). */
function packNameSlug(packName: string): string {
  const slug = packName
    .replace(/^@/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, PACK_SECRET_VAULT_SLUG_MAX)
    .replace(/[-.]+$/g, '');
  return slug === '' ? 'pack' : slug;
}

/** Префикс имени vault-записи, которую заводит установка пакета (ADR-164). */
export function packSecretVaultPrefix(packName: string): string {
  return `pack-${packNameSlug(packName)}-${packNameHash(packName)}-`;
}

/**
 * ADR-164: каноническое имя vault-записи, которую **ядро** заводит при
 * установке пакета с `secretValues` (`pack-<слаг>-<хеш>-<secretName>`).
 *
 * Хеш имени пакета в имени записи — защита от коллизий слагов: пакеты `a-b`
 * (секрет `c`) и `a` (секрет `b-c`) иначе указывали бы на одну запись.
 */
export function packSecretVaultName(packName: string, secretName: string): string {
  return `${packSecretVaultPrefix(packName)}${secretName}`;
}

/** `true`, если имя vault-записи принадлежит каноническому пулу этого пакета. */
export function isPackSecretVaultName(packName: string, vaultName: string): boolean {
  const prefix = packSecretVaultPrefix(packName);
  return vaultName.startsWith(prefix) && vaultName.length > prefix.length;
}

/** Валидно ли имя секрета пакета (форма — та же, что у имени записи vault). */
export function isPackSecretName(value: unknown): value is string {
  return typeof value === 'string' && PACK_SECRET_NAME_RE.test(value);
}

/** Проблемы `provides.mcp[i]`: секретные заголовки и `auth` (ADR-105/ADR-164). */
export function validatePackMcpAuth(
  item: Record<string, unknown>,
  index: number,
  manifestName: unknown,
  problems: string[],
): void {
  const transport = item.transport;
  // ADR-105/ADR-164: заголовки с секретами в манифесте запрещены — авторизация
  // только через `auth` (ссылка на секрет vault). Проверка здесь, а не только
  // в слое хранения: иначе установка падала бы 500 вместо 400 с `problems`.
  const headers = item.headers;
  if (typeof headers === 'object' && headers !== null && !Array.isArray(headers)) {
    const forbidden = Object.keys(headers as Record<string, unknown>).filter((header) =>
      (FORBIDDEN_MCP_SECRET_HEADERS as readonly string[]).includes(header.trim().toLowerCase()),
    );
    if (forbidden.length > 0) {
      problems.push(
        `provides.mcp[${index}].headers: заголовки с секретами (${forbidden.join(', ')}) ` +
          'запрещены — используйте auth (ссылка на секрет vault)',
      );
    }
  }

  // ADR-164: `auth` — только ссылка по имени (`secretName`), без значения.
  if (item.auth === undefined) return;
  const auth = item.auth;
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) {
    problems.push(`provides.mcp[${index}].auth: ожидается объект { kind: 'secret', secretName }`);
    return;
  }
  const authRecord = auth as Record<string, unknown>;
  if (authRecord.kind !== 'secret') {
    problems.push(
      `provides.mcp[${index}].auth: поддерживается только kind «secret» (текущий — «${String(authRecord.kind)}»)`,
    );
    return;
  }
  const secretName = authRecord.secretName;
  if (!isPackSecretName(secretName)) {
    problems.push(
      `provides.mcp[${index}].auth.secretName: имя секрета пакета — латиница/цифры/._-, ` +
        `не длиннее ${PACK_SECRET_NAME_MAX} символов`,
    );
  }
  const secretKind = authRecord.secretKind;
  if (
    secretKind !== undefined
    && (typeof secretKind !== 'string' || !(PACK_MCP_SECRET_KINDS as readonly string[]).includes(secretKind))
  ) {
    problems.push(
      `provides.mcp[${index}].auth.secretKind: допустимо ${PACK_MCP_SECRET_KINDS.join('|')}`,
    );
  }
  if (
    secretKind === 'basic'
    && (authRecord.header !== undefined || authRecord.prefix !== undefined)
  ) {
    problems.push(
      `provides.mcp[${index}].auth: header/prefix допустимы только для secretKind «token»`,
    );
  }
  if (transport !== undefined && transport !== 'http') {
    problems.push(
      `provides.mcp[${index}].auth: секретный доступ поддерживается только для transport «http»`,
    );
  }
  // Полное имя vault-записи (`pack-<слаг>-<хеш>-<имя>`) обязано быть валидным
  // именем записи секрета.
  if (
    isPackSecretName(secretName)
    && typeof manifestName === 'string'
    && manifestName.trim() !== ''
  ) {
    const vaultName = packSecretVaultName(manifestName, secretName);
    if (!isVaultSecretName(vaultName) || vaultName.length > VAULT_SECRET_NAME_MAX) {
      problems.push(
        `provides.mcp[${index}].auth.secretName: имя записи vault «${vaultName}» превышает ` +
          `предел в ${VAULT_SECRET_NAME_MAX} символов — сократите имя пакета или секрета`,
      );
    }
  }
}
