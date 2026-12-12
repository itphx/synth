/**
 * Перенос сессии между проектами и источники preflight'а архивации — доменный
 * сборщик одиннадцатого шага декомпозиции `app/deps.ts` (ADR-095, шаг B11).
 *
 * ## Зачем вынесено
 *
 * После шага B10 (`app/budget-services.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 2 517 строк. Одиннадцатый шаг
 * собирает в отдельный модуль **две операции над «домом» сессии**: перенос в
 * другой проект (PROP-141 Часть D, ADR-142) и архивацию сессии/проекта
 * (PROP-154 Ф1, ADR-154). Правило, по которому они стоят рядом, одно: обе
 * спрашивают «что привязано к этому дому и что с этим станет» и читают **один и
 * тот же** набор источников живых ресурсов — реестр фоновых прогонов, таймеры,
 * расписания и терминалы. Обе же отвечают за границу записи дома: перенос меняет
 * её осознанно (эффекты в `effects[]`), архив её замораживает. Образец —
 * одноимённый модуль core (`core/src/server/app/move-archive-services.ts`): тот же
 * домен и та же последовательность; отличаются входы — порты берутся из
 * `storageContext` backend'а (`timerService`/`backgroundService`/`processService`
 * приходят значениями, `isTurnActive` — `isBackgroundTurnActive` сборщика шага
 * B6), а спред `secretTransfer` сохранён дословно (в деградации его нет).
 *
 * ## Что здесь
 *
 * - `moveService` (`SessionMoveService`, PROP-141 Часть D) — единый шов переноса
 *   сессии между проектами для HTTP-роута `PATCH /sessions/:id { project_id }` и
 *   агентских `project_attach`/`project_create`. Зависимости — те же инстансы,
 *   что у остального контура: реестр фоновых прогонов (порт), сервис фоновых
 *   прогонов, сервис шелл-процессов, сервис терминалов, движок таймеров, реестр
 *   таймеров, реестр расписаний, признак активного хода, шина событий и журнал
 *   аудита (ADR-153 §6: перенос проектных секретов — `createSecretTransferService`
 *   над vault-портом, сессиями и шиной). В деградированном хранилище (ADR-098)
 *   сервиса нет — `undefined`: в read-only фоллбек писать нельзя;
 * - `archiveDeps`, `archiveLookups` (`createArchiveLookups`),
 *   `archiveProjectLookups` (`createProjectArchiveLookups`) — источники
 *   preflight'а архивации (PROP-154 Ф1, ADR-154): **один** набор для сессии и
 *   проекта из фабрики `sessions/archive-preflight.ts`, чтобы четыре замыкания не
 *   расползались копиями по точкам сборки. Сессионный набор — активные таймеры,
 *   включённое расписание с target на сессию, незавершённые фоновые прогоны и
 *   живые терминалы; проектный добавляет агрегацию по сессиям проекта
 *   (`listSessions`) и полный список расписаний (`listSchedules`).
 *   `listSessions` пробрасывается **как есть**: `disableProjectBindings` просит
 *   `includeArchived: true` — привязки гасятся по всем сессиям проекта, включая
 *   архивные (инвариант 37).
 *
 * ## Чего здесь нет
 *
 * Заполнения late-bound ссылки `moveServiceRef`: она объявлена в
 * `app/session-lifecycle.ts` (шаг B5) и заполняется в `deps.ts` сразу после
 * вызова этого сборщика — на прежнем месте. Нет HTTP-роутов переноса и архивации
 * (`routes/sessions*`, `routes/projects*`), нет каскада архивации проекта
 * (`sessions/project-archive.ts`) и нет самой preflight-логики — она живёт в
 * `sessions/archive-preflight.ts` (сюда приходят только её источники). Нет
 * объектов зависимостей (`createBackendDeps` только раскладывает результат по
 * полям). Нет LLM-вызовов, сети и обращений к `$SYNTH_DATA_DIR` в обход портов
 * (ADR-096): фоновые прогоны, таймеры, расписания и vault-секреты приходят из
 * контекста хранения, живые терминалы — сервисом терминалов.
 *
 * ## Late-bound
 *
 * Ничего: все входы — уже собранные значения (`timerService`,
 * `backgroundService` и `processService` — `undefined`, если домен не собран или
 * хранилище деградировано; ровно как прежде через спред `...(x ? { x } : {})`).
 * Ссылка `moveServiceRef` — ссылка **своего** домена: её заполняет вызывающий.
 *
 * Порядок инициализации, проверки (`storageDegraded` → `moveService === undefined`,
 * `securityAudit ? … : undefined`, спред `storageDegraded ? {} : { secretTransfer }`)
 * и комментарии (PROP-141, ADR-142, ADR-153 §6, ADR-154, PROP-154) — прежние:
 * поведение не меняется (ADR-095). Дословность переноса проверена построчным
 * `diff` вырезанных диапазонов `deps.ts`; единственные отличия — подстановки
 * портов вместо замыканий (`storageContext.*` → локальные имена) и вынесенная
 * строка `moveServiceRef.service = moveService`, которая осталась в `deps.ts` на
 * прежнем месте.
 */
