/**
 * PROP-145 (фаза 5c): **инвентарь каталога `{dataDir}/secrets`** — раскладка
 * «файл ↔ vault» без чтения значений.
 *
 * К фазе 5c в `secrets/` смешались три разных класса файлов, и отличить их
 * «на глаз» нельзя:
 *
 * | Класс | Что это | Примеры |
 * |-------|---------|---------|
 * | **покрыто vault** | файл — материализация записи vault (источник истины в vault) | `metrics-token`, `plugin-token`, `proxy-password`, `proxy/<name>.password`, `ssh-keys/<id>.json` |
 * | **исключение** | остаётся файлом осознанно: нужен до старта vault (корень доверия/подключение к БД), внешнему процессу либо это не секрет vault | `master.key`, `api-key`, `postgres-password`, `executor-token`, `tls/**`, `oauth/<provider>.client_secret` |
 * | **должно переехать (legacy)** | секрет ещё живёт в файле/записи, а не в vault | материализация без записи vault, `ssh-keys/*.json` без `secretRef`, `webhooks/subscriptions.json` без `secretRef` |
 *
 * Зачем отдельный модуль: `synth doctor` обязан показывать **раскладку**, а не
 * «есть файл/нет файла», и делать это, не читая содержимое (ADR-091: doctor не
 * раскрывает секреты даже в диагностике). Поэтому классификация — **чистая
 * функция**: на вход идут только имена файлов (результат обхода каталога) и имена
 * записей vault (метаданные), на выходе — три группы имён с машинными кодами
 * причин.
 *
 * Правила чтения отчёта:
 * - пути внутри `secrets/` — **относительно** каталога (`metrics-token`,
 *   `proxy/team.password`); факты вне каталога (подписки webhooks) приходят
 *   относительно `{dataDir}` (`webhooks/subscriptions.json`);
 * - ни значение, ни шифротекст, ни размер материала в отчёт не попадают:
 *   имена файлов и коды причин — всё, что видит оператор;
 * - неизвестный файл (`notes.txt`, хвост атомарной записи `.metrics-token.<uuid>.tmp`)
 *   классификации не подлежит: это не секрет PROP-145, и объявлять его
 *   «должен переехать» значило бы врать в диагностике.
 *
 * Единственный потребитель — проверка `secrets-inventory` в `synth doctor`; она же
 * показывает, что осталось до `synth doctor --fix` (вебхуки/SSH-ключи) и до
 * bootstrap при следующем старте (файловые токены).
 */
import { sshKeySecretName } from './ssh-key-vault.js';
import { proxyPasswordSecretName } from './proxy-password.js';

/** Группа инвентаря: покрыто vault / осознанное исключение / должно переехать. */
export type SecretsInventoryGroup = 'covered' | 'exceptions' | 'legacy';

/**
 * Машинный код причины попадания в группу (без значений; стабилен для
 * тестов/UI, текст для человека — в `reason`).
 */
export type SecretsInventoryCode =
  /** Файл-материализация записи vault (источник истины — vault). */
  | 'vault-materialized'
  /** Материализация есть, записи vault нет: секрет живёт только в файле. */
  | 'vault-record-missing'
  /** Запись SSH-ключа: материал уже в vault (`secretRef`). */
  | 'ssh-key-vault'
  /** Запись SSH-ключа: материал ещё в самой записи (не в vault). */
  | 'ssh-key-no-secret-ref'
  /** Подписка webhooks: signing-секрет в записи, а не в vault. */
  | 'webhook-no-secret-ref'
  /** `master.key` — корень доверия, нужен до старта vault. */
  | 'master-key'
  /** `api-key` — локальный ключ доступа к API (bootstrap-аутентификация). */
  | 'api-key'
  /** `postgres-password` — пароль БД, нужен до первого подключения. */
  | 'postgres-password'
  /** `executor-token` — токен доверия исполнителя (часто вне `dataDir`). */
  | 'executor-token'
  /** `tls/**` — материал TLS/mTLS (корень доверия исходящих соединений). */
  | 'tls-material'
  /** `oauth/<provider>.client_secret` — секрет OAuth-провайдера (ADR-105). */
  | 'oauth-client-secret';

