import { z } from 'zod';
import {
  MessageRole,
  GlobalRole,
  ProjectRole,
  StatusMessageType,
  PROJECT_ICON_KEYS,
  PROJECT_COLOR_KEYS,
  isKnownScope,
  isWebhookEventPattern,
  ANALYTICS_FAMILIES,
  ANALYTICS_DIMENSIONS,
  ANALYTICS_EXPORT_FORMATS,
  STEER_MODES,
  DEFAULT_STEER_MODE,
  EFFORT_LEVELS,
  REASONING_LEVELS,
  SESSION_MODES,
  SSH_KEY_USAGES,
  MAX_SSH_ALLOW_HOSTS,
  MAX_SSH_ALLOW_PORTS,
  isValidHostRule,
  HOST_RULE_FORMAT_HINT,
  MARKDOWN_LIMITS,
  TODO_STATUSES,
  TODO_PRIORITIES,
  VAULT_SECRET_DESCRIPTION_MAX,
  VAULT_SECRET_KINDS,
  VAULT_SECRET_SCOPES,
  VAULT_SECRET_VALUE_MAX,
  VAULT_KV_KEY_PATTERN,
  VAULT_KV_MAX_KEYS,
  CURRENCIES,
  BUDGET_PERIODS,
  BUDGET_MODES,
  MAX_BUDGET_RECORDS,
  MAX_BUDGET_BYPASS_ROLES,
} from '../types/index.js';
import type { GitRepoConfig, ProjectIconKey, ProjectColorKey, SessionParticipantRole } from '../types/index.js';
import { normalizeProjectAccessRole } from '../types/project-access.js';
import { ToolCapability } from '../types/tools.js';

/**
 * Экземпляр zod, которым построены **все** схемы этого пакета.
 *
 * В zod 4 `extendZodWithOpenApi` навешивает `.openapi()` на прототип
 * **конкретного** экземпляра модуля (а не глобально). Потребителю, который
 * расширяет zod (публичный OpenAPI в core), нужно расширять ровно тот экземпляр,
 * которым созданы shared-схемы, — иначе у них не будет `.openapi()`.
 */
export { z as sharedZod };

export const messageRoleSchema = z.nativeEnum(MessageRole);
export const globalRoleSchema = z.nativeEnum(GlobalRole);
export const projectRoleSchema = z.nativeEnum(ProjectRole);
export const statusMessageTypeSchema = z.nativeEnum(StatusMessageType);

/** Zod-схемы канонических ключей иконок/цветов (единые для project и session). */
export const projectIconKeySchema = z.enum(PROJECT_ICON_KEYS);
export const projectColorKeySchema = z.enum(PROJECT_COLOR_KEYS);

/**
 * PROP-133: роль доступа к проекту (входной контракт записи состояния
 * доступа). Неизвестная роль → `400 VALIDATION_ERROR` (fail-closed).
 */
export const projectAccessRoleSchema = z.enum(['owner', 'editor', 'viewer']);

/**
 * PROP-133 §3.1: роль режима «всем пользователям» (`everyone_role`).
 *
 * Только `viewer`/`editor`: роль `owner` всем пользователям не выдаётся
 * (эскалация прав) — роут режет такое значение `400 VALIDATION_ERROR`,
 * значит и схема его не принимает (контракт схемы и роута совпадает).
 */
export const projectEveryoneRoleSchema = z.enum(['viewer', 'editor']);

/**
 * PROP-133: производное состояние видимости проекта — **только чтение/DTO**
 * (во входные схемы не входит: значение выводится из состояния списка доступа).
 */
export const projectVisibilitySchema = z.enum(['author', 'selected', 'all']);

/** PROP-133: карта грантов (субъект → роль). */
export const projectMembersSchema = z.record(z.string().min(1), projectAccessRoleSchema);

/** true, если значение — канонический ключ иконки (для записи и чтения). */
export function isProjectIconKey(value: unknown): value is ProjectIconKey {
  return typeof value === 'string' && (PROJECT_ICON_KEYS as readonly string[]).includes(value);
}

/** true, если значение — канонический ключ цвета (без алиасов; для записи и чтения). */
export function isProjectColorKey(value: unknown): value is ProjectColorKey {
  return typeof value === 'string' && (PROJECT_COLOR_KEYS as readonly string[]).includes(value);
}

/**
 * Нормализация иконки при ЧТЕНИИ. Канонический ключ → как есть; всё прочее
 * (эмодзи/произвольные строки) → `undefined`.
 */
export function normalizeIconKey(value: unknown): ProjectIconKey | undefined {
  return isProjectIconKey(value) ? value : undefined;
}

/**
 * Нормализация цвета при ЧТЕНИИ: канонический ключ палитры → как есть; всё
 * прочее (включая legacy-алиасы) → `undefined`.
 */
export function normalizeColorKey(value: unknown): ProjectColorKey | undefined {
  return isProjectColorKey(value) ? value : undefined;
}

/**
 * ADR-106 Ф4: нормализация роли участника сессии. Каноническая роль → как
 * есть; всё прочее — **fail-closed** (`viewer`, только чтение).
 *
 * Канонический нормализатор — `normalizeProjectAccessRole` (PROP-133 §1): один
 * источник истины для ролей проекта и участников сессии.
 */
export function normalizeSessionParticipantRole(value: unknown): SessionParticipantRole {
  return normalizeProjectAccessRole(value);
}

export const tokenUsageSchema = z.object({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
});

/**
 * Снять у поля патча дефолт (`ZodDefault`/`ZodPrefault`), сохранив валидацию.
 *
 * zod 4 подставляет дефолт даже под `.optional()` (дефолт делает вход
 * опциональным и применяется к `undefined`), поэтому «снять» его можно только
 * развернув обёртку (`unwrap` есть у обоих типов). Пустое значение без обёртки —
 * как есть.
 */
function withoutDefault(field: z.ZodTypeAny): z.ZodTypeAny {
  const type = (field as unknown as { _zod?: { def?: { type?: string } } })._zod?.def?.type;
  if (type !== 'default' && type !== 'prefault') return field;
  const unwrap = (field as unknown as { unwrap?: () => z.ZodTypeAny }).unwrap;
  return typeof unwrap === 'function' ? withoutDefault(unwrap.call(field)) : field;
}

/**
 * Патч-схема объекта: как `.partial()`, но **без дефолтов**.
 *
 * Для PATCH отсутствующий ключ означает «не менять», а `.partial()` в zod 4
 * протекает дефолтами: `pluginsConfigSchema.partial().parse({})` возвращает
 * объект со всеми значениями по умолчанию, и частичный патч затирает чужие
 * настройки. Поэтому поля берутся из `shape`, у каждого снимается дефолт и
 * навешивается `.optional()`. Набор ключей и правила валидации остаются из
 * исходной схемы (единственный источник правды). `.strict()` вызывается
 * потребителем, если нужен отказ на неизвестный ключ.
 */
export function patchObjectSchema<S extends z.ZodRawShape>(
  schema: z.ZodObject<S>,
): z.ZodObject<{ [K in keyof S]: z.ZodOptional<S[K]> }> {
  const patchShape: Record<string, z.ZodTypeAny> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    patchShape[key] = withoutDefault(field as z.ZodTypeAny).optional();
  }
  return z.object(patchShape) as unknown as z.ZodObject<{ [K in keyof S]: z.ZodOptional<S[K]> }>;
}

/**
 * Instance-wide дефолты оптимизации контекста для новых сессий
 * (`context.defaults`, runtime-override — `/api/v2/settings/context-defaults`).
 * Дефолты совпадают с прежними литералами `SessionManager.createSession`.
 */
export const contextDefaultsSchema = z.object({
  // `sticky_notes` — legacy-значение сессий, в дефолтах и UI не предлагается:
  // заметки работают независимо от стратегии оптимизации.
  contextOptimization: z.enum(['none', 'sliding_window', 'summarization', 'compaction']).default('compaction'),
  summarizationEnabled: z.boolean().default(true),
  summarizationTriggerMode: z.enum(['messages', 'tokens']).default('messages'),
  summarizeAfterN: z.number().int().min(1).default(10),
  summarizeTokenThreshold: z.number().int().min(1).max(100).default(50),
  /** @deprecated Новый движок сжатия не использует head/tail (см. `summarizationKeepTokens`). */
  summarizationHeadMessages: z.number().int().min(1).default(2),
  /** @deprecated См. `summarizationHeadMessages`. */
  summarizationTailMessages: z.number().int().min(1).default(3),
  summarizationKeepTokens: z.number().int().min(0).default(5000),
  compactionKeepTokens: z.number().int().min(0).default(15000),
  compactionTokenThreshold: z.number().int().min(1).max(100).default(85),
  slidingWindowMode: z.enum(['messages', 'tokens']).default('messages'),
  slidingWindowMessageLimit: z.number().int().min(1).default(10),
  slidingWindowTokenThreshold: z.number().int().min(1).max(100).default(80),
});

/**
 * Instance-wide лимиты заметок сессии (`context.stickyNotes`): ограничения
 * инстанса (не дефолты сессии), runtime-override — `/api/v2/settings/sticky-notes`.
 */
export const stickyNotesLimitsSchema = z.object({
  maxCount: z.number().int().min(1).max(1000).default(50),
  maxChars: z.number().int().min(1).max(100000).default(2000),
});

/**
 * Дефолтные лимиты проектных инструкций инстанса: кап chain-файла,
 * lazy-подкаталогов и жёсткий лимит суммарного объёма (он же порог баннера).
 */
export const instructionsLimitsSchema = z.object({
  maxChars: z.number().int().min(1000).max(500000).default(10000),
  lazyMaxChars: z.number().int().min(1000).max(200000).default(3000),
  totalMaxChars: z.number().int().min(1000).max(1000000).default(524288),
});

/**
 * Проектное переопределение лимитов инструкций (`PUT /projects/:id/instructions`).
 *
 * Все поля optional: отсутствующее поле значение не меняет; `null` — сброс
 * поля к дефолту инстанса (проектный слой для этого поля снимается).
 *
 * `totalMaxChars` здесь **нет**: это жёсткий лимит суммарного объёма
 * инструкций — настройка инстанса, проект его не перекрывает.
 */
export const projectInstructionsUpdateSchema = z.object({
  maxChars: z.number().int().min(1000).max(500000).nullable().optional(),
  lazyMaxChars: z.number().int().min(1000).max(200000).nullable().optional(),
}).strict();

