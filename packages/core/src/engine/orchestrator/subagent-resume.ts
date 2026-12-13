/**
 * ADR-095 (шаг O7): **resume-путь саб-агента** — фасадный `startSubagentResume`
 * (сигнатура сохранена, делегат в `ChatOrchestrator`), подготовка resume-прогона
 * (`_beginSubagentResumeRun`: атомарный захват блокировки, маркер `currentStream`,
 * cancel-токен, идемпотентный `finish` — шов ADR-149/ADR-155), доигрывание
 * открытых `task`-вызовов (`replayOpenTaskCalls` → шов `turn-repair`
 * `resumeOpenTaskCalls` с колбэком `replayChildResume`) и полный проход resume с
 * **ожиданием** итога (`replayChildResume`). Сборщик `subagentResumeDeps` читает
 * приватные резолверы фасада через узкий источник (`SubagentResumeDepsSource`).
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: порядок, условия,
 * события (`stream.error`, `fs.changed`), маркеры `currentStream`, cancel-токены,
 * идемпотентный `finish` и шов ADR-149/ADR-155 сохранены дословно. Внутренние
 * `this._X` заменены явными зависимостями (`SubagentResumeDeps` — функции модуля,
 * `SubagentResumeDepsSource` — то, что отдаёт фасад), методы класса остались
 * тонкими делегатами с теми же сигнатурами. Тип входа `SubagentResumeRun` переехал
 * вместе с кодом (вне блока его никто не читал).
 */
import { generateStreamId, nowISO } from '@itphx/synth-shared';
import type {
  PermissionConfig,
  ProfileStore,
  Project,
  ReasoningLevel,
  RouterConfig,
  SecurityConfig,
  Session,
  WorkspaceOutsideRootPolicy,
} from '@itphx/synth-shared';
import type { CancellationToken, BaseProvider, LLMMessage } from '../../providers/base.js';
import type { UsagePricing } from '../../providers/usage.js';
import { recordRecoveryAttempt } from '../../sessions/recovery.js';
import type { EventBus } from '../../events/bus.js';
import type { SessionManager } from '../../sessions/manager.js';
import { warning } from '../../logger.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { DoomLoopMode } from '../llm-error.js';
import type { ProviderOverrides } from './routing.js';
import type { PermissionApprovalManager } from '../permission/approval.js';
import type { PendingApprovalRepository } from '../../storage/ports/pending-approval-repository.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type { GitService } from '../../git/git-service.js';
import type { RuntimeDeps } from '../tools/runtime-deps.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { QuestionService } from '../question/service.js';
import type { MediaPrepareTarget } from '../attachments/prepare.js';
import type { SkillRuntime } from '../skills/types.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import { t as sm } from '../system-messages.js';
import { createCompressionSummarySaver } from './compression.js';
import type { SaveAssistantMessageFn } from './persistence.js';
import { resumeOpenTaskCalls, type ToolCallResult } from './turn-repair.js';
import {
  runSubagentResume,
  validateSubagentResume,
  SubagentResumeError,
  type SubagentResumeDeps as TaskSubagentResumeDeps,
  type ValidatedResume,
} from '../tools/task-resume.js';
import { buildResumeEnvelope, buildResumeFailureEnvelope } from '../tools/task/resume-envelope.js';
import type { GrantRestoredSessionAllow } from '../tools/task/types.js';

/**
 * Подготовленный resume-прогон дочерней сессии (`_beginSubagentResumeRun`):
 * `streamId`/сигнал отмены для прогона и идемпотентное завершение.
 */
export interface SubagentResumeRun {
  streamId: string;
  abortSignal: AbortSignal;
  finish: () => Promise<void>;
}

/**
 * Источник зависимостей resume-пути — сырые приватные резолверы фасада
 * (`ChatOrchestrator._subagentResumeDepsSource`). Фасад не передаёт себя:
 * модуль не знает класса и не держит ссылки на него. Значения читаются в момент
 * вызова (замыкания сборщика) — позднее связывание, ровно как прежние `this._X`.
 */
