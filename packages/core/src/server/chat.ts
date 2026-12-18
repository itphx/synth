import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import type { SynthConfig, InstructionsConfig } from '@itphx/synth-shared';
import { resolveDefaultWorkspace, resolveWorkspacesRoot, resolveStorageBackend, resolvePostgresConfig, resolvePostgresPassword, resolveExecutionConfig, readTlsRuntimeSettings } from '@itphx/synth-shared';
import { DEFAULT_TOOL_OUTPUT_MAX_BYTES, DEFAULT_TOOL_OUTPUT_MAX_LINES, resolvePromptInjection } from '@itphx/synth-shared/config';
import {
  SessionManager, EventBus,
  ContextBuilder, ContextOptimizer, ChatOrchestrator,
  createToolRegistry, createAgentRegistry,
  detectRuntimeDeps,
  createStorageContextAsync,
  // PROP-136 (слайс 136a): журнал исполнений команд (standalone по умолчанию выключен).
  createCommandAuditLog,
  // PROP-136b (слайс 136b-2a): зеркальный чекер команд (standalone по умолчанию выключен).
  createCommandPolicyProvider,
} from '../index.js';
import type { StorageContext } from '../index.js';
import type { ProviderConfig, ModelConfig, SummarizationConfig } from '@itphx/synth-shared';
import type { Message } from '@itphx/synth-shared';
import { MessageRole, nowISO, generateId, makeTextPart } from '@itphx/synth-shared';
import { mergeSecurityConfig } from '../storage/runtime-settings.js';
import { DEFAULT_AGENT_ID } from '../engine/agents/index.js';
import { createExecutionPortForConfig } from '../execution/factory.js';
import { SkillService } from '../engine/skills/service.js';
import { CommandService, isLocalCommandStatus } from '../engine/commands/service.js';
// PROP-145 (шаг 3b): ключ провайдера — единый резолвер (env > vault > legacy).
import { ProviderApiKeyCache } from '../security/provider-api-key.js';

export interface SingleChatOptions {
  message: string;
  model?: string;
  provider?: string;
  agent?: string;
  dataDir: string;
  config: SynthConfig;
  /** ADR-069 §9.2: override проектных инструкций (CLI `--ignore-rules`/`--safe-mode`). */
  instructionsConfig?: InstructionsConfig;
}

export async function runSingleChat(options: SingleChatOptions): Promise<void> {
  // ADR-096 (W2.4): единый контекст хранения (`createStorageContextAsync` —
  // resolved backend, включая `postgres` через динамический драйвер).
  const storage = await createStorageContextAsync(
    resolveStorageBackend(options.config, process.env),
    {
      dataDir: options.dataDir,
      env: process.env,
      postgres: resolvePostgresConfig(options.config, process.env),
      postgresPassword: resolvePostgresPassword({ dataDir: options.dataDir }, process.env),
      ...(options.config.security?.tls ? { security: { tls: options.config.security.tls } } : {}),
      ...(() => {
        const runtime = readTlsRuntimeSettings(options.dataDir);
        return runtime ? { tlsRuntime: runtime } : {};
      })(),
      bundlesPath: options.config.commands?.bundlesPath,
    },
  );
  // ADR-096 (волна 5): one-shot путь — контекст закрываем явно (`close?()`
  // освобождает пул БД), не полагаясь только на `allowExitOnIdle` драйвера.
  let code = 1;
  try {
    code = await _runSingleChat(options, storage);
  } finally {
    await storage.close?.().catch(() => {});
  }
  if (code !== 0) process.exit(code);
}

/**
 * Тело одного чат-запроса (ADR-096: контекст хранения передаётся снаружи —
 * его освобождает `runSingleChat`). Возвращает код выхода процесса: 0 — успех,
 * 1 — ошибка (выход выполняет обёртка — после закрытия контекста).
 */