import type {
  ArchiveLookupDeps,
  ArchiveLookups,
  BackgroundRunService,
  EventBus,
  ProcessService,
  SecurityAuditRepository,
  SessionManager,
  StorageContext,
  TerminalService,
  TimerService,
} from '@itphx/synth-core';
import {
  SessionMoveService,
  createArchiveLookups,
  createProjectArchiveLookups,
  createSecretTransferService,
} from '@itphx/synth-core';

/**
 * Порты хранения, нужные переносу и preflight'у (остальные не трогаем): реестр
 * фоновых прогонов (блокер архива + переатрибуция при переносе), реестр таймеров
 * и расписаний (блокеры/отмена/гашение привязок) и vault-секреты (ADR-153 §6 —
 * перенос проектных секретов вместе с сессией).
 */
type MoveArchivePorts = Pick<StorageContext, 'backgroundRuns' | 'timers' | 'schedules' | 'secrets'>;

/** Зависимости сборки переноса и preflight'а (`deps.ts` — композиционный корень). */
export interface CreateMoveArchiveServicesInput {
  /** ADR-098: хранилище деградировано — сервиса переноса нет (read-only фоллбек). */
  storageDegraded: boolean;
  /** Порты слоя хранения (ADR-096): прогоны, таймеры, расписания, vault-секреты. */
  storage: MoveArchivePorts;
  /** Менеджер сессий: перенос (чтение/запись под локом) и список сессий проекта. */
  sessionManager: SessionManager;
  /** Сервис терминалов инстанса: закрытие живых PTY и счётчик для preflight'а. */
  terminalService: TerminalService;
  /** Сервис фоновых прогонов: остановка живых прогонов (хэндлы отмены). */
  backgroundService: BackgroundRunService | undefined;
  /** Сервис фоновых шелл-процессов: остановка процесса. */
  processService: ProcessService | undefined;
  /** Движок таймеров/будильников: отмена автоматизаций сессии; в деградации нет. */
  timerService: TimerService | undefined;
  /** Идёт ли ход в сессии (блокер, который согласие на перенос не снимает). */
  isTurnActive: (sessionId: string) => Promise<boolean>;
  /** Шина событий: `session.moved` с эффектами и служебная запись переноса. */
  eventBus: EventBus;
  /** Журнал аудита: `scope:'session'` переноса и `scope:'vault'` переноса секретов. */
  securityAudit: SecurityAuditRepository;
}

/**
 * Результат сборки переноса и preflight-а. Тип объявлен явно (а не выведен):
 * выведенный тянет за собой тип проектного набора из `dist`-пути core, который TS
 * не может назвать в декларации пакета (TS2742). `archiveProjectLookups` — ровно
 * тип фабрики core (`ProjectPreflightLookups` в публичный API не выведен).
 */