/** Элемент инвентаря: имя файла и причина (значения не участвуют). */
export interface SecretsInventoryItem {
  /**
   * Путь файла: внутри `secrets/` — относительно каталога (`metrics-token`),
   * для фактов вне каталога — относительно `{dataDir}`.
   */
  file: string;
  code: SecretsInventoryCode;
  /** Пояснение человеку: почему файл в этой группе (без содержимого). */
  reason: string;
  /** Имя записи vault, которая покрывает файл (для `covered`/`legacy`). */
  secretName?: string;
}

/** Legacy-раскладка, которую нельзя вывести из имени файла (факт порта, без значений). */
export interface SecretsInventoryLegacyHint {
  /** Путь относительно `{dataDir}` (`webhooks/subscriptions.json`). */
  file: string;
  /** Машинный код причины (только legacy-коды). */
  code: Extract<SecretsInventoryCode, 'webhook-no-secret-ref' | 'ssh-key-no-secret-ref'>;
  /** Имя записи vault, которая должна появиться (`webhook-<id>`, `ssh-<id>`). */
  secretName?: string;
  /** Пояснение; не задано — берётся по коду. */
  reason?: string;
}

/** Вход классификации: только имена и метаданные, без содержимого. */
export interface SecretsInventoryInput {
  /**
   * Имена файлов относительно `{dataDir}/secrets` (подкаталоги — через `/`:
   * `tls/ca.pem`, `proxy/team.password`). Порядок и дубли не важны.
   */
  files: readonly string[];
  /** Имена записей vault в скоупе `instance` (`VaultSecretRepository.list`). */
  vaultNames: readonly string[];
  /**
   * Legacy-факты, выявленные портами по метаданным (подписки webhooks без
   * `secretRef`). SSH-ключи выводимы из имён (`ssh-keys/<id>.json` ↔ `ssh-<id>`) и
   * отдельного факта не требуют.
   */
  legacy?: readonly SecretsInventoryLegacyHint[];
}

/** Результат классификации: три группы имён (порядок — по имени файла). */
export interface SecretsInventoryResult {
  /** Файлы, покрытые записью vault (материализация либо материал ключа). */
  covered: SecretsInventoryItem[];
  /** Файлы, которые остаются файлами осознанно (с причиной). */
  exceptions: SecretsInventoryItem[];
  /** Файлы/записи, которые должны переехать в vault. */
  legacy: SecretsInventoryItem[];
}

/** Пояснения исключений — почему файл остаётся файлом (единый текст для отчёта). */
const EXCEPTION_REASONS: Partial<Record<SecretsInventoryCode, string>> = {
  'master-key': 'корень доверия: мастер-ключ нужен до старта vault (ADR-076)',
  'api-key': 'bootstrap-аутентификация локального API до слоя хранения',
  'postgres-password': 'пароль БД нужен до первого подключения к хранилищу (ADR-097)',
  'executor-token': 'токен доверия исполнителя читается внешним процессом (часто вне dataDir)',
  'tls-material': 'материал TLS/mTLS — корень доверия исходящих соединений (ADR-099)',
  'oauth-client-secret': 'client_secret OAuth читается резолвером конфига (ADR-105)',
};

/** Пояснения legacy — что именно должно переехать. */
const LEGACY_REASONS: Partial<Record<SecretsInventoryCode, string>> = {
  'vault-record-missing': 'файл-материализация есть, записи vault нет — секрет живёт только в файле',
  'ssh-key-no-secret-ref': 'запись SSH-ключа без secretRef: материал в записи, а не в vault',
  'webhook-no-secret-ref': 'подписка webhooks без secretRef: signing-секрет в записи, а не в vault',
};

/** Пояснение для файла-материализации, покрытого vault. */
const MATERIALIZED_REASON = 'материализация записи vault (файл — совместимость)';

/** Пояснение для записи SSH-ключа, материал которой уже в vault. */
const SSH_KEY_COVERED_REASON = 'материал ключа в vault (secretRef), файл — запись ключа';

