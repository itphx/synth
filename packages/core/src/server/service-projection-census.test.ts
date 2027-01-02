/**
 * **Перепись проектной проекции service-key** (`allowedProjects`, ADR-052) по
 * роут-фабрикам core.
 *
 * Зачем. Аудит раунда 4 §7 нашёл `/api/v2/secrets*` без проекции: ключ с
 * ролями `['ADMIN']` и `allowedProjects:['p1']` управлял секретами любого
 * проекта. Дефект не в обработчике, а в **отсутствии шва** — и заметить такое
 * можно только переписью: «какие роут-файлы читают идентификатор проекта из
 * запроса и применена ли у них проекция».
 *
 * Что проверяется (машинно, без запуска приложения):
 *
 * 1. **Перепись в обе стороны.** Набор файлов `src/server/routes/*.ts`, которые
 *    читают проектный id из запроса (`c.req.query('project_id'|'projectId')`
 *    либо `…ProjectId = … c.req.…`), должен **точно** совпадать с объявленным
 *    реестром `DECLARED`. Новый роут без записи → тест падает с diff'ом; удалённый
 *    файл/лишняя запись → падает тоже.
 * 2. **`applied`** — файл обязан вызывать шов (`checkServiceProjectProjection(`).
 *    Пометка «применена» без вызова — ложь, тест падает.
 * 3. **`debt`** — известный долг: проект адресуется, но проекция в файле не
 *    применяется (граничный guard — ролевой проектный резолвер, который для
 *    service-key с ролью `ADMIN` полный доступ **даёт**). Долг обязан иметь
 *    причину, обязан НЕ вызывать шов (иначе статус устарел) и обязан быть
 *    перечислен в замороженном `KNOWN_DEBT` — новый долг заводится осознанно
 *    (правкой списка в ревью), а не «сам собой». **Сейчас `KNOWN_DEBT` пуст**:
 *    волна 5 закрыла класс целиком (`memory`/`model-groups`/`models`/`processes`/
 *    `settings-budgets`), и пустой замороженный список — валидное состояние:
 *    проверка «долг = KNOWN_DEBT» продолжает работать для будущих долгов.
 * 4. **`not-applicable`** — проектный id в файле не адрес ресурса (причина
 *    обязательна).
 * 5. **Файлы проектного пути** (`PROJECT_PATH`): адресуют проект через
 *    `:id`/тело, но не попадают в автоперепись (у них id проекта не из
 *    `project_id` в query) — объявлены отдельно, и тест следит, чтобы они не
 *    «переехали» в автоперепись незаметно.
 *
 * Как обновлять: новый роут, адресующий проект, → запись в `DECLARED` со
 * статусом и причиной; закрыл долг → статус `applied` + удаление файла из
 * `KNOWN_DEBT`. Список — часть границы (инвариант 16): доступ проверяется на
 * границе, поэтому и перепись живёт на уровне файлов роутов, а не обработчиков.
 *
 * Матрица поведения (кто что видит) — `src/server/routes/secrets.test.ts`
 * (core), `packages/backend/src/routes/secrets-service-scope.test.ts`,
 * `fs-git-terminals-service-scope.test.ts`, `transfer-mcp-service-scope.test.ts`,
 * `project-state-service-scope.test.ts` и
 * `model-memory-process-service-scope.test.ts` (managed, реальный
 * `createBackendApp`).
 */
import { describe, expect, it } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Каталог роут-фабрик core (рядом с этим тестом). */
const ROUTES_DIR = new URL('./routes/', import.meta.url);

/**
 * Признак «файл читает идентификатор проекта **из запроса**».
 *
 * Две формы, обе встречаются в коде: query-параметр (`project_id`/`projectId`) и
 * присваивание `…ProjectId = … c.req.…` (path-параметр/тело).
 */
