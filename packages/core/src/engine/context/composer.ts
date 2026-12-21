/**
 * ADR-070 §2.1/§3.1: `SystemPromptComposer` — единственная точка сборки
 * системного промпта. Собирает блоки из состояния **идемпотентно** (заново, не
 * аппендит), сортирует по тирам (`stable` → `context` → `volatile`) и склеивает.
 *
 * Срез 3: режим/план/todo вынесены из system prompt в chronological-сообщения
 * (`state-messages.ts`); в system остаётся константная политика режимов
 * (`mode.policy`, stable) и `PLAN_GUIDE`.
 */

import type {
  AgentDefinition,
  McpDisabledReason,
  McpServerLevel,
  Message,
  Project,
  PromptBlockContext,
  PromptManifest,
  PromptManifestEntry,
  PromptManifestStatus,
  PromptTier,
  Session,
  SessionMode,
  StickyNote,
  ToolsMode,
  ToolsPolicy,
} from '@itphx/synth-shared';
import {
  DEFAULT_PROMPT_BLOCK_MAX_CHARS,
  PLUGIN_PROMPT_BLOCK_KEY_PREFIX,
  normalizeProjectInvariants,
  renderProjectInvariants,
} from '@itphx/synth-shared';
import type { ContextBuilder } from './builder.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import { joinPromptBlocks, sortPromptBlocks, type PromptBlock } from './prompt-blocks.js';
import { PromptBlockRegistry } from './prompt-block-registry.js';
import { formatSkillsCatalogBlock, type ComposerSkillsCatalog } from '../skills/catalog.js';
import { agentKeyOf } from './prompt-state.js';
import type { ExecutionEnvironmentKind } from './environment.js';
import { RUNTIME_DEP_BINARY, type RuntimeDeps } from '../tools/runtime-deps.js';
import type { DebugCollector } from '../../debug.js';
import { warning } from '../../logger.js';
import { truncateHeadTailWithMarker } from './instructions.js';
import { buildWarnLine } from '../security/prompt-injection.js';
import { substitutePluginToolPlaceholders } from './plugin-tool-placeholders.js';
import { DEFAULT_CHARS_PER_TOKEN } from './token-ratio.js';

/** Эвристика оценки токенов (ADR-070 §2.5, открытый вопрос 4 — chars/4). */
const EST_TOKENS_DIVISOR = 4;

/**
 * ADR-090: доли головы/хвоста при обрезке блока
 * провайдера по бюджету символов (те же пропорции, что у проектных
 * инструкций, ADR-069 §5.1).
 */
const PROVIDER_BLOCK_HEAD_RATIO = 0.7;
const PROVIDER_BLOCK_TAIL_RATIO = 0.2;

/**
 * PROP-125: предел длины причины ошибки MCP-сервера в блоке `mcp.status`
 * (символов, включая маркер обрезки).
 */
const MCP_ERROR_REASON_MAX_CHARS = 200;

/**
 * PROP-125: причина ошибки MCP-сервера для блока `mcp.status` — однострочная
 * (переводы строк → пробел) и ограниченная по длине.
 */