export const sessionSettingsSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  /**
   * Кто выставил эффективную пару `provider`/`model` (`agent` — агентом с
   * фиксированной моделью, `user` — пользователем). Server-managed: PATCH
   * игнорирует входящее значение.
   */
  modelSource: z.enum(['agent', 'user']).optional(),
  /**
   * Прежняя пользовательская пара, сохранённая при фиксации модели агентом.
   * Server-managed: PATCH игнорирует входящее значение.
   */
  modelBeforeAgent: z.object({
    provider: z.string().optional(),
    model: z.string().optional(),
  }).optional(),
  reasoningLevel: z.enum(REASONING_LEVELS).optional(),
  /**
   * ADR-117: явный тир усилия (effort) — `xhigh`/`max` задаются только так.
   * Невалидное значение → 400 (`VALIDATION_ERROR`), а не тихий игнор.
   */
  effort: z.enum(EFFORT_LEVELS).optional(),
  // Без дефолта: `undefined` = дефолт модели (поле не отправляется провайдеру).
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(0).max(200000).default(0),
  systemPrompt: z.string().optional(),
  debugEnabled: z.boolean().default(true),
  streamEnabled: z.boolean().default(true),
  agentRole: z.string().optional(),
  /**
   * PROP-135 Ф4a: имя профиля исполнения сессии (`execution.remote.profiles`).
   * Порт тулов сессии выбирает роутер по этому имени; не задан — профиль по
   * умолчанию (`execution.remote.defaultProfile`).
   */
  executorProfile: z.string().optional(),
  /**
   * PROP-135 (браузерный контур): профиль браузерного пула сессии. Пустая
   * строка — явный сброс (наследование агент→проект→инстанс).
   */
  browserProfile: z.string().optional(),
  // ADR-071 §2.4: сессионный скоуп MCP (явно включённые / opt-out).
  mcpServers: z.array(z.string()).optional(),
  mcpDisabledServers: z.array(z.string()).optional(),
  contextOptimization: z.enum(['none', 'sliding_window', 'summarization', 'compaction', 'sticky_notes']).default('none'),
  slidingWindowMode: z.enum(['messages', 'tokens']).default('messages'),
  slidingWindowMessageLimit: z.number().int().min(1).default(10),
  slidingWindowTokenThreshold: z.number().int().min(10).max(100).default(80),
  summarizationEnabled: z.boolean().default(false),
  summarizationTriggerMode: z.enum(['messages', 'tokens']).default('messages'),
  summarizeAfterN: z.number().int().min(1).default(10),
  summarizeTokenThreshold: z.number().int().min(10).max(100).default(50),
  /** @deprecated Новый движок сжатия не использует head/tail (см. `summarizationKeepTokens`). */
  summarizationHeadMessages: z.number().int().min(1).default(2),
  /** @deprecated См. `summarizationHeadMessages`. */
  summarizationTailMessages: z.number().int().min(1).default(3),
  summarizationKeepTokens: z.number().int().min(0).default(5000),
  compactionKeepTokens: z.number().int().min(0).default(15000),
  compactionTokenThreshold: z.number().int().min(1).max(100).default(85),
  showInterview: z.boolean().default(true),
  websocketEnabled: z.boolean().default(true),
  language: z.string().optional(),
  // === Plan/Act (ADR-025) ===
  planMode: z.enum(['auto', 'strict', 'off']).optional(),
  // === Скиллы (ADR-126 §11) ===
  skills: z.array(z.string()).optional(),
  skillsDisabled: z.array(z.string()).optional(),
  // === Микро-слой (ADR-035/ADR-084) ===
  /** ADR-084: per-session гейт decision-уровня микро-каскада (undefined → config.decision.enabled). */
  decisionFirst: z.boolean().optional(),
  /**
   * ADR-029: метаданные сессионных allow-правил (автор/время выдачи).
   * Server-managed, аддитивное поле — не режется схемой настроек.
   */
  permissionRuleMeta: z.array(z.object({
    tool: z.string(),
    pattern: z.string().optional(),
    by: z.string().optional(),
    at: z.string(),
  })).optional(),
});

export const sessionCreateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  title: z.string().min(1).max(200).optional(),
  icon: projectIconKeySchema.optional().nullable(),
  color: projectColorKeySchema.optional().nullable(),
  projectId: z.string().optional(),
  settings: sessionSettingsSchema.optional(),
});

export const sessionUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  icon: projectIconKeySchema.optional().nullable(),
  color: projectColorKeySchema.optional().nullable(),
  projectId: z.string().optional(),
  // passthrough: настройки сессии содержат поля вне sessionSettingsSchema
  // (mcpServers, routing*, microFirst, embedding*, permission, mcpToolSettings, llmGateway),
  // их нельзя терять при PATCH — известные поля валидируются, неизвестные пропускаются.
  // `patchObjectSchema` (а не `.partial()`): отсутствующий ключ не должен получать
  // дефолт из схемы — иначе PATCH сбрасывает настройки, которые не передавали.
  settings: patchObjectSchema(sessionSettingsSchema).passthrough().optional(),
});

/**
 * ADR-076: запись реестра git-репозиториев. `path` обязателен, остальные поля
 * опциональны; старые формы (`string` / `{ path }`) принимаются через
 * `normalizeGitRepoConfig` и union в `repos`.
 */
export const gitRepoConfigSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  url: z.string().optional(),
  type: z.enum(['https', 'ssh']).optional(),
  path: z.string().min(1),
  defaultBranch: z.string().optional(),
  sshKeyId: z.string().optional(),
  lastFetch: z.string().optional(),
});

/**
 * ADR-076: нормализация legacy-значения `repos` к `GitRepoConfig`.
 * `string` → `{ path }`; объект → прогон через `gitRepoConfigSchema`
 * (невалидный → `null`). Всё прочее → `null`.
 */
export function normalizeGitRepoConfig(raw: unknown): GitRepoConfig | null {
  if (typeof raw === 'string') {
    return raw.length > 0 ? { path: raw } : null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const parsed = gitRepoConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }
  return null;
}

export const projectCreateSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().default(''),
  icon: projectIconKeySchema.optional().nullable(),
  color: projectColorKeySchema.optional().nullable(),
  workspace: z.string().optional(),
  repos: z.array(z.union([z.string(), gitRepoConfigSchema])).optional(),
  // PROP-133 §3.1: состояние списка доступа. `everyone_role: null` — проект
  // не опубликован; `visibility` во вход не принимается (производная величина).
  members: projectMembersSchema.optional(),
  group_members: projectMembersSchema.optional(),
  everyone_role: z.union([projectEveryoneRoleSchema, z.null()]).optional(),
});

/**
 * Пара «провайдер/модель» в настройках проекта (`llm.defaultModel`/
 * `llm.allowedModels`): обе половины обязательны — половина пары не имеет
 * смысла (резолв шёл бы по каталогу вопреки выбору пользователя).
 */
export const projectLlmPairSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});

/**
 * Дефолтный агент/модель проекта и allowlist агентов/моделей (п.13).
 *
 * Семантика сброса — как у `executor`: `null` у `defaultAgent`/`defaultModel`
 * снимает дефолт, `[]`/`null` у списков означает «ограничения нет»; отсутствие
 * поля (`undefined`) — значение не меняется. Существование агента/пары в
 * каталоге и доступность модели по ACL проверяет роут (`400 VALIDATION_ERROR`).
 *
 * Новые умолчания новых сессий (`defaultReasoningLevel`/`defaultMode`):
 * значения из `REASONING_LEVELS`/`SESSION_MODES`, `null` снимает дефолт,
 * неизвестное значение → ошибка схемы (`400 VALIDATION_ERROR`).
 */
export const projectLlmUpdateSchema = z.object({
  defaultAgent: z.string().nullable().optional(),
  defaultModel: projectLlmPairSchema.nullable().optional(),
  allowedAgents: z.array(z.string()).nullable().optional(),
  allowedModels: z.array(projectLlmPairSchema).nullable().optional(),
  /** Уровень размышлений по умолчанию новых сессий проекта. */
  defaultReasoningLevel: z.enum(REASONING_LEVELS).nullable().optional(),
  /** Режим сессии по умолчанию новых сессий проекта (`plan`/`act`/`yolo`). */
  defaultMode: z.enum(SESSION_MODES).nullable().optional(),
});

/**
 * ADR-160: проектная политика памяти (`provider`).
 *
 * `undefined` — значение не меняется; `null` — выбор сброшен (пустая строка
 * нормализуется в `null` на роуте). Существование провайдера на инстансе не
 * проверяется на роуте (висячее имя — `missing` в UI, не 400).
 */
export const projectMemoryUpdateSchema = z
  .object({
    provider: z.string().min(1).nullable().optional(),
  })
  // ADR-160 (Q7): поле `enabled` удалено — старый клиент получает 400, а не
  // молчаливое игнорирование (`.strict()` вместо тихого `strip`).
  .strict();

/**
 * PROP-135 Ф6a: профиль исполнения проекта (`PUT /api/v2/projects/:id`).
 *
 * `profile`/`allowedProfiles` — `null`/`''` сбрасывают значение (потолок не
 * задан), `[]` — «профилей нет» (ADR-135, аддендум: пустой список = ничего не
 * разрешено). Существование профиля в `execution.remote.profiles` и его
 * вхождение в список разрешённых проверяет роут (если каталог ему доступен).
 */
export const projectExecutorUpdateSchema = z.object({
  profile: z.string().nullable().optional(),
  allowedProfiles: z.array(z.string()).nullable().optional(),
  /** PROP-135 (браузерный контур): профиль браузерного пула проекта. */
  browserProfile: z.string().nullable().optional(),
  /** PROP-135 (браузерный контур): потолок браузерных профилей проекта. */
  allowedBrowserProfiles: z.array(z.string()).nullable().optional(),
});

export const projectUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().optional(),
  currentTask: z.string().optional(),
  invariants: z.string().optional(),
  icon: projectIconKeySchema.optional().nullable(),
  color: projectColorKeySchema.optional().nullable(),
  workspace: z.string().optional(),
  repos: z.array(z.union([z.string(), gitRepoConfigSchema])).optional(),
  memory: projectMemoryUpdateSchema.optional(),
  executor: projectExecutorUpdateSchema.optional(),
  /** п.13: дефолтный агент/модель проекта и allowlist (см. `projectLlmUpdateSchema`). */
  llm: projectLlmUpdateSchema.optional(),
  // PROP-133 §3.1: состояние списка доступа (см. `projectCreateSchema`).
  members: projectMembersSchema.optional(),
  group_members: projectMembersSchema.optional(),
  everyone_role: z.union([projectEveryoneRoleSchema, z.null()]).optional(),
});

/**
 * ADR-140 Ф3: тело передачи владения проектом
 * (`POST /api/v2/projects/:id/transfer`).
 *
 * `user_id` — id нового владельца (обязателен, непустая строка). Тело
 * **strict**: лишнее поле — ошибка валидации, а не молчаливое игнорирование
 * (опечатка в теле иначе «передала бы владение не туда»).
 */
export const projectTransferSchema = z.object({ user_id: z.string().min(1) }).strict();