async function _runSingleChat(options: SingleChatOptions, storage: StorageContext): Promise<number> {
  const dataDir = options.dataDir;

  const defaultWorkingDir = resolveDefaultWorkspace(options.config, {
    ...process.env,
    SYNTH_DATA_DIR: options.dataDir,
  });
  await mkdir(defaultWorkingDir, { recursive: true });

  const workspacesRoot = resolveWorkspacesRoot(options.config, {
    ...process.env,
    SYNTH_DATA_DIR: options.dataDir,
  });

  const sessionManager = new SessionManager(storage.sessions);
  const providerStore = storage.providers;
  const modelStore = storage.models;
  const providerCache = new Map<string, ProviderConfig>();
  (await providerStore.list()).forEach((p) => providerCache.set(p.name, p));
  const modelCache = new Map<string, ModelConfig>();
  (await modelStore.list()).forEach((m) => modelCache.set(m.id, m));

  // PROP-145 (шаг 3b): ключ провайдера — в vault (или env), не plaintext в
  // `providers/<name>.json`. CLI-чат собирает зависимости сам (вне
  // `createStandaloneDeps`), поэтому кэш разрешённых значений гидратируется
  // здесь тем же единым резолвером (env > vault > legacy > none): движок
  // читает ключ синхронно через `providerLoader`, а резолв — асинхронный.
  // Неразрешимая ссылка отказывает при вызове (машинный код, не пустой ключ).
  const providerApiKeys = new ProviderApiKeyCache({
    load: (name) => providerCache.get(name) ?? null,
    names: () => [...providerCache.keys()],
    secrets: storage.secrets,
    env: process.env,
  });
  await providerApiKeys.refreshAll();

  // ADR-126: сервис скиллов + slash-команд (резолвинг в core до LLM).
  // ADR-116: instance-скиллы — порт хранения (`storage.skills`), иначе сервис
  // создал бы собственный файловый стор и писал бы мимо backend'а.
  const skillService = new SkillService({
    dataDir,
    store: storage.skills,
    configPaths: options.config.skills?.paths,
    urls: options.config.skills?.urls,
    trustedProjectDirs: options.config.skills?.trustedProjectDirs,
    toolsets: options.config.skills?.toolsets,
  });
  const bundleStore = storage.skillBundles;
  const commandService = new CommandService({
    config: {
      dataDir,
      commandsPaths: options.config.commands?.paths ?? [],
      bundlesPath: options.config.commands?.bundlesPath ?? 'skill-bundles',
      conflict: options.config.commands?.conflict ?? { mode: 'bundle-wins', namespacePrefix: false },
      maxArgumentsLength: options.config.commands?.maxArgumentsLength ?? 10_000,
      maxRenderedBytes: options.config.commands?.maxRenderedBytes ?? 200_000,
      toolsets: options.config.skills?.toolsets ?? {},
      trustedProjectDirs: options.config.skills?.trustedProjectDirs,
      inlineShell: options.config.skills?.inlineShell ?? false,
    },
    skillRuntime: skillService,
    skillSource: skillService,
    bundleStore,
  });

  // ADR-126 §9: локальные `/`-команды (help/skills/commands/summary) не
  // поднимают LLM и не требуют настроенного провайдера. `/summary` НЕ
  // короткозамыкается здесь: оркестратор запускает реальную суммаризацию
  // (как в SSE-пути), поэтому управление уходит в обычный поток.
  const trimmedMessage = options.message.trimStart();
  if (trimmedMessage.startsWith('/')) {
    const resolved = await commandService.resolve(trimmedMessage, {
      projectWorkspace: defaultWorkingDir,
      permissionConfig: options.config.permission,
    });
    const localOnly = resolved && isLocalCommandStatus(resolved.status);
    if (localOnly && resolved) {
      console.log(resolved.output ?? '');
      return 0;
    }
  }

  const providerName = options.provider || options.config.llm.defaultProvider;
  const modelName = options.model || options.config.llm.defaultModel;

  if (!providerName || !modelName) {
    console.error('Ошибка: не указан провайдер и/или модель.');
    console.error('Укажите через --provider и --model или настройте конфигурацию.');
    return 1;
  }

  const providerConfig = providerCache.get(providerName);
  if (!providerConfig) {
    console.error(`Ошибка: провайдер "${providerName}" не найден.`);
    console.error('Настройте провайдера через: synth config provider add');
    return 1;
  }

  const eventBus = new EventBus();
  const contextConfig = storage.contextFiles;
  const profilesStore = storage.profiles;
  const contextBuilder = new ContextBuilder(contextConfig, {
    profilesStore,
    projectDataDir: `${dataDir}/projects`,
    defaultLanguage: 'ru',
  });

  // PROP-145 (шаг 3b): `apiKey` — уже разрешённое значение (env > vault >
  // legacy); неразрешимая ссылка бросает ошибку с машинным кодом (fail-closed).
  const providerLoader = (name: string): ProviderConfig | null => {
    const provider = providerCache.get(name);
    return provider ? providerApiKeys.apply(provider) : null;
  };

  // Загрузчик сохранённого контекстного окна модели (ModelConfig.contextWindow)
  const modelWindowLoader = (modelName: string): number => {
    for (const m of modelCache.values()) {
      if (m.name === modelName || m.id === modelName) {
        return m.contextWindow && m.contextWindow > 0 ? m.contextWindow : 0;
      }
    }
    return 0;
  };

  // Загрузчик сохранённого лимита вывода модели (ModelConfig.maxOutputTokens)
  const modelMaxOutputTokensLoader = (providerName: string, modelId: string): number | undefined => {
    for (const m of modelCache.values()) {
      if (m.provider !== providerName) continue;
      if (m.name === modelId || m.id === modelId
        || m.id === `${providerName}/${modelId}`) {
        return typeof m.maxOutputTokens === 'number' && m.maxOutputTokens > 0
          ? m.maxOutputTokens
          : undefined;
      }
    }
    return undefined;
  };

  const summarizationConfig: SummarizationConfig = {
    provider: providerName,
    model: modelName,
    temperature: 0.3,
    promptFile: 'SUMMARIZER',
  };
  const contextOptimizer = new ContextOptimizer(contextConfig, providerLoader, summarizationConfig, modelWindowLoader, {
    // Вызов сжатия создаётся мимо `getProvider` — лимит вывода проводим сюда
    // же (та же политика, что у шага агента): каталог модели → `llm.maxTokens`.
    resolveModelMaxOutputTokens: modelMaxOutputTokensLoader,
    ...(options.config.llm.maxTokens !== undefined
      ? { defaultMaxOutputTokens: options.config.llm.maxTokens }
      : {}),
  });

  const modelPriceLoader = (mn: string) => {
    for (const m of modelCache.values()) {
      if (m.name === mn || m.id === mn) {
        return {
          inputPrice: m.inputPrice,
          outputPrice: m.outputPrice,
          cacheReadPrice: m.cacheReadPrice,
          cacheWritePrice: m.cacheWritePrice,
          // Валюта: модель → провайдер → USD (обратная совместимость).
          currency: m.currency ?? providerCache.get(m.provider)?.currency ?? 'USD',
        };
      }
    }
    return null;
  };

  const toolRegistry = createToolRegistry();
  const agentRegistry = createAgentRegistry(toolRegistry, join(dataDir, 'agents'));

  // ADR-036: хранилище кастомных regex-паттернов детекции секретов (override ?? дефолт)
  const patternStore = storage.secretPatterns;

  // Защищённые пути: runtime-настройка protectedPaths.enabled приоритетнее config.yaml.
  // RuntimeSettingsStore читает {dataDir}/settings.json — если файла нет, возвращает {}.
  const settingsStore = storage.settings;
  const runtimeSecurity = await settingsStore.getSecuritySettings();
  const effectiveSecurityConfig = mergeSecurityConfig(options.config.security, runtimeSecurity);
  if (effectiveSecurityConfig) {
    // ADR-023: env `SYNTH_SECURITY_PROMPT_INJECTION_*` перекрывает runtime/config.
    effectiveSecurityConfig.promptInjection = resolvePromptInjection(
      options.config.security?.promptInjection,
      runtimeSecurity.promptInjection,
    ).config;
  }

  // ADR-126: сервис скиллов + slash-команд (резолвинг в core до LLM).
  // ADR-077: порт исполнения команд — по режиму `execution.mode`
  // (`inline` — исполнение в процессе, `remote` — удалённый исполнитель).
  const executionPort = await createExecutionPortForConfig(
    resolveExecutionConfig(options.config, process.env),
  );
  const orchestrator = new ChatOrchestrator({
    sessionManager,
    eventBus,
    contextBuilder,
    contextConfig,
    profilesStore,
    providerLoader,
    contextOptimizer,
    modelPriceLoader,
    dataDir,
    toolRegistry,
    agentRegistry,
    // ADR-096 (W2.4): порты хранилищ (SSH-ключи, словари, blob) — из контекста, без фоллбэков.
    sshKeyStore: storage.sshKeys,
    dictionaryStore: storage.dictionaries,
    // ADR-115/ADR-116: гидратация вложений читает blob-порт контекста хранения.
    blobs: storage.blobs,
    defaultWorkingDir,
    workspacesRoot,
    // ADR-076: таймауты сетевых git-операций (`git.*` конфига; 0 — без таймаута).
    ...(options.config.git?.cloneTimeoutMs !== undefined
      ? { gitCloneTimeoutMs: options.config.git.cloneTimeoutMs }
      : {}),
    ...(options.config.git?.fetchTimeoutMs !== undefined
      ? { gitFetchTimeoutMs: options.config.git.fetchTimeoutMs }
      : {}),
    // Таймауты git-тулов по классу операции: локальные изменяющие и сетевые.
    ...(options.config.git?.localTimeoutMs !== undefined
      ? { gitLocalTimeoutMs: options.config.git.localTimeoutMs }
      : {}),
    ...(options.config.git?.networkTimeoutMs !== undefined
      ? { gitNetworkTimeoutMs: options.config.git.networkTimeoutMs }
      : {}),
    // Общий предел вывода инструментов (`tools.outputMaxLines`/
    // `tools.outputMaxBytes`) — усечение результата тула с пояснением.
    toolOutputLimits: {
      maxLines: options.config.tools?.outputMaxLines ?? DEFAULT_TOOL_OUTPUT_MAX_LINES,
      maxBytes: options.config.tools?.outputMaxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES,
    },
    // Режим предъявления инструментов (`tools.mode`/`modeThreshold`/`maxLoaded`).
    ...(options.config.tools?.mode ? { toolsMode: options.config.tools.mode } : {}),
    ...(options.config.tools?.modeThreshold !== undefined
      ? { toolsModeThreshold: options.config.tools.modeThreshold }
      : {}),
    ...(options.config.tools?.maxLoaded !== undefined
      ? { toolsMaxLoaded: options.config.tools.maxLoaded }
      : {}),
    permissionConfig: options.config.permission,
    defaultPlanMode: options.config.session?.planMode,
    // Секция `session.autoTitle` — авто-именование сессии (ранний триггер).
    ...(options.config.session?.autoTitle ? { autoTitle: options.config.session.autoTitle } : {}),
    securityConfig: effectiveSecurityConfig,
    // PROP-136 (слайс 136a): аудит исполнений shell — конфиг `security.commandAudit`
    // (`SYNTH_COMMAND_AUDIT_ENABLED`); по умолчанию в standalone выключен.
    commandAudit: createCommandAuditLog({
      dataDir,
      ...(options.config.security?.commandAudit ? { config: options.config.security.commandAudit } : {}),
    }),
    // PROP-136b (слайс 136b-2a): зеркальный чекер команд — при `enabled`
    // (standalone по умолчанию выключен; без адреса — ошибка старта).
    ...(options.config.security?.commandPolicy?.enabled
      ? {
          commandPolicy:
            createCommandPolicyProvider(options.config.security.commandPolicy) ?? undefined,
        }
      : {}),
    gatewayConfig: options.config.llmGateway,
    gatewayPatternStore: patternStore,
    // ADR-084: decision-слой микро-каскада (config.decision).
    decisionConfig: options.config.decision,
    skillRuntime: skillService,
    commandRuntime: commandService,
    // ADR-069 Фаза 1: проектные инструкции (merged chain AGENTS.md).
    instructionsConfig: options.instructionsConfig ?? options.config.instructions,
    // ADR-069 Фаза 2a: project-trust гейт инструкций (config.skills.trustedProjectDirs).
    instructionsTrustedProjectDirs: options.config.skills?.trustedProjectDirs,
    // ADR-070 §2.9.1: зависимости окружения (git/rg/sh) — детекция при старте.
    runtimeDeps: await detectRuntimeDeps(executionPort),
    executionPort,
  });

  // ADR-089: CLI-чат поднимает менеджер сам, вне `createStandaloneApp`, поэтому
  // funnel `RequestSessionService` в области видимости недоступен. Это временная
  // сессия одного сообщения (удаляется в finally) — materialization, не request.
  const session = await sessionManager.createSession({
    title: undefined,
    settings: {
      provider: providerName,
      model: modelName,
      // Эффективный дефолт: runtime-настройка («Агенты») ?? DEFAULT_AGENT_ID.
      agentRole: options.agent || ((await settingsStore.getDefaultAgent()) ?? DEFAULT_AGENT_ID),
    },
  });
  session.userId = 'local';
  session.ownerId = 'local';
  // Атрибуция владельца — метаданные: точечная правка (`updatedAt` двигается —
  // паритет с прежним `updateSession`).
  const owned = await sessionManager.mutateMeta(session.id, (meta) => {
    meta.userId = 'local';
    meta.ownerId = 'local';
  });
  if (owned.found) session.updatedAt = owned.session.updatedAt;

  const message: Message = {
    id: generateId(),
    role: MessageRole.USER,
    seq: session.messages.length + 1,
    origin: 'local',
    parts: [makeTextPart(options.message)],
    content: options.message,
    createdAt: nowISO(),
    disabled: false,
    pinned: false,
    hidden: false,
    author: 'user',
    source: 'cli',
    metadata: { stream_id: generateId() },
  };

  // Первое сообщение — точечная дозапись в историю (`appendMessage`): снимок
  // сессии не перезаписывается. `ord`/`seq` выдаёт порт — забираем в локальный
  // объект, чтобы оркестратор видел те же значения, что в хранилище.
  // Сессия только что создана этим же кодом: её исчезновение — гонка с
  // удалением, для CLI-чата это не ошибка (`appendMessage` на менеджере бросает).
  const stored = await sessionManager.appendMessage(session.id, message).catch(() => null);
  if (stored) {
    message.seq = stored.seq;
    if (stored.ord !== undefined) message.ord = stored.ord;
  }
  // В памяти — тот же объект, что уходит в `processMessage` (идентичность).
  session.messages.push(message);

  const processMessage = orchestrator.createProcessMessage();
  const abortController = new AbortController();

  try {
    const result = await processMessage(
      session,
      message,
      abortController.signal,
      (event: string, data: Record<string, unknown>) => {
        if (event === 'stream.chunk' && data.content) {
          process.stdout.write(String(data.content));
        }
      },
    );

    if (result.error) {
      console.error('\nОшибка:', result.error);
      return 1;
    }
  } catch (err) {
    console.error('\nОшибка:', err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    // Удаляем временную сессию
    await sessionManager.deleteSession(session.id).catch(() => {});
  }

  console.log(); // завершающий перевод строки
  return 0;
}