export interface SubagentResumeDepsSource {
  sessionManager: SessionManager;
  eventBus: EventBus;
  agentRegistry: AgentRegistry | undefined;
  toolRegistry: ToolRegistry | undefined;
  questionService: QuestionService | undefined;
  pendingApprovalRepository: PendingApprovalRepository | undefined;
  /** ADR-155 (аддендум B2) × ADR-029: шов «Разрешить в сессии» (правила гранта живут в фасаде). */
  grantRestoredSessionAllow?: GrantRestoredSessionAllow;
  contextConfig: ContextFileRepository | undefined;
  contextOptimizer: ContextOptimizer | undefined;
  /** ADR-119: шов сохранения резюме (приватный резолвер фасада, bound). */
  /** ADR-119: шов сохранения резюме (приватный резолвер фасада, bound). */
  saveAssistantMessage: SaveAssistantMessageFn;
  routerConfig: RouterConfig | undefined;
  securityConfig: SecurityConfig;
  permissionConfig: PermissionConfig;
  getSubagentMaxInputTokens?: () => number;
  subagentMaxInputTokens?: number;
  runtimeDeps: RuntimeDeps;
  getProtectedPaths: () => ProtectedPathsPolicy | null;
  getProtectedPathsEnabled: () => boolean;
  modelPriceLoader: ((model: string) => UsagePricing | null) | undefined;
  analytics: AnalyticsRecorder | undefined;
  loadTokenRatio: (model: string | undefined) => Promise<number | undefined> | number | undefined;
  prepareRequestMedia: (messages: LLMMessage[], session: Session | undefined, target: MediaPrepareTarget) => Promise<LLMMessage[]>;
  skillRuntime: SkillRuntime | undefined;
  projectStore: ProjectStoreLike | undefined;
  profilesStore: ProfileStore | undefined;
  workspacesRoot: string | undefined;
  sshKeyStore: SSHKeyRepository | undefined;
  gitService: GitService | undefined;
  gitLocalTimeoutMs: number | undefined;
  gitNetworkTimeoutMs: number | undefined;
  workspaceManaged: boolean;
  /** Предел вывода тулов (`tools.outputMaxLines`/`tools.outputMaxBytes`) — как у `task`. */
  toolOutputLimits?: unknown;
  getWorkspaceOutsideRootPolicy: (() => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>) | undefined;
  /** ADR-069 §7: резолвер проектных инструкций (приватный резолвер фасада, bound). */
  resolveProjectInstructions: (args: {
    session: Session;
    project: Project | null;
    workingDir: string;
    model: string | undefined;
    language: string;
  }) => Promise<{ content?: string } | undefined>;
  /** Резолвер провайдера дочерней сессии (gateway/роутер фасада, bound). */
  getProvider: (
    providerName: string,
    session: Session,
    reasoningLevel: ReasoningLevel | undefined,
    overrides: ProviderOverrides,
  ) => BaseProvider | null;
  /** Рабочий каталог дочерней сессии (приватный резолвер фасада, bound). */
  resolveWorkingDir: (session: Session, project?: Project | null) => Promise<string>;
  /** ADR-075: задан ли рабочий каталог проекта дочерней сессии (bound). */
  resolveProjectWorkspace: (session: Session, project?: Project | null) => Promise<string | null>;
  doomLoopMode: DoomLoopMode;
  /** ADR-155 п. 4: доигрывание открытых `task`-вызовов — шов `turn-repair`. */
  approvalManager: PermissionApprovalManager;
  replayInFlight: Set<string>;
  registerCancelToken: (streamId: string, token: CancellationToken) => void;
  unregisterCancelToken: (streamId: string) => void;
  streamSessions: Map<string, string>;
  /** ADR-071 §2.1: активные MCP-серверы сессии (приватный резолвер фасада, bound). */
  resolveActiveMcpServers: (session: Session) => Promise<string[]>;
}

/**
 * Зависимости resume-пути — среда оркестратора явно (надмножество доменного
 * `SubagentResumeDeps` из `tools/task-resume.ts`: добавлены только швы
 * композиционного корня — `approvalManager`, `replayInFlight`, cancel-токены,
 * `streamSessions`, резолвер активных MCP-серверов).
 */
export interface SubagentResumeDeps extends TaskSubagentResumeDeps {
  approvalManager: PermissionApprovalManager;
  replayInFlight: Set<string>;
  registerCancelToken: (streamId: string, token: CancellationToken) => void;
  unregisterCancelToken: (streamId: string) => void;
  streamSessions: Map<string, string>;
  resolveActiveMcpServers: (parent: Session) => Promise<string[]>;
}