/** Файлы `secrets/` верхнего уровня, которые остаются файлами осознанно. */
const TOP_LEVEL_EXCEPTIONS: Readonly<Record<string, SecretsInventoryCode>> = {
  'master.key': 'master-key',
  'api-key': 'api-key',
  'postgres-password': 'postgres-password',
  'executor-token': 'executor-token',
};

/**
 * Файлы `secrets/` верхнего уровня — материализация записи vault.
 *
 * Имя записи совпадает с именем файла (так устроены потребители:
 * `metrics/token.ts` → `metrics-token`, `engine/plugins/remote/process.ts` →
 * `plugin-token`, `proxy-password.ts` для профиля `default`), поэтому отдельной
 * таблицы «файл → имя секрета» здесь нет — кроме профилей прокси (ниже).
 */
const TOP_LEVEL_MATERIALIZED: ReadonlySet<string> = new Set([
  'metrics-token',
  'plugin-token',
  'proxy-password',
]);

/** Подкаталог записей SSH-ключей (`{dataDir}/secrets/ssh-keys/<id>.json`). */
const SSH_KEYS_SUBDIR = 'ssh-keys/';

/** Подкаталог материалов TLS (`{dataDir}/secrets/tls/**`). */
const TLS_SUBDIR = 'tls/';

/** Подкаталог `client_secret` OAuth-провайдеров (`{dataDir}/secrets/oauth/`). */
const OAUTH_SUBDIR = 'oauth/';

/** Суффикс файла `client_secret` OAuth-провайдера (ADR-105). */
const OAUTH_CLIENT_SECRET_SUFFIX = '.client_secret';

/** Подкаталог паролей профилей прокси (`{dataDir}/secrets/proxy/<name>.password`). */
const PROXY_SUBDIR = 'proxy/';

/** Суффикс файла пароля профиля прокси (`{dataDir}/secrets/proxy/<name>.password`). */
const PROXY_PASSWORD_SUFFIX = '.password';

