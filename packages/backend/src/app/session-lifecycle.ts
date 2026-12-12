/**
 * Менеджер сессий и его жизненный цикл — доменный сборщик пятого шага
 * декомпозиции `app/deps.ts` (ADR-095, шаг B5).
 *
 * ## Зачем вынесено
 *
 * После шага B4 (`app/provider-catalog.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 3 092 строки. Пятый шаг собирает в
 * отдельный модуль **ядро домена сессий**: шину хуков, сам `SessionManager` с его
 * колбэками жизненного цикла и то, что этот жизненный цикл обслуживает —
 * авто-архивацию ephemeral-сессий, шов аналитики `activity` и retention её
 * роллапов. Правило у этих сущностей общее: все они висят на **одном**
 * менеджере и вызываются его же швами, поэтому собираются вместе и в одном
 * порядке — хуки → late-bound ссылки → менеджер → sweeper → хуки аналитики →
 * pruner роллапов. Образец — одноимённый модуль core
 * (`core/src/server/app/session-lifecycle.ts`): тот же домен, та же
 * последовательность; отличаются только входы (секции `config.synth.*` и
 * условный `vaultSecrets` — в managed-профиле порт не передаётся в деградации).
 *
 * ## Что здесь
 *
 * - `hooks` — ядровая шина хуков (ADR-030): **общий** инстанс для
 *   `SessionManager` и оркестратора (эмиты `session_start`/`session_end` и
 *   событий жизненного цикла агента);
 * - late-bound ссылки сборки (`timerServiceRef`, `moveServiceRef`,
 *   `sessionDeleteEventBusRef`) — создаются здесь и отдаются наружу, потому что
 *   заполняются **ниже** по файлу (`deps.ts` собирает движок таймеров, сервис
 *   переноса и шину событий после менеджера);
 * - `sessionManager` (`new SessionManager(fileStore, …)`) со всеми колбэками:
 *   `projectStore` (снапшоты `defaultOn` при создании), `contextDefaults` (живые
 *   дефолты оптимизации контекста), `analytics` (точка персиста сообщения),
 *   `systemDefaultsProvider` (системные дефолты сессий без проекта: MCP из
 *   реестра + сид скиллов), `vaultSecrets` (ADR-153 §6: форк отбрасывает ссылки
 *   на удалённые записи vault) и два шва удаления: `onSessionDeleted` (PROP-141:
 *   снятие таймеров/будильников сессии) и `onSessionDeleting` (F-P4/ADR-029:
 *   материализация унаследованной политики в живых детей + `session.updated`
 *   каждому изменённому ребёнку, инвариант 27, + запись журнала решений
 *   `scope:'permission'` с актором `local` — действие системное, а не
 *   пользовательское);
 * - `stopEphemeralSweeper` (ADR-089: авто-архивация ephemeral-сессий по TTL,
 *   таймер `unref`-ится, в деградации хранилища не запускается);
 * - `detachAnalyticsHooks` (ADR-102: шов записи `activity` через hook-шину, оси
 *   `user`/`project` — `sessionAxes` по метаданным сессии, ADR-148);
 * - `stopAnalyticsRollupPruner` (ADR-102 §8: retention суточных роллапов).
 *
 * ## Чего здесь нет
 *
 * Сборки живых runtime-политик (`app/runtime-policies.ts`, шаг B1) — они
 * вызываются в `deps.ts` на прежнем месте и приходят сюда готовыми значениями
 * (`contextDefaultsSettings`, `analytics`); шины событий (`eventBus`), менеджера
 * очереди и сервиса вопросов (`app/queue-services.ts`, шаг B7), контура
 * фоновых прогонов (`app/background-runs.ts`, шаг B6), MCP-контура
 * (`app/mcp-services.ts`) и сборки потребителей менеджера (`deps.ts` вызывает
 * сборщик в прежнем месте и получает `sessionManager`/`hooks`/ссылки для тех же
 * потребителей). Нет обращений к `$SYNTH_DATA_DIR` в обход портов (ADR-096): и
 * настройки, и реестр MCP, и vault-секреты приходят портами; нет сети и
 * LLM-вызовов.
 *
 * ## Late-bound
 *
 * Три ссылки (`timerServiceRef`/`moveServiceRef`/`sessionDeleteEventBusRef`)
 * отдаются **ссылками**, а не снимками: `deps.ts` заполняет их ниже, а колбэки
 * (`onSessionDeleted`, `onSessionDeleting`) читают их в момент вызова — ровно как
 * прежде замыканием, поэтому порядок сборки не меняется.
 * `skillService` создаётся **ниже** (после сборки движка скиллов), а нужен
 * `systemDefaultsProvider` — приходит геттером `getSkillService` и читается в
 * момент вызова (снимок дал бы TDZ: сервис объявлен позже).
 *
 * Все проверки (`storageDegraded`), порядок инициализации, обработка ошибок и
 * комментарии — прежние: поведение не меняется (ADR-095). Живое наследование
 * прав (ADR-029), публикация `session.updated` детям (инвариант 27), журнал
 * решений с актором-запросившим (инвариант 34) и снятие таймеров при удалении
 * (PROP-141) сохранены дословно.
 */