/**
 * ADR-095 (шаг O7): сборщик зависимостей resume-пути из приватных резолверов
 * фасада (`_subagentResumeDepsSource`). Тело дословно повторяет прежний
 * `_subagentResumeDeps` (поля `saveSummary`/`subagentMaxInputTokens` готовятся
 * здесь же — `createCompressionSummarySaver`/fallback, как было).
 */
export function subagentResumeDeps(source: SubagentResumeDepsSource): SubagentResumeDeps {
  return {
    sessionManager: source.sessionManager,
    eventBus: source.eventBus,
    agentRegistry: source.agentRegistry ?? ({ get: () => undefined } as unknown as AgentRegistry),
    toolRegistry: source.toolRegistry ?? undefined,
    // ADR-155 (аддендум B1/B2): восстановление открытых вызовов resumed-ребёнка
    // идёт теми же резолверами — вопрос по durable-записи, подтверждение по
    // durable-ожиданию (хранилище то же, что у менеджера ожиданий).
    questionService: source.questionService ?? undefined,
    pendingApprovalRepository: source.pendingApprovalRepository ?? undefined,
    grantRestoredSessionAllow: source.grantRestoredSessionAllow,
    contextConfig: source.contextConfig ?? undefined,
    contextOptimizer: source.contextOptimizer ?? undefined,
    // ADR-119: авто-компактификация дочерней сессии в resume-прогоне —
    // тот же шов сохранения резюме, что у обычного `task`.
    saveSummary: createCompressionSummarySaver(source.saveAssistantMessage),
    routerConfig: source.routerConfig ?? undefined,
    securityConfig: source.securityConfig,
    permissionConfig: source.permissionConfig,
    // Предохранитель по объёму промпта resumed-саб-агента (как у `task`).
    subagentMaxInputTokens: source.getSubagentMaxInputTokens?.() ?? source.subagentMaxInputTokens,
    // ADR-070 §2.9.1: dependency-гейт и `[НЕДОСТУПНЫЕ ТУЛЫ]` resumed-саб-агента.
    runtimeDeps: source.runtimeDeps,
    shellPolicy: source.getProtectedPaths() ?? undefined,
    protectedPaths: source.getProtectedPaths() ?? undefined,
    protectedPathsEnabled: source.getProtectedPathsEnabled(),
    // ADR-070: live-стоимость resumed-саб-агента тем же загрузчиком цен.
    modelPriceLoader: source.modelPriceLoader ?? undefined,
    // ADR-102: aux-расход (fork summary) — в аналитику дочерней сессии.
    analytics: source.analytics ?? undefined,
    // ADR-071: калиброванный chars-per-token resumed-саб-агента.
    loadTokenRatio: source.loadTokenRatio,
    // ADR-115: единственный шов доставки медиа — resumed-прогон ребёнка
    // собирает свой запрос сам (своя модель/язык/каталог), правила доставки
    // (aux-модели, сжатие, материализация) берёт здесь.
    prepareRequestMedia: (messages, target) => source.prepareRequestMedia(messages, undefined, target),
    // ADR-126 §5: каталог скиллов resumed-саб-агенту + тул `skill`.
    skillRuntime: source.skillRuntime ?? undefined,
    // ADR-075/ADR-076: проектные зависимости resumed-саб-агента — те же, что у
    // обычного пути `task` (проектные тулы, workspace-политика, SSH-окружение).
    projectStore: source.projectStore ?? undefined,
    // Онбординг: resumed-саб-агент получает тот же profilesStore для `profile_update`.
    profilesStore: source.profilesStore ?? undefined,
    workspacesRoot: source.workspacesRoot,
    sshKeyStore: source.sshKeyStore ?? undefined,
    gitService: source.gitService,
    // ADR-076: таймауты git-тулов по классу операции (локальные/сетевые).
    ...(source.gitLocalTimeoutMs !== undefined
      ? { gitLocalTimeoutMs: source.gitLocalTimeoutMs }
      : {}),
    ...(source.gitNetworkTimeoutMs !== undefined
      ? { gitNetworkTimeoutMs: source.gitNetworkTimeoutMs }
      : {}),
    // Общий предел вывода тулов (`tools.outputMaxLines`/`tools.outputMaxBytes`).
    ...(source.toolOutputLimits !== undefined
      ? { toolOutputLimits: source.toolOutputLimits }
      : {}),
    workspaceManaged: source.workspaceManaged,
    getWorkspaceOutsideRootPolicy: source.getWorkspaceOutsideRootPolicy ?? undefined,
    // ADR-069 §7: резолвим проектные инструкции для ребёнка в оркестраторе
    // (в самом resume повторного резолва нет).
    getProjectInstructions: async (child, parent, workingDir) => {
      if (!parent.projectId) return undefined;
      let project: Project | null = null;
      if (source.projectStore) {
        try {
          project = await source.projectStore.load(parent.projectId);
        } catch {
          project = null;
        }
      }
      const resolved = await source.resolveProjectInstructions({
        session: child,
        project,
        workingDir,
        model: child.settings.model,
        language: child.settings.language || 'ru',
      });
      return resolved?.content;
    },
    // Пара прогона — из клона настроек ребёнка; sampling агента — overrides.
    getProvider: (child, overrides) => source.getProvider(child.settings.provider || '', child, child.settings.reasoningLevel, { topP: overrides?.topP, topK: overrides?.topK }),
    getWorkingDir: (child) => source.resolveWorkingDir(child),
    // ADR-075: workspace-гейт resumed-саб-агента — по проекту дочерней сессии.
    getWorkspaceReady: async (child) => (await source.resolveProjectWorkspace(child)) !== null,
    // Режим doom-loop (`llm.doomLoop.mode`): resumed-прогон ведёт себя так же,
    // как обычный — в `hard` он тоже останавливается с причиной `internal`.
    doomLoopMode: source.doomLoopMode,
    // Швы композиционного корня (не доменные — модуль не знает класса).
    approvalManager: source.approvalManager,
    replayInFlight: source.replayInFlight,
    registerCancelToken: source.registerCancelToken,
    unregisterCancelToken: source.unregisterCancelToken,
    streamSessions: source.streamSessions,
    resolveActiveMcpServers: source.resolveActiveMcpServers,
  };
}