/** Нормализация имени файла: единый разделитель, без ведущих `./` и `/`. */
function normalizeSecretPath(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** Имя записи vault для файла-материализации: `proxy/<name>.password` — особый случай. */
function materializedSecretName(path: string): string | null {
  if (TOP_LEVEL_MATERIALIZED.has(path)) return path;
  if (!path.startsWith(PROXY_SUBDIR) || !path.endsWith(PROXY_PASSWORD_SUFFIX)) return null;
  const name = path.slice(PROXY_SUBDIR.length, -PROXY_PASSWORD_SUFFIX.length);
  // `proxy/<name>.password` — ровно один сегмент имени: вложенные пути не наши.
  if (name === '' || name.includes('/')) return null;
  // Имя записи выводит тот же хелпер, что и запись пароля (`default` → `proxy-password`).
  return proxyPasswordSecretName(name);
}

/** Имя записи vault для записи SSH-ключа: `ssh-keys/<id>.json` → `ssh-<id>`. */
function sshKeySecretNameForFile(path: string): string | null {
  if (!path.startsWith(SSH_KEYS_SUBDIR) || !path.endsWith('.json')) return null;
  const id = path.slice(SSH_KEYS_SUBDIR.length, -'.json'.length);
  if (id === '' || id.includes('/')) return null;
  return sshKeySecretName(id);
}

/** Классификация одного имени файла относительно `secrets/`. */
type FileClassification =
  | { group: 'exceptions'; code: SecretsInventoryCode }
  | {
    group: 'materialized' | 'ssh-key';
    code: Extract<SecretsInventoryCode, 'vault-materialized' | 'ssh-key-vault'>;
    secretName: string;
  }
  | null;

/**
 * Классифицирует имя файла `secrets/` (чистая функция, без ФС).
 *
 * `null` — файл не относится к PROP-145 (неизвестное имя, хвост атомарной
 * записи, вложенный каталог с чужими данными): в отчёт он не попадает.
 */
export function classifySecretsFile(file: string): FileClassification {
  const path = normalizeSecretPath(file);
  if (path === '') return null;

  const exception = TOP_LEVEL_EXCEPTIONS[path];
  if (exception !== undefined) return { group: 'exceptions', code: exception };

  if (path.startsWith(TLS_SUBDIR)) return { group: 'exceptions', code: 'tls-material' };
  if (path.startsWith(OAUTH_SUBDIR) && path.endsWith(OAUTH_CLIENT_SECRET_SUFFIX)) {
    return { group: 'exceptions', code: 'oauth-client-secret' };
  }

  const materialized = materializedSecretName(path);
  if (materialized !== null) {
    return { group: 'materialized', code: 'vault-materialized', secretName: materialized };
  }

  const sshKey = sshKeySecretNameForFile(path);
  if (sshKey !== null) {
    return { group: 'ssh-key', code: 'ssh-key-vault', secretName: sshKey };
  }

  return null;
}

/** Детерминированный порядок отчёта: по имени файла (не зависит от ФС). */
function compareItems(a: SecretsInventoryItem, b: SecretsInventoryItem): number {
  if (a.file === b.file) return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  return a.file < b.file ? -1 : 1;
}

/** Дедуп по `file`+`code`: одинаковые факты (повтор имени, два стора) — один элемент. */
function dedupe(items: SecretsInventoryItem[]): SecretsInventoryItem[] {
  const seen = new Set<string>();
  const unique: SecretsInventoryItem[] = [];
  for (const item of items) {
    const key = `${item.code}\u0000${item.file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

/**
 * Классифицирует каталог `{dataDir}/secrets` (чистая функция).
 *
 * Покрытие определяется по имени записи vault: файл-материализация считается
 * переехавшей, когда в vault есть запись с ожидаемым именем. Отсутствие записи —
 * `legacy` (`vault-record-missing`): значение пока живёт в файле, и его перенесёт
 * bootstrap при старте либо ручная правка через UI/API.
 *
 * Для `ssh-keys/<id>.json` имя записи выводится из id (`ssh-<id>`); запись без
 * `secretRef` при существующей записи vault ловит отдельная проверка
 * `ssh-keys-vault` (она читает порт ключей и видит ссылку точно) — здесь важна
 * раскладка «материал уже в vault / ещё нет».
 */
export function classifySecretsInventory(
  input: SecretsInventoryInput,
): SecretsInventoryResult {
  const vaultNames = new Set(input.vaultNames.map((name) => name.trim()));
  const covered: SecretsInventoryItem[] = [];
  const exceptions: SecretsInventoryItem[] = [];
  const legacy: SecretsInventoryItem[] = [];

  for (const file of input.files) {
    const classification = classifySecretsFile(file);
    if (classification === null) continue;
    const item: SecretsInventoryItem = {
      file: normalizeSecretPath(file),
      code: classification.code,
      reason: '',
    };

    if (classification.group === 'exceptions') {
      exceptions.push({
        ...item,
        reason: EXCEPTION_REASONS[classification.code] ?? 'остаётся файлом осознанно',
      });
      continue;
    }

    const secretName = classification.secretName;
    if (vaultNames.has(secretName)) {
      covered.push({
        ...item,
        secretName,
        reason: classification.group === 'ssh-key' ? SSH_KEY_COVERED_REASON : MATERIALIZED_REASON,
      });
      continue;
    }
    legacy.push({
      ...item,
      secretName,
      code: classification.group === 'ssh-key' ? 'ssh-key-no-secret-ref' : 'vault-record-missing',
      reason: LEGACY_REASONS[
        classification.group === 'ssh-key' ? 'ssh-key-no-secret-ref' : 'vault-record-missing'
      ] ?? 'должен переехать в vault',
    });
  }

  for (const hint of input.legacy ?? []) {
    const file = hint.file.trim();
    if (file === '') continue;
    const item: SecretsInventoryItem = {
      file,
      code: hint.code,
      reason: hint.reason ?? LEGACY_REASONS[hint.code] ?? 'должен переехать в vault',
      ...(hint.secretName !== undefined ? { secretName: hint.secretName } : {}),
    };
    legacy.push(item);
  }

  return {
    covered: dedupe(covered).sort(compareItems),
    exceptions: dedupe(exceptions).sort(compareItems),
    legacy: dedupe(legacy).sort(compareItems),
  };
}
