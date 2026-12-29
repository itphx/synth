import type { GitRepoConfig } from './git.js';
import type { InstructionsLimits } from './prompt.js';
import type { ReasoningLevel, SessionMode } from './session.js';

// --- Project role ---

export enum ProjectRole {
  OWNER = 'owner',
  EDITOR = 'editor',
  VIEWER = 'viewer',
}

export enum StatusMessageType {
  INFO = 'info',
  WARNING = 'warning',
  ERROR = 'error',
  STREAM = 'stream',
}

// --- Project ---
export interface StatusMessage {
  id: string;
  text: string;
  type: StatusMessageType;
  timestamp: string;
}

export interface ProjectLogEntry {
  id: string;
  text: string;
  createdAt: string;
  sessionId?: string;
  author?: string;
  /**
   * PROP-054: аддитивные поля правки записи журнала — кто и когда изменил
   * текст. Старые записи их не имеют (необязательные).
   */
  updatedAt?: string;
  updatedBy?: string;
}

/**
 * PROP-054: лимиты Markdown-полей проекта/сессии (в **байтах**).
 *
 * Единый источник истины для HTTP-роутов и инструментов: превышение →
 * `400 VALIDATION_ERROR`. Значения:
 * - `invariants` — 64 КиБ (инварианты попадают в системный промпт);
 * - `journalEntry` — 16 КиБ (запись журнала проекта);
 * - `planDescription` — 16 КиБ (описание пункта плана);
 * - `todoContent` — 4 КиБ (текст пункта ToDo сессии).
 */
export const MARKDOWN_LIMITS = {
  invariants: 64 * 1024,
  /** Один элемент списка инвариантов проекта (8 КиБ). */
  invariantItem: 8 * 1024,
  journalEntry: 16 * 1024,
  planDescription: 16 * 1024,
  todoContent: 4 * 1024,
} as const;

/**
 * Максимальное число элементов списка инвариантов проекта
 * (`Project.invariantsList`).
 */
export const PROJECT_INVARIANTS_MAX = 200;

/** Идентификатор элемента, синтезированного из legacy-поля `invariants`. */
export const LEGACY_PROJECT_INVARIANT_ID = 'legacy';

/**
 * Элемент списка инвариантов проекта.
 *
 * - `id` — стабильный идентификатор (у legacy-элемента — `legacy`);
 * - `text` — текст правила (Markdown);
 * - `createdBy`/`createdAt` — кто и когда создал элемент (у legacy-элемента
 *   создатель может отсутствовать);
 * - `updatedBy`/`updatedAt` — кто и когда менял текст элемента.
 */
export interface ProjectInvariant {
  id: string;
  text: string;
  createdBy?: string;
  createdAt?: string;
  updatedBy?: string;
  updatedAt?: string;
}

/**
 * Нормализует инварианты проекта к списку элементов.
 *
 * Источник истины — `invariantsList` (если массив). Для legacy-проекта (поля
 * нет, но `invariants` непустой) возвращается один элемент с id `legacy` и
 * метаданными из `invariantsMeta` (только присутствующие поля). Пустой текст —
 * пустой список.
 */
export function normalizeProjectInvariants(
  project: Pick<Project, 'invariants' | 'invariantsList' | 'invariantsMeta'>,
): ProjectInvariant[] {
  if (Array.isArray(project.invariantsList)) return project.invariantsList;
  const legacyText = typeof project.invariants === 'string' ? project.invariants : '';
  if (!legacyText.trim()) return [];
  const meta = project.invariantsMeta;
  return [
    {
      id: LEGACY_PROJECT_INVARIANT_ID,
      text: legacyText,
      ...(meta?.createdBy ? { createdBy: meta.createdBy } : {}),
      ...(meta?.createdAt ? { createdAt: meta.createdAt } : {}),
      ...(meta?.updatedBy ? { updatedBy: meta.updatedBy } : {}),
      ...(meta?.updatedAt ? { updatedAt: meta.updatedAt } : {}),
    },
  ];
}

