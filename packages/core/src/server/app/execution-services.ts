/**
 * Исполнение, терминалы, фоновые процессы, скрипты и worktrees — доменный
 * сборщик второго шага декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После первого шага (`app/runtime-policies.ts`) контейнер зависимостей остался
 * god-объектом: `createStandaloneDeps` — 3 673 строки. Второй шаг собирает в
 * отдельный модуль **один контур исполнения**: порт, его роутер по профилям,
 * терминалы, фоновые шелл-процессы, реестр скриптов проекта и worktrees. Правило
 * у этих сущностей общее: они живут на **одной точке исполнения** (ADR-077),
 * собираются из **параметров запуска** (инвариант 24) и гасятся/восстанавливаются
 * в одном порядке при старте.
 *
 * ## Что здесь
 *
 * - приёмник метрик исполнения (`synth_executor_*`) и **instance-порт**
 *   исполнения (`inline`/`remote`, fail-closed выбора режима — `execution/factory.ts`);
 * - роутер портов по пулам/профилям (ADR-135) и резолвер проектного
 *   (браузерного) пула для вызовов MCP-инструментов исполнителя;
 * - сервис терминалов инстанса: порт терминала тем же роутером, эффективные
 *   настройки секции `terminal` (env > runtime > config > default), порядок
 *   «`setAutoRestore` → `restoreFromSnapshots` → `setEnabled`» и уведомление о
 *   завершении запуска через общий нотификатор фоновых прогонов (ADR-113);
 * - сервис фоновых шелл-процессов (PROP-097) с парной записью журнала
 *   исполнений на терминальном переходе (ADR-136) и реестр скриптов проекта
 *   (ADR-126 §5);
 * - сервис worktree (ADR-114) и sweep осиротевших записей при старте.
 *
 * ## Чего здесь нет
 *
 * Сборки доменов, которые лишь **читают** порт исполнения: MCP-источник
 * исполнителя (`attachExecutorMcpSource`), детекция окружения (`detectRuntimeDeps`),
 * оркестратор и роуты. Нет и обращений к `$SYNTH_DATA_DIR` в обход портов
 * (ADR-096): и `dataDir`, и контекст хранения приходят снаружи — `deps.ts`
 * остаётся композиционным корнем.
 *
 * Порядок инициализации, обработка ошибок, все проверки `storageDegraded`/
 * `backgroundService` и порядок восстановления терминалов — прежние: поведение
 * не меняется (ADR-095).
 */
import { join } from 'node:path';
import type { Message, ResolvedExecutionConfig } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { LiveBackgroundSettings } from '../../storage/runtime-settings.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { EventBus } from '../../events/bus.js';
import type { AgentRegistry } from '../../engine/agents/index.js';
import type { BackgroundRunService } from '../../engine/background/service.js';
import type { CommandAuditLog } from '../../engine/security/command-audit.js';
import type { StandaloneConfig } from '../app.js';
import { createExecutorMetricsCollector } from '../../metrics/collectors/executor.js';
import { createInstanceExecutionPort } from '../../execution/factory.js';
import { createExecutionRouter } from '../../execution/router.js';
import { createExecutorMcpPoolResolver } from '../../engine/mcp/executor-mcp-source.js';
import { createScriptRunAuditFinisher } from '../../engine/security/command-audit.js';
import { ProcessService } from '../../engine/processes/service.js';
import { ScriptService } from '../../engine/scripts/service.js';
import {
  WorktreeService,
  publishWorktreeUpdated,
  startWorktreeSweeper,
} from '../../engine/worktree/index.js';
import { resolveTerminalSettings } from '../../engine/terminal/config.js';
import { buildTerminalRunNotification } from '../../engine/terminal/runs.js';
import { createTerminalPortResolver } from './terminal-port.js';
import { createTerminalService } from './terminal-service.js';

/** Порты хранения, нужные контуру исполнения (остальные не трогаем). */
type ExecutionPorts = Pick<StorageContext, 'settings' | 'projects' | 'blobs' | 'worktrees'>;

