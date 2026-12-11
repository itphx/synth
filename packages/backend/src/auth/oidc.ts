import { jwtVerify, createRemoteJWKSet, customFetch } from 'jose';
import type { User } from '@itphx/synth-shared';
// ADR-099: дискавери/токен-эндпоинты/JWKS OIDC — через единый транспорт доверия TLS/CA.
import { egressFetch } from '@itphx/synth-core';

/**
 * Конфигурация OIDC-клиента (Keycloak, confidential client).
 * Схема Authorization Code + PKCE не обязателен — используем client_secret.
 */
export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /**
   * Дополнительные допустимые `aud` (в дополнение к дефолтам: для id_token —
   * `clientId`, для access_token — `clientId`/`account`). В Keycloak
   * `id_token.aud` = clientId, а `access_token.aud` обычно `account` (строкой
   * или массивом); доп. значения — только для нестандартных конфигураций.
   * Issuer проверяется всегда.
   */
  audience?: string[];
  /**
   * Аудит раунда 4 §7: allowlist клиентов IdP (`azp`), которым разрешено
   * аутентифицировать в API.
   *
   * `aud` access_token в Keycloak — `account`, поэтому сам по себе он не говорит,
   * какой клиент получил токен: без проверки `azp` токен того же realm, выданный
   * **другому** клиенту, аутентифицировал в API.
   *
   * Пусто/не задано (дефолт) — проверки нет: поведение прежнее (`aud` и `iss`
   * проверяются всегда, `azp` — нет), существующие инсталляции не ломаются.
   * Непустой список — `payload.azp` обязан входить в него (id_token и
   * access_token одинаково), иначе отказ аутентификации; отсутствие `azp` при
   * непустом списке — тоже отказ (fail-closed, см. `_assertAzp`).
   */
  allowedAzp?: string[];
  /**
   * ADR-140: источник групп пользователя — claim IdP и allowlist имён.
   * Пустой allowlist — групп нет (fail-closed): «принять все» невозможно.
   */
  groups?: {
    /** Имя claim'а с группами (Keycloak — `groups`). */
    claim?: string;
    /** Allowlist имён групп; пусто — ни одна группа не принимается. */
    allow?: string[];
  };
}

/** Audience access_token по умолчанию (Keycloak): клиент либо `account`. */
const DEFAULT_ACCESS_TOKEN_AUDIENCE = 'account';

/** Имя claim'а с группами по умолчанию (Keycloak кладёт плоский массив `groups`). */
const DEFAULT_GROUPS_CLAIM = 'groups';

/**
 * Нормализовать allowlist `azp` (аудит раунда 4 §7): trim, дедуп, отбросить пустые
 * и не-строки. Пустой результат — проверки `azp` нет (прежнее поведение).
 */
export function normalizeAzpAllowlist(raw?: readonly unknown[] | null): string[] {
  if (!Array.isArray(raw)) return [];
  const list = raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return [...new Set(list)];
}

/** Подмножество документа discovery OpenID Connect. */
export interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  /**
   * RFC 7009 endpoint отзыва токенов. **Опционален** (в `OAuth 2.0` он не
   * обязателен): без него `revokeRefreshToken` — тихий no-op.
   */
  revocation_endpoint?: string;
}

/** Результат обмена authorization code на токены. */
export interface OidcTokenResult {
  id_token: string;
  access_token: string;
  /**
   * Refresh-токен (если IdP его выдал — offline/regular session). Хранится
   * **только в памяти сессии** (`ServerSession.refreshToken`) для best-effort
   * отзыва при выходе: никогда не попадает в ответы API, логи и историю.
   */
  refresh_token?: string;
}

/**
 * Таймаут запроса отзыва refresh-токена, мс.
 *
 * Revoke — **best-effort побочное действие**: logout не должен ждать IdP
 * дольше пары секунд (или вообще упасть, если IdP недоступен).
 */
const REVOKE_TIMEOUT_MS = 3000;

/** Известные роли Synth (в realm роли записаны в нижнем регистре). */
const KNOWN_ROLES = ['ADMIN', 'USER', 'LEAD', 'AUDITOR'] as const;

/**
 * Однократное `debug`-предупреждение об отсутствии `revocation_endpoint` в
 * discovery: без него выход из Synth не отзывает refresh-токен на IdP (RFC 7009
 * endpoint не обязателен). Повторных записей нет — иначе лог шумит на каждый logout.
 */
