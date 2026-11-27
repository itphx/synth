/**
 * PROP-145 (шаг 2a): граница «секрет vault, на который ссылается MCP-запись,
 * доступен запросившему».
 *
 * Проверка живёт **на границе** (инвариант 16), а не в обработчиках: правило
 * решения — шов `canUseSecret` (`security/can-use-secret.ts`), здесь — только
 * чтение метаданных секрета из порта, вызов шва и маппинг решения в машинный код
 * ответа. Тот же модуль использует проектный роут (`PUT /projects/:id/mcp`),
 * чтобы правило включения записи в проект не расходилось с правилом её создания.
 *
 * Коды ответа (PROP-145, ADR-151):
 * - `MCP_SECRET_NOT_FOUND` — ссылка ведёт в несуществующую запись (404);
 * - `MCP_SECRET_FORBIDDEN` — отказ `canUseSecret` (`no_grant`/`expired`),
 *   точная причина — в `error.reason`;
 * - `MCP_SECRET_NOT_INITIALIZED` — запись создана без значения (`pending`): починка
 *   — вписать значение, а не выдать право;
 * - `MCP_SECRET_REVOKED` — запись отозвана (`revokedAt`): починка — `restore` или
 *   перепривязка коннектора;
 * - `MCP_SECRET_SCOPE_MISMATCH` — скоуп секрета не совпадает со скоупом записи
 *   (instance-запись ↔ проектный секрет, проектная ↔ чужой проект);
 * - `MCP_SECRET_KIND_UNSUPPORTED` — материал необратим/непригоден
 *   (`hash_not_usable`), либо вид не подставляется в это место: в заголовки —
 *   только `token`/`basic`, в `envSecrets` — ещё и `text`/`kv` (ADR-151/ADR-153).
 *
 * Значения секрета нигде не читаются: решение принимается по метаданным
 * (`VaultSecretMeta`), поэтому guard не может утечь значением.
 *
 * PROP-145 (шаг 3a): той же проверкой закрыты ссылки `config.envSecrets`
 * (переменные окружения stdio-сервера из vault): для каждой ссылки — тот же шов
 * `canUseSecret` с потребителем-скоупом записи и тот же маппинг кодов.
 */
import type { Context } from 'hono';
import type { McpServerConfig } from '@itphx/synth-shared';
import {
  MCP_SECRET_FORBIDDEN,
  MCP_SECRET_KIND_UNSUPPORTED,
  MCP_SECRET_NOT_FOUND,
  MCP_SECRET_NOT_INITIALIZED,
  MCP_SECRET_REVOKED,
  MCP_SECRET_SCOPE_MISMATCH,
  mcpSecretAuthorityApprovalRequiredMessage,
  mcpSecretAuthorityDeniedMessage,
  mcpSecretForbiddenMessage,
  mcpSecretKindUnsupportedMessage,
  mcpSecretNotFoundMessage,
  mcpSecretNotInitializedMessage,
  mcpSecretRevokedMessage,
  mcpSecretScopeMismatchMessage,
  isMcpEnvSecretSupportedKind,
  isMcpSecretSupportedKind,
  resolveMcpEnvSecretRefs,
  resolveMcpSecretAuthRef,
} from '@itphx/synth-shared';
import {
  canUseSecret,
  type SecretAccessDeps,
  type SecretConsumer,
  type SecretPrincipal,
  type SecretUseAuthorityGate,
  type SecretUseDenyCode,
} from '../security/can-use-secret.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';

/** Нарушение права использования секрета: машинный код + текст для оператора. */
export interface McpSecretViolation {
  /** Машинный код (`MCP_SECRET_*`). */
  code: string;
  /** Пояснение без значения секрета. */
  message: string;
  /** Код решения `canUseSecret` — уточняет причину отказа. */
  reason?: string;
}

/**
 * Ссылки, **уже сохранённые** в записи реестра (PROP-145).
 *
 * Право проверено при первой записи: повторная правка того же секрета (UI
 * присылает конфиг снимком) проверку не требует — иначе участник с меньшими
 * правами не мог бы сохранить конфиг, который не меняет ссылку.
 */
export interface McpSecretPreviousRefs {
  /** `auth.secretId` сохранённого конфига. */
  authSecretId?: string;
  /** `secretId` ссылок `envSecrets` сохранённого конфига (PROP-145 шаг 3a). */
  envSecretIds?: readonly string[];
}

/** Сообщения (core — литералы, backend может передать i18n). */
export interface McpSecretGuardMessages {
  forbidden: (c: Context, reason: string) => string;
  notFound: (c: Context, secretId: string) => string;
  unsupported: (c: Context, kind: string) => string;
  scopeMismatch: (c: Context) => string;
}

