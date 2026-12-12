/**
 * Фоновые прогоны, уведомление родителя и восстановление бюджета — доменный
 * сборщик шестого шага декомпозиции `app/deps.ts` (ADR-095, шаг B6).
 *
 * ## Зачем вынесено
 *
 * После шага B5 (`app/session-lifecycle.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 3 031 строка. Шестой шаг собирает в
 * отдельный модуль **один контур — фоновую работу**: реестр фоновых прогонов
 * (PROP-096), доставку их завершения родителю (ADR-111/ADR-113), возврат
 * невостребованных steer-инъекций (ADR-104) и бюджет автовосстановления
 * (ADR-149/ADR-150). Правило у этих сущностей общее: все они отвечают на вопрос
 * «что происходит с работой, которой не видно в ленте», поэтому собираются вместе
 * и в одном порядке — нотификатор → реестр → восстановление прогонов прошлого
 * процесса → бюджет. Образец — одноимённый модуль core
 * (`core/src/server/app/background-runs.ts`): тот же домен, та же
 * последовательность; отличаются только входы (секции `config.synth.*`) и то, что
 * boot-восстановление managed-контура остаётся в `deps.ts` (в core это
 * `runBootRecovery` там же).
 *
 * ## Что здесь
 *
 * - признаки хода/дерева, на которые опирается доставка: `isBackgroundTurnActive`
 *   (ADR-111/ADR-113 — активный ход → `steerInbox`, иначе очередь + автоход) и
 *   `resolveRootSession` (ретрансляция результата из дочерней сессии в корень,
 *   глубина ≤ 5, защита от циклов);
 * - `notifyBackgroundParent` — **один** путь доставки внешней записи (ADR-155 п. 2):
 *   очередь инъекций либо `pendingMessages`, копия ровно одна, прямой дозаписи в
 *   историю нет. Нотификатор создаётся лениво — при первом вызове (он приходит
 *   только из фонового прогона, т.е. уже после старта);
 * - `requeueSteerMessages` (ADR-104 × ADR-111/ADR-113): остаток steer-очереди в
 *   конце хода не теряется — возврат в `pendingMessages`, `autostart` поднимает
 *   ход только при нормальном завершении (при «Стопе» — ждём человека);
 * - `backgroundService` — единый реестр фоновых прогонов (PROP-096) с лимитами из
 *   `background.*` и живым резолвером (`getLimits`), матрицей доставки и обходом
 *   детей на «Стоп» сессии (ADR-111 §detach), плюс **восстановление при старте**:
 *   `recoverOnStart` → durable-записи о потерянных прогонах (ADR-150 п. 3) →
 *   добивание осиротевших процессов по pid (PROP-097 × ADR-150);
 * - `recoveryBudget` (ADR-149: env > runtime > config.yaml > дефолт схемы) вместе
 *   с публикацией бюджета в сводки `session.updated` (иначе UI терял плашку
 *   «Повторить восстановление») и `recordRecoveryDenied` — durable-след отказа по
 *   бюджету (ADR-150).
 *
 * ## Чего здесь нет
 *
 * Сборки потребителей реестра: тула `task`, HTTP-точек обслуживания прогонов,
 * оркестратора, boot-восстановления (отложенный на 60 с `setTimeout` с
 * `recoverInterruptedSessions` → `planBootRecovery` → `applyBootRecoveryPlan` →
 * автозапуск очередей остаётся в `deps.ts`: он обходит сессии через
 * `sessionManager`, читает `questionService` и поднимает процессоры) и
 * retention-прунеров реестра/логов процессов (остаются в `deps.ts` рядом).
 * Нет обращений к `$SYNTH_DATA_DIR` в обход портов (ADR-096): и настройки, и
 * реестр прогонов приходят портами; нет сети и LLM-вызовов.
 *
 * ## Late-bound
 *
 * `processMessage` (автоход) собирается **ниже** — после оркестратора, поэтому
 * приходит геттером `getProcessMessage` и читается в момент вызова (ровно как
 * прежнее замыкание в `deps.ts`). `budgetAdmission` контуру фоновых прогонов не
 * нужен и не передаётся (проверено: блок его не читал).
 *
 * Все проверки (`storageDegraded`), порядок инициализации, обработка ошибок
 * (`best-effort` восстановления), лимиты, `console`-логи и комментарии — прежние:
 * поведение не меняется (ADR-095).
 */