let revocationEndpointMissingWarned = false;

function warnRevocationEndpointMissing(): void {
  if (revocationEndpointMissingWarned) return;
  revocationEndpointMissingWarned = true;
  console.debug(
    '[auth] в OIDC discovery нет revocation_endpoint — logout не отзывает refresh-токен на IdP',
  );
}

/**
 * OIDC-клиент: discovery, authorize URL, обмен кода, верификация JWT.
 */
export class OidcClient {
  private _discovery: OidcDiscovery | null = null;

  /** Нормализованный allowlist `azp` (аудит раунда 4 §7); пусто — проверки нет. */
  private readonly _azpAllow: string[];

  constructor(private readonly config: OidcConfig) {
    this._azpAllow = normalizeAzpAllowlist(config.allowedAzp);
  }

  /**
   * GET ${issuer}/.well-known/openid-configuration.
   * Результат кэшируется на время жизни инстанса.
   */
  async getDiscovery(): Promise<OidcDiscovery> {
    if (this._discovery) return this._discovery;
    const url = `${this.config.issuer}/.well-known/openid-configuration`;
    // ADR-099: дискавери — через единый транспорт доверия TLS/CA.
    const res = await egressFetch(url);
    if (!res.ok) {
      throw new Error(`OIDC discovery failed: ${res.status} ${url}`);
    }
    const doc = (await res.json()) as OidcDiscovery;
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new Error('OIDC discovery не содержит обязательных endpoint-ов');
    }
    this._discovery = doc;
    return doc;
  }

  /**
   * URL для редиректа пользователя на authorize endpoint.
   */
  async authorizeUrl(state: string): Promise<string> {
    const discovery = await this.getDiscovery();
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: 'openid profile email',
      state,
    });
    return `${discovery.authorization_endpoint}?${params.toString()}`;
  }

  /**
   * POST token_endpoint (form-urlencoded) — обмен authorization code на токены.
   */
  async exchangeCode(code: string): Promise<OidcTokenResult> {
    const discovery = await this.getDiscovery();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });

    // ADR-099: обмен кода на токены — через единый транспорт доверия TLS/CA.
    const res = await egressFetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      throw new Error(`OIDC token exchange failed: ${res.status}`);
    }
    const data = (await res.json()) as Partial<OidcTokenResult>;
    if (!data.id_token || !data.access_token) {
      throw new Error('OIDC token exchange не вернул id_token/access_token');
    }
    return {
      id_token: data.id_token,
      access_token: data.access_token,
      ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}),
    };
  }

  /**
   * POST token_endpoint — вход по логину/паролю (ROPC, Resource Owner Password Credentials).
   * scope: 'openid' обязателен — без него Keycloak не возвращает id_token (только access_token).
   */
  async exchangePassword(username: string, password: string): Promise<OidcTokenResult> {
    const discovery = await this.getDiscovery();
    const body = new URLSearchParams({
      grant_type: 'password',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      username,
      password,
      scope: 'openid',
    });
    // ADR-099: ROPC-вход — через единый транспорт доверия TLS/CA.
    const res = await egressFetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`OIDC ROPC failed: ${res.status} ${text}`);
    }
    const data = (await res.json()) as Partial<OidcTokenResult>;
    if (!data.id_token || !data.access_token) {
      throw new Error('OIDC ROPC не вернул id_token/access_token');
    }
    return {
      id_token: data.id_token,
      access_token: data.access_token,
      ...(data.refresh_token ? { refresh_token: data.refresh_token } : {}),
    };
  }

  /**
   * Отозвать refresh-токен на IdP (RFC 7009, `POST revocation_endpoint`).
   *
   * **Best-effort по контракту:** любые ошибки (сеть, таймаут, `4xx/5xx`)
   * глушатся — выход из Synth не должен зависеть от доступности IdP. В лог идёт
   * только факт и статус ответа — **без тела и без самого токена** (инвариант 13).
   *
   * Если `revocation_endpoint` в discovery нет — тихий no-op с однократным
   * `debug`-предупреждением (RFC 7009 не обязывает IdP его публиковать).
   */
  async revokeRefreshToken(token: string): Promise<void> {
    if (!token) return;
    let endpoint: string | undefined;
    try {
      endpoint = (await this.getDiscovery()).revocation_endpoint;
    } catch (err) {
      // Дискавери недоступно — отзывать некуда; факт в лог, деталей нет.
      console.warn(
        '[auth] revoke refresh-токена пропущен: OIDC discovery недоступно',
        err instanceof Error ? err.name : '',
      );
      return;
    }
    if (!endpoint) {
      warnRevocationEndpointMissing();
      return;
    }

    const body = new URLSearchParams({
      token,
      token_type_hint: 'refresh_token',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REVOKE_TIMEOUT_MS);
    try {
      // ADR-099: revoke — через единый транспорт доверия TLS/CA.
      const res = await egressFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: controller.signal,
      });
      // RFC 7009: `200` — отозван или был неизвестен; иное — не ошибка выхода.
      if (!res.ok) {
        console.warn(`[auth] revoke refresh-токена: IdP ответил ${res.status}`);
      }
    } catch (err) {
      // Таймаут/сеть: в лог — только класс ошибки, без URL/токена.
      console.warn(
        '[auth] revoke refresh-токена не удался:',
        err instanceof Error ? err.name : 'unknown',
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Проверка JWT (id_token или access_token) через JWKS провайдера.
   * Проверяются подпись, `iss` (issuer), `aud` и — если задан allowlist — `azp`.
   * Возвращает User-подобный объект: id, username, email, roles.
   */
  async verifyToken(token: string): Promise<OidcUser> {
    const discovery = await this.getDiscovery();
    const jwks = this._remoteJwks(discovery.jwks_uri);
    // Тип bearer-токена заранее неизвестен (id_token или access_token), поэтому
    // принимаем audience обоих классов: clientId (id_token) и clientId/`account`
    // (access_token Keycloak). Issuer проверяется всегда.
    const { payload } = await jwtVerify(token, jwks, {
      issuer: this.config.issuer,
      audience: this._anyTokenAudience(),
    });
    this._assertAzp(payload);
    return extractUser(payload, this.config.clientId, this.config.groups);
  }

  /**
   * Проверка пары id_token + access_token через JWKS провайдера.
   * Роли: из id_token, если пусто — из access_token (client roles учитываются).
   * Группы: тот же fallback (id_token → access_token).
   */
  async verifyTokens(idToken: string, accessToken: string): Promise<OidcUser> {
    const discovery = await this.getDiscovery();
    const jwks = this._remoteJwks(discovery.jwks_uri);
    const { payload: idPayload } = await jwtVerify(idToken, jwks, {
      issuer: this.config.issuer,
      // id_token.aud = clientId (+ доп. из конфига).
      audience: this._idTokenAudience(),
    });
    // Аудит раунда 4 §7: `azp` проверяется одинаково для обоих токенов.
    this._assertAzp(idPayload);
    const { payload: accessPayload } = await jwtVerify(accessToken, jwks, {
      issuer: this.config.issuer,
      // Keycloak кладёт в access_token.aud `account`, а клиента — в `azp`;
      // принимаем clientId ИЛИ `account` (+ доп. из конфига), чтобы не ломать
      // валидные токены. Сам `azp` — только при заданном allowlist
      // (`auth.oidc.allowedAzp`): пустой список = прежнее поведение, иначе токены
      // realm-клиентов (напр. `synth-cli`) отвергались бы. Issuer и подпись — всегда.
      audience: this._accessTokenAudience(),
    });
    this._assertAzp(accessPayload);
    return extractUserFromTokens(idPayload, accessPayload, this.config.clientId, this.config.groups);
  }

  /**
   * Аудит раунда 4 §7: проверка `azp` — клиента, которому выдан токен.
   *
   * Пустой allowlist — проверки нет (прежнее поведение, ни одного нового отказа).
   * Непустой — `azp` обязан входить в список, иначе `Error`: вызывающие пути уже
   * отдают `401` (middleware — «не аутентифицирован», `/auth/login` и
   * `/auth/callback` — `UNAUTHORIZED`), отдельного 500 нет.
   *
   * **`azp` отсутствует → отказ (fail-closed), а не сверка с `aud`.** Причины:
   * (1) проверка включается только явной настройкой администратора, и её смысл —
   * «в API входят только клиенты инстанса»; токен без сведений о клиенте этому
   * доверию не удовлетворяет; (2) fallback на `aud` не закрывает находку: атака
   * идёт именно токеном с `aud=account`, и подстановка `aud` вернула бы его в
   * оборот; (3) на целевом IdP (Keycloak) `azp` есть и в id_token, и в
   * access_token, т.е. отказ по отсутствию `azp` практически не срабатывает, а
   * для IdP без `azp` опция просто не включается.
   */
  private _assertAzp(payload: Record<string, unknown>): void {
    if (this._azpAllow.length === 0) return;
    const azp = typeof payload.azp === 'string' ? payload.azp.trim() : '';
    if (azp && this._azpAllow.includes(azp)) return;
    // В тексте ошибки — только `azp` (public client_id), ни токена, ни секретов.
    throw new Error(
      azp
        ? `OIDC: клиент azp="${azp}" не входит в auth.oidc.allowedAzp`
        : 'OIDC: в токене нет claim\'а azp, а auth.oidc.allowedAzp задан (fail-closed)',
    );
  }

  /**
   * ADR-099: JWKS-набор с **явным** транспортом доверия TLS/CA (`egressFetch`),
   * а не через глобальный dispatcher процесса — точка не зависит от глобального
   * состояния (`applyGlobalTlsTrust` остаётся основным каналом для прочих fetch).
   * jose 6 отдаёт кастомный транспорт через символ `customFetch`.
   */
  private _remoteJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
    return createRemoteJWKSet(new URL(jwksUri), {
      [customFetch]: (url, options) =>
        egressFetch(url, {
          headers: options.headers,
          method: options.method,
          redirect: options.redirect,
          signal: options.signal,
        }),
    });
  }

  /** Допустимые `aud` id_token: clientId (+ дополнительные из конфига). */
  private _idTokenAudience(): string[] {
    return [...new Set([this.config.clientId, ...(this.config.audience ?? [])])].filter(Boolean);
  }

  /** Допустимые `aud` access_token: clientId ИЛИ `account` (+ дополнительные). */
  private _accessTokenAudience(): string[] {
    return [
      ...new Set([
        this.config.clientId,
        DEFAULT_ACCESS_TOKEN_AUDIENCE,
        ...(this.config.audience ?? []),
      ]),
    ].filter(Boolean);
  }

  /** Допустимые `aud` для bearer-токена неизвестного типа — объединение. */
  private _anyTokenAudience(): string[] {
    return [...new Set([...this._idTokenAudience(), ...this._accessTokenAudience()])];
  }
}