/**
 * B2: возобновление прерванной/ошибочной дочерней сессии саб-агента.
 * Валидация и захват блокировки — синхронно (ошибки маппятся route-ом в
 * 400/404/409), выполнение — фоновое (mimo очереди: у дочерней сессии нет
 * своего QueueProcessor). Защита от двойного resume — acquireLock +
 * currentStream (последний также делает сессию abort-совместимой).
 *
 * ADR-149: `opts.prompt` — новые указания (в историю ребёнка пишется
 * обычное user-сообщение вместо служебного маркера), `opts.model`/
 * `opts.provider` — смена пары прогона ребёнка (настройки сессии).
 *
 * Фасад (`ChatOrchestrator.startSubagentResume`) — тонкий делегат с той же
 * сигнатурой; тело вынесено сюда (ADR-095, шаг O7).
 */
export async function startSubagentResume(
  deps: SubagentResumeDeps,
  childSessionId: string,
  opts?: {
    prompt?: string;
    model?: string;
    provider?: string;
  },
): Promise<{
  status: 'started';
  child_session_id: string;
  parent_session_id: string;
  stream_id: string;
}> {
  const { child, parent } = await validateSubagentResume(deps, childSessionId);
  // ADR-071 §2.1: resumed-саб-агент наследует MCP-скоуп родительской сессии.
  deps.mcpServers = await deps.resolveActiveMcpServers(parent);

  // Блокировка, маркер `currentStream` и cancel-токен — общий шов с
  // доигрыванием открытых `task`-вызовов (ADR-155 п. 4): второй копии
  // порядка «захват → маркер → снятие» быть не должно.
  const run = await beginSubagentResumeRun(deps,{
    childSessionId,
    parentSessionId: parent.id,
    parentProjectId: parent.projectId ?? null,
  });

  // ADR-149: смена пары прогона ребёнка — точечная правка настроек
  // (`mutateMeta`, ADR-144; `touchUpdatedAt:false` — служебная смена, время
  // сессии не двигается). Запись — только при реальном изменении.
  // Валидацию пары здесь не дублируем: резолвер провайдера в
  // `runSubagentResume` отработает и вернёт обычный failed-путь.
  const explicitProvider = opts?.provider?.trim() || undefined;
  const explicitModel = opts?.model?.trim() || undefined;
  if (explicitProvider || explicitModel) {
    try {
      await deps.sessionManager.mutateMeta(childSessionId, (meta) => {
        let changed = false;
        if (explicitProvider && meta.settings.provider !== explicitProvider) {
          meta.settings.provider = explicitProvider;
          changed = true;
        }
        if (explicitModel && meta.settings.model !== explicitModel) {
          meta.settings.model = explicitModel;
          changed = true;
        }
        if (changed) {
          // ADR-148 (этап 5): кэш занятости контекста посчитан для окна
          // прежней модели — после смены пары он неверен (замер чужой
          // модели против нового окна). Сброс — в той же точечной мутации
          // (ADR-144); DTO `context_usage` пересчитается по новой модели.
          delete meta.contextTokens;
          delete meta.contextWindow;
        }
        return changed;
      }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });
    } catch {
      // Правка настроек не удалась — продолжаем с прежней парой (резолвер
      // провайдера возьмёт фактическую).
    }
  }

  const freshChild = (await deps.sessionManager.getSession(childSessionId)) ?? child;

  void runSubagentResume(deps, {
    child: freshChild,
    parent,
    streamId: run.streamId,
    abortSignal: run.abortSignal,
    // ADR-149: указания для ребёнка (текст) — обычное user-сообщение
    // в его истории; без текста — служебный маркер resume.
    ...(opts?.prompt !== undefined ? { prompt: opts.prompt } : {}),
  })
    .catch((err) => {
      warning('ORCHESTRATOR', `subagent resume failed: ${err instanceof Error ? err.message : String(err)}`);
      deps.eventBus.publish(childSessionId, 'stream.error', {
        stream_id: run.streamId,
        error: String(err),
        error_type: 'resume_failed',
        can_retry: false,
      });
    })
    .finally(() => run.finish());

  return {
    status: 'started',
    child_session_id: childSessionId,
    parent_session_id: parent.id,
    stream_id: run.streamId,
  };
}

