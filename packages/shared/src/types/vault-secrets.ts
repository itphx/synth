/**
 * PROP-145 (шаг 1a): **единый слой секретов (vault)** — модель записи, публичные
 * метаданные и чистые хелперы.
 *
 * Владелец решения (2026-11-25, PROP-145): секрет — это запись с материалом
 * (`enc:v1:…` либо необратимый `hash:sha256:…`), видом (`kind`) и **скоупом
 * `instance | project`**. Пользовательского скоупа нет: в standalone владелец
 * один (инвариант 19), в managed граница — проект (ADR-140).
 *
 * Ключевые свойства модели:
 * - **значение наружу не отдаётся**: публичная форма — `VaultSecretMeta`
 *   (метаданные + необратимая маска), материал живёт только внутри слоя
 *   хранения/сервисов (PROP-145 «Метаданные наружу — никогда значение»);
 * - **состояние записи** (ADR-151): запись можно создать **без значения**
 *   (`pending`) и заполнить позже, а также **отозвать** (`revoked`) и вернуть в
 *   строй (`restore`). Состояние вычисляется из данных записи
 *   (`resolveVaultSecretState`), а не хранится отдельным полем: иначе
 *   `expiresAt`/`revokedAt` и «материал есть» могли бы разойтись между собой;
 * - **OAuth — частный случай** (`kind: 'oauth2'`), а не отдельное хранилище:
 *   refresh-токен лежит в том же материале (`refreshEnc`);
 * - **`kind: 'hash'` необратим**: такие записи (service-keys, event binding keys)
 *   проверяются через `verify()`, раскрытию не подлежат (`hash_not_revealable`);
 * - **`kindSpec` не содержит значения секрета** — только параметры
 *   использования (`header`/`prefix` для `token`, `provider`/`scopes` для
 *   `oauth2`, `username` для `basic`).
 *
 * Модуль browser-safe (без `node:crypto`): UI использует те же метаданные и
 * маску, что и ядро. Поэтому sha256 для `hash`-материала реализован здесь
 * компактно и без Node-зависимостей (проверено тест-векторами FIPS 180-4).
 */

import { maskExternalSecret } from './external-credentials.js';

/**
 * Скоупы секретов (PROP-145, решение владельца): только инстанс и проект.
 * Сессия без проекта (ADR-040) работает только с instance-секретами.
 */
export const VAULT_SECRET_SCOPES = ['instance', 'project'] as const;
export type VaultSecretScope = (typeof VAULT_SECRET_SCOPES)[number];

/**
 * Виды секретов (PROP-145 «Модель записи»). `oauth2` — прежний «внешний
 * доступ» (ADR-105), ставший частным случаем; `hash` — необратимый материал
 * (service-keys, event binding keys): только `verify`, без `reveal`.
 */
export const VAULT_SECRET_KINDS = [
  'token',
  'oauth2',
  'basic',
  'keypair',
  'pem',
  'dsn',
  'hash',
  // ADR-151 (обновление 2026-11-26): `text` — произвольный многострочный текст
  // (конфиг, JSON, приватный документ), `kv` — JSON-объект со строковыми
  // значениями. Оба вида **обратимы** и хранятся как остальные обратимые виды
  // (шифруются целиком); имена ключей `kv` живут в `kindSpec.keys`.
  'text',
  'kv',
] as const;
export type VaultSecretKind = (typeof VAULT_SECRET_KINDS)[number];

/** Префикс id записи секрета (id генерирует хранилище). */
export const VAULT_SECRET_ID_PREFIX = 'sec_';

/**
 * Состояния записи vault (ADR-151).
 *
 * - `pending` — материал **не задан**: агент создал запись и попросил человека
 *   вписать значение (`POST /secrets` без `value`, `synth_secret_create` без
 *   `value`). Использовать такую запись нельзя (`not_initialized`), значение
 *   вписывается `rotate`;
 * - `active` — материал есть, срок не истёк, отзыва не было;
 * - `expired` — `expiresAt` в прошлом (материал есть, но невалиден);
 * - `revoked` — запись отозвана (`revokedAt`): материал сохраняется, но не
 *   используется до `restore`.
 *
 * Состояние — **вычисляемая** величина (`resolveVaultSecretState`), а не
 * отдельная колонка: приоритет — `revoked` > `pending` > `expired` > `active`.
 * Один признак-источник правды на каждое условие исключает расхождение «отозван,
 * но помечен активным».
 */
