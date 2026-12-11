import type { AuthConfig, TestUser, SynthConfig } from '@itphx/synth-shared';
import { loadConfig, resolveDataDir, resolvePort, resolveWorkspacesRoot, resolveMaxUploadBytes, resolveMaxReadBytes, resolveMaxPreviewBytes } from '@itphx/synth-shared';
import type { LoadConfigOptions } from '@itphx/synth-shared/config';
import { resolveApiKeyRoles } from '../auth/api-key.js';

const envStr = (key: string, fallback = ''): string => process.env[key] || fallback;
const envBool = (key: string, fallback = false): boolean =>
  process.env[key] ? process.env[key] === 'true' : fallback;

/**
 * Legacy-имя TTL cookie-сессии managed-профилей (минуты).
 *
 * До появления runtime-настройки `auth.sessionMaxAgeMinutes` TTL задавался
 * только этой переменной. Новое имя — `SYNTH_AUTH_SESSION_MAX_AGE_MINUTES`
 * (декларативный env-реестр `@itphx/synth-shared/config`, применяется в
 * `loadConfig` к `auth.sessionMaxAgeMinutes`), и оно **приоритетнее**.
 * Старое имя оставлено рабочим алиасом: убирать его сразу — ломать развёрнутые
 * managed-инсталляции. Каждое использование пишется в лог один раз (миграция
 * видна оператору).
 */
export const SESSION_MAX_AGE_LEGACY_ENV = 'SYNTH_SESSION_MAX_AGE';

/** Новое env-имя TTL cookie-сессии (минуты). */
export const SESSION_MAX_AGE_ENV = 'SYNTH_AUTH_SESSION_MAX_AGE_MINUTES';

/** Legacy-warn один раз на процесс (иначе строка повторяется при каждом loadBackendConfig). */
let legacySessionMaxAgeWarned = false;

/**
 * Эффективный env-слой TTL cookie-сессии для managed-профиля: новое имя >
 * legacy-алиас > значение конфига (`config.auth.sessionMaxAgeMinutes`, куда уже
 * применён новый env и config.yaml).
 *
 * Legacy-значение разбирается как целое (минуты) и при невалидном содержимом
 * игнорируется с warn (fail-soft — как остальные env-слои): старт не падает из-за
 * опечатки в переменной.
 */
function resolveSessionMaxAgeMinutes(configValue: number): number {
  const legacyRaw = process.env[SESSION_MAX_AGE_LEGACY_ENV];
  if (legacyRaw === undefined || legacyRaw.trim() === '') return configValue;
  // Новое имя приоритетнее: legacy молча уступает (но warn остаётся — иначе
  // оператор не узнает, что переменная больше ни на что не влияет).
  const hasModern = process.env[SESSION_MAX_AGE_ENV] !== undefined;
  const parsed = Number(legacyRaw);
  const valid = Number.isInteger(parsed) && parsed >= 1;
  if (!valid) {
    if (!legacySessionMaxAgeWarned) {
      legacySessionMaxAgeWarned = true;
      console.warn(
        `[config] невалидное значение ${SESSION_MAX_AGE_LEGACY_ENV}="${legacyRaw}" (ожидается целое ≥ 1, минуты) — игнорируется`,
      );
    }
    return configValue;
  }
  if (!legacySessionMaxAgeWarned) {
    legacySessionMaxAgeWarned = true;
    console.warn(
      hasModern
        ? `[config] ${SESSION_MAX_AGE_LEGACY_ENV} игнорируется: приоритет у ${SESSION_MAX_AGE_ENV} — уберите legacy-переменную`
        : `[config] ${SESSION_MAX_AGE_LEGACY_ENV} — устаревшее имя TTL cookie-сессии, используйте ${SESSION_MAX_AGE_ENV}`,
    );
  }
  return hasModern ? configValue : parsed;
}

/**
 * ADR-140: разобрать CSV-список имён групп (`SYNTH_OIDC_GROUPS_ALLOW`).
 * По образцу соседних CSV-полей (`SYNTH_API_KEY_ROLES`,
 * `SYNTH_ATTACHMENTS_MODALITIES`): trim, пустые элементы отбрасываются.
 * Пустая строка → пустой список (групп нет — fail-closed).
 */
function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export interface BackendConfig {
  synth: SynthConfig;
  dataDir: string;
  workspacesRoot: string;
  /** Максимальный размер загрузки файла (`POST /api/v2/fs/upload`), байт (config/env). */
  maxUploadBytes: number;
  /** Максимальный размер файла, отдаваемого `GET /api/v2/fs/read`, байт (config/env). */
  maxReadBytes: number;
  /** Максимальный размер файла, отдаваемого `GET /api/v2/fs/raw` (предпросмотр), байт (config/env). */
  maxPreviewBytes: number;
  port: number;
  auth: AuthConfig;
}

