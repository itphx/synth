// ADR-092: версионирование схемы данных инстанса, реестр миграций и guard
// совместимости.
//
// Глобальная версия схемы каталога данных хранится в `{dataDir}/meta.json`:
// `{ schemaVersion, instanceVersion, migrations, updatedAt }`. Миграции —
// идемпотентная цепочка `toVersion`-монотонного реестра, применяемая командой
// `synth migrate`. Отсутствующий `meta.json` трактуется как `schemaVersion = 0`
// (существующие инсталляции до введения meta).
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite, SYNTH_VERSION } from '@itphx/synth-shared';
import type { SessionManager, SessionProjectStoreLike } from '../sessions/manager.js';
import {
  MESSAGE_STREAM_V2_MIGRATION,
  MESSAGE_STREAM_V2_STEP_PARTS_MIGRATION,
  MESSAGE_STREAM_V2_VISIBLE_STEPS_MIGRATION,
  migrateMessageStreamV2,
  migrateMessageStreamV2StepParts,
  migrateMessageStreamV2VisibleSteps,
  migrateSessionScopeSnapshots,
  SESSION_SCOPE_SNAPSHOT_MIGRATION,
} from './migrations.js';
import {
  DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION,
  MEMORY_NAMESPACE_RENAME_MIGRATION,
  MEMORY_SCOPES_MIGRATION,
  PROJECT_MEMORY_PROVIDER_MIGRATION,
  migrateDropBuiltinMemoryPipelines,
  migrateMemoryNamespaceRename,
  migrateMemoryScopes,
  migrateProjectMemoryProvider,
} from './memory-migrations.js';
import type { SettingsRepository } from './ports/settings-repository.js';
import type { MemoryFactRepository } from './ports/memory-fact-repository.js';
import type { MemoryIndexRepository } from './ports/memory-index-repository.js';
import type { ProjectRepository } from './ports/project-repository.js';
import type { ProjectPipelineRepository } from './ports/project-pipeline-repository.js';
import type { PipelineRepository } from './ports/pipeline-repository.js';

/** Применённая версия схемы данных инстанса (`{dataDir}/meta.json`). */
export interface InstanceMeta {
  /** Применённая версия схемы. */
  schemaVersion: number;
  /** `SYNTH_VERSION` на момент последней миграции/создания meta. */
  instanceVersion: string;
  /** Применённые id миграций (в порядке применения). */
  migrations: string[];
  /** ISO-метка последнего обновления. */
  updatedAt: string;
}

/** Зависимости миграции (ADR-092). */
export interface MigrationDeps {
  /** Каталог данных инстанса. */
  dataDir: string;
  /** Runtime-настройки: маркеры разовых миграций (`settings.json`). */
  settingsStore: SettingsRepository;
  /** Менеджер сессий (миграции данных сессий); нет — шаг не выполняется. */
  sessionManager?: SessionManager;
  /** Загрузка проекта (для снапшотов скоупа). */
  projectStore?: SessionProjectStoreLike;
  /** Системные дефолты для сессий без проекта. */
  resolveSystemDefaults?: () => Promise<{ mcpDefaultOn?: string[]; skillsDefaultOn?: string[] } | undefined>;
  /** ADR-160 (Ф11): порт фактов памяти (переименование namespace, скоупы). */
  memoryFacts?: MemoryFactRepository;
  /** ADR-160 (Ф11): порт индексов памяти (переименование namespace/providerId). */
  memoryIndexes?: MemoryIndexRepository;
  /** ADR-160 (Ф11): порт проектов (project.memory.enabled → provider). */
  projects?: ProjectRepository;
  /** ADR-160 (Ф11): порт спецификаций пайплайнов (имена тулов, удаление builtin). */
  projectPipelines?: ProjectPipelineRepository;
  /** ADR-160 (Ф11): legacy-реестр пайплайнов (ADR-051/ADR-100). */
  pipelines?: PipelineRepository;
}

/** Элемент реестра миграций (ADR-092). */
export interface Migration {
  /** Стабильный id, напр. `session-scope-snapshots-v1`. */
  id: string;
  /** Версия схемы ПОСЛЕ применения (монотонно, уникально). */
  toVersion: number;
  /** Человекочитаемое описание (для плана `synth migrate --dry-run`). */
  description: string;
  /** Применить миграцию; возвращает число изменённых записей. */
  run(deps: MigrationDeps): Promise<number>;
}

/** Результат проверки совместимости данных с текущей версией Synth. */
export interface InstanceCompatibility {
  status: 'ok' | 'pending' | 'too-new';
  meta: InstanceMeta | null;
  /** Текущая версия: `meta?.schemaVersion ?? 0`. */
  currentVersion: number;
  /** Ожидаемая версия: `SCHEMA_VERSION`. */
  expectedVersion: number;
  /** Миграции с `toVersion > currentVersion` (порядок применения). */
  pending: Migration[];
}