/**
 * Производный текст инвариантов из списка элементов: непустые `text`
 * (обрезка по краям), склеенные через пустую строку.
 */
export function renderProjectInvariants(items: readonly ProjectInvariant[]): string {
  return items
    .map((item) => item.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

/** Имя поля Markdown-лимита (ключ `MARKDOWN_LIMITS`). */
export type MarkdownLimitKey = keyof typeof MARKDOWN_LIMITS;

/**
 * ADR-071 §2.4/§2.5: проектный скоуп MCP — ссылки на записи единого реестра по
 * имени.
 * - `enabled` — hard-gate: серверы, разрешённые проекту. Не разрешённый сервер
 *   недоступен ни в одной сессии проекта (в т.ч. старой). Пустой массив — «всё
 *   выключено» (opt-in); отсутствие `project.mcp` — гейт не задан (legacy).
 * - `defaultOn` — сид «по умолчанию для новых сессий»: снапшот `mcpDefaultOn`
 *   при создании сессии. Изменение не влияет на ранее созданные сессии.
 */
export interface ProjectMcpSettings {
  enabled: string[];
  defaultOn: string[];
  /**
   * PROP-125: имена серверных MCP-дефолтов, уже применённых к проекту при
   * подключении гибрида (идемпотентный авто-сид). Выключенный пользователем
   * сервер повторно не добавляется.
   */
  remoteSeeded?: string[];
}

/**
 * ADR-126 §11: проектный скоуп скиллов (owner/lead) — аналог `ProjectMcpSettings`.
 * - `enabled` — hard-gate: доступные проекту скиллы. Пустой массив — «всё
 *   выключено» (opt-in); отсутствие `project.skills` — гейт не задан (legacy).
 * - `defaultOn` — сид «по умолчанию для новых сессий»: снапшот
 *   `skillsDefaultOn` при создании сессии.
 */
export interface ProjectSkillSettings {
  enabled: string[];
  defaultOn: string[];
}

/**
 * PROP-135 Ф6a: профиль исполнения проекта.
 *
 * - `profile` — имя профиля из `execution.remote.profiles` для сессий проекта
 *   (если сессия и агент свой профиль не задали). Не задан — наследуется
 *   `execution.remote.defaultProfile`;
 * - `allowedProfiles` — **потолок**: если массив задан, сессия проекта не может
 *   исполняться на профиле вне списка (выбор сессии/агента/проекта проверяется
 *   при каждом ходе; нарушение — fail-closed: запрещённый профиль не
 *   выбирается, инстанс-дефолт — **не исключение**). Пустой массив — «профилей
 *   нет»; массив не задан (`undefined`) — потолок не задан (обратная
 *   совместимость: старые проекты не имеют поля).
 */
export interface ProjectExecutorSettings {
  profile?: string;
  allowedProfiles?: string[];
  /**
   * PROP-135 (браузерный контур): профиль браузерного пула для сессий проекта
   * (если сессия и агент свой профиль не задали). Отдельный каталог:
   * проверяется по `execution.remote.browserProfiles`, а не по exec-профилям.
   */
  browserProfile?: string;
  /**
   * PROP-135 (браузерный контур): **потолок** браузерных профилей проекта.
   * Заданный список — профиль обязан в него входить (пустой — «профилей
   * нет»); не задан — потолок не задан.
   */
  allowedBrowserProfiles?: string[];
}

/** Пара «провайдер/модель» — каталожная ссылка (без id записи). */
export interface LlmPairRef {
  provider: string;
  model: string;
}

/**
 * Дефолтный агент/модель проекта и потолок разрешённых агентов/моделей
 * (продолжение проектного скоупа: `mcp`/`skills`/`executor`).
 *
 * Приоритет при создании сессии: **явный запрос** > **дефолт проекта** >
 * **дефолт инстанса**. `PATCH /sessions/:id` пару/агента из проекта **не**
 * подставляет — только явная смена. Новые умолчания `defaultReasoningLevel`
 * и `defaultMode` применяются только к явно создаваемым пользователем сессиям
 * (не к дочерним сессиям саб-агентов, форкам и материализации событий).
 *
 * Ограничение (allowlist): непустой список — только эти значения разрешены в
 * сессиях проекта (`403 AGENT_FORBIDDEN`/`MODEL_FORBIDDEN` на создании и
 * `PATCH` сессии); пустой массив или отсутствие поля — «ограничения нет»
 * (как у `ModelConfig.access.allow*`). Уже существующая сессия при сужении
 * списка получает мягкий фоллбек на дефолт проекта в движке (`fail-closed`).
 */
export interface ProjectLlmSettings {
  /** Агент по умолчанию для новых сессий проекта (id из реестра агентов). */
  defaultAgent?: string;
  /** Модель по умолчанию: пара обязательна целиком. */
  defaultModel?: LlmPairRef;
  /** Непустой список — только эти агенты разрешены в проекте. */
  allowedAgents?: string[];
  /** Непустой список — только эти пары разрешены в проекте. */
  allowedModels?: LlmPairRef[];
  /**
   * Уровень размышлений по умолчанию для новых сессий проекта
   * (`ReasoningLevel`). Применяется только к явно создаваемым пользователем
   * сессиям; снимается `null`.
   */
  defaultReasoningLevel?: ReasoningLevel;
  /**
   * Режим сессии по умолчанию (`SessionMode`: `plan`/`act`/`yolo`) для новых
   * сессий проекта. Применяется только к явно создаваемым пользователем
   * сессиям; снимается `null`.
   */
  defaultMode?: SessionMode;
}

/**
 * ADR-160: политика памяти проекта.
 *
 * - `provider` — имя плагина-провайдера памяти (одно имя, Q3);
 * - `undefined`/`null` — в проекте провайдер не выбран: действует инстансный
 *   дефолт `plugins.memory.defaultProvider` (пусто — памяти нет).
 */
export interface ProjectMemorySettings {
  /** Имя плагина-провайдера памяти (`null` — выбор сброшен). */
  provider?: string | null;
}

/**
 * Переопределение лимитов проектных инструкций на уровне проекта.
 *
 * Каждое поле необязательно и перекрывает соответствующий дефолт инстанса
 * (`InstructionsLimits`); `null` в HTTP-входе означает «сброс поля к дефолту».
 * Эффективное значение резолвится по приоритету **проект > runtime инстанса >
 * config.yaml > дефолт схемы** (см. `resolveEffectiveInstructionsLimits` в core).
 *
 * `totalMaxChars` сюда **не входит**: это порог предупреждения о суммарном
 * объёме инструкций — настройка инстанса, проект его не перекрывает.
 */
export type ProjectInstructionsSettings = Partial<
  Pick<InstructionsLimits, 'maxChars' | 'lazyMaxChars'>
>;

/**
 * ADR-075: политика для абсолютного `project.workspace` вне `workspacesRoot`.
 * - `confirm` — путь разрешён только с явным подтверждением (`confirmOutsideRoot`);
 * - `deny` — путь запрещён (managed-развёртывание: жёстко).
 *
 * Значение `''` (пустая строка) в конфиге означает «не задано» — эффективной
 * политикой тогда считается `confirm` (резолвер `resolveWorkspaceOutsideRootPolicy`).
 */
export type WorkspaceOutsideRootPolicy = 'confirm' | 'deny';

/**
 * ADR-075: ответ `GET /api/v2/settings/workspace-policy`.
 * `readOnly` (additive) — managed-развёртывание: политика задаётся развёртыванием,
 * `PUT`/`DELETE` возвращают 403 `WORKSPACE_POLICY_READ_ONLY`.
 */
export interface WorkspacePolicyInfo {
  outsideRoot: WorkspaceOutsideRootPolicy;
  isOverridden: boolean;
  defaults: WorkspaceOutsideRootPolicy;
  readOnly?: boolean;
}

export interface Project {
  id: string;
  name: string;
  ownerId: string;
  members: Record<string, ProjectRole>;
  /**
   * PROP-133: гранты группам (имя группы → роль). Отсутствует — групп нет.
   */
  groupMembers?: Record<string, ProjectRole>;
  /**
   * PROP-133: роль для всех пользователей инстанса; null/undefined — проект
   * не опубликован.
   */
  everyoneRole?: ProjectRole | null;
  description: string;
  currentTask: string;
  /**
   * **Производная** строка инвариантов (склеенный текст элементов
   * `invariantsList`). Источник истины — `invariantsList`; поле остаётся для
   * промпта, SDK, экспорта и старых клиентов.
   */
  invariants: string;
  /**
   * Список инвариантов проекта — источник истины. Отсутствует у legacy-проектов
   * (тогда текст лежит в `invariants`) и материализуется при первой мутации списка.
   */
  invariantsList?: ProjectInvariant[];
  icon?: string;
  color?: string;
  workspace?: string;
  repos?: GitRepoConfig[];
  /**
   * ADR-114 §7.6: команда, выполняемая один раз после создания worktree
   * (env `SYNTH_WORKTREE_BASE`/`SYNTH_WORKTREE_PATH`). Аддитивное поле.
   */
  worktreeSetupScript?: string;
  /** ADR-071 §2.4: проектный скоуп MCP (owner/lead). */
  mcp?: ProjectMcpSettings;
  /** ADR-126 §11: проектный скоуп скиллов (owner/lead). */
  skills?: ProjectSkillSettings;
  /** ADR-160: политика памяти проекта (`provider`; undefined — дефолт инстанса). */
  memory?: ProjectMemorySettings;
  /** PROP-135 Ф6a: профиль исполнения проекта и потолок разрешённых профилей. */
  executor?: ProjectExecutorSettings;
  /**
   * Переопределение лимитов инструкций на уровне проекта; отсутствует —
   * действуют дефолты инстанса (runtime > config.yaml > дефолт схемы).
   */
  instructions?: ProjectInstructionsSettings;
  /**
   * Дефолтный агент/модель проекта и allowlist агентов/моделей (п.13).
   * Отсутствует — поведение прежнее (дефолт инстанса, ограничений нет).
   */
  llm?: ProjectLlmSettings;
  statusMessages: StatusMessage[];
  /**
   * Авторство и время записи инвариантов (`invariants`). Отсутствует у
   * проектов, инварианты которых ещё не писали после появления меты (legacy).
   */
  invariantsMeta?: ProjectInvariantsMeta;
  /**
   * PROP-154 (Ф1): момент архивации проекта (server-managed, как
   * `Session.archivedAt` ADR-089). Заданный — проект в архиве: read-only
   * (guard на фабрике, whitelist — перенос проекта), в списках по умолчанию
   * скрыт (`includeArchived`), секция «Архив проектов» в дереве.
   */
  archivedAt?: string;
  /** Kanban-план проекта (ADR-039). Владеет проектом, а не сессией. */
  plan?: ProjectPlan;
  /** Лог работ проекта (ведётся моделью через project_log_write). */
  log?: ProjectLogEntry[];
  createdAt: string;
  updatedAt: string;
}

/**
 * PROP-133: производное состояние доступа (не хранится в проекте).
 *
 * - `author` — проект видит только автор (плюс `ADMIN`/`LEAD` — сквозной обзор);
 * - `selected` — есть пользовательский и/или групповой грант;
 * - `all` — проект опубликован для всех (`everyoneRole` задан).
 */
export type ProjectVisibility = 'author' | 'selected' | 'all';

/**
 * PROP-133: состояние доступа по состоянию списка доступа.
 *
 * Порядок: `everyoneRole` задан → `all`; иначе есть грант пользователю (кроме
 * владельца) или группе → `selected`; иначе → `author`. Значения ролей не
 * проверяются: битая роль не должна ронять вывод (fail-closed — на резолвере
 * доступа, `resolveProjectAccess`).
 */
export function deriveProjectVisibility(
  project: Pick<Project, 'ownerId' | 'members' | 'groupMembers' | 'everyoneRole'>,
): ProjectVisibility {
  if (project.everyoneRole !== undefined && project.everyoneRole !== null) return 'all';
  const members = project.members ?? {};
  const hasUserGrant = Object.keys(members).some((userId) => userId !== project.ownerId);
  if (hasUserGrant) return 'selected';
  const groupMembers = project.groupMembers ?? {};
  if (Object.keys(groupMembers).length > 0) return 'selected';
  return 'author';
}

/**
 * Канонические ключи иконок проектов и сессий (единый список для server и UI).
 * Значения — только ключи реестра (загружаемые картинки не поддерживаются).
 */
export const PROJECT_ICON_KEYS = [
  'code',
  'terminal',
  'rocket',
  'flask',
  'gamepad',
  'briefcase',
  'home',
  'globe',
  'leaf',
  'shield',
  'palette',
  'server',
  'phone',
  'database',
  'lightbulb',
  'music',
  'camera',
  'book',
  'heart',
  'folder',
  'chat',
  'cpu',
  'file',
  'file-code',
  'docs',
  'task',
  'todo',
  'bug',
  'robot',
  'brain',
  'git',
  'repo',
  'test',
  'chart',
  'star',
  'image',
  'calendar',
] as const;

export type ProjectIconKey = (typeof PROJECT_ICON_KEYS)[number];

/**
 * Канонические ключи цветов проектов и сессий — 16 цветов палитры темы
 * (`palette.colors[].key` в `a1..a16`; единый список для server и UI).
 */
export const PROJECT_COLOR_KEYS = [
  'a1', 'a2', 'a3', 'a4',
  'a5', 'a6', 'a7', 'a8',
  'a9', 'a10', 'a11', 'a12',
  'a13', 'a14', 'a15', 'a16',
] as const;

export type ProjectColorKey = (typeof PROJECT_COLOR_KEYS)[number];

// --- Plan (ADR-039) ---
export interface PlanColumn {
  id: string;
  name: string;
  order: number;
  wipLimit?: number;
}

export interface PlanDependency {
  projectId?: string;       // пусто = тот же проект
  itemId: string;           // пункт, от которого зависит текущий
  relation: 'blocked_by' | 'blocks' | 'relates_to';
}

export interface PlanItem {
  id: string;
  title: string;
  description?: string;
  columnId: string;         // статус = колонка
  priority: 'high' | 'medium' | 'low';
  order: number;
  dependsOn: PlanDependency[];
  tags?: string[];
  /**
   * Кто создал пункт (userId принципала хода/запроса либо `local`). Ставит
   * сервер при создании; у старых (legacy) пунктов отсутствует. Аддитивное
   * поле — правка/перемещение его не меняют.
   */
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Метаданные авторства инвариантов проекта: кто и когда создал и в последний
 * раз изменил текст инвариантов. Все поля аддитивные: у проектов, записанных
 * до появления меты, она отсутствует (а внутри неё — `createdAt`/`createdBy`).
 */
export interface ProjectInvariantsMeta {
  /** Кто впервые записал инварианты (`userId` либо `local`). */
  createdBy?: string;
  /** Когда инварианты записаны впервые (ISO). */
  createdAt?: string;
  /** Кто последним изменил текст инвариантов. */
  updatedBy?: string;
  /** Когда текст инвариантов изменён в последний раз (ISO). */
  updatedAt?: string;
}

export interface ProjectPlan {
  version: number;
  updatedAt: string;
  columns: PlanColumn[];
  items: PlanItem[];
}

/**
 * PROP-154 (Ф1): попытка мутации архивного проекта (read-only).
 *
 * Единый класс для всех реализаций `ProjectRepository` (file/PG/memory):
 * `mutate` бросает его до вызова мутатора (шов хранения — защита путей вне
 * HTTP-guard'а: тулы, будущие контуры). HTTP-фабрика маппит в 409
 * `PROJECT_ARCHIVED`. Не путать с `SESSION_ARCHIVED` (свой guard у сессий).
 */
export class ProjectArchivedError extends Error {
  constructor(readonly projectId: string) {
    super(`Project ${projectId} is archived — changes are forbidden`);
    this.name = 'ProjectArchivedError';
  }
}
