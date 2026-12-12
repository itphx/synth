/**
 * Менеджер сессий и его жизненный цикл — доменный сборщик седьмого шага
 * декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После шестого шага (`app/background-runs.ts`) контейнер зависимостей остался
 * god-объектом: `createStandaloneDeps` — 2 896 строк. Седьмой шаг собирает в
 * отдельный модуль **ядро домена сессий**: шину хуков, сам `SessionManager` с его
 * колбэками жизненного цикла и то, что этот жизненный цикл обслуживает —
 * авто-архивацию ephemeral-сессий, шов аналитики `activity` и retention её
 * роллапов. Правило у этих сущностей общее: все они висят на **одном**
 * менеджере и вызываются его же швами, поэтому собираются вместе и в одном
 * порядке — хуки → late-bound ссылки → менеджер → sweeper → хуки аналитики →
 * pruner роллапов.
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
 *   `mcpSettingsProvider`, `projectStore` (снапшоты `defaultOn` при создании),
 *   `contextDefaults` (живые дефолты оптимизации контекста), `analytics` (точка
 *   персиста сообщения), `systemDefaultsProvider` (системные дефолты сессий без
 *   проекта: MCP из реестра + сид скиллов), `vaultSecrets` (ADR-153 §6: форк
 *   отбрасывает ссылки на удалённые записи vault), и два шва удаления:
 *   `onSessionDeleted` (PROP-141: снятие таймеров/будильников сессии) и
 *   `onSessionDeleting` (F-P4/ADR-029: материализация унаследованной политики в
 *   живых детей + `session.updated` каждому изменённому ребёнку, инвариант 27, +
 *   запись журнала решений `scope:'permission'` с актором `local` — действие
 *   системное, а не пользовательское);
 * - `stopEphemeralSweeper` (ADR-089: авто-архивация ephemeral-сессий по TTL,
 *   таймер `unref`-ится, в деградации хранилища не запускается);
 * - `detachAnalyticsHooks` (ADR-102: шов записи `activity` через hook-шину, оси
 *   `user`/`project` — `sessionAxes` по метаданным сессии, ADR-148);
 * - `stopAnalyticsRollupPruner` (ADR-102 §8: retention суточных роллапов).
 *
 * ## Чего здесь нет
 *
 * Шины событий (`eventBus`), менеджера очереди, сервиса вопросов, MCP-контура
 * (`app/mcp-services.ts`), доменов шагов 1–6, оркестратора и сборки
 * потребителей менеджера (`deps.ts` вызывает сборщик в прежнем месте и получает
 * `sessionManager`/`hooks`/ссылки для тех же потребителей). Нет обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): и настройки, и реестр MCP, и
 * vault-секреты приходят портами; нет сети и LLM-вызовов.
 *
 * ## Late-bound
 *
 * Три ссылки (`timerServiceRef`/`moveServiceRef`/`sessionDeleteEventBusRef`)
 * отдаются **ссылками**, а не снимками: `deps.ts` заполняет их ниже, а колбэки
 * (`onSessionDeleted`, `onSessionDeleting`) читают их в момент вызова — ровно как
 * прежде замыканием, поэтому порядок сборки не меняется.
 * `skillService` создаётся **ниже** (после движка скиллов), а нужен
 * `systemDefaultsProvider` — приходит геттером `getSkillService` и читается в
 * момент вызова (снимок дал бы TDZ: сервис объявлен позже).
 *
 * Все проверки (`storageDegraded`), порядок инициализации, обработка ошибок и
 * комментарии — прежние: поведение не меняется (ADR-095). Живое наследование
 * прав (ADR-029), публикация `session.updated` детям (инвариант 27), журнал
 * решений с актором-запросившим (инвариант 34) и снятие таймеров при удалении
 * (PROP-141) сохранены дословно.
 */