/**
 * PROP-124: правило хоста в политике SSH-ключа.
 *
 * Семантика — общая с ADR-099 (`matchTlsHostPattern`/`isValidHostRule`):
 * точный hostname, `*.suffix` (только поддомены), IP-литерал или CIDR.
 * Одиночный `*` («любой хост») недопустим — fail-closed.
 */
const sshHostRuleSchema = z
  .string()
  .max(253)
  .refine((value) => isValidHostRule(value), {
    message: `невалидный шаблон хоста: ${HOST_RULE_FORMAT_HINT}`,
  });

/**
 * ADR-076: тело создания SSH-ключа (`POST /api/v2/ssh-keys`).
 *
 * PROP-124: дополнительно принимает `usages` (`git`/`ssh`), `allowHosts`
 * (правила хостов) и `allowPorts` (порты 1..65535) — политику ключа для
 * режима инстанса `tools`.
 */
export const sshKeyCreateSchema = z.object({
  name: z.string().min(1).max(200),
  type: z.string().optional(),
  privateKey: z.string().min(1),
  passphrase: z.string().optional(),
  agentIds: z.array(z.string()).optional(),
  /**
   * PROP-124: способы использования ключа (`git`/`ssh`).
   *
   * Пустой список **недопустим**: ключ без назначения бесполезен (не годится
   * ни для git, ни для ssh) — это тихая ловушка, в которой можно застрять,
   * сняв оба флажка. Если поле передано — в нём должно быть хотя бы одно
   * значение (`400 VALIDATION_ERROR`).
   */
  usages: z
    .array(z.enum(SSH_KEY_USAGES))
    .min(1, {
      message: `usages: нужен хотя бы один способ использования (${SSH_KEY_USAGES.join('|')})`,
    })
    .optional(),
  /** PROP-124: правила хостов (режим `tools`); лимит — `MAX_SSH_ALLOW_HOSTS`. */
  allowHosts: z.array(sshHostRuleSchema).max(MAX_SSH_ALLOW_HOSTS).optional(),
  /** PROP-124: порты (режим `tools`); лимит — `MAX_SSH_ALLOW_PORTS`. */
  allowPorts: z.array(z.number().int().min(1).max(65535)).max(MAX_SSH_ALLOW_PORTS).optional(),
});

/** ADR-076: тело обновления SSH-ключа (без id/createdAt). */
export const sshKeyUpdateSchema = sshKeyCreateSchema.partial();

/**
 * ADR-071 §2.4: проектный скоуп MCP (ссылки на реестр по имени).
 * PUT-семантика: `undefined` ≠ `[]` — отсутствующее поле сохраняет текущее
 * значение, поэтому `.default([])` здесь недопустим.
 */
export const projectMcpUpdateSchema = z.object({
  enabled: z.array(z.string()).optional(),
  defaultOn: z.array(z.string()).optional(),
});

/**
 * ADR-075: тело `PUT /api/v2/settings/workspace-policy` — политика для
 * абсолютного workspace вне `workspacesRoot`.
 */
export const workspacePolicySchema = z.object({
  outsideRoot: z.enum(['confirm', 'deny']),
});

export type WorkspacePolicyRequest = z.infer<typeof workspacePolicySchema>;

export const promptRequestSchema = z.object({
  messageId: z.string().optional(),
  content: z.string().min(1),
  stream: z.boolean().default(true),
  model: z.string().optional(),
  provider: z.string().optional(),
  agent: z.string().optional(),
  system: z.string().optional(),
  /**
   * ADR-104: режим отправки. `queue` (по умолчанию) — прежнее поведение;
   * `steer` — инъекция в активный ход без прерывания генерации;
   * `interrupt` — прерывание текущей генерации с продолжением хода.
   */
  mode: z.enum(STEER_MODES).default(DEFAULT_STEER_MODE),
  /**
   * ADR-115: пути объектов вложений в blob-хранилище (`attachments/<sha2>/<sha256>`),
   * полученные из `POST /sessions/:id/attachments`. Аддитивное поле: без него
   * поведение промпта прежнее. Порядок частей сообщения — текст, затем вложения.
   */
  attachments: z.array(z.string().min(1)).max(50).optional(),
  /**
   * Решение пользователя «отправить вопреки превышению контекстного окна».
   *
   * Аддитивное поле: по умолчанию (`false`/нет) приём сообщения отвечает
   * `409 CONTEXT_WINDOW_EXCEEDED`, если оценка промпта не влезает в окно
   * модели из каталога. С `true` ход принимается, но **без авторетраев**
   * (первый сбой терминален, «Повторить» не предлагается).
   */
  allowOverContext: z.boolean().optional(),
});

export const spaLoginSchema = z.object({
  apiKey: z.string().min(1),
  username: z.string().optional(),
});

// --- File System schemas ---
export const fsListQuerySchema = z.object({
  project_id: z.string().min(1),
  path: z.string().default(''),
  maxDepth: z.coerce.number().int().min(1).max(10).optional(),
  includeHidden: z.coerce.boolean().optional(),
});

export const fsReadQuerySchema = z.object({
  project_id: z.string().min(1),
  path: z.string().min(1),
});

export const fsWriteBodySchema = z.object({
  projectId: z.string().min(1),
  path: z.string().min(1),
  content: z.string(),
});

export const fsDeleteQuerySchema = z.object({
  project_id: z.string().min(1),
  path: z.string().min(1),
});

export const fsMkdirBodySchema = z.object({
  projectId: z.string().min(1),
  path: z.string().min(1),
});

export const fsDownloadQuerySchema = z.object({
  project_id: z.string().min(1),
  path: z.string().min(1),
});

/**
 * ADR-075: запрос навигации по корню workspace (`GET /fs/workspace-root/browse`,
 * `GET /fs/workspace-root`). `includeHidden` принимает строковые `true`/`false`
 * (query-параметры) — `z.coerce.boolean()` не подходит, т.к. `'false'` → `true`.
 */
export const fsWorkspaceBrowseQuerySchema = z.object({
  path: z.string().default(''),
  includeHidden: z
    .preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean().optional())
    .default(false),
});

/** ADR-075: тело `POST /fs/workspace-root/mkdir` — создание каталога в корне workspace. */
export const fsWorkspaceMkdirBodySchema = z.object({
  path: z.string().min(1),
  /** `confirm`-политика: явное подтверждение создания каталога вне `workspacesRoot`. */
  confirmOutsideRoot: z.boolean().optional(),
});

// --- Git schemas ---
export const gitScanBodySchema = z.object({
  projectId: z.string().min(1),
});

export const gitInitBodySchema = z.object({
  projectId: z.string().min(1),
  path: z.string(),
  defaultBranch: z.string().optional(),
  name: z.string().optional(),
  sshKeyId: z.string().optional(),
});

export const gitCloneBodySchema = z.object({
  projectId: z.string().min(1),
  url: z.string().min(1),
  path: z.string().optional(),
  branch: z.string().optional(),
  name: z.string().optional(),
  sshKeyId: z.string().optional(),
});

/**
 * ADR-076: тело `POST /api/v2/git/repos/register` — upsert записи реестра
 * (идемпотентно по `path`). Используется UI для добавления уже существующего
 * локально репозитория.
 */
export const gitReposRegisterBodySchema = z.object({
  projectId: z.string().min(1),
  path: z.string().min(1),
  name: z.string().optional(),
  url: z.string().optional(),
  type: z.enum(['https', 'ssh']).optional(),
  defaultBranch: z.string().optional(),
  sshKeyId: z.string().optional(),
});

/**
 * ADR-076: тело `POST /api/v2/git/repos/remove` — удаление записи реестра;
 * обязателен `id` либо `path`. `deleteLocal` — удалить каталог репозитория.
 */
export const gitReposRemoveBodySchema = z
  .object({
    projectId: z.string().min(1),
    id: z.string().optional(),
    path: z.string().optional(),
    deleteLocal: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.id || v.path), { message: 'Требуется id или path' });

/** ADR-076: тело `POST /api/v2/git/repos/fetch` — обязателен `id` либо `path`. */
export const gitReposFetchBodySchema = z
  .object({
    projectId: z.string().min(1),
    id: z.string().optional(),
    path: z.string().optional(),
  })
  .refine((v) => Boolean(v.id || v.path), { message: 'Требуется id или path' });

export const gitLogQuerySchema = z.object({
  project_id: z.string().min(1),
  repo_path: z.string().default(''),
  max_count: z.coerce.number().int().min(1).max(100).optional(),
});

export const gitCommitQuerySchema = z.object({
  project_id: z.string().min(1),
  repo_path: z.string().default(''),
  hash: z.string().min(1),
});

/** ADR-076 (этап 1): `GET /git/status` — состояние рабочего дерева репозитория(ев). */
export const gitStatusQuerySchema = z.object({
  project_id: z.string().min(1),
  repo_path: z.string().default(''),
});

/**
 * ADR-076 (этап 1): `GET /git/diff` — diff рабочего дерева.
 *
 * `staged` принимает строковые `true`/`false` (query-параметры): `z.coerce.boolean()`
 * не подходит — `'false'` превратился бы в `true` (та же ловушка, что у
 * `fsWorkspaceBrowseQuerySchema`).
 */
export const gitDiffQuerySchema = z.object({
  project_id: z.string().min(1),
  repo_path: z.string().default(''),
  path: z.string().min(1).optional(),
  staged: z
    .preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean())
    .default(false),
  context: z.coerce.number().int().min(0).max(10).default(3),
});

const toolCapabilityValues = Object.values(ToolCapability) as [string, ...string[]];

/**
 * ADR-071 §2.6: фабрика схемы `tools.disabled` (единый источник значений
 * на базе `ToolCapability`).
 *
 * - `strictCapabilities: true` (API, `PUT /settings/tools-disabled`) — закрытый
 *   набор capability: опечатка отклоняется, а не молча ничего не отключает;
 * - `strictCapabilities: false` (config.yaml) — permissive: значения — строки
 *   (конфиг может опережать версию ядра).
 */
export function createToolsDisabledSchema(strictCapabilities: boolean) {
  return z.object({
    capabilities: (strictCapabilities
      ? z.array(z.enum(toolCapabilityValues))
      : z.array(z.string())
    ).default([]),
    tools: (strictCapabilities
      ? z.array(z.string().min(1))
      : z.array(z.string())
    ).default([]),
  });
}

/**
 * ADR-071 §2.6: тело `PUT /api/v2/settings/tools-disabled`. Неизвестная
 * capability — ошибка (закрытый набор: опечатка молча ничего не отключит).
 * Имена инструментов принимаются как строки (реестр динамический — MCP-тулы
 * регистрируются лениво); непустые.
 */
export const toolsDisabledSchema = createToolsDisabledSchema(true);