const PROJECT_ID_READ =
  /c\.req\.query\(\s*['"](?:project_id|projectId)['"]\s*\)|(?:const|let)\s+\w*[Pp]rojectId\w*\s*=\s*[^;\n]*c\.req\.(?:param|query|json)/;

/**
 * Признак «в файле есть шов проектной проекции»: вызов core-хелпера
 * `checkServiceProjectProjection` (правило одно, facade-опции
 * `serviceProjectProjection` в фабриках больше нет) — в том числе внутри
 * локального хелпера (`projectionDenied(...)`/`denyProjectAccess(...)`).
 */
const SEAM_MARKER = /checkServiceProjectProjection/;

/** Статус проекции в конкретном роут-файле. */
type ProjectionStatus =
  /** Файл вызывает шов проекции (`checkServiceProjectProjection`) — машинно проверяется. */
  | 'applied'
  /** Известный долг: проект адресуется, проекция не применяется (см. `KNOWN_DEBT`). */
  | 'debt'
  /** Проектный id в файле не адрес ресурса — причина обязательна. */
  | 'not-applicable';

interface DeclaredRoute {
  projection: ProjectionStatus;
  reason: string;
}

/**
 * Реестр роут-файлов, читающих проектный id из запроса.
 *
 * `applied` — шов проекции в файле: `sessions-crud` (создание/перенос/чтение
 * по сессии, ADR-095 шаг S11; до выноса — `sessions.ts`), `schedules`, `timers`, `pipeline-project-routes`,
 * **`secrets`** (находка раунда 4 §7 — исправлена), **`fs`/`git`/`terminals`**
 * (та же находка: файлы, репозитории и PTY чужого проекта — волна 1),
 * **`context`/`agents`/`skills`/`commands`/`snippets`** (волна 3: контент,
 * исполняемый в будущих ходах агента — инструкции, роли агентов, скиллы,
 * команды, сниппеты), **`projects`/`project-plan`/`project-log`** (волна 4:
 * состояние проекта — карточка, участники, worktrees, план, журнал и инварианты),
 * **`models`/`model-groups`/`settings-budgets`/`memory`/`processes`** (волна 5:
 * каталог моделей и группы, бюджеты проектов — снятие hard-stop, память проекта,
 * фоновые прогоны — после неё `KNOWN_DEBT` пуст, долг класса закрыт целиком).
 * Волна 2 (`PROJECT_PATH`): **`project-portable`/`project-transfer`/
 * `mcp-registry`** — выгрузка/перенос проекта и MCP-скоуп чужого проекта;
 * волна 3 (`PROJECT_PATH`): **`skill-scope`** — проектный/сессионный hard-gate
 * скиллов и instance-настройки (адресует проект через `:id`, а не `project_id`
 * в query, поэтому объявлен отдельно).
 */
const DECLARED: Record<string, DeclaredRoute> = {
  // --- проекция применена (шов `checkServiceProjectProjection`) -----------
  // ADR-095 шаг S14: CRUD сессии разделён по нормам размера, и проектный адрес
  // сам разъехался по файлам. Здесь остался только **список** — он читает
  // `?project_id=`, но ресурса не адресует (см. `not-applicable` ниже); роуты,
  // адресующие проект телом/путём, объявлены в `PROJECT_PATH`.
  'sessions-list.ts': {
    projection: 'not-applicable',
    reason:
      'ADR-052/ADR-089: `?project_id=` в списке — **фильтр выдачи**, а не адрес '
      + 'ресурса: видимость уже сужена менеджером (владение, проекты-участия, '
      + 'elevated), а проектных данных (файлы/контекст/план) список не читает и '
      + 'мутаций не делает. Проверка проекции здесь дала бы 403 на фильтр '
      + 'собственного дерева — поведение осознанно прежнее (ADR-095 шаг S14: '
      + 'код переехал из `sessions-crud.ts` без изменений, адрес тот же).',
  },
  'schedules.ts': {
    projection: 'applied',
    reason: 'ADR-052 / PROP-141: проект расписания — проекция на границе (create/update/run).',
  },
  'timers.ts': {
    projection: 'applied',
    reason: 'ADR-052 / PROP-141: проект таймера — проекция на границе (create/update/delete).',
  },
  'pipeline-project-routes.ts': {
    projection: 'applied',
    reason: 'ADR-052 / ADR-101: пайплайны и прогоны проекта — проекция в граничных guard’ах фабрики.',
  },
  'secrets.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-151: адрес секрета (`scope`+`project_id`) и instance-операции — '
      + 'проекция до RBAC и до порта (находка аудита раунда 4 §7).',
  },
  'fs.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-075: ФС проекта (`project_id` в query/теле/multipart, '
      + '`targetProjectId` переноса, `/workspace-root*` без проекта) — проекция до RBAC '
      + 'и до ФС (находка аудита раунда 4 §7: ключ с ролью ADMIN и `allowedProjects` '
      + 'читал файлы любого проекта).',
  },
  'fs-search.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-075: ФС-поиск и пакетная проверка путей (`GET /search`, `GET /stat`, '
      + '`?project_id=`) — отдельная фабрика (`fs.ts` на потолке размера); проекция '
      + '`allowedProjects` первой строкой каждого обработчика, до `authorizeProject` и '
      + 'до обхода/stat ФС.',
  },
  'git.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-076: git проекта (`project_id` в query/теле) — проекция в '
      + 'граничном `projectGuard` до `authorizeProject`/`authorizeRead` и до git-команд '
      + '(находка аудита раунда 4 §7).',
  },
  'terminals.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / PROP-132: терминалы проекта (создание/снимок/список/фильтр) — '
      + 'проекция до RBAC-колбэков и до порта проектов; PTY живёт в workspace проекта '
      + '(находка аудита раунда 4 §7).',
  },
  'context.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-069: инструкции/контекст проекта (`?project_id=`, сессия через '
      + 'привязку) — проекция до RBAC, до загрузки проекта и до чтения файлов; '
      + 'инструкции — текст, исполняемый в следующем ходе агента (волна 3: отложенная '
      + 'инъекция в чужой проект).',
  },
  'agents.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-126: реестр агентов с проектным контекстом (`?project_id=`) — '
      + 'проекция до чтения ограничений проекта; сам реестр инстансный (агент и его '
      + 'ролевой промпт исполняются в любом проекте) — для ограниченного ключа '
      + 'fail-closed (волна 3).',
  },
  'skills.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-126: скиллы проекта (`?project_id=`) — проекция до резолва '
      + 'workspace и чтения скиллов; instance-реестр (создание/правка/удаление/'
      + '`reload`, список без проекта) — fail-closed для ограниченного ключа '
      + '(скилл — инструкция в контексте хода, волна 3).',
  },
  'commands.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-126: команды проекта (`?project_id=`) — проекция до резолва '
      + 'workspace и чтения каталога; список без проекта (builtin + шаблоны '
      + 'инстанса) — fail-closed для ограниченного ключа (команда исполняется по '
      + '`$name`, волна 3).',
  },
  'snippets.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-126: сниппеты проекта (`?projectId=`, `projectId` в теле) — '
      + 'проекция до `canReadProject`/`canEditProject` и до порта проектов; '
      + 'instance-запись — fail-closed для ограниченного ключа (сниппет '
      + 'раскрывается `#name` в текст хода, волна 3).',
  },
  'projects.ts': {
    projection: 'applied',
    reason:
      'ADR-052: проекты (`/:id`, `/:id/*`: карточка, участники, worktrees, stats, '
      + 'архив/перенос/удаление) — prefix-guard проекции на `/:id` до `canManage`/'
      + '`canEditContent`/`canRead` и до порта; список `GET /` фильтруется по '
      + '`allowedProjects` (не 403), создание `POST /` — разрешено (волна 4).',
  },
  'project-plan.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-039: план проекта (`/:id/plan*`) — prefix-guard проекции до '
      + '`canRead`/`canEditContent` и до порта, и на чтение, и на запись (план — '
      + 'контент, который видит модель; волна 4).',
  },
  'project-log.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-130: журнал и инварианты проекта (`/:id/log*`, '
      + '`/:id/invariants`) — prefix-guard проекции до `canRead`/`canEditContent` и '
      + 'до порта: инварианты — правила, которые читает модель, запись в чужой '
      + 'проект = канал инъекции (волна 4).',
  },
  'projects-instructions.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-163: лимиты проектных инструкций (`/:id/instructions`) — '
      + 'prefix-guard проекции (`projectionGuard` на `/:id/instructions`) до '
      + '`access.authorize` и до порта: проектный слой лимитов — настройка проекта, '
      + 'ключ с `allowedProjects` не читает и не меняет чужой проект.',
  },

  // --- волна 5: каталог моделей/группы, бюджеты, память, прогоны ----------
  'models.ts': {
    projection: 'applied',
    reason:
      'ADR-052: каталог моделей (`?project_id=`) — проекция до чтения проекта; '
      + 'мутации каталога (ACL/цены/дефолт/tombstone) — instance-политика, '
      + 'fail-closed; `GET /` без проекта — публичный каталог, оставлен доступным '
      + '(проектных данных в нём нет, волна 5).',
  },
  'model-groups.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-156: группы моделей (`?project_id=` — пересечение с allowlist '
      + 'проекта) — проекция до чтения проекта; список без проекта — каталог '
      + 'инстанса (доступен), мутации (`POST`/`PATCH`/`DELETE`) — instance-'
      + 'политика, fail-closed (волна 5).',
  },
  'settings-budgets.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-157: бюджеты (`?projectId=`, расход) — проекция на адрес, '
      + 'фильтрация выдачи по `allowedProjects` и проверка каждого фактически '
      + 'изменяемого проекта (иначе ключ с p1 снимал бы hard-stop у p2); '
      + '`DELETE` — instance-политика, fail-closed (волна 5).',
  },
  'memory.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-107: память проекта (`?projectId=`, проект факта/индекса, '
      + 'источник корпуса instance-индекса `files`) — проекция до '
      + '`authorizeProject`-колбэка, до порта памяти и до тула плагина (волна 5).',
  },
  'processes.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / PROP-096: фоновые прогоны проекта (`?projectId=`, проект '
      + 'сессии-владельца) — проекция до RBAC-предиката и до сервисов '
      + '(`stop`/логи); список и блокирующие прогоны фильтруются по '
      + '`allowedProjects` (волна 5).',
  },
  'search.ts': {
    projection: 'applied',
    reason:
      'ADR-052: глобальный поиск (`?project_id=` при `scope=project`) — проекция '
      + 'до RBAC и до порта (403 на чужой проект), а выдача проектов/сессий '
      + 'фильтруется по `allowedProjects` (как списки проектов/сессий).',
  },
};