export interface McpSecretGuardOptions {
  /**
   * Порт секретов (ADR-096). Не задан — проверить право нечем → отказ
   * (fail-closed): запись со ссылкой на секрет не создаётся.
   */
  secrets?: VaultSecretRepository;
  /** Реестр MCP: нужен проверке «какие секреты используют включаемые записи». */
  registry?: McpRegistryRepository;
  /** Принципал запроса (для service-key — синтетический `service:<keyId>`). */
  resolvePrincipal: (c: Context) => SecretPrincipal;
  /**
   * Право **изменять содержимое** проекта (`OWNER`/`EDITOR`, а также
   * `LEAD`/`ADMIN`) — тот же резолвер, что у проектных записей реестра.
   * Не задан — проектный секрет использовать нельзя (fail-closed).
   */
  canEditProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /**
   * PROP-145 (фаза 5d): сужающий слой Authority-слоя (ADR-106).
   * Не задан/слой выключен — решение остаётся базовым (`canUseSecret`).
   */
  authority?: SecretUseAuthorityGate;
  /** Сообщения об отказе. */
  messages?: Partial<McpSecretGuardMessages>;
}

/** Публичная поверхность guard'а: конфиг записи + включение записей в проект. */
export interface McpSecretGuard {
  /**
   * Ссылки на секреты в конфиге записи: `auth.kind='secret'` и (PROP-145 шаг 3a)
   * `envSecrets` — право использовать секрет у запросившего. `previous` — ссылки,
   * уже сохранённые в записи (право проверено при первой записи; повторная
   * правка того же секрета проверку не требует).
   */
  checkConfig(
    c: Context,
    config: McpServerConfig | null | undefined,
    consumer: SecretConsumer,
    previous?: McpSecretPreviousRefs,
  ): Promise<McpSecretViolation | null>;
  /**
   * Включение MCP-записей в проект (`PUT /projects/:id/mcp`): у каждой
   * включаемой записи со ссылкой на секрет право проверяется тем же швом,
   * потребитель — проект.
   */
  checkServers(
    c: Context,
    projectId: string,
    names: readonly string[],
  ): Promise<McpSecretViolation | null>;
}

const DEFAULT_MESSAGES: McpSecretGuardMessages = {
  forbidden: (_c, reason) => mcpSecretForbiddenMessage(reason),
  notFound: (_c, secretId) => mcpSecretNotFoundMessage(secretId),
  unsupported: (_c, kind) => mcpSecretKindUnsupportedMessage(kind),
  scopeMismatch: () => mcpSecretScopeMismatchMessage(),
};

/**
 * Маппинг решения шва в машинный код ответа (PROP-145).
 *
 * `scope_mismatch`/`hash_not_usable` несут собственные коды: для оператора это
 * разные починки (перепривязать ссылку ↔ выбрать другой вид секрета).
 */
function violationCode(reason: SecretUseDenyCode | undefined): string {
  if (reason === 'scope_mismatch') return MCP_SECRET_SCOPE_MISMATCH;
  if (reason === 'hash_not_usable') return MCP_SECRET_KIND_UNSUPPORTED;
  if (reason === 'not_initialized') return MCP_SECRET_NOT_INITIALIZED;
  if (reason === 'revoked') return MCP_SECRET_REVOKED;
  return MCP_SECRET_FORBIDDEN;
}

/** Сообщение по коду решения (текст без значения секрета). */
function violationMessage(
  c: Context,
  messages: McpSecretGuardMessages,
  reason: SecretUseDenyCode,
  kind: string,
  secretId: string,
): string {
  if (reason === 'scope_mismatch') return messages.scopeMismatch(c);
  if (reason === 'hash_not_usable') return messages.unsupported(c, kind);
  // ADR-151: у `pending`/`revoked` свои тексты и свои машинные коды — починка у
  // них операционная (вписать значение / вернуть запись в строй), а не правовая.
  if (reason === 'not_initialized') return mcpSecretNotInitializedMessage(secretId);
  if (reason === 'revoked') return mcpSecretRevokedMessage(secretId);
  // PROP-145 (фаза 5d): свои тексты у решений Authority — оператору важно
  // различать «нет права» и «политика не разрешает / нужно подтверждение».
  if (reason === 'authority_denied') return mcpSecretAuthorityDeniedMessage();
  if (reason === 'authority_approval_required') {
    return mcpSecretAuthorityApprovalRequiredMessage();
  }
  // Машинный код разрешённой причины остаётся в `reason` ответа.
  return messages.forbidden(c, reason);
}

/**
 * Создать границу «секрет vault для MCP-записи».
 *
 * Побочных эффектов нет: только чтение метаданных секрета через порт.
 */