/**
 * ADR-071 §2.4: базовый контракт MCP-скоупа сессии (ссылки на реестр по имени).
 * `undefined` ≠ `[]`: отсутствующее поле сохраняет текущее значение.
 */
export const sessionMcpScopeSchema = z
  .object({
    mcpServers: z.array(z.string()).optional(),
    mcpDisabledServers: z.array(z.string()).optional(),
  })
  .refine(
    (v) => v.mcpServers !== undefined || v.mcpDisabledServers !== undefined,
    { message: 'Требуется mcpServers или mcpDisabledServers' },
  );

/**
 * ADR-071 §2.4: тело `PUT /api/v2/sessions/:id/mcp`: точечный toggle
 * (`{ name, enabled }`, в т.ч. opt-out системного сервера) или полная/частичная
 * замена (`{ mcpServers?, mcpDisabledServers? }`).
 */
export const sessionMcpUpdateSchema = z
  .object({
    name: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    mcpServers: z.array(z.string()).optional(),
    mcpDisabledServers: z.array(z.string()).optional(),
  })
  .refine(
    (v) => v.name !== undefined
      || v.mcpServers !== undefined
      || v.mcpDisabledServers !== undefined,
    { message: 'Требуется name, mcpServers или mcpDisabledServers' },
  );

export type SessionMcpScopeRequest = z.infer<typeof sessionMcpScopeSchema>;
export type SessionMcpUpdateRequest = z.infer<typeof sessionMcpUpdateSchema>;
export type ProjectMcpUpdateRequest = z.infer<typeof projectMcpUpdateSchema>;
export type SessionCreateRequest = z.infer<typeof sessionCreateSchema>;
export type SessionUpdateRequest = z.infer<typeof sessionUpdateSchema>;
export type ProjectCreateRequest = z.infer<typeof projectCreateSchema>;
export type ProjectUpdateRequest = z.infer<typeof projectUpdateSchema>;
export type SSHKeyCreateRequest = z.infer<typeof sshKeyCreateSchema>;
export type SSHKeyUpdateRequest = z.infer<typeof sshKeyUpdateSchema>;
export type PromptRequest = z.infer<typeof promptRequestSchema>;
/**
 * Форма ВХОДА схемы промпта: поля с серверным `default` (`stream`, `mode`)
 * необязательны — сервер подставит значение. Для тела запроса SDK.
 */
export type PromptRequestInput = z.input<typeof promptRequestSchema>;
export type SpaLoginRequest = z.infer<typeof spaLoginSchema>;
export type FsListQuery = z.infer<typeof fsListQuerySchema>;
export type FsReadQuery = z.infer<typeof fsReadQuerySchema>;
export type FsWriteBody = z.infer<typeof fsWriteBodySchema>;
export type FsDeleteQuery = z.infer<typeof fsDeleteQuerySchema>;
export type FsMkdirBody = z.infer<typeof fsMkdirBodySchema>;
export type FsDownloadQuery = z.infer<typeof fsDownloadQuerySchema>;
export type FsWorkspaceBrowseQuery = z.infer<typeof fsWorkspaceBrowseQuerySchema>;
export type FsWorkspaceMkdirBody = z.infer<typeof fsWorkspaceMkdirBodySchema>;
export type GitScanBody = z.infer<typeof gitScanBodySchema>;
export type GitInitBody = z.infer<typeof gitInitBodySchema>;
export type GitCloneBody = z.infer<typeof gitCloneBodySchema>;
export type GitReposRegisterBody = z.infer<typeof gitReposRegisterBodySchema>;
export type GitReposRemoveBody = z.infer<typeof gitReposRemoveBodySchema>;
export type GitReposFetchBody = z.infer<typeof gitReposFetchBodySchema>;
export type GitLogQuery = z.infer<typeof gitLogQuerySchema>;
export type GitCommitQuery = z.infer<typeof gitCommitQuerySchema>;
export type GitStatusQuery = z.infer<typeof gitStatusQuerySchema>;
export type GitDiffQuery = z.infer<typeof gitDiffQuerySchema>;

// --- Скиллы (ADR-126) ---

/** ADR-126 §13: имя скилла — 1–64, `^[a-z0-9]+(-[a-z0-9]+)*$`. */
export const SKILL_NAME_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SKILL_NAME_MIN = 1;
export const SKILL_NAME_MAX = 64;
/** ADR-126 §13: длина `description`. */
export const SKILL_DESCRIPTION_MIN = 1;
export const SKILL_DESCRIPTION_MAX = 1024;

export const skillNameSchema = z
  .string()
  .min(SKILL_NAME_MIN)
  .max(SKILL_NAME_MAX)
  .regex(SKILL_NAME_REGEX, 'имя скилла: строчные латинские буквы/цифры, разделитель — дефис');

export const skillCreateSchema = z.object({
  name: skillNameSchema,
  description: z.string().min(SKILL_DESCRIPTION_MIN).max(SKILL_DESCRIPTION_MAX),
  /** Тело Markdown (без frontmatter). */
  body: z.string().optional(),
  /** Дополнительные supporting-файлы (относительный путь → содержимое). */
  files: z.record(z.string().min(1), z.string()).optional(),
});

export const skillUpdateSchema = z
  .object({
    description: z.string().min(SKILL_DESCRIPTION_MIN).max(SKILL_DESCRIPTION_MAX).optional(),
    body: z.string().optional(),
    /** Толерантный контейнер (неизвестные ключи сохраняются). */
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (v) => v.description !== undefined || v.body !== undefined || v.metadata !== undefined,
    { message: 'Требуется description, body или metadata' },
  );

export const skillFileWriteSchema = z.object({
  content: z.string(),
});

/**
 * ADR-126 §11: per-session enable/disable скиллов (по образцу MCP-скоупа).
 * `undefined` ≠ `[]`: отсутствующее поле сохраняет текущее значение.
 */
export const skillSessionOverrideSchema = z.object({
  skills: z.array(z.string()).optional(),
  skillsDisabled: z.array(z.string()).optional(),
});

export type SkillCreateRequest = z.infer<typeof skillCreateSchema>;
export type SkillUpdateRequest = z.infer<typeof skillUpdateSchema>;
export type SkillFileWriteRequest = z.infer<typeof skillFileWriteSchema>;
export type SkillSessionOverrideRequest = z.infer<typeof skillSessionOverrideSchema>;

// --- Slash-команды и bundles (ADR-126 §1) ---

/** ADR-126 §14: тело `POST/PATCH /api/v2/skill-bundles` (YAML-группа скиллов). */
export const skillBundleSchema = z.object({
  name: skillNameSchema,
  description: z.string().min(SKILL_DESCRIPTION_MIN).max(SKILL_DESCRIPTION_MAX),
  skills: z.array(skillNameSchema).min(1),
  instruction: z.string().optional(),
});

export type SkillBundleRequest = z.infer<typeof skillBundleSchema>;

/** ADR-126 §15: тело `PUT /api/v2/settings/skills-disabled` (группы/имена). */
export const skillsDisabledSchema = z.object({
  categories: z.array(z.string()).default([]),
  groups: z.array(z.string()).default([]),
  skills: z.array(z.string()).default([]),
});

export type SkillsDisabledRequest = z.infer<typeof skillsDisabledSchema>;

/**
 * ADR-126 §11: тело `PUT /api/v2/settings/skills` — системные настройки:
 * - `disabled` — hard-gate: скиллы, недоступные НИГДЕ;
 * - `disabledForNewProjects` — сид для НОВЫХ проектов (снимок при создании);
 * - `policy` — политика доступности (строкой, валидируется роутом).
 */
export const skillsSystemSettingsSchema = z.object({
  disabled: skillsDisabledSchema.optional(),
  disabledForNewProjects: skillsDisabledSchema.optional(),
  policy: z.string().optional(),
});

export type SkillsSystemSettingsRequest = z.infer<typeof skillsSystemSettingsSchema>;

/**
 * ADR-126 §11: тело `PUT /api/v2/sessions/:id/skills`: точечный toggle
 * (`{ name, enabled }`) или полная/частичная замена (`{ skills?, skillsDisabled? }`).
 */
export const sessionSkillUpdateSchema = z
  .object({
    name: z.string().min(1).optional(),
    enabled: z.boolean().optional(),
    skills: z.array(z.string()).optional(),
    skillsDisabled: z.array(z.string()).optional(),
  })
  .refine(
    (v) => v.name !== undefined
      || v.skills !== undefined
      || v.skillsDisabled !== undefined,
    { message: 'Требуется name, skills или skillsDisabled' },
  );

/** ADR-126 §11: тело `PUT /api/v2/projects/:id/skills`. */
export const projectSkillUpdateSchema = z.object({
  enabled: z.array(z.string()).optional(),
  defaultOn: z.array(z.string()).optional(),
});

export type SessionSkillUpdateRequest = z.infer<typeof sessionSkillUpdateSchema>;
export type ProjectSkillUpdateRequest = z.infer<typeof projectSkillUpdateSchema>;

// --- Внешние события (ADR-089) ---

/** ADR-089: схема идентичности отправителя внешнего события. */
export const eventIdentitySchema = z.object({
  principalId: z.string().optional(),
  chatKey: z.string().optional(),
  threadKey: z.string().optional(),
  roles: z.array(z.string()).optional(),
});

/**
 * ADR-115 × ADR-089: ссылка на вложение внешнего события.
 *
 * `blobPath` ограничен контуром вложений (`attachments/…`) — через событие нельзя
 * сослаться на произвольный объект blob-хранилища (артефакты, логи, скиллы).
 * `sha256` — 64 hex-символа (content-addressed адрес), `mime`/`size` — непустые.
 */
export const eventAttachmentRefSchema = z.object({
  blobPath: z
    .string()
    .min(1)
    .max(512)
    .regex(/^attachments\/[A-Za-z0-9][A-Za-z0-9._/-]*$/, 'blobPath должен быть внутри attachments/')
    // `attachments/../…` формально проходит regex — сегменты `..` запрещены явно
    // (паритет с `isAttachmentPath` ядра: ссылка не должна выходить из контура).
    .refine((value) => !value.includes('..'), 'blobPath не должен содержать «..»'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 должен быть 64 hex-символа'),
  mime: z.string().min(1).max(255),
  size: z.number().int().positive(),
  name: z.string().min(1).max(200).optional(),
});

/** ADR-089: схема нормализованного внешнего события (`payload` не типизируется). */
export const synthEventSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  type: z.string().min(1),
  payload: z.unknown(),
  identity: eventIdentitySchema.prefault({}),
  dedupKey: z.string().min(1),
  ts: z.string().min(1),
  // ADR-115 × ADR-089: ссылки на вложения (аддитивно).
  attachments: z.array(eventAttachmentRefSchema).optional(),
});

