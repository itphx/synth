/**
 * PROP-145 (шаг 2b): HTTP-контур единого слоя секретов (vault) — раздел API
 * «Секреты».
 *
 * Единая фабрика для standalone-core и managed-backend (как
 * `createMcpRegistryRoutes`/`createOAuthRoutes`): правила доступа задаются
 * опциями (`canReadProject`/`canEditProject`, `auth.isAdmin`), реализация —
 * одна, расхождение правил между режимами невозможно.
 *
 * **Значение секрета не отдаётся ни одним ответом** (PROP-145 «Метаданные
 * наружу — никогда значение»): наружу идёт `VaultSecretMeta` — необратимая
 * маска (`mask`), признаки `hasRefresh`/`revealable`, срок и вид. Значение
 * приходит только на входе (`POST /secrets`, `POST /secrets/:id/rotate`) и
 * живёт внутри слоя хранения. По той же причине в журнал безопасности
 * (`scope:'vault'`) пишутся только имя/вид/скоуп/срок и счётчики ротации.
 *
 * Роуты (все под `/api/v2/secrets`):
 *
 * | Метод  | Путь                    | Смысл                                     | Право                    |
 * |--------|-------------------------|-------------------------------------------|--------------------------|
 * | GET    | `/`                     | список метаданных (`scope`, фильтры, стр.) | instance: ADMIN/LEAD/AUDITOR; project: чтение проекта |
 * | GET    | `/status`               | счётчики, источник мастер-ключа, doctor   | ADMIN/LEAD/AUDITOR       |
 * | GET    | `/:id`                  | метаданные одной записи                   | как у списка             |
 * | GET    | `/:id/refs`             | все потребители записи (MCP, провайдеры, ключи, вебхуки, сист. токены, сессии) | как у списка |
 * | POST   | `/`                     | создание (`value` необязателен: без него — `pending`) → 201 | instance: ADMIN; project: право редактирования |
 * | PATCH  | `/:id`                  | метаданные (имя/описание/срок; значение — только `rotate`) | как у создания |
 * | POST   | `/:id/rotate`           | замена значения (в т.ч. заполнение `pending`) → метаданные + `rotatedAt` | как у создания |
 * | POST   | `/:id/revoke`           | отзыв записи → метаданные (`state:'revoked'`) | как у создания         |
 * | POST   | `/:id/restore`          | возврат в строй → метаданные (`state` пересчитан) | как у создания         |
 * | DELETE | `/:id`                  | удаление (204); со ссылками → 409         | как у создания           |
 * | POST   | `/rotate-master-key`    | ротация мастер-ключа (`{confirm:true}`)   | только ADMIN             |
 *
 * **Обзор метаданных проектных записей — именованное правило, а не порядок
 * проверок.** Сквозные роли `ADMIN`/`LEAD`/`AUDITOR` читают метаданные записей
 * **любого** проекта, даже не будучи его участником (см. JSDoc
 * `VAULT_METADATA_CROSS_PROJECT_ROLES`): это осознанная функция роли аудита,
 * значения не раскрываются, а мутации остаются за `canWrite` — проектные роли
 * обзор не расширяет. Исключение аудита 0.13.11
 * `auditor-metadata-read-bypasses-project-gate`.
 *
 * Состояние записи (ADR-151) — часть выдачи (`state`/`initialized`), а не
 * отдельный ресурс: `pending` (нет значения) → `rotate` заполняет, `revoked`
 * (`revoke`) → `restore` возвращает в строй. Значение в обоих направлениях не
 * отдаётся.
 *
 * **service-key (ADR-052): проектная проекция `allowedProjects`.** Ключ — не
 * участник проекта: роли, выданные ему (`ADMIN` в том числе), проектных прав не
 * дают, поэтому проектная граница на этом контуре держится на проекции
 * (шов `checkServiceProjectProjection`).
 * Она применяется **до** RBAC и до обращения к порту: сначала адрес записи
 * (`scope`+`project_id` из query/тела, либо instance-операция) сверяется с
 * `allowedProjects`, потом уже решается `canRead`/`canWrite`. Instance-скоуп и
 * instance-операции (`status`, `rotate-master-key`) проекта не адресуют, поэтому
 * для ключа с непустым `allowedProjects` это fail-closed отказ: инстансный
 * секрет действует на весь инстанс. Интерактивные креды правило не сужает
 * (проекция — не RBAC). Без этого шва ключ с `roles:['ADMIN']` и
 * `allowedProjects:['p1']` управлял бы секретами любого проекта (находка аудита
 * раунда 4 §7).
 *
 * Право проверяется **на границе** (инвариант 16, ADR-105): до чтения/записи
 * слоя хранения и до любого ответа с данными. Скоуп — часть адреса
 * (`VaultSecretScopeRef`): `project` без `project_id` → 400 `PROJECT_REQUIRED`,
 * `instance` с `project_id` → 400 `SCOPE_MISMATCH`.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import {
  GlobalRole,
  VAULT_SECRET_KINDS,
  VAULT_SECRET_SCOPES,
  vaultSecretCreateSchema,
  vaultSecretRotateSchema,
  vaultSecretUpdateSchema,
} from '@itphx/synth-shared';
import type {
  SecurityAuditAction,
  SecretsChangeAction,
  VaultSecretKind,
  VaultSecretMeta,
  VaultSecretScopeRef,
} from '@itphx/synth-shared';
import { inspectVaultSecrets } from '../../maintenance/doctor.js';
import { readMasterKeyFile } from '../../security/crypto.js';
import {
  MasterKeyRotationError,
  rotateSecretsMasterKey,
  rotateStorageMasterKey,
} from '../../security/rotate.js';
import type { RotateStorageMasterKeyResult } from '../../security/rotate.js';
import type { StorageContext } from '../../storage/storage-context.js';
import { validateVaultPlainValue, withVaultKvKeys } from '../../storage/vault-secret-store.js';
import {
  VaultSecretStoreError,
  type RotateVaultSecretsKeyResult,
  type VaultSecretRepository,
} from '../../storage/ports/vault-secret-repository.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type {
  WebhookRepository,
  WebhookSecretRefWriter,
} from '../../storage/ports/webhook-repository.js';
import type { JsonStoreLike } from '../../storage/json-store.js';
import type { ProviderConfig } from '@itphx/synth-shared';
// PROP-145 «Ссылки из потребителей»: обратный индекс (все потребители записи) и
// снимок метаданных для журнала — общий шов с агентскими тулами
// `synth_secret_*`; правило живёт в одном модуле, а не копией в роуте и тулах.
import { collectVaultSecretRefs } from '../../security/vault-refs-collect.js';
import type { SessionSecretRefSource } from '../../security/vault-refs.js';
import { recordVaultAudit, vaultAuditSnapshot } from '../../security/vault-audit.js';
// ADR-153 §5: переименование записи распространяется на историю сессий — тот же
// шов, что у агентского тула `synth_secret_update`.
import { SecretRenameError } from '../../security/secret-rename.js';
import type {
  SecretRenamePreview,
  SecretRenameRequest,
  SecretRenameResult,
} from '../../security/secret-rename.js';
import { paginate, parseBoundedInt } from '../pagination.js';
import { checkServiceProjectProjection } from '../service-scope.js';
// PROP-154: единый шов проверки архива (409 `PROJECT_ARCHIVED`).
import {
  archivedJson,
  projectArchivedErrorOf,
  type ArchivedProjectSource,
} from '../archive-guard.js';
// Событие `secrets.updated` (инстансный канал): единый шов с тулами
// `synth_secret_*` — панель «Секреты» перечитывает списки без перезагрузки.
import type { SecretsChangedHook } from '../../events/secrets-events.js';

/** Тип middleware, совпадающий с core/backend AuthKit (оба на createMiddleware). */
type Middleware = ReturnType<typeof createMiddleware>;