import type { SynthConfig } from '@itphx/synth-shared';
import type {
  AnalyticsRecorder,
  EventBus,
  LiveContextDefaults,
  SessionMoveService,
  SkillService,
  StorageContext,
  TimerService,
} from '@itphx/synth-core';
import {
  HookBus,
  SessionManager,
  attachAnalyticsActivityHooks,
  materializeInheritedPolicyForChildren,
  recordPermissionAudit,
  resolveProjectSkillSeed,
  sessionAxes,
  startAnalyticsRollupPruner,
  startEphemeralSweeper,
} from '@itphx/synth-core';

/**
 * Порты хранения, нужные менеджеру сессий и его жизненному циклу (остальные не
 * трогаем).
 */
type SessionLifecyclePorts = Pick<
  StorageContext,
  'sessions' | 'projects' | 'settings' | 'mcpRegistry' | 'secrets' | 'securityAudit' | 'analyticsRollups'
>;

/** Зависимости сборки менеджера сессий (`deps.ts` — композиционный корень). */
export interface CreateSessionLifecycleInput {
  /** Разрешённый конфиг инстанса (секция `analytics.retentionDays`). */
  config: SynthConfig;
  /** ADR-098: хранилище деградировано — sweeper/pruner не запускаются, аудита нет. */
  storageDegraded: boolean;
  /**
   * Порты слоя хранения (ADR-096): сессии (сам менеджер), проекты (снапшоты
   * `defaultOn`), настройки, реестр MCP (системные дефолты), vault-секреты
   * (проверка живости ссылок при форке), security-аудит (журнал решений) и
   * роллапы аналитики (retention).
   */
  storage: SessionLifecyclePorts;
  /** Живые дефолты оптимизации контекста новых сессий (`context.defaults`). */
  contextDefaultsSettings: LiveContextDefaults;
  /** ADR-102: сборщик аналитики; `undefined` — запись `activity` выключена. */
  analytics: AnalyticsRecorder | undefined;
  /**
   * Сервис скиллов — **late-bound**: создаётся ниже по файлу (после движка
   * скиллов), а нужен сиду `systemDefaultsProvider`; геттер читается в момент
   * вызова.
   */
  getSkillService: () => SkillService;
}

/**
 * Собрать менеджер сессий и его жизненный цикл: шину хуков, ссылки сборки,
 * `SessionManager`, авто-архивацию ephemeral, шов аналитики и retention роллапов.
 *
 * Порядок — как в прежнем блоке `deps.ts`: хуки → ссылки → менеджер → sweeper →
 * хуки аналитики → pruner роллапов. Ссылки возвращаются наружу: их заполняет
 * `deps.ts` ниже (таймеры, перенос, шина событий).
 */