export interface MoveArchiveServices {
  /** PROP-141 (Часть D): сервис переноса; в деградации хранилища — `undefined`. */
  moveService: SessionMoveService | undefined;
  /** PROP-154 (Ф1): источники preflight-а — ровно те, из которых собраны наборы. */
  archiveDeps: ArchiveLookupDeps;
  /** PROP-154 (Ф1): сессионный набор проверок архивации. */
  archiveLookups: ArchiveLookups;
  /** PROP-154 (Ф1): проектный набор (плюс `listSessions`/`listSchedules`). */
  archiveProjectLookups: ReturnType<typeof createProjectArchiveLookups>;
}

/**
 * Собрать сервис переноса сессии и источники preflight'а архивации.
 *
 * Порядок — как в прежнем блоке `deps.ts`: перенос (с проверкой деградации
 * хранилища) → источники preflight'а сессии → проектный набор. `moveService`,
 * `archiveLookups` и `archiveProjectLookups` отдаются потребителям (`deps.ts`
 * раскладывает их по объекту зависимостей), `archiveDeps` — для полноты домена
 * (это ровно те источники, из которых собраны оба набора).
 */
export function createMoveArchiveServices(input: CreateMoveArchiveServicesInput): MoveArchiveServices {
  const {
    storageDegraded,
    storage,
    sessionManager,
    terminalService,
    backgroundService,
    processService,
    timerService,
    isTurnActive,
    eventBus,
    securityAudit,
  } = input;
  const { backgroundRuns, timers, schedules, secrets } = storage;

  // PROP-141 (Часть D): сервис переноса сессии между проектами — единый шов
  // для HTTP-роута `PATCH /sessions/:id { project_id }` и агентских
  // `project_attach`/`project_create`.
  const moveService = storageDegraded
    ? undefined
    : new SessionMoveService({
        sessionManager,
        backgroundRuns,
        ...(backgroundService ? { backgroundService } : {}),
        ...(processService ? { processService } : {}),
        terminalService,
        ...(timerService ? { timerService } : {}),
        timers,
        scheduleStore: schedules,
        isTurnActive,
        eventBus,
        // ADR-155: служебная запись `session_moved` — INFO-сообщение в корне
        // (видна человеку, не идёт в LLM-контекст и не поднимает ход).
        ...(securityAudit ? { audit: securityAudit } : {}),
        // ADR-153 §6: использованные проектные секреты переезжают в целевой
        // проект (эффекты `secret.{copied|reused|renamed}` в `effects[]`).
        ...(storageDegraded ? {} : {
          secretTransfer: createSecretTransferService({
            secrets,
            sessions: sessionManager,
            eventBus,
            ...(securityAudit ? { audit: securityAudit } : {}),
          }),
        }),
      });

  // PROP-154 (Ф1): источники preflight'а архивации — один набор для сессии и
  // проекта (фабрика `sessions/archive-preflight.ts`), чтобы четыре замыкания
  // не расползались копиями по точкам сборки.
  const archiveDeps = {
    timers,
    schedules,
    backgroundRuns,
    countSessionTerminals: (id: string) => terminalService.countLiveTerminalsForSession(id),
  } satisfies ArchiveLookupDeps;
  const archiveLookups = createArchiveLookups(archiveDeps);
  const archiveProjectLookups = createProjectArchiveLookups({
    ...archiveDeps,
    // Второй параметр пробрасывается как есть: `disableProjectBindings` просит
    // `includeArchived: true` (привязки гасятся по всем сессиям проекта).
    listSessions: (filter, options) => sessionManager.listSessions(filter, options),
    listSchedules: () => schedules.list(),
  });

  return {
    // PROP-141 (Часть D): сервис переноса сессии между проектами; в деградации
    // хранилища — `undefined` (писать в read-only фоллбек нельзя).
    moveService,
    // PROP-154 (Ф1): источники preflight'а — сессионный и проектный наборы
    // (роуты архивации получают их замыканиями из `deps.ts`).
    archiveDeps,
    archiveLookups,
    archiveProjectLookups,
  };
}