/** ADR-089: режимы доставки `EventBinding` (без `drop`). */
const eventDeliveryModeSchema = z.enum(['bound', 'ephemeral', 'queue']);

/** ADR-089: схема устойчивой привязки внешнего адреса к сессии/шаблону. */
export const eventBindingSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  chatKey: z.string().optional(),
  threadKey: z.string().optional(),
  sessionId: z.string().optional(),
  mode: eventDeliveryModeSchema,
  agentTemplate: z.string().optional(),
  project: z.string().optional(),
});

/** ADR-089: схема запроса создания/привязки сессии — единый funnel. */
export const sessionRequestSchema = z.object({
  initiator: z.enum(['user', 'agent', 'external', 'system']),
  intent: z.enum(['explicit', 'event']),
  projectId: z.string().optional(),
  parentId: z.string().optional(),
  agentTemplate: z.string().optional(),
  mode: eventDeliveryModeSchema.optional(),
  ttl: z.string().optional(),
  title: z.string().optional(),
  icon: projectIconKeySchema.optional(),
  color: projectColorKeySchema.optional(),
  sessionOrigin: z.enum(['user', 'fork', 'subagent']).optional(),
  // Настройки сессии валидируются собственной схемой при создании; здесь —
  // толерантный контейнер, чтобы не дублировать SessionSettings.
  settings: z.unknown().optional(),
  sourceEventId: z.string().optional(),
  dedupKey: z.string().optional(),
});

/**
 * ADR-089: вход приёма внешнего события (`POST /api/v2/events`). `id`/`dedupKey`/`ts`
 * нормализуются `EventIngress`, поэтому здесь опциональны.
 *
 * ADR-115 × ADR-089: `attachments[]` — до 10 ссылок на вложения (жёсткий предел;
 * фактический лимит `attachments.maxFilesPerMessage` проверяет ingress). Если
 * вложения переданы, `dedupKey` **обязателен**: ключ идемпотентности по умолчанию
 * строится из `payload` и для бинарного содержимого нестабилен.
 */
const eventIngestBaseSchema = z.object({
  source: z.string().min(1),
  type: z.string().min(1),
  payload: z.unknown().optional(),
  identity: eventIdentitySchema.optional(),
  dedupKey: z.string().min(1).optional(),
  ts: z.string().optional(),
  attachments: z.array(eventAttachmentRefSchema).max(10).optional(),
});

/**
 * ADR-115 × ADR-089: вложения без явного `dedupKey` — отказ на уровне схемы
 * (`400 VALIDATION_ERROR`), иначе дедуп-ключ зависел бы от содержимого вложений.
 */
function requireDedupKeyForAttachments(
  value: { attachments?: unknown[]; dedupKey?: string },
  ctx: z.RefinementCtx,
): void {
  if (Array.isArray(value.attachments) && value.attachments.length > 0 && !value.dedupKey) {
    ctx.addIssue({
      code: 'custom',
      path: ['dedupKey'],
      message: 'attachments требуют явного dedupKey',
    });
  }
}

export const eventIngestSchema = eventIngestBaseSchema.superRefine(requireDedupKeyForAttachments);

export type EventIngestRequest = z.infer<typeof eventIngestSchema>;

/** ADR-089: вход upsert биндинга (`POST /api/v2/events/bindings`) — без `id`. */
export const eventBindingInputSchema = z.object({
  source: z.string().min(1),
  chatKey: z.string().optional(),
  threadKey: z.string().optional(),
  sessionId: z.string().optional(),
  mode: eventDeliveryModeSchema,
  agentTemplate: z.string().optional(),
  project: z.string().optional(),
});

export type EventBindingInputRequest = z.infer<typeof eventBindingInputSchema>;

/**
 * ADR-089/ADR-052: метаданные API-ключа привязки для приёма событий.
 * Секрет (`key`) и его хеш здесь отсутствуют — наружу не отдаются.
 */
export const eventBindingApiKeySchema = z.object({
  id: z.string().min(1),
  bindingId: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  rateLimitPerMinute: z.number().int().min(0).optional(),
  createdBy: z.string().min(1),
  createdAt: z.string().min(1),
  lastUsedAt: z.string().optional(),
  prefix: z.string().min(1),
  // ADR-052 (задел): срок действия / отзыв ключа.
  expiresAt: z.string().optional(),
  revokedAt: z.string().optional(),
});

export type EventBindingApiKeyMeta = z.infer<typeof eventBindingApiKeySchema>;

/** ADR-089/ADR-052: тело создания API-ключа привязки — обязательная уникальная `label`. */
export const eventBindingApiKeyCreateSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  expiresAt: z.string().optional(),
  rateLimitPerMinute: z.number().int().min(0).optional(),
});

export type EventBindingApiKeyCreateRequest = z.infer<typeof eventBindingApiKeyCreateSchema>;

/**
 * ADR-089/ADR-052: тело обновления API-ключа привязки. Все поля опциональны;
 * `null` для `description`/`expiresAt`/`rateLimitPerMinute` — сброс значения.
 */
export const eventBindingApiKeyUpdateSchema = z.object({
  label: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  rateLimitPerMinute: z.number().int().min(0).nullable().optional(),
});

export type EventBindingApiKeyUpdateRequest = z.infer<typeof eventBindingApiKeyUpdateSchema>;

/** ADR-089: ответ создания ключа — метаданные + plaintext-секрет (единожды). */
export const eventBindingApiKeyCreatedSchema = eventBindingApiKeySchema.extend({
  key: z.string().min(1),
});

export type EventBindingApiKeyCreatedRequest = z.infer<typeof eventBindingApiKeyCreatedSchema>;

/**
 * ADR-089: вход `POST /events` при аутентификации API-ключом привязки. Как
 * `eventIngestSchema`, но `source` опционален — источник берётся из привязки.
 * ADR-115 × ADR-089: правило «вложения требуют `dedupKey`» действует и здесь.
 */
export const eventKeyIngestSchema = eventIngestBaseSchema
  .partial({ source: true })
  .superRefine(requireDedupKeyForAttachments);

export type EventKeyIngestRequest = z.infer<typeof eventKeyIngestSchema>;

// --- Service-key (ADR-052, этап I) ---

/**
 * ADR-052: каталог скоупов service-key + wildcard-семейства. Глобальный `*` не
 * принимается (`isKnownScope`).
 */
export const serviceScopeSchema = z
  .string()
  .min(1)
  .refine((value) => isKnownScope(value), { message: 'Неизвестный scope' });

const serviceScopesSchema = z.array(serviceScopeSchema).min(1);

/**
 * ADR-052: метаданные service-key (ответы API). Секрет (`key`) и его хеш здесь
 * отсутствуют — наружу не отдаются (в списке — `prefix`).
 */
export const serviceApiKeySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  roles: z.array(globalRoleSchema),
  scopes: z.array(z.string().min(1)),
  allowedProjects: z.array(z.string().min(1)).optional(),
  rateLimitPerMinute: z.number().int().min(0).optional(),
  expiresAt: z.string().optional(),
  revokedAt: z.string().optional(),
  createdBy: z.string().min(1),
  createdAt: z.string().min(1),
  lastUsedAt: z.string().optional(),
  prefix: z.string().min(1),
});

export type ServiceApiKeyMeta = z.infer<typeof serviceApiKeySchema>;

/** ADR-052: тело создания service-key. `roles` не заданы — дефолт хранилища. */
export const serviceApiKeyCreateSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  roles: z.array(globalRoleSchema).optional(),
  scopes: serviceScopesSchema,
  allowedProjects: z.array(z.string().min(1)).optional(),
  rateLimitPerMinute: z.number().int().min(0).optional(),
  expiresAt: z.string().optional(),
});

export type ServiceApiKeyCreateRequest = z.infer<typeof serviceApiKeyCreateSchema>;

/**
 * ADR-052: тело обновления service-key. Все поля опциональны; `null` для
 * `description`/`allowedProjects`/`rateLimitPerMinute`/`expiresAt` — сброс.
 */
export const serviceApiKeyUpdateSchema = z.object({
  label: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  roles: z.array(globalRoleSchema).optional(),
  scopes: serviceScopesSchema.optional(),
  allowedProjects: z.array(z.string().min(1)).nullable().optional(),
  rateLimitPerMinute: z.number().int().min(0).nullable().optional(),
  expiresAt: z.string().nullable().optional(),
});

export type ServiceApiKeyUpdateRequest = z.infer<typeof serviceApiKeyUpdateSchema>;

/** ADR-052: ответ создания service-key — метаданные + plaintext-секрет (единожды). */
export const serviceApiKeyCreatedSchema = serviceApiKeySchema.extend({
  key: z.string().min(1),
});

export type ServiceApiKeyCreatedRequest = z.infer<typeof serviceApiKeyCreatedSchema>;

// --- Webhooks (ADR-052, этап II) ---

/** ADR-052 (этап II): паттерн события подписки — exact либо `prefix.*`. */
export const webhookEventPatternSchema = z
  .string()
  .min(1)
  .refine((value) => isWebhookEventPattern(value), { message: 'Некорректный паттерн события' });

/** ADR-052 (этап II): целевой URL — только http/https (SSRF-политика — в core). */
export const webhookUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), { message: 'URL должен быть http(s)' });

/**
 * ADR-052 (этап II): метаданные подписки (ответы API). Секрет (`secret`) и его
 * хеш здесь отсутствуют — наружу не отдаются (в списке — `secretPrefix`).
 */
export const webhookSubscriptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  url: webhookUrlSchema,
  events: z.array(webhookEventPatternSchema),
  enabled: z.boolean(),
  secretPrefix: z.string().min(1),
  createdBy: z.string().min(1),
  createdAt: z.string().min(1),
  lastDeliveryAt: z.string().optional(),
  lastStatus: z.enum(['ok', 'failed']).optional(),
  disabledAt: z.string().optional(),
});

export type WebhookSubscriptionMeta = z.infer<typeof webhookSubscriptionSchema>;

/** ADR-052 (этап II): тело создания подписки. `enabled` не задан — активна. */
export const webhookSubscriptionCreateSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  url: webhookUrlSchema,
  events: z.array(webhookEventPatternSchema).optional(),
  enabled: z.boolean().optional(),
});

export type WebhookSubscriptionCreateRequest = z.infer<typeof webhookSubscriptionCreateSchema>;

/**
 * ADR-052 (этап II): тело обновления подписки. Все поля опциональны; `null` для
 * `description` — сброс.
 */
export const webhookSubscriptionUpdateSchema = z.object({
  label: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  url: webhookUrlSchema.optional(),
  events: z.array(webhookEventPatternSchema).optional(),
  enabled: z.boolean().optional(),
});

export type WebhookSubscriptionUpdateRequest = z.infer<typeof webhookSubscriptionUpdateSchema>;