/**
 * Данные инстанса новее версии Synth (схема `meta.schemaVersion` > `expected`).
 * Fail-closed: старт/миграция должны отказаться, иначе можно повредить данные
 * старшей схемы (понижение версии не мигрирует назад — ADR-092).
 */
export class InstanceDataTooNewError extends Error {
  readonly meta: InstanceMeta;
  readonly expected: number;

  constructor(meta: InstanceMeta, expected: number) {
    super(
      `Данные новее версии Synth (схема ${meta.schemaVersion} > ${expected}); обновите Synth.`,
    );
    this.name = 'InstanceDataTooNewError';
    this.meta = meta;
    this.expected = expected;
  }
}

/**
 * ADR-071 §2.4 / ADR-126 §11: разовая миграция снапшотов скоупа как элемент
 * общего реестра (ADR-092). Проверка маркера сохранена ВНУТРИ самой миграции
 * (`migrateSessionScopeSnapshots`) — повторный запуск по-прежнему no-op.
 */
export const SESSION_SCOPE_SNAPSHOTS_MIGRATION_V1: Migration = {
  id: SESSION_SCOPE_SNAPSHOT_MIGRATION,
  toVersion: 1,
  description: 'Материализация снапшотов mcpDefaultOn/skillsDefaultOn у существующих сессий',
  run(deps: MigrationDeps): Promise<number> {
    // Нет менеджера сессий — мигрировать нечего (каталог сессий не сконфигурирован).
    if (!deps.sessionManager) return Promise.resolve(0);
    return migrateSessionScopeSnapshots({
      sessionManager: deps.sessionManager,
      projectStore: deps.projectStore,
      settingsStore: deps.settingsStore,
      resolveSystemDefaults: deps.resolveSystemDefaults,
    });
  },
};

/**
 * ADR-118 §9: разовая миграция данных к модели «ход как последовательность
 * шагов» как элемент общего реестра (ADR-092): старым сообщениям
 * проставляются `ord` (монотонный порядок записи), `turn_id` (ход) и
 * `step_index` (шаг). Миграция построчная (сессия целиком не
 * перезаписывается) и идемпотентная — маркер
 * `migrations.message-stream-v2` в runtime-настройках.
 */
export const MESSAGE_STREAM_V2_MIGRATION_V1: Migration = {
  id: MESSAGE_STREAM_V2_MIGRATION,
  toVersion: 2,
  description: 'Простановка ord/turn_id/step_index старым сообщениям (ADR-118)',
  run(deps: MigrationDeps): Promise<number> {
    // Нет менеджера сессий — мигрировать нечего (каталог сессий не сконфигурирован).
    if (!deps.sessionManager) return Promise.resolve(0);
    return migrateMessageStreamV2({
      sessionManager: deps.sessionManager,
      settingsStore: deps.settingsStore,
    });
  },
};

/**
 * ADR-118 §1: разовая миграция содержимого уже записанных ходов как элемент
 * общего реестра (ADR-092) — до исправления «финал = последний шаг»
 * финальное assistant-сообщение несло reasoning всех шагов и
 * `metadata.tool_results` всех вызовов, а шаги были скрыты `tool_chain`.
 * Миграция построчная (`updateMessage`) и идемпотентная — маркер
 * `migrations.message-stream-v2-step-parts` в runtime-настройках; дочерние
 * сессии (монолитный отчёт саб-агента) не трогаются.
 */
export const MESSAGE_STREAM_V2_STEP_PARTS_MIGRATION_V1: Migration = {
  id: MESSAGE_STREAM_V2_STEP_PARTS_MIGRATION,
  toVersion: 3,
  description: 'Перенос reasoning/tool_results финала в сообщения шагов старых ходов (ADR-118)',
  run(deps: MigrationDeps): Promise<number> {
    // Нет менеджера сессий — мигрировать нечего (каталог сессий не сконфигурирован).
    if (!deps.sessionManager) return Promise.resolve(0);
    return migrateMessageStreamV2StepParts({
      sessionManager: deps.sessionManager,
      settingsStore: deps.settingsStore,
    });
  },
};

/**
 * ADR-118 §1: разовая миграция видимости шагов с карточками инструментов —
 * снимает legacy-маркер `tool_chain` у assistant-сообщений с непустым
 * `metadata.tool_results` (иначе после reload пропадают карточки вызовов,
 * в т.ч. `question`). Отдельный маркер
 * `migrations.message-stream-v2-visible-steps`: предыдущая миграция содержимого
 * ходов на существующих инстансах уже закрыта, и её правило к ним не применится.
 */