/** Зависимости сборки контура исполнения (`deps.ts` — композиционный корень). */
export interface CreateExecutionServicesInput {
  /** Разрешённый конфиг standalone-инстанса (секции `terminal`/`background`/…). */
  config: StandaloneConfig;
  /** Каталог данных инстанса (workspaces, реестр скриптов, журнал исполнений). */
  dataDir: string;
  /** Порты слоя хранения (ADR-096): настройки, проекты, блобы, worktrees. */
  storage: ExecutionPorts;
  /** ADR-098: хранилище деградировано — сервисы фоновой записи не собираются. */
  storageDegraded: boolean;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /**
   * Эффективная секция `execution` (env/CLI > runtime > config.yaml, ADR-135).
   * Секция — параметр запуска (инвариант 24), поэтому порты собираются здесь.
   */
  effectiveExecutionConfig: ResolvedExecutionConfig | undefined;
  /** Менеджер сессий: профиль терминала, idle-правило, привязанный worktree. */
  sessionManager: SessionManager;
  /** Реестр агентов: профиль исполнения терминала по роли сессии. */
  agentRegistry: AgentRegistry;
  /** Шина событий инстанса (ADR-024): метаданные терминала, `worktree.updated`. */
  eventBus: EventBus;
  /** Журнал исполнений команд (ADR-136): метаданные терминала и процессов. */
  commandAuditLog: CommandAuditLog;
  /** Единый нотификатор фоновых прогонов (ADR-113) — доставка результата запуска. */
  notifyBackgroundParent: (sessionId: string, message: Message) => Promise<void>;
  /** Реестр фоновых прогонов (PROP-096); `undefined` — сервиса процессов нет. */
  backgroundService: BackgroundRunService | undefined;
  /** Живое состояние секции `background` (лимиты, предел лога). */
  backgroundSettings: LiveBackgroundSettings;
  /** ADR-126/ADR-069: project-trust гейт реестра скриптов (`!`-запуск). */
  effectiveSkillsTrustedProjectDirs: string[];
  /** ADR-114: рабочий каталог по умолчанию для worktree-операций. */
  defaultWorkingDir: string;
}

/**
 * Собрать контур исполнения: порт, роутер, терминалы, процессы, скрипты, worktrees.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * порт → роутер → резолвер пула → терминалы (`setAutoRestore` →
 * `restoreFromSnapshots` → `setEnabled`) → процессы → скрипты → worktrees →
 * sweep.
 */
