/**
 * PROP-145 (шаг 1a): доменный порт слоя хранения **секретов (vault)** —
 * `VaultSecretRepository`.
 *
 * Единый слой секретов (PROP-145): запись с материалом (`enc:v1:…` либо
 * необратимый `hash:sha256:…`), видом (`kind`) и скоупом
 * `instance | project` — **скоуп входит в ключ** (порт всегда адресуется парой
 * `(scope, scopeId)`). Пользовательского скоупа нет (решение владельца
 * 2026-11-25): в standalone владелец один (инвариант 19), в managed граница —
 * проект (ADR-140).
 *
 * Инварианты порта (ADR-096 — домен работает только через порты):
 * - наружу отдаются **только метаданные** (`VaultSecretMeta` с необратимой
 *   маской и состояниями); значение доступно исключительно `reveal()`/`revealRefresh()` —
 *   потребителю (подстановка в транспорт), не модели и не UI;
 * - запись может быть создана **без значения** (ADR-151): тогда она в состоянии
 *   `pending`, `reveal` отвечает `not_initialized`, `verify` — `false`, а значение
 *   вписывается `update`/`rotate` (`value`);
 * - отзыв — `revoke`/`restore`: материал сохраняется, но использование запрещено
 *   (`reveal` на отозванной записи — `revoked`) до восстановления;
 * - `kind: 'hash'` необратим: `reveal()` по такой записи — ошибка
 *   `hash_not_revealable`, проверка — только `verify()`;
 * - имя уникально **в скоупе** (`duplicate_name`); `kind`, `scope` и
 *   `projectId` записи неизменяемы;
 * - тексты ошибок не содержат значения секрета — только имя/id записи.
 *
 * Шардинг по скоупу (PROP-145 «Физическое хранение»): файл — отдельный документ
 * на скоуп (`vault/instance.json`, `vault/project/<projectId>.json`, ADR-005),
 * память — карта с ключом `(scope, scopeId, id)`, PostgreSQL (шаг 1b) — таблица
 * `vault_secrets` с тем же ключом. Доменный путь адресуется скоупом: `listRaw(ref)`,
 * `get`/`create`/… Междоменные операции хранилища — `rotateMasterKey` и
 * `listRawAll` (шаг 1c-1): обе идут по всем шардам, это операции хранилища и
 * обслуживания (`synth secrets rotate`, `synth doctor`), а не домена.
 */

