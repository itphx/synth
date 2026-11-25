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
 */
import { generateId, nowISO, resolveTokenHeader } from '@itphx/synth-shared';
import type { VaultSecretKind, VaultSecretMeta } from '@itphx/synth-shared';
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

/** Запрос заголовков: где искать секрет и чей это потребитель. */
export interface McpSecretHeadersRequest {
  /** `auth.secretId` — ссылка из записи реестра. */
  secretId: string;
  /** Скоуп **ссылки** (где искать запись): `instance` либо проект ссылки. */
  ref: { scope: 'instance' | 'project'; projectId: string | null };
  /** Скоуп **потребителя** — записи реестра, которая подключается. */
  consumer: SecretConsumer;
  /** Имя MCP-сервера: только для текстов ошибок и журнала (без секретов). */
  serverName: string;
}

/**
 * Источник заголовков авторизации для коннектора.
 *
 * Абстракция узкая: транспорт знает только «дай заголовки» — порт секретов,
 * аудит и разбор видов в него не заглядывают (тесты подставляют мок-источник,
 * хранилище не нужно).
 */
export interface McpSecretSource {
  /** Заголовки транспорта для ссылки на секрет (значение не кэшируется). */
  resolveHeaders(request: McpSecretHeadersRequest): Promise<Record<string, string>>;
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
    request: McpSecretHeadersRequest,
    outcome: 'ok' | 'error',
    errorCode?: string,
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
          ...(outcome === 'error' ? { outcome, errorCode: errorCode ?? 'error' } : { outcome }),
        },
        version: 1,
      });
    } catch {
      // Аудит — best-effort: подстановка не должна падать из-за журнала.
    }
  };

  return {
    async resolveHeaders(request: McpSecretHeadersRequest): Promise<Record<string, string>> {
      const ref = { scope: request.ref.scope, projectId: request.ref.projectId ?? '' };
      let meta: VaultSecretMeta | null;
      try {
        meta = await deps.secrets.get(ref, request.secretId);
      } catch (err) {
        await auditUse(request, 'error', 'unavailable');
        throw new McpSecretError(
          'unavailable',
          `Слой секретов недоступен при чтении «${request.secretId}»: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!meta) {
        await auditUse(request, 'error', 'not_found');
        throw new McpSecretError(
          'not_found',
          `Секрет «${request.secretId}» не найден (${request.ref.scope})`,
        );
      }

      try {
        // Скоуп — до чтения значения: чужой секрет не должен даже расшифровываться.
        assertScopeMatches(meta, request.consumer, request.secretId);
        // Вид — тоже до расшифровки: `hash` необратим, `oauth2`/`dsn` не поддержаны.
        if (meta.kind !== 'token' && meta.kind !== 'basic') {
          throw new McpSecretError(
            'kind_unsupported',
            `Секрет «${request.secretId}» вида ${meta.kind} нельзя подставить в MCP-коннектор: `
              + 'поддерживаются token и basic (oauth2, dsn, pem, keypair и hash — отдельные шаги PROP-145)',
          );
        }
        const revealed = await deps.secrets.reveal(ref, request.secretId);
        const headers = buildSecretHeaders(meta, revealed);
        // `lastUsedAt` — best-effort: не влияет на подключение.
        try {
          await deps.secrets.touch(ref, request.secretId);
        } catch {
          // отметка использования не критична
        }
        await auditUse(request, 'ok');
        return headers;
      } catch (err) {
        if (err instanceof McpSecretError) {
          await auditUse(request, 'error', err.code);
          throw err;
        }
        await auditUse(request, 'error', 'unavailable');
        throw new McpSecretError(
          'unavailable',
          `Не удалось получить значение секрета «${request.secretId}»: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