export const MESSAGE_STREAM_V2_VISIBLE_STEPS_MIGRATION_V1: Migration = {
  id: MESSAGE_STREAM_V2_VISIBLE_STEPS_MIGRATION,
  toVersion: 4,
  description: 'Видимость шагов с карточками инструментов: снятие legacy tool_chain (ADR-118)',
  run(deps: MigrationDeps): Promise<number> {
    // Нет менеджера сессий — мигрировать нечего (каталог сессий не сконфигурирован).
    if (!deps.sessionManager) return Promise.resolve(0);
    return migrateMessageStreamV2VisibleSteps({
      sessionManager: deps.sessionManager,
      settingsStore: deps.settingsStore,
    });
  },
};

/**
 * ADR-160 (Ф11): переименование namespace данных памяти и старых полных имён
 * тулов в сохранённых JSON (эквивалент PG 059). Закрывается маркером
 * `memory-namespace-rename-v1`.
 */
export const MEMORY_NAMESPACE_RENAME_MIGRATION_V1: Migration = {
  id: MEMORY_NAMESPACE_RENAME_MIGRATION,
  toVersion: 5,
  description: 'Память: namespace plugin:synth-memory и имена тулов plugin_synth_memory_* (ADR-160)',
  run(deps: MigrationDeps): Promise<number> {
    return migrateMemoryNamespaceRename(deps);
  },
};

/**
 * ADR-160 (Q7/Ф11): `project.memory.enabled` → `project.memory.provider`
 * (эквивалент PG 060). Закрывается маркером `project-memory-provider-v1`.
 */
export const PROJECT_MEMORY_PROVIDER_MIGRATION_V1: Migration = {
  id: PROJECT_MEMORY_PROVIDER_MIGRATION,
  toVersion: 6,
  description: 'Проекты: project.memory.enabled → project.memory.provider (ADR-160)',
  run(deps: MigrationDeps): Promise<number> {
    return migrateProjectMemoryProvider(deps);
  },
};

/**
 * ADR-160 (Q6/Ф11): удаление встроенных шаблонов пайплайнов памяти
 * `builtin:memory-*` и их версий (эквивалент PG 061). Прогоны не удаляются.
 */
export const DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION_V1: Migration = {
  id: DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION,
  toVersion: 7,
  description: 'Удаление встроенных шаблонов пайплайнов builtin:memory-* (ADR-160)',
  run(deps: MigrationDeps): Promise<number> {
    return migrateDropBuiltinMemoryPipelines(deps);
  },
};

/**
 * ADR-160 (Ф6/Ф11): бэкфилл `audience`/`scope` у фактов памяти (эквивалент
 * PG 062). Закрывается маркером `memory-scopes-v1`.
 */
export const MEMORY_SCOPES_MIGRATION_V1: Migration = {
  id: MEMORY_SCOPES_MIGRATION,
  toVersion: 8,
  description: 'Память: бэкфилл audience/scope у существующих фактов (ADR-160)',
  run(deps: MigrationDeps): Promise<number> {
    return migrateMemoryScopes(deps);
  },
};

/**
 * Реестр миграций, отсортированный по `toVersion` (`SCHEMA_VERSION` =
 * max `toVersion`). Порядок применения — по возрастанию версии.
 */
export const MIGRATIONS: Migration[] = [
  SESSION_SCOPE_SNAPSHOTS_MIGRATION_V1,
  MESSAGE_STREAM_V2_MIGRATION_V1,
  MESSAGE_STREAM_V2_STEP_PARTS_MIGRATION_V1,
  MESSAGE_STREAM_V2_VISIBLE_STEPS_MIGRATION_V1,
  MEMORY_NAMESPACE_RENAME_MIGRATION_V1,
  PROJECT_MEMORY_PROVIDER_MIGRATION_V1,
  DROP_BUILTIN_MEMORY_PIPELINES_MIGRATION_V1,
  MEMORY_SCOPES_MIGRATION_V1,
].sort((a, b) => a.toVersion - b.toVersion);

/** Текущая (ожидаемая кодом) версия схемы данных — max `toVersion` реестра. */
export const SCHEMA_VERSION: number = MIGRATIONS.reduce((max, m) => Math.max(max, m.toVersion), 0);

/** Путь к файлу версии схемы данных. */
function _metaPath(dataDir: string): string {
  return join(dataDir, 'meta.json');
}

