/**
 * PROP-145 (шаг 2a): подстановка **секрета vault** в MCP-транспорт.
 *
 * Коннектор с `auth: { kind: 'secret', secretId, scope?, projectId? }` не несёт
 * значения: в реестре (`mcp/registry.json`) лежит только ссылка (PROP-145
 * «Ссылки из потребителей», ADR-071 §2.5). Значение читается здесь — из порта
 * секретов (`VaultSecretRepository.reveal`), собирается в заголовок транспорта и
 * **никогда** не попадает ни в конфиг, ни в лог, ни в текст ошибки:
 *
 * - в ошибках — только id/имя секрета и причина;
 * - заголовок добавляется в рантайм-`requestInit` транспорта
 *   (`engine/mcp/client.ts`), а не в запись реестра;
 * - поддержаны `token` (заголовок/префикс из `kindSpec` через
 *   `resolveTokenHeader`) и `basic` (`Authorization: Basic base64(login:password)`
 *   из материала). `oauth2` (перенос OAuth в vault — отдельный шаг ADR-105/145),
 *   `dsn`, `pem`, `keypair` и необратимый `hash` — `MCP_SECRET_KIND_UNSUPPORTED`;
 * - подстановка журналируется в security-аудит (`scope: 'mcp'`, `action: 'use'`)
 *   без значения секрета (PROP-145: «журнал знает, что секрет использован, но не
 *   что в нём»).
 *
 * Скоуп: instance-запись реестра не может использовать проектный секрет
 * (fail-closed, PROP-145 решение 3), проектная — может взять `project`-секрет
 * своего проекта и `instance`-секрет.
 *
 * PROP-145 (шаг 3a): тот же источник отдаёт **значение** для `config.envSecrets`
 * (`resolveValue`) — переменные окружения stdio-сервера берут значение из vault,
 * а в реестре `envSecrets` лежит только ссылка. Правила скоупа/аудита одни для
 * заголовков и для env; набор видов различается (ADR-151): заголовки — `token`
 * (материал как есть) и `basic` (`login:password`), env — ещё и `text`
 * (многострочный документ как есть) и `kv` (ADR-153, волна C: **все** ключи
 * записи становятся переменными окружения). `hash` необратим — `kind_unsupported`.
 */
import { generateId, nowISO, parseVaultKvValue, resolveTokenHeader } from '@itphx/synth-shared';
import type { VaultSecretKind, VaultSecretMeta, McpVaultSecretRef } from '@itphx/synth-shared';
import {
  isMcpEnvSecretSupportedKind,
  isMcpSecretSupportedKind,
  resolveMcpEnvSecretRefs,
  resolveMcpSecretAuthRef,
  resolveVaultSecretState,
  MCP_SECRET_NOT_INITIALIZED,
  MCP_SECRET_REVOKED,
} from '@itphx/synth-shared';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SecretConsumer } from '../../security/can-use-secret.js';

/** Коды ошибок подстановки секрета в MCP-коннектор (тексты без значений). */
export type McpSecretErrorCode =
  /** Секрет не найден в указанном скоупе. */
  | 'not_found'
  /** Вид секрета не поддержан коннектором (`oauth2`/`dsn`/`pem`/`keypair`/`hash`). */
  | 'kind_unsupported'
  /** Материал не соответствует виду (например, `basic` без `login:password`). */
  | 'material_invalid'
  /** Скоуп секрета не совпадает со скоупом записи реестра. */
  | 'scope_mismatch'
  /**
   * Запись создана без значения (`pending`, ADR-151): подставлять нечего.
   * Машинный код в тексте — `MCP_SECRET_NOT_INITIALIZED`.
   */
  | 'not_initialized'
  /** Запись отозвана (`revoked`, ADR-151): использование запрещено до `restore`. */
  | 'revoked'
  /** Слой секретов недоступен (ошибка чтения/расшифровки). */
  | 'unavailable';

/**
 * Ошибка подстановки секрета.
 *
 * Текст **не содержит** значения секрета (PROP-145): только id записи и
 * операторски-читаемое пояснение.
 */
export class McpSecretError extends Error {
  constructor(
    readonly code: McpSecretErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'McpSecretError';
  }
}

/** Ссылки на секреты, **уже сохранённые** в конфиге записи (PROP-145). */
export interface McpStoredSecretRefs {
  /** `auth.secretId` конфига. */
  authSecretId?: string;
  /** `secretId` ссылок `envSecrets` конфига (шаг 3a). */
  envSecretIds: string[];
}

/**
 * Собрать ссылки, уже лежащие в конфиге (`auth` + `envSecrets`).
 *
 * Нужно границе права (`server/mcp-secret-guard.ts`) и тулам: повторная правка
 * того же секрета не требует повторной проверки — право проверено при первой
 * записи, а UI присылает конфиг снимком (изменение ссылки — проверяется заново).
 */