import type { BackgroundRunRecord, Message, SynthConfig } from '@itphx/synth-shared';
import type {
  EventBus,
  LiveBackgroundSettings,
  ProcessMessageFn,
  QueueProcessorManager,
  SessionManager,
  StorageContext,
} from '@itphx/synth-core';
import {
  BackgroundRunService,
  appendLostRunRecords,
  appendStopRecord,
  createBackgroundParentNotifier,
  killOrphanProcesses,
  requeueMessages,
  resolveRecoveryBudgetFrom,
  setSummaryRecoveryBudget,
} from '@itphx/synth-core';

/** Порты хранения, нужные контуру фоновых прогонов (остальные не трогаем). */
type BackgroundRunPorts = Pick<StorageContext, 'settings' | 'backgroundRuns'>;

/** Зависимости сборки контура фоновых прогонов (`deps.ts` — композиционный корень). */
export interface CreateBackgroundRunsInput {
  /** Разрешённый конфиг инстанса (секции `background`, `recovery`). */
  config: SynthConfig;
  /** ADR-098: хранилище деградировано — писатели контура не собираются. */
  storageDegraded: boolean;
  /** Порты слоя хранения (ADR-096): настройки (бюджет восстановления) и реестр прогонов. */
  storage: BackgroundRunPorts;
  /**
   * Менеджер сессий: метаданные хода/дерева (ADR-148 — только `currentStream`/
   * `status`/`parentId`/`title`), очередь доставки, дети для «Стопа».
   */
  sessionManager: SessionManager;
  /** Шина событий инстанса (ADR-024) — события канала доставки и записи истории. */
  eventBus: EventBus;
  /** Менеджер процессоров очереди: `isRunning` и автозапуск после доставки. */
  queueManager: QueueProcessorManager;
  /** Живое состояние секции `background` (лимиты прогонов на сессию). */
  backgroundSettings: LiveBackgroundSettings;
  /**
   * Автоход оркестратора — **late-bound**: `processMessage` объявляется ниже по
   * файлу (после сборки оркестратора), геттер читается в момент вызова.
   */
  getProcessMessage: () => ProcessMessageFn;
}

/**
 * Собрать контур фоновых прогонов: доставку завершения родителю, возврат steer'ов,
 * реестр прогонов с восстановлением при старте и бюджет автовосстановления.
 *
 * Порядок и обработка ошибок — как в прежнем блоке `deps.ts`: нотификатор →
 * реестр → восстановление прогонов (`recoverOnStart` → записи о потерянных
 * прогонах → добивание осиротевших процессов) → бюджет → хук отказа по бюджету.
 */