/** ADR-052 (этап II): ответ создания/ротации подписки — метаданные + секрет (единожды). */
export const webhookSubscriptionCreatedSchema = webhookSubscriptionSchema.extend({
  secret: z.string().min(1),
});

export type WebhookSubscriptionCreatedRequest = z.infer<typeof webhookSubscriptionCreatedSchema>;

/** ADR-052 (этап II): запись журнала доставки. */
export const webhookDeliverySchema = z.object({
  id: z.string().min(1),
  subscriptionId: z.string().min(1),
  eventType: z.string().min(1),
  status: z.enum(['ok', 'failed', 'pending']),
  attempts: z.number().int().min(0),
  responseStatus: z.number().int().optional(),
  error: z.string().optional(),
  createdAt: z.string().min(1),
  completedAt: z.string().optional(),
});

export type WebhookDeliveryMeta = z.infer<typeof webhookDeliverySchema>;

/** ADR-051/ADR-089: цель расписания (дискриминированный союз по `mode`). */
export const scheduleTargetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('bound'), sessionId: z.string().min(1) }),
  z.object({
    mode: z.literal('ephemeral'),
    agentTemplate: z.string().optional(),
    // PROP-141: проект у ephemeral-цели обязателен — инстансных
    // автоматизаций нет (каждая автоматизация принадлежит проекту).
    project: z.string().min(1),
    ttl: z.string().optional(),
  }),
  z.object({ mode: z.literal('queue'), sessionId: z.string().min(1) }),
  // ADR-101: прямой запуск прогона пайплайна (событие в Router не публикуется).
  z.object({
    mode: z.literal('pipeline'),
    projectId: z.string().min(1),
    pipelineId: z.string().min(1),
    version: z.number().int().min(1).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
]);

/**
 * ADR-089: ссылка на шаг пайплайна — «эта сессия — шаг `step` пайплайна `id`».
 * Допустима только в целях `ephemeral`/`bind` (там, где решение порождает
 * сессию); в `bound`/`queue` сессия фиксирована — поле там отвергается.
 */
export const pipelineRefSchema = z.object({
  id: z.string().min(1),
  step: z.string().min(1),
});

/**
 * ADR-089: цель правила маршрутизации — дискриминированный союз по `mode`
 * (семантика та же, что у `scheduleTargetSchema`).
 *
 * `pipeline` (ссылка на шаг пайплайна) допустим только в `ephemeral`/`bind`;
 * в `bound`/`queue` сессия фиксирована, поэтому варианты **строгие**
 * (`.strict()`): лишние поля (в т.ч. `pipeline`) там **отвергаются**, а не
 * игнорируются — иначе ошибка конфигурации правила проходила бы молча.
 */
export const eventRouteTargetSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('bound'), sessionId: z.string().min(1) }).strict(),
  z.object({
    mode: z.literal('ephemeral'),
    agentTemplate: z.string().optional(),
    project: z.string().optional(),
    ttl: z.string().optional(),
    pipeline: pipelineRefSchema.optional(),
  }),
  z.object({ mode: z.literal('queue'), sessionId: z.string().min(1) }).strict(),
  // ADR-089 (auto-bind): цель закрепляет внешний адрес за сессией (binding создаёт Router).
  z.object({
    mode: z.literal('bind'),
    agentTemplate: z.string().optional(),
    project: z.string().optional(),
    pipeline: pipelineRefSchema.optional(),
  }),
]);

/** ADR-089: условие срабатывания правила (AND по заполненным полям). */
export const eventRouteMatchSchema = z.object({
  source: z.string().optional(),
  type: z.string().optional(),
  chatKey: z.string().optional(),
  threadKey: z.string().optional(),
  principalId: z.string().optional(),
  label: z.string().optional(),
  keywords: z.array(z.string()).optional(),
});

/** ADR-089: полная сущность правила маршрутизации событий (ответы API). */
export const eventRouteRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  priority: z.number().int().default(0),
  enabled: z.boolean().default(true),
  match: eventRouteMatchSchema,
  target: eventRouteTargetSchema,
});

/** ADR-089: вход создания/обновления правила (`upsert`) — без `id`. */
export const eventRouteRuleInputSchema = z.object({
  name: z.string().optional(),
  priority: z.number().int().default(0),
  enabled: z.boolean().default(true),
  match: eventRouteMatchSchema,
  target: eventRouteTargetSchema,
});

/**
 * ADR-089: тело upsert-запроса правила — вход + необязательный `id` (обновление
 * существующего правила; отсутствие — создание нового `rule_<uuid>`).
 */
export const eventRouteRuleUpsertSchema = eventRouteRuleInputSchema.extend({
  id: z.string().optional(),
});

export type EventRouteTargetRequest = z.infer<typeof eventRouteTargetSchema>;
export type EventRouteRuleInputRequest = z.infer<typeof eventRouteRuleInputSchema>;
export type EventRouteRuleUpsertRequest = z.infer<typeof eventRouteRuleUpsertSchema>;

/**
 * ADR-051/ADR-089: ровно одно из `cron` / `every` задано. Пустые строки
 * трактуются как отсутствие поля.
 */
function refineScheduleTrigger(
  val: { cron?: string; every?: string },
  ctx: z.RefinementCtx,
): void {
  const hasCron = typeof val.cron === 'string' && val.cron.trim().length > 0;
  const hasEvery = typeof val.every === 'string' && val.every.trim().length > 0;
  if (hasCron === hasEvery) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Ровно одно из полей cron/every должно быть задано',
      path: ['cron'],
    });
  }
}

/** ADR-051/ADR-089: вход создания/обновления расписания (`ScheduleInput`). */
export const scheduleInputSchema = z
  .object({
    name: z.string().min(1),
    enabled: z.boolean().default(true),
    // PROP-141: проект расписания. В теле необязателен — сервер выводит его
    // из цели расписания (и сверяет с переданным); в самой записи
    // (`scheduleSchema`) поле обязательно.
    projectId: z.string().min(1).optional(),
    cron: z.string().optional(),
    every: z.string().optional(),
    target: scheduleTargetSchema,
    prompt: z.string().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    ownerId: z.string().optional(),
    catchUp: z.enum(['skip', 'once']).optional(),
  })
  .superRefine(refineScheduleTrigger);

/** ADR-051/ADR-089: полная сущность расписания (ответы API). */
export const scheduleSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    enabled: z.boolean(),
    // PROP-141: проект расписания обязателен (пустая строка — «проект не
    // определён», легаси-запись без проекта: отключена, `project_required`).
    projectId: z.string(),
    cron: z.string().optional(),
    every: z.string().optional(),
    target: scheduleTargetSchema,
    prompt: z.string().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    ownerId: z.string().optional(),
    catchUp: z.enum(['skip', 'once']).optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    lastRunAt: z.string().optional(),
    nextRunAt: z.string().optional(),
    lastStatus: z.enum(['ok', 'error', 'skipped']).optional(),
    lastError: z.string().optional(),
  })
  .superRefine(refineScheduleTrigger);

export type ScheduleInputRequest = z.infer<typeof scheduleInputSchema>;
export type ScheduleRequest = z.infer<typeof scheduleSchema>;

/** ADR-051: триггер срабатывания расписания в Job-истории. */
export const scheduleJobTriggerSchema = z.enum(['cron', 'manual', 'catchup']);

/** ADR-051: запись Job-истории (ответы `GET /api/v2/schedules/:id/jobs`). */
export const scheduleJobSchema = z.object({
  id: z.string().min(1),
  scheduleId: z.string().min(1),
  scheduleName: z.string(),
  trigger: scheduleJobTriggerSchema,
  status: z.enum(['ok', 'error', 'skipped']),
  startedAt: z.string().min(1),
  finishedAt: z.string().min(1),
  durationMs: z.number(),
  target: scheduleTargetSchema,
  dedupKey: z.string().optional(),
  // ADR-101: `pipeline` — пометка прямого запуска прогона (не решение Router).
  decision: z.enum(['bound', 'queue', 'ephemeral', 'bind', 'drop', 'pipeline']).optional(),
  reason: z.string().optional(),
  sessionId: z.string().optional(),
  pipelineId: z.string().optional(),
  runId: z.string().optional(),
  error: z.string().optional(),
});

export type ScheduleJobRequest = z.infer<typeof scheduleJobSchema>;

/** ADR-102: семейство роллапов аналитики (`usage`/`activity`/`decision`/`prompt`). */
export const analyticsFamilySchema = z.enum(ANALYTICS_FAMILIES);
/** ADR-102: ось измерения роллапа (`day`/`user`/`project`/`model`/`agent`/`provider`). */
export const analyticsDimensionSchema = z.enum(ANALYTICS_DIMENSIONS);
/** ADR-102: сутки UTC в формате `YYYY-MM-DD`. */
export const analyticsDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** ADR-102: пред-агрегированный бакет роллапа (запись через порт хранения). */
export const analyticsRollupBucketSchema = z.object({
  family: analyticsFamilySchema,
  day: analyticsDaySchema,
  dimensions: z.record(z.string(), z.string()).prefault({}),
  measures: z.record(z.string(), z.number()),
  costByCurrency: z.record(z.string(), z.number()).optional(),
});

/** ADR-102: запрос среза/серии роллапов (только чтение). */
export const analyticsRollupQuerySchema = z.object({
  family: analyticsFamilySchema,
  from: analyticsDaySchema.optional(),
  to: analyticsDaySchema.optional(),
  dimensions: z.record(z.string(), z.string()).optional(),
  groupBy: z.array(analyticsDimensionSchema).optional(),
});

export type AnalyticsRollupBucketInput = z.infer<typeof analyticsRollupBucketSchema>;
export type AnalyticsRollupQueryInput = z.infer<typeof analyticsRollupQuerySchema>;

/**
 * ADR-102: строка отчёта — оси группировки + меры (сырые счётчики и
 * дериваты `ANALYTICS_DERIVED_MEASURES`). `costByCurrency` опускается, если пусто.
 */
export const analyticsReportRowSchema = z.object({
  dimensions: z.record(z.string(), z.string()).prefault({}),
  measures: z.record(z.string(), z.number()),
  costByCurrency: z.record(z.string(), z.number()).optional(),
});

/** ADR-102: отчёт по семейству за период (только чтение, данные без i18n). */
export const analyticsReportSchema = z.object({
  report: analyticsFamilySchema,
  from: analyticsDaySchema,
  to: analyticsDaySchema,
  groupBy: z.array(analyticsDimensionSchema),
  rows: z.array(analyticsReportRowSchema),
});

/** ADR-102: формат выгрузки отчёта (`csv`/`json`; только данные). */
export const analyticsExportFormatSchema = z.enum(ANALYTICS_EXPORT_FORMATS);