/**
 * Ссылка на секрет из потребителя и её вид — реэкспорт общего шва
 * (`security/vault-refs-collect.ts`): тот же сбор используют тулы
 * `synth_secret_refs`/`synth_secret_delete`.
 */
export type { VaultSecretRefInfo, VaultSecretRefKind } from '../../security/vault-refs-collect.js';

/** Итог ротации мастер-ключа в ответе роута (счётчики vault + точки хранения). */
export interface RotateMasterKeyResponse extends RotateVaultSecretsKeyResult {
  /**
   * PROP-145: счётчики всех точек хранения (vault/SSH-ключи/внешние доступы/
   * подписки webhooks). Значений секретов нет — только числа и `supported`.
   * Задано, когда ротация шла storage-aware путём.
   */
  points?: RotateStorageMasterKeyResult['points'];
}

/** Итог проверки `GET /secrets/status` (вкладка «Управление» UI). */
export interface VaultSecretsStatus {
  /** Число записей по скоупам: instance-шард и все проектные. */
  counts: { instance: number; projects: number };
  /** Источник действующего мастер-ключа: `env` | `config` | `file` | `none`. */
  masterKeySource: string;
  /** Проверка `vault-secrets` из `maintenance/doctor` (та же, что у `synth doctor`). */
  doctor: { status: string; detail: string | null };
  /** Адреса записей с незашифрованным материалом (пусто — дефектов нет). */
  plaintextFindings: string[];
}

/** Минимальный auth-контракт фабрики: в core и backend общий (структурно). */
export interface SecretsRoutesAuth {
  requireAuth: Middleware;
  /**
   * Роль `ADMIN` у пользователя запроса. Не задана — определяется по
   * `user.roles` (standalone: локальный пользователь — `ADMIN`, инвариант 19).
   */
  isAdmin?: (c: Context) => boolean;
}

/** Локализуемые сообщения (backend — `t()`, core — русские литералы). */
export interface SecretsRouteMessages {
  forbidden: (c: Context) => string;
  notFound: (c: Context, id: string) => string;
  invalidRequest: (c: Context) => string;
  /** `scope: 'project'` без `project_id`. */
  projectRequired: (c: Context) => string;
  /** `scope: 'instance'` с `project_id` (и наоборот — чужой скоуп). */
  scopeMismatch: (c: Context) => string;
  /** Имя уже занято в скоупе. */
  duplicateName: (c: Context, name: string) => string;
  /** Секрет используется потребителем — удалять нельзя. */
  inUse: (c: Context, name: string) => string;
  /** Необратимая операция без `confirm: true`. */
  confirmRequired: (c: Context) => string;
  /** Ошибка ротации мастер-ключа (значений в тексте нет). */
  rotationFailed: (c: Context, code: string) => string;
  /** Значение секрета ещё не вписано (`pending`, ADR-151). */
  notInitialized: (c: Context, id: string) => string;
  /** Запись отозвана (`revoked`, ADR-151). */
  revoked: (c: Context, id: string) => string;
  /** Переименование затронуло больше сессий, чем разрешено (ADR-153 §5). */
  renameTooLarge: (
    c: Context,
    volume: { sessions: number; messages: number; limit: number },
  ) => string;
}

const DEFAULT_MESSAGES: SecretsRouteMessages = {
  forbidden: () => 'Недостаточно прав для операции с секретом',
  notFound: (_c, id) => `Секрет «${id}» не найден`,
  invalidRequest: () => 'Некорректное тело запроса',
  projectRequired: () => 'PROJECT_REQUIRED: для проектного секрета нужен project_id',
  scopeMismatch: () =>
    'SCOPE_MISMATCH: instance-секрет не привязан к проекту, проектный — требует project_id',
  duplicateName: (_c, name) => `Секрет с именем «${name}» уже есть в этом скоупе`,
  inUse: (_c, name) =>
    `Секрет «${name}» используется: сначала уберите ссылки (список — GET /api/v2/secrets/:id/refs)`,
  confirmRequired: () => 'Требуется подтверждение (confirm: true)',
  rotationFailed: (_c, code) =>
    `Ротация мастер-ключа не выполнена (${code}); значения секретов не изменены`,
  notInitialized: (_c, id) =>
    `Секрет «${id}» создан без значения: впишите его (POST /api/v2/secrets/${id}/rotate)`,
  revoked: (_c, id) =>
    `Секрет «${id}» отозван: верните его в строй (POST /api/v2/secrets/${id}/restore)`,
  renameTooLarge: (_c, volume) =>
    `SECRET_RENAME_TOO_LARGE: переименование затронет ${volume.sessions} сессий `
    + `(лимит ${volume.limit}, сообщений — ${volume.messages}); повторите с ?force=1`,
};

