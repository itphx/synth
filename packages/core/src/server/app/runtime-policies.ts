/**
 * Живые runtime-политики + egress — доменный сборщик первого шага декомпозиции
 * `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * «Вынос по швам» из `server/app.ts` прошёл, а «центр тяжести» переехал в
 * контейнер зависимостей: `createStandaloneDeps` вырос до 3 802 строк и стал
 * god-объектом (ADR-095, регрессия). Первый шаг обратной декомпозиции — собрать
 * в отдельный модуль то, что живёт по **одному** правилу: секция настроек →
 * живой резолвер, который читают на каждый вызов (поэтому правка из админки
 * применяется без рестарта).
 *
 * ## Что здесь
 *
 * - живые резолверы секций `settings.json`/PG: `attachments`, `context`
 *   (windowPolicy/defaults/stickyNotes), `agents.subagentMaxInputTokens`,
 *   `limits.sessionOpsPerMinute`, `ssh.mode`, `background`, `audit`,
 *   `permission` — приоритет **env > runtime > config.yaml > default**;
 * - стартовые `refresh()` живых резолверов и retention-прогон журнала решений
 *   (best-effort: старт инстанса не падает из-за уборки, ADR-092);
 * - шов журнала решений по подтверждениям прав (`permissionAuditSink`,
 *   `scope:'permission'`) и сборщик роллапов аналитики (write-path, ADR-102);
 * - egress: живой резолвер политики, журнал внешних запросов и его retention.
 *
 * ## Чего здесь нет
 *
 * Ничего, кроме портов слоя хранения (ADR-096) и разрешённого `config`:
 * обращений к `$SYNTH_DATA_DIR` в обход портов, сети и LLM-вызовов.
 * `sessionManager` собирается в `deps.ts` **ниже** этого блока, поэтому актор
 * записи журнала (владелец сессии) приходит late-bound замыканием
 * `getSessionOwnerId` — вызов происходит уже после сборки менеджера.
 */
import type { StorageContext } from '../../storage/storage-context.js';
import {
  createLiveAttachmentsSettings,
  createLiveAuditSettings,
  createLiveBackgroundSettings,
  createLiveContextDefaults,
  createLiveContextWindowPolicy,
  createLivePermissionSettings,
  createLiveSessionOpsPerMinute,
  createLiveSshMode,
  createLiveStickyNotesLimits,
  createLiveInstructionsLimits,
  createLiveSubagentMaxInputTokens,
} from '../../storage/runtime-settings.js';
import { AnalyticsRecorder } from '../../analytics/recorder.js';
import { createEgressPolicyResolver } from '../../engine/net/egress-policy.js';
import { createEgressLogSink, startEgressLogPruner } from '../../engine/net/egress-log.js';
import { configureEgressRuntime } from '../../engine/net/egress-runtime.js';
import { createPermissionAuditSink } from '../../engine/permission/permission-audit.js';
import type { StandaloneConfig } from '../app.js';

/** Порты хранения, нужные runtime-политикам (остальные не трогаем). */
type PolicyPorts = Pick<StorageContext, 'settings' | 'securityAudit' | 'egressRequests' | 'analyticsRollups'>;

/** Зависимости сборки runtime-политик (`deps.ts` — композиционный корень). */
export interface CreateRuntimePoliciesInput {
  /** Разрешённый конфиг standalone-инстанса (config-фоллбеки секций). */
  config: StandaloneConfig;
  /** Порты слоя хранения (ADR-096): настройки, аудит, egress-журнал, роллапы. */
  storage: PolicyPorts;
  /** ADR-098: хранилище деградировано — фоновые писатели отключаются. */
  storageDegraded: boolean;
  /** Late-bound: `sessionManager` собирается ниже по файлу (актор записи журнала). */
  getSessionOwnerId: (sessionId: string) => Promise<string | undefined>;
}

/**
 * Собрать живые runtime-политики, шов журнала решений, аналитику и egress.
 *
 * Порядок инициализации и обработка ошибок — как в прежнем блоке `deps.ts`:
 * `refresh()` живых резолверов и retention-прогон журнала идут **здесь**, до
 * первого потребителя, а `prune` вызывается best-effort.
 */