export const VAULT_SECRET_STATES = ['pending', 'active', 'expired', 'revoked'] as const;
export type VaultSecretState = (typeof VAULT_SECRET_STATES)[number];

/** Версия схемы persisted-файла vault (PROP-145 шаг 1a, ADR-096). */
export const VAULT_SECRET_SCHEMA_VERSION = 1;

/** Префикс необратимого материала `kind: 'hash'` (`hash:sha256:<hex>`). */
export const VAULT_HASH_PREFIX = 'hash:sha256:';

/**
 * PROP-145 (фаза 4b): автор **авто-секретов** обфускации.
 *
 * Записи с таким `createdBy` создаёт не человек, а слой обфускации LLM Gateway
 * (значение задетектировано паттерном и отсутствовало в vault). Из этого
 * признака растут три правила:
 * - TTL-чистка удаляет **только** их (`security.obfuscation.autoCaptureTtlDays`);
 * - лимит `autoCaptureLimitPerScope` считается только по ним;
 * - UI помечает их бейджем «авто» (можно удалить/закрепить вручную).
 *
 * Идентификатор намеренно в форме `system:<подсистема>`: это не пользователь
 * инстанса, а служебный автор (в журнале `scope:'vault'` он же — `actor`).
 */
export const VAULT_AUTO_CAPTURE_CREATED_BY = 'system:obfuscation';

/** Описание авто-секрета (PROP-145 фаза 4b) — подсказка человеку в UI. */
export const VAULT_AUTO_CAPTURE_DESCRIPTION = 'Авто-захват обфускации (PROP-145)';

/** Имя авто-секрета: `auto-<8 hex от sha256(значение)>` (PROP-145 фаза 4b). */
export const VAULT_AUTO_CAPTURE_NAME_PREFIX = 'auto-';

/**
 * Максимальная длина описания записи (PROP-145, шаг 2c): описание
 * человекочитаемое, наружу отдаётся вместе с метаданными и участвует в поиске
 * по списку. Ограничение одно на все слои (shared/HTTP/хранилища/UI).
 */
export const VAULT_SECRET_DESCRIPTION_MAX = 500;

/**
 * Предел **plaintext**-значения секрета (ADR-151, обновление 2026-11-26):
 * `64 КиБ` символов. Один лимит на все слои (порт, HTTP-схема, тулы) — иначе
 * файловая, in-memory и SQL-реализации разошлись бы в том, какое значение
 * считать допустимым.
 *
 * Ограничение относится прежде всего к видам, у которых значение — документ
 * (`text`, `kv`), и проверяется общей функцией `validateVaultPlainValue` в
 * core: у остальных видов значение короткое по природе (токен, DSN, PEM), но
 * лимит применяется единообразно — это защита от «случайно вставили мегабайт».
 */
export const VAULT_SECRET_VALUE_MAX = 64 * 1024;

/**
 * Шаблон **имени** ключа `kv`-секрета (ADR-151): латинская буква или `_` в
 * начале, дальше буквы/цифры/`_`, всего до 64 символов. Тот же вид, что у
 * переменных окружения и ключей конфигурации, — `kv` применяется как раз в env
 * и в файлы. Значение ключа регулируется отдельно (только строка).
 */
export const VAULT_KV_KEY_PATTERN = '^[A-Za-z_][A-Za-z0-9_]{0,63}$';

/**
 * Максимальная длина **имени** записи секрета (ADR-153 §1).
 *
 * Ограничение введено ссылкой на секрет: имя входит в адрес токена
 * (`⟦SYNTH_SECRET:<проект>/<имя>⟧`), поэтому оно обязано быть коротким и
 * однозначно разбираемым. 128 — компромисс: человекочитаемое имя
 * (`gitverse-pat`, `prod-db-password`) влезает с запасом, а токен остаётся
 * компактным.
 */
