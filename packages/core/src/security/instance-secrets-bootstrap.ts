/**
 * PROP-145 (фаза 5c): **bootstrap инстансных секретов при старте**.
 *
 * До фазы 5c часть инстансных секретов жила **только** файлом в
 * `{dataDir}/secrets/*` (токен `/metrics` — ADR-094, пароли Basic-аутентификации
 * прокси — ADR-099). Фаза сделала источником истины vault, а файл — материализацией
 * (`security/instance-secrets.ts`). Для уже работающих инсталляций это означало бы
 * «источник истины пуст, значение живёт в файле»: `synth secrets rotate` и правка из
 * UI работали бы с vault, а прокси/скрейп продолжали читать файл.
 *
 * Здесь один шов, который закрывает разрыв при старте: **файл есть, записи в vault
 * нет — создаём запись из файла**. Значение при этом не логируется и наружу не
 * отдаётся (в лог идут только имена записей).
 *
 * Почему один модуль, а не вызовы по месту:
 * - одинаковый порядок и одинаковый лог в обоих профилях (standalone `core` и
 *   managed `backend`) — иначе раскладка секретов зависела бы от точки входа;
 * - имена профилей прокси выводятся из эффективного конфига (см.
 *   `proxyPasswordProfileNames`), а не из каталога файлов: `proxy-<name>-password`
 *   не восстанавливается обратно в `<name>` для произвольных имён;
 * - шаг **best-effort**: сбой bootstrap не должен останавливать инстанс — секрет
 *   продолжает читаться файлом (материализацией), фактическое состояние покажет
 *   `synth doctor` (`secrets-inventory`).
 */
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import { bootstrapMetricsToken } from '../metrics/token.js';
import { bootstrapProxyPasswords } from './proxy-password.js';
import type { InstanceSecretBootstrapResult } from './instance-secrets.js';

/**
 * Имена профилей прокси, для которых ищем файл-материализацию пароля.
 *
 * `default` включается всегда: это и legacy-раскладка (`{dataDir}/secrets/proxy-password`),
 * и имя профиля по умолчанию в режиме профилей (ADR-099) — «лишняя» проверка
 * ничего не создаёт (нет файла — `absent`).
 */
export function proxyPasswordProfileNames(
  proxy: { profiles?: Record<string, unknown> } | undefined,
): string[] {
  const names = new Set<string>(['default']);
  for (const name of Object.keys(proxy?.profiles ?? {})) {
    if (name.trim() !== '') names.add(name);
  }
  return [...names];
}

/** Опции bootstrap инстансных секретов. */
export interface BootstrapInstanceSecretsOptions {
  /** Каталог данных инстанса (`{dataDir}/secrets/*` — материализация). */
  dataDir: string;
  /**
   * Порт секретов (vault). Не задан (нет слоя хранения/деградация) — шаг
   * пропускается: записывать некуда, файл остаётся рабочим путём.
   */
  secrets?: VaultSecretRepository;
  /**
   * Имена профилей прокси из эффективного конфига (`proxyPasswordProfileNames`).
   * Пусто/не задано — пароли прокси не переносятся (имён не знаем).
   */
  proxyProfileNames?: readonly string[];
  /** Лог без значений (по умолчанию молчит: отчёт возвращается вызывающему). */
  log?: (message: string) => void;
}

/** Итог bootstrap по каждому секрету (для лога/диагностики; значения не входят). */
export interface BootstrapInstanceSecretsReport {
  metricsToken: InstanceSecretBootstrapResult;
  proxyPasswords: Record<string, InstanceSecretBootstrapResult>;
}

/**
 * Переносит файловые инстансные секреты в vault (идемпотентно, best-effort).
 *
 * `exists` — запись уже была (vault источник истины, файл не тронут);
 * `created` — запись создана из файла; `absent` — файла нет; `skipped` — нет
 * порта секретов либо значение не прочиталось.
 */
export async function bootstrapInstanceSecrets(
  opts: BootstrapInstanceSecretsOptions,
): Promise<BootstrapInstanceSecretsReport> {
  const { dataDir, secrets, log } = opts;
  if (!secrets) {
    return { metricsToken: 'skipped', proxyPasswords: {} };
  }

  let metricsToken: InstanceSecretBootstrapResult = 'skipped';
  try {
    // Лог «файл перенесён» выдаёт сам `bootstrapInstanceSecret` (без значения).
    metricsToken = await bootstrapMetricsToken(dataDir, secrets, log);
  } catch {
    // Best-effort: секрет продолжает читаться файлом (материализацией).
    metricsToken = 'skipped';
  }

  let proxyPasswords: Record<string, InstanceSecretBootstrapResult> = {};
  const names = opts.proxyProfileNames ?? [];
  if (names.length > 0) {
    try {
      proxyPasswords = await bootstrapProxyPasswords(dataDir, names, secrets, log);
    } catch {
      proxyPasswords = {};
    }
  }

  return { metricsToken, proxyPasswords };
}
