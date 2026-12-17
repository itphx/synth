/**
 * ADR-095 (шаг O8a): типы и публичные объявления оркестратора.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения и публичной
 * поверхности: фасад реэкспортирует те же имена (`export type { … } from
 * './orchestrator/types.js'`), поэтому потребители (`core/src/index.ts`,
 * `server/app/*`, тесты) не меняются.
 *
 * Здесь объявления швов и диагностики: входы/результаты (`ToolContextInput`,
 * `RepairOpenCallsTurnInput`, `ProcessMessageResult`, `RestoredApprovalOutcome`),
 * диагностика промпта (`PromptDiagnostics`), причина ask'а
 * (`PermissionGrantTrigger`), цены модели (`ModelPricing`) и внутренние типы
 * мемоизации проектных инструкций. Опции конструктора — `./options.js`
 * (`OrchestratorOptions`), рантайм-код класса — в фасаде.
 */

import type { ExecutionProfileResolution } from '../../execution/profile-binding.js';
import type { BaseProvider } from '../../providers/base.js';
import type { AuthorityTurnContext } from '../authority/turn.js';
import type { ComposerInstructions } from '../context/composer.js';
import type { InstructionsFileInfo } from '../context/instructions.js';
import type { PermissionEvaluator } from '../permission/evaluator.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import type { AgentDefinition, AuthorityPrincipal, Currency, Message, Part, PermissionConfig, PlanMode, Project, PromptHistoryInfo, PromptManifest, PromptMeta, PromptState, PromptToolDetail, Session, SessionMode, SessionWorktree } from '@itphx/synth-shared';

/**
 * ADR-029: структурная причина ask'а («виновник») для расчёта сессионного
 * гранта — те же поля, что у `ApprovalRequest.trigger`, но без
 * служебных (`messageId`/`matchedRule`): нужны только параметры подстановки и
 * вид ask'а.
 *
 * Для `execute_shell` грант **без** trigger'а не выдаётся (fail-closed):
 * паттерн «на всю команду» шире одобренного. Живая ветка всегда передаёт
 * trigger (решение permission-слоя); восстановленная после рестарта — снимок
 * trigger'а из хранилища ожиданий, а у старых записей его нет → гранта нет.
 */

export type PermissionGrantTrigger = {
  /** Параметры подстановки виновника (`{ path }`/`{ code }`/`{ command }`). */
  params?: Record<string, string>;
  /** Вид ask'а от shell-guard. */
  askKind?: 'dynamic' | 'protected' | 'mutation' | 'cwd' | 'external';
  /** Внешние пути проверки (`ShellCheckResult.askPaths`) — для `external`. */
  paths?: string[];
};

export interface ModelPricing {
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  /** Валюта цен модели; отсутствует → USD (обратная совместимость). */
  currency?: Currency;
}

export interface ProcessMessageResult {
  error?: string;
  errorType?: string;
  canRetry?: boolean;
  /**
   * `Retry-After` провайдера, мс (`retryAfterMsFromError`). Аддитивное поле: по
   * нему `QueueProcessor` считает паузу повтора (`retryDelayMs`) — иначе 429
   * лечился бы жёсткой лестницей и повтор попадал бы в тот же лимит.
   */
  retryAfterMs?: number;
}

/**
 * ADR-069 §2.1/§7: результат резолва проектных инструкций для текущего хода —
 * composer-блок, «сырой» контент (для саб-агентов) и провенанс файлов (для
 * события `context.instructions_loaded` и seed lazy-реестра).
 */
export interface ResolvedProjectInstructions {
  instructions: ComposerInstructions;
  content: string;
  files: InstructionsFileInfo[];
  /** Суммарный объём контента файлов после обрезки (символы). */
  totalChars?: number;
  /** Суммарный объём до обрезки — больше `totalMaxChars` ⇒ сработал жёсткий лимит. */
  totalRawChars?: number;
  /** Жёсткий лимит суммарного объёма (`totalMaxChars`) сработал. */
  totalLimited?: boolean;
}

/**
 * ADR-069 §3.5/R5: запись мемоизации проектных инструкций на время хода —
 * хранится только последний ход на сессию, `key` — входы, влияющие на результат.
 */
export interface InstructionsTurnMemoEntry {
  turnId: string;
  key: string;
  result: ResolvedProjectInstructions | undefined;
}

/** ADR-070 §2.5: read-only диагностика промпта для `GET /sessions/:id/prompt`. */
export interface PromptDiagnostics {  manifest: PromptManifest;
  /** ADR-070 §2.5: состав слоя истории (`messages`), зеркалит реальную отправку. */
  history: PromptHistoryInfo;
  /** Состояние промпта активного агента (null, если ещё не собирался). */
  promptState: PromptState | null;
  /** `promptMeta` последнего ответа активного агента (null, если нет). */
  lastPromptMeta: PromptMeta | null;
  /** ADR-071 §2.6: строки таблицы «Встроенные инструменты» (имя/capability/доступность). */
  toolsDetail: PromptToolDetail[];
}