/** ADR-102: сводка инстанса за период — агрегаты `usage`/`activity`/`decision`. */
export const analyticsSummarySchema = z.object({
  from: analyticsDaySchema,
  to: analyticsDaySchema,
  usage: z.record(z.string(), z.number()),
  activity: z.record(z.string(), z.number()),
  decision: z.record(z.string(), z.number()),
  costByCurrency: z.record(z.string(), z.number()).optional(),
});

export type AnalyticsReportRowInput = z.infer<typeof analyticsReportRowSchema>;
export type AnalyticsReportInput = z.infer<typeof analyticsReportSchema>;
export type AnalyticsExportFormatInput = z.infer<typeof analyticsExportFormatSchema>;
export type AnalyticsSummaryInput = z.infer<typeof analyticsSummarySchema>;

// --- ADR-157: лимиты на пользователя/проект по стоимости и токенам ---

/**
 * ADR-157: денежный лимит — сумма в **одной** валюте. Сравнение идёт только с
 * расходом в этой валюте (курсов в инстансе нет), остальные валюты показываются
 * отдельно в `GET /settings/budgets/usage`.
 */
/** Код валюты стоимости (RUB/USD/CNY — поддерживаемые провайдерами). */
export const currencySchema = z.enum(CURRENCIES);

export const budgetCostLimitSchema = z.object({
  amount: z.number().min(0),
  currency: currencySchema,
});

/** ADR-157: правило лимита (период/стоимость/токены/режим/bypass-роли). */
export const budgetRuleSchema = z.object({
  period: z.enum(BUDGET_PERIODS).optional(),
  cost: budgetCostLimitSchema.optional(),
  tokens: z.number().int().min(0).optional(),
  mode: z.enum(BUDGET_MODES).optional(),
  bypassRoles: z.array(z.string().min(1).max(64)).max(MAX_BUDGET_BYPASS_ROLES).optional(),
});

/**
 * ADR-157: секция `budgets` runtime-настроек — дефолты по областям +
 * индивидуальные карты `users`/`projects` (не более `MAX_BUDGET_RECORDS`).
 */
export const budgetsConfigSchema = z.object({
  defaults: z
    .object({
      user: budgetRuleSchema.optional(),
      project: budgetRuleSchema.optional(),
    })
    .optional(),
  users: z.record(z.string().min(1), budgetRuleSchema).refine(
    (value) => Object.keys(value).length <= MAX_BUDGET_RECORDS,
    { message: `users: не более ${MAX_BUDGET_RECORDS} записей` },
  ).optional(),
  projects: z.record(z.string().min(1), budgetRuleSchema).refine(
    (value) => Object.keys(value).length <= MAX_BUDGET_RECORDS,
    { message: `projects: не более ${MAX_BUDGET_RECORDS} записей` },
  ).optional(),
});

export type BudgetCostLimitInput = z.infer<typeof budgetCostLimitSchema>;
export type BudgetRuleInput = z.infer<typeof budgetRuleSchema>;
export type BudgetsConfigInput = z.infer<typeof budgetsConfigSchema>;

// --- Медиа-часть сообщения (ADR-115) ---

/** Медиа-типы части сообщения (ADR-115) — вложение. */
export const mediaPartTypeSchema = z.enum(['image', 'audio', 'video', 'file']);

/**
 * ADR-115 §«Модель контента»: данные медиа-части — ссылка на blob в
 * blob-хранилище + метаданные. Обязательны `blobPath`/`sha256`/`mime`/`size`;
 * остальное — необязательные метаданные (имя, размеры, длительность,
 * текстовая расшифровка).
 */
export const mediaPartSchema = z.object({
  blobPath: z.string().min(1),
  sha256: z.string().min(1),
  mime: z.string().min(1),
  size: z.number().int().min(0),
  name: z.string().optional(),
  width: z.number().int().min(0).optional(),
  height: z.number().int().min(0).optional(),
  durationMs: z.number().int().min(0).optional(),
  transcript: z.string().optional(),
});

export type MediaPartInput = z.infer<typeof mediaPartSchema>;

// --- PROP-054: план (ADR-039), ToDo (ADR-039), журнал и инварианты проекта ---
//
// Контракт «план/ToDo/журнал» (PROP-054, дополнение 2026-11-07): у сущностей
// есть Zod-схемы (в shared), а тела мутаций — **strict** (лишнее поле — ошибка
// валидации, а не молчаливое игнорирование). При **чтении** (импорт/перенос
// между мирами) допустим `passthrough` — старые записи могли нести поля,
// которых больше нет в модели.

/** Приоритет пункта плана (ADR-039). */
export const PLAN_PRIORITIES = ['high', 'medium', 'low'] as const;
/** Отношение зависимости пункта плана (ADR-039). */
export const PLAN_DEPENDENCY_RELATIONS = ['blocked_by', 'blocks', 'relates_to'] as const;

/** Зависимость пункта плана (ADR-039): `projectId` пуст = тот же проект. */
export const planDependencySchema = z
  .object({
    projectId: z.string().optional(),
    itemId: z.string().min(1),
    relation: z.enum(PLAN_DEPENDENCY_RELATIONS),
  })
  .passthrough();

/** Колонка плана (ADR-039) — статус пункта. */
export const planColumnSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(100),
    order: z.number().int(),
    wipLimit: z.number().int().min(0).optional(),
  })
  .passthrough();

/** Пункт плана (ADR-039). `description` — Markdown (лимит `MARKDOWN_LIMITS`). */
export const planItemSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1).max(500),
    description: z.string().max(MARKDOWN_LIMITS.planDescription).optional(),
    columnId: z.string().min(1),
    priority: z.enum(PLAN_PRIORITIES),
    order: z.number().int(),
    dependsOn: z.array(planDependencySchema).default([]),
    tags: z.array(z.string()).optional(),
    // Авторство пункта — аддитивные опциональные поля (ставятся сервером).
    createdBy: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .passthrough();

/** План проекта целиком (ADR-039). */
export const projectPlanSchema = z
  .object({
    version: z.number().int(),
    updatedAt: z.string(),
    columns: z.array(planColumnSchema),
    items: z.array(planItemSchema),
  })
  .passthrough();

/** Пункт ToDo сессии (ADR-039). `content` — Markdown (лимит `MARKDOWN_LIMITS`). */
export const todoItemSchema = z
  .object({
    id: z.string().min(1),
    content: z.string().min(1).max(MARKDOWN_LIMITS.todoContent),
    status: z.enum(TODO_STATUSES),
    priority: z.enum(TODO_PRIORITIES).optional(),
    planItemId: z.string().optional(),
    // Авторство и время создания пункта — аддитивные опциональные поля (сервер).
    createdBy: z.string().optional(),
    createdAt: z.string().optional(),
  })
  .passthrough();

/** Запись журнала проекта (PROP-054): `updatedAt`/`updatedBy` — аддитивные. */
export const projectLogEntrySchema = z
  .object({
    id: z.string().min(1),
    text: z.string().min(1).max(MARKDOWN_LIMITS.journalEntry),
    createdAt: z.string(),
    sessionId: z.string().optional(),
    author: z.string().optional(),
    updatedAt: z.string().optional(),
    updatedBy: z.string().optional(),
  })
  .passthrough();

export type PlanDependencyInput = z.infer<typeof planDependencySchema>;
export type PlanColumnInput = z.infer<typeof planColumnSchema>;
export type PlanItemInput = z.infer<typeof planItemSchema>;
export type ProjectPlanInput = z.infer<typeof projectPlanSchema>;
export type TodoItemInput = z.infer<typeof todoItemSchema>;
export type ProjectLogEntryInput = z.infer<typeof projectLogEntrySchema>;

// --- Тела HTTP-мутаций плана (PROP-054) — strict ---

/** Создание пункта плана. */
export const planItemCreateSchema = z
  .object({
    title: z.string().min(1).max(500),
    description: z.string().max(MARKDOWN_LIMITS.planDescription).optional(),
    columnId: z.string().min(1).optional(),
    priority: z.enum(PLAN_PRIORITIES).optional(),
    dependsOn: z.array(planDependencySchema).optional(),
    tags: z.array(z.string()).optional(),
  })
  .strict();

/** Точечная правка полей пункта плана (версия не требуется). */
export const planItemUpdateSchema = z
  .object({
    title: z.string().min(1).max(500).optional(),
    description: z.string().max(MARKDOWN_LIMITS.planDescription).optional(),
    priority: z.enum(PLAN_PRIORITIES).optional(),
    tags: z.array(z.string()).optional(),
    dependsOn: z.array(planDependencySchema).optional(),
  })
  .strict();

/**
 * Перемещение пункта плана: `beforeItemId`/`afterItemId` — соседи-ориентиры
 * (упорядочивание без ручного `order`); `version` — оптимистичная блокировка.
 */
export const planItemMoveSchema = z
  .object({
    columnId: z.string().min(1),
    beforeItemId: z.string().min(1).optional(),
    afterItemId: z.string().min(1).optional(),
    version: z.number().int().optional(),
  })
  .strict();

/** Создание колонки плана. */
export const planColumnCreateSchema = z
  .object({
    name: z.string().min(1).max(100),
    wipLimit: z.number().int().min(0).optional(),
  })
  .strict();

/** Правка колонки плана (имя/WIP-лимит). */
export const planColumnUpdateSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    wipLimit: z.number().int().min(0).optional(),
  })
  .strict();

/**
 * Удаление колонки: `moveItemsTo` — куда переносятся её пункты (`null` —
 * удалить вместе с колонкой); `version` — оптимистичная блокировка.
 */
export const planColumnDeleteSchema = z
  .object({
    moveItemsTo: z.string().min(1).nullable(),
    version: z.number().int(),
  })
  .strict();

/** Порядок колонок плана (полный список id) + версия. */
export const planColumnsOrderSchema = z
  .object({
    order: z.array(z.string().min(1)),
    version: z.number().int(),
  })
  .strict();

export type PlanItemCreateRequest = z.infer<typeof planItemCreateSchema>;
export type PlanItemUpdateRequest = z.infer<typeof planItemUpdateSchema>;
export type PlanItemMoveRequest = z.infer<typeof planItemMoveSchema>;
export type PlanColumnCreateRequest = z.infer<typeof planColumnCreateSchema>;
export type PlanColumnUpdateRequest = z.infer<typeof planColumnUpdateSchema>;
export type PlanColumnDeleteRequest = z.infer<typeof planColumnDeleteSchema>;
export type PlanColumnsOrderRequest = z.infer<typeof planColumnsOrderSchema>;

// --- Тела HTTP-мутаций ToDo (PROP-054) — strict ---

/** Создание пункта ToDo. */
export const todoCreateSchema = z
  .object({
    content: z.string().min(1).max(MARKDOWN_LIMITS.todoContent),
    status: z.enum(TODO_STATUSES).optional(),
    priority: z.enum(TODO_PRIORITIES).optional(),
    planItemId: z.string().min(1).optional(),
  })
  .strict();