export const VAULT_SECRET_NAME_MAX = 128;

/**
 * Шаблон имени записи секрета (ADR-153 §1): латинская буква или цифра в начале,
 * дальше латинские буквы/цифры/`.`/`_`/`-`, всего до `VAULT_SECRET_NAME_MAX`.
 *
 * Почему именно так: `/` и `:` **исключены** осознанно — они разделители адреса
 * в токене ссылки (`[<проект>/]<имя>[:<ключ>]`), и с ними разбор был бы
 * неоднозначным. Кириллица исключена по той же причине, по которой имя ключа
 * `kv` — латиница: адрес должен одинаково читаться человеком, моделью и
 * терминалом.
 *
 * Существующие прод-имена (`gitverse-pat`, `ssh-…`, `auto-<hex>`) шаблону
 * соответствуют, миграция имён не нужна.
 */
export const VAULT_SECRET_NAME_PATTERN = `^[A-Za-z0-9][A-Za-z0-9._-]{0,${VAULT_SECRET_NAME_MAX - 1}}$`;

/** Скомпилированный шаблон имени записи (без флага `g`: `test` не хранит состояние). */
const VAULT_SECRET_NAME_RE = new RegExp(VAULT_SECRET_NAME_PATTERN);

/**
 * Имя записи секрета соответствует шаблону ссылки (ADR-153 §1).
 *
 * Чистая функция формы: пустая строка, кириллица, разделители адреса (`/`, `:`),
 * пробелы и слишком длинные имена — `false`. Используется и при создании записи
 * (слой хранения), и при разборе адреса токена (shared/core/UI — одно правило).
 */
export function isVaultSecretName(value: unknown): value is string {
  return typeof value === 'string' && VAULT_SECRET_NAME_RE.test(value);
}

/**
 * Потолок числа ключей `kv`-секрета: имена ключей отдаются наружу
 * (`kindSpec.keys`) и рисуются в карточке записи, поэтому список ограничен.
 */
export const VAULT_KV_MAX_KEYS = 200;

/** Заголовок по умолчанию для `kind: 'token'` (PROP-145, GitVerse достаточно). */
export const DEFAULT_TOKEN_HEADER = 'Authorization';

/** Префикс значения заголовка по умолчанию для `kind: 'token'`. */
export const DEFAULT_TOKEN_PREFIX = 'Bearer ';

/**
 * Ссылка на скоуп записи — то, чем потребитель адресует секрет (PROP-145
 * «Ссылки из потребителей»): `instance` — `projectId: null`, `project` —
 * обязательный `projectId`.
 */
export interface VaultSecretScopeRef {
  scope: VaultSecretScope;
  projectId: string | null;
}

/**
 * Параметры использования секрета (**без значения**). Для `token` —
 * `header`/`prefix`; для `oauth2` — `provider`/`scopes`; для `basic` —
 * `username` (пароль живёт в материале).
 */
export interface VaultSecretKindSpec {
  /** Заголовок передачи токена (`token`); по умолчанию `Authorization`. */
  header?: string;
  /** Префикс значения заголовка (`token`); по умолчанию `Bearer `. */
  prefix?: string;
  /** Ключ OAuth-провайдера (`oauth2`). */
  provider?: string;
  /** Запрошенные/выданные scope'ы (`oauth2`). */
  scopes?: string[];
  /** Имя пользователя (`basic`); пароль — в материале. */
  username?: string;
  /**
   * Публичный ключ пары (`keypair`, PROP-145) — PEM-материал **без приватной
   * части**. Публичный ключ секретом не является, поэтому живёт в параметрах
   * использования, а не в материале; приватный — в `material`.
   */
  publicKey?: string;
  /**
   * **Имена** ключей `kv`-секрета (ADR-151, обновление 2026-11-26) — без
   * значений. Нужны карточке записи, пикеру ссылок и предпроверке
   * `envSecrets`: что вообще лежит в документе, видно без раскрытия.
   *
   * Выводит их **сервер** из значения (`parseVaultKvValue` → `keys`), а не
   * клиент: источник истины — материал записи, иначе метаданные разошлись бы с
   * содержимым. Приём тот же, что у `publicKey`: в `kindSpec` живёт только
   * несекретное.
   */
  keys?: string[];
  /**
   * PROP-145 (фаза 4b): sha256 значения **авто-секрета** (`createdBy:
   * 'system:obfuscation'`) — ключ дедупликации авто-захвата.
   *
   * Зачем: одно и то же задетектированное значение встречается в разных ходах и
   * сессиях; сравнение по хешу находит уже созданную запись в скоупе и
   * переиспользует её ссылку вместо создания дубля. Хеш — **не** значение и не
   * `mask`: восстановить материал по нему нельзя, а префикса исходной строки он
   * не несёт (в отличие от `mask`). Ставится только слоем обфускации; у
   * человеческих записей поля нет.
   */
  fingerprint?: string;
}