/**
 * Входы сборки `ToolContext` вызова тула (`_buildToolContext`).
 *
 * Все значения известны на момент подготовки вызова: провайдер хода выбран,
 * принципал/режим зафиксированы на сообщении, рабочий каталог и профили
 * контура исполнения разрешены один раз на ход (PROP-135).
 */
export interface ToolContextInput {
  session: Session;
  message: Message;
  streamId: string;
  projectForState: Project | null;
  workingDir: string;
  allowedRoots?: string[];
  sessionWorktree?: SessionWorktree;
  provider: BaseProvider;
  providerName: string;
  modelName: string;
  /** Идентичность хода для тулов проектов/сессий (владелец + роли + группы). */
  toolPrincipal: { userId: string; roles: string[]; groups: string[] };
  effectiveAgentRole: string | undefined;
  /** ADR-069 §7: уже резолвленные проектные инструкции (в `extra`). */
  projectInstructions?: { content: string };
  /** ADR-071 §2.1: MCP-серверы эффективного набора сессии (саб-агент наследует). */
  activeMcpServers: readonly string[];
  /** PROP-135 Ф6a: эффективный профиль исполнения хода. */
  executionProfileResolution: ExecutionProfileResolution;
  /** PROP-135 (браузерный контур): эффективный браузерный профиль хода. */
  browserProfileResolution: ExecutionProfileResolution;
  workspaceReady: boolean;
  /** Публикация событий хода (`publishChunk` вызывающего). */
  publishChunk: (event: string, data: Record<string, unknown>) => void;
  /** ID собственного tool-вызова (вложенность вызовов саб-агента). */
  tcId: string;
  /** Снимок прав вызова (PROP-127 T5, по ссылке). */
  permissionRef: { config: PermissionConfig };
  /** Коллектор медиа-частей ответа хода (ADR-115 outbound). */
  outboundParts: Part[];
  sessionMode: SessionMode;
  planMode: PlanMode;
  planApproved: boolean;
  /**
   * Сигнал отмены инструментов хода («Стоп» прерывает и исполняющийся тул).
   * В цикле шага — свой контроллер хода, у переисполнения — контроллер,
   * привязанный к сигналу хода.
   */
  toolAbortController: AbortController;
}

/**
 * Входы переисполнения открытых tool-вызовов в начале хода (`_repairOpenCalls`).
 *
 * Это всё, что нужно обычному вызову тула, кроме полей самого вызова:
 * `ToolContext` собирается тем же `_buildToolContext`, поэтому переисполнение
 * идёт в том же контексте, что и исходная попытка (рабочий каталог, worktree,
 * профили контура исполнения, принципал).
 */
export interface RepairOpenCallsTurnInput extends Omit<
  ToolContextInput,
  | 'provider'
  | 'providerName'
  | 'modelName'
  | 'tcId'
  | 'projectInstructions'
  | 'permissionRef'
  | 'outboundParts'
  | 'activeMcpServers'
  | 'toolAbortController'
> {
  /** Сигнал хода: «Стоп» прерывает и переисполнение. */
  signal: AbortSignal;
  /** Permission-слой хода — тот же, что у вызовов шага. */
  permissionEvaluator: PermissionEvaluator;
  /** Эффективный конфиг прав хода (сессия → инстанс). */
  permissionConfig: PermissionConfig;
  agentDef: AgentDefinition | undefined;
  /** ADR-106 Ф4: принципал хода — для `authorityContext` проверки. */
  turnPrincipal: AuthorityPrincipal;
  /** ADR-106 Ф4 (шаг B2): потолок хода — считается один раз на ход. */
  authorityTurn: AuthorityTurnContext;
}

/**
 * Исход ответа на **восстановленное** ожидание подтверждения
 * (ADR-155, аддендум B2).
 *
 * Решение человека становится durable и исполняется резолвером начала хода;
 * вызывающий (HTTP-роут) по исходу решает, что ответить клиенту и нужно ли
 * применять прежнюю семантику гранта.
 */
export type RestoredApprovalOutcome =
  | { kind: 'deferred'; record: PendingApprovalRecord }
  | { kind: 'already_decided'; record: PendingApprovalRecord }
  | { kind: 'legacy'; record: PendingApprovalRecord }
  | { kind: 'not_replayable' }
  | { kind: 'not_recorded' };

/**
 * ADR-070 §2.6: статус ответа ассистента для строки статистики в UI.
 * - `completed` — нормальный ответ (без префикса);
 * - `cancelled` — отменён пользователем;
 * - `stopped` — остановлен (отказ в туле / блокировка);
 * - `error` — ошибка/пустой ответ LLM;
 * - `limit` — достигнут лимит итераций.
 *
 * ADR-095 (шаг 6a): тип и валидация вынесены в `orchestrator/persistence.ts`;
 * реэкспорт сохраняет прежний публичный контракт (`orchestrator.js`).
 */
export type { AssistantMessageStatus } from './persistence.js';

/**
 * ADR-107: блок памяти, ушедший в промпт хода (для телеметрии памяти).
 *
 * Публикуется из оркестратора: composition root подключает сюда запись
 * метрик (`synth_memory_context_*`), плагин памяти — через фасад.
 */
export type { MemoryContextEntry } from './phases/process-setup.js';