import type {
  VaultSecret,
  VaultSecretErrorCode,
  VaultSecretKind,
  VaultSecretKindSpec,
  VaultSecretMeta,
  VaultSecretScope,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';

/**
 * Фильтр выборки в скоупе: `kind` — вид секрета, `name` — точное имя
 * (уникально в скоупе, поэтому подстрочный поиск не нужен).
 */
export interface VaultSecretFilter {
  kind?: VaultSecretKind;
  name?: string;
}

/**
 * Вход создания секрета (PROP-145). Значение приходит **plaintext** и
 * шифруется мастер-ключом внутри хранилища; `material` — для переноса уже
 * готового материала (`enc:v1:…`/`hash:sha256:…`, миграция/бэкап).
 */
export interface CreateVaultSecretInput {
  /** Имя, уникальное в скоупе (`deploy-token`, `corp-proxy`). */
  name: string;
  /**
   * Необязательное описание записи (PROP-145, до
   * `VAULT_SECRET_DESCRIPTION_MAX` символов): для чего секрет; пустое — без
   * описания, длиннее лимита — `invalid`.
   */
  description?: string;
  scope: VaultSecretScope;
  /** Обязателен для `scope: 'project'`; для `instance` — не задаётся. */
  projectId?: string | null;
  kind: VaultSecretKind;
  /**
   * Plaintext-значение — хранилище зашифрует (или захеширует для `hash`).
   *
   * **Не задано** — запись создаётся без значения (`pending`, ADR-151): агент
   * заводит её и просит человека вписать значение (`rotate`). Пустая строка —
   * ошибка `invalid` (отсутствие поля и пустое значение — разные вещи).
   */
  value?: string;
  /** Готовый материал (`enc:v1:…`/`hash:sha256:…`) — для переноса данных. */
  material?: string;
  /** Plaintext refresh-токена (`kind: 'oauth2'`) — шифруется. */
  refreshValue?: string;
  kindSpec?: VaultSecretKindSpec;
  expiresAt?: string;
  /** Кто создал запись (`null` — системная/сервисная запись). */
  createdBy: string | null;
  /** Явный id (импорт/перенос); не задан — сгенерирует хранилище. */
  id?: string;
}

/**
 * Патч обновления секрета. **Смена `kind` запрещена** (другой вид — другой
 * материал: `invalid`), `scope`/`projectId` неизменяемы (`scope_mismatch`).
 * `undefined` — поле не трогать.
 */
export interface UpdateVaultSecretInput {
  name?: string;
  /** Описание записи (PROP-145); `''` — удалить описание. */
  description?: string;
  kindSpec?: VaultSecretKindSpec;
  expiresAt?: string;
  /** Новое plaintext-значение: шифруется (для `hash` — пересчитывается хеш). */
  value?: string;
  /** Готовый материал (`enc:v1:…`/`hash:sha256:…`) — перенос данных. */
  material?: string;
  /** Новый plaintext refresh-токена; пустая строка — удалить. */
  refreshValue?: string;
}

/**
 * Результат ротации мастер-ключа (PROP-145 шаг 1b добавит сводку по скоупам):
 * `rotated` — записей перешифровано, `skipped` — не изменено (в т.ч. все
 * `kind: 'hash'`: у них нет шифротекста, нужен перевыпуск).
 */
export interface RotateVaultSecretsKeyResult {
  rotated: number;
  skipped: number;
}

/**
 * Типизированная ошибка слоя секретов. Текст **никогда** не содержит значения
 * секрета — только имя/id записи (PROP-145: значения не логируются).
 */
export class VaultSecretStoreError extends Error {
  constructor(
    readonly code: VaultSecretErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VaultSecretStoreError';
  }
}

export interface VaultSecretRepository {
  /** Метаданные секретов скоупа (без значения), порядок — по времени создания. */
  list(ref: VaultSecretScopeRef, filter?: VaultSecretFilter): Promise<VaultSecretMeta[]>;
  /** Метаданные записи скоупа либо `null` (чужой скоуп — тоже `null`, fail-closed). */
  get(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null>;
  /** Метаданные записи по имени в скоупе либо `null`. */
  findByName(ref: VaultSecretScopeRef, name: string): Promise<VaultSecretMeta | null>;
  /**
   * Создаёт запись: значение шифруется мастер-ключом (для `hash` — sha256),
   * наружу возвращаются метаданные. Дубль имени в скоупе → `duplicate_name`.
   */
  create(input: CreateVaultSecretInput): Promise<VaultSecretMeta>;
  /** Обновляет запись скоупа; неизвестный id → `null`. */
  update(
    ref: VaultSecretScopeRef,
    id: string,
    patch: UpdateVaultSecretInput,
  ): Promise<VaultSecretMeta | null>;
  /** Удаляет запись: `true` — удалена, `false` — не найдена. */
  remove(ref: VaultSecretScopeRef, id: string): Promise<boolean>;
  /**
   * Отзывает запись (ADR-151): ставит `revokedAt`, материал **сохраняется**.
   * Неизвестный id — `null` (как `update`). Повторный вызов идемпотентен.
   */
  revoke(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null>;
  /**
   * Возвращает отозванную запись в строй: снимает `revokedAt` (состояние
   * пересчитывается — `active`/`expired`/`pending` по данным записи). Неизвестный
   * id — `null`.
   */
  restore(ref: VaultSecretScopeRef, id: string): Promise<VaultSecretMeta | null>;
  /**
   * Расшифрованное значение — **только** для потребителя (подстановка в
   * транспорт/DSN). `kind: 'hash'` → `hash_not_revealable`; запись без значения
   * (`pending`) → `not_initialized`; отозванная → `revoked`; неизвестный id →
   * `not_found`.
   */
  reveal(ref: VaultSecretScopeRef, id: string): Promise<string>;
  /** Расшифрованный refresh-токен (`kind: 'oauth2'`), если есть; иначе `null`. */
  revealRefresh(ref: VaultSecretScopeRef, id: string): Promise<string | null>;
  /**
   * Проверка без раскрытия (`service-keys`, `event binding keys`): сверка
   * plaintext с материалом. Неизвестный id и запись без материала (`pending`) —
   * `false` (fail-closed, не ошибка).
   */
  verify(ref: VaultSecretScopeRef, id: string, plaintext: string): Promise<boolean>;
  /** Best-effort отметка использования (`lastUsedAt`); неизвестный id — no-op. */
  touch(ref: VaultSecretScopeRef, id: string): Promise<void>;
  /**
   * Сырые записи скоупа, **включая материал** — только для операций хранилища
   * (`rotate`/бэкап/экспорт с секретами), не для HTTP/обычных путей чтения.
   */
  listRaw(ref: VaultSecretScopeRef): Promise<VaultSecret[]>;
  /**
   * Сырые записи **всех** скоупов (все шарды), включая материал — только для
   * операций хранилища и обслуживания: preflight ротации мастер-ключа (PROP-145
   * шаг 1c-1), `synth doctor` (ADR-091), бэкап/экспорт с секретами. Доменный
   * и HTTP-пути этим методом не пользуются: там адресация скоупом.
   *
   * Отдельный метод нужен потому, что реализации **не знают** списка
   * существующих скоупов: файловая раскладка хранит проект в имени шарда
   * (`safeSegment` — обратно не восстанавливается), память — в составном ключе
   * карты. Порядок — детерминированный: `scope` → `projectId` → `createdAt` →
   * `id` (`sortSecretsAcrossScopes`).
   */
  listRawAll(): Promise<VaultSecret[]>;
  /**
   * Ротация мастер-ключа (one-shot, PROP-145 шаг 1b подключает к CLI): материал
   * перешифровывается старым ключом на новый во **всех** шардах. Записи
   * `kind: 'hash'` и уже перешифрованные — `skipped`. Нерасшифровываемый
   * материал → `decrypt_failed` ДО записи (preflight, файл не трогается).
   *
   * Материалы ключей — как у `resolveMasterKey`: base64 (32 Б) либо hex (64).
   * После успешной ротации экземпляр продолжает работать новым ключом.
   */
  rotateMasterKey(oldKey: string, newKey: string): Promise<RotateVaultSecretsKeyResult>;
}