/** Точечная правка пункта ToDo (`planItemId: null` — отвязать от пункта плана). */
export const todoUpdateSchema = z
  .object({
    content: z.string().min(1).max(MARKDOWN_LIMITS.todoContent).optional(),
    status: z.enum(TODO_STATUSES).optional(),
    priority: z.enum(TODO_PRIORITIES).nullable().optional(),
    planItemId: z.string().min(1).nullable().optional(),
  })
  .strict();

/** Новый порядок пунктов ToDo (только существующие id; новые — в конец). */
export const todoOrderSchema = z
  .object({
    ids: z.array(z.string().min(1)),
  })
  .strict();

/** Очистка пунктов ToDo по статусам (по умолчанию — `completed` + `cancelled`). */
export const todoClearSchema = z
  .object({
    statuses: z.array(z.enum(TODO_STATUSES)).optional(),
  })
  .strict();

export type TodoCreateRequest = z.infer<typeof todoCreateSchema>;
export type TodoUpdateRequest = z.infer<typeof todoUpdateSchema>;
export type TodoOrderRequest = z.infer<typeof todoOrderSchema>;
export type TodoClearRequest = z.infer<typeof todoClearSchema>;

// --- Тело запуска скрипта проекта (ADR-126 §5) — strict ---

/**
 * Тело `POST /sessions/:id/scripts/:name/run`: только аргументы скрипта.
 *
 * Аргументы приходят **строкой** — их разбирает лексер скриптов
 * (`engine/scripts/args.ts`), без shell. Строгая схема: неизвестные поля →
 * 400 `VALIDATION_ERROR`.
 */
export const scriptRunRequestSchema = z
  .object({
    arguments: z.string().max(10_000).optional(),
  })
  .strict();

export type ScriptRunRequest = z.infer<typeof scriptRunRequestSchema>;

// --- Тела HTTP-мутаций журнала и инвариантов (PROP-054) — strict ---

/** Новая запись журнала проекта (Markdown, лимит `MARKDOWN_LIMITS.journalEntry`). */
export const projectLogCreateSchema = z
  .object({
    text: z.string().min(1).max(MARKDOWN_LIMITS.journalEntry),
  })
  .strict();

/** Правка текста записи журнала. */
export const projectLogUpdateSchema = z
  .object({
    text: z.string().min(1).max(MARKDOWN_LIMITS.journalEntry),
  })
  .strict();

/** Замена текста инвариантов проекта (Markdown, лимит `MARKDOWN_LIMITS.invariants`). */
export const projectInvariantsUpdateSchema = z
  .object({
    invariants: z.string().max(MARKDOWN_LIMITS.invariants),
  })
  .strict();

/** Новый элемент списка инвариантов проекта (лимит `MARKDOWN_LIMITS.invariantItem`). */
export const projectInvariantCreateSchema = z
  .object({
    text: z.string().min(1).max(MARKDOWN_LIMITS.invariantItem),
  })
  .strict();

/** Правка текста элемента списка инвариантов проекта. */
export const projectInvariantUpdateSchema = z
  .object({
    text: z.string().min(1).max(MARKDOWN_LIMITS.invariantItem),
  })
  .strict();

export type ProjectLogCreateRequest = z.infer<typeof projectLogCreateSchema>;
export type ProjectLogUpdateRequest = z.infer<typeof projectLogUpdateSchema>;
export type ProjectInvariantsUpdateRequest = z.infer<typeof projectInvariantsUpdateSchema>;
export type ProjectInvariantCreateRequest = z.infer<typeof projectInvariantCreateSchema>;
export type ProjectInvariantUpdateRequest = z.infer<typeof projectInvariantUpdateSchema>;

// --- Единый слой секретов (PROP-145 шаг 2b): тела HTTP-контура «Секреты» ---
//
// Значение секрета приходит по HTTP **только** в `create`/`rotate`: оно не
// возвращается ни одним ответом (наружу отдаётся `VaultSecretMeta` с
// необратимой маской, PROP-145 «Метаданные наружу — никогда значение»).

/**
 * Параметры использования секрета (**без значения**): `token` — `header`/`prefix`,
 * `oauth2` — `provider`/`scopes`, `basic` — `username`, `keypair` — `publicKey`
 * (PROP-145).
 *
 * Набор полей повторяет модель `VaultSecretKindSpec`; значение секрета сюда
 * попасть не может по конструкции — для него нет поля. Публичный ключ пары
 * (`publicKey`) — не секрет, поэтому живёт здесь; приватный — в материале.
 */
export const vaultSecretKindSpecSchema = z
  .object({
    header: z.string().max(200).optional(),
    prefix: z.string().max(200).optional(),
    provider: z.string().max(200).optional(),
    scopes: z.array(z.string().max(200)).max(50).optional(),
    username: z.string().max(200).optional(),
    // PEM публичного ключа: RSA-4096 — это единицы килобайт, потолок с запасом.
    publicKey: z.string().max(16_384).optional(),
    // ADR-151: имена ключей `kv` — **только имена** (значений тут нет по
    // конструкции). Сервер выводит их из значения сам; клиент может прислать
    // спек снимком (UI правит другие поля) — поэтому массив принимается, но
    // обязан соответствовать шаблону и потолку числа ключей.
    keys: z
      .array(z.string().regex(new RegExp(VAULT_KV_KEY_PATTERN), 'invalid_kv_key'))
      .max(VAULT_KV_MAX_KEYS)
      .optional(),
  })
  .strict();

/**
 * Тело `POST /api/v2/secrets` (PROP-145): имя, скоуп и вид; **значение**
 * необязательно (ADR-151).
 *
 * Нет `value` — запись создаётся в состоянии `pending`: агент заводит её и
 * просит человека вписать значение (потом — `POST /secrets/:id/rotate`).
 * Пустая строка значением не считается (`min(1)`) — это ошибка формы.
 * `material` (готовый шифротекст) через HTTP не принимается — только перенос
 * данных внутри слоя хранения.
 *
 * `project_id` обязателен для `scope: 'project'` и запрещён для `instance`;
 * семантику кодов (`PROJECT_REQUIRED`/`SCOPE_MISMATCH`) даёт роут — схема
 * проверяет только форму. Для `kind: 'hash'` в `value` — исходное значение:
 * слой хранения хеширует его (`hash:sha256:…`), раскрытию оно не подлежит.
 *
 * `refresh_value` — refresh-токен OAuth (`kind: 'oauth2'`), PROP-145: он
 * приходит **отдельным полем** (а не склейкой в `value`), хранится в том же
 * материале (`refreshEnc`) и наружу не отдаётся.
 */
export const vaultSecretCreateSchema = z
  .object({
    name: z.string().min(1).max(200),
    // PROP-145 (шаг 2c): необязательное описание; пустая строка — «описания нет».
    description: z.string().max(VAULT_SECRET_DESCRIPTION_MAX).optional(),
    scope: z.enum(VAULT_SECRET_SCOPES),
    project_id: z.string().min(1).optional(),
    kind: z.enum(VAULT_SECRET_KINDS),
    // ADR-151: значение необязательно — без него запись создаётся `pending`.
    // Потолок — общий предел plaintext-значения (`VAULT_SECRET_VALUE_MAX`,
    // 64 КиБ): так же его проверяет слой хранения (`validateVaultPlainValue`).
    value: z.string().min(1).max(VAULT_SECRET_VALUE_MAX).optional(),
    refresh_value: z.string().min(1).optional(),
    kind_spec: vaultSecretKindSpecSchema.optional(),
    expires_at: z.string().min(1).max(100).optional(),
  })
  .strict();

/**
 * Тело `PATCH /api/v2/secrets/:id`: только метаданные (имя, описание, параметры
 * использования, срок). Значение меняется отдельным маршрутом `rotate`.
 */
export const vaultSecretUpdateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    // PROP-145 (шаг 2c): `''` — удалить описание (как `expires_at` для срока).
    description: z.string().max(VAULT_SECRET_DESCRIPTION_MAX).optional(),
    kind_spec: vaultSecretKindSpecSchema.optional(),
    expires_at: z.string().min(1).max(100).optional(),
  })
  .strict();

/**
 * Тело `POST /api/v2/secrets/:id/rotate`: новое **значение** (материал
 * заменяется). `refresh_value` — тот же отдельный refresh-токен OAuth, что и
 * при создании (PROP-145); не задан — refresh-токен записи не меняется.
 */
export const vaultSecretRotateSchema = z
  .object({
    // Потолок — тот же предел plaintext-значения (`VAULT_SECRET_VALUE_MAX`).
    value: z.string().min(1).max(VAULT_SECRET_VALUE_MAX),
    refresh_value: z.string().min(1).optional(),
  })
  .strict();

export type VaultSecretKindSpecInput = z.infer<typeof vaultSecretKindSpecSchema>;
export type VaultSecretCreateRequest = z.infer<typeof vaultSecretCreateSchema>;
export type VaultSecretUpdateRequest = z.infer<typeof vaultSecretUpdateSchema>;
export type VaultSecretRotateRequest = z.infer<typeof vaultSecretRotateSchema>;

// --- PROP-145 (шаг 3b): ключ LLM-провайдера — ссылка на vault ---

/**
 * Ссылка провайдера на секрет vault (`ProviderConfig.apiKeyRef`).
 *
 * Скоуп — **только** `instance` (провайдер живёт на инстансе, проектного скоупа
 * у него нет). Пустой `secretId` — ошибка: ссылка без адреса не разрешается.
 */
export const providerApiKeyRefSchema = z
  .object({
    secretId: z.string().min(1).max(200),
    scope: z.literal('instance'),
  })
  .strict();

/**
 * Документ провайдера (`{dataDir}/providers/<name>.json`, PROP-145 шаг 3b).
 *
 * Инвариант шага: в записи **либо** ссылка `apiKeyRef`, **либо** legacy
 * `apiKey` (обратная совместимость чтения существующих установок), но не оба
 * сразу — при записи через API значение в файл больше не попадает.
 *
 * Остальные поля (`compatibility`, `currency`, …) описаны типами
 * `ProviderConfig`; схема намеренно не `strict` — она про ключ, а не про
 * перепись всех полей каталога.
 */
export const providerConfigSchema = z
  .object({
    name: z.string().min(1),
    type: z.string().min(1),
    baseUrl: z.string().optional(),
    // PROP-145: legacy plaintext-ключ (deprecated) — читается, не пишется.
    apiKey: z.string().optional(),
    apiKeyRef: providerApiKeyRefSchema.optional(),
  })
  .passthrough();

export type ProviderApiKeyRefInput = z.infer<typeof providerApiKeyRefSchema>;