/**
 * ADR-149/ADR-155: подготовка resume-прогона дочерней сессии — атомарный
 * захват блокировки, маркер `currentStream` (UI видит идущий resume, сессия
 * abort-совместима) и cancel-токен.
 *
 * Шов **один** на все resume-пути: «Продолжить» (`startSubagentResume`),
 * авто-возобновление и доигрывание открытых `task`-вызовов
 * (`replayOpenTaskCalls`). Копии расходились бы в порядке «снять маркер —
 * освободить блокировку», а разъехавшийся маркер оставляет сессию «занятой».
 *
 * `finish` идемпотентен: снимает **свой** маркер (в сессии мог начаться новый
 * ход с другим `streamId`), освобождает блокировку и уведомляет UI родителя об
 * изменениях workspace (resume-ребёнок пишет файлы/git/shell — как свежий
 * `task`).
 *
 * Фасад (`ChatOrchestrator._beginSubagentResumeRun`) — тонкий делегат с той же
 * сигнатурой; тело вынесено сюда (ADR-095, шаг O7).
 */
export async function beginSubagentResumeRun(
  deps: SubagentResumeDeps,
  params: {
    childSessionId: string;
    parentSessionId: string;
    parentProjectId: string | null;
  },
): Promise<SubagentResumeRun> {
  const { childSessionId, parentSessionId, parentProjectId } = params;
  const streamId = generateStreamId();
  const processId = `resume:${streamId}`;

  // Атомарный захват — защита от гонки параллельных resume-запросов
  const acquired = await deps.sessionManager.acquireLock(childSessionId, processId);
  if (!acquired) {
    throw new SubagentResumeError('LOCKED', sm('task.resume_locked', { id: childSessionId }));
  }

  // currentStream — маркер активности для UI и abort-механики. Точечная
  // метамутация без `touchUpdatedAt`: маркер служебный, время изменения
  // сессии не сдвигается (паритет с прежним `saveSession`).
  try {
    await deps.sessionManager.mutateMeta(childSessionId, (meta) => {
      meta.currentStream = {
        streamId,
        // ADR-118 §10: id хода в UI ребёнка (совпадает с `turn.started` цикла).
        turnId: childSessionId,
        message: sm('task.resume_marker'),
        agentRole: meta.settings.agentRole,
        startedAt: nowISO(),
        cancelled: false,
        // Владелец маркера — процесс инстанса (recovery после рестарта).
        owner: deps.sessionManager.instanceId,
      };
    }, { touchUpdatedAt: false });
  } catch (err) {
    // Маркер не выставлен — блокировку держать незачем: иначе при сбое записи
    // сессия осталась бы «занятой» навсегда.
    await deps.sessionManager.releaseLock(childSessionId, processId).catch(() => false);
    throw err;
  }

  // Отмена: orchestrator.cancel(streamId) → resumeAbort.abort() →
  // runSubagent видит отмену (стрим + backoff-пауза) → finishAborted.
  const resumeAbort = new AbortController();
  const cancelToken: CancellationToken = {
    cancelled: false,
    cancel: () => {
      cancelToken.cancelled = true;
      resumeAbort.abort();
    },
  };
  deps.registerCancelToken(streamId, cancelToken);
  // «Ход → сессия»: resume-прогон тоже ход ребёнка — без записи `cancelAll`
  // не знал бы его сессию, а маркер `currentStream` остался бы после
  // остановки инстанса (снимается в `finish`).
  deps.streamSessions.set(streamId, childSessionId);

  let finished = false;
  const finish = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    // Resume-саб-агент писал файлы/git/shell — сообщаем UI об изменениях
    // workspace родительской сессии (как свежий `task`). Публикуем всегда,
    // даже при частичном/ошибочном прогоне: файлы могли измениться, а
    // лишний refresh безопасен (UI игнорирует `project_id: null`).
    deps.eventBus.publish(parentSessionId, 'fs.changed', {
      session_id: parentSessionId,
      project_id: parentProjectId,
      scope: 'all',
      tool: 'task_resume',
    });
    deps.unregisterCancelToken(streamId);
    deps.streamSessions.delete(streamId);
    try {
      // Снимаем только свой маркер (ADR-118 §10): в сессии мог уже
      // начаться новый ход с другим `streamId`. Условие — внутри мутатора
      // (решение по свежему документу), запись — только при реальном
      // изменении; `touchUpdatedAt:false` — маркер служебный.
      await deps.sessionManager.mutateMeta(childSessionId, (meta) => {
        if (meta.currentStream && meta.currentStream.streamId !== streamId) return false;
        const changed = meta.currentStream !== undefined || meta.retry !== undefined;
        meta.currentStream = undefined;
        // Прогон завершён — состояние ретрая (если было) неактуально.
        meta.retry = undefined;
        return changed;
      }, { touchUpdatedAt: false, shouldWrite: (changed) => changed });
    } catch { /* сессия могла быть удалена */ }
    try {
      await deps.sessionManager.releaseLock(childSessionId, processId);
    } catch { /* ignore */ }
  };

  return { streamId, abortSignal: resumeAbort.signal, finish };
}

