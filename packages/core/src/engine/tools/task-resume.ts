/**
 * Resume прерванной/ошибочной дочерней сессии саб-агента (B2).
 *
 * Пользователь может продолжить оборванную (остановка по «Стоп») или
 * завершившуюся ошибкой провайдера дочернюю сессию:
 *  1. Валидация: сессия существует, имеет parent_id, не заблокирована,
 *     не активна (validateSubagentResume — до запуска, маппится в 400/404/409).
 *  2. В историю дочерней сессии добавляется synthetic user-маркер
 *     (task.resume_marker через SystemMessages + metadata.resume) — он
 *     восстанавливает контекст для LLM.
 *  3. Запускается общий tool-loop саб-агента (runSubagentWithQueueDrain из
 *     task.ts — прогон + дренаж очереди ребёнка, ADR-149) — без дублирования
 *     цикла.
 *  4. По завершении итог записывается в РОДИТЕЛЬСКУЮ сессию как INFO-сообщение
 *     с metadata.type='subagent_resumed_result' + события в EventBus
 *     (message.added / session.updated у родителя, subagent.resume.* у обоих).
 *
 * Запуск — фоновый, МИМО родительского tool-loop и очереди (у дочерней
 * сессии нет своего QueueProcessor): блокировка через SessionManager
 * (acquireLock + currentStream) выполняет оркестратор (startSubagentResume),
 * поэтому повторный resume и abort через POST /sessions/:id/abort работают.
 */
import type { Message, Session, RouterConfig, PermissionConfig, SecurityConfig, EventType, WorkspaceOutsideRootPolicy, ProfileStore } from '@itphx/synth-shared';
import { MessageRole, nowISO, generateId, makeTextPart, compactText, readableTaskResult } from '@itphx/synth-shared';
import type { BaseProvider } from '../../providers/base.js';
import type { DoomLoopMode } from '../llm-error.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { AgentRegistry } from '../agents/registry.js';
import type { ToolRegistry } from './registry.js';
import { normalizeAgentModes } from '../agents/normalize.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { ContextOptimizer } from '../context/optimizer.js';
import type { ShellPolicy } from '../security/shell-guard.js';
import type { ProtectedPathsPolicy } from '../security/protected-paths.js';
import type { UsagePricing } from '../../providers/usage.js';
import { serializeMessage, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../../server/serialize.js';
import { formatSkillsCatalogBlock } from '../skills/catalog.js';
import type { RuntimeDeps } from './runtime-deps.js';
import type { ProjectStoreLike } from '../../storage/project-store.js';
import type { SSHKeyRepository } from '../../storage/ports/ssh-key-repository.js';
import type { GitService } from '../../git/git-service.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import {
  resolveSubagentPrompt, runSubagentWithQueueDrain,
  buildSubagentUnavailableToolsSection,
  buildTodoFinalizeSection,
  type SubagentRetryConfig, type TaskExtra,
} from './task.js';
import {
  SubagentResumeError,
  appendContinuationMessage,
  appendResumeMarker,
  loadResumeChild,
  resumeInitialMessages,
  type SubagentResumeErrorCode,
} from './task/resume-target.js';
import { ensureTodoStateMessage } from './task/child-todo-state.js';

/** Коды ошибок resume — route маппит их в HTTP-статусы (400/404/409). */
export type { SubagentResumeErrorCode };
export { SubagentResumeError };

/** Итог resume — возвращается в фоне, в API отдаётся стартовый ответ 202. */
export interface SubagentResumeResult {
  status: 'completed' | 'failed' | 'aborted';
  child_session_id: string;
  parent_session_id: string;
  summary?: string;
  error?: string;
}