export interface SecretsRoutesOptions {
  /**
   * PROP-145: реестр MCP — источник ссылок на секреты (`config.auth.kind:
   * 'secret'` и `config.envSecrets`). Не задан — ссылок из MCP нет.
   */
  mcpRegistry?: McpRegistryRepository;
  /**
   * PROP-145: порт SSH-ключей. Ссылка — `SSHKey.secretRef.secretId` (поле
   * видно только сырым записям: `listRaw()`, без материала в ответе).
   */
  sshKeys?: Pick<SSHKeyRepository, 'listRaw'>;
  /**
   * PROP-145: порт подписок webhooks. Ссылка — `secretRef.secretId`; читается
   * из внутренней раскладки (`listSecretPlacements`, только метаданные).
   */
  webhooks?: WebhookRepository & Partial<WebhookSecretRefWriter>;
  /**
   * Конфиг провайдеров (`providers/*.json`) — ссылка `apiKeyRef.secretId`.
   * Не задан — ссылок из провайдеров нет.
   */
  providers?: Pick<JsonStoreLike<ProviderConfig>, 'list'>;
  /**
   * Источник метаданных сессий (ссылки `obfuscationRefs`). Достаточно любого из
   * `listSessions`/`listLight` (`SessionManager` — предпочтительно).
   */
  sessions?: SessionSecretRefSource;
  /**
   * Журнал безопасности (`scope:'vault'`): каждая мутация и ротация
   * мастер-ключа. Значений секретов в записях нет. Не задан — не журналируется.
   */
  securityAudit?: SecurityAuditRepository;
  /**
   * Право **чтения** проекта (участник/грант/`LEAD`/`ADMIN`). Не задано —
   * проектные секреты читаются только сквозным доступом (`ADMIN`/`LEAD`/`AUDITOR`).
   */
  canReadProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /**
   * Право **изменять содержимое** проекта (`OWNER`/`EDITOR`, а также
   * `LEAD`/`ADMIN`). Не задано — проектные секреты правит только `ADMIN`
   * (инвариант 21: чтение права на изменение не даёт).
   */
  canEditProject?: (c: Context, projectId: string) => boolean | Promise<boolean>;
  /**
   * PROP-154: порт проектов (только `archivedAt`) — мутации секретов
   * **проектного** скоупа в архивном проекте → 409 `PROJECT_ARCHIVED` (до
   * обращения к порту vault). Инстансные секреты архив не затрагивает.
   * Не задан — проверка не выполняется (тесты); точка сборки передаёт
   * `projectStore`.
   */
  projectStore?: ArchivedProjectSource;
  /** Каталог данных — для ротации мастер-ключа и источника ключа в `status`. */
  dataDir?: string;
  /** `security.secretKey` из config (приоритетнее файла `master.key`). */
  secretKey?: string;
  /** Окружение процесса (источник `SYNTH_SECRET_KEY` для отчёта/ротации). */
  env?: NodeJS.ProcessEnv;
  /**
   * PROP-145: собранный слой хранения — источник портов для **storage-aware**
   * ротации мастер-ключа (`rotateStorageMasterKey`): vault, SSH-ключи, внешние
   * доступы, подписки webhooks. Задан — ротация идёт через порты и работает в
   * любом backend'е (`file`/`memory`/`postgres`). Не задан — файловый путь
   * (`rotateSecretsMasterKey`) либо явный колбэк `rotateMasterKey`.
   */
  storage?: Pick<StorageContext, 'secrets' | 'sshKeys' | 'externalCredentials' | 'webhooks'>;
  /**
   * Реализация ротации мастер-ключа. По умолчанию: `storage` задан →
   * `rotateStorageMasterKey` (storage-aware), иначе `rotateSecretsMasterKey`
   * (как CLI `synth secrets rotate` в файловом контуре).
   */
  rotateMasterKey?: () => Promise<RotateMasterKeyResponse>;
  /** Актор для журнала (по умолчанию — id пользователя запроса либо `local`). */
  resolveActor?: (c: Context) => string;
  /** Сообщения об отказах (backend — i18n, core — русские литералы). */
  messages?: Partial<SecretsRouteMessages>;
  /** Размер страницы по умолчанию и потолок для `GET /secrets`. */
  defaultLimit?: number;
  maxLimit?: number;
  /**
   * ADR-153 §5: распространение переименования на историю сессий — переписать
   * токены в затронутых сообщениях (`mutateMessage`), переложить ключи
   * `obfuscationRefs`, опубликовать `message.updated`, записать журнал.
   *
   * Не задано — переименование меняет только запись vault (прежние токены в
   * документах остаются с старым именем и дают fail-closed в точках
   * потребления — известное ограничение ADR-153 §5).
   */
  secretRename?: {
    preview(request: SecretRenameRequest): Promise<SecretRenamePreview>;
    propagate(request: SecretRenameRequest): Promise<SecretRenameResult>;
  };
  /**
   * ADR-151/PROP-145: слой секретов изменён (создание/правка/ротация/отзыв/
   * возврат/удаление) — хук публикации `secrets.updated` в инстансный канал
   * шины. В payload события — только вид мутации (`{ action }`): ни адресации
   * записи/проекта, ни значения, ни маски, ни имени; не задан — событие не
   * публикуется.
   */
  onSecretsChanged?: SecretsChangedHook;
}

/**
 * Роли сквозного **обзора метаданных** vault: `ADMIN`, `LEAD`, `AUDITOR`.
 *
 * Это именованное правило, а не «магический» набор рядом с проверкой: порядок
 * выражений в `canRead` однажды уже читался как случайность, и аудит 0.13.11
 * завёл на это исключение `auditor-metadata-read-bypasses-project-gate`
 * (`docs/security/releases/0.13.11.json`). Правило остаётся **сознательным**.
 *
 * **Что разрешено.** Читать метаданные записей **любого скоупа** — `instance` и
 * проектов, участником которых роль может не быть: `name`, `description` (это
 * разведывательные сведения — см. ниже «Долг»), `scope`/`projectId`, `kind` и
 * `kindSpec` (параметры использования, не значение), `mask` (необратимый
 * отпечаток), `expiresAt`/`rotatedAt`/`lastUsedAt`/`revokedAt`, `createdBy`,
 * времена, `state`/`initialized`/`hasRefresh`/`revealable`, а также обратный
 * индекс потребителей (`GET /:id/refs`) и сводку `GET /status` (она считает
 * записи всех проектов).
 *
 * **Что запрещено.** (1) Значение/материал записи — его не отдаёт **ни один**
 * ответ роутера: ни список, ни карточка, ни `refs`, ни `status`; раскрытия в
 * HTTP-контуре vault нет вообще (`VaultSecretMeta` — только маска). (2) Запись —
 * её решает `canWrite` (`ADMIN` инстанса либо право редактирования проекта):
 * сквозное чтение прав на мутацию **не даёт**, проектные роли этим правилом не
 * обходятся.
 *
 * **Почему так.** Обзор метаданных — функция роли аудита: «что заведено, в
 * каком проекте, кем и до какого срока» без доступа к проекту и без значения.
 * `LEAD`/`ADMIN` имеют тот же обзор как административные роли. Роли `USER`
 * правило не касается: посторонний проекту `USER` получает `403 FORBIDDEN`.
 * В instance-скоупе это не обход проектной границы (проекта там нет) — те же
 * роли и есть законные читатели.
 *
 * **Долг.** `description` — свободный текст автора записи, он попадает в обзор
 * целиком: код не мешает записать туда разведывательные сведения (что это за
 * доступ и куда). Закрывается дисциплиной заполнения и, при необходимости,
 * отдельным правилом — не этим файлом.
 *
 * Модель записи и скоупов — ADR-151; ссылки и подстановка — ADR-153. Матрица
 * правила — `server/routes/secrets.test.ts` («AUDITOR не участник проекта»):
 * убрать обход или заменить его проверкой проектного права — **смена политики**
 * (сначала решение владельца, потом код), иначе исключение аудита придётся
 * заводить и обосновывать заново.
 */