export async function createBackgroundRuns(input: CreateBackgroundRunsInput) {
  const {
    config,
    storageDegraded,
    storage,
    sessionManager,
    eventBus,
    queueManager,
    backgroundSettings,
    getProcessMessage,
  } = input;
  const { settings: settingsStore, backgroundRuns } = storage;

  // Этап 1 roadmap 0.13 (блок 4): единый реестр фоновых прогонов (PROP-096).
  //
  // Паритет с standalone-core: тот же порт записи (ADR-096), те же лимиты из
  // конфигурации `background.*`. Один инстанс на процесс: его получают тул
  // `task` (фоновый запуск саб-агента) и HTTP-точки обслуживания реестра.
  //
  // Уведомление родителя о завершении фонового прогона (ADR-111): ОДИН путь —
  // постановка в очередь (`enqueueUserMessage`); процессор добавит сообщение в
  // историю сам и опубликует `message.added` (двух копий больше нет).
  // `processMessage` собирается ниже (после оркестратора) — нотификатор
  // создаётся лениво, при первом вызове колбэка (он приходит только из
  // фонового прогона, т.е. уже после старта).
  let backgroundNotifier: ReturnType<typeof createBackgroundParentNotifier> | null = null;
  /**
   * ADR-111/ADR-113: идёт ли ход в сессии (одна функция на нотификатор и
   * матрицу ретрансляции результата из дочерней сессии).
   */
  const isBackgroundTurnActive = async (sid: string): Promise<boolean> => {
    if (queueManager.isRunning(sid)) return true;
    // ADR-148: признак хода — `currentStream`/`status` из метаданных.
    const current = await sessionManager.getSessionMeta(sid);
    const stream = current?.currentStream;
    if (!stream || stream.cancelled) return false;
    return current?.status?.cancelRequested !== true;
  };

  /**
   * Корень дерева сессий (обход `parentId` вверх, глубина ≤ 5, защита от
   * циклов). Ошибка/нет сессии → `null` (fail-safe: доставим владельцу).
   */
  const resolveRootSession = async (
    sessionId: string,
  ): Promise<{ id: string; title?: string } | null> => {
    // ADR-148: обход дерева — `id`/`title`/`parentId` из метаданных.
    let current = await sessionManager.getSessionMeta(sessionId);
    if (!current) return null;
    const seen = new Set<string>([current.id]);
    for (let depth = 0; depth < 5 && current.parentId; depth += 1) {
      if (seen.has(current.parentId)) break;
      const parent = await sessionManager.getSessionMeta(current.parentId);
      if (!parent) break;
      seen.add(parent.id);
      current = parent;
    }
    return { id: current.id, ...(current.title ? { title: current.title } : {}) };
  };

  const notifyBackgroundParent = async (
    sessionId: string,
    message: Message,
  ): Promise<void> => {
    backgroundNotifier ??= createBackgroundParentNotifier({
      sessionManager,
      eventBus,
      processorManager: queueManager,
      processMessage: getProcessMessage(),
      isTurnActive: isBackgroundTurnActive,
    });
    await backgroundNotifier(sessionId, message);
  };

  /**
   * ADR-111/ADR-113 × ADR-104: остаток steer-очереди в конце хода возвращается
   * в обычную очередь (`autostart` — нормальное завершение; после «Стопа» — нет).
   */
  /**
   * ADR-104 × ADR-111/ADR-113: остаток steer-очереди в конце хода не теряется —
   * **все** сообщения возвращаются в `pendingMessages`; `autostart` поднимает
   * ход (нормальное завершение), при «Стопе» — нет.
   * `processMessage` объявлен ниже — вызов происходит уже в рантайме.
   */
  const requeueSteerMessages = async (
    sessionId: string,
    messages: Message[],
    autostart: boolean,
  ): Promise<{ requeued: number; dropped: number }> => {
    return requeueMessages({
      sessionManager,
      eventBus,
      sessionId,
      messages,
      ...(autostart
        ? { autostart: { processorManager: queueManager, processMessage: getProcessMessage(), eventBus } }
        : {}),
    });
  };
  const backgroundService = storageDegraded
    ? undefined
    : new BackgroundRunService({
        repository: backgroundRuns,
        eventBus,
        // Снимок — fallback; живой резолвер читается на каждый запуск
        // (runtime-настройка применяется без рестарта).
        limits: {
          maxSubagentsPerSession: config.background.maxSubagentsPerSession,
          // PROP-097: лимит одновременных фоновых шелл-процессов на сессию.
          maxProcessesPerSession: config.background.maxProcessesPerSession,
          maxRunsPerSession: config.background.maxRunsPerSession,
        },
        getLimits: () => backgroundSettings.getLimits(),
        // Точка сборки уведомления — здесь (глобальных синглтонов нет).
        //
        // ADR-036: обфускация user-сообщений НЕ применяется — уведомление
        // системное (автор `Subagent`/`Process`), а не пользовательский ввод;
        // секреты в исходящих LLM-запросах обфусцирует сам Gateway.
        onNotifyParent: notifyBackgroundParent,
        // ADR-111/ADR-113: матрица доставки — прогон из дочерней сессии без
        // активного хода ретранслируется в корень (дочернюю не будим).
        isTurnActive: isBackgroundTurnActive,
        resolveRootSessionId: resolveRootSession,
        // «Стоп» сессии останавливает и живые прогоны детей (ADR-111 §detach,
        // решение 2026-10-28): дерево обходит сам сервис (глубина ≤ 5).
        getChildSessionIds: async (parentId) =>
          (await sessionManager.getChildren(parentId, { light: true })).map((s) => s.id),
      });
  // Старт: прогоны прошлого процесса не пережили рестарт (хэндлы отмены — в
  // памяти) — помечаем их `orphaned`. Best-effort: ошибка не роняет старт.
  if (backgroundService) {
    let recovered: BackgroundRunRecord[] = [];
    try {
      recovered = await backgroundService.recoverOnStart();
    } catch (err) {
      console.warn(
        `[background] восстановление фоновых прогонов не удалось: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // ADR-150 п.3: факт прерывания возвращается в историю сессии-владельца
    // (durable-запись `execution_stopped`) — иначе о потере прогона знает только
    // реестр, а не человек/родитель. Ход не запускается — только дозапись.
    if (recovered.length) {
      try {
        const written = await appendLostRunRecords({
          sessionManager,
          eventBus,
          records: recovered,
          logger: { warn: (message: string) => console.warn(message) },
        });
        console.log(
          `[background] фоновые прогоны прерваны рестартом: осиротело ${recovered.length}, записей в историю добавлено ${written}`,
        );
      } catch (err) {
        console.warn(
          `[background] записи о прерванных прогонах не добавлены: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // PROP-097 × ADR-150: реестр пометил прогоны `orphaned`, но **сами процессы**
    // остались жить в ОС (PID не убивался) — они держат порты и пишут в лог.
    // Гасим по pid с проверкой идентичности (SIGTERM → пауза → SIGKILL);
    // чужой/переиспользованный PID не трогаем. Best-effort: ошибка не роняет старт.
    if (recovered.length) {
      try {
        const killed = await killOrphanProcesses(recovered);
        if (killed.killed > 0 || killed.failed > 0) {
          console.log(
            `[background] осиротевшие процессы: погашено ${killed.killed}, пропущено ${killed.skipped}, ошибок ${killed.failed}`,
          );
        }
      } catch (err) {
        console.warn(
          `[background] добивание осиротевших процессов не выполнено: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  //
  // ADR-149: автовосстановление — **под бюджетом** (попытки на ход +
  // детект crash-loop). Бюджет собирается из **всех** слоёв: env > runtime
  // (`settings.json`/PG, `PUT /api/v2/settings/recovery`) > `config.yaml`
  // `recovery.*` > дефолт схемы (инвариант 10). Читается **один раз** при
  // старте — runtime-значение вступает в силу со следующего рестарта
  // (`restartRequired: true` в API, инвариант 24).
  const recoveryBudget = resolveRecoveryBudgetFrom({
    config,
    runtime: await settingsStore.getRecovery(),
    env: process.env,
  });
  // ADR-149: тот же бюджет — для **сводок** в событиях `session.updated`
  // (UI мержит событие поверх записи сессии и иначе теряет плашку повтора).
  setSummaryRecoveryBudget(recoveryBudget);
  /**
   * Отказ по бюджету автовосстановления: след в истории (ADR-150) —
   * durable-запись `execution_stopped` с причиной `orphaned`. Запись
   * идемпотентна по `dedupeKey` (ход/сессия), ошибка записи не ломает boot.
   */
  const recordRecoveryDenied = async (
    sessionId: string,
    reason: string,
    dedupeKey: string,
  ): Promise<void> => {
    try {
      await appendStopRecord({
        sessionManager,
        eventBus,
        sessionId,
        input: { reason: 'orphaned', error: `recovery budget exhausted (${reason})` },
        dedupeKey,
      });
    } catch (err) {
      console.warn(
        `[sessions] запись об отказе восстановления не добавлена: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.warn(`[sessions] восстановление ${sessionId} запрещено бюджетом (${reason})`);
  };
  return {
    // ADR-111/ADR-113: признак активного хода — матрица доставки и нотификатор.
    isBackgroundTurnActive,
    // Корень дерева сессий: читается матрицей доставки внутри реестра (наружу
    // отдаётся для паритета с прежним блоком; в `deps.ts` не деструктурируется).
    resolveRootSession,
    // ADR-111/ADR-113: единственный путь доставки завершения фонового прогона
    // (его же получает контур исполнения для результатов терминалов, ADR-113).
    notifyBackgroundParent,
    // ADR-104: возврат остатка steer-очереди в `pendingMessages` (+ автоход).
    requeueSteerMessages,
    // PROP-096: реестр фоновых прогонов; в деградации хранилища — `undefined`.
    backgroundService,
    // ADR-149: бюджет автовосстановления (boot-контур и сводки `session.updated`).
    recoveryBudget,
    // ADR-150: durable-след отказа по бюджету (ход не запускается).
    recordRecoveryDenied,
  };
}