export function createSessionLifecycle(input: CreateSessionLifecycleInput) {
  const {
    config,
    storageDegraded,
    storage,
    contextDefaultsSettings,
    analytics,
    getSkillService,
  } = input;
  const {
    sessions: fileStore,
    settings: settingsStore,
    projects: projectStore,
    mcpRegistry: mcpRegistryStore,
    secrets: vaultSecrets,
    securityAudit,
    analyticsRollups,
  } = storage;

  // ADR-030: ядровая шина хуков — общий инстанс для SessionManager и оркестратора.
  const hooks = new HookBus();
  // PROP-141 (Часть B): каскад удаления сессии — снятие её таймеров/будильников.
  // Сервис таймеров собирается ниже (после ingress'а), поэтому ссылка
  // late-bound: шов один — `SessionManager.deleteSession` (инвариант 16).
  const timerServiceRef: { service?: TimerService } = {};
  // PROP-141 (Часть D): сервис переноса сессии — late-bound (собирается после
  // движка таймеров, а оркестратор/extra тулов читают его на лету).
  const moveServiceRef: { service?: SessionMoveService } = {};
  // F-P4 (REPORT.md): шина событий собирается ниже (после менеджера сессий), а
  // хук удаления обязан опубликовать `session.updated` изменённым детям —
  // ссылка late-bound (инвариант 27: мутация видна другим клиентам).
  const sessionDeleteEventBusRef: { bus?: EventBus } = {};
  const sessionManager = new SessionManager(fileStore, {
    projectStore,
    hooks,
    // PROP-141: удаление сессии снимает её автоматизации (таймеры/будильники).
    onSessionDeleted: async (sessionId: string) => {
      await timerServiceRef.service?.onSessionDeleted(sessionId);
    },
    // F-P4 (REPORT.md): удаление сессии не должно молча снимать унаследованную
    // политику с живых детей (ADR-029: на висячем родителе резолв fail-open).
    // Материализуем правила предков в детей снимком на момент удаления;
    // каждому изменённому ребёнку — событие и запись в журнал решений.
    // Актор — `local`: действие системное, не пользовательское (та же
    // конвенция, что в `permission-audit.ts`/`move-service.ts`).
    onSessionDeleting: async (sessionId: string) => {
      await materializeInheritedPolicyForChildren({
        sessionManager,
        parentId: sessionId,
        onApplied: async (childId, settings) => {
          sessionDeleteEventBusRef.bus?.publish(childId, 'session.updated', {
            session_id: childId,
            settings,
          });
          await recordPermissionAudit(
            { repository: storageDegraded ? undefined : securityAudit },
            {
              action: 'update',
              actor: 'local',
              before: null,
              after: {
                reason: 'parent_deleted',
                parentId: sessionId,
                sessionId: childId,
                rules: settings.permission?.rules ?? {},
              },
            },
          );
        },
      });
    },
    // ADR-153 §6: форк наследует ссылки на записи vault (дефект «ветвление теряет
    // адреса»); порт нужен, чтобы отбросить ссылки на удалённые записи.
    ...(storageDegraded ? {} : { vaultSecrets }),
    // Дефолты оптимизации контекста новых сессий (`context.defaults` + runtime).
    contextDefaults: () => contextDefaultsSettings.getDefaults(),
    // ADR-102: точка персиста сообщений (`messages_assistant`/`messages_tool`).
    analytics,
    // ADR-071 §2.4 / ADR-126 §11: системные дефолты для сессий без проекта.
    systemDefaultsProvider: async () => ({
      mcpDefaultOn: await mcpRegistryStore.toDefaultServers(),
      skillsDefaultOn: (await resolveProjectSkillSeed(
        getSkillService(),
        await settingsStore.getSkillsDisabledForNewProjects(),
      )).enabled,
    }),
  });
  // ADR-089: авто-архивация ephemeral-сессий по TTL (таймер `unref`).
  // Остановка — через хэндл `stopEphemeralSweeper` на graceful shutdown.
  const stopEphemeralSweeper = storageDegraded ? () => {} : startEphemeralSweeper(sessionManager);
  // ADR-102: шов записи `activity` через hook-шину (ADR-030) + retention суточных
  // роллапов (prune на старте и каждые 6 ч, таймер `unref`).
  const detachAnalyticsHooks = analytics
    ? attachAnalyticsActivityHooks(hooks, {
        recorder: analytics,
        // ADR-148: оси аналитики — только `userId`/`projectId` из метаданных.
        resolveSessionAxes: async (sessionId) =>
          sessionAxes(await sessionManager.getSessionMeta(sessionId)),
      })
    : () => {};
  const stopAnalyticsRollupPruner =
    storageDegraded || !analytics
      ? () => {}
      : startAnalyticsRollupPruner(analyticsRollups, {
          getRetentionDays: () => config.analytics.retentionDays,
        });

  return {
    // ADR-030: ядровая шина хуков — её же получает оркестратор (эмиты).
    hooks,
    // Менеджер сессий — центр домена: его получают все потребители `deps.ts`.
    sessionManager,
    // PROP-141: ссылки сборки — заполняются в `deps.ts` ниже (не снимки).
    timerServiceRef,
    moveServiceRef,
    sessionDeleteEventBusRef,
    // ADR-089: остановка авто-архивации ephemeral — на graceful shutdown.
    stopEphemeralSweeper,
    // ADR-102: отвязка хуков аналитики — на graceful shutdown.
    detachAnalyticsHooks,
    // ADR-102 §8: остановка retention роллапов — на graceful shutdown.
    stopAnalyticsRollupPruner,
  };
}