function buildAuthConfig(defaults: SynthConfig['auth']): AuthConfig {
  const debugMode = envBool('SYNTH_AUTH_DEBUG', defaults.debugMode);

  let testUsers: TestUser[] = [];
  if (debugMode) {
    testUsers = [
      {
        username: 'admin',
        apiKey: envStr('SYNTH_TEST_ADMIN_KEY', 'admin-key-123'),
        roles: ['ADMIN'],
        displayName: 'Администратор',
      },
      {
        username: 'developer',
        apiKey: envStr('SYNTH_TEST_USER_KEY', 'user-key-456'),
        roles: ['USER'],
        displayName: 'Разработчик',
      },
      {
        username: 'lead',
        apiKey: envStr('SYNTH_TEST_LEAD_KEY', 'lead-key-789'),
        roles: ['LEAD'],
        displayName: 'Тимлид',
      },
      {
        username: 'auditor',
        apiKey: envStr('SYNTH_TEST_AUDITOR_KEY', 'auditor-key-012'),
        roles: ['AUDITOR'],
        displayName: 'Аудитор',
      },
    ];
  }

  const oidcEnabled = envBool('SYNTH_OIDC_ENABLED', defaults.oidc?.enabled ?? false);

  // ADR-140: источник групп — claim IdP + allowlist имён групп.
  // Приоритет: env > config.yaml > дефолт (пустой allowlist → групп нет,
  // fail-closed; «принять все» невозможно). Явно заданная (в т.ч. пустая)
  // env-переменная перекрывает config.yaml — иначе «выключил» группы оператор
  // не смог бы.
  const groupsClaim = envStr('SYNTH_OIDC_GROUPS_CLAIM', defaults.oidc?.groups?.claim ?? 'groups');
  const groupsAllowEnv = process.env.SYNTH_OIDC_GROUPS_ALLOW;
  const groupsAllow = groupsAllowEnv !== undefined
    ? parseCsvList(groupsAllowEnv)
    : (defaults.oidc?.groups?.allow ?? []);

  // Аудит раунда 4 §7: allowlist клиентов IdP (`azp`) для токенов аутентификации.
  // Пусто (дефолт) — проверки нет (прежнее поведение: `aud` проверяется всегда,
  // `azp` — нет). Явно заданная (в т.ч. пустая) env перекрывает `config.yaml` — как
  // у `SYNTH_OIDC_GROUPS_ALLOW`: иначе «выключить» проверку оператор не смог бы.
  const allowedAzpEnv = process.env.SYNTH_OIDC_ALLOWED_AZP;
  const allowedAzp = allowedAzpEnv !== undefined
    ? parseCsvList(allowedAzpEnv)
    : (defaults.oidc?.allowedAzp ?? []);
  // Опечатка в env (`SYNTH_OIDC_ALLOWED_AZP=", "`) не должна молча выключать
  // проверку: значение задано, но ни одного client_id не дало — говорим в лог.
  // Само значение не печатаем (в нём могут оказаться чужие id/креды кусками).
  if (allowedAzpEnv !== undefined && allowedAzpEnv.trim() !== '' && allowedAzp.length === 0) {
    console.warn(
      '[config] SYNTH_OIDC_ALLOWED_AZP не содержит ни одного client_id — проверка azp в токенах не включена',
    );
  }

  return {
    debugMode,
    apiKey: envStr('SYNTH_API_KEY', defaults.apiKey ?? ''),
    // Аудит F5: роли API-ключа — только явная настройка (`auth.apiKeyRoles` /
    // `SYNTH_API_KEY_ROLES`), дефолт USER. Неизвестная роль — ошибка загрузки.
    apiKeyRoles: resolveApiKeyRoles(defaults.apiKeyRoles),
    testUsers,
    sessionMaxAgeMinutes: resolveSessionMaxAgeMinutes(defaults.sessionMaxAgeMinutes),
    oidc: oidcEnabled
      ? {
          enabled: true,
          issuer: envStr('SYNTH_OIDC_ISSUER', defaults.oidc?.issuer ?? ''),
          clientId: envStr('SYNTH_OIDC_CLIENT_ID', defaults.oidc?.clientId ?? ''),
          clientSecret: envStr('SYNTH_OIDC_CLIENT_SECRET', defaults.oidc?.clientSecret ?? ''),
          redirectUri: envStr('SYNTH_OIDC_REDIRECT_URI', defaults.oidc?.redirectUri ?? 'http://localhost:5002/auth/callback'),
          cliClientId: envStr('SYNTH_OIDC_CLI_CLIENT_ID', defaults.oidc?.cliClientId ?? 'synth-cli'),
          allowedAzp,
          groups: {
            claim: groupsClaim,
            allow: groupsAllow,
          },
        }
      : undefined,
  };
}

export async function loadBackendConfig(options?: LoadConfigOptions): Promise<BackendConfig> {
  const synth = await loadConfig({
    baseDefaults: {
      // PROP-136 (слайс 136a): managed-профиль включает аудит исполнений shell
      // по умолчанию (наблюдаемость произвольного кода обязательна); explicit
      // config.yaml/env (`SYNTH_COMMAND_AUDIT_ENABLED`) перебивают профиль,
      // standalone остаётся выключенным. PROP-136b: зеркальный чекер команд в
      // managed по умолчанию **fail-closed** (недоступность политики = deny);
      // standalone сохраняет `open` из схемы.
      security: { commandAudit: { enabled: true }, commandPolicy: { failMode: 'closed' } },
    },
    ...options,
  });
  const auth = buildAuthConfig(synth.auth);
  const dataDir = resolveDataDir(synth);
  const workspacesRoot = resolveWorkspacesRoot(synth);
  const maxUploadBytes = resolveMaxUploadBytes(synth);
  const maxReadBytes = resolveMaxReadBytes(synth);
  const maxPreviewBytes = resolveMaxPreviewBytes(synth);
  const port = resolvePort(synth, 'SYNTH_PORT', synth.server.port);

  return { synth, dataDir, workspacesRoot, maxUploadBytes, maxReadBytes, maxPreviewBytes, port, auth };
}