/**
 * Файлы, адресующие проект через path-параметр/тело, но **не** попадающие в
 * автоперепись (у них нет `project_id` в query и `…ProjectId = c.req.…`).
 * Объявлены отдельно, чтобы «переезд» в автоперепись был замечен.
 */
const PROJECT_PATH: Record<string, DeclaredRoute> = {
  'project-portable.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-091: экспорт/импорт проекта (`/:id/export`, `/import` с `merge-into`) — '
      + 'проекция на `:id` и на целевой проект до `canRead`/`canEdit` и до чтения/записи '
      + 'архива (находка аудита раунда 4 §7: ключ с ролью ADMIN и `allowedProjects` '
      + 'выгружал архив любого проекта).',
  },
  'mcp-registry.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / PROP-146: реестр MCP с проектным скоупом (`projectId` в теле, адрес записи '
      + '`origin`+`scopeId`) — проекция до `canReadProject`/`canEditProject` и до порта; '
      + 'instance-записи и `migrate-env` — fail-closed для ограниченного ключа (как '
      + 'instance-операции vault).',
  },
  'project-transfer.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-042: публикация/форк проекта (`/:id/publish*`, `/:id/fork-local`) — '
      + 'проекция на `:id` до хранилища и до удалённого backend (без неё ключ выгружал '
      + 'чужой проект на другой инстанс).',
  },
  // ADR-095 шаг S14: CRUD сессии разделён по нормам размера; ниже — файлы,
  // которые адресуют проект телом/записью сессии (в автоперепись они не
  // попадают: `project_id` из query там не читается). Проекция в каждом —
  // до RBAC и до порта, правило одно и то же с шагом S11.
  'sessions-create.ts': {
    projection: 'applied',
    reason:
      'ADR-052: `POST /sessions` адресует проект **телом** (`projectId`) — '
      + 'проекция `allowedProjects` до RBAC и до порта, затем право '
      + 'редактирования проекта и `409 PROJECT_ARCHIVED` для архивного.',
  },
  'sessions-item.ts': {
    projection: 'applied',
    reason:
      'ADR-052: `GET /:id` и `DELETE /:id` адресуют проект **через запись '
      + 'сессии** (`session.projectId`) — проекция до порта: ключ с '
      + '`allowedProjects` не читает и не удаляет сессию чужого проекта.',
  },
  'sessions-update.ts': {
    projection: 'applied',
    reason:
      'ADR-052: `PATCH /:id` адресует и текущий проект сессии, и **цель '
      + 'переноса** — проекция на обе стороны до порта и до `SessionMoveService` '
      + '(иначе ограниченный ключ переносил бы сессию в чужой проект).',
  },
  'skill-scope.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-126 §11: скоуп скиллов проекта/сессии (`/projects/:id/skills`, '
      + '`/sessions/:id/skills`) и instance-настройки (`/settings/skills`) — проекция '
      + 'на `:id`/проект сессии до загрузки проекта и до RBAC; instance-адрес — '
      + 'fail-closed для ограниченного ключа (hard-gate скиллов — исполняемый контент, '
      + 'волна 3).',
  },
  'addon-ui.ts': {
    projection: 'applied',
    reason:
      'ADR-052 / ADR-166: прокси UI-панелей аддонов (`/:name/ui*`), каталог '
      + '(`/ui-catalog`) и выдача панельного токена (`/:name/ui-session`) — '
      + 'instance-операции: проекция на всех трёх точках входа до RBAC и до порта '
      + '(у прокси — первой строкой обработчика), ключ с `allowedProjects` — '
      + 'fail-closed `403 PROJECT_FORBIDDEN`.',
  },
};