export function collectStoredSecretRefs(
  config: {
    auth?: { kind?: string; secretId?: unknown } | undefined;
    envSecrets?: Record<string, McpVaultSecretRef> | undefined;
  } | null | undefined,
): McpStoredSecretRefs {
  const refs: McpStoredSecretRefs = { envSecretIds: [] };
  if (config?.auth?.kind === 'secret') {
    const auth = resolveMcpSecretAuthRef(config.auth);
    if (auth) refs.authSecretId = auth.secretId;
  }
  refs.envSecretIds = resolveMcpEnvSecretRefs(config?.envSecrets).map((item) => item.ref.secretId);
  return refs;
}

/** Общие поля запроса значения секрета (PROP-145). */
export interface McpSecretBaseRequest {
  /** `auth.secretId`/`envSecrets[KEY].secretId` — ссылка из записи реестра. */
  secretId: string;
  /** Скоуп **ссылки** (где искать запись): `instance` либо проект ссылки. */
  ref: { scope: 'instance' | 'project'; projectId: string | null };
  /** Скоуп **потребителя** — записи реестра, которая подключается. */
  consumer: SecretConsumer;
  /** Имя MCP-сервера: только для текстов ошибок и журнала (без секретов). */
  serverName: string;
}

/** Запрос заголовков: где искать секрет и чей это потребитель. */
export type McpSecretHeadersRequest = McpSecretBaseRequest;

/**
 * Запрос значения для `env` stdio-транспорта (PROP-145 шаг 3a).
 *
 * `envKey` — **имя** переменной окружения (`GITEA_TOKEN`): попадает только в
 * журнал (поле `env`), значение — никогда (PROP-145: журнал знает, что секрет
 * использован, но не что в нём).
 */
export interface McpSecretValueRequest extends McpSecretBaseRequest {
  envKey: string;
}

/**
 * Источник секретов для коннектора.
 *
 * Абстракция узкая: транспорт знает только «дай заголовки»/«дай значение» —
 * порт секретов, аудит и разбор видов в него не заглядывают (тесты
 * подставляют мок-источник, хранилище не нужно).
 */
export interface McpSecretSource {
  /** Заголовки транспорта для ссылки на секрет (значение не кэшируется). */
  resolveHeaders(request: McpSecretHeadersRequest): Promise<Record<string, string>>;
  /**
   * Значения для `env`-переменных stdio-сервера (PROP-145 шаг 3a, ADR-153).
   *
   * Ключи результата — **имена переменных окружения**:
   *
   * - `token`, `basic`, `text` — одна переменная (`envKey` запроса), материал
   *   как есть — прежнее поведение;
   * - `kv` — **все** ключи материала (`parseVaultKvValue`): имена переменных
   *   берутся из самого секрета, а `envKey` ссылки служит его адресом. Пустой
   *   материал (`{}`) — пустая карта (ноль переменных, подключение не падает).
   *
   * Остальные виды — `kind_unsupported` (`hash` необратим).
   */
  resolveValue(request: McpSecretValueRequest): Promise<Record<string, string>>;
}

/** Зависимости источника: порт секретов и (опционально) журнал security-аудита. */
export interface VaultMcpSecretSourceDeps {
  /** Порт секретов — единственный путь чтения значения (ADR-096). */
  secrets: VaultSecretRepository;
  /**
   * Журнал security-аудита: подстановка значения в транспорт пишется как
   * `action: 'use'`, `scope: 'mcp'` — **без значения** секрета. Не задан —
   * подстановки не журналируются (порт не подключён).
   */
  audit?: SecurityAuditRepository;
}

/** Скоуп ссылки совпадает с потребителем (fail-closed по скоупу, PROP-145). */
function assertScopeMatches(
  meta: VaultSecretMeta,
  consumer: SecretConsumer,
  secretId: string,
): void {
  if (meta.scope !== 'project') return;
  if (consumer.scope !== 'project') {
    throw new McpSecretError(
      'scope_mismatch',
      `Секрет «${secretId}» принадлежит проекту, а запись реестра MCP — инстансная`,
    );
  }
  if ((consumer.projectId ?? '') !== (meta.projectId ?? '')) {
    throw new McpSecretError(
      'scope_mismatch',
      `Секрет «${secretId}» принадлежит другому проекту`,
    );
  }
}

/**
 * Значение заголовка `Authorization` для `kind: 'basic'`.
 *
 * Материал — `login:password` (PROP-145 §2a): логин и пароль пользователь
 * задаёт одной строкой. Логин из `kindSpec.username` — информационный (тот же
 * материал), подстановки из отдельных полей нет.
 */
