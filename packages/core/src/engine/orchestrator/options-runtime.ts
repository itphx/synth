/**
 * ADR-095 (шаг O8a): вторая группа полей `OrchestratorOptions` — инструменты,
 * исполнение, сервисы, субагенты, персистентность.
 *
 * Состав, порядок и doc-комментарии полей перенесены из `engine/orchestrator.ts`
 * дословно; публичный тип — `OrchestratorOptions` (`./options.js`), он собирает
 * обе группы через `extends`.
 */
import type { ExecutionPort } from '../../execution/ports/index.js';
import type { ExecutionRouter } from '../../execution/router.js';
import type { SessionMoveService } from '../../sessions/move-service.js';
import type { RecoveryBudgetConfig } from '../../sessions/recovery.js';
import type { LiveInstructionsLimits } from '../../storage/runtime-settings.js';
import type { BlobRefRepository } from '../../storage/ports/blob-ref-repository.js';
import type { TimerRepository } from '../../storage/ports/timer-repository.js';
import type { BackgroundRunService } from '../background/service.js';
import type { RequestSessionService } from '../events/request-session.js';
import type { DoomLoopMode } from '../llm-error.js';
import type { ExecutorMcpPoolResolver } from '../mcp/executor-mcp-client.js';
import type { ProcessService } from '../processes/service.js';
import type { QuestionService } from '../question/service.js';
import type { ScriptService } from '../scripts/service.js';
import type { SkillRuntime } from '../skills/types.js';
import type { SteerRequeueResult } from '../steering/apply.js';
import type { TerminalService } from '../terminal/service.js';
import type { TimerService } from '../timers/service.js';
import type { AutomationRuntime } from '../tools/automation-runtime.js';
import type { RuntimeDeps } from '../tools/runtime-deps.js';
import type { WorktreeService } from '../worktree/service.js';
import type { CommandRuntime, InstructionsConfig, Message, ResolvedExecutionConfig, SkillsDisabledRequest, ToolsDisabledConfig, ToolsMode, ToolsPolicy } from '@itphx/synth-shared';

