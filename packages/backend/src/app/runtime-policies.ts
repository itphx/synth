/**
 * Живые runtime-политики и egress — доменный сборщик первого шага декомпозиции
 * `app/deps.ts` (ADR-095, шаг B1).
 *
 * ## Зачем вынесено
 *
 * «Вынос по швам» из `app.ts` прошёл, а «центр тяжести» переехал в контейнер
 * зависимостей: `createBackendDeps` вырос до 3 516 строк и стал god-объектом
 * (та же регрессия, что была в core — ADR-095 §«Статус в коде»). Первый шаг
 * волны в backend собирает в отдельный модуль то, что живёт по **одному**
 * правилу: секция конфига → живой резолвер, который читают на каждый вызов
 * (поэтому правка из админки применяется без рестарта), плюс egress-контур,
 * который ставится один раз на процесс.
 *
 * ## Что здесь
 *
 * - живые резолверы секций `settings.json`/PG: `context.defaults`,
 *   `context.stickyNotes`, `ssh.mode`, `background`, `audit`, `permission`,
 *   `attachments`, `context.windowPolicy`, `agents.subagentMaxInputTokens`,
 *   `limits.sessionOpsPerMinute` — приоритет **env > runtime > config.yaml >
 *   default**;
 * - стартовые `refresh()` живых резолверов и retention-прогон журнала решений
 *   (best-effort: старт инстанса не падает из-за уборки, ADR-092);
 * - шов журнала решений по подтверждениям прав (`permissionAuditSink`,
 *   `scope:'permission'`) и сборщик роллапов аналитики (write-path, ADR-102);
 * - egress: живой резолвер политики (ADR-071 §2.3.1), журнал внешних запросов,
 *   глобальная установка рантайма (`configureEgressRuntime`) и retention
 *   журнала.
 *
 * ## Чего здесь нет
 *
 * Ничего, кроме портов слоя хранения (ADR-096) и разрешённого `config.synth`:
 * обращений к `$SYNTH_DATA_DIR` в обход портов, сети и LLM-вызовов.
 * `sessionManager` собирается в `deps.ts` **ниже** первого из двух сборщиков,
 * поэтому актор записи журнала решений (владелец сессии) приходит late-bound
 * замыканием `getSessionOwnerId` — вызов происходит уже после сборки менеджера.
 * `configureEgressRuntime` — глобальная установка процесса, поэтому она живёт
 * в сборщике egress, а не в композиционном корне.
 *
 * Порядок создания резолверов, проверки `storageDegraded` и обработка ошибок
 * `prune()` — прежние: поведение не меняется (ADR-095).
 */
import type { StorageContext } from '@itphx/synth-core';
import type { SynthConfig } from '@itphx/synth-shared';
import {
  // ADR-115: живое состояние runtime-настроек вложений (`/settings/attachments`).
  createLiveAttachmentsSettings,
  // Политика контекстного окна (`/settings/context-window`).
  createLiveContextWindowPolicy,
  // Бюджет промпта саб-агента (`/settings/agents-limits`).
  createLiveSubagentMaxInputTokens,
  // Лимит тяжёлых операций с сессиями (`/settings/limits`).
  createLiveSessionOpsPerMinute,
  // Дефолты оптимизации контекста новых сессий (`/settings/context-defaults`).
  createLiveContextDefaults,
  // Instance-wide лимиты заметок сессии (`/settings/sticky-notes`).
  createLiveStickyNotesLimits,
  // Instance-wide лимиты проектных инструкций (`/settings/instructions`).
  createLiveInstructionsLimits,
  // PROP-124: режим инстанса для SSH-ключей (`/settings/ssh`).
  createLiveSshMode,
  // Этап 1 roadmap 0.13 (блок 4): секция `background` (`/settings/background`).
  createLiveBackgroundSettings,
  createLiveAuditSettings,
  // Правила подтверждений по умолчанию (`/settings/permissions`).
  createLivePermissionSettings,
  // Журнал решений по подтверждениям прав (`scope:'permission'`): шов записи.
  createPermissionAuditSink,
  AnalyticsRecorder,
  createEgressPolicyResolver,
  createEgressLogSink,
  configureEgressRuntime,
  startEgressLogPruner,
} from '@itphx/synth-core';

/** Порты хранения, нужные runtime-политикам и egress (остальные не трогаем). */
type PolicyPorts = Pick<
  StorageContext,
  'settings' | 'securityAudit' | 'egressRequests' | 'analyticsRollups'
>;

