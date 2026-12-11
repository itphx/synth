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
 * 2. **`applied`** — файл обязан вызывать шов (`serviceProjectProjection(`).
 *    Пометка «применена» без вызова — ложь, тест падает.
 * 3. **`debt`** — известный долг: проект адресуется, но проекция в файле не
 *    применяется (граничный guard — ролевой проектный резолвер, который для
 *    service-key с ролью `ADMIN` полный доступ **даёт**). Долг обязан иметь
 *    причину, обязан НЕ вызывать шов (иначе статус устарел) и обязан быть
 *    перечислен в замороженном `KNOWN_DEBT` — новый долг заводится осознанно
 *    (правкой списка в ревью), а не «сам собой».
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
 * (core) и `packages/backend/src/routes/secrets-service-scope.test.ts` (managed,
 * реальный `createBackendApp`).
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
 * Признак «в файле есть шов проектной проекции»: упоминание
 * `serviceProjectProjection` (для фабрик — резолв `opts.serviceProjectProjection
 * ?? checkServiceProjectProjection`, для файлов с хелпером — вызов
 * `projectionDenied(...)`, который определён через тот же шов).
 */
const SEAM_MARKER = /serviceProjectProjection/;

/** Статус проекции в конкретном роут-файле. */
type ProjectionStatus =
  /** Файл вызывает шов проекции (`serviceProjectProjection`) — машинно проверяется. */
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
 * `applied` — шов проекции в файле: `sessions` (создание/перенос/чтение по
 * сессии), `schedules`, `timers`, `pipeline-project-routes`,
 * **`secrets`** (находка раунда 4 §7 — исправлена), **`fs`/`git`/`terminals`**
 * (та же находка: файлы, репозитории и PTY чужого проекта — волна 1).
 */
const DECLARED: Record<string, DeclaredRoute> = {
  // --- проекция применена (шов `serviceProjectProjection`) ---------------
  'sessions.ts': {
    projection: 'applied',
    reason:
      'ADR-052: сессия адресует проект (создание, перенос, чтение) — проекция '
      + 'применяется до RBAC (`serviceProjectProjection`).',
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

  // --- известный долг: проект адресуется, проекция НЕ применяется --------
  'agents.ts': {
    projection: 'debt',
    reason:
      'Реестр агентов с проектным контекстом (`?project_id=`): guard — `writeGuard`/'
      + '`allGuard`/`detailGuard` (RBAC/scope), `allowedProjects` не читается.',
  },
  'commands.ts': {
    projection: 'debt',
    reason: 'Команды проекта (`?project_id=`): только `requireAuth` + проектный контекст.',
  },
  'context.ts': {
    projection: 'debt',
    reason: 'Инструкции/контекст проекта (`?project_id=`): только `requireAuth`.',
  },
  'memory.ts': {
    projection: 'debt',
    reason: 'Память проекта (`?projectId=`): `authorizeProject`-колбэк, `allowedProjects` не читается.',
  },
  'model-groups.ts': {
    projection: 'debt',
    reason: 'Группы моделей проекта (`?project_id=`): `writeGuard`, `allowedProjects` не читается.',
  },
  'models.ts': {
    projection: 'debt',
    reason: 'Каталог моделей с проектным доступом (`?project_id=`): `writeGuard`, `allowedProjects` не читается.',
  },
  'processes.ts': {
    projection: 'debt',
    reason: 'Фоновые прогоны проекта (`?projectId=`): `processGuard`, `allowedProjects` не читается.',
  },
  'project-log.ts': {
    projection: 'debt',
    reason: 'Журнал/инварианты проекта (`/:id`): только `requireAuth` на фабрике (RBAC — у монтажа).',
  },
  'project-plan.ts': {
    projection: 'debt',
    reason: 'План проекта (`/:id/plan`): только `requireAuth` на фабрике (RBAC — у монтажа).',
  },
  'projects.ts': {
    projection: 'debt',
    reason: 'Проекты (`/:id`, worktrees, stats): `canManage`/`canEditContent`/`canRead`, `allowedProjects` не читается.',
  },
  'settings-budgets.ts': {
    projection: 'debt',
    reason: 'Бюджеты проекта (`?projectId=`): `readGuard`/`writeGuard`, `allowedProjects` не читается.',
  },
  'skills.ts': {
    projection: 'debt',
    reason: 'Скиллы проекта (`?project_id=`): `writeGuard`, `allowedProjects` не читается.',
  },
  'snippets.ts': {
    projection: 'debt',
    reason: 'Сниппеты проекта (`?projectId=`): `writeGuard`/`canEditProject`, `allowedProjects` не читается.',
  },
};

/**
 * Файлы, адресующие проект через path-параметр/тело, но **не** попадающие в
 * автоперепись (у них нет `project_id` в query и `…ProjectId = c.req.…`).
 * Объявлены отдельно, чтобы «переезд» в автоперепись был замечен.
 */
const PROJECT_PATH: Record<string, DeclaredRoute> = {
  'project-portable.ts': {
    projection: 'debt',
    reason:
      'Экспорт/импорт проекта (`/:id/export`, `/import`): `readGuard` + `canRead`/`canEdit`, '
      + '`allowedProjects` не читается.',
  },
  'mcp-registry.ts': {
    projection: 'debt',
    reason:
      'Реестр MCP с проектным скоупом (`projectId` в теле, PROP-146): `canReadProject`/'
      + '`canEditProject`, `allowedProjects` не читается.',
  },
  'project-transfer.ts': {
    projection: 'debt',
    reason: 'Публикация/форк проекта (`/:id/publish*`, `/:id/fork-local`): `requireAuth`, `allowedProjects` не читается.',
  },
};

/**
 * Замороженный список известного долга (раунд 4 §7 + смежный класс).
 *
 * Закрыл долг — удали файл отсюда **и** поменяй статус в `DECLARED` на
 * `applied`. Заводишь новый роут, адресующий проект, без проекции — добавь
 * сюда осознанно (и в отчёт/ADR), тест сам этого не разрешит.
 */
const KNOWN_DEBT: readonly string[] = [
  'agents.ts',
  'commands.ts',
  'context.ts',
  'memory.ts',
  'mcp-registry.ts',
  'model-groups.ts',
  'models.ts',
  'processes.ts',
  'project-log.ts',
  'project-plan.ts',
  'project-portable.ts',
  'project-transfer.ts',
  'projects.ts',
  'settings-budgets.ts',
  'skills.ts',
  'snippets.ts',
];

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
    expect(gitSource).toMatch(/projectProjection\(c, id\)/);

    // Терминалы: создание, фильтр списка, видимость списка, снимок/ввод/размер/restart.
    const terminalSource = await readRouteSource('terminals.ts');
    expect(DECLARED['terminals.ts']?.projection).toBe('applied');
    const terminalCalls = terminalSource.match(/projectionDenied\(c(?:, ?[^)]+)?\)/g) ?? [];
    expect(terminalCalls.length, 'terminals.ts: ожидается ≥ 4 вызовов проекции')
      .toBeGreaterThanOrEqual(4);
  });
});