/** Зависимости resume — собираются оркестратором (приватные резолверы). */
export interface SubagentResumeDeps {
  sessionManager: SessionManager;
  eventBus: EventBus;
  agentRegistry: AgentRegistry;
  toolRegistry?: ToolRegistry;
  contextConfig?: ContextFileRepository;
  contextOptimizer?: ContextOptimizer;
  /**
   * ADR-119: сохранение резюме при авто-компактификации дочерней сессии
   * (граница шага цикла саб-агента). Не задано — сжатие ребёнка пропускается
   * (fail-open).
   */
  saveSummary?: TaskExtra['saveSummary'];
  routerConfig?: RouterConfig;
  securityConfig?: SecurityConfig;
  /** Fallback permission (глобальный конфиг), если у дочерней сессии нет своей. */
  permissionConfig?: PermissionConfig;
  /**
   * Предохранитель по объёму промпта resumed-саб-агента
   * (`agents.subagentMaxInputTokens`; `0`/не задан — без ограничения).
   */
  subagentMaxInputTokens?: number | (() => number);
  /**
   * ADR-070 §2.9.1: доступность внешних программ окружения (git/rg/sh) —
   * dependency-гейт в permission-слое resumed-саб-агента и `[НЕДОСТУПНЫЕ ТУЛЫ]`.
   */
  runtimeDeps?: RuntimeDeps;
  /** ADR-071 §2.1: активные MCP-серверы — дочерняя сессия наследует скоуп родителя. */
  mcpServers?: string[];
  shellPolicy?: ShellPolicy | null;
  protectedPaths?: ProtectedPathsPolicy | null;
  protectedPathsEnabled?: boolean;
  /** ADR-070: цены моделей для live-стоимости resumed-саб-агента (как в `task`). */
  modelPriceLoader?: (model: string) => UsagePricing | null;
  /** ADR-102: роллап аналитики для aux-вызовов resumed-саб-агента. */
  analytics?: import('../../analytics/recorder.js').AnalyticsRecorder;
  /** ADR-071: калиброванный chars-per-token модели resumed-саб-агента. */
  loadTokenRatio?: (model: string | undefined) => Promise<number | undefined> | number | undefined;
  /** ADR-126 §5: рантайм скиллов — каталог resumed-саб-агенту (binding родителя). */
  skillRuntime?: import('../skills/types.js').SkillRuntime;
  /** ADR-126 §11: scope-гейты скиллов родительского контекста. */
  skillScope?: import('../skills/types.js').SkillScopeOptions;
  /**
   * ADR-075/ADR-076: проектные зависимости resumed-саб-агента — прокидываются в
   * `TaskExtra`, чтобы проектные и сетевые git-тулы работали и после resume.
   * Контейнер гарантирует только чтение (`load`); в рантайме оркестратор передаёт
   * полный `ProjectStore`.
   */
  projectStore?: ProjectStoreLike;
  /** Онбординг: хранилище профилей resumed-саб-агенту (тул `profile_update`). */
  profilesStore?: ProfileStore;
  workspacesRoot?: string;
  sshKeyStore?: SSHKeyRepository;
  gitService?: GitService;
  /**
   * ADR-076: пределы git-тулов по классу операции (локальные изменяющие /
   * сетевые) — из конфига инстанца. Не заданы — дефолт тула.
   */
  gitLocalTimeoutMs?: number;
  gitNetworkTimeoutMs?: number;
  workspaceManaged?: boolean;
  getWorkspaceOutsideRootPolicy?: () => WorkspaceOutsideRootPolicy | Promise<WorkspaceOutsideRootPolicy>;
  /**
   * Режим защиты от зацикливания (`llm.doomLoop.mode`, config.yaml/env).
   *
   * Resumed-прогон ведёт себя так же, как обычный: `hard` — терминальная
   * остановка с причиной `internal`. Не задан — дефолт `soft`
   * (`DEFAULT_DOOM_LOOP_MODE`).
   */
  doomLoopMode?: DoomLoopMode;
  /**
   * ADR-069 §7: уже резолвленные проектные инструкции resumed-саб-агента
   * (резолвит оркестратор; в ребёнке повторного резолва нет).
   */
  getProjectInstructions?: (child: Session, parent: Session, workingDir: string) => Promise<string | undefined>;
  /**
   * Резолв провайдера дочерней сессии (gateway/роутер оркестратора).
   *
   * `overrides` — sampling агента (`topP`/`topK`); пара `provider`/`model` и
   * температура прогона передаются **клоном** сессии (stored-сессия не
   * мутируется).
   */
  getProvider: (child: Session, overrides?: { topP?: number; topK?: number }) => BaseProvider | null;
  /** Рабочий каталог дочерней сессии. */
  getWorkingDir: (child: Session) => Promise<string>;
  /**
   * ADR-075: задан ли рабочий каталог проекта дочерней сессии (гейт `workspace`
   * в permission-слое resumed-саб-агента). Не задан — fail-open.
   */
  getWorkspaceReady?: (child: Session) => Promise<boolean>;
}