/**
 * Замороженный список известного долга (раунд 4 §7 + смежный класс).
 *
 * Закрыл долг — удали файл отсюда **и** поменяй статус в `DECLARED` на
 * `applied`. Заводишь новый роут, адресующий проект, без проекции — добавь
 * сюда осознанно (и в отчёт/ADR), тест сам этого не разрешит.
 *
 * **Сейчас пуст**: волна 5 закрыла класс целиком (19 → 0). Пустой список —
 * валидное состояние, а не отключённая проверка: тест «долг = KNOWN_DEBT»
 * продолжает работать и падает на любом новом долге.
 */
const KNOWN_DEBT: readonly string[] = [];

/**
 * Допустимые разрывы «сигналов адресации проекта > вызовов шва» с причиной.
 *
 * Зачем реестр. Число вызовов шва — прокси покрытия: обработчик, читающий
 * `?project_id=`, обязан пройти проекцию. Но две формы чтения шва не требуют:
 *
 * 1. **Проброс** (`project_id: c.req.query('project_id')` — копирование id в
 *    объект/ответ) — адрес уже проверен выше, в том же обработчике;
 * 2. **Единый резолвер** — проверка живёт в одном хелпере, который вызывают
 *    все обработчики (тогда вызовов шва меньше, чем чтений, по построению).
 *
 * Такие файлы объявляются здесь **осознанно** (ревью), вместе с `extra` —
 * допустимым числом непокрытых сигналов. Появился новый адрес проекта без
 * шва → сигналов станет больше, чем `вызовы + extra`, и тест упадёт. Запись,
 * которой допуск больше не нужен, тоже роняет тест (устаревший реестр = ложь).
 *
 * Это ратчет того же класса дефекта, что нашли в раунде 4 §7 (`/secrets*` без
 * проекции): маркер «в файле есть шов» такую дыру не ловил.
 */
const ADDRESSING_ALLOWANCE: Record<string, { extra: number; reason: string }> = {
  'git.ts': {
    extra: 4,
    reason:
      'Единый резолвер проекта (`projectGuard`) проверяет проекцию один раз; '
      + 'остальные чтения `project_id` — проброс id дальше в объект/ответ.',
  },
  'commands.ts': {
    extra: 1,
    reason:
      'Один эндпоинт: шов первой строкой обработчика, а `resolveWorkspace` '
      + 'читает `project_id` уже после проверки.',
  },
};