export async function createExecutionServices(input: CreateExecutionServicesInput) {
  const {
    config,
    dataDir,
    storage,
    storageDegraded,
    metrics,
    effectiveExecutionConfig,
    sessionManager,
    agentRegistry,
    eventBus,
    commandAuditLog,
    notifyBackgroundParent,
    backgroundService,
    backgroundSettings,
    effectiveSkillsTrustedProjectDirs,
    defaultWorkingDir,
  } = input;
  const {
    settings: settingsStore,
    projects: projectStore,
    blobs,
    worktrees,
  } = storage;

  // ADR-077: порт исполнения команд. Режим (`inline`/`remote`) — параметр
  // запуска процесса (инвариант 24), поэтому порт собирается здесь, при
  // старте, и не переинициализируется на лету. Выбор режима — фабрика
  // `execution/factory.ts` (`remote` → удалённый порт, fail-closed).
  //
  // ADR-094: удалённому порту передаётся приёмник метрик исполнения
  // (`synth_executor_*`): очередь, занятость пула, ожидание и исход команд.
  // Реестр метрик в пакет исполнителя не попадает — только узкий интерфейс.
  const executorMetrics = metrics ? createExecutorMetricsCollector(metrics) : undefined;
  // PROP-135 Ф4b-1: при `provider: http` адреса исполнителей приходят от
  // provisioner'а — instance-порт собирается **лениво** (на instance-пул),
  // статический `execution.remote.url` не требуется.
  const executionPort = await createInstanceExecutionPort(
    effectiveExecutionConfig,
    executorMetrics ? { metricsSink: executorMetrics } : undefined,
  );

  // PROP-135 Ф4a: роутер портов исполнения (пулы/профили). Порты профилей
  // создаются **на старте** (инвариант 24: `execution.*` — параметр запуска),
  // поэтому роутер синхронен: `portFor(profile)` отдаёт порт профиля.
  // Instance-порт переиспользуется (второй клиент удалённого пула не нужен).
  const executionRouter = await createExecutionRouter({
    config: effectiveExecutionConfig,
    ...(executorMetrics ? { metricsSink: executorMetrics } : {}),
    instancePort: executionPort,
  });

  // PROP-135 слайс 5b-2: резолвер **проектного** (браузерного) пула для
  // вызовов MCP-инструментов исполнителя: по `projectId` цели — адреса и
  // токен пула `project:<id>:browser:<profile>`. Роутер не умеет отдавать
  // ссылку (`poolRefFor` нет — `inline`/вырожденный роутер) → резолвера нет,
  // вызовы идут с инстанс-пула (прежнее поведение).
  const executorMcpResolvePool = createExecutorMcpPoolResolver(executionRouter);

  // PROP-132 (Ф3в): сервис терминалов инстанса — **один экземпляр на процесс**
  // (реестр живых терминалов, поток вывода, ввод, лимиты, аудит, метрики).
  //
  // Жизненный цикл — здесь, а не в `mount-routes.ts`: сервис гасится на
  // graceful shutdown (`stopTerminalService`), а мастер-выключатель
  // `terminal.enabled` применяется **live** (`setEnabled`): живые терминалы
  // закрываются, создание новых запрещается — рестарт не нужен.
  //
  // Зависимости: порт исполнения (PTY открывается на точке исполнения,
  // ADR-077), шина сессий (метаданные терминала), журнал исполнений команд
  // (ADR-136 — только метаданные), реестр метрик (ADR-094) и менеджер
  // сессий (правило idle: живой терминал не убиваем, пока в сессии идёт ход).
  //
  // PROP-135: порт терминала выбирается **тем же** роутером, что и порт тулов
  // (профиль по binding'у + область пула + `workspaceSubPath`) — терминал живёт
  // на той же точке исполнения, что и ход сессии.
  const terminalPortResolver = createTerminalPortResolver({
    router: executionRouter,
    // ADR-148: резолвер профиля читает только `settings` сессии.
    sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    projects: { load: (id: string) => projectStore.load(id) },
    agents: { get: (role: string) => agentRegistry.get(role) },
    workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
  });
  // Эффективные настройки секции `terminal` (env > runtime > config > default,
  // по каждому полю): читаются **до** сборки сервиса — параметры выполнения
  // (`idleMinutes`/`maxPerProject`/`maxPerInstance`), оболочка новых терминалов
  // и журналирование ввода приезжают стартовыми значениями, а дальше меняются
  // live из `/api/v2/settings/terminal`.
  const terminalRuntime = await settingsStore.getTerminal();
  const terminalSettings = resolveTerminalSettings({
    ...(config.terminalConfig ? { config: config.terminalConfig } : {}),
    runtime: terminalRuntime,
    env: process.env,
  });
  const terminalService = createTerminalService({
    port: executionPort,
    resolvePort: terminalPortResolver,
    blobs,
    eventBus,
    commandAuditLog,
    ...(metrics ? { metrics } : {}),
    // ADR-148: правило idle терминала смотрит только `currentStream`.
    sessions: { getSession: (id: string) => sessionManager.getSessionMeta(id) },
    limits: {
      idleMs: terminalSettings.idleMinutes * 60_000,
      maxPerProject: terminalSettings.maxPerProject,
      maxPerInstance: terminalSettings.maxPerInstance,
    },
    defaultShell: terminalSettings.shell,
    auditInput: terminalSettings.auditInput,
    // PROP-132 (Ф5): результат запуска команды в терминале приходит в сессию
    // **сообщением** — тем же нотификатором, что у фоновых шелл-процессов
    // (ADR-113): ровно одна копия (steer при активном ходе, иначе очередь).
    onRunFinished: async (run, terminal) => {
      const sessionId = terminal?.sessionId ?? run.sessionId;
      if (!sessionId) {
        // Терминал без привязки к сессии — уведомлять некуда (только лог).
        console.warn(
          `[terminal] терминал ${run.terminalId} не привязан к сессии — результат запуска ${run.runId} не доставлен`,
        );
        return;
      }
      await notifyBackgroundParent(sessionId, buildTerminalRunNotification(run));
    },
  });
  // PROP-132: восстановление терминалов из снимков — тот же порядок
  // приоритета. Значение применяется **до** восстановления: выключенное
  // восстановление → снимки не поднимаются (их уберёт reaper).
  terminalService.setAutoRestore(terminalSettings.autoRestore);
  // Снимки терминалов поднимаются **до** применения мастер-выключателя:
  // восстановление поднимает **процесс** (новый PTY) для терминалов, живых на
  // момент остановки, — при выключенном контуре они сразу закрываются
  // (`setEnabled(false)`), при включённом возвращаются с сохранённой историей
  // вывода.
  const restoredTerminals = await terminalService.restoreFromSnapshots();
  if (restoredTerminals > 0) {
    console.log(`[terminal] восстановлено терминалов из снимков: ${restoredTerminals}`);
  }
  terminalService.setEnabled(terminalSettings.enabled);

  // PROP-097 (блок 5b): сервис фоновых шелл-процессов.
  //
  // Тот же порт исполнения, что у тулов (ADR-077): фон — это лишь способ
  // ожидания, а не отдельный путь исполнения. Учёт прогона — общий реестр
  // фоновых прогонов (`kind: 'process'`), лог — blob-хранилище (ADR-096).
  // В деградированном режиме хранилища сервиса нет (писать некуда).
  //
  // Логгер сервиса: предупреждения — в вывод процесса (в journal — консоль).
  const processLogger = { warn: (message: string) => console.warn(message) };
  const processService = backgroundService
    ? new ProcessService({
        executionPort,
        background: backgroundService,
        blobs,
        eventBus,
        // Снимок — fallback; живой предел лога читается при создании лога.
        limits: { maxLogBytes: config.backgroundConfig?.logMaxBytes ?? 10_485_760 },
        getMaxLogBytes: () => backgroundSettings.getMaxLogBytes(),
        logger: processLogger,
        // ADR-136/ADR-126 §5: терминальный переход фонового процесса
        // дописывает в журнал исполнений парную запись `finished`
        // (только метаданные — вывод процесса не пишется).
        onFinished: createScriptRunAuditFinisher({
          audit: commandAuditLog,
          logger: processLogger,
        }),
      })
    : undefined;

  // ADR-126 §5: сервис реестра скриптов проекта (`!`-запуск).
  //
  // Тот же экземпляр получают HTTP-роуты `/api/v2/sessions/:id/scripts*` и
  // тулы `script_list`/`script_run`. Создаётся только вместе с
  // `processService`: запускать скрипты негде (фоновые процессы в
  // деградированном режиме хранилища не создаются — писать прогоны некуда).
  const scriptService = processService
    ? new ScriptService({
        config: {
          dataDir,
          scriptsPaths: config.scriptsConfig?.paths ?? [],
          trustedProjectDirs: effectiveSkillsTrustedProjectDirs,
        },
        processService,
      })
    : undefined;

  // ADR-114: сервис worktree (per-session рабочий каталог).
  //
  // Один инстанс на процесс: его получают HTTP-роуты проектов
  // (`/projects/:id/worktrees*`), тулы `git_worktree_*` и привязка сессии
  // (`PATCH /sessions/:id { worktreeId }`). Порт инвентаря — из контекста
  // хранения (ADR-096); git-команды — через порт исполнения (ADR-077);
  // `onUpdated` публикует `worktree.updated` в каналы сессий проекта
  // (ADR-114 §6, ADR-024). В деградированном режиме хранилища сервиса нет
  // (писать некуда — split-brain).
  const worktreeService = storageDegraded
    ? undefined
    : new WorktreeService({
        repository: worktrees,
        workspacesRoot: config.workspacesRoot ?? join(dataDir, 'workspaces'),
        execution: executionPort,
        defaultWorkingDir,
        // Привязанная живая сессия — по полю `session.worktree` (ADR-114 §1.3).
        resolveAttachedSession: async (worktreeId: string) => {
          const sessions = await sessionManager.listSessions(undefined);
          return sessions.find((s) => s.worktree?.worktreeId === worktreeId)?.id;
        },
        onUpdated: (projectId: string, detail) => {
          void publishWorktreeUpdated({ eventBus, sessionStore: sessionManager }, {
            projectId,
            ...(detail.worktreeId !== undefined ? { worktreeId: detail.worktreeId } : {}),
            action: detail.action,
          });
        },
      });

  // ADR-114 §7.4: sweep осиротевших записей worktree при старте процесса
  // (записи без каталога — их чистит и prune проекта, §7.3). Фоново: старт
  // **не блокируется**, ошибка — в лог, процесс продолжает жить. В деградированном
  // режиме хранилища сервиса нет — вычищать нечего.
  if (worktreeService) startWorktreeSweeper(worktreeService);

  return {
    // ADR-094: приёмник метрик исполнения (`synth_executor_*`) — собран из
    // реестра инстанса; в пакет исполнителя реестр не попадает.
    executorMetrics,
    // ADR-077: порт исполнения команд — его читают оркестратор, тулы, пайплайны
    // и сам контур ниже (`detectRuntimeDeps` собирается в `deps.ts`).
    executionPort,
    // PROP-135: роутер портов по пулам/профилям — каталог профилей для роутов.
    executionRouter,
    // PROP-135 слайс 5b-2: резолвер проектного (браузерного) пула для
    // MCP-инструментов исполнителя (`undefined` — роутер не умеет `poolRefFor`).
    executorMcpResolvePool,
    // Эффективные настройки секции `terminal` (env > runtime > config > default).
    terminalSettings,
    // PROP-132 (Ф3в): сервис терминалов инстанса (один на процесс) + его
    // остановка на graceful shutdown (`dispose()`).
    terminalService,
    // PROP-097 (блок 5b): сервис фоновых шелл-процессов; в деградации — нет.
    processService,
    // ADR-126 §5: реестр скриптов проекта (HTTP-контур `/scripts*`).
    scriptService,
    // ADR-114: сервис worktree — HTTP-контур проектов и привязка сессии.
    worktreeService,
  };
}