/**
 * Полная (persisted) запись секрета — **внутренняя** форма слоя хранения:
 * `material` (`enc:v1:…`) и `refreshEnc` (`enc:v1:…`) наружу не отдаются,
 * только `VaultSecretMeta`.
 */
export interface VaultSecret {
  /** `sec_…` — генерирует хранилище. */
  id: string;
  /** Человекочитаемое имя, уникальное **в скоупе**. */
  name: string;
  /**
   * Необязательное описание записи (PROP-145, до
   * `VAULT_SECRET_DESCRIPTION_MAX` символов) — подсказка человеку, для чего
   * секрет; в поиске по списку участвует наравне с именем.
   */
  description?: string;
  scope: VaultSecretScope;
  /** Для `scope: 'project'` — обязателен; для `instance` — всегда `null`. */
  projectId: string | null;
  kind: VaultSecretKind;
  /**
   * Материал: `enc:v1:…` (AES-256-GCM, мастер-ключ) либо `hash:sha256:…`.
   *
   * `null`/отсутствие — «значения ещё нет» (ADR-151): запись в состоянии
   * `pending`, её заполняют `rotate`/`update` с `value`. Обе формы (`null` и
   * отсутствие поля) означают одно и то же — реализация порта использует ту,
   * что естественна для backend'а (файл/память — отсутствие, SQL — `NULL`).
   */
  material?: string | null;
  /** Зашифрованный refresh-токен (`kind: 'oauth2'`, `enc:v1:…`). */
  refreshEnc?: string;
  kindSpec?: VaultSecretKindSpec;
  /** ISO-8601 срок действия материала. */
  expiresAt?: string;
  /**
   * ISO-8601 момент отзыва записи (ADR-151): материал остаётся, использование
   * запрещено до `restore`. `null`/отсутствие — записи не отзывали.
   */
  revokedAt?: string | null;
  /** ISO-8601 момент последней замены материала (ротация значения). */
  rotatedAt?: string;
  /** ISO-8601 последнее использование (best-effort, `touch`). */
  lastUsedAt?: string;
  /** Кто создал запись (id пользователя инстанса; standalone — `local`). */
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Публичные метаданные секрета — единственная форма, отдаваемая наружу
 * (API/UI): значения нет, вместо него необратимая маска и признаки.
 */
export interface VaultSecretMeta {
  id: string;
  name: string;
  /** Описание записи (PROP-145); не задано — описания нет. */
  description?: string;
  scope: VaultSecretScope;
  projectId: string | null;
  kind: VaultSecretKind;
  kindSpec?: VaultSecretKindSpec;
  expiresAt?: string;
  /** ISO-8601 момент отзыва записи (ADR-151); не отозвана — поля нет. */
  revokedAt?: string;
  rotatedAt?: string;
  lastUsedAt?: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * Состояние записи (ADR-151) — вычислено из данных записи
   * (`resolveVaultSecretState`). Клиенту не нужно складывать `expiresAt`,
   * `revokedAt` и «материал есть» самостоятельно.
   */
  state: VaultSecretState;
  /**
   * Материал задан (`true`) либо запись ждёт значения от человека (`false`,
   * состояние `pending`). Значение при этом не раскрывается.
   */
  initialized: boolean;
  /**
   * Необратимая маска материала (`mask:…`): отличить запись/ротацию, не
   * раскрывая. У `pending`-записи маски нет — пустая строка.
   */
  mask: string;
  /** Есть ли refresh-токен (сам токен не раскрывается). */
  hasRefresh: boolean;
  /** Материал извлекаем (`false` для `kind: 'hash'` — только `verify`). */
  revealable: boolean;
}

/**
 * Машинные коды ошибок слоя секретов (PROP-145). Типизированная ошибка порта
 * (`VaultSecretStoreError` в core) несёт один из этих кодов; текст ошибки
 * **никогда** не содержит значения секрета — только имя/id записи.
 */
export const VAULT_SECRET_ERROR_CODES = [
  /** Некорректный вход (пустое имя, отсутствует значение, смена `kind`). */
  'invalid',
  /** Запись не найдена. */
  'not_found',
  /** Имя уже занято в скоупе. */
  'duplicate_name',
  /** Скоуп/`projectId` несовместимы либо скоуп записи пытаются изменить. */
  'scope_mismatch',
  /** Материал `kind: 'hash'` нельзя раскрыть (только `verify`). */
  'hash_not_revealable',
  /**
   * Материала нет: запись создана без значения (`pending`, ADR-151) — читать и
   * использовать нечего, значение вписывают `rotate`/`update`.
   */
  'not_initialized',
  /** Запись отозвана (`revoked`, ADR-151): материал не используется до `restore`. */
  'revoked',
  /** Не удалось расшифровать материал (смена мастер-ключа, повреждение). */
  'decrypt_failed',
  /** Мастер-ключ недоступен/некорректен — шифрование невозможно. */
  'encryption_unavailable',
  /** Проектный скоуп без `projectId`. */
  'project_required',
] as const;
export type VaultSecretErrorCode = (typeof VAULT_SECRET_ERROR_CODES)[number];

/**
 * Ошибка проверки ссылки на скоуп (`assertVaultScopeRef`). Живёт в shared, т.к.
 * правило (instance ⇒ без проекта, project ⇒ проект обязателен) — часть модели,
 * а не конкретного хранилища.
 */
export class VaultSecretScopeError extends Error {
  constructor(
    readonly code: VaultSecretErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VaultSecretScopeError';
  }
}

/**
 * Проверяет ссылку на скоуп (PROP-145): `instance` не имеет проекта
 * (`scope_mismatch`), `project` требует `projectId` (`project_required`).
 */
export function assertVaultScopeRef(ref: VaultSecretScopeRef): void {
  const projectId = (ref.projectId ?? '').trim();
  if (ref.scope === 'instance') {
    if (projectId !== '') {
      throw new VaultSecretScopeError(
        'scope_mismatch',
        'Instance-секрет не может быть привязан к проекту',
      );
    }
    return;
  }
  if (ref.scope === 'project') {
    if (projectId === '') {
      throw new VaultSecretScopeError('project_required', 'Проектный секрет требует projectId');
    }
    return;
  }
  throw new VaultSecretScopeError(
    'invalid',
    `Неизвестный скоуп секрета: ${String((ref as { scope?: unknown }).scope)}`,
  );
}

/**
 * Идентификатор скоупа для ключей хранения (`instance` либо `projectId`):
 * единая форма для `Map`-ключа в памяти и для имени файла-шарда.
 */
export function vaultScopeId(ref: VaultSecretScopeRef): string {
  assertVaultScopeRef(ref);
  return ref.scope === 'instance' ? 'instance' : (ref.projectId ?? '').trim();
}

/**
 * Параметры передачи токена (PROP-145: для `token` дефолты — `Authorization` /
 * `Bearer `). Значения секрета в `kindSpec` нет — только способ подстановки.
 */
export function resolveTokenHeader(spec?: VaultSecretKindSpec): {
  header: string;
  prefix: string;
} {
  const header = spec?.header?.trim() ?? '';
  return {
    header: header === '' ? DEFAULT_TOKEN_HEADER : header,
    // Префикс — значимая часть (`Bearer ` с пробелом): пустая строка допустима
    // («значение заголовка = сам токен»), поэтому дефолт только при `undefined`.
    prefix: spec?.prefix === undefined ? DEFAULT_TOKEN_PREFIX : spec.prefix,
  };
}

/**
 * Нормализация описания записи (PROP-145): по краям обрезается, пустая строка —
 * «описания нет» (`undefined`, а не `''`). Длину проверяет слой хранения
 * (`validateVaultDescription` в core) — здесь только форма значения, чтобы
 * файловая, in-memory и SQL-реализации отдавали одно и то же.
 */
export function normalizeVaultDescription(value?: string | null): string | undefined {
  // Не-строка (испорченный/чужой persisted-файл) — «описания нет»: чтение не
  // должно падать из-за метаданных, а запись секрета не теряется.
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

/** Копия `kindSpec` (запись не должна делиться ссылками с вызывающим кодом). */
export function cloneVaultKindSpec(spec?: VaultSecretKindSpec): VaultSecretKindSpec | undefined {
  if (!spec) return undefined;
  const copy: VaultSecretKindSpec = {};
  if (spec.header !== undefined) copy.header = spec.header;
  if (spec.prefix !== undefined) copy.prefix = spec.prefix;
  if (spec.provider !== undefined) copy.provider = spec.provider;
  if (spec.scopes !== undefined) copy.scopes = [...spec.scopes];
  if (spec.username !== undefined) copy.username = spec.username;
  if (spec.publicKey !== undefined) copy.publicKey = spec.publicKey;
  // ADR-151: имена ключей `kv` — такой же массив, копируется (запись не должна
  // делить ссылку на массив с вызывающим кодом).
  if (spec.keys !== undefined) copy.keys = [...spec.keys];
  // PROP-145 (фаза 4b): ключ дедупликации авто-секретов переживает копирование
  // (иначе файловая/in-memory/SQL реализации теряли бы его на записи).
  if (spec.fingerprint !== undefined) copy.fingerprint = spec.fingerprint;
  return copy;
}

// --- `kv`-секрет (ADR-151, обновление 2026-11-26): разбор значения ---

/** Скомпилированный шаблон имени ключа (без флага `g`: `test` не хранит состояние). */
const VAULT_KV_KEY_RE = new RegExp(VAULT_KV_KEY_PATTERN);

/**
 * Почему значение `kv` не принято. Коды фиксированы, чтобы вызывающий слой
 * строил **свой** текст ошибки: сообщение `JSON.parse` содержит фрагмент входа,
 * а это значение секрета — наружу оно попасть не должно.
 *
 * - `invalid_json` — строка не разбирается как JSON;
 * - `not_object` — разобралась, но это не объект (`null`, массив, число);
 * - `invalid_key` — имя ключа не соответствует `VAULT_KV_KEY_PATTERN`;
 * - `non_string_value` — значение ключа не строка (вложенный объект/число/…);
 * - `too_large` — длиннее `VAULT_SECRET_VALUE_MAX`.
 */
export type VaultKvParseFailureReason =
  | 'invalid_json'
  | 'not_object'
  | 'invalid_key'
  | 'non_string_value'
  | 'too_large';

/** Итог разбора `kv`-значения: либо пары «ключ → значение», либо код причины. */
export type VaultKvParseResult =
  | { ok: true; entries: Record<string, string>; keys: string[] }
  | { ok: false; reason: VaultKvParseFailureReason };

/**
 * Разбор значения `kind: 'kv'` (ADR-151) — **единственное** место правила
 * «что такое корректный kv», общее для слоя хранения, HTTP и тулов.
 *
 * Значение — JSON-объект, все значения которого — **строки** (многострочные в
 * том числе: JSON это позволяет без своего формата). Дубликатов ключей не
 * бывает по природе JSON-объекта.
 *
 * Ответ **никогда** не содержит исходный текст ошибки парсера: он включает
 * фрагмент входа, то есть значение секрета. Наружу идёт только код причины.
 */
export function parseVaultKvValue(value: string): VaultKvParseResult {
  // Длину проверяем до разбора: на 64 КиБ невалидного текста парсер — лишняя работа.
  const text = typeof value === 'string' ? value : '';
  if (text.length > VAULT_SECRET_VALUE_MAX) return { ok: false, reason: 'too_large' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Текст исключения намеренно не читается и не пробрасывается.
    return { ok: false, reason: 'invalid_json' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'not_object' };
  }

  const pairs: Array<[string, string]> = [];
  for (const [key, item] of Object.entries(parsed as Record<string, unknown>)) {
    if (!VAULT_KV_KEY_RE.test(key)) return { ok: false, reason: 'invalid_key' };
    if (typeof item !== 'string') return { ok: false, reason: 'non_string_value' };
    pairs.push([key, item]);
  }
  // `Object.fromEntries` создаёт **собственные** свойства: ключ `__proto__` в
  // JSON-объекте не подменяет прототип результата (вход недоверенный).
  return { ok: true, entries: Object.fromEntries(pairs), keys: pairs.map(([key]) => key) };
}

/**
 * Имена ключей `kv`-значения — для `kindSpec.keys` (наружу отдаётся только
 * список имён). Невалидное значение — пустой массив: функция не бросает и не
 * раскрывает текст ошибки парсера (валидацию делает вызывающий слой).
 */
export function kvKeysOf(value: string): string[] {
  const parsed = parseVaultKvValue(value);
  return parsed.ok ? parsed.keys : [];
}

/** Материал является необратимым `hash:sha256:…` (PROP-145, `kind: 'hash'`). */
export function isVaultHashMaterial(value: string): boolean {
  return value.startsWith(VAULT_HASH_PREFIX);
}

/**
 * Материал у записи есть (`true`) либо его нет (`false`) — ADR-151.
 *
 * Нет материала = запись в состоянии `pending` (значение ещё не вписано).
 * `null`, `undefined` и пустая строка — одно и то же «значения нет»: так
 * файловая, in-memory и SQL реализации отдают один и тот же признак.
 */
export function hasVaultMaterial(material?: string | null): boolean {
  return typeof material === 'string' && material !== '';
}

/**
 * Вход вычисления состояния: хватает и полной записи (`VaultSecret`), и
 * публичных метаданных (`VaultSecretMeta` — у них есть `initialized`, а
 * материала нет).
 */
export interface VaultSecretStateInput {
  /** Материал записи (нет/`null` — `pending`). */
  material?: string | null;
  /** ISO-8601 момент отзыва. */
  revokedAt?: string | null;
  /** ISO-8601 срок действия материала. */
  expiresAt?: string;
  /** Признак метаданных «материал задан» (у полной записи выводится из `material`). */
  initialized?: boolean;
}

/**
 * Состояние записи vault (ADR-151) — **чистая** функция, один источник правила.
 *
 * Приоритет проверок — `revoked` > `pending` > `expired` > `active`:
 * - `revokedAt` задан → `revoked` (даже если материал есть и срок не истёк:
 *   отзыв важнее);
 * - материала нет → `pending` (запись ждёт значения; срок/срок годности при этом
 *   не имеют смысла — использовать всё равно нечего);
 * - `expiresAt` в прошлом (битая дата тоже считается истёкшей: сомнение — не в
 *   пользу использования секрета) → `expired`;
 * - иначе `active`.
 *
 * `now` — миллисекунды (тесты подставляют фиксированное время).
 */
export function resolveVaultSecretState(
  secret: VaultSecretStateInput,
  now: number = Date.now(),
): VaultSecretState {
  if (typeof secret.revokedAt === 'string' && secret.revokedAt.trim() !== '') return 'revoked';
  const initialized = hasVaultMaterial(secret.material) || secret.initialized === true;
  if (!initialized) return 'pending';
  if (typeof secret.expiresAt === 'string' && secret.expiresAt.trim() !== '') {
    const ts = Date.parse(secret.expiresAt);
    if (Number.isNaN(ts) || ts <= now) return 'expired';
  }
  return 'active';
}

/**
 * Строит необратимый материал `hash:sha256:<hex>` из plaintext (PROP-145:
 * service-keys и event binding keys хранятся хешем, раскрытие невозможно).
 */
export function buildVaultHashMaterial(plaintext: string): string {
  return `${VAULT_HASH_PREFIX}${sha256Hex(plaintext)}`;
}

/**
 * Проверяет plaintext против hash-материала (без раскрытия значения).
 * Сравнение — постоянного времени (утечка только по длине hex-строки, она
 * фиксирована sha256).
 */
export function verifyVaultHashMaterial(material: string, plaintext: string): boolean {
  if (!isVaultHashMaterial(material)) return false;
  const expected = material.slice(VAULT_HASH_PREFIX.length).trim().toLowerCase();
  if (expected.length === 0) return false;
  return constantTimeEqual(expected, sha256Hex(plaintext));
}

/**
 * Маппер «запись → метаданные» (PROP-145): убирает материал и refresh-токен,
 * добавляет маску и вычисленное состояние записи (ADR-151). Единственное место,
 * где значение «прячется» из публичной выдачи.
 *
 * `state`/`initialized` считаются по тем же данным, что и в порте
 * (`resolveVaultSecretState`), поэтому файловая, in-memory и SQL реализации
 * отдают одинаковое состояние без собственных копий правила. Маска у
 * `pending`-записи пуста: скрывать нечего.
 */
export function toVaultSecretMeta(secret: VaultSecret): VaultSecretMeta {
  const kindSpec = cloneVaultKindSpec(secret.kindSpec);
  const description = normalizeVaultDescription(secret.description);
  const initialized = hasVaultMaterial(secret.material);
  const state = resolveVaultSecretState(secret);
  const revokedAt =
    typeof secret.revokedAt === 'string' && secret.revokedAt.trim() !== ''
      ? secret.revokedAt
      : undefined;
  return {
    id: secret.id,
    name: secret.name,
    ...(description !== undefined ? { description } : {}),
    scope: secret.scope,
    projectId: secret.projectId,
    kind: secret.kind,
    ...(kindSpec !== undefined ? { kindSpec } : {}),
    ...(secret.expiresAt !== undefined ? { expiresAt: secret.expiresAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(secret.rotatedAt !== undefined ? { rotatedAt: secret.rotatedAt } : {}),
    ...(secret.lastUsedAt !== undefined ? { lastUsedAt: secret.lastUsedAt } : {}),
    createdBy: secret.createdBy,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt,
    state,
    initialized,
    mask: initialized ? maskExternalSecret(secret.material as string) : '',
    hasRefresh: secret.refreshEnc !== undefined && secret.refreshEnc !== '',
    // `hash` необратим: значение нельзя извлечь ни одним путём (PROP-145).
    revealable: secret.kind !== 'hash',
  };
}

// --- sha256 (browser-safe, без `node:crypto`) ---

/** Раундовые константы SHA-256 (FIPS 180-4 §4.2.2). */
const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/** Циклический сдвиг вправо для 32-битного слова. */
function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** sha256 от UTF-8 представления строки, hex-строка в нижнем регистре. */
function sha256Hex(input: string): string {
  const message = new TextEncoder().encode(input);
  // Паддинг: 0x80, нули до границы блока минус 8 байт, затем длина в битах (BE64).
  const paddedLength = (((message.length + 9 + 63) >> 6) << 6) >>> 0;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(message, 0);
  buffer[message.length] = 0x80;
  const view = new DataView(buffer.buffer);
  const bitLength = message.length * 8;
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000) >>> 0);
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const state = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const w = new Array<number>(64).fill(0);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;

    for (let i = 0; i < 64; i += 1) {
      const bigS1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + bigS1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const bigS0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (bigS0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    state[0] = (state[0]! + a) >>> 0;
    state[1] = (state[1]! + b) >>> 0;
    state[2] = (state[2]! + c) >>> 0;
    state[3] = (state[3]! + d) >>> 0;
    state[4] = (state[4]! + e) >>> 0;
    state[5] = (state[5]! + f) >>> 0;
    state[6] = (state[6]! + g) >>> 0;
    state[7] = (state[7]! + h) >>> 0;
  }

  return state.map((value) => value.toString(16).padStart(8, '0')).join('');
}

/** Сравнение строк постоянного времени (длины уже известны и фиксированы). */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