function formatMcpErrorReason(reason: string): string {
  const flat = reason.replace(/\r?\n/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (flat.length <= MCP_ERROR_REASON_MAX_CHARS) return flat;
  return `${flat.slice(0, MCP_ERROR_REASON_MAX_CHARS - 1)}…`;
}

/**
 * ADR-160: имя плагина-провайдера памяти, которому принадлежит блок.
 *
 * Признак — provenance регистрации (`plugin:<имя>`) или ключ провайдера
 * (`plugin.<имя>.…`), где имя ∈ `memoryProviders` (активные провайдеры памяти).
 * Блоки остальных плагинов — `null` (политикой памяти не затрагиваются).
 */
function memoryPluginBlockOwner(
  registration: { provider: { key: string }; provenance?: string },
  memoryProviders: readonly string[],
): string | null {
  for (const name of memoryProviders) {
    if (registration.provenance === `plugin:${name}`) return name;
    if (registration.provider.key.startsWith(`${PLUGIN_PROMPT_BLOCK_KEY_PREFIX}${name}.`)) return name;
  }
  return null;
}

/**
 * ADR-160: метаданные провайдера блока — переносим в `PromptBlock.meta`,
 * только если это plain object (не массив/null); ошибка чтения не роняет ход.
 */
function extractProviderBlockMeta(meta: unknown): Record<string, unknown> | undefined {
  try {
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined;
    return meta as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Человекочитаемые подписи блоков манифеста (UI локализует по `key`). */
const PROMPT_BLOCK_LABELS: Record<string, string> = {
  role: 'Role prompt',
  override: 'System prompt override',
  // Правила защиты от prompt injection (единый системный блок, не часть роли).
  'content.rules': 'Content rules',
  additional: 'Additional context',
  gateway: 'Gateway instructions',
  'plan.guide': 'Plan guide',
  'mode.policy': 'Mode policy',
  classification: 'Classification instruction',
  // ADR-135/PROP-135: среда исполнения инструментов.
  environment: 'Execution environment',
  profile: 'User profile',
  'project.info': 'Project info',
  instructions: 'Project instructions',
  'instructions.truncated': 'Project instructions truncated notice',
  scheduler: 'Scheduler notice',
  'scheduler.turn': 'Scheduler current turn',
  'session.info': 'Session info',
  sticky: 'Sticky notes',
  participants: 'Participants notice',
  summary: 'Compressed dialog',
  interview: 'Interview prompt',
  tools: 'Tool descriptions',
  'tools.guide': 'Tools guide',
  // Режим предъявления тулов `search`: каталог deferred-тулов.
  'tools.catalog': 'Tools catalog',
  // ADR-090: слой плагинных инструментов (отдельная запись манифеста).
  'plugin.tools': 'Plugin tools',
  'mcp.tools': 'MCP tools',
  'mcp.servers': 'MCP servers',
  'mcp.status': 'MCP status',
  'skills.catalog': 'Skills catalog',
  'skills.catalog.session': 'Session skills',
  // ADR-090: плагинные блоки. Ключ плагина —
  // динамический (`plugin.<pluginName>.<slot>`), поэтому ниже работает
  // fallback по префиксу (`promptBlockLabel`).
  plugin: 'Plugin block',
};

/**
 * ADR-090: подпись блока в манифесте промпта.
 *
 * Порядок: явная запись в `PROMPT_BLOCK_LABELS` → подпись провайдера
 * (`provider.title`) → общая подпись для плагинных ключей → сам ключ.
 * Так в манифесте не торчит сырой ключ `plugin.<name>.<slot>`.
 */
function promptBlockLabel(key: string, title?: string): string {
  const known = PROMPT_BLOCK_LABELS[key];
  if (known) return known;
  if (title) return title;
  if (key.startsWith(PLUGIN_PROMPT_BLOCK_KEY_PREFIX)) return PROMPT_BLOCK_LABELS.plugin!;
  return key;
}

/** ADR-071 §2.6: есть ли непустые административные отключения инструментов. */
export function hasAdminDisabled(
  disabled?: { capabilities: string[]; tools: string[] },
): boolean {
  return !!disabled && (disabled.capabilities.length > 0 || disabled.tools.length > 0);
}

/** ADR-070 §2.9.1: есть ли отсутствующие во внешнем окружении зависимости. */
export function hasMissingDeps(deps?: RuntimeDeps): boolean {
  return !!deps
    && (deps.git === false || deps.rg === false || deps.sh === false || deps.bash === false);
}

/** Список отсутствующих программ (`git`, `rg (ripgrep)`, `sh`, `bash`) для текста промпта. */
function missingDepsList(deps?: RuntimeDeps): string[] {
  if (!deps) return [];
  const out: string[] = [];
  if (deps.git === false) out.push(RUNTIME_DEP_BINARY.git);
  if (deps.rg === false) out.push(RUNTIME_DEP_BINARY.rg);
  if (deps.sh === false) out.push(RUNTIME_DEP_BINARY.sh);
  if (deps.bash === false) out.push(RUNTIME_DEP_BINARY.bash);
  return out;
}

/** Режим предъявления тулов `search`: тул каталога deferred-тулов. */
export interface ComposerToolsCatalogTool {
  name: string;
  description?: string;
}

/** Группа каталога deferred-тулов (capability или MCP-сервер). */
export interface ComposerToolsCatalogGroup {
  label: string;
  tools: ComposerToolsCatalogTool[];
  /**
   * Суммарная частота использования тулов группы по истории сессии
   * (`countToolUsage`); 0/не задано — группа не использовалась (новая сессия).
   * По ней каталог деградирует: чаще используемые группы дольше остаются
   * полными и идут первыми.
   */
  usage?: number;
}

/** Каталог deferred-тулов для блока `tools.catalog` (режим `search`). */
export interface ComposerToolsCatalog {
  groups: ComposerToolsCatalogGroup[];
}

/** Бюджет блока `tools.catalog` в токенах (оценка по chars-per-token модели). */
const TOOLS_CATALOG_BUDGET_TOKENS = 16_000;

/** Первое предложение описания тула (однострочно, с капом длины). */
function catalogFirstSentence(text: string | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const match = flat.match(/^.*?[.!?](?=\s|$)/);
  const sentence = match ? match[0] : flat;
  return sentence.length > 160 ? `${sentence.slice(0, 159).trimEnd()}…` : sentence;
}

/** ADR-071 §2.2: статус MCP-сервера в блоке `mcp.status`. */
export type ComposerMcpServerStatus = 'connected' | 'error' | 'disabled' | 'circuit-open' | 'disconnected';

/**
 * ADR-071 §2.2: данные инструмента MCP-сервера. В блок `mcp.servers` не
 * выводятся (описания и схемы параметров идут в `mcp.tools`); поле сохранено
 * для совместимости модели данных.
 */
export interface ComposerMcpServerTool {
  name: string;
  description?: string;
  /**
   * Advisory-пометка: в описании/имени инструмента найдены признаки prompt
   * injection (детектор ru+en в `McpManager`). В промпт-блок не выводится
   * (список тулов из `mcp.servers` убран); флаг остаётся в модели данных.
   */
  suspicious?: { matches: string[] };
}

/**
 * ADR-071 §2.2: данные MCP-сервера для промпта. Собираются вызывающей стороной
 * (оркестратором) из `McpManager` + активного набора сессии; Composer не знает
 * про MCP и работает только с этой моделью.
 */
export interface ComposerMcpServer {
  name: string;
  /** Описание из конфига (заполняется человеком). */
  description?: string;
  /** `instructions` из MCP initialize. */
  instructions?: string;
  /** Данные тулов сервера (в блок `mcp.servers` не выводятся — см. `mcp.tools`). */
  tools: ComposerMcpServerTool[];
  status: ComposerMcpServerStatus;
  /** ADR-071 §2.4: уровень сервера (`system`/`project`/`session`). */
  level?: McpServerLevel;
  /**
   * ADR-071 §2.2: причина `disabled` — конфиг, opt-out сессии, проектный
   * default или отсутствие `enabledByDefault`. `'session'` оставлен для
   * обратной совместимости с прежним значением.
   */
  disabledReason?: McpDisabledReason | 'session';
  /**
   * PROP-125: причина недоступности/деградации сервера (без секретов) —
   * выводится в блоке `mcp.status` для статуса `error`.
   */
  error?: string;
  /**
   * Advisory-пометка: в описании/`instructions` сервера найдены признаки
   * prompt injection (детектор ru+en в `McpManager`). WARN-строка ставится
   * перед `Description`/`Instructions`; контент не вырезается.
   */
  suspicious?: { matches: string[] };
}

/**
 * ADR-101 §10: минимальный «session-like» контракт Composer'а.
 *
 * Composer читает из сессии ровно пять вещей:
 * - `id` — идентификатор сессии (в контексте провайдера блока промпта,
 *   ADR-090; для шага пайплайна — `pipeline:<runId>:<nodeId>`);
 * - `settings` — роль агента (`agentRole`), язык (`language`) и override
 *   системного промпта (`systemPrompt`);
 * - `promptStates` — состояние промпта per-agent (`generation`, ADR-070 §2.4);
 * - `projectId` — привязка к проекту (блок `session.info`, ADR-040);
 * - `mode` — режим сессии (в контексте провайдера блока промпта).
 *
 * Тип построен через `Pick` от **реального** типа `Session`: совместимость
 * обычной сессии с Composer'ом гарантирована компилятором, а не соглашением.
 * Шаг пайплайна — не сессия (ADR-101 §1), поэтому исполнителю шага достаточно
 * этого контракта, а не всей сессии.
 */
export type ComposerSessionLike = Pick<Session, 'id' | 'settings' | 'promptStates' | 'projectId' | 'mode'>;

/**
 * ADR-069 §3.3/§11: результат резолва проектных инструкций для блока
 * `instructions` (тир `context`, order 15). Резолвит оркестратор (нужны
 * workspace/модель), Composer только вставляет блок.
 */
export interface ComposerInstructions {
  content: string;
  provenance?: string;
  /** Статус манифеста (`truncated`/`loaded`/…); не задан — из `content`. */
  status?: PromptManifestStatus;
}

export interface ComposerContext {
  /**
   * Сессия (или её «session-like» подобие — ADR-101 §10). Composer читает
   * только `settings`/`promptStates`/`projectId`.
   */
  session: ComposerSessionLike;
  /** Определение агента из реестра (ADR-070 §2.7). */
  agentDef?: AgentDefinition;
  /** Эффективная роль агента (message.agentRole || session.settings.agentRole). */
  agentRole?: string;
  /** Файл контекста агента (contextFile). */
  agentContextFile?: string;
  workingDir: string;
  /**
   * Корень проекта (`project.workspace`, абсолютный) — если сессия работает во
   * вторичном каталоге (git-worktree, ADR-114) и он отличается от `workingDir`.
   *
   * В `session.info` показываются **оба**: фактический рабочий каталог сессии и
   * корень проекта, иначе модель считала бы основной checkout «внешним».
   */
  projectRoot?: string;
  language: string;
  /** Для блока `[CLASSIFICATION]` (config-gate routingEnabled, ADR-034). */
  routingEnabled: boolean;
  /** Для GATEWAY-инструкции (ADR-036). */
  gatewayEnabled: boolean;
  /**
   * Правила защиты от prompt injection (`content.rules`) разрешены.
   *
   * Вычисляет вызывающий (оркестратор — из `securityConfig.promptInjection.enabled`);
   * дефолт `true`. `false` снимает и сам блок правил (защита выключена целиком,
   * как и обёртка/детект контента).
   */
  contentRulesEnabled?: boolean;
  historyMessages?: Message[];
  userId?: string;
  showInterview?: boolean;
  /**
   * Интервью уместно в этом ходе (первое сообщение сессии от пользователя).
   * Вычисляет оркестратор; прокидывается в `buildBaseBlocks`.
   */
  interviewEligible?: boolean;
  /**
   * ADR-160: выбранный провайдер памяти (имя плагина; `null` — памяти нет).
   * Блоки провайдеров памяти собираются только для этого провайдера; не
   * выбран — блоки всех провайдеров памяти исключаются.
   */
  memoryProvider?: string | null;
  /**
   * ADR-160: имена всех активных провайдеров памяти (реестр).
   * По ним блок относится к провайдеру памяти; блоки чужих плагинов не
   * фильтруются.
   */
  memoryProviders?: string[];
  /**
   * ADR-160: локальные имена тулов плагина (без namespace) — источник для
   * подстановки `{{tool:<local>}}` в содержимом блоков с provenance
   * `plugin:<name>`. Не задан — локальных тулов нет (любой плейсхолдер
   * неразрешён → блок не добавляется).
   */
  pluginLocalTools?: (pluginName: string) => readonly string[];
  /**
   * Фоновая работа разрешена в сессии — добавляет блок `background`
   * (`prompts/system/BACKGROUND.{lang}.md`): уведомление о завершении придёт
   * автоматически, статус не опрашивается. Вычисляет оркестратор.
   */
  backgroundAvailable?: boolean;
  stickyNotes?: StickyNote[];
  summaryContent?: string;
  /**
   * ADR-071 §2.4: уже загруженный проект сессии (носитель project-скоупа MCP
   * и данных `session.info`). Если задан (в т.ч. `null`) — Composer не читает
   * хранилище повторно; иначе — fallback на `projectStore.load`.
   */
  project?: Project | null;
  /**
   * ADR-070 §2.5 + ADR-071 §2.1: описания **встроенных** инструментов, реально
   * уходящие в запрос (слой `tools`, stable). Учитываются только в манифесте
   * (`tools → system → messages`), в system-текст `compose()` не входят.
   */
  tools?: Array<Record<string, unknown>>;
  /**
   * ADR-090: описания **плагинных** инструментов, реально уходящие в запрос
   * (слой `plugin.tools`, volatile). Учитываются только в манифесте
   * (`plugin.tools`), в system-текст `compose()` не входят; в
   * `staticPrefixChars` не входят (состав плагинов меняется в runtime —
   * активация/деактивация, как у MCP).
   */
  pluginTools?: Array<Record<string, unknown>>;
  /**
   * ADR-071 §2.3: фактически применённая политика **встроенных** инструментов
   * (`auto` уже разрешён вызывающей стороной в `consistency`/`available`).
   * Влияет на тир слоя `tools` и текст инструкции `tools.guide`.
   */
  toolsPolicy?: Exclude<ToolsPolicy, 'auto'>;
  /**
   * ADR-071 §2.3: фактически применённая политика **MCP**-инструментов (`auto`
   * уже разрешён). Независима от `toolsPolicy`; влияет на текст инструкции
   * `tools.guide`, но не на тиры MCP-блоков (они всегда `volatile`).
   */
  mcpPolicy?: Exclude<ToolsPolicy, 'auto'>;
  /**
   * Режим предъявления инструментов (`direct`/`search`), фактически
   * применённый к запросу (`auto` уже разрешён). В `search` добавляется блок
   * `tools.catalog`; в `direct` — нет.
   */
  toolsMode?: Exclude<ToolsMode, 'auto'>;
  /**
   * Каталог deferred-тулов (режим `search`): имя + первое предложение описания,
   * сгруппировано по capability или MCP-серверу. Пустой/отсутствующий — блок
   * `tools.catalog` не добавляется.
   */
  toolsCatalog?: ComposerToolsCatalog;
  /**
   * Режим сессии (`plan`/`act`/`yolo`): в `plan` к блоку `tools.catalog`
   * добавляется mode-заметка (`TOOLS_CATALOG_PLAN`). Не задан — без заметки.
   */
  sessionMode?: SessionMode;
  /**
   * ADR-071 §2.1: описания MCP-инструментов активных серверов сессии (слой
   * `mcp.tools`, volatile). В system-текст не входят; входят в `totalChars`, но
   * не в `staticPrefixChars` (MCP не кэшируется).
   */
  mcpTools?: Array<Record<string, unknown>>;
  /**
   * ADR-071 §2.2: данные MCP-серверов (все настроенные, включая отключённые).
   * Формируют блоки `mcp.servers` (только включённые серверы: имя/description/
   * instructions) и `mcp.status` (статус подключения всех серверов) — оба
   * **всегда `volatile`** (§2.3: MCP не кэшируется). Пустой/отсутствующий
   * список — блоки не добавляются; нет включённых серверов — нет `mcp.servers`.
   */
  mcpServers?: ComposerMcpServer[];
  /**
   * ADR-126 §11/§5: каталог скиллов — `stable` (system/project, доступные) и
   * `session` (session enable/disable + маркеры `unavailable`). Тело скиллов в
   * промпт не попадает (progressive disclosure). При `systemPrompt`-override
   * каталог не добавляется (§5).
   */
  skillsCatalog?: ComposerSkillsCatalog;
  /**
   * ADR-069 §2.1/§3: проектные инструкции (merged chain `AGENTS.md`), тир
   * `context`, order 15 (после `profile`, до `project.info`). Не добавляются
   * при `session.settings.systemPrompt` override (как `skills.catalog`).
   */
  instructions?: ComposerInstructions;
  /**
   * ADR-051: в сессии активно расписание (`cron`-источник) — добавляет
   * статическое описание системного пользователя `Scheduler` (блок `scheduler`,
   * тир `context`). При `session.settings.systemPrompt` override не добавляется.
   */
  schedulerActive?: boolean;
  /**
   * ADR-051: текущий ход инициирован планировщиком (`metadata.scheduler === true`).
   * Добавляет volatile-блок `scheduler.turn` — пояснение модели, что человек в
   * этом ходе не участвует.
   */
  schedulerCurrentTurn?: boolean;
  /**
   * ADR-071 §2.6: instance-wide отключение инструментов администратором
   * (`tools.disabled`). Непустой список добавляет в `tools.guide` строку про
   * административные ограничения (даже в режиме `consistency`).
   */
  adminDisabled?: { capabilities: string[]; tools: string[] };
  /**
   * ADR-070 §2.9.1: доступность внешних программ окружения (git/rg/sh). Непустой
   * список отсутствующих добавляет в `tools.guide` строку про зависимость
   * окружения (даже в режиме `consistency`).
   */
  envDeps?: RuntimeDeps;
  /**
   * ADR-135/PROP-135: среда исполнения инструментов — вид системного блока
   * `[СРЕДА ИСПОЛНЕНИЯ]` (`prompts/system/ENVIRONMENT.<kind>.{lang}.md`).
   *
   * Не задана — блока нет (поведение прежнее); вычисляет оркестратор из
   * эффективной конфигурации исполнения (режим + режим пула).
   */
  environmentKind?: ExecutionEnvironmentKind;
  /**
   * ADR-071 §2.6: chars-per-token для оценки `estTokens` (калибровка по usage).
   * Не задан — дефолт 4.
   */
  tokenRatio?: number;
  /**
   * ADR-070 §2.5: per-message `DebugCollector`. Передаётся оркестратором на
   * каждый ход и имеет приоритет над `deps.debugCollector` (сборка промпта —
   * общая точка, а коллектор живёт в рамках одного сообщения).
   */
  debugCollector?: DebugCollector;
  /**
   * ADR-090: текст последнего сообщения пользователя —
   * «вопрос хода», по которому идёт retrieval. Не задан — вопроса хода нет
   * (шаг пайплайна, саб-агент `task`).
   */
  query?: string;
  /**
   * ADR-090: идентификатор хода (`streamId`) — для
   * мемоизации/кэша провайдера.
   */
  turnId?: string;
  /**
   * ADR-090: метка времени хода (ISO 8601) — для оценки
   * «свежести» фактов.
   */
  timestamp?: string;
  /**
   * ADR-090: бюджет символов **одного** блока
   * провайдера (`plugins.promptBlockMaxChars`). Не задан — дефолт
   * `DEFAULT_PROMPT_BLOCK_MAX_CHARS` (4 000).
   */
  promptBlockMaxChars?: number;
}

export interface ComposedPrompt {
  /** Полный текст (stable + context + volatile). */
  system: string;
  /** Закреплённые байты кэшируемого префикса — только stable-блоки. */
  stablePrefix: string;
  /** Все блоки (включая пустые — `content === ''` не отправляется). */
  blocks: PromptBlock[];
}

export interface SystemPromptComposerDeps {
  contextBuilder: ContextBuilder;
  contextConfig?: ContextFileRepository | null;
  projectStore?: { load(id: string): Promise<Project | null> } | null;
  debugCollector?: DebugCollector;
  /**
   * ADR-090: реестр провайдеров блоков системного
   * промпта. Не задан — пустой реестр (встроенных блоков это не касается).
   */
  promptBlocks?: PromptBlockRegistry;
}

export class SystemPromptComposer {
  private readonly _contextBuilder: ContextBuilder;
  private readonly _contextConfig: ContextFileRepository | null;
  private readonly _projectStore: { load(id: string): Promise<Project | null> } | null;
  private readonly _debug: DebugCollector | undefined;
  /**
   * ADR-090: реестр провайдеров блоков. Общий с
   * загрузчиком плагинов (фасад плагина регистрирует провайдера здесь).
   */
  private readonly _promptBlocks: PromptBlockRegistry;

  constructor(deps: SystemPromptComposerDeps) {
    this._contextBuilder = deps.contextBuilder;
    this._contextConfig = deps.contextConfig ?? null;
    this._projectStore = deps.projectStore ?? null;
    this._debug = deps.debugCollector;
    this._promptBlocks = deps.promptBlocks ?? new PromptBlockRegistry();
  }

  /**
   * ADR-090: реестр провайдеров блоков системного
   * промпта (точка регистрации для фасада плагина).
   */
  get promptBlocks(): PromptBlockRegistry {
    return this._promptBlocks;
  }

  /**
   * Идемпотентно собирает промпт из состояния. Повторный вызов при том же
   * состоянии возвращает побайтово тот же результат; блоки не дописываются.
   */
  async compose(ctx: ComposerContext): Promise<ComposedPrompt> {
    const blocks = await this._collectBlocks(ctx);
    const system = joinPromptBlocks(sortPromptBlocks(blocks));
    const stablePrefix = joinPromptBlocks(
      sortPromptBlocks(blocks.filter((block) => block.tier === 'stable')),
    );

    const debug = ctx.debugCollector ?? this._debug;
    if (debug) {
      debug.captureSystemPromptParts({
        blocks: blocks.map((block) => ({
          key: block.key,
          tier: block.tier,
          chars: block.content.length,
        })),
        stablePrefixChars: stablePrefix.length,
        systemChars: system.length,
      });
    }

    return { system, stablePrefix, blocks };
  }

  /**
   * ADR-070 §2.5: манифест состава промпта. Использует тот же обход
   * источников, что и `compose()`, но **без побочных эффектов**: не вызывает
   * `captureSystemPromptParts` и не пишет состояние. Размеры блоков считаются
   * без разделителей `\n\n`, поэтому тест паритета сравнивает сумму `chars`
   * с длинами блоков (и учитывает разделители отдельно). Записи `tools`,
   * `plugin.tools` и `mcp.tools` описывают слои инструментов и в system-блоки
   * `compose()` не входят.
   */
  async manifest(ctx: ComposerContext): Promise<PromptManifest> {
    const blocks = await this._collectBlocks(ctx);
    // ADR-071 §2.6: chars-per-token для оценки (калибровка per-model).
    const ratio = ctx.tokenRatio && ctx.tokenRatio > 0 ? ctx.tokenRatio : EST_TOKENS_DIVISOR;

    // ADR-070 §2.5: порядок записей = реальный порядок отправки system-блоков
    // (`sortPromptBlocks`: тир → order), тот же, что в `compose().system`.
    const entries: PromptManifestEntry[] = sortPromptBlocks(blocks).map((block) => ({
      key: block.key,
      label: promptBlockLabel(block.key, this._promptBlocks.get(block.key)?.title),
      tier: block.tier,
      order: block.order,
      chars: block.content.length,
      estTokens: Math.ceil(block.content.length / ratio),
      status: block.status ?? (block.content === '' ? 'empty' : 'loaded'),
      source: 'system',
      ...(block.provenance ? { provenance: block.provenance } : {}),
    }));

    // ADR-070 §2.5 + ADR-071 §2.1/§2.3 + ADR-090: слои описаний инструментов —
    // отдельные записи (`tools → plugin.tools → mcp.servers → mcp.tools →
    // mcp.status → system → messages`).
    // В system-текст (`compose`) `tools`/`plugin.tools`/`mcp.tools` не входят, но
    // отражаются в манифесте и учитываются в общих размерах.
    //  - `tools` (встроенные) — `stable` в `consistency`, `context` в `available`
    //    (состав зависит от режима/роли); в staticPrefix входит только в stable;
    //  - `plugin.tools` (плагинные тулы) — `volatile`, в staticPrefix НЕ входит
    //    (состав плагинов меняется в runtime);
    //  - `mcp.tools` (MCP активных серверов) — `volatile`, в staticPrefix НЕ входит.
    // `tools` вставляется в конце своего тира (перед записями более поздних
    // тиров), `plugin.tools` — сразу после `tools` (до MCP-региона),
    // `mcp.tools` — сразу после блока `mcp.servers` (или после `plugin.tools`,
    // если серверов нет), чтобы MCP-регион шёл после встроенных и плагинных
    // инструментов. `role` остаётся первой записью.
    const toolsPolicy = ctx.toolsPolicy ?? 'consistency';
    const mcpPolicy = ctx.mcpPolicy ?? 'consistency';
    const toolsMode = ctx.toolsMode;
    const toolsTier: PromptTier = toolsPolicy === 'available' ? 'context' : 'stable';
    const toolsChars = ctx.tools && ctx.tools.length > 0 ? JSON.stringify(ctx.tools).length : 0;
    const pluginToolsChars =
      ctx.pluginTools && ctx.pluginTools.length > 0 ? JSON.stringify(ctx.pluginTools).length : 0;
    const mcpToolsChars = ctx.mcpTools && ctx.mcpTools.length > 0 ? JSON.stringify(ctx.mcpTools).length : 0;
    const toolsEntry: PromptManifestEntry = {
      key: 'tools',
      label: PROMPT_BLOCK_LABELS.tools ?? 'Tool descriptions',
      tier: toolsTier,
      chars: toolsChars,
      estTokens: Math.ceil(toolsChars / ratio),
      status: toolsChars === 0 ? 'empty' : 'loaded',
      provenance: 'tools',
      source: 'tools',
    };
    const pluginToolsEntry: PromptManifestEntry = {
      key: 'plugin.tools',
      label: PROMPT_BLOCK_LABELS['plugin.tools'] ?? 'Plugin tools',
      tier: 'volatile',
      chars: pluginToolsChars,
      estTokens: Math.ceil(pluginToolsChars / ratio),
      status: pluginToolsChars === 0 ? 'empty' : 'loaded',
      provenance: 'plugin.tools',
      source: 'plugin.tools',
    };
    const mcpToolsEntry: PromptManifestEntry = {
      key: 'mcp.tools',
      label: PROMPT_BLOCK_LABELS['mcp.tools'] ?? 'MCP tools',
      tier: 'volatile',
      chars: mcpToolsChars,
      estTokens: Math.ceil(mcpToolsChars / ratio),
      status: mcpToolsChars === 0 ? 'empty' : 'loaded',
      provenance: 'mcp.tools',
      source: 'mcp.tools',
    };
    // `entries` отсортированы `sortPromptBlocks` (tier → order). Вставляем `tools`
    // после всех записей своего и более ранних тиров (в конец своего тира),
    // `plugin.tools` — сразу после `tools`, `mcp.tools` — сразу после
    // `mcp.servers` (MCP-регион: servers → tools → status), либо сразу после
    // `plugin.tools`, если серверов нет. `role` — первая.
    const tierRank: Record<PromptTier, number> = { stable: 0, context: 1, volatile: 2 };
    const toolsInsertIndex = entries.filter((entry) => tierRank[entry.tier] <= tierRank[toolsTier]).length;
    entries.splice(toolsInsertIndex, 0, toolsEntry);
    // ADR-090: слой плагинных тулов — запись появляется только при непустом
    // составе (в отличие от `tools`/`mcp.tools`, которые есть всегда).
    let pluginToolsInserted = false;
    if (pluginToolsChars > 0) {
      entries.splice(toolsInsertIndex + 1, 0, pluginToolsEntry);
      pluginToolsInserted = true;
    }
    const mcpServersIndex = entries.findIndex((entry) => entry.key === 'mcp.servers');
    const mcpToolsInsertIndex = mcpServersIndex >= 0
      ? mcpServersIndex + 1
      : toolsInsertIndex + 1 + (pluginToolsInserted ? 1 : 0);
    entries.splice(mcpToolsInsertIndex, 0, mcpToolsEntry);

    const nonEmpty = blocks.filter((block) => block.content !== '');
    const totalChars =
      nonEmpty.reduce((sum, block) => sum + block.content.length, 0)
      + toolsChars
      + pluginToolsChars
      + mcpToolsChars;
    // ADR-071 §2.1/§2.3 + ADR-090: MCP-блоки (`mcp.servers`/`mcp.tools`/
    // `mcp.status`) и слой `plugin.tools` всегда volatile и в кэшируемый
    // stable-префикс не входят; `tools` в режиме `available` (context) — тоже.
    const staticPrefixChars =
      nonEmpty
        .filter((block) => block.tier === 'stable')
        .reduce((sum, block) => sum + block.content.length, 0)
      + (toolsTier === 'stable' ? toolsChars : 0);

    const agentRole = ctx.agentRole ?? ctx.agentDef?.id ?? ctx.session.settings.agentRole;
    const generation = ctx.session.promptStates?.[agentKeyOf(agentRole)]?.generation;

    return {
      ...(generation != null ? { generation } : {}),
      totalChars,
      estTokens: Math.ceil(totalChars / ratio),
      staticPrefixChars,
      toolsPolicy,
      mcpPolicy,
      ...(toolsMode ? { toolsMode } : {}),
      // ADR-071 §2.6: применённый chars-per-token — признак оценочности.
      ratio,
      entries,
    };
  }

  /**
   * Общий обход источников для `compose()` и `manifest()`: базовые блоки из
   * ContextBuilder + блоки Composer (content.rules/gateway/plan.guide/
   * mode.policy/classification/session.info). Возвращает блоки в порядке добавления
   * (сортировка по тирам — на вызывающей стороне).
   */
  private async _collectBlocks(ctx: ComposerContext): Promise<PromptBlock[]> {
    const session = ctx.session;
    const lang = ctx.language || session.settings.language || 'ru';
    const agentRole = ctx.agentRole ?? ctx.agentDef?.id ?? session.settings.agentRole;
    const agentContextFile = ctx.agentContextFile ?? ctx.agentDef?.contextFile;

    // 1. Базовые блоки (role/additional/profile/project/sticky/participants/
    //    summary/interview) — из ContextBuilder. `session.settings.systemPrompt`
    //    override заменяет базу целиком (сохранение семантики среза 1).
    const override = session.settings.systemPrompt?.trim();
    const baseBlocks: PromptBlock[] = override
      ? [{ key: 'override', tier: 'stable', order: 5, content: override, provenance: 'session.settings.systemPrompt' }]
      : await this._contextBuilder.buildBaseBlocks({
          agentRole,
          agentContextFile,
          historyMessages: ctx.historyMessages,
          userId: ctx.userId,
          projectName: session.projectId,
          language: lang,
          showInterview: ctx.showInterview,
          interviewEligible: ctx.interviewEligible,
          backgroundAvailable: ctx.backgroundAvailable,
          stickyNotes: ctx.stickyNotes,
          summaryContent: ctx.summaryContent,
        });

    // Проект: используем уже загруженный вызывающей стороной (ADR-071 §2.4);
    // `projectStore` — fallback при отсутствии переданного значения.
    let project: Project | null;
    if (ctx.project !== undefined) {
      project = ctx.project;
    } else {
      project = null;
      if (session.projectId && this._projectStore) {
        try {
          project = await this._projectStore.load(session.projectId);
        } catch {
          project = null;
        }
      }
    }

    const extraBlocks: PromptBlock[] = [];

    // Правила защиты от prompt injection — **один** системный блок, а не часть
    // ролей (`prompts/system/CONTENT_RULES.{lang}.md`). Гейты: правила включены
    // (`contentRulesEnabled !== false`) и текст непустой. Наличие инструментов в
    // запросе гейтом **не** является: в основном ходе composer собирается до
    // `select()`, и блок иначе не попадал в промпт; сами правила объясняют
    // модельному поведению и без вызовов. Блок лежит в `extraBlocks`, поэтому
    // добавляется и при `session.settings.systemPrompt` override (как
    // `gateway`/`mode.policy`).
    if (ctx.contentRulesEnabled !== false) {
      const contentRules = this._contextConfig?.getContentRules(lang) ?? '';
      if (contentRules) {
        extraBlocks.push({
          key: 'content.rules',
          tier: 'stable',
          order: 12,
          content: contentRules,
          provenance: 'prompts/system/CONTENT_RULES',
        });
      }
    }

    // ADR-036: инструкция по обфусцированным секретам (stable).
    if (ctx.gatewayEnabled) {
      extraBlocks.push({
        key: 'gateway',
        tier: 'stable',
        order: 30,
        content: this._getGatewayInstructions(lang),
        provenance: 'prompts/system/GATEWAY',
      });
    }

    // ADR-039: постоянная инструкция по ведению плана/todo (stable).
    extraBlocks.push({
      key: 'plan.guide',
      tier: 'stable',
      order: 40,
      content: this._contextConfig?.getPlanGuide(lang) ?? '',
      provenance: 'prompts/system/PLAN_GUIDE',
    });

    // ADR-070 §3.1 (строка 5): политика режимов — константа сессии (stable).
    // Режим/план/todo передаются chronological-сообщениями (state-messages.ts),
    // а не блоками system, поэтому смена режима не инвалидирует stable-префикс.
    extraBlocks.push({
      key: 'mode.policy',
      tier: 'stable',
      order: 45,
      content: this._contextConfig?.getModePolicy(lang) ?? '',
      provenance: 'prompts/system/MODE_POLICY',
    });

    // ADR-135/PROP-135: среда исполнения инструментов — где физически
    // исполняются команды и файловые операции (inline / контейнер исполнителя
    // на инстанс / на проект). Среда — константа процесса (топология задаётся
    // при старте, инвариант 24), поэтому блок **stable** и стоит сразу после
    // политики режимов с её блоком границ (`mode.policy`). Тир `stable` всегда
    // идёт раньше тира `context` (ADR-070 §2.1), поэтому перед `session.info`.
    //
    // Блок добавляется **всегда** (если текст непустой): ограничения среды —
    // факт инстанса, а не содержимое роли. Override пользователя
    // (`session.settings.systemPrompt`) его не отменяет — как и `gateway`/
    // `mode.policy`.
    const environmentKind = ctx.environmentKind;
    if (environmentKind) {
      const environment = this._contextConfig?.getEnvironment(environmentKind, lang) ?? '';
      if (environment) {
        extraBlocks.push({
          key: 'environment',
          tier: 'stable',
          order: 46,
          content: environment,
          provenance: `prompts/system/ENVIRONMENT.${environmentKind}`,
        });
      }
    }

    // ADR-126 §5: каталог скиллов — только name + краткое description
    // (progressive disclosure). `stable` — system/project-скиллы (константа
    // сессии), `session` — session enable/disable и маркеры `unavailable`.
    // При `session.settings.systemPrompt` override каталог не добавляется.
    if (!override && ctx.skillsCatalog) {
      const skillsStable = formatSkillsCatalogBlock(ctx.skillsCatalog.stable, lang, 'stable');
      if (skillsStable) {
        extraBlocks.push({
          key: 'skills.catalog',
          tier: 'stable',
          order: 35,
          content: skillsStable,
          provenance: 'skills.catalog',
        });
      }
      const skillsSession = formatSkillsCatalogBlock(ctx.skillsCatalog.session, lang, 'session');
      if (skillsSession) {
        extraBlocks.push({
          key: 'skills.catalog.session',
          tier: 'volatile',
          order: 55,
          content: skillsSession,
          provenance: 'skills.catalog.session',
        });
      }
    }

    // Уведомление об обрезке проектных инструкций (order 14, перед
    // `instructions`=15): статус `truncated` даёт резолвер инструкций.
    if (!override && ctx.instructions?.status === 'truncated') {
      const truncatedNotice = this._contextConfig?.getInstructionsTruncatedNotice(lang) ?? '';
      if (truncatedNotice) {
        extraBlocks.push({
          key: 'instructions.truncated',
          tier: 'context',
          order: 14,
          content: truncatedNotice,
          provenance: 'prompts/system/INSTRUCTIONS_TRUNCATED',
        });
      }
    }

    // ADR-069 §2.1/§3: проектные инструкции (merged chain AGENTS.md) — тир
    // `context`, order 15 (после `profile`(10), до `project.info`(20)).
    // При `session.settings.systemPrompt` override не добавляются (как каталог
    // скиллов): override заменяет систему целиком.
    if (!override && ctx.instructions?.content) {
      extraBlocks.push({
        key: 'instructions',
        tier: 'context',
        order: 15,
        content: ctx.instructions.content,
        provenance: ctx.instructions.provenance ?? 'instructions',
        ...(ctx.instructions.status ? { status: ctx.instructions.status } : {}),
      });
    }

    // ADR-051: в сессии активно расписание (`cron`) — статическое описание
    // системного пользователя `Scheduler` (тир `context`, order 16, после
    // instructions). При `systemPrompt` override не добавляется (как
    // instructions/каталог скиллов). Пустой ассет — блок не добавляется.
    if (!override && ctx.schedulerActive) {
      const schedulerNotice = this._contextConfig?.getSchedulerNotice(lang) ?? '';
      if (schedulerNotice) {
        extraBlocks.push({
          key: 'scheduler',
          tier: 'context',
          order: 16,
          content: schedulerNotice,
          provenance: 'prompts/system/SCHEDULER',
        });
      }
    }

    // ADR-051: текущий ход инициирован планировщиком — volatile-пояснение, что
    // человек в этом ходе не участвует (в отличие от статического `scheduler`,
    // описывающего самого системного пользователя). При `systemPrompt` override
    // не добавляется (как прочие Composer-блоки).
    if (!override && ctx.schedulerCurrentTurn) {
      const turnNotice = this._contextConfig?.getSchedulerTurnNotice(lang) ?? '';
      if (turnNotice) {
        extraBlocks.push({
          key: 'scheduler.turn',
          tier: 'volatile',
          order: 40,
          content: turnNotice,
          provenance: 'prompts/system/SCHEDULER_TURN',
        });
      }
    }

    // ADR-071 §2.2/§2.3: MCP-блоки всегда volatile — MCP не участвует в
    // prompt-cache (состав динамичен: серверы включаются/выключаются, статус
    // меняется), поэтому ни `mcp.servers`, ни `mcp.status` не должны попадать
    // в stable-префикс. Политики `tools.policy`/`mcp.policy` на тир не влияют.
    if (ctx.mcpServers && ctx.mcpServers.length > 0) {
      // ADR-071 §2.2: `mcp.servers` — только включённые серверы (тулы
      // отключённых серверов в запросе отсутствуют, их описания в промпт не
      // попадают). Отключённые видны в `mcp.status` с причиной.
      const enabledServers = ctx.mcpServers.filter((server) => server.status !== 'disabled');
      if (enabledServers.length > 0) {
        extraBlocks.push({
          key: 'mcp.servers',
          tier: 'volatile',
          order: 50,
          content: this._buildMcpServersBlock(enabledServers, lang),
          provenance: 'mcp.servers',
        });
      }
      extraBlocks.push({
        key: 'mcp.status',
        tier: 'volatile',
        order: 70,
        content: this._buildMcpStatusBlock(ctx.mcpServers, lang),
        provenance: 'mcp.status',
      });
    }

    // ADR-071 §2.3/§2.6 + ADR-070 §2.9.1: блок добавляется, если **любая** из
    // политик сужает состав до доступных (`available` — встроенные и/или MCP),
    // и/или есть instance-wide отключения администратора (`tools.disabled`),
    // и/или в окружении отсутствуют программы (`git`/`rg`/`sh`) — тогда модель
    // предупреждена об ограничениях даже в `consistency`.
    const toolsRestricted = (ctx.toolsPolicy ?? 'consistency') === 'available';
    const mcpRestricted = (ctx.mcpPolicy ?? 'consistency') === 'available';
    if (
      toolsRestricted
      || mcpRestricted
      || hasAdminDisabled(ctx.adminDisabled)
      || hasMissingDeps(ctx.envDeps)
    ) {
      extraBlocks.push({
        key: 'tools.guide',
        tier: 'context',
        order: 25,
        content: this._buildToolsGuideBlock(
          lang,
          { builtin: toolsRestricted, mcp: mcpRestricted },
          ctx.adminDisabled,
          ctx.envDeps,
        ),
        provenance: 'inline',
      });
    }

    // Режим предъявления тулов `search`: каталог deferred-тулов (volatile —
    // состав зависит от загруженного набора и реестра). В `direct` не
    // добавляется.
    if (ctx.toolsMode === 'search' && ctx.toolsCatalog && ctx.toolsCatalog.groups.length > 0) {
      extraBlocks.push({
        key: 'tools.catalog',
        tier: 'volatile',
        order: 60,
        content: this._buildToolsCatalogBlock(ctx.toolsCatalog, lang, ctx.sessionMode, ctx.tokenRatio),
        provenance: 'tools.catalog',
      });
    }

    // ADR-034: инструкция classify_conversation — config-gate routingEnabled (volatile).
    // Текст — prompt-ассет prompts/system/CLASSIFICATION.{lang}.md (переопределяемый).
    if (ctx.routingEnabled) {
      extraBlocks.push({
        key: 'classification',
        tier: 'volatile',
        order: 80,
        content: this._contextConfig?.getClassificationInstructions(lang) ?? '',
        provenance: 'prompts/system/CLASSIFICATION',
      });
    }

    // ADR-040: информация о сессии — проект/рабочий каталог/ограничения (context).
    extraBlocks.push({
      key: 'session.info',
      tier: 'context',
      order: 30,
      content: this._buildSessionContext(session, ctx.workingDir, project, lang, ctx.projectRoot),
      provenance: session.projectId ? `projects/${session.projectId}` : 'session.info',
    });

    // ADR-090: блоки от зарегистрированных провайдеров.
    // Правила (зафиксированы здесь и в ADR-090):
    //  - при `session.settings.systemPrompt` override блоки провайдеров **не
    //    добавляются** (то же правило, что для `instructions`/`skills.catalog`:
    //    пользовательский промпт заменяет систему целиком);
    //  - тир `stable` провайдеру запрещён (отказ на регистрации, не понижение);
    //  - ошибка провайдера → `warning` в лог, блок пустой, **ход не падает**;
    //  - пустой результат → блок со `status: 'empty'` (в промпт не попадает);
    //  - содержимое длиннее бюджета (`plugins.promptBlockMaxChars`) → хост
    //    обрезает (голова+хвост с маркером) и ставит `status: 'truncated'`.
    const providerBlocks = await this._collectProviderBlocks(ctx, override);
    extraBlocks.push(...providerBlocks);

    return [...baseBlocks, ...extraBlocks];
  }

  /**
   * ADR-090: блоки провайдеров блоков системного промпта.
   *
   * Провайдеры обходятся в порядке регистрации; итоговый порядок блоков
   * определяет `sortPromptBlocks` (тир → `order`, tie-break — регистрация).
   */
  private async _collectProviderBlocks(
    ctx: ComposerContext,
    override: string | undefined,
  ): Promise<PromptBlock[]> {
    const registrations = this._promptBlocks.list();
    if (registrations.length === 0) return [];
    // Override пользователя заменяет системный промпт целиком — блоки
    // провайдеров не добавляются (как `instructions`/`skills.catalog`).
    if (override) return [];
    // ADR-160: блоки провайдеров памяти собираются ТОЛЬКО для выбранного
    // провайдера (`memoryProvider`); провайдер не выбран — блоки всех
    // провайдеров памяти исключаются. Остальные плагины не затрагиваются.
    const memoryProviders = ctx.memoryProviders ?? [];
    const selectedMemoryProvider = ctx.memoryProvider ?? null;

    const budget = ctx.promptBlockMaxChars ?? DEFAULT_PROMPT_BLOCK_MAX_CHARS;
    const providerCtx = this._providerContext(ctx);
    const blocks: PromptBlock[] = [];

    for (const registration of registrations) {
      const memoryOwner = memoryPluginBlockOwner(registration, memoryProviders);
      if (memoryOwner !== null && memoryOwner !== selectedMemoryProvider) continue;
      const { provider } = registration;
      let content = '';
      let status: PromptManifestStatus | undefined;
      let provenance = registration.provenance;
      let meta: Record<string, unknown> | undefined;

      try {
        const loaded = await provider.load(providerCtx);
        if (loaded == null) {
          content = '';
        } else if (typeof loaded === 'string') {
          content = loaded;
        } else {
          content = loaded.content ?? '';
          provenance = loaded.provenance ?? provenance;
          status = loaded.status;
          meta = extractProviderBlockMeta(loaded.meta);
        }
      } catch (err) {
        // Деградация: ошибка провайдера не роняет ход (ADR-090).
        warning(
          'PROMPT',
          `Провайдер блока промпта «${provider.key}» завершился ошибкой: ` +
          `${err instanceof Error ? err.message : String(err)} — блок пуст, ход продолжается.`,
        );
        content = '';
        status = 'empty';
      }

      if (content === '') {
        blocks.push({
          key: provider.key,
          tier: provider.tier,
          order: provider.order,
          content: '',
          ...(provenance ? { provenance } : {}),
          status: status ?? 'empty',
          source: 'provider',
        });
        continue;
      }

      // ADR-160: блоки плагинов (`provenance: plugin:<name>`) пишут имена тулов
      // плейсхолдерами `{{tool:<local>}}` — плагин не знает свой namespace.
      // Хост подставляет полное имя тула; неразрешённый плейсхолдер → блок не
      // добавляется (fail-closed) + предупреждение в лог.
      const pluginName = provenance?.startsWith('plugin:')
        ? provenance.slice('plugin:'.length)
        : undefined;
      if (pluginName !== undefined) {
        const localTools = ctx.pluginLocalTools?.(pluginName) ?? [];
        const substituted = substitutePluginToolPlaceholders(content, pluginName, localTools);
        if (substituted.content === null) {
          warning(
            'PROMPT',
            `Блок промпта «${provider.key}» плагина «${pluginName}» содержит ` +
            `неразрешённые плейсхолдеры инструментов: ${substituted.unresolved.join(', ')} — ` +
            'блок исключён из промпта.',
          );
          continue;
        }
        content = substituted.content;
      }

      // Бюджет символов блока: провайдер обязан уложиться, иначе хост обрезает
      // (голова+хвост с маркером усечения — как у проектных инструкций,
      // ADR-069 §5.1; маркер свой: блок провайдера не файл, `read_file` здесь
      // неуместен).
      if (content.length > budget) {
        const truncated = truncateHeadTailWithMarker(
          content,
          budget,
          PROVIDER_BLOCK_HEAD_RATIO,
          PROVIDER_BLOCK_TAIL_RATIO,
          (offset, limit) =>
            `\n\n[TRUNCATED: блок «${provider.key}» обрезан хостом ` +
            `(бюджет ${budget} символов; строк пропущено: ${limit})]\n\n`,
        );
        blocks.push({
          key: provider.key,
          tier: provider.tier,
          order: provider.order,
          content: truncated.content,
          ...(provenance ? { provenance } : {}),
          ...(meta ? { meta } : {}),
          status: 'truncated',
          source: 'provider',
        });
        continue;
      }

      blocks.push({
        key: provider.key,
        tier: provider.tier,
        order: provider.order,
        content,
        ...(provenance ? { provenance } : {}),
        ...(status ? { status } : {}),
        ...(meta ? { meta } : {}),
        source: 'provider',
      });
    }

    return blocks;
  }

  /**
   * ADR-090: узкий контекст вызова провайдера.
   *
   * Только DTO: история сессии наружу не отдаётся (контракт должен оставаться
   * сериализуемым, ADR-090).
   */
  private _providerContext(ctx: ComposerContext): PromptBlockContext {
    const agentRole = ctx.agentRole ?? ctx.agentDef?.id ?? ctx.session.settings.agentRole ?? '';
    const language = ctx.language || ctx.session.settings.language || 'ru';
    const projectId = ctx.session.projectId;
    return {
      sessionId: ctx.session.id,
      agentRole,
      language,
      ...(projectId ? { projectId } : {}),
      mode: ctx.session.mode ?? 'act',
      ...(ctx.query ? { query: ctx.query } : {}),
      ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
      ...(ctx.timestamp ? { timestamp: ctx.timestamp } : {}),
    };
  }

  /**
   * ADR-036: GATEWAY-инструкция — делегирует ContextBuilder (тот читает
   * prompts/system/GATEWAY.{lang}.md через ContextConfig).
   */
  private _getGatewayInstructions(lang: string): string {
    return this._contextBuilder.getGatewayInstructions(lang);
  }

  /**
   * ADR-071 §2.2: volatile-блок `mcp.servers` — по каждому включённому серверу
   * имя, уровень, описание и `instructions`. Список тулов в блок не входит:
   * их имена, описания и схемы параметров уже есть в `mcp.tools` (дубль не
   * нужен). Сервер без описания/instructions всё равно присутствует (имя).
   * Пустых блоков не бывает: метод вызывается только при непустом списке
   * включённых серверов.
   */
  private _buildMcpServersBlock(servers: ComposerMcpServer[], lang: string): string {
    const en = lang === 'en';
    const lines: string[] = [en ? '[MCP SERVERS]' : '[MCP-СЕРВЕРЫ]'];

    for (const server of servers) {
      lines.push('');
      lines.push(`## ${server.name}`);
      if (server.level) {
        lines.push(`${en ? 'Level' : 'Уровень'}: ${server.level}`);
      }
      // Advisory: признаки prompt injection в описании/`instructions` сервера —
      // строка идёт перед `Description`/`Instructions`, контент не меняется.
      if (server.suspicious && server.suspicious.matches.length > 0) {
        lines.push(buildWarnLine(server.suspicious.matches));
      }
      if (server.description) {
        lines.push(`${en ? 'Description' : 'Описание'}: ${server.description}`);
      }
      if (server.instructions) {
        lines.push(`${en ? 'Instructions' : 'Инструкции'}: ${server.instructions}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * ADR-071 §2.2: volatile-блок `mcp.status` — статус подключения по каждому
   * серверу (`connected`/`error`/`disabled`/`circuit-open`/`disconnected`). Для
   * `disabled` добавляется причина (opt-out сессии / не разрешён проектом / не
   * включён по умолчанию).
   */
  private _buildMcpStatusBlock(servers: ComposerMcpServer[], lang: string): string {
    const en = lang === 'en';
    const reasonText = (reason: ComposerMcpServer['disabledReason']): string => {
      if (reason === 'session') return en ? 'not enabled in session' : 'не включён в сессии';
      if (reason === 'session_optout') {
        return en ? 'disabled in session (opt-out)' : 'отключён в сессии (opt-out)';
      }
      if (reason === 'project_disabled') {
        return en ? 'not enabled in project' : 'не включён в проекте';
      }
      if (reason === 'not_default') {
        return en ? 'not enabled by default' : 'не включён по умолчанию';
      }
      return '';
    };

    const lines: string[] = [en ? '[MCP STATUS]' : '[СТАТУС MCP]'];
    for (const server of servers) {
      const parts: string[] = [];
      if (server.status === 'disabled') {
        const reason = reasonText(server.disabledReason);
        if (reason) parts.push(reason);
      }
      // PROP-125: причина недоступности/деградации сервера (`error`).
      if (server.status === 'error' && server.error) {
        parts.push(`${en ? 'reason' : 'причина'}=${formatMcpErrorReason(server.error)}`);
      }
      if (server.level) {
        parts.push(`${en ? 'level' : 'уровень'}=${server.level}`);
      }
      const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
      lines.push(`- ${server.name}: ${server.status}${suffix}`);
    }

    return lines.join('\n');
  }

  /**
   * Режим предъявления тулов `search`: volatile-блок `tools.catalog` —
   * deferred-тулы (имя + первое предложение описания), сгруппированные по
   * capability или MCP-серверу. Бюджет — `TOOLS_CATALOG_BUDGET_TOKENS` (в
   * символах: `TOOLS_CATALOG_BUDGET_TOKENS × chars-per-token`).
   *
   * Деградация по группам с приоритетом по частоте использования:
   *  1. порядок групп — `usage` desc, при равенстве размер группы desc, затем
   *     label asc (детерминизм);
   *  2. попытка «все полные»; не влезает — схлопываем в «только имена» группы
   *     с наименьшим `usage` (при равенстве — самые большие), пока не влезет;
   *  3. если и это не влезает — обрезка «… N more; use tool_search».
   *
   * Группы с `usage = 0` (новая сессия) схлопываются первыми — это и есть
   * fallback на «размер».
   */
  private _buildToolsCatalogBlock(
    catalog: ComposerToolsCatalog,
    lang: string,
    sessionMode?: SessionMode,
    tokenRatio?: number,
  ): string {
    const en = lang === 'en';
    // ADR-071 §2.6: бюджет в токенах → в символах по chars-per-token модели.
    const ratio = tokenRatio && tokenRatio > 0 ? tokenRatio : DEFAULT_CHARS_PER_TOKEN;
    const budgetChars = TOOLS_CATALOG_BUDGET_TOKENS * ratio;
    // Заголовок и инструкция — системный контекстный файл
    // (`prompts/system/TOOLS_CATALOG.{lang}.md`); fallback — прежний текст.
    const fallbackHeader = en
      ? '[TOOLS CATALOG]\n\nThe tools below are not loaded into the request. Use `tool_search` to find and load the one you need.'
      : '[КАТАЛОГ ИНСТРУМЕНТОВ]\n\nИнструменты ниже не загружены в запрос. Используй `tool_search`, чтобы найти и загрузить нужный.';
    const baseHeader = this._contextConfig?.getToolsCatalog(lang) ?? fallbackHeader;
    const planNote = sessionMode === 'plan'
      ? this._contextConfig?.getToolsCatalogPlan(lang)
      : null;
    const header = planNote ? `${baseHeader}\n\n${planNote}` : baseHeader;
    const usageOf = (group: ComposerToolsCatalogGroup): number => group.usage ?? 0;
    // Порядок показа: чаще используемые — первыми; равенство — размер desc,
    // затем label asc (детерминизм).
    const groups = [...catalog.groups].sort((a, b) => {
      const byUsage = usageOf(b) - usageOf(a);
      if (byUsage !== 0) return byUsage;
      const bySize = b.tools.length - a.tools.length;
      if (bySize !== 0) return bySize;
      return a.label.localeCompare(b.label);
    });
    const total = groups.reduce((sum, group) => sum + group.tools.length, 0);
    const render = (
      collapsed: ReadonlySet<ComposerToolsCatalogGroup>,
      limit?: number,
    ): { text: string; shown: number } => {
      const lines: string[] = [header];
      let shown = 0;
      for (const group of groups) {
        const mode = collapsed.has(group) ? 'names' : 'full';
        const groupLines: string[] = [];
        for (const tool of group.tools) {
          if (limit !== undefined && shown >= limit) break;
          const description = mode === 'full' ? catalogFirstSentence(tool.description) : '';
          groupLines.push(description ? `- ${tool.name} — ${description}` : `- ${tool.name}`);
          shown += 1;
        }
        if (groupLines.length > 0) {
          lines.push('');
          lines.push(`## ${group.label}`);
          lines.push(...groupLines);
        }
        if (limit !== undefined && shown >= limit) break;
      }
      return { text: lines.join('\n'), shown };
    };
    const collapsed = new Set<ComposerToolsCatalogGroup>();
    const full = render(collapsed);
    if (full.text.length <= budgetChars) return full.text;
    // Схлопывание в «только имена»: сначала группы с наименьшим usage, при
    // равенстве — самые большие (новая сессия: usage=0 у всех → по размеру).
    const collapseOrder = [...groups].sort((a, b) => {
      const byUsage = usageOf(a) - usageOf(b);
      if (byUsage !== 0) return byUsage;
      const bySize = b.tools.length - a.tools.length;
      if (bySize !== 0) return bySize;
      return a.label.localeCompare(b.label);
    });
    for (const group of collapseOrder) {
      collapsed.add(group);
      const candidate = render(collapsed);
      if (candidate.text.length <= budgetChars) return candidate.text;
    }
    // Все группы — только имена, и это не влезает: обрезка по числу тулов.
    const suffixFor = (shown: number): string =>
      en
        ? `\n… ${total - shown} more; use tool_search`
        : `\n… ещё ${total - shown}; используй tool_search`;
    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = render(collapsed, mid);
      if (candidate.text.length + suffixFor(mid).length <= budgetChars) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return render(collapsed, lo).text + suffixFor(lo);
  }

  /**
   * ADR-071 §2.3/§2.6: инструкция к слою инструментов. Для `available` —
   * «доступны только перечисленные» с указанием, каких инструментов касается
   * ограничение (встроенные / MCP); при административных отключениях —
   * дополнительная строка про ограничения администратора.
   */
  private _buildToolsGuideBlock(
    lang: string,
    restricted: { builtin: boolean; mcp: boolean },
    adminDisabled?: { capabilities: string[]; tools: string[] },
    envDeps?: RuntimeDeps,
  ): string {
    const lines: string[] = [];
    const anyRestricted = restricted.builtin || restricted.mcp;
    const missingDeps = missingDepsList(envDeps);
    if (lang === 'en') {
      if (anyRestricted) {
        const scope = restricted.builtin && restricted.mcp
          ? 'built-in and MCP tools'
          : restricted.builtin
            ? 'built-in tools'
            : 'MCP tools';
        lines.push(
          `[TOOLS]\n\nOnly the available ${scope} are included in this request. If a tool you need is missing, it is unavailable in the current mode or to the current agent: do not try to call it or work around the restriction — complete the available part of the work and suggest that the user switch the mode (plan/act/yolo) or delegate the task via \`@\`.`,
        );
      }
      if (hasAdminDisabled(adminDisabled)) {
        lines.push(
          'Some tools are disabled by the administrator and are not available to any agent; do not try to call them or work around this restriction.',
        );
      }
      if (missingDeps.length > 0) {
        lines.push(
          `Some tools are unavailable because the required program(s) are not installed in the environment: ${missingDeps.join(', ')}. Do not try to call them or work around this restriction; the tools will become available once the program(s) are installed.`,
        );
      }
    } else {
      if (anyRestricted) {
        const scope = restricted.builtin && restricted.mcp
          ? 'встроенные и MCP-инструменты'
          : restricted.builtin
            ? 'встроенные инструменты'
            : 'MCP-инструменты';
        lines.push(
          `[ИНСТРУМЕНТЫ]\n\nВ запросе переданы только доступные ${scope}, доступные в текущем режиме и текущему агенту. Если нужного инструмента нет — он недоступен в этом режиме или для этой роли: не пытайся вызвать его или обойти ограничение — выполни доступную часть работы и предложи пользователю переключить режим (plan/act/yolo) либо делегировать задачу через \`@\`.`,
        );
      }
      if (hasAdminDisabled(adminDisabled)) {
        lines.push(
          'Часть инструментов отключена администратором и недоступна ни одному агенту; не пытайся их вызвать или обойти это ограничение.',
        );
      }
      if (missingDeps.length > 0) {
        lines.push(
          `Часть инструментов недоступна: в окружении не установлены программы: ${missingDeps.join(', ')}. Не пытайся их вызвать или обойти это ограничение — они станут доступны после установки программ.`,
        );
      }
    }
    return lines.join('\n\n');
  }

  /**
   * ADR-040: блок «информация о сессии» — наличие/отсутствие проекта, рабочий
   * каталог и ограничения. Перенесён из `ChatOrchestrator._buildSessionContextPrompt`.
   */
  private _buildSessionContext(
    session: ComposerSessionLike,
    workingDir: string,
    project: Project | null,
    lang: string,
    projectRoot?: string,
  ): string {
    const lines: string[] = [];
    const en = lang === 'en';
    // Корень проекта показываем только если он действительно отличается от
    // фактического рабочего каталога сессии (worktree, ADR-114).
    const extraRoot = projectRoot && projectRoot !== workingDir ? projectRoot : undefined;

    if (session.projectId) {
      if (project) {
        lines.push(en ? '[SESSION INFO]' : '[ИНФОРМАЦИЯ О СЕССИИ]');
        lines.push(`${en ? 'Project' : 'Проект'}: ${project.name}`);
        lines.push(`${en ? 'Project ID' : 'ID проекта'}: ${session.projectId}`);
        lines.push(`${en ? 'Session working directory' : 'Рабочий каталог сессии'}: ${workingDir}`);
        if (extraRoot) {
          lines.push(`${en ? 'Project root' : 'Корень проекта'}: ${extraRoot}`);
        }

        // Инварианты — из списка (единый резолвер legacy/рассинхрона); формат
        // блока прежний.
        const invariants = renderProjectInvariants(normalizeProjectInvariants(project)).trim();
        if (invariants) {
          lines.push('');
          lines.push(lang === 'en' ? '[PROJECT INVARIANTS]' : '[ИНВАРИАНТЫ ПРОЕКТА]');
          lines.push(invariants);
        }
      } else {
        lines.push(en ? '[SESSION INFO]' : '[ИНФОРМАЦИЯ О СЕССИИ]');
        lines.push(en
          ? `Project: not found (id: ${session.projectId})`
          : `Проект: не найден (id: ${session.projectId})`);
        lines.push(`${en ? 'Session working directory' : 'Рабочий каталог сессии'}: ${workingDir}`);
        if (extraRoot) {
          lines.push(`${en ? 'Project root' : 'Корень проекта'}: ${extraRoot}`);
        }
      }
    } else if (en) {
      lines.push('[SESSION INFO]');
      lines.push('Project: none');
      lines.push(`Session working directory: ${workingDir}`);
      lines.push(
        'Limitations: a plan is unavailable (the plan is bound to a project). '
        + 'File and git tools operate within the working directory. Todo is available.',
      );
      lines.push(
        'If the task requires long-term work with files, git, or a plan — suggest that the user '
        + 'create a project and move the session into it.',
      );
    } else {
      lines.push('[ИНФОРМАЦИЯ О СЕССИИ]');
      lines.push('Проект: отсутствует');
      lines.push(`Рабочий каталог сессии: ${workingDir}`);
      lines.push(
        'Ограничения: план недоступен (план привязан к проекту). '
        + 'Файловые и git-инструменты работают в рамках рабочего каталога. Todo доступен.',
      );
      lines.push(
        'Если задача требует длительной работы с файлами, git или планом — предложи пользователю '
        + 'создать проект и перенести сессию в него.',
      );
    }

    // Границы периметра — тот же смысл, что в `MODE_POLICY` (`[ГРАНИЦЫ РАБОЧЕГО
    // КАТАЛОГА]`), но с фактическими путями сессии. Каталог данных инстанса
    // называем семантически (`agents/`, `secrets/`, …) — реальный `dataDir` в
    // промпт не подставляем (путь инстанса модели знать не нужно).
    lines.push('');
    lines.push(en ? '[WORKSPACE BOUNDARY]' : '[ГРАНИЦЫ РАБОЧЕГО КАТАЛОГА]');
    if (en) {
      lines.push(
        'File, search, shell and git tools work inside the session working directory and the project root.',
      );
      lines.push(
        'The instance data directory (agents/, secrets/, auth/, sessions/, projects/ of other projects) '
        + 'is outside the perimeter; access to it is only allowed on an explicit user request.',
      );
      lines.push(
        'Use relative paths from the working directory; absolute paths outside the perimeter require '
        + 'confirmation and are normally denied.',
      );
    } else {
      lines.push(
        'Файловые, поисковые, shell- и git-инструменты работают внутри рабочего каталога сессии и корня проекта.',
      );
      lines.push(
        'Каталог данных инстанса (agents/, secrets/, auth/, sessions/, projects/ других проектов) — '
        + 'вне периметра; доступ к нему — только по явной просьбе пользователя.',
      );
      lines.push(
        'Относительные пути указывай от рабочего каталога; абсолютные пути вне периметра потребуют '
        + 'подтверждения и обычно будут отклонены.',
      );
    }

    return lines.join('\n');
  }
}