import type { StorageContext } from '../../storage/storage-context.js';
import type { LiveContextDefaults } from '../../storage/runtime-settings.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import type { SkillService } from '../../engine/skills/service.js';
import type { TimerService } from '../../engine/timers/service.js';
import type { SessionMoveService } from '../../sessions/move-service.js';
import type { StandaloneConfig } from '../app.js';
import { HookBus } from '../../engine/hooks/hook-bus.js';
import { EventBus } from '../../events/bus.js';
import { SessionManager } from '../../sessions/manager.js';
import { startEphemeralSweeper } from '../../sessions/ephemeral.js';
import { materializeInheritedPolicyForChildren } from '../../sessions/parent-policy.js';
import { recordPermissionAudit } from '../../engine/permission/permission-audit.js';
import { resolveProjectSkillSeed } from '../../engine/skills/seed.js';
import { attachAnalyticsActivityHooks } from '../../analytics/hooks.js';
import { sessionAxes } from '../../analytics/recorder.js';
import { startAnalyticsRollupPruner } from '../../analytics/prune.js';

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
  /** Разрешённый конфиг standalone-инстанса (секция `analytics.retentionDays`). */
  config: StandaloneConfig;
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

  // ADR-036: паттерны детекции секретов и ADR-075 защищённые пути — из контекста
  // хранения (собраны выше); ADR-030: ядровая шина хуков — общий инстанс для
  // SessionManager и оркестратора (эмиты жизненного цикла агента).
  const hooks = new HookBus();
  // PROP-141 (Часть B): каскад удаления сессии — снятие её таймеров/будильников.
  // Сервис таймеров собирается ниже (после ingress'а), поэтому ссылка
  // late-bound: шов один — `SessionManager.deleteSession` (инвариант 16).
  const timerServiceRef: { service?: TimerService } = {};
  // PROP-141 (Часть D): сервис переноса сессии — тоже late-bound (собирается
  // после движка таймеров, а оркестратор/extra тулов читают его на лету).
  const moveServiceRef: { service?: SessionMoveService } = {};
  // F-P4 (REPORT.md): шина событий собирается ниже (после менеджера сессий), а
  // хук удаления обязан опубликовать `session.updated` изменённым детям —
  // ссылка late-bound (инвариант 27: мутация видна другим клиентам).
  const sessionDeleteEventBusRef: { bus?: EventBus } = {};
  const sessionManager = new SessionManager(fileStore, {
    mcpSettingsProvider: () => settingsStore.getMcpSettings(),
    projectStore,
    hooks,
    // PROP-141: удаление сессии снимает её автоматизации (таймеры/будильники).
    onSessionDeleted: async (sessionId: string) => {
      await timerServiceRef.service?.onSessionDeleted(sessionId);
    },
    // F-P4 (REPORT.md): удаление сессии не должно молча снимать унаследованную
    // политику с живых детей (ADR-029: живое наследование по `parentId`, на
    // висячем родителе резолв fail-open). Материализуем правила предков в детей
    // снимком на момент удаления; каждому изменённому ребёнку — событие
    // (`session.updated`) и запись в журнал решений (`scope:'permission'`).
    // Актор — `local`: действие системное, не пользовательское (конвенция
    // проекта для не-пользовательских действий, см. `permission-audit.ts`).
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
    // Дефолты оптимизации контекста новых сессий (`context.defaults` + runtime).
    contextDefaults: () => contextDefaultsSettings.getDefaults(),
    // ADR-102: точка персиста сообщения инкрементирует `activity`
    // (`messages_assistant`/`messages_tool`); пользовательские — в процессоре.
    analytics,
    // ADR-071 §2.4 / ADR-126 §11: системные дефолты для сессий без проекта.
    // Список MCP-серверов — из реестра (источник истины, ADR-071 §2.5).
    systemDefaultsProvider: async () => ({
      mcpDefaultOn: await mcpRegistryStore.toDefaultServers(),
      skillsDefaultOn: (await resolveProjectSkillSeed(
        getSkillService(),
        await settingsStore.getSkillsDisabledForNewProjects(),
      )).enabled,
    }),
    // ADR-153 §6: форк наследует ссылки на записи vault (дефект «ветвление
    // теряет адреса»); порт здесь — чтобы отбросить ссылки на уже удалённые
    // записи (без порта форк копирует ссылки как есть).
    vaultSecrets,
  });
  // ADR-089: авто-архивация ephemeral-сессий по TTL. Таймер `unref`-ится
  // (тесты/короткоживущие процессы не держатся); остановка — на shutdown
  // через возвращаемый хэндл `stopEphemeralSweeper`.
  const stopEphemeralSweeper = storageDegraded ? () => {} : startEphemeralSweeper(sessionManager);
  // ADR-102: шов записи `activity` через hook-шину (ADR-030): жизненный цикл
  // сессии/инструментов/саб-агентов → инкременты роллапов. Оси `user`/`project`
  // берутся из контекста хука либо резолвятся по id сессии.
  const detachAnalyticsHooks = analytics
    ? attachAnalyticsActivityHooks(hooks, {
        recorder: analytics,
        // ADR-148: оси роллапов — только `userId`/`projectId` (`sessionAxes`).
        resolveSessionAxes: async (sessionId) =>
          sessionAxes(await sessionManager.getSessionMeta(sessionId)),
      })
    : () => {};
  // ADR-102 §8: retention суточных роллапов (сразу + каждые 6 ч, `unref`).
  const stopAnalyticsRollupPruner =
    storageDegraded || !analytics
      ? () => {}
      : startAnalyticsRollupPruner(analyticsRollups, {
          getRetentionDays: () => config.analyticsConfig?.retentionDays ?? 400,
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