export interface OrchestratorRuntimeOptions {
  /**
   * ADR-071 §2.3: глобальная админская политика включения **встроенных**
   * инструментов (config.yaml tools.policy). Дефолт — `auto`. Per-session
   * override — `session.settings.toolsPolicy`.
   */
  toolsPolicy?: ToolsPolicy;
  /**
   * ADR-071 §2.3: глобальная админская политика включения **MCP**-инструментов
   * (config.yaml mcp.policy). Дефолт — `auto`. Независима от `toolsPolicy`;
   * per-session override — `session.settings.mcpPolicy`.
   */
  mcpPolicy?: ToolsPolicy;
  /**
   * Режим предъявления инструментов (`tools.mode`, config.yaml). Дефолт —
   * `auto`. Per-session override — `session.settings.toolsMode`.
   */
  toolsMode?: ToolsMode;
  /** Порог `auto`: число допустимых тулов, выше которого выбирается `search`. */
  toolsModeThreshold?: number;
  /** Потолок загруженных через `tool_search` тулов (`tools.maxLoaded`). */
  toolsMaxLoaded?: number;
  /**
   * ADR-071 §2.6: instance-wide жёсткое отключение инструментов (config.yaml
   * `tools.disabled`). Runtime-значение приходит через `setToolsDisabled`.
   */
  toolsDisabled?: ToolsDisabledConfig;
  /**
   * ADR-126 §11: системный hard-gate скиллов (категории/группы/имена) из
   * runtime-настроек. Runtime-обновление — `setSkillsDisabled`.
   */
  skillsDisabled?: SkillsDisabledRequest;
  /**
   * ADR-070 §2.9.1: доступность внешних программ окружения (git/rg/sh) —
   * детекция `detectRuntimeDeps()`. Не задана — fail-open (все доступны).
   *
   * Это **живой** снимок: перед каждым ходом он перечитывается
   * (`refreshRuntimeDeps`, запись по месту), поэтому объект разделяется с
   * другими потребителями снимка из точки сборки (permission-слой шагов
   * пайплайнов) — не заменять ссылку. Ручная подстановка — `setRuntimeDeps`
   * (живёт до ближайшего перечитывания снимка).
   */
  runtimeDeps?: RuntimeDeps;
  /**
   * ADR-077: порт исполнения команд. Не задан — inline-реализация (исполнение
   * в процессе, прежнее поведение). Задаётся при сборке приложения: режим
   * исполнения — параметр запуска, а не runtime-настройка (инвариант 24).
   */
  executionPort?: ExecutionPort;
  /**
   * PROP-135 Ф4a: роутер портов исполнения (профиль сессии → порт).
   *
   * Не задан — порт сессии равен instance-порту (`executionPort`), поведение
   * прежнее. Задан — порт тулов выбирается по профилю сессии
   * (`session.settings.executorProfile`); instance-level потребление порта
   * (inline-shell, медиа-раннер, worktree/process/MCP, детект зависимостей)
   * остаётся на общем порте — это остаток следующих слайсов.
   */
  executionRouter?: ExecutionRouter;
  /**
   * ADR-135/PROP-135: эффективная секция `execution` (режим + режим пула).
   *
   * Из неё выводится вид среды исполнения (`inline` / `remote-instance` /
   * `remote-project`) — системный блок `[СРЕДА ИСПОЛНЕНИЯ]` в промпте. Не задана
   * — среда `inline` (безопасный дефолт для standalone).
   */
  executionConfig?: ResolvedExecutionConfig;
  /**
   * PROP-135 слайс 5b-2: резолвер **проектного** (браузерного) пула для
   * вызовов MCP-инструментов исполнителя.
   *
   * Передаётся в MCP-источник, который оркестратор поднимает по дескриптору
   * удалённого порта (managed-backend). Не задан — вызовы идут с инстанс-пула
   * (прежнее поведение). Резолвер строит сборка приложения из роутера
   * (`createExecutorMcpPoolResolver`).
   */
  executorMcpResolvePool?: ExecutorMcpPoolResolver;
  /**
   * ADR-071 §2.6: chars-per-token модели из runtime-настроек (калибровка).
   * Не задан/нет значения — дефолт `DEFAULT_CHARS_PER_TOKEN`.
   */
  tokenRatioLoader?: (model: string) => Promise<number | undefined>;
  /** ADR-071 §2.6: сохранение откалиброванного chars-per-token после ответа. */
  onTokenRatioCalibrated?: (model: string, ratio: number) => void | Promise<void>;
  /**
   * ADR-126 §5: рантайм скиллов (SkillService) — каталог в промпт и тул `skill`.
   * Не задан — скиллы не участвуют в промпте/тулах.
   */
  skillRuntime?: SkillRuntime;
  /**
   * ADR-126 §1: рантайм `/`-команд (CommandService). Не задан — `/`-команды не
   * резолвятся (сообщение уходит в LLM как есть).
   */
  commandRuntime?: CommandRuntime;
  /**
   * ADR-069 Фаза 1: конфигурация проектных инструкций (`AGENTS.md`). Не задана/
   * `enabled:false` — проектные инструкции не грузятся.
   */
  instructionsConfig?: InstructionsConfig;
  /**
   * ADR-069: live-резолвер instance-wide лимитов проектных инструкций
   * (`instructions`): кап merged-цепочки и lazy-подкаталогов. Читается на каждый
   * ход — runtime-настройка из админки применяется без рестарта. Не задан —
   * лимиты из `instructionsConfig` (config.yaml) / дефолты схемы.
   */
  instructionsLimits?: LiveInstructionsLimits;
  /**
   * ADR-069 Фаза 2a: `config.skills.trustedProjectDirs` — project-trust гейт
   * инструкций (недоверенный проект виден в диагностике, но не грузится).
   */
  instructionsTrustedProjectDirs?: readonly string[];
  /**
   * ADR-089: late-bound доступ к funnel создания сессий (`RequestSessionService`).
   * Прокидывается в `TaskExtra` — тул `task` создаёт дочернюю сессию через
   * `request` (единые правила/аудит), с fallback на прямой `createSession`.
   * Геттер нужен, т.к. сервис создаётся в приложении после оркестратора.
   */
  getRequestSessionService?: () => RequestSessionService | undefined;
  /**
   * ADR-101/ADR-051: late-bound рантайм автоматизации (пайплайны, расписания)
   * для встроенных тулов (`pipeline_*`/`schedule_*`).
   *
   * Геттер нужен, т.к. движок пайплайнов и шедулер создаются в приложении
   * **после** оркестратора; в момент хода отдаётся актуальный снимок
   * зависимостей (`engine/tools/automation-runtime.ts`).
   */
  getAutomationRuntime?: () => AutomationRuntime | undefined;
  /**
   * ADR-051: late-bound резолвер «активно ли расписание для сессии» (в сессии есть
   * включённое расписание с целью-сессией). Прокидывается в Composer-контекст:
   * при `true` в системный промпт добавляется статическое описание `Scheduler`.
   * Геттер late-bound, т.к. `ScheduleStore` создаётся в приложении после
   * оркестратора.
   */
  isSchedulerActive?: (sessionId: string) => Promise<boolean>;
  /**
   * «Стоп»: late-bound проверка персистентного флага отмены сессии
   * (`session.status.cancelRequested`). Не задана — проверка не выполняется
   * (поведение прежнее). На границе итерации Tool Use позволяет остановить
   * длинный прогон, когда живой cancelToken недоступен (backoff/гонка).
   */
  isCancelRequested?: (sessionId: string) => Promise<boolean>;
  /**
   * Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
   *
   * Не задан — тул `question` возвращает `question.deps_unavailable`
   * (вопросы в этой сборке не работают).
   */
  questionService?: QuestionService;
  /**
   * Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096).
   *
   * Не задан — фоновый запуск саб-агента (`task` с `background: true`)
   * недоступен (`task.background_disabled`).
   */
  backgroundService?: BackgroundRunService;
  /**
   * PROP-132 (Ф5): сервис интерактивных терминалов инстанса.
   *
   * Тот же экземпляр, что у HTTP-роутов `/api/v2/terminals*` (один на
   * процесс). Не задан — тулы `terminal_*` недоступны
   * (`terminal.tool.deps_unavailable`).
   */
  terminalService?: TerminalService;
  /**
   * PROP-141 (Часть D): сервис переноса сессии между проектами.
   *
   * Тот же экземпляр, что у HTTP-роутов `PATCH /sessions/:id { project_id }`
   * (единый шов). Передаётся **late-bound** (геттером): сервис собирается
   * позже оркестратора (ему нужен движок таймеров), а extra тулов читается
   * на каждом вызове.
   *
   * Не задан — тулы `project_attach`/`project_create` переносят сессию без
   * проверки привязанного состояния (прежнее поведение).
   */
  getMoveService?: () => SessionMoveService | undefined;
  /**
   * PROP-141 (этап 6): движок таймеров/будильников — тулы `timer`/`alarm`.
   *
   * Тот же экземпляр, что у HTTP-роутов `/api/v2/timers*` (один на процесс).
   * Передаётся **late-bound** (геттером): сервис собирается позже
   * оркестратора (ему нужны шина событий и порты хранилища), а extra тулов
   * читается на каждом вызове.
   *
   * Не задан — тулы `timer`/`alarm` недоступны
   * (`timer.tool.deps_unavailable`).
   */
  getTimerService?: () => TimerService | undefined;
  /**
   * PROP-141 (этап 6): порт реестра таймеров/будильников (ADR-096) — список
   * и чтение записей для тулов `timer`/`alarm`.
   *
   * Не задан — список автоматизаций недоступен
   * (`timer.tool.deps_unavailable`).
   */
  timerRepository?: TimerRepository;
  /**
   * ADR-104 × ADR-111/ADR-113: вернуть в очередь **все** сообщения, оставшиеся
   * в steer-очереди к концу хода (ни пользовательский ввод, ни уведомления
   * фоновых прогонов теряться не должны). `opts.autostart` — поднять ли ход:
   * обычное завершение — да, «Стоп» — нет.
   * Не задан — возврат в `pendingMessages` без автозапуска.
   */
  requeueSteerMessages?: (
    sessionId: string,
    messages: Message[],
    opts: { autostart: boolean },
  ) => Promise<SteerRequeueResult | void>;
  /**
   * Этап 1 roadmap 0.13 (блок 4): фоновые прогоны разрешены инстансом
   * (`background.enabled`). `false` — тул `task` с `background: true`
   * отказывает (`task.background_disabled`). По умолчанию — разрешены.
   */
  backgroundEnabled?: boolean;
  /**
   * Живой геттер мастер-выключателя фоновой работы
   * (`LiveBackgroundSettings.isEnabled`). Читается **при сборке контекста
   * каждого вызова** инструмента, поэтому runtime-настройка
   * (`/api/v2/settings/background`) применяется без рестарта и без ожидания
   * следующего хода. Не задан — снимок `backgroundEnabled`.
   */
  getBackgroundEnabled?: () => boolean;
  /**
   * Предохранитель по объёму промпта саб-агента (`agents.subagentMaxInputTokens`):
   * оценка промпта проверяется перед каждым LLM-вызовом, при превышении прогон
   * завершается детерминированным отчётом. `0` — без ограничения; не задано —
   * дефолт секции `agents` (`DEFAULT_SUBAGENT_MAX_INPUT_TOKENS`).
   */
  subagentMaxInputTokens?: number;
  /**
   * Live-геттер предохранителя `agents.subagentMaxInputTokens` (runtime-настройка
   * инстанса). Приоритетнее `subagentMaxInputTokens`; читается при сборке
   * `task` extra — изменения из UI применяются к следующим прогонам без рестарта.
   */
  getSubagentMaxInputTokens?: () => number;
  /**
   * Лимит глубины вложенности саб-агентов (`agents.subagentDepth`): глубина
   * считается по цепочке `parentId` сессий (текущая — 0, родитель — 1, …).
   * При превышении тул `task` отказывает до создания дочерней сессии.
   * `0` — без ограничения; не задано — дефолт секции `agents`
   * (`DEFAULT_SUBAGENT_DEPTH`).
   */
  subagentDepth?: number;
  /**
   * ADR-149: резолвер бюджета автовозобновления (`recovery.*`, env/runtime/
   * `config.yaml` — собирает `server/app/deps.ts`, `resolveRecoveryBudgetFrom`).
   *
   * Передаётся в `TaskExtra` тула `task` (`getRecoveryBudget`): провал
   * саб-агента по восстановимой причине делает **одну** авто-попытку
   * возобновления под этим бюджетом. Не задан — авто-возобновление выключено
   * (fail-open: ошибка родителю + «Продолжить» у человека).
   */
  getRecoveryBudget?: () => RecoveryBudgetConfig;
  /**
   * Режим защиты от зацикливания (`llm.doomLoop.mode`, `config.yaml`/env
   * `SYNTH_LLM_DOOM_LOOP_MODE`): `soft` (дефолт) — прежнее поведение, `hard` —
   * терминальная остановка хода с причиной `internal` и возможностью
   * продолжить («Продолжить»/resume). Runtime-настройки у ключа нет.
   */
  doomLoopMode?: DoomLoopMode;
  /**
   * PROP-097 (блок 5b): сервис фоновых шелл-процессов.
   *
   * Не задан — тул `execute_shell` с `background: true` отказывает
   * (`process.deps_unavailable`).
   */
  processService?: ProcessService;
  /**
   * ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск).
   *
   * Тот же экземпляр, что у HTTP-роутов `/api/v2/sessions/:id/scripts*`.
   * Не задан — тулы `script_list`/`script_run` недоступны
   * (`script.tool.deps_unavailable`).
   */
  scriptService?: ScriptService;
  /**
   * ADR-115: порт учёта ссылок на объекты blob-хранилища (`StorageContext.blobRefs`).
   *
   * Нужен инъекции вложений из `ToolResult.attachments`: сообщение хода
   * ссылается на объект, и без записи ссылки GC счёл бы объект сиротой по TTL.
   * Не задан — ссылка не пишется (best-effort, вложение работает).
   */
  blobRefs?: BlobRefRepository;
  /**
   * ADR-114: сервис worktree — тулы `git_worktree_*`.
   *
   * Не задан — тулы worktree недоступны (`worktree.tool.deps_unavailable`).
   */
  worktreeService?: WorktreeService;
  /**
   * Шаг 2б: интервал (мс) персистентности частичного стрима. Черновик
   * assistant-сообщения создаётся сразу при первом непустом чанке, далее
   * обновляется не чаще интервала (или при приросте ≥4096 символов).
   * По умолчанию 1000; в тестах — 1–5 мс.
   */
  streamPersistIntervalMs?: number;
}