/** User-подобный объект, извлечённый из OIDC-токена. */
export interface OidcUser {
  id: string;
  username: string;
  email?: string;
  roles: string[];
  /**
   * ADR-140: группы пользователя — снимок claim'а IdP на момент логина,
   * отфильтрованный allowlist'ом. Пусто/нет — групп нет (fail-closed).
   */
  groups?: string[];
}

/**
 * Извлечь известные роли из payload токена Keycloak:
 * realm_access.roles + resource_access.<clientId>.roles (client roles).
 * Нормализация в ВЕРХНИЙ РЕГИСТР + фильтр KNOWN_ROLES, без дубликатов. Дефолт не применяется.
 */
function extractKnownRoles(payload: Record<string, unknown>, clientId?: string): string[] {
  const realmAccess = (payload.realm_access ?? {}) as Record<string, unknown>;
  const rawRoles = Array.isArray(realmAccess.roles)
    ? (realmAccess.roles as unknown[]).filter((r): r is string => typeof r === 'string')
    : [];

  if (clientId) {
    const resourceAccess = (payload.resource_access ?? {}) as Record<string, unknown>;
    const clientAccess = (resourceAccess[clientId] ?? {}) as Record<string, unknown>;
    if (Array.isArray(clientAccess.roles)) {
      rawRoles.push(...clientAccess.roles.filter((r): r is string => typeof r === 'string'));
    }
  }

  const roles = rawRoles
    .map((r) => r.toUpperCase())
    .filter((r): r is string => (KNOWN_ROLES as readonly string[]).includes(r));

  return [...new Set(roles)];
}