/**
 * ADR-155 п. 4/6: доиграть открытые `task`-вызовы сессии — возобновить детей и
 * записать их итоги tool-результатами с теми же `tool_call_id`.
 *
 * Восстановление — **деревом от корня**: сначала оживает корень (boot
 * `resume-main` или ручное «Продолжить»), и только он закрывает свои открытые
 * вызовы, доигрывая детей. Дети, чей вызов у родителя уже закрыт («сиротские»),
 * так не поднимаются никогда — их просит человек (`task.resume_session_id`).
 *
 * Итог каждого вызова: доигранный ребёнок (`resumed`), error-конверт
 * `task.resume_failed` (`failed` — ребёнок занят/недоступен) или tombstone
 * `tool.result_lost` для прочих инструментов (`tombstoned`). Идемпотентно:
 * закрытые вызовы в следующий раз не находятся, поэтому boot и ручной повтор
 * могут звать метод подряд без двойного прогона ребёнка.
 *
 * Без `sessionManager` (оркестратор собран без хранилища — тестовые/урезанные
 * сборки) — no-op: читать историю нечем, а падать на восстановлении нельзя.
 *
 * Фасад (`ChatOrchestrator.replayOpenTaskCalls`) — тонкий делегат с той же
 * сигнатурой; тело вынесено сюда (ADR-095, шаг O7).
 */
