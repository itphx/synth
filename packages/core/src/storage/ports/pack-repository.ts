/**
 * Порт реестра установок пакетов расширений (ADR-086 §5, PROP-068/ADR-090).
 *
 * Реестр — «что установлено в этот инстанс»: имя пакета, версия, класс
 * расширения, статус установки, перечень поставленных в инстанс сущностей
 * (`provides` — id'ы агентов/скиллов/MCP-серверов/пайплайнов) и сырой манифест
 * `synth.pack` для аудита и «показать детали» в UI.
 *
 * Идентификатором записи служит **имя пакета** (уникально в инстансе) — по нему
 * идёт upsert и удаление (снятие установки). Имя/версия/манифест — контракты
 * `@itphx/synth-shared` (`packNameSchema`/`packVersionSchema`/`PackManifest`);
 * здесь они не дублируются.
 */
import type { CatalogTrustLevel } from '@itphx/synth-shared';

/** Статус установки пакета в инстансе. */
export type PackInstallationStatus = 'active' | 'pending_approval' | 'disabled';

/**
 * Что именно пакет поставил в инстанс (id'ы) — нужно для снятия установки.
 *
 * Это **не** `PackProvides` из shared: манифест описывает вклады как объекты
 * ( `{ id, path }` и т. п.), а реестр хранит плоские списки идентификаторов
 * уже установленных сущностей.
 */
export interface PackInstallationProvides {
  /** id установленных агентов. */
  agents: string[];
  /** id установленных скиллов. */
  skills: string[];
  /** id зарегистрированных MCP-серверов. */
  mcp: string[];
  /** id установленных пайплайнов. */
  pipelines: string[];
}

/**
 * ADR-163: привязка секрета vault к MCP-записи пакета (`provides.mcp[].auth`).
 *
 * В реестре MCP по-прежнему только ссылка (`auth: {kind:'secret', secretId}`) —
 * здесь хранится, из какого логического имени она получена и была ли запись
 * vault заведена самой установкой пакета (`ownedByPack` — такую запись снятие
 * пакета отзывает и удаляет).
 */
export interface PackSecretBinding {
  /** Имя MCP-записи (из `provides.mcp[].name`). */
  mcp: string;
  /** Логическое имя секрета из манифеста (`auth.secretName`). */
  secretName: string;
  /** id записи vault. */
  secretId: string;
  /** Имя записи vault (для проверки «свой» и для снятия). */
  vaultName: string;
  /** `true` — запись vault заведена установкой пакета (каноническое имя `pack-…`). */
  ownedByPack: boolean;
}

/** ADR-163: секрет, который пакет требует, но он ещё не привязан (established → pending). */
export interface PackSecretPending {
  /** Имя MCP-записи, которая ждёт привязки. */
  mcp: string;
  /** Логическое имя секрета из манифеста. */
  secretName: string;
  /**
   * `secret_not_found` — записи vault с таким именем нет (нужно создать секрет
   * и привязать), `binding_not_allowed` — секрет есть, но у установщика нет
   * права его привязать (нужен ADMIN).
   */
  reason: 'secret_not_found' | 'binding_not_allowed';
}

/** Запись реестра установок пакетов расширений. */
export interface PackInstallation {
  /** Имя пакета (из манифеста) — уникально в инстансе, ключ записи. */
  name: string;
  /** Версия пакета (semver). */
  version: string;
  /** Класс расширения: `plugin`/`gateway`/`addon`/`pack`/`storage` (ADR-086 §5). */
  kind: string;
  /** Тип контент-пака (только для `kind: 'pack'`). */
  packType?: string;
  /** Краткое описание (инспекция/каталог). */
  description?: string;
  /** Статус установки. */
  status: PackInstallationStatus;
  /** Требуется ли подтверждение администратора (пакет даёт capability-гранты). */
  requiresApproval: boolean;
  /** Что этот пакет поставил в инстанс (id'ы) — нужно для удаления. */
  provides: PackInstallationProvides;
  /**
   * ADR-106 Ф5: фактическое доверие пакета (PROP-068 §4.1) — верхняя граница
   * по заявленному в манифесте уровню. Запоминается при установке, потому что
   * одобрение приходит **отдельным** запросом: trust-floor мутирующих грантов
   * считается по нему, а не по манифесту в момент одобрения.
   */
  trustLevel?: CatalogTrustLevel;
  /** Сырой манифест — для аудита и «показать детали» в UI (обычно `PackManifest`). */
  manifest?: unknown;
  /**
   * Файлы пакета (относительные пути → содержимое) — исходники установки.
   *
   * Нужны для **отложенной** установки: пакет с capability-грантами сначала
   * попадает в `pending_approval` (фактическая установка не выполняется), а
   * `POST /packs/:name/approve` доустанавливает его уже без тела запроса —
   * поэтому содержимое файлов (ролевые промпты, определения пайплайнов,
   * `SKILL.md` и supporting-файлы) хранится вместе с манифестом.
   */
  files?: Record<string, string>;
  /**
   * ADR-163: привязанные секреты пакета (ссылки; значений здесь нет и быть не
   * может — они живут только в vault).
   */
  secretBindings?: PackSecretBinding[];
  /** ADR-163: секреты, которые пакет требует, но они ещё не привязаны. */
  pendingSecretBindings?: PackSecretPending[];
  /**
   * PROP-165 §3: адрес стенда UI аддона (`http(s)://host[/base]`, без
   * завершающего `/`). Не в манифесте — у dev/test/prod разные хосты; задаётся
   * при установке (`POST /api/v2/packs`) или ADMIN'ом
   * (`PUT /api/v2/packs/:name/ui-base-url`). Прокси `/api/v2/addons/:name/ui/*`
   * ходит только по этому адресу (SSRF-allowlist).
   */
  uiBaseUrl?: string;
  /** ISO-время установки. */
  installedAt: string;
  /** ISO-время последней записи. */
  updatedAt: string;
  /** Кто установил (userId/keyId установщика). */
  installedBy?: string;
}

/**
 * Порт реестра установок пакетов расширений (ADR-096 — слой хранения).
 */
export interface PackRepository {
  /** Upsert установки по `name` (существующая обновляется). */
  save(pack: PackInstallation): Promise<void>;
  /** Установка по имени (`null`, если не установлен). */
  get(name: string): Promise<PackInstallation | null>;
  /** Все установки (детерминированный порядок — по имени). */
  list(): Promise<PackInstallation[]>;
  /** Снятие установки (`true` — удалено, `false` — не было). */
  delete(name: string): Promise<boolean>;
}