/**
 * ADR-140: извлечь группы пользователя из payload токена.
 *
 * Claim — **верхнего уровня** (Keycloak кладёт плоский массив `groups`);
 * вложенные пути не разбираются. Нормализация: trim, только `string`-элементы,
 * дедуп, порядок claim'а сохраняется.
 *
 * Фильтр — по `allow` (allowlist) **точным** совпадением: имена групп Keycloak
 * регистрозависимы, в верхний регистр не приводим. Пустой allowlist → `[]`
 * (fail-closed: «принять все» невозможно). Claim отсутствует или это не
 * массив → `[]` (без throw — кривой токен не ломает аутентификацию).
 */
export function extractGroups(
  payload: Record<string, unknown>,
  cfg?: { claim?: string; allow?: string[] } | null,
): string[] {
  const allow = (cfg?.allow ?? [])
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (allow.length === 0) return [];
  const allowSet = new Set(allow);

  const claim = cfg?.claim?.trim() || DEFAULT_GROUPS_CLAIM;
  const raw = payload[claim];
  if (!Array.isArray(raw)) return [];

  const groups: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || !allowSet.has(name)) continue;
    if (!groups.includes(name)) groups.push(name);
  }
  return groups;
}

/**
 * Извлечь пользователя из payload id_token Keycloak:
 * - username = preferred_username (fallback email, sub)
 * - roles = realm_access.roles + resource_access.<clientId>.roles → ВЕРХНИЙ РЕГИСТР + фильтр известных (ADMIN/USER/LEAD/AUDITOR)
 * - groups = claim'а групп (ADR-140) — по allowlist'у; пусто → `[]`
 * - если ролей нет — дефолт ['USER']
 */