/** Зависимости сборки runtime-политик (`deps.ts` — композиционный корень). */
export interface CreateRuntimePoliciesInput {
  /** Разрешённый конфиг инстанса (`config.synth`: секции `context`/`ssh`/`background`/`permission`). */
  config: SynthConfig;
  /** Порты слоя хранения (ADR-096): настройки, журнал решений, egress-журнал, роллапы. */
  storage: PolicyPorts;
  /** ADR-098: хранилище деградировано — фоновые писатели отключаются. */
  storageDegraded: boolean;
  /** Late-bound: `sessionManager` собирается ниже по файлу (актор записи журнала). */
  getSessionOwnerId: (sessionId: string) => Promise<string | undefined>;
}

/**
 * Собрать живые runtime-политики, шов журнала решений и сборщик аналитики.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * `refresh()` живых резолверов и retention-прогон журнала идут **здесь**, до
 * первого потребителя, а `prune` вызывается best-effort.
 */
export async function createRuntimePolicies(input: CreateRuntimePoliciesInput) {
  const { config, storage, storageDegraded, getSessionOwnerId } = input;
  const { settings: settingsStore, securityAudit, analyticsRollups } = storage;

  // Дефолты оптимизации контекста для новых сессий (`context.defaults`):
  // runtime-патч поверх config.yaml; применяются без рестарта.
  const contextDefaultsSettings = createLiveContextDefaults({
    config: config.context?.defaults,
    runtime: await settingsStore.getContextDefaults(),
  });
  // Instance-wide лимиты заметок сессии (`context.stickyNotes`): runtime-патч
  // поверх config.yaml; применятся без рестарта (резолвер читается на операцию).
  const stickyNotesLimitsSettings = createLiveStickyNotesLimits({
    config: config.context?.stickyNotes,
    runtime: await settingsStore.getStickyNotesLimits(),
  });
  // Instance-wide лимиты проектных инструкций (`instructions`): runtime-патч
  // поверх config.yaml; применяется без рестарта. Конфиг-база мапится из
  // `instructions.maxChars` и `instructions.lazy.maxChars`.
  const instructionsLimitsSettings = createLiveInstructionsLimits({
    config: config.instructions
      ? {
          maxChars: config.instructions.maxChars,
          lazyMaxChars: config.instructions.lazy.maxChars,
        }
      : undefined,
    runtime: await settingsStore.getInstructionsLimits(),
  });
  // PROP-124: режим инстанса для SSH-ключей (`ssh.mode`): приоритет
  // env > runtime > config.yaml > `tools`; применяется без рестарта.
  const sshModeSettings = createLiveSshMode({
    config: config.ssh?.mode,
    runtime: await settingsStore.getSshMode(),
  });
  // Этап 1 roadmap 0.13 (блок 4): секция `background` (реестр фоновых
  // прогонов) — приоритет env > runtime > config.yaml > default. Один
  // экземпляр на процесс: сервисы/прунеры/оркестратор читают его на каждый
  // запуск/тик, поэтому runtime-настройка применяется без рестарта.
  const backgroundSettings = createLiveBackgroundSettings({
    store: settingsStore,
    config: config.background,
  });
  await backgroundSettings.refresh();
  // Журнал **решений по подтверждениям прав** (`scope:'permission'`):
  // runtime-секция `audit` (режим + retention), env > runtime > default.
  const auditSettings = createLiveAuditSettings({ store: settingsStore });
  await auditSettings.refresh();
  // Правила подтверждений **по умолчанию** (`settings.json`/PG → `permission`):
  // runtime > `config.synth.permission.rules` > пустая карта, runtime заменяет
  // карту целиком. Один экземпляр на процесс: оркестратор получает правила
  // дефолтом (и на `PUT`/`DELETE` `/api/v2/settings/permissions` —
  // `setDefaultPermissionRules`), поэтому правка из админки live.
  // `askTimeoutMs` секцией не управляется (`/settings/security`).
  const permissionSettings = createLivePermissionSettings({
    store: settingsStore,
    config: config.permission,
  });
  await permissionSettings.refresh();
  // Retention-прогон на старте — best-effort (см. core-сборку).
  if (!storageDegraded && typeof securityAudit.prune === 'function') {
    try {
      const removed = await securityAudit.prune(auditSettings.getRetentionDays());
      if (removed > 0) {
        console.info(`[permission] retention журнала решений: удалено ${removed} записей`);
      }
    } catch (err) {
      console.warn(
        `[permission] retention журнала решений не выполнен: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // Шов журнала решений: один на процесс — оркестратор (`permissionAudit`) и
  // его менеджер ожиданий (`onDecision`).
  const permissionAuditSink = createPermissionAuditSink({
    ...(storageDegraded ? {} : { repository: securityAudit }),
    // ADR-148: аудиту решения нужен только владелец сессии — метаданные.
    actorOf: async (sessionId) => (await getSessionOwnerId(sessionId)) ?? 'local',
    mode: () => auditSettings.getMode(),
  });
  // ADR-102: сборщик роллапов аналитики (write-path) — только через порт слоя
  // хранения; в деградации выключен (не пишем домен в файловый фоллбек).
  const analytics = storageDegraded ? undefined : new AnalyticsRecorder({ repo: analyticsRollups });

  return {
    contextDefaultsSettings,
    stickyNotesLimitsSettings,
    instructionsLimitsSettings,
    sshModeSettings,
    backgroundSettings,
    auditSettings,
    permissionSettings,
    permissionAuditSink,
    analytics,
  };
}

/** Зависимости сборки egress-контура (`deps.ts` — композиционный корень). */
export interface CreateEgressPoliciesInput {
  /** Разрешённый конфиг инстанса (`config.synth`: секции `egress`, `mcp`, `attachments`, `agents`, `limits`). */
  config: SynthConfig;
  /** Порты слоя хранения (ADR-096): настройки, журнал внешних запросов. */
  storage: PolicyPorts;
  /** ADR-098: хранилище деградировано — retention-прунер журнала не запускается. */
  storageDegraded: boolean;
}

/**
 * Собрать egress-контур и живые резолверы, лежащие в том же диапазоне `deps.ts`.
 *
 * Второй сборщик, а не продолжение первого: в композиционном корне между ними
 * стоит сборка реестра MCP (`McpManager` + сид реестра), поэтому egress
 * ставится позже — на прежнем месте. Четыре живых резолвера вложений, окна
 * контекста и лимитов входят сюда же: они объявлены **между** установкой
 * egress-рантайма и стартом retention-прунера, и вынос их отдельно порвал бы
 * блок или сдвинул старт прунера (порядок инициализации — прежний).
 */
export async function createEgressPolicies(input: CreateEgressPoliciesInput) {
  const { config, storage, storageDegraded } = input;
  const { settings: settingsStore, egressRequests } = storage;

  // Egress: живой резолвер политики (settings.json → config.yaml → дефолт) и
  // журнал внешних запросов. Резолвер читает стор на каждый запрос (live).
  const egressResolver = createEgressPolicyResolver(settingsStore, {
    tools: config.egress.tools,
    webhooks: config.egress.webhooks,
    mcp: config.mcp.networkPolicy,
  });
  const egressLogConfig = config.egress.log;
  const egressLog = createEgressLogSink(egressRequests, { enabled: () => egressLogConfig.enabled });
  configureEgressRuntime({ resolver: egressResolver, log: egressLog });
  // ADR-115: живое состояние настроек вложений. Приоритет env > runtime
  // (`settings.json`/PG) > config.yaml > defaults; мутации — админ-API
  // `/api/v2/settings/attachments`. Резолвер синхронный: сервис вложений,
  // промпт и GC читают его на каждый вызов (применение без рестарта).
  const attachmentsSettings = createLiveAttachmentsSettings({
    config: config.attachments,
    runtime: await settingsStore.getAttachments(),
  });

  // Политика ограничения контекстного окна (`context.windowPolicy`):
  // приоритет env > runtime > config.yaml > default; применяется сразу.
  const contextWindowSettings = createLiveContextWindowPolicy({
    config: config.context?.windowPolicy,
    runtime: await settingsStore.getContextWindowPolicy(),
  });

  // Предохранитель объёма промпта саб-агента (`agents.subagentMaxInputTokens`):
  // приоритет env > runtime > config.yaml > 0; читается при сборке `task` extra.
  const subagentMaxInputTokensSettings = createLiveSubagentMaxInputTokens({
    config: config.agents.subagentMaxInputTokens,
    runtime: await settingsStore.getSubagentMaxInputTokens(),
  });
  // Лимит тяжёлых операций ресурса сессий (`limits.sessionOpsPerMinute`):
  // приоритет env > runtime > config.yaml > 10; `0` — без лимита. Лимитеры
  // читают значение на каждый запрос — runtime-настройка применяется без рестарта.
  const sessionOpsPerMinuteSettings = createLiveSessionOpsPerMinute({
    config: config.limits.sessionOpsPerMinute,
    runtime: await settingsStore.getSessionOpsPerMinute(),
  });
  const stopEgressLogPruner = storageDegraded || !egressLogConfig.enabled
    ? () => {}
    : startEgressLogPruner(egressRequests, { getRetentionDays: () => egressLogConfig.retentionDays });

  return {
    // Egress: резолвер нужен точкам сборки в `deps.ts` (сетевая политика MCP,
    // webhooks, роуты настроек), секция журнала — в возвращаемый объект сборки,
    // остановка прунера — на graceful shutdown.
    egressResolver,
    egressLogConfig,
    stopEgressLogPruner,
    // ADR-115: живые резолверы вложений и лимитов — их читают сервисы ниже.
    attachmentsSettings,
    contextWindowSettings,
    subagentMaxInputTokensSettings,
    sessionOpsPerMinuteSettings,
  };
}