export function createMcpSecretGuard(opts: McpSecretGuardOptions): McpSecretGuard {
  const messages: McpSecretGuardMessages = { ...DEFAULT_MESSAGES, ...opts.messages };

  /**
   * Резолвер права под конкретный запрос: `canUseSecret` знает только
   * `(projectId, userId)`, а RBAC-backend проверяет право по `Context`
   * (роли/скоупы запроса). Не задан — проектный секрет использовать нельзя
   * (fail-closed).
   */
  const accessDeps = (c: Context): SecretAccessDeps => ({
    canEditProject: async (projectId: string): Promise<boolean> => {
      if (!opts.canEditProject) return false;
      return !!(await opts.canEditProject(c, projectId));
    },
    ...(opts.authority ? { authority: opts.authority } : {}),
  });

  /**
   * Проверка права на **одну** ссылку (общая для `auth` и `envSecrets`).
   *
   * Своя копия правила на каждую форму ссылки разошлась бы с другой — правила
   * скоупа и маппинг кодов живут здесь ровно в одном месте.
   *
   * `mode` — куда подставляется значение (ADR-151/ADR-153): в заголовок
   * (`auth.kind='secret'` — только `token`/`basic`) либо в переменную окружения
   * stdio-сервера (`envSecrets` — ещё и `text`, и `kv`). Набор видов берётся из
   * общих предикатов shared, чтобы граница и коннектор не расходились.
   */
  const checkRef = async (
    c: Context,
    ref: { secretId: string; scope: 'instance' | 'project'; projectId: string | null },
    consumer: SecretConsumer,
    mode: 'header' | 'env',
  ): Promise<McpSecretViolation | null> => {
    if (!opts.secrets) {
      return {
        code: MCP_SECRET_FORBIDDEN,
        message: messages.forbidden(c, 'no_grant'),
        reason: 'no_grant',
      };
    }

    const meta = await opts.secrets.get(
      { scope: ref.scope, projectId: ref.projectId ?? '' },
      ref.secretId,
    );
    if (!meta) {
      return { code: MCP_SECRET_NOT_FOUND, message: messages.notFound(c, ref.secretId) };
    }

    let decision;
    try {
      decision = await canUseSecret(
        {
          principal: opts.resolvePrincipal(c),
          consumer,
          secret: meta,
          purpose: 'mcp',
        },
        accessDeps(c),
      );
    } catch {
      // Резолвер права упал (RBAC недоступен) — отказ, а не «повезло».
      return {
        code: MCP_SECRET_FORBIDDEN,
        message: messages.forbidden(c, 'no_grant'),
        reason: 'no_grant',
      };
    }

    if (decision.allowed) {
      // ADR-151: вид проверяется после права — `hash` до этого уже отвергнут
      // швом (`hash_not_usable`), а `text`/`kv` проверяются по месту подстановки:
      // в заголовке допустимы только `token`/`basic`, в `envSecrets` — ещё и
      // `text`/`kv` (ADR-153: `kv` раскрывается во все свои ключи).
      const supported =
        mode === 'env'
          ? isMcpEnvSecretSupportedKind(meta.kind)
          : isMcpSecretSupportedKind(meta.kind);
      if (!supported) {
        return {
          code: MCP_SECRET_KIND_UNSUPPORTED,
          message: messages.unsupported(c, meta.kind),
          reason: 'kind_unsupported',
        };
      }
      return null;
    }
    const reason = decision.code ?? 'no_grant';
    return {
      code: violationCode(reason),
      message: violationMessage(c, messages, reason, meta.kind, ref.secretId),
      reason,
    };
  };

  const checkConfig = async (
    c: Context,
    config: McpServerConfig | null | undefined,
    consumer: SecretConsumer,
    previous?: McpSecretPreviousRefs,
  ): Promise<McpSecretViolation | null> => {
    if (!config) return null;

    // 1. `auth.kind='secret'` — коннектор авторизуется секретом (шаг 2a).
    if (config.auth?.kind === 'secret') {
      const ref = resolveMcpSecretAuthRef(config.auth);
      // Схема конфигуратора не пропускает пустой `secretId`; для прочих
      // потребителей — «ссылки нет, проверять нечего».
      if (ref && ref.secretId !== previous?.authSecretId) {
        const violation = await checkRef(c, ref, consumer, 'header');
        if (violation) return violation;
      }
    }

    // 2. `config.envSecrets` — переменные окружения stdio-сервера из vault
    // (шаг 3a): у каждой ссылки то же право, потребитель — скоуп записи.
    const previousEnv = new Set(previous?.envSecretIds ?? []);
    for (const { ref } of resolveMcpEnvSecretRefs(config.envSecrets)) {
      if (previousEnv.has(ref.secretId)) continue;
      const violation = await checkRef(c, ref, consumer, 'env');
      if (violation) return violation;
    }

    return null;
  };

  return {
    checkConfig,
    async checkServers(c, projectId, names) {
      if (!opts.registry || !opts.secrets || names.length === 0) return null;
      const entries = await opts.registry.list();
      const consumer: SecretConsumer = { scope: 'project', projectId };
      for (const name of names) {
        const entry = entries.find((candidate) => candidate.name === name);
        // Неизвестные/невидимые имена валидируются выше по роуту — здесь только
        // записи, реально включаемые в проект.
        if (!entry) continue;
        const violation = await checkConfig(c, entry.config, consumer);
        if (violation) return violation;
      }
      return null;
    },
  };
}
