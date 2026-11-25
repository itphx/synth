/**
 * PROP-145 (шаг 3a): эвристика «в `config.env` MCP-сервера лежит **секрет**
 * plaintext».
 *
 * Модель шага: секреты stdio-серверов живут в vault, а реестр
 * (`mcp/registry.json`) хранит только ссылки (`config.envSecrets`); `config.env`
 * остаётся для не-секретных значений (`NODE_ENV`, `GITEA_URL`). До миграции
 * значения вроде `GITEA_TOKEN=…` лежат в реестре открытым текстом (маскируются
 * только в выдаче API — этап 0).
 *
 * Один эвристический шов на два потребителя: проверка `synth doctor`
 * (`mcp-plaintext-env`) и идемпотентная миграция
 * `POST /api/v2/mcp/registry/migrate-env`. Второй копии правила нет — иначе
 * doctor и миграция расходились бы в том, что считается секретом.
 *
 * Значения **не логируются и не возвращаются**: наружу уходят только имена
 * переменных.
 */

/** Минимальная длина значения, при которой оно вообще похоже на секрет. */
export const MCP_PLAINTEXT_ENV_MIN_LENGTH = 20;

/**
 * Значение «плотное»: только base64url/hex-подобные символы (без пробелов,
 * слэшей и кириллицы) — так выглядят токены и ключи.
 */
const OPAQUE_VALUE_RE = /^[A-Za-z0-9_\-.]+$/;

/**
 * Имя переменной намекает на секрет (`GITEA_TOKEN`, `API_KEY`, `DB_PASSWORD`,
 * `*_PAT`, `AUTH_*`, `*_SECRET`).
 */
const SECRET_KEY_RE = /(TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|PAT)/i;

/**
 * Значение переменной похоже на секрет (PROP-145 шаг 3a).
 *
 * Правило: длина ≥ `MCP_PLAINTEXT_ENV_MIN_LENGTH` **и** («плотное» значение
 * либо секретное имя переменной).
 */
export function isLikelyMcpEnvSecret(key: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < MCP_PLAINTEXT_ENV_MIN_LENGTH) return false;
  return OPAQUE_VALUE_RE.test(trimmed) || SECRET_KEY_RE.test(key);
}

/**
 * Ключи `config.env`, значения которых похожи на секреты (только имена).
 *
 * `env` не задан/пуст — пустой список.
 */
export function findPlaintextMcpEnvKeys(
  config: { env?: Record<string, unknown> | undefined } | null | undefined,
): string[] {
  const env = config?.env;
  if (!env || typeof env !== 'object') return [];
  return Object.keys(env).filter((key) => isLikelyMcpEnvSecret(key, env[key]));
}