/** Вызовы шва проекции в файле (прямые и через локальные хелперы фабрики). */
function countSeamCalls(source: string): number {
  return (
    source.match(
      /checkServiceProjectProjection\(|projectProjection\(|projectionDenied\(|denyProjectAccess\(|projectionGuard\(/g,
    ) ?? []
  ).length;
}

/** Сигналы адресации проекта: чтения `project_id`/`projectId` из query. */
function countAddressingSignals(source: string): number {
  return (
    source.match(/c\.req\.query\(\s*['"](?:project_id|projectId)['"]\s*\)/g) ?? []
  ).length;
}

/** Исходник роут-файла (без тестов). */
async function readRouteSource(file: string): Promise<string> {
  return readFile(fileURLToPath(new URL(file, ROUTES_DIR)), 'utf-8');
}

/** Файлы роут-фабрик (тесты и хелперы исключены). */
async function listRouteFiles(): Promise<string[]> {
  const entries = await readdir(fileURLToPath(ROUTES_DIR));
  return entries.filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts')).sort();
}

/** Файлы, которые читают проектный id из запроса (автоперепись). */
async function detectProjectIdReaders(): Promise<string[]> {
  const files = await listRouteFiles();
  const matched: string[] = [];
  for (const file of files) {
    const source = await readRouteSource(file);
    if (PROJECT_ID_READ.test(source)) matched.push(file);
  }
  return matched;
}

describe('перепись проектной проекции service-key (ADR-052)', () => {
  it('перепись в обе стороны: набор файлов с проектным id = объявленный реестр', async () => {
    const detected = await detectProjectIdReaders();
    // `project_id`-независимые файлы проектного пути объявлены отдельно и в
    // автоперепись попадать не должны — иначе статус разъедется.
    for (const extra of Object.keys(PROJECT_PATH)) {
      expect(detected, `${extra} обязан быть вне автопереписи (объявлен в PROJECT_PATH)`)
        .not.toContain(extra);
    }
    expect(detected).toEqual(Object.keys(DECLARED).sort());
  });

  it('каждый объявленный файл существует', async () => {
    const files = new Set(await listRouteFiles());
    for (const file of [...Object.keys(DECLARED), ...Object.keys(PROJECT_PATH)]) {
      expect(files.has(file), `${file}: файл объявлен, но его нет`).toBe(true);
    }
  });

  it('`applied`: шов проекции действительно вызван в файле', async () => {
    const declared = { ...DECLARED, ...PROJECT_PATH };
    for (const [file, entry] of Object.entries(declared)) {
      if (entry.projection !== 'applied') continue;
      const source = await readRouteSource(file);
      expect(SEAM_MARKER.test(source), `${file}: статус applied, шва проекции в файле нет`)
        .toBe(true);
    }
  });

  it('`debt`/`not-applicable`: шва нет, причина непустая', async () => {
    const declared = { ...DECLARED, ...PROJECT_PATH };
    for (const [file, entry] of Object.entries(declared)) {
      expect(entry.reason.trim().length, `${file}: причина обязательна`).toBeGreaterThan(20);
      if (entry.projection === 'applied') continue;
      const source = await readRouteSource(file);
      expect(SEAM_MARKER.test(source), `${file}: статус ${entry.projection}, но шов проекции в файле есть — статус устарел`)
        .toBe(false);
    }
  });

  it('долг заморожен: набор `debt` = KNOWN_DEBT (новый долг — только осознанно)', async () => {
    const debt = [...Object.entries(DECLARED), ...Object.entries(PROJECT_PATH)]
      .filter(([, entry]) => entry.projection === 'debt')
      .map(([file]) => file)
      .sort();
    expect(debt).toEqual([...KNOWN_DEBT].sort());
  });

  it('покрытие по адресам: новый `?project_id=` без шва роняет тест (ратчет)', async () => {
    // Маркер `applied` говорит лишь «в файле шов есть». Здесь — построчная
    // проверка отношения: каждый сигнал адресации проекта обязан быть покрыт
    // вызовом шва (или записью в замороженном `ADDRESSING_ALLOWANCE`).
    const declared = { ...DECLARED, ...PROJECT_PATH };
    for (const [file, entry] of Object.entries(declared)) {
      if (entry.projection !== 'applied') continue;
      const source = await readRouteSource(file);
      const addressing = countAddressingSignals(source);
      const seams = countSeamCalls(source);
      const extra = ADDRESSING_ALLOWANCE[file]?.extra ?? 0;
      expect(
        seams,
        `${file}: адресов проекта ${addressing}, вызовов шва ${seams} (допуск ${extra}) — новый обработчик с project_id без проекции?`,
      ).toBeGreaterThanOrEqual(addressing - extra);
    }
  });

  it('реестр допусков не устарел: каждой записи нужен реальный разрыв', async () => {
    const declared = { ...DECLARED, ...PROJECT_PATH };
    for (const [file, entry] of Object.entries(ADDRESSING_ALLOWANCE)) {
      expect(declared[file]?.projection, `${file}: допуск только для applied-файла`).toBe('applied');
      expect(entry.reason.trim().length, `${file}: причина допуска обязательна`)
        .toBeGreaterThan(20);
      const source = await readRouteSource(file);
      expect(
        countSeamCalls(source),
        `${file}: допуск ${entry.extra} устарел — сигналов ${countAddressingSignals(source)}, шов покрывает всё; уберите запись`,
      ).toBeLessThan(countAddressingSignals(source));
    }
  });

  it('детектор адресации ловит забытый шов (негативный контроль)', () => {
    // Проверка самой проверки: если регулярки сломались, тест выше зеленел бы
    // всегда. Фикстура — обработчик, читающий `project_id` без шва.
    const missed =
      "app.get('/', async (c) => { const p = c.req.query('project_id'); return c.json({ p }); });";
    expect(countAddressingSignals(missed)).toBe(1);
    expect(countSeamCalls(missed)).toBe(0);
    expect(0 >= countAddressingSignals(missed) - 0, 'забытый адрес обязан нарушать правило').toBe(
      false,
    );

    const covered =
      "app.get('/', async (c) => { const d = checkServiceProjectProjection(c, c.req.query('project_id')); if (d) return d; return c.json({}); });";
    expect(countAddressingSignals(covered)).toBe(1);
    expect(countSeamCalls(covered)).toBe(1);
  });

  it('secrets.ts: проекция применена во всех точках адреса (регресс раунда 4 §7)', async () => {
    // Пин на конкретную находку: расстановка шва по роутам файла — не «одна
    // проверка в списке», а каждая точка, где адрес записи известен.
    const source = await readRouteSource('secrets.ts');
    expect(DECLARED['secrets.ts']?.projection).toBe('applied');
    // `GET /`, `POST /`, `GET /:id`, `GET /:id/refs`, `PATCH /:id` + 4 мутации
    // `:id` (`rotate`/`revoke`/`restore`/`delete`), `status`, `rotate-master-key`.
    const calls = source.match(/projectionDenied\(c(?:, [^)]+)?\)/g) ?? [];
    expect(calls.length, 'ожидается ≥ 11 вызовов проекции (по точке адреса)')
      .toBeGreaterThanOrEqual(11);
  });

  it('fs/git/terminals: проекция во всех точках адреса (волна 1 раунда 4 §7)', async () => {
    // ФС: список, чтение, запись, upload, download, raw, удаление, mkdir,
    // перенос (источник + цель), три `/workspace-root*` — 12 точек.
    const fsSource = await readRouteSource('fs.ts');
    expect(DECLARED['fs.ts']?.projection).toBe('applied');
    const fsCalls = fsSource.match(/projectionDenied\(c(?:, ?[^)]+)?\)/g) ?? [];
    expect(fsCalls.length, 'fs.ts: ожидается ≥ 12 вызовов проекции')
      .toBeGreaterThanOrEqual(12);

    // Git: единственный шов — граничный `projectGuard` (все эндпоинты идут через него).
    const gitSource = await readRouteSource('git.ts');
    expect(DECLARED['git.ts']?.projection).toBe('applied');
    expect(gitSource).toMatch(/checkServiceProjectProjection\(c, id\)/);

    // Терминалы: создание, фильтр списка, видимость списка, снимок/ввод/размер/restart.
    const terminalSource = await readRouteSource('terminals.ts');
    expect(DECLARED['terminals.ts']?.projection).toBe('applied');
    const terminalCalls = terminalSource.match(/projectionDenied\(c(?:, ?[^)]+)?\)/g) ?? [];
    expect(terminalCalls.length, 'terminals.ts: ожидается ≥ 4 вызовов проекции')
      .toBeGreaterThanOrEqual(4);
  });

  it('context/agents/commands: проекция в каждой точке адреса (волна 3)', async () => {
    // Инструкции проекта: прямой адрес `?project_id=` и сессия (по её проекту) —
    // две точки; обе до RBAC и до чтения файлов.
    const contextSource = await readRouteSource('context.ts');
    expect(DECLARED['context.ts']?.projection).toBe('applied');
    expect(contextSource.match(/checkServiceProjectProjection\(c(?:, [^)]+)?\)/g)?.length ?? 0)
      .toBeGreaterThanOrEqual(2);

    // Реестр агентов: `GET /?project_id=` (проектный адрес) + 5 инстансных
    // адресов (`/all`, `POST /`, `GET /:id`, `DELETE /:id`, `PATCH /:id/enabled`).
    const agentsSource = await readRouteSource('agents.ts');
    expect(DECLARED['agents.ts']?.projection).toBe('applied');
    expect(agentsSource.match(/checkServiceProjectProjection\(c(?:, [^)]+)?\)/g)?.length ?? 0)
      .toBeGreaterThanOrEqual(6);
    // Инстансный адрес (без `projectId`) — fail-closed для ограниченного ключа.
    expect(agentsSource).toMatch(/checkServiceProjectProjection\(c\)/);

    // Команды: единственный эндпоинт — проекция первой строкой обработчика.
    const commandsSource = await readRouteSource('commands.ts');
    expect(DECLARED['commands.ts']?.projection).toBe('applied');
    expect(commandsSource).toMatch(/checkServiceProjectProjection\(c, c\.req\.query\('project_id'\)/);
  });

  it('skills/snippets: проекция на всех write-путях (волна 3)', async () => {
    // Реестр скиллов: `GET /`, `POST /`, `POST /reload`, три чтения по имени и
    // четыре мутации (`PATCH`/`DELETE /:name`, `PUT`/`DELETE /:name/files/*`) — 10 точек.
    const skillsSource = await readRouteSource('skills.ts');
    expect(DECLARED['skills.ts']?.projection).toBe('applied');
    expect(skillsSource.match(/projectionDenied\(c\)/g)?.length ?? 0)
      .toBeGreaterThanOrEqual(10);
    // Instance-адрес — fail-closed: проекция вызывается без `projectId`
    // (общий хелпер берёт `project_id` из query и сам отдаёт `undefined` без него).
    expect(skillsSource).toMatch(/checkServiceProjectProjection\(c, c\.req\.query\('project_id'\)/);

    // Сниппеты: все проектные пути идут через `authorizeProject` (одна точка на
    // чтение/запись/поиск/раскрытие), instance-запись — отдельная fail-closed точка.
    const snippetsSource = await readRouteSource('snippets.ts');
    expect(DECLARED['snippets.ts']?.projection).toBe('applied');
    expect(snippetsSource.match(/checkServiceProjectProjection\(c(?:, ?[^)]+)?\)/g)?.length ?? 0)
      .toBeGreaterThanOrEqual(2);
    expect(snippetsSource).toMatch(/checkServiceProjectProjection\(c\)/);
  });

  it('skill-scope: проекция во всех точках адреса (волна 3, PROJECT_PATH)', async () => {
    // Проектный и сессионный скоуп скиллов + три instance-настройки — пять вызовов.
    const source = await readRouteSource('skill-scope.ts');
    expect(PROJECT_PATH['skill-scope.ts']?.projection).toBe('applied');
    expect(source.match(/checkServiceProjectProjection\(c(?:, [^)]+)?\)/g)?.length ?? 0)
      .toBeGreaterThanOrEqual(5);
    // Проект адресуется `:id` (не `project_id` в query) — поэтому запись в
    // `PROJECT_PATH`, а не в автопереписи.
    expect(source).toMatch(/checkServiceProjectProjection\(c, id\)/);
  });

  it('project-state: проекция на префиксе `/:id` до нагрузки проекта (волна 4)', async () => {
    // Проекты: шов объявлен и навешен prefix-guard'ом на `/:id` и `/:id/*`
    // ДО guard'а архива (тот читает порт) и до первой роут-регистрации:
    // граница, а не обработчик — новой точке адреса не нужно помнить о проверке.
    const projectsSource = await readRouteSource('projects.ts');
    expect(DECLARED['projects.ts']?.projection).toBe('applied');
    expect(projectsSource)
      .toMatch(/projectProjectionMiddleware\(checkServiceProjectProjection, \{/);
    const projectionAt = projectsSource.indexOf("app.use('/:id', projectionGuard)");
    expect(projectionAt, 'projects.ts: prefix-guard проекции не навешен').toBeGreaterThan(-1);
    expect(projectsSource, 'projects.ts: `/:id/*` без проекции')
      .toContain("app.use('/:id/*', projectionGuard)");
    expect(projectionAt).toBeLessThan(projectsSource.indexOf("app.use('/:id', projectArchivedGuard)"));
    expect(projectionAt).toBeLessThan(projectsSource.indexOf("app.get('/'"));
    // Список — фильтрация по `allowedProjects` (403 сломал бы панель проектов).
    expect(projectsSource).toMatch(/visible\(listed\)\.filter\(\(p\) => !projectionDenied\(c, p\.id\)\)/);
    // `POST /import` — статический сегмент **чужой** фабрики (`project-portable`):
    // путь совпадает с `:id`, но это instance-операция «создать проект из
    // архива» — из проекции исключена осознанно (иначе ключ теряет импорт).
    expect(projectsSource).toMatch(/skipSegments: \['import'\]/);

    // План: и чтение, и запись (`/:id/plan` + `/:id/plan/*`).
    const planSource = await readRouteSource('project-plan.ts');
    expect(DECLARED['project-plan.ts']?.projection).toBe('applied');
    expect(planSource).toContain("app.use('/:id/plan', projectionGuard)");
    expect(planSource).toContain("app.use('/:id/plan/*', projectionGuard)");
    expect(planSource.indexOf("app.use('/:id/plan', projectionGuard)"))
      .toBeLessThan(planSource.indexOf("app.get('/:id/plan'"));

    // Журнал и инварианты: три точки адреса (включая `/:id/log/:entryId`).
    const logSource = await readRouteSource('project-log.ts');
    expect(DECLARED['project-log.ts']?.projection).toBe('applied');
    expect(logSource).toContain("app.use('/:id/log', projectionGuard)");
    expect(logSource).toContain("app.use('/:id/log/*', projectionGuard)");
    expect(logSource).toContain("app.use('/:id/invariants', projectionGuard)");
    expect(logSource.indexOf("app.use('/:id/invariants', projectionGuard)"))
      .toBeLessThan(logSource.indexOf("app.get('/:id/log'"));
  });

  it('models/model-groups/settings-budgets/memory/processes: волна 5 — проекция на каждом адресе', async () => {
    /** Сколько раз файл вообще вызывает шов (`checkServiceProjectProjection(...)`). */
    const calls = async (file: string): Promise<number> =>
      ((await readRouteSource(file)).match(/checkServiceProjectProjection\(/g) ?? []).length;

    // Каталог моделей: `GET /?project_id=` (проектный адрес) + пять instance-
    // мутаций (`/fetch`, `/bulk`, `POST /`, `PATCH /:id`, `DELETE /:id`) —
    // fail-closed, потому что каталог действует во всех проектах.
    expect(DECLARED['models.ts']?.projection).toBe('applied');
    expect(await calls('models.ts'), 'models.ts: адрес + все instance-мутации').toBe(6);

    // Группы моделей: `GET /?project_id=` + три мутации (список без проекта и
    // `GET /:id` — каталог инстанса, доступ остаётся).
    expect(DECLARED['model-groups.ts']?.projection).toBe('applied');
    expect(await calls('model-groups.ts'), 'model-groups.ts: адрес + три мутации').toBe(4);

    // Бюджеты: адрес (`GET`/`usage`/`PUT`), фильтр выдачи, каждый изменяемый
    // проект и instance-часть `PUT`, а также fail-closed `DELETE`.
    expect(DECLARED['settings-budgets.ts']?.projection).toBe('applied');
    expect(await calls('settings-budgets.ts'), 'settings-budgets.ts: адрес, изменяемые проекты, DELETE')
      .toBeGreaterThanOrEqual(7);

    // Память: общий хелпер `denyProjectAccess` (одна точка на все чтения — три
    // вызова) + четыре проектных адреса в `denyProjectAccess`/мутациях
    // (`resolveIndexProject`, `PATCH`-переключатель, создание индекса — две ветки:
    // проектная и корпус `files` инстансного, консолидация, граф).
    expect(DECLARED['memory.ts']?.projection).toBe('applied');
    const memorySource = await readRouteSource('memory.ts');
    expect(await calls('memory.ts'), 'memory.ts: адреса фактов/индексов/консолидации/графа')
      .toBeGreaterThanOrEqual(7);
    // Граница одна на чтение — копий «проекция, потом authorizeProject» нет,
    // поэтому три чтения (`/facts`, `/facts/:id`, `/indexes`) идут через один хелпер.
    expect(memorySource.match(/denyProjectAccess\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);

    // Фоновые прогоны: guard (чтение/остановка/удаление/логи), список (адрес +
    // фильтрация) и сессии блокирующих прогонов.
    expect(DECLARED['processes.ts']?.projection).toBe('applied');
    expect(await calls('processes.ts'), 'processes.ts: guard, список, блокирующие')
      .toBeGreaterThanOrEqual(5);
  });

  it('project-portable/project-transfer/mcp-registry: проекция во всех точках адреса (волна 2)', async () => {
    // Экспорт/импорт (`PROJECT_PATH`): `:id` экспорта и цель `merge-into` импорта —
    // две точки, обе до чтения/записи архива.
    const portableSource = await readRouteSource('project-portable.ts');
    expect(PROJECT_PATH['project-portable.ts']?.projection).toBe('applied');
    const portableCalls = portableSource.match(/projectionDenied\(c(?:, ?[^)]+)?\)/g) ?? [];
    expect(portableCalls.length, 'project-portable.ts: ожидается ≥ 2 вызовов проекции')
      .toBeGreaterThanOrEqual(2);

    // Перенос между мирами: `publish`, `publish/progress`, `fork-local` — три точки.
    const transferSource = await readRouteSource('project-transfer.ts');
    expect(PROJECT_PATH['project-transfer.ts']?.projection).toBe('applied');
    const transferCalls = transferSource.match(/projectionDenied\(c(?:, ?[^)]+)?\)/g) ?? [];
    expect(transferCalls.length, 'project-transfer.ts: ожидается ≥ 3 вызовов проекции')
      .toBeGreaterThanOrEqual(3);

    // Реестр MCP: `POST /servers`, `PUT/DELETE /servers/:name`, `reconnect`, `test`,
    // `POST /registry`, `PUT/DELETE /registry/:id`, `migrate-env` и фильтр
    // видимости (`canSeeEntry`) — 9 точек.
    const mcpSource = await readRouteSource('mcp-registry.ts');
    expect(PROJECT_PATH['mcp-registry.ts']?.projection).toBe('applied');
    const mcpCalls = mcpSource.match(/projectionDenied\(c(?:, ?[^)]+)?\)/g) ?? [];
    expect(mcpCalls.length, 'mcp-registry.ts: ожидается ≥ 9 вызовов проекции')
      .toBeGreaterThanOrEqual(9);
    // Instance-скоуп адреса записи: проекция без `projectId` — fail-closed.
    expect(mcpSource).toMatch(/projectionDenied\(c\)/);
  });
});
