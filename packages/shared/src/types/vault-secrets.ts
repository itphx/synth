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
] as const;
export type VaultSecretKind = (typeof VAULT_SECRET_KINDS)[number];

/** Префикс id записи секрета (id генерирует хранилище). */
export const VAULT_SECRET_ID_PREFIX = 'sec_';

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
  /** Материал: `enc:v1:…` (AES-256-GCM, мастер-ключ) либо `hash:sha256:…`. */
  material: string;
  /** Зашифрованный refresh-токен (`kind: 'oauth2'`, `enc:v1:…`). */
  refreshEnc?: string;
  kindSpec?: VaultSecretKindSpec;
  /** ISO-8601 срок действия материала. */
  expiresAt?: string;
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
  rotatedAt?: string;
  lastUsedAt?: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** Необратимая маска материала (`mask:…`): отличить запись/ротацию, не раскрывая. */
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
  // PROP-145 (фаза 4b): ключ дедупликации авто-секретов переживает копирование
  // (иначе файловая/in-memory/SQL реализации теряли бы его на записи).
  if (spec.fingerprint !== undefined) copy.fingerprint = spec.fingerprint;
  return copy;
}

/** Материал является необратимым `hash:sha256:…` (PROP-145, `kind: 'hash'`). */
export function isVaultHashMaterial(value: string): boolean {
  return value.startsWith(VAULT_HASH_PREFIX);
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
 * добавляет маску. Единственное место, где значение «прячется» из публичной
 * выдачи.
 */
export function toVaultSecretMeta(secret: VaultSecret): VaultSecretMeta {
  const kindSpec = cloneVaultKindSpec(secret.kindSpec);
  const description = normalizeVaultDescription(secret.description);
  return {
    id: secret.id,
    name: secret.name,
    ...(description !== undefined ? { description } : {}),
    scope: secret.scope,
    projectId: secret.projectId,
    kind: secret.kind,
    ...(kindSpec !== undefined ? { kindSpec } : {}),
    ...(secret.expiresAt !== undefined ? { expiresAt: secret.expiresAt } : {}),
    ...(secret.rotatedAt !== undefined ? { rotatedAt: secret.rotatedAt } : {}),
    ...(secret.lastUsedAt !== undefined ? { lastUsedAt: secret.lastUsedAt } : {}),
    createdBy: secret.createdBy,
    createdAt: secret.createdAt,
    updatedAt: secret.updatedAt,
    mask: maskExternalSecret(secret.material),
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