/** Нормализует распарсенное значение; форма неверна — `null`. */
function _normalizeMeta(value: unknown): InstanceMeta | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.schemaVersion !== 'number' || !Number.isFinite(raw.schemaVersion)) return null;
  const migrations = Array.isArray(raw.migrations)
    ? raw.migrations.filter((id): id is string => typeof id === 'string')
    : [];
  return {
    schemaVersion: raw.schemaVersion,
    instanceVersion: typeof raw.instanceVersion === 'string' ? raw.instanceVersion : '',
    migrations,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

/**
 * Читает `{dataDir}/meta.json`. Файл отсутствует, недоступен или битый
 * (не-JSON/неверная форма) → `null` (не бросает).
 */
export async function readInstanceMeta(dataDir: string): Promise<InstanceMeta | null> {
  try {
    const data = await readFile(_metaPath(dataDir), 'utf-8');
    return _normalizeMeta(JSON.parse(data));
  } catch {
    return null;
  }
}

/** Атомарно пишет `{dataDir}/meta.json` (mkdir -p + tmp→rename, ADR-005). */
export async function writeInstanceMeta(dataDir: string, meta: InstanceMeta): Promise<void> {
  const path = _metaPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  await atomicWrite(
    (p, d) => writeFile(p, d, 'utf-8'),
    (o, n) => rename(o, n),
    path,
    JSON.stringify(meta, null, 2),
  );
}

/**
 * Проверяет совместимость каталога данных с текущей версией Synth.
 * НЕ бросает: возвращает статус (`ok`/`pending`/`too-new`),
 * текущую/ожидаемую версию и список pending-миграций.
 */
export async function checkInstanceCompatibility(dataDir: string): Promise<InstanceCompatibility> {
  const meta = await readInstanceMeta(dataDir);
  const currentVersion = meta?.schemaVersion ?? 0;
  const expectedVersion = SCHEMA_VERSION;
  const pending = MIGRATIONS.filter((m) => m.toVersion > currentVersion);
  const status: InstanceCompatibility['status'] = currentVersion > expectedVersion
    ? 'too-new'
    : pending.length > 0
      ? 'pending'
      : 'ok';
  return { status, meta, currentVersion, expectedVersion, pending };
}

/**
 * Бросает `InstanceDataTooNewError`, если `meta.schemaVersion > SCHEMA_VERSION`
 * (данные новее версии Synth). Пустой/свежий каталог — без ошибки и без записи.
 */
export async function assertInstanceDataNotTooNew(dataDir: string): Promise<void> {
  const meta = await readInstanceMeta(dataDir);
  if (meta && meta.schemaVersion > SCHEMA_VERSION) {
    throw new InstanceDataTooNewError(meta, SCHEMA_VERSION);
  }
}

/**
 * Применяет pending-миграции (ADR-092).
 *
 * `dryRun` — только строит план (`planned`), ничего не выполняет и не пишет.
 * Иначе выполняет миграции по порядку и **один раз** пишет `meta.json`:
 * `migrations` = старое ∪ применённые (без дублей, порядок применения),
 * `schemaVersion` = max применённый `toVersion`, `instanceVersion` = `SYNTH_VERSION`.
 *
 * @throws InstanceDataTooNewError если данные новее ожидаемой схемы.
 */
export async function runMigrations(opts: {
  dataDir: string;
  deps: Omit<MigrationDeps, 'dataDir'>;
  dryRun?: boolean;
  log?: (msg: string) => void;
}): Promise<{ applied: string[]; planned: string[]; updated: number }> {
  const { dataDir, deps, dryRun = false, log } = opts;

  const meta = await readInstanceMeta(dataDir);
  const currentVersion = meta?.schemaVersion ?? 0;

  if (currentVersion > SCHEMA_VERSION) {
    throw new InstanceDataTooNewError(meta ?? {
      schemaVersion: currentVersion,
      instanceVersion: '',
      migrations: [],
      updatedAt: '',
    }, SCHEMA_VERSION);
  }

  const pending = MIGRATIONS.filter((m) => m.toVersion > currentVersion);
  const planned = pending.map((m) => m.id);

  if (dryRun || pending.length === 0) {
    return { applied: [], planned, updated: 0 };
  }

  const applied: string[] = [];
  let updated = 0;
  let schemaVersion = currentVersion;

  for (const migration of pending) {
    log?.(`Применяю миграцию ${migration.id}: ${migration.description}`);
    const count = await migration.run({ ...deps, dataDir });
    updated += count;
    applied.push(migration.id);
    schemaVersion = Math.max(schemaVersion, migration.toVersion);
  }

  const merged = [...(meta?.migrations ?? [])];
  for (const id of applied) {
    if (!merged.includes(id)) merged.push(id);
  }

  await writeInstanceMeta(dataDir, {
    schemaVersion,
    instanceVersion: SYNTH_VERSION,
    migrations: merged,
    updatedAt: new Date().toISOString(),
  });

  return { applied, planned, updated };
}