export interface ValidatedResume {
  child: Session;
  parent: Session;
}

/**
 * Валидация resume: сессия существует, дочерняя (есть parent_id), родитель
 * жив, сессия не активна (blocked/currentStream). Бросает SubagentResumeError.
 */
export async function validateSubagentResume(
  deps: Pick<SubagentResumeDeps, 'sessionManager'>,
  childSessionId: string,
): Promise<ValidatedResume> {
  const child = await loadResumeChild(deps.sessionManager, childSessionId);
  // ADR-148: от родителя нужны только `id`/`projectId`/`settings` — метаданные
  // без истории (историю читает только ребёнок — она уходит в LLM).
  const parent = await deps.sessionManager.getSessionMeta(child.parentId!);
  if (!parent) {
    throw new SubagentResumeError('PARENT_NOT_FOUND', sm('task.resume_parent_not_found', { id: child.parentId! }));
  }
  return { child, parent };
}

export interface SubagentResumeOptions {
  /** Валидированная дочерняя сессия (свежая — после установки блокировки). */
  child: Session;
  parent: Session;
  /** streamId resume-прогона (совпадает с currentStream дочерней сессии). */
  streamId: string;
  /** Сигнал отмены: абортируется при orchestrator.cancel(streamId) («Стоп»). */
  abortSignal: AbortSignal;
  retry?: SubagentRetryConfig;
  /**
   * ADR-149: новые указания для ребёнка (текст). Заданы — в историю
   * пишется обычное user-сообщение (`metadata.continuation`); не заданы —
   * служебный маркер resume (`task.resume_marker`, прежнее поведение).
   */
  prompt?: string;
}

/**
 * Фоновый resume дочерней сессии: маркер → общий цикл саб-агента → итог
 * в родительскую сессию. Не бросает исключений для ожидаемых исходов —
 * возвращает status; непредвиденные ошибки пробрасывает вызывающему.
 */