const VAULT_METADATA_CROSS_PROJECT_ROLES: readonly string[] = [
  GlobalRole.ADMIN,
  GlobalRole.LEAD,
  GlobalRole.AUDITOR,
];

/** Разбор адреса скоупа из query (`scope` + `project_id`). */
type ScopeParse =
  | { ok: true; ref: VaultSecretScopeRef }
  | { ok: false; status: 400; code: string; message: string };

/**
 * Снимок метаданных для журнала (`before`/`after`): **без значения** и без
 * материала. Реализация — общий шов `security/vault-audit.ts`.
 */
const auditSnapshot = vaultAuditSnapshot;

/**
 * PROP-145 (шаг 2b): HTTP-контур секретов vault.
 *
 * `secrets` — порт слоя хранения (ADR-096); роутер не обращается к файлам/БД
 * напрямую (`master.key` читается только для отчёта об источнике ключа).
 */
export function createSecretsRoutes(
  auth: SecretsRoutesAuth,
  secrets: VaultSecretRepository,
  options: SecretsRoutesOptions = {},
): Hono {
  const app = new Hono();
  const messages: SecretsRouteMessages = { ...DEFAULT_MESSAGES, ...options.messages };
  const defaultLimit = options.defaultLimit ?? 100;
  const maxLimit = options.maxLimit ?? 500;

  const userRoles = (c: Context): string[] => {
    const user = c.get('user' as never) as { roles?: string[] } | undefined;
    return Array.isArray(user?.roles) ? user.roles : [];
  };
  /** `ADMIN` запроса: опция фабрики (managed RBAC) либо роль из контекста (core). */
  const isAdmin = (c: Context): boolean =>
    auth.isAdmin ? auth.isAdmin(c) : userRoles(c).includes(GlobalRole.ADMIN);
  /**
   * Сквозной обзор метаданных vault — **осознанный обход проектной границы**
   * (правило и его границы — JSDoc `VAULT_METADATA_CROSS_PROJECT_ROLES`):
   * `ADMIN`/`LEAD`/`AUDITOR` читают метаданные записей любого скоупа, в том
   * числе проекта, где они не участники.
   *
   * В instance-скоупе обхода нет по существу (проекта нет) — те же роли там
   * просто законные читатели (`GET /status` и `?scope=instance`).
   */
  const isMetadataCrossProjectReader = (c: Context): boolean =>
    isAdmin(c) || userRoles(c).some((role) => VAULT_METADATA_CROSS_PROJECT_ROLES.includes(role));

  /**
   * ADR-052: проектная проекция service-key — **граница**, а не RBAC.
   *
   * Адрес секрета (`VaultSecretScopeRef`) решает, какой проект запрашивается:
   * - `scope:'project'` → `projectId` записи (чужой для `allowedProjects` → 403);
   * - `scope:'instance'` и instance-операции (`status`, `rotate-master-key`) —
   *   проекта у адреса нет, поэтому для ключа с непустым `allowedProjects` это
   *   **fail-closed отказ** (`isProjectAllowed`: без projectId — запрещено):
   *   инстансный секрет действует на весь инстанс (его подхватывают все проекты),
   *   значит ключ, ограниченный проектом `p1`, им не управляет.
   *
   * Для интерактивных кред и для ключа без `allowedProjects` — no-op.
   */
  const projectionDenied = (c: Context, projectId?: string | null): Response | undefined =>
    checkServiceProjectProjection(c, projectId ?? undefined);

  const resolveActor = (c: Context): string => {
    if (options.resolveActor) return options.resolveActor(c);
    const user = c.get('user' as never) as { id?: string } | undefined;
    return user?.id ?? 'local';
  };

  /**
   * Уведомить подписчиков о мутации vault (`secrets.updated`, инстансный
   * канал): в событие уходит только вид мутации (`{ action }`) — ни адресации
   * записи/проекта, ни значения, ни маски, ни имени секрета (инвариант 13).
   */
  const notifySecretsChanged = (action: SecretsChangeAction, meta: VaultSecretMeta): void => {
    options.onSecretsChanged?.({
      action,
      scope: meta.scope,
      projectId: meta.projectId,
      secretId: meta.id,
    });
  };

  const forbidden = (c: Context) =>
    c.json({ error: { code: 'FORBIDDEN', message: messages.forbidden(c) } }, 403);
  const notFound = (c: Context, id: string) =>
    c.json({ error: { code: 'NOT_FOUND', message: messages.notFound(c, id) } }, 404);
  const invalid = (c: Context, message?: string) =>
    c.json({ error: { code: 'VALIDATION_ERROR', message: message ?? messages.invalidRequest(c) } }, 400);

  /** Разбор `scope`/`project_id`: адрес скоупа — часть границы (инвариант 16). */
  const parseScope = (c: Context): ScopeParse => {
    const rawScope = (c.req.query('scope') ?? '').trim();
    const projectId = (c.req.query('project_id') ?? '').trim();
    const scope = rawScope === '' ? 'instance' : rawScope;
    if (!(VAULT_SECRET_SCOPES as readonly string[]).includes(scope)) {
      return {
        ok: false,
        status: 400,
        code: 'VALIDATION_ERROR',
        message: `scope: ожидается один из ${VAULT_SECRET_SCOPES.join(' | ')}`,
      };
    }
    if (scope === 'project' && projectId === '') {
      return { ok: false, status: 400, code: 'PROJECT_REQUIRED', message: messages.projectRequired(c) };
    }
    if (scope === 'instance' && projectId !== '') {
      return { ok: false, status: 400, code: 'SCOPE_MISMATCH', message: messages.scopeMismatch(c) };
    }
    return {
      ok: true,
      ref: { scope: scope as VaultSecretScopeRef['scope'], projectId: scope === 'project' ? projectId : null },
    };
  };

  const scopeError = (c: Context, parsed: Extract<ScopeParse, { ok: false }>) =>
    c.json({ error: { code: parsed.code, message: parsed.message } }, parsed.status as 400);

  /**
   * Право **читать** метаданные в скоупе: instance — сквозные роли
   * (`ADMIN`/`LEAD`/`AUDITOR`); project — сквозной обзор метаданных **или** право
   * чтения проекта (участник: любая роль, включая `VIEWER`).
   *
   * Ветки читаются как правило, а не как «удачный порядок выражений»:
   * 1) сквозной обзор метаданных — осознанный обход проектной границы
   *    (`VAULT_METADATA_CROSS_PROJECT_ROLES`); он идёт **до** проектного права и
   *    им не заменяется — иначе `AUDITOR` перестал бы видеть метаданные
   *    проектов, где он не участник (исключение аудита
   *    `auditor-metadata-read-bypasses-project-gate`);
   * 2) иначе — проектный скоуп решает право чтения проекта;
   * 3) иначе читать нечего: посторонний `USER` получает `403`.
   */
  const canRead = async (c: Context, ref: VaultSecretScopeRef): Promise<boolean> => {
    if (isMetadataCrossProjectReader(c)) return true;
    if (ref.scope === 'project' && ref.projectId && options.canReadProject) {
      return !!(await options.canReadProject(c, ref.projectId));
    }
    return false;
  };

  /** Право **менять** записи скоупа: instance — ADMIN; project — право редактирования. */
  const canWrite = async (c: Context, ref: VaultSecretScopeRef): Promise<boolean> => {
    if (isAdmin(c)) return true;
    if (ref.scope === 'project' && ref.projectId && options.canEditProject) {
      return !!(await options.canEditProject(c, ref.projectId));
    }
    return false;
  };

  /**
   * PROP-154: проектный секрет архивного проекта не мутируется (409
   * `PROJECT_ARCHIVED`). Instance-скоуп (`projectId: null`) архив не
   * затрагивает — проверка вырождается в `null`.
   */
  const archivedProject = async (
    c: Context,
    ref: VaultSecretScopeRef,
  ): Promise<Response | null> => {
    if (ref.scope !== 'project') return null;
    const archived = await projectArchivedErrorOf(options.projectStore, ref.projectId);
    return archived ? archivedJson(c, archived) : null;
  };

  /** Ошибка порта → HTTP-ответ (тексты порта не содержат значения секрета). */
  const storeError = (c: Context, err: unknown, fallback?: { id?: string; name?: string }): Response => {
    if (!(err instanceof VaultSecretStoreError)) throw err;
    switch (err.code) {
      case 'not_found':
        return notFound(c, fallback?.id ?? '');
      case 'duplicate_name': {
        const name = fallback?.name || extractName(err.message);
        return c.json({ error: { code: 'CONFLICT', message: messages.duplicateName(c, name) } }, 409);
      }
      case 'scope_mismatch':
        return c.json({ error: { code: 'SCOPE_MISMATCH', message: messages.scopeMismatch(c) } }, 400);
      case 'project_required':
        return c.json({ error: { code: 'PROJECT_REQUIRED', message: messages.projectRequired(c) } }, 400);
      case 'invalid':
        return invalid(c, err.message);
      case 'hash_not_revealable':
        // Значение `kind:'hash'` необратимо — раскрытия нет по конструкции.
        return invalid(c, err.message);
      case 'not_initialized':
        // ADR-151: запись создана без значения — читать нечего, впишите его.
        return c.json(
          {
            error: { code: 'SECRET_NOT_INITIALIZED', message: messages.notInitialized(c, fallback?.id ?? ``) },
          },
          409,
        );
      case 'revoked':
        // ADR-151: отзыв останавливает использование до `restore`.
        return c.json(
          { error: { code: 'SECRET_REVOKED', message: messages.revoked(c, fallback?.id ?? ``) } },
          409,
        );
      default:
        // `decrypt_failed`/`encryption_unavailable`: секреты не читаются ключом
        // инстанса. Текст без значений; лечение — `synth secrets rotate`.
        return c.json({ error: { code: err.code, message: err.message } }, 500);
    }
  };

  /** Запись в журнал безопасности (`scope:'vault'`), значений нет. */
  const recordAudit = async (
    c: Context,
    action: SecurityAuditAction,
    before: unknown,
    after: unknown,
  ): Promise<void> => {
    await recordVaultAudit(options.securityAudit, {
      actor: resolveActor(c),
      action,
      before,
      after,
    });
  };

  /**
   * Ссылки на секрет (PROP-145 «Ссылки из потребителей») — **все** потребители.
   *
   * Реализация — общий шов `security/vault-refs-collect.ts` (`mcp`, `provider`,
   * `sshKey`, `webhook`, системные записи по имени, `session`): тот же сбор
   * используют агентские тулы `synth_secret_refs`/`synth_secret_delete`, поэтому
   * правило не дублируется. Источники читают только метаданные, ошибки не
   * глотаются (fail-closed: «ссылок нет» разрешило бы удалить используемый
   * секрет).
   */
  const collectRefs = async (meta: VaultSecretMeta) =>
    collectVaultSecretRefs(meta, {
      ...(options.mcpRegistry ? { mcpRegistry: options.mcpRegistry } : {}),
      ...(options.sshKeys ? { sshKeys: options.sshKeys } : {}),
      ...(options.webhooks ? { webhooks: options.webhooks } : {}),
      ...(options.providers ? { providers: options.providers } : {}),
      ...(options.sessions ? { sessions: options.sessions } : {}),
    });

  /**
   * Источник действующего мастер-ключа (как у doctor `master-key`, но без
   * значения). Приоритет: env `SYNTH_SECRET_KEY` > config `security.secretKey` >
   * файл `{dataDir}/secrets/master.key`.
   */
  const masterKeySource = async (): Promise<string> => {
    if (options.env?.SYNTH_SECRET_KEY?.trim()) return 'env';
    if (options.secretKey?.trim()) return 'config';
    if (!options.dataDir) return 'none';
    const fromFile = await readMasterKeyFile(options.dataDir).catch(() => null);
    return fromFile ? 'file' : 'none';
  };

  /**
   * Ротация всех точек мастер-ключом: storage-aware через порты (если передан
   * слой хранения) либо файловый путь CLI.
   */
  const rotateAll = async (): Promise<RotateMasterKeyResponse> => {
    if (options.rotateMasterKey) return options.rotateMasterKey();
    if (!options.dataDir) {
      throw new VaultSecretStoreError(
        'encryption_unavailable',
        'Ротация мастер-ключа недоступна: каталог данных не передан в конфигурацию роутов',
      );
    }
    if (options.storage) {
      // PROP-145: storage-aware — перешифровка через порты, поэтому backend
      // хранения не важен (раньше в БД-контуре роут отказывал 409).
      const result = await rotateStorageMasterKey({
        storage: options.storage,
        dataDir: options.dataDir,
        ...(options.secretKey !== undefined ? { secretKey: options.secretKey } : {}),
        env: options.env ?? process.env,
      });
      return { rotated: result.points.vault.rotated, skipped: result.points.vault.skipped, points: result.points };
    }
    const result = await rotateSecretsMasterKey({
      dataDir: options.dataDir,
      ...(options.secretKey !== undefined ? { secretKey: options.secretKey } : {}),
      env: options.env ?? process.env,
    });
    // `{rotated, skipped}` — сводка именно по vault (PROP-145: hash пропускается).
    return { rotated: result.vault.rotated, skipped: result.vault.skipped };
  };

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets/status — сводка для вкладки «Управление».
  // Объявлен ДО `/:id`: иначе литерал «status» перехватился бы как id записи.
  // ---------------------------------------------------------------------------
  app.get('/status', auth.requireAuth, async (c) => {
    // Сводка считает записи **всех** проектов — это тот же сквозной обзор
    // метаданных (`VAULT_METADATA_CROSS_PROJECT_ROLES`), значений в ней нет.
    if (!isMetadataCrossProjectReader(c)) return forbidden(c);
    // ADR-052: instance-операция адресует весь инстанс — ключ с `allowedProjects`
    // её не получает (fail-closed: сводка считается по всем проектам).
    const deniedProject = projectionDenied(c);
    if (deniedProject) return deniedProject;
    // Проверка `vault-secrets` — та же, что у `synth doctor` (doctor.ts):
    // правило «материал не зашифрован/не расшифровывается» живёт в одном месте.
    const inspection = await inspectVaultSecrets(secrets);
    const body: VaultSecretsStatus = {
      counts: inspection.counts,
      masterKeySource: await masterKeySource(),
      doctor: {
        status: inspection.check.status,
        detail: inspection.check.detail ?? null,
      },
      plaintextFindings: inspection.plaintextFindings,
    };
    return c.json(body);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets/rotate-master-key — перешифровка всех записей vault.
  // Необратимая операция: без `{confirm:true}` — 400. Только ADMIN.
  // ---------------------------------------------------------------------------
  app.post('/rotate-master-key', auth.requireAuth, async (c) => {
    if (!isAdmin(c)) return forbidden(c);
    // ADR-052: перешифровка мастер-ключа — операция над **всем** инстансом
    // (все проекты разом), поэтому ключ, ограниченный `allowedProjects`, её не
    // получает: один проект не вправе перешифровать чужие.
    const deniedProject = projectionDenied(c);
    if (deniedProject) return deniedProject;
    const body = await c.req.json().catch(() => ({}));
    if ((body as { confirm?: unknown }).confirm !== true) {
      return c.json(
        { error: { code: 'VALIDATION_ERROR', message: messages.confirmRequired(c) } },
        400,
      );
    }

    let summary: RotateMasterKeyResponse;
    try {
      summary = await rotateAll();
    } catch (err) {
      // Машинный код без значений материала: оператор по нему выбирает лечение.
      const code =
        err instanceof MasterKeyRotationError || err instanceof VaultSecretStoreError
          ? err.code
          : 'rotation_failed';
      return c.json(
        { error: { code, message: messages.rotationFailed(c, code) } },
        500,
      );
    }

    await recordAudit(c, 'rotate', { operation: 'master-key' }, {
      operation: 'master-key',
      rotated: summary.rotated,
      skipped: summary.skipped,
      // Точки хранения — счётчики без значений (storage-aware ротация).
      ...(summary.points ? { points: summary.points } : {}),
    });
    return c.json(summary);
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets — список метаданных (значений нет).
  // ---------------------------------------------------------------------------
  app.get('/', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    const ref = parsed.ref;
    // ADR-052: проектная проекция service-key — до RBAC и до чтения порта.
    const deniedProject = projectionDenied(c, ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canRead(c, ref))) return forbidden(c);

    const offset = parseBoundedInt(c.req.query('offset'), 0, Number.MAX_SAFE_INTEGER);
    const limit = parseBoundedInt(c.req.query('limit'), defaultLimit, maxLimit);
    if (offset === null) {
      return invalid(c, 'offset: ожидается целое неотрицательное число');
    }
    if (limit === null) {
      return invalid(c, 'limit: ожидается целое неотрицательное число');
    }

    const kindRaw = (c.req.query('kind') ?? '').trim();
    if (kindRaw !== '' && !(VAULT_SECRET_KINDS as readonly string[]).includes(kindRaw)) {
      return invalid(c, `kind: ожидается один из ${VAULT_SECRET_KINDS.join(' | ')}`);
    }
    const nameRaw = (c.req.query('name') ?? '').trim();

    const items = await secrets.list(ref, {
      ...(kindRaw !== '' ? { kind: kindRaw as VaultSecretKind } : {}),
      ...(nameRaw !== '' ? { name: nameRaw } : {}),
    });
    const page = paginate(items, offset, limit);
    return c.json({
      secrets: page.page,
      total: page.total,
      offset,
      limit,
      next_offset: page.next_offset,
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets — создание (значение на входе, наружу — метаданные).
  // ---------------------------------------------------------------------------
  app.post('/', auth.requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsedBody = vaultSecretCreateSchema.safeParse(body);
    if (!parsedBody.success) return invalid(c);
    const input = parsedBody.data;

    const projectId = input.project_id?.trim() ?? '';
    if (input.scope === 'project' && projectId === '') {
      return c.json(
        { error: { code: 'PROJECT_REQUIRED', message: messages.projectRequired(c) } },
        400,
      );
    }
    if (input.scope === 'instance' && projectId !== '') {
      return c.json(
        { error: { code: 'SCOPE_MISMATCH', message: messages.scopeMismatch(c) } },
        400,
      );
    }

    const ref: VaultSecretScopeRef = {
      scope: input.scope,
      projectId: input.scope === 'project' ? projectId : null,
    };
    // ADR-052: проектная проекция — проект из **тела** проверяется так же, как
    // `:id`/query (инвариант 16): service-key не заводит секреты чужому проекту.
    const deniedProject = projectionDenied(c, ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canWrite(c, ref))) return forbidden(c);
    // PROP-154: проектный секрет архивного проекта не создаётся (409 до записи).
    const archivedProjectRef = await archivedProject(c, ref);
    if (archivedProjectRef) return archivedProjectRef;

    // ADR-151 (виды `text`/`kv`): значение проверяется **той же** общей
    // функцией слоя хранения, а не копией правила в роуте. Отказ приходит до
    // записи и без значения в тексте (причина — только код и лимиты).
    if (input.value !== undefined) {
      try {
        validateVaultPlainValue(input.kind, input.value);
      } catch (err) {
        return storeError(c, err, { name: input.name });
      }
    }
    // Сервер — источник истины для имён ключей `kv`: они выводятся из значения
    // (`kindSpec.keys`), даже если клиент их не присылал.
    const kindSpec = withVaultKvKeys(input.kind, input.kind_spec, input.value);

    let meta: VaultSecretMeta;
    try {
      meta = await secrets.create({
        name: input.name,
        // PROP-145 (шаг 2c): описание — необязательные метаданные записи.
        ...(input.description !== undefined ? { description: input.description } : {}),
        scope: ref.scope,
        projectId: ref.projectId,
        kind: input.kind,
        // ADR-151: значение необязательно — без него запись создаётся `pending`
        // (агент заводит запись и просит человека вписать значение).
        ...(input.value !== undefined ? { value: input.value } : {}),
        // PROP-145: refresh-токен OAuth — отдельное поле тела (не склейка в `value`).
        ...(input.refresh_value !== undefined ? { refreshValue: input.refresh_value } : {}),
        // ADR-151: `kindSpec.keys` (для `kv`) заполняет сервер.
        ...(kindSpec !== undefined ? { kindSpec } : {}),
        ...(input.expires_at !== undefined ? { expiresAt: input.expires_at } : {}),
        createdBy: resolveActor(c),
      });
    } catch (err) {
      return storeError(c, err, { name: input.name });
    }

    await recordAudit(c, 'create', null, auditSnapshot(meta));
    notifySecretsChanged('create', meta);
    return c.json(meta, 201);
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets/:id — метаданные одной записи.
  // ---------------------------------------------------------------------------
  app.get('/:id', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: адрес записи (`scope`+`project_id`) — часть границы проекции.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canRead(c, parsed.ref))) return forbidden(c);

    const id = c.req.param('id');
    const meta = await secrets.get(parsed.ref, id);
    if (!meta) return notFound(c, id);
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // GET /api/v2/secrets/:id/refs — все потребители записи (обратный индекс).
  // ---------------------------------------------------------------------------
  app.get('/:id/refs', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: адрес записи (`scope`+`project_id`) — часть границы проекции:
    // индекс потребителей чужого проекта service-key не читает.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canRead(c, parsed.ref))) return forbidden(c);

    const id = c.req.param('id');
    const meta = await secrets.get(parsed.ref, id);
    if (!meta) return notFound(c, id);
    const refs = await collectRefs(meta);
    // `total` — аддитивное поле: старый клиент читает только `refs`.
    return c.json({ refs, total: refs.length });
  });

  // ---------------------------------------------------------------------------
  // PATCH /api/v2/secrets/:id — метаданные (значение меняется только `rotate`).
  //
  // Смена `name` — не только запись vault (ADR-153 §5): плейсхолдеры в истории
  // сессий несут имя в адресе, поэтому переименование распространяется на них.
  // Объём считается **до** записи (`preview`) — ответ 409 не должен оставить
  // запись с новым именем и старыми токенами; повтор с `?force=1`/`force:true`
  // выполняет операцию без потолка.
  // ---------------------------------------------------------------------------
  app.patch('/:id', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: проектная проекция service-key — до RBAC и до записи в порт.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);
    // PROP-154: мутация проектного секрета в архивном проекте — 409 (до порта).
    const archived = await archivedProject(c, parsed.ref);
    if (archived) return archived;

    const body = await c.req.json().catch(() => null);
    const parsedBody = vaultSecretUpdateSchema.safeParse(body);
    if (!parsedBody.success) return invalid(c);
    const patch = parsedBody.data;
    /** `force` — вне схемы метаданных: `?force=1` либо `force: true` в теле. */
    const force = (c.req.query('force') ?? '').trim() === '1'
      || (c.req.query('force') ?? '').trim().toLowerCase() === 'true'
      || (body as { force?: unknown } | null)?.force === true;

    const id = c.req.param('id');
    const before = await secrets.get(parsed.ref, id);
    if (!before) return notFound(c, id);

    // ADR-153 §5: проверка объёма — до мутации записи.
    const renaming = patch.name !== undefined && patch.name !== before.name;
    const rename = renaming ? options.secretRename : undefined;
    if (rename) {
      const preview = await rename.preview({
        scope: parsed.ref.scope,
        projectId: parsed.ref.projectId,
        secretId: before.id,
        fromName: before.name,
        toName: patch.name as string,
        ...(force ? { force: true } : {}),
      });
      if (preview.tooLarge && !force) {
        return c.json(
          {
            error: {
              code: 'SECRET_RENAME_TOO_LARGE',
              message: messages.renameTooLarge(c, preview),
              details: { sessions: preview.sessions, messages: preview.messages, limit: preview.limit },
            },
          },
          409,
        );
      }
    }

    /**
     * `kindSpec` при правке метаданных. ADR-151: `keys` у `kv` — **производные**
     * метаданные (выводятся из значения, `withVaultKvKeys`), поэтому правкой
     * спека они не задаются: сохраняем текущие имена ключей, чтобы карточка
     * записи не «теряла» список после сохранения формы.
     */
    const nextKindSpec =
      patch.kind_spec === undefined
        ? undefined
        : before.kind === 'kv' && before.kindSpec?.keys !== undefined
          ? { ...patch.kind_spec, keys: [...before.kindSpec.keys] }
          : patch.kind_spec;

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.update(parsed.ref, id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        // `''` — удалить описание (как `expires_at` для срока).
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(nextKindSpec !== undefined ? { kindSpec: nextKindSpec } : {}),
        ...(patch.expires_at !== undefined ? { expiresAt: patch.expires_at } : {}),
      });
    } catch (err) {
      return storeError(c, err, { id, ...(patch.name !== undefined ? { name: patch.name } : {}) });
    }
    if (!meta) return notFound(c, id);

    await recordAudit(c, 'update', auditSnapshot(before), auditSnapshot(meta));
    notifySecretsChanged('update', meta);

    // ADR-153 §5: распространение переименования на историю сессий (значений
    // в ответе и журнале нет — только имена/id и числа). Лимит уже проверен.
    let renameResult: SecretRenameResult | undefined;
    if (rename) {
      try {
        renameResult = await rename.propagate({
          scope: parsed.ref.scope,
          projectId: parsed.ref.projectId,
          secretId: meta.id,
          fromName: before.name,
          toName: meta.name,
          skipLimitCheck: true,
          ...(force ? { force: true } : {}),
          actor: resolveActor(c),
        });
      } catch (err) {
        if (err instanceof SecretRenameError) {
          return c.json(
            {
              error: {
                code: err.code,
                message: messages.renameTooLarge(c, err.details),
                details: err.details,
              },
            },
            err.status as 409,
          );
        }
        throw err;
      }
    }

    return c.json(renameResult ? { ...meta, rename: renameResult } : meta);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets/:id/rotate — замена значения (материал перешифрован).
  // ---------------------------------------------------------------------------
  app.post('/:id/rotate', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: проектная проекция service-key — до RBAC и до записи в порт.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);
    // PROP-154: мутация проектного секрета в архивном проекте — 409 (до порта).
    const archived = await archivedProject(c, parsed.ref);
    if (archived) return archived;

    const body = await c.req.json().catch(() => null);
    const parsedBody = vaultSecretRotateSchema.safeParse(body);
    if (!parsedBody.success) return invalid(c);

    const id = c.req.param('id');
    const before = await secrets.get(parsed.ref, id);
    if (!before) return notFound(c, id);

    // ADR-151: новое значение проверяется по виду записи — общей функцией слоя
    // хранения (не копией). Для `kv` имена ключей пересчитываются из значения.
    const rotatedValue = parsedBody.data.value;
    try {
      validateVaultPlainValue(before.kind, rotatedValue);
    } catch (err) {
      return storeError(c, err, { id });
    }
    const rotatedKindSpec = withVaultKvKeys(before.kind, before.kindSpec, rotatedValue);

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.update(parsed.ref, id, {
        value: rotatedValue,
        // PROP-145: refresh-токен меняется тем же вызовом (не задан — не трогаем).
        ...(parsedBody.data.refresh_value !== undefined
          ? { refreshValue: parsedBody.data.refresh_value }
          : {}),
        // ADR-151: у `kv` спек переписывается (ключи могли измениться).
        ...(before.kind === 'kv' && rotatedKindSpec !== undefined
          ? { kindSpec: rotatedKindSpec }
          : {}),
      });
    } catch (err) {
      return storeError(c, err, { id });
    }
    if (!meta) return notFound(c, id);

    // `rotate` — замена материала: в журнале только адрес записи (значения нет).
    await recordAudit(c, 'rotate', auditSnapshot(before), auditSnapshot(meta));
    notifySecretsChanged('rotate', meta);
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets/:id/revoke — отзыв записи (ADR-151).
  // Материал сохраняется: `restore` вернёт запись в строй без перевыпуска.
  // ---------------------------------------------------------------------------
  app.post('/:id/revoke', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: проектная проекция service-key — до RBAC и до записи в порт.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);
    // PROP-154: мутация проектного секрета в архивном проекте — 409 (до порта).
    const archived = await archivedProject(c, parsed.ref);
    if (archived) return archived;

    const id = c.req.param('id');
    const before = await secrets.get(parsed.ref, id);
    if (!before) return notFound(c, id);

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.revoke(parsed.ref, id);
    } catch (err) {
      return storeError(c, err, { id });
    }
    if (!meta) return notFound(c, id);

    // Журнал: `revoke` — состояние меняется, значения в записи нет.
    await recordAudit(c, 'revoke', auditSnapshot(before), auditSnapshot(meta));
    notifySecretsChanged('revoke', meta);
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // POST /api/v2/secrets/:id/restore — возврат отозванной записи в строй (ADR-151).
  // Состояние пересчитывается по данным записи (`active`/`expired`/`pending`).
  // ---------------------------------------------------------------------------
  app.post('/:id/restore', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: проектная проекция service-key — до RBAC и до записи в порт.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);
    // PROP-154: мутация проектного секрета в архивном проекте — 409 (до порта).
    const archived = await archivedProject(c, parsed.ref);
    if (archived) return archived;

    const id = c.req.param('id');
    const before = await secrets.get(parsed.ref, id);
    if (!before) return notFound(c, id);

    let meta: VaultSecretMeta | null;
    try {
      meta = await secrets.restore(parsed.ref, id);
    } catch (err) {
      return storeError(c, err, { id });
    }
    if (!meta) return notFound(c, id);

    // Журнал: вид изменение — `update` (снятие отзыва меняет состояние записи).
    await recordAudit(c, 'update', auditSnapshot(before), {
      ...(auditSnapshot(meta) as Record<string, unknown>),
      reason: 'restore',
    });
    notifySecretsChanged('restore', meta);
    return c.json(meta);
  });

  // ---------------------------------------------------------------------------
  // DELETE /api/v2/secrets/:id — удаление; со ссылками → 409 SECRET_IN_USE.
  // ---------------------------------------------------------------------------
  app.delete('/:id', auth.requireAuth, async (c) => {
    const parsed = parseScope(c);
    if (!parsed.ok) return scopeError(c, parsed);
    // ADR-052: проектная проекция service-key — до RBAC и до записи в порт.
    const deniedProject = projectionDenied(c, parsed.ref.projectId);
    if (deniedProject) return deniedProject;
    if (!(await canWrite(c, parsed.ref))) return forbidden(c);
    // PROP-154: мутация проектного секрета в архивном проекте — 409 (до порта).
    const archived = await archivedProject(c, parsed.ref);
    if (archived) return archived;

    const id = c.req.param('id');
    const meta = await secrets.get(parsed.ref, id);
    if (!meta) return notFound(c, id);

    // Ссылки проверяются на границе: удалять используемый секрет нельзя —
    // иначе потребитель (MCP-коннектор, провайдер, SSH-ключ, подписка
    // вебхука, сессия с плейсхолдером) молча останется без материала.
    const refs = await collectRefs(meta);
    if (refs.length > 0) {
      return c.json(
        {
          error: {
            code: 'SECRET_IN_USE',
            message: messages.inUse(c, meta.name),
            details: { refs, total: refs.length },
          },
        },
        409,
      );
    }

    const removed = await secrets.remove(parsed.ref, id);
    if (!removed) return notFound(c, id);

    await recordAudit(c, 'remove', auditSnapshot(meta), null);
    notifySecretsChanged('delete', meta);
    return c.body(null, 204);
  });

  return app;
}

/**
 * Имя записи из текста ошибки порта (`duplicate_name`): порт сообщает
 * `Секрет с именем <имя> уже есть в этом скоупе`. Значения секрета в тексте
 * ошибки нет по контракту порта, поэтому имя можно показать в ответе.
 */
function extractName(message: string): string {
  const match = /именем\s+(.+?)\s+уже есть/u.exec(message);
  return match?.[1]?.trim() ?? '';
}