function buildBasicAuthHeader(material: string, secretId: string): string {
  const separator = material.indexOf(':');
  if (separator <= 0) {
    throw new McpSecretError(
      'material_invalid',
      `Секрет «${secretId}» вида basic должен содержать материал в форме login:password`,
    );
  }
  return `Basic ${Buffer.from(material, 'utf8').toString('base64')}`;
}

/**
 * Заголовки транспорта для секрета (значение уже расшифровано).
 *
 * Только `token` и `basic`: остальные виды — `kind_unsupported` с понятным
 * текстом (значение в текст не попадает).
 */
export function buildSecretHeaders(
  meta: VaultSecretMeta,
  material: string,
): Record<string, string> {
  const kind: VaultSecretKind = meta.kind;
  if (kind === 'token') {
    const { header, prefix } = resolveTokenHeader(meta.kindSpec);
    return { [header]: `${prefix}${material}` };
  }
  if (kind === 'basic') {
    return { Authorization: buildBasicAuthHeader(material, meta.id) };
  }
  throw new McpSecretError(
    'kind_unsupported',
    `Секрет «${meta.id}» вида ${kind} нельзя подставить в MCP-коннектор: поддерживаются token и basic`,
  );
}

/**
 * Код причины из ошибки слоя хранения — **без** текста исключения.
 *
 * Текст ошибки порта/крипто-слоя может содержать фрагмент материала (класс
 * «секрет в тексте ошибки»), а он уходит в коннектор и в журнал. Наружу отдаём
 * только машинный код (`not_found`, `decrypt_failed`, …) либо `unknown`.
 */
function secretErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unknown';
}

/**
 * Источник заголовков поверх порта секретов (PROP-145 шаг 2a).
 *
 * Чтение — `get` (метаданные) + `reveal` (значение, единственный метод порта,
 * отдающий plaintext). Метаданные читаются первыми, чтобы отказ по праву/виду
 * не требовал расшифровки.
 */