export function extractUser(
  payload: Record<string, unknown>,
  clientId?: string,
  groups?: { claim?: string; allow?: string[] } | null,
): OidcUser {
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const email = typeof payload.email === 'string' ? payload.email : undefined;
  const preferredUsername = typeof payload.preferred_username === 'string'
    ? payload.preferred_username
    : undefined;
  const username = preferredUsername || email || sub || '';

  const roles = extractKnownRoles(payload, clientId);

  return {
    id: sub || username || 'oidc-user',
    username: username || 'oidc-user',
    email,
    roles: roles.length > 0 ? roles : ['USER'],
    groups: extractGroups(payload, groups),
  };
}

/**
 * Объединить роли и группы из id_token и access_token: из id_token, если пусто —
 * из access_token. Поля id/username/email берутся из id_token.
 */
export function extractUserFromTokens(
  idPayload: Record<string, unknown>,
  accessPayload: Record<string, unknown>,
  clientId?: string,
  groups?: { claim?: string; allow?: string[] } | null,
): OidcUser {
  const idRoles = extractKnownRoles(idPayload, clientId);
  const accessRoles = extractKnownRoles(accessPayload, clientId);
  const roles = idRoles.length > 0 ? idRoles : accessRoles;
  const idGroups = extractGroups(idPayload, groups);
  const accessGroups = extractGroups(accessPayload, groups);
  const resolvedGroups = idGroups.length > 0 ? idGroups : accessGroups;
  const user = extractUser(idPayload, clientId, groups);
  return { ...user, roles: roles.length > 0 ? roles : ['USER'], groups: resolvedGroups };
}

/**
 * Собрать полноценный User из OIDC-пользователя (объект User требует служебные поля).
 *
 * ADR-140: группы переносятся **только если список непуст** — иначе поле не
 * добавляется вовсе (у пользователя без групп `groups` отсутствует).
 */
export function oidcUserToUser(o: OidcUser): User {
  return {
    id: o.id,
    username: o.username,
    email: o.email,
    roles: o.roles,
    ...(o.groups && o.groups.length > 0 ? { groups: [...o.groups] } : {}),
    preferredLanguage: 'ru',
    createdAt: new Date().toISOString(),
    teamRole: o.roles[0] || 'USER',
    notes: '',
    interviewCompleted: false,
  };
}

/**
 * Лениво создать OIDC-клиент из конфига (мемоизация).
 * Безопасно при отсутствии oidc-конфига: возвращает null вместо выбрасывания ошибки.
 */
export function createLazyOidcClient(oidc?: OidcConfig): () => OidcClient | null {
  let client: OidcClient | null | undefined;

  return () => {
    if (client !== undefined) return client;
    if (!oidc || !oidc.issuer || !oidc.clientId || !oidc.clientSecret) {
      client = null;
      return null;
    }
    client = new OidcClient(oidc);
    return client;
  };
}