export async function createRuntimePolicies(input: CreateRuntimePoliciesInput) {
  const { config, storage, storageDegraded, getSessionOwnerId } = input;
  const {
    settings: settingsStore,
    securityAudit,
    egressRequests,
    analyticsRollups,
  } = storage;

  // ADR-115: живое состояние настроек вложений. Инициализируется runtime-значением
  // (`settings.json`/PG), обновляется роутом `/api/v2/settings/attachments`;
  // сервис вложений, промпт и GC читают резолвер на каждый вызов (без рестарта).
  const attachmentsSettings = createLiveAttachmentsSettings({
    config: config.attachmentsConfig,
    runtime: await settingsStore.getAttachments(),
  });

  // Политика ограничения контекстного окна (`context.windowPolicy`):
  // приоритет env > runtime > config.yaml > default; применяется сразу —
  // оркестратор читает резолвер перед каждым LLM-вызовом.
  const contextWindowSettings = createLiveContextWindowPolicy({
    config: config.contextConfig?.windowPolicy,
    runtime: await settingsStore.getContextWindowPolicy(),
  });

  // Предохранитель объёма промпта саб-агента (`agents.subagentMaxInputTokens`):
  // приоритет env > runtime > config.yaml > 0; читается при сборке `task` extra.
  const subagentMaxInputTokensSettings = createLiveSubagentMaxInputTokens({
    config: config.agentsConfig?.subagentMaxInputTokens,
    runtime: await settingsStore.getSubagentMaxInputTokens(),
  });

  // Лимит тяжёлых операций с сессиями (`limits.sessionOpsPerMinute`):
  // приоритет env > runtime > config.yaml > 10; лимитер читает резолвер на
  // каждый запрос (runtime-изменение применяется без рестарта).
  const sessionOpsPerMinuteSettings = createLiveSessionOpsPerMinute({
    config: config.limitsConfig?.sessionOpsPerMinute,
    runtime: await settingsStore.getSessionOpsPerMinute(),
  });

  // Дефолты оптимизации контекста для **новых** сессий (`context.defaults`):
  // runtime-патч поверх config.yaml; менеджер сессий читает резолвер при
  // создании (`contextDefaults` в `deps.ts`) — применяется без рестарта.
  const contextDefaultsSettings = createLiveContextDefaults({
    config: config.contextConfig?.defaults,
    runtime: await settingsStore.getContextDefaults(),
  });

  // Instance-wide лимиты заметок сессии (`context.stickyNotes`): runtime-патч
  // поверх config.yaml; core-фабрика сессий читает резолвер при каждой
  // операции с заметкой — применяется без рестарта (существующие не обрезаются).
  const stickyNotesLimitsSettings = createLiveStickyNotesLimits({
    config: config.contextConfig?.stickyNotes,
    runtime: await settingsStore.getStickyNotesLimits(),
  });

  // Instance-wide лимиты проектных инструкций (`instructions`): runtime-патч
  // поверх config.yaml; оркестратор читает резолвер при каждой сборке блока —
  // применяется без рестарта (следующий ход видит новый кап). Конфиг-база
  // мапится из `instructions.maxChars` и `instructions.lazy.maxChars`.
  const instructionsLimitsSettings = createLiveInstructionsLimits({
    config: config.instructionsConfig
      ? {
          maxChars: config.instructionsConfig.maxChars,
          lazyMaxChars: config.instructionsConfig.lazy.maxChars,
          totalMaxChars: config.instructionsConfig.totalMaxChars,
        }
      : undefined,
    runtime: await settingsStore.getInstructionsLimits(),
  });

  // PROP-124: режим инстанса для SSH-ключей (`ssh.mode`): приоритет
  // env > runtime > config.yaml > `tools`; применяется без рестарта.
  const sshModeSettings = createLiveSshMode({
    config: config.sshConfig?.mode,
    runtime: await settingsStore.getSshMode(),
  });

  // Этап 1 roadmap 0.13 (блок 4): секция `background` (реестр фоновых
  // прогонов) — приоритет env > runtime > config.yaml > default. Один
  // экземпляр на процесс: сервисы реестра/процессов, pruner'ы и оркестратор
  // читают его на каждый запуск/тик, поэтому runtime-настройка
  // (`/api/v2/settings/background`) применяется без рестарта.
  const backgroundSettings = createLiveBackgroundSettings({
    store: settingsStore,
    config: config.backgroundConfig,
  });
  // Стартовое чтение runtime-патча (деградация хранилища — fail-soft внутри).
  await backgroundSettings.refresh();

  // Журнал **решений по подтверждениям прав** (`scope:'permission'`):
  // runtime-секция `audit` (режим `decisions`|`all` + retention), приоритет
  // env > runtime > default. Один экземпляр на процесс — его читают шов
  // журнала (на каждое решение) и retention-прогон ниже, поэтому правка из
  // админки (`PUT /api/v2/settings/audit`, следующий срез) применяется без
  // рестарта (`refresh()` после записи).
  const auditSettings = createLiveAuditSettings({ store: settingsStore });
  await auditSettings.refresh();

  // Правила подтверждений **по умолчанию** (`settings.json`/PG → `permission`):
  // приоритет runtime > `config.permission.rules` > пустая карта; runtime
  // заменяет карту целиком. Один экземпляр на процесс: оркестратор получает
  // правила дефолтом при сборке хода (и на `PUT`/`DELETE`
  // `/api/v2/settings/permissions` — `setDefaultPermissionRules`), поэтому
  // правка из админки применяется без рестарта. `askTimeoutMs` не входит в
  // секцию — он из `config.permission` и меняется `/settings/security`.
  const permissionSettings = createLivePermissionSettings({
    store: settingsStore,
    config: config.permissionConfig,
  });
  await permissionSettings.refresh();

  // Retention журнала решений: стартовый прогон, best-effort (ADR-092: старт
  // инстанса не падает из-за уборки). `prune` — опциональный метод порта:
  // фейки/альтернативные реализации могут его не иметь (тогда прунинга нет).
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

  // Шов журнала решений: один на процесс — его получают оркестратор
  // (`permissionAudit`) и менеджер ожиданий внутри него (`onDecision`).
  // Актор записи — владелец сессии (в standalone — локальный пользователь).
  const permissionAuditSink = createPermissionAuditSink({
    ...(storageDegraded ? {} : { repository: securityAudit }),
    // ADR-148: актор записи — только `ownerId`, история не нужна.
    actorOf: async (sessionId) => (await getSessionOwnerId(sessionId)) ?? 'local',
    mode: () => auditSettings.getMode(),
  });

  // ADR-102: сборщик роллапов аналитики (write-path) — только через порт слоя
  // хранения; в деградации выключен (чтоб не писать домен в файловый фоллбек).
  const analytics = storageDegraded ? undefined : new AnalyticsRecorder({ repo: analyticsRollups });

  // Egress: живой резолвер политики (settings.json → config.yaml → дефолт) и
  // журнал внешних запросов. Резолвер читает стор на каждый запрос — без
  // стартового снимка/кэша (live-применение без рестарта).
  const egressResolver = createEgressPolicyResolver(settingsStore, {
    tools: config.egressConfig?.tools,
    webhooks: config.egressConfig?.webhooks,
    mcp: config.mcpNetworkPolicy,
  });
  const egressLogConfig = config.egressConfig?.log ?? { enabled: true, retentionDays: 7 };
  const egressLog = createEgressLogSink(egressRequests, {
    enabled: () => egressLogConfig.enabled,
  });
  configureEgressRuntime({ resolver: egressResolver, log: egressLog });
  const stopEgressLogPruner = storageDegraded || !egressLogConfig.enabled
    ? () => {}
    : startEgressLogPruner(egressRequests, {
        getRetentionDays: () => egressLogConfig.retentionDays,
      });

  return {
    attachmentsSettings,
    contextWindowSettings,
    subagentMaxInputTokensSettings,
    sessionOpsPerMinuteSettings,
    contextDefaultsSettings,
    stickyNotesLimitsSettings,
    instructionsLimitsSettings,
    sshModeSettings,
    backgroundSettings,
    auditSettings,
    permissionSettings,
    permissionAuditSink,
    analytics,
    // Egress: резолвер политики нужен точкам сборки в `deps.ts` (политика MCP,
    // webhooks, роуты настроек), секция журнала — в возвращаемый объект сборки;
    // остановка pruner'а — на graceful shutdown.
    egressResolver,
    egressLogConfig,
    stopEgressLogPruner,
  };
}