export async function runSubagentResume(
  deps: SubagentResumeDeps,
  options: SubagentResumeOptions,
): Promise<SubagentResumeResult> {
  const { child, parent, streamId, abortSignal, retry } = options;

  const resumeEvent = (type: 'subagent.resume.started' | 'subagent.resume.finished', data: Record<string, unknown>) => {
    deps.eventBus.publish(child.id, type, data);
    deps.eventBus.publish(parent.id, type, data);
  };

  resumeEvent('subagent.resume.started', {
    child_session_id: child.id,
    parent_session_id: parent.id,
    stream_id: streamId,
  });

  try {
    // ─── 1. Агент и провайдер дочерней сессии ──────────────────────
    const agentRole = child.settings.agentRole || '';
    const agentDef = agentRole ? deps.agentRegistry.get(agentRole) : undefined;
    if (!agentDef || !normalizeAgentModes(agentDef.agentMode).includes('subagent')) {
      throw new SubagentResumeError('AGENT_NOT_FOUND', sm('task.resume_agent_not_found', { type: agentRole }));
    }
    // Температура resumed-саб-агента: `agent.temperature` → настройки ребёнка
    // (унаследованы от родителя при создании). Пара и sampling — по тому же
    // приоритету: `agent.provider`/`model` → настройки ребёнка → провайдер
    // родителя. Stored-сессию не мутируем — резолверу провайдера отдаём клон
    // с переопределениями; та же величина уходит в прогон для QA-эскалации.
    const resumeTemperature = agentDef.temperature ?? child.settings.temperature;
    const agentProvider = agentDef.provider?.trim() || undefined;
    const agentModel = agentDef.model?.trim() || undefined;
    const resumeTopP = agentDef.topP && agentDef.topP > 0 ? agentDef.topP : undefined;
    const resumeTopK = agentDef.topK && agentDef.topK > 0 ? agentDef.topK : undefined;
    const provider = deps.getProvider(
      {
        ...child,
        settings: {
          ...child.settings,
          temperature: resumeTemperature,
          ...(agentProvider ? { provider: agentProvider } : {}),
          ...(agentModel ? { model: agentModel } : {}),
        },
      },
      { topP: resumeTopP, topK: resumeTopK },
    );
    if (!provider) {
      throw new SubagentResumeError('NO_PROVIDER', sm('task.resume_provider_unavailable', { id: child.id }));
    }
    const workingDir = await deps.getWorkingDir(child);
    // ADR-075: workspace-гейт resumed-саб-агента — как у родителя.
    const workspaceReady = deps.getWorkspaceReady ? await deps.getWorkspaceReady(child) : undefined;

    // ─── 2. Продолжение в историю дочерней сессии ──────────────────
    // Текст новых указаний (ADR-149) — обычное user-сообщение
    // (`metadata.continuation`); без текста — служебный маркер resume
    // (HTTP-resume без указаний, автовосстановление после рестарта).
    const continuationText = typeof options.prompt === 'string' && options.prompt.trim() !== ''
      ? options.prompt
      : undefined;
    const freshChild = continuationText !== undefined
      ? await appendContinuationMessage(deps.sessionManager, deps.eventBus, {
        child,
        parentSessionId: parent.id,
        streamId,
        text: continuationText,
      })
      : await appendResumeMarker(deps.sessionManager, deps.eventBus, {
        child,
        parentSessionId: parent.id,
        streamId,
      });

    // ─── 3. Durable state списка задач (ADR-039/ADR-070) ──────────────
    // Ребёнок видит `session.todos` как state-сообщение `todos_updated` (как
    // основная сессия). Ошибка derived-сообщения resume не ломает.
    let resumedChild = freshChild;
    try {
      await ensureTodoStateMessage(deps.sessionManager, child.id);
      const refreshed = await deps.sessionManager.getSession(child.id);
      if (refreshed) resumedChild = refreshed;
    } catch {
      // state-сообщение derived — продолжаем с текущей историей
    }

    // ─── 4. История дочерней сессии → LLM-сообщения (system добавит runSubagent) ──
    const initialMessages = resumeInitialMessages(resumedChild);

    let systemPrompt = resolveSubagentPrompt(
      agentRole,
      child.settings.language,
      deps.contextConfig?.systemPromptsDir,
    );

    // Тулы resumed-агента собираются один раз: по ним же решается, нужна ли
    // инструкция финализации списка todo (ADR-039).
    const subagentTools = deps.agentRegistry.getToolsForAgent(agentDef.id, deps.mcpServers);
    const todoFinalize = buildTodoFinalizeSection({
      tools: subagentTools,
      todos: resumedChild.todos ?? [],
      contextConfig: deps.contextConfig,
      language: child.settings.language || 'ru',
    });
    if (todoFinalize) systemPrompt += `\n\n${todoFinalize}`;

    // ADR-126 §5/§6.2: каталог скиллов resumed-саб-агенту. Binding — родителя,
    // capabilities — самого resumed-агента (executor).
    if (deps.skillRuntime) {
      try {
        const parentAgentRole = parent.settings.agentRole;
        const parentAgent = parentAgentRole ? deps.agentRegistry.get(parentAgentRole) : undefined;
        const lang = child.settings.language || 'ru';
        const catalog = await deps.skillRuntime.buildCatalog({
          projectWorkspace: workingDir,
          agent: { id: parentAgentRole, groups: parentAgent?.groups },
          capabilities: agentDef.capabilities,
          permissionConfig: child.settings.permission ?? deps.permissionConfig,
          sessionEnabled: child.settings.skills,
          sessionDisabled: child.settings.skillsDisabled,
          ...(deps.skillScope ?? {}),
        });
        const skillsBlock = [
          formatSkillsCatalogBlock(catalog.stable, lang, 'stable'),
          formatSkillsCatalogBlock(catalog.session, lang, 'session'),
        ].filter((b) => b.length > 0).join('\n\n');
        if (skillsBlock) systemPrompt += `\n\n${skillsBlock}`;
      } catch {
        // каталог скиллов не должен ломать resume
      }
    }

    // ADR-069 §7/§9.2: проектные инструкции resumed-саб-агента. Не добавляются
    // при `session.settings.systemPrompt` override (как основная сессия).
    if (deps.getProjectInstructions && !child.settings.systemPrompt?.trim()) {
      try {
        const instructions = await deps.getProjectInstructions(child, parent, workingDir);
        if (instructions) systemPrompt += `\n\n${instructions}`;
      } catch {
        // резолв инструкций не должен ломать resume
      }
    }

    // ADR-070 §2.9.1: недоступные по внешней зависимости (git/rg/sh) тулы —
    // в системный промпт resumed-саб-агента (как state-сообщение родителя).
    const unavailableSection = buildSubagentUnavailableToolsSection(
      subagentTools,
      deps.runtimeDeps,
      child.settings.language || 'ru',
      {
        workspaceReady,
        capabilitiesOf: (n) => deps.toolRegistry?.get(n)?.capabilities,
      },
    );
    if (unavailableSection) systemPrompt += `\n\n${unavailableSection}`;

    const extra: TaskExtra = {
      provider,
      agentRegistry: deps.agentRegistry,
      toolRegistry: deps.toolRegistry,
      sessionManager: deps.sessionManager,
      eventBus: deps.eventBus,
      contextOptimizer: deps.contextOptimizer,
      // ADR-119: шов сохранения резюме при сжатии ребёнка (граница шага).
      saveSummary: deps.saveSummary,
      parentSessionSettings: child.settings,
      routerConfig: deps.routerConfig,
      contextConfig: deps.contextConfig,
      // События resume — в EventBus дочерней сессии (родительского стрима нет)
      publish: (type, data) => deps.eventBus.publish(child.id, type as EventType, data),
      streamId,
      sessionId: child.id,
      callerAgentRole: agentRole,
      permissionConfig: child.settings.permission ?? deps.permissionConfig,
      // Предохранитель по объёму промпта resumed-саб-агента (как у `task`).
      subagentMaxInputTokens: deps.subagentMaxInputTokens,
      // ADR-070 §2.9.1: dependency-гейт permission-слоя resumed-саб-агента.
      runtimeDeps: deps.runtimeDeps,
      // ADR-075: workspace-гейт permission-слоя resumed-саб-агента.
      workspaceReady,
      securityConfig: deps.securityConfig,
      language: child.settings.language || 'ru',
      shellPolicy: deps.shellPolicy ?? undefined,
      protectedPaths: deps.protectedPaths ?? undefined,
      protectedPathsEnabled: deps.protectedPathsEnabled,
      // ADR-071 §2.1: дочерняя сессия наследует MCP-скоуп родителя.
      mcpServers: deps.mcpServers,
      // ADR-070: live-стоимость resumed-саб-агента тем же загрузчиком цен.
      modelPriceLoader: deps.modelPriceLoader,
      // ADR-102: aux-расход resumed-саб-агента — в аналитику дочерней сессии.
      analytics: deps.analytics,
      // ADR-071: тот же калиброванный chars-per-token, что у родителя.
      loadTokenRatio: deps.loadTokenRatio,
      // ADR-126 §5: тул `skill` у resumed-саб-агента (тот же рантайм).
      skillRuntime: deps.skillRuntime,
      skillScope: deps.skillScope,
      // ADR-075/ADR-076: проектные зависимости — проектные и сетевые git-тулы
      // доступны resumed-саб-агенту (иначе projectStore/workspacesRoot/sshKeyStore
      // отсутствуют и гейт `canEditProject`/SSH-окружение деградируют).
      projectStore: deps.projectStore,
      profilesStore: deps.profilesStore,
      workspacesRoot: deps.workspacesRoot,
      sshKeyStore: deps.sshKeyStore,
      gitService: deps.gitService,
      gitLocalTimeoutMs: deps.gitLocalTimeoutMs,
      gitNetworkTimeoutMs: deps.gitNetworkTimeoutMs,
      workspaceManaged: deps.workspaceManaged,
      getWorkspaceOutsideRootPolicy: deps.getWorkspaceOutsideRootPolicy,
      // Doom-loop: resume-цикл читает тот же режим, что и обычный прогон.
      doomLoopMode: deps.doomLoopMode,
      retry,
    };

    // ADR-149: resume — с дренажем очереди ребёнка: сообщение,
    // доставленное занятому ребёнку (`delivery: 'queue'`), после успешного
    // прогона уходит в историю, и ребёнок делает ровно один проход.
    const result = await runSubagentWithQueueDrain({
      subagentType: agentRole,
      description: child.title ?? '',
      contextMode: 'none',
      maxSteps: agentDef.maxSteps,
      llmSystemPrompt: systemPrompt,
      initialMessages,
      provider,
      // Температура прогона — для QA-эскалации (fallback-модель из пула).
      temperature: resumeTemperature,
      // Sampling агента — для QA-эскалации (fallback-модель из пула).
      topP: resumeTopP,
      topK: resumeTopK,
      // ADR-117: effort продолжения — `agent.effort` → настройки ребёнка
      // (`reasoningLevel` — отдельным полем, `effort` приоритетнее).
      effort: agentDef.effort ?? child.settings.effort,
      reasoningLevel: agentDef.reasoningLevel ?? child.settings.reasoningLevel,
      tools: subagentTools,
      childSessionId: child.id,
      parentSessionId: parent.id,
      extra,
      ctx: {
        sessionId: child.id,
        messageId: streamId,
        abortSignal,
        workingDir,
        agentRole,
        // Проект дочерней сессии — метаданные хода (ADR-107): плагинный тул
        // памяти ограничивает себя данными проекта.
        ...(child.projectId ? { projectId: child.projectId } : {}),
      },
      retry,
    });

    // ─── 4. Итог — в родительскую сессию ───────────────────────────
    const status: SubagentResumeResult['status'] = result.isError
      ? 'failed'
      : (result.metadata?.stopped_by === 'user' ? 'aborted' : 'completed');
    const summary = typeof result.metadata?.final_content === 'string' && result.metadata.final_content
      ? result.metadata.final_content as string
      : (status === 'completed' ? result.content : '');

    let content: string;
    let i18nKey: 'task.resume_result' | 'task.resume_aborted' | 'task.resume_failed';
    let i18nParams: Record<string, string>;
    const summaryOrEmpty = summary || sm('task.empty_response');
    if (status === 'completed') {
      // `content` — полный отчёт ребёнка: он уходит **модели** (родителю нужен
      // результат для приёмки), контракт контекста не меняем.
      content = sm('task.resume_result', { type: agentRole, summary: summaryOrEmpty });
      i18nKey = 'task.resume_result';
      // Человекочитаемая ветка (`metadata.i18n`, её рисует UI) — **выжимка**, а
      // не весь отчёт: полный текст уже есть в сессии ребёнка, второй экземпляр
      // в ленте родителя читается как «сообщение сабагента прилетело в мой
      // чат» (репорт владельца). Полный текст — по ссылке на сессию ребёнка
      // (`metadata.child_session_id`).
      i18nParams = { type: agentRole, summary: compactText(summaryOrEmpty) };
    } else if (status === 'aborted') {
      content = sm('task.resume_aborted', { type: agentRole });
      i18nKey = 'task.resume_aborted';
      i18nParams = { type: agentRole };
    } else {
      // `content` — машинно-полный конверт `<task_result>`: он уходит модели,
      // контракт контекста не меняем. Человекочитаемая ветка (`metadata.i18n`,
      // её рисует UI) получает только фразу причины — без XML-конверта
      // (`readableTaskResult` вырезает машинные блоки; для обычного текста
      // возвращает его как есть, пустой остаток = причины нет).
      content = sm('task.resume_failed', { type: agentRole, error: result.content });
      i18nKey = 'task.resume_failed';
      i18nParams = { type: agentRole, error: readableTaskResult(result.content) };
    }

    const parentMsg: Message = {
      id: generateId(),
      // Роль USER (не INFO): результат resume должен быть **виден модели** —
      // INFO-сообщения в LLM-контекст не попадают.
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(content)],
      content,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
      author: 'Subagent',
      metadata: {
        type: 'subagent_resumed_result',
        child_session_id: child.id,
        resume_status: status,
        stream_id: streamId,
        i18n: i18nMeta(i18nKey, i18nParams),
      },
    };
    const updatedParent = await deps.sessionManager.addMessage(parent.id, parentMsg);
    if (updatedParent) {
      const idx = updatedParent.messages.length - 1;
      deps.eventBus.publish(parent.id, 'message.added', {
        message: serializeMessage(updatedParent.messages[idx]!, idx),
        index: idx,
      });
      deps.eventBus.publish(parent.id, 'session.updated', serializeSession(updatedParent, SUMMARY_SERIALIZE_OPTS));
    }

    resumeEvent('subagent.resume.finished', {
      child_session_id: child.id,
      parent_session_id: parent.id,
      status,
      stream_id: streamId,
    });

    return {
      status,
      child_session_id: child.id,
      parent_session_id: parent.id,
      summary: status === 'completed' ? (summary || undefined) : undefined,
      error: status === 'failed' ? result.content : undefined,
    };
  } catch (err) {
    if (err instanceof SubagentResumeError) {
      // Ожидаемая ошибка (агент/провайдер недоступны) — фиксируем в родителе
      const content = sm('task.resume_failed', { type: 'resume', error: err.message });
      const parentMsg: Message = {
        id: generateId(),
        // Как и в успешном пути — USER-роль: ошибка resume тоже видна модели.
        role: MessageRole.USER,
        seq: 0,
        origin: 'local',
        parts: [makeTextPart(content)],
        content,
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        author: 'Subagent',
        metadata: {
          type: 'subagent_resumed_result',
          child_session_id: child.id,
          resume_status: 'failed',
          error_code: err.code,
          stream_id: streamId,
          i18n: i18nMeta('task.resume_failed', { type: 'resume', error: err.message }),
        },
      };
      // ADR-148 (этап 1): точечная дозапись — позиция записи = выданный портом
      // `seq`; читать всю историю родителя для `message.added` не нужно.
      const appended = await deps.sessionManager.appendMessage(parent.id, parentMsg).catch(() => null);
      if (appended) {
        const idx = Math.max(0, appended.seq - 1);
        deps.eventBus.publish(parent.id, 'message.added', {
          message: serializeMessage(appended, idx),
          index: idx,
        });
      }
      deps.eventBus.publish(child.id, 'stream.error', {
        stream_id: streamId,
        error: err.message,
        error_type: 'resume_failed',
        can_retry: false,
      });
      resumeEvent('subagent.resume.finished', {
        child_session_id: child.id,
        parent_session_id: parent.id,
        status: 'failed',
        error_code: err.code,
        stream_id: streamId,
      });
      return {
        status: 'failed',
        child_session_id: child.id,
        parent_session_id: parent.id,
        error: err.message,
      };
    }
    throw err;
  }
}