export async function replayOpenTaskCalls(
  deps: SubagentResumeDeps,
  sessionId: string,
): Promise<{
  resumed: number;
  failed: number;
  tombstoned: number;
  expired?: number;
}> {
  if (!deps.sessionManager) return { resumed: 0, failed: 0, tombstoned: 0 };
  // Уже идёт (boot и ручной повтор одновременно) — второй проход записал бы
  // второй tool-результат на тот же вызов (протокол — ровно один).
  if (deps.replayInFlight.has(sessionId)) {
    warning('ORCHESTRATOR', `доигрывание вызовов ${sessionId} уже идёт — запрос пропущен`);
    return { resumed: 0, failed: 0, tombstoned: 0 };
  }
  deps.replayInFlight.add(sessionId);
  try {
    return await resumeOpenTaskCalls({
      sessionManager: deps.sessionManager,
      eventBus: deps.eventBus,
      sessionId,
      resumeChild: (childSessionId) => replayChildResume(deps,sessionId, childSessionId),
      // ADR-155 (аддендум B2): вызов с durable-ожиданием подтверждения boot не
      // закрывает — его закроет резолвер начала хода (`approved` → исполнение,
      // `denied` → отказ, не решено → ждёт). Истёкшее ожидание — отказ, а не
      // tombstone: гейт до исполнения означает, что инструмент не исполнялся.
      // Записи читаются **одной картой** на проход (а не поиском на каждый вызов).
      loadPendingApprovals: () => deps.approvalManager.listByCallId(sessionId),
      dropPendingApproval: (approvalId) => deps.approvalManager.removeRestored(approvalId),
    });
  } finally {
    deps.replayInFlight.delete(sessionId);
  }
}

/**
 * Возобновление ребёнка в рамках доигрывания вызова: полный проход resume с
 * **ожиданием** итога (в отличие от фонового `startSubagentResume`).
 *
 * Возвращает результат вызова или `null` — «доиграть не удалось» (turn-repair
 * закроет вызов error-конвертом `task.resume_failed` с `resume_failed: true`).
 * Наружу ничего не бросает: доигрывание — часть восстановления, его сбой не
 * должен ломать boot или ручной повтор.
 *
 * Фасад (`ChatOrchestrator._replayChildResume`) — тонкий делегат с той же
 * сигнатурой; тело вынесено сюда (ADR-095, шаг O7).
 */
export async function replayChildResume(
  deps: SubagentResumeDeps,
  parentSessionId: string,
  childSessionId: string,
): Promise<ToolCallResult | null> {
  // 1. Валидация: ребёнок существует, он дочерний, родитель жив, ребёнок
  // свободен (`currentStream`/`blocked`). Занят — доигрывать нечего: его
  // результат придёт своим путём, а вызов закроется error-конвертом.
  let validated: ValidatedResume;
  try {
    validated = await validateSubagentResume(deps, childSessionId);
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `доигрывание вызова: ребёнок ${childSessionId} не продолжается — ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  const { child, parent } = validated;
  // ADR-071 §2.1: resumed-саб-агент наследует MCP-скоуп родительской сессии.
  deps.mcpServers = await deps.resolveActiveMcpServers(parent);

  // 2. Бюджет `recovery` — та же политика, что у boot-восстановления: попытка
  // хода ребёнка считается (иначе авто-цикл «рестарт → доигрывание» не
  // ограничен). Сбой записи счётчика прогон не блокирует: от петли рестартов
  // защищает crash-loop инстанса, а не эта запись.
  try {
    await recordRecoveryAttempt(deps.sessionManager, childSessionId);
  } catch { /* счётчик не записан — доигрывание продолжаем */ }

  // 3. Блокировка + маркер активности — тот же шов, что у «Продолжить».
  let run: SubagentResumeRun;
  try {
    run = await beginSubagentResumeRun(deps,{
      childSessionId,
      parentSessionId: parent.id,
      parentProjectId: parent.projectId ?? null,
    });
  } catch (err) {
    warning(
      'ORCHESTRATOR',
      `доигрывание вызова: ребёнок ${childSessionId} занят или недоступен — ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  try {
    // 4. Ожидание итога: результат ребёнка станет результатом **своего**
    // tool-вызова (ADR-155 п. 4) — итог-конверт собирает общий хелпер.
    const resumed = await runSubagentResume(deps, {
      child,
      parent,
      streamId: run.streamId,
      abortSignal: run.abortSignal,
    });
    const envelope = buildResumeEnvelope({ childSessionId: child.id, resumed });
    return { content: envelope.content, metadata: envelope.metadata };
  } catch (err) {
    // Непредвиденная ошибка (не `SubagentResumeError` — его resume-путь
    // возвращает статусом `failed`): вызов закрывается error-конвертом,
    // наружу не бросаем.
    const reason = err instanceof Error ? err.message : String(err);
    warning('ORCHESTRATOR', `доигрывание вызова ${childSessionId} завершилось ошибкой: ${reason}`);
    const envelope = buildResumeFailureEnvelope({
      childSessionId: child.id,
      reason: sm('task.resume_failed', { type: 'resume', error: reason }),
    });
    return { content: envelope.content, metadata: envelope.metadata };
  } finally {
    await run.finish();
  }
}