export function createVaultMcpSecretSource(
  deps: VaultMcpSecretSourceDeps,
): McpSecretSource {
  const auditUse = async (
    request: McpSecretBaseRequest,
    outcome: 'ok' | 'error',
    errorCode?: string,
    envKey?: string,
    envKeys?: readonly string[],
  ): Promise<void> => {
    if (!deps.audit) return;
    try {
      await deps.audit.append({
        id: `sa_${generateId()}`,
        ts: nowISO(),
        // Подстановка происходит в рантайме транспорта, а не в запросе
        // пользователя: актор — система (в журнале нет ничьей идентичности).
        actor: 'system',
        scope: 'mcp',
        action: 'use',
        source: 'runtime',
        before: null,
        after: {
          op: 'use',
          secretId: request.secretId,
          serverName: request.serverName,
          purpose: 'mcp',
          // PROP-145 шаг 3a: для `envSecrets` в журнале — **имя** переменной
          // (значения в записи нет и быть не может).
          ...(envKey ? { env: envKey } : {}),
          // ADR-153: у `kv` переменных несколько — в журнал идёт список их имён
          // (ключи материала — метаданные записи, не значения).
          ...(envKeys && envKeys.length > 0 ? { envKeys: [...envKeys] } : {}),
          ...(outcome === 'error' ? { outcome, errorCode: errorCode ?? 'error' } : { outcome }),
        },
        version: 1,
      });
    } catch {
      // Аудит — best-effort: подстановка не должна падать из-за журнала.
    }
  };

  /**
   * Общий путь чтения: метаданные → скоуп → вид → значение → `touch` → аудит.
   *
   * Один проход на заголовки (`auth.kind='secret'`) и на `envSecrets` (шаг 3a):
   * правила скоупа/вида не могут разойтись между двумя формами ссылки.
   *
   * `mode` — место подстановки (ADR-151/ADR-153): в заголовок идут только
   * `token` и `basic`, в переменную окружения — ещё и `text` (материал как есть)
   * и `kv` (все ключи материала). Наборы видов — общие предикаты shared, те же,
   * что у границы `server/mcp-secret-guard.ts`.
   */
  const revealSecret = async (
    request: McpSecretBaseRequest,
    mode: 'header' | 'env',
    envKey?: string,
  ): Promise<{ meta: VaultSecretMeta; material: string }> => {
    const ref = { scope: request.ref.scope, projectId: request.ref.projectId ?? '' };
    let meta: VaultSecretMeta | null;
    try {
      meta = await deps.secrets.get(ref, request.secretId);
    } catch (err) {
      await auditUse(request, 'error', 'unavailable', envKey);
      throw new McpSecretError(
        'unavailable',
        `Слой секретов недоступен при чтении «${request.secretId}»: ${secretErrorCode(err)}`,
      );
    }
    if (!meta) {
      await auditUse(request, 'error', 'not_found', envKey);
      throw new McpSecretError(
        'not_found',
        `Секрет «${request.secretId}» не найден (${request.ref.scope})`,
      );
    }

    try {
      // Скоуп — до чтения значения: чужой секрет не должен даже расшифровываться.
      assertScopeMatches(meta, request.consumer, request.secretId);
      /** Имена переменных `kv`-секрета — для журнала (значений нет). */
      let kvEnvKeys: string[] | undefined;
      // ADR-151: состояние записи проверяется до расшифровки — у `pending`
      // материала нет, у отозванной запись использовать нельзя.
      const state = resolveVaultSecretState(meta);
      if (state === 'pending') {
        throw new McpSecretError(
          'not_initialized',
          `${MCP_SECRET_NOT_INITIALIZED}: секрет «${request.secretId}» создан без значения — `
            + 'его нужно вписать (POST /api/v2/secrets/:id/rotate) или перепривязать коннектор (ADR-151)',
        );
      }
      if (state === 'revoked') {
        throw new McpSecretError(
          'revoked',
          `${MCP_SECRET_REVOKED}: секрет «${request.secretId}» отозван — `
            + 'верните его в строй (POST /api/v2/secrets/:id/restore) или перепривяжите коннектор (ADR-151)',
        );
      }
      // Вид — тоже до расшифровки (ADR-151): `hash` необратим, `kv`/`oauth2` в
      // это место не подставляются. Набор зависит от места: заголовок — только
      // `token`/`basic`, env stdio-сервера — ещё и `text` (материал как есть).
      const supported =
        mode === 'env'
          ? isMcpEnvSecretSupportedKind(meta.kind)
          : isMcpSecretSupportedKind(meta.kind);
      if (!supported) {
        const hint =
          mode === 'env'
            ? 'поддерживаются token, basic, text и kv (hash необратим)'
            : 'поддерживаются token и basic (text, kv, oauth2, dsn, pem и keypair — не для заголовков)';
        throw new McpSecretError(
          'kind_unsupported',
          `Секрет «${request.secretId}» вида ${meta.kind} нельзя подставить в MCP-коннектор: ${hint}`,
        );
      }
      const material = await deps.secrets.reveal(ref, request.secretId);
      // ADR-153 (волна C): `kv` раскрывается в **несколько** переменных — материал
      // обязан быть JSON-объектом со строковыми значениями. Разбор — до журнала
      // и до `touch`: неудачный материал — это отказ (`material_invalid`), а не
      // «использование» (текст ошибки содержит только код причины — ни куска
      // значения, ни текста исключения парсера).
      if (mode === 'env' && meta.kind === 'kv') {
        const parsed = parseVaultKvValue(material);
        if (!parsed.ok) {
          throw new McpSecretError(
            'material_invalid',
            `Секрет «${request.secretId}» вида kv содержит невалидный материал (${parsed.reason}): `
              + 'ожидается JSON-объект, все значения которого — строки',
          );
        }
        // ADR-153 (волна C): в журнал — только имена переменных (ключи материала).
        kvEnvKeys = parsed.keys;
      }
      // `lastUsedAt` — best-effort: не влияет на подключение.
      try {
        await deps.secrets.touch(ref, request.secretId);
      } catch {
        // отметка использования не критична
      }
      await auditUse(request, 'ok', undefined, envKey, kvEnvKeys);
      return { meta, material };
    } catch (err) {
      if (err instanceof McpSecretError) {
        await auditUse(request, 'error', err.code, envKey);
        throw err;
      }
      await auditUse(request, 'error', 'unavailable', envKey);
      throw new McpSecretError(
        'unavailable',
        `Не удалось получить значение секрета «${request.secretId}»: ${secretErrorCode(err)}`,
      );
    }
  };

  return {
    async resolveHeaders(request: McpSecretHeadersRequest): Promise<Record<string, string>> {
      const { meta, material } = await revealSecret(request, 'header');
      return buildSecretHeaders(meta, material);
    },

    async resolveValue(request: McpSecretValueRequest): Promise<Record<string, string>> {
      const { meta, material } = await revealSecret(request, 'env', request.envKey);
      if (meta.kind !== 'kv') {
        // Прежнее поведение: одна переменная (имя — ключ ссылки `envSecrets`).
        return { [request.envKey]: material };
      }
      // `kv` — все ключи материала становятся переменными окружения (ADR-153).
      // Разбор уже выполнен в `revealSecret` (отказ до журнала); здесь он нужен
      // ради самих пар — материал в памяти, повторный разбор дешёвый.
      const parsed = parseVaultKvValue(material);
      if (!parsed.ok) {
        // Недостижимо после проверки выше; оставлено fail-closed на случай
        // расхождения правил (лучше отказ, чем половина переменных).
        throw new McpSecretError(
          'material_invalid',
          `Секрет «${request.secretId}» вида kv содержит невалидный материал (${parsed.reason})`,
        );
      }
      return parsed.entries;
    },
  };
}
