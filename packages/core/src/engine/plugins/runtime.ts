/**
 * ADR-090, фаза Ф5б (часть 1): `PluginRuntime` — сервис времени жизни
 * плагинов инстанса: **старт-активация** установленного, список со статусом
 * активации, точечные `activate`/`deactivate` и `dispose`.
 *
 * Здесь сходятся три уже готовых куска контура расширений:
 *
 * ```text
 * plugins.lock.json (порт PluginLockRepository)   — источник истины (что установлено)
 *   ↓ дескриптор активации (installed/<name>@<version>/ + synth.pack)
 * PluginHost (resolve → integrity → semver → trust/scan → policy → import → facade)
 *   ↓ вклады плагина
 * PromptBlockRegistry / LlmFilterRegistry / ToolRegistry  — те же экземпляры,
 *                                                           что у оркестратора
 * ```
 *
 * **Старт-активация** (`activateInstalled`) — deploy-time сценарий: инстанс
 * поднимается, а установленные плагины должны заработать без ручного запроса.
 * Правила:
 * 1. `plugins.executionEnabled === false` → **no-op** (`[]`): исполнение кода
 *    выключено политикой, это ожидаемый исход, а не ошибка (ADR-090).
 * 2. Порядок — по записям lock, детерминированно по имени плагина.
 * 3. Уже активный плагин пропускается (повторная активация — осмысленный отказ
 *    `plugin.already_active`, но старт не должен «шуметь» отказами).
 * 4. Ошибка одного плагина **не мешает** остальным: каждый шаг изолирован,
 *    причина уходит в лог (`logger.warn`) и в результат.
 * 5. Метод **никогда не бросает**: старт инстанса не падает из-за плагина.
 *
 * **Манифест — из бандла, файлы — тоже.** Дескриптор несёт `files` (состав
 * каталога установки): без них шаг `integrity` не может сверить
 * `content_hash` из lock и отклонил бы **любой** плагин
 * (`plugin.integrity_unverifiable`). Состав собирается тем же обходом, что у
 * установщика (`collectBundleFiles`), — иначе хеши разошлись бы. Гейт не
 * ослабляется: `content_hash` из lock сверяется с фактическим содержимым
 * каталога (подмена/порча бандла → `plugin.integrity_mismatch`).
 *
 * Сетевых вызовов нет, конфиги из env не читаются: всё приходит зависимостями
 * (ADR-096 — раскладка и порты; ADR-023 — конфиг снаружи).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  CatalogTrustLevel,
  PackManifest,
  PackPluginMode,
  PluginAuditEntry,
  PluginLockEntry,
  PluginScanVerdict,
  PluginsConfig,
  PluginServerPolicy,
  PluginServerPolicyStatus,
} from '@itphx/synth-shared';

import type {
  PluginAuditListOptions,
  PluginAuditRepository,
} from '../../storage/ports/plugin-audit-repository.js';
import type { PluginLockRepository } from '../../storage/ports/plugin-lock-repository.js';
import type { StorageContext } from '../../storage/storage-context.js';
import type { PromptBlockRegistry } from '../context/prompt-block-registry.js';
import type { LlmFilterRegistry } from '../gateway/llm-filter-registry.js';
import type { ToolRegistry } from '../tools/registry.js';
import type {
  PluginActivationDescriptor,
  PluginActivationResult,
  PluginDeactivationResult,
  PluginEmbedFn,
  PluginLoader,
  PluginLogger,
  PluginMemoryTelemetryFn,
  PluginScanHook,
  PluginSettingsReader,
} from './activation.js';
import { createInlinePluginLoader, DEFAULT_PLUGIN_ENTRY } from './inline-loader.js';
import { FilePluginApprovalStore } from './approval.js';
import type { PluginApprovalStore } from './approval.js';
import { collectBundleFiles, PluginInstaller } from './installer.js';
import { computePluginContentHash } from './integrity.js';
import { listDeployPlugins } from './deploy.js';
import type { PluginDeployScanEntry } from './deploy.js';
import type { PluginLayout } from './layout.js';
import { pluginInstalledDir } from './layout.js';
import { PluginHost } from './plugin-host.js';
import type { InstanceEventPublisherLike } from '../../events/memory-events.js';
import type { MemorySecretPolicy } from './scoped-memory.js';
import type { PluginSecretsConfig } from './secrets-service.js';
import { createPluginSettingsReader, readPluginEnabled, writePluginEnabled, writePluginSettings } from './settings.js';

/** Имя файла манифеста (`synth.pack`, ADR-086 §5). */
const MANIFEST_FILE = 'synth.pack';

/** Актор по умолчанию для операций времени жизни (аудит). */
const DEFAULT_ACTOR = 'system';

/** Итог deploy-установки при старте (`installDeployPlugins`, Ф5в). */
export interface PluginDeployInstallResult {
  /** Установленные (или переустановленные) плагины. */
  installed: string[];
  /** Пропущенные: та же версия и тот же content-hash, что в lock. */
  skipped: string[];
  /** Не установленные: `reason` — код отказа (`plugin.*`) или причина сбоя. */
  failed: Array<{ name: string; reason: string }>;
  /**
   * Снятые устаревшие deploy-записи: плагин был поставлен развёртыванием
   * (`source: 'deploy'`), но его бандла больше нет в `plugins.deployDir`
   * (переименование/снятие плагина в образе, ADR-160: `synth-plugin-memory` →
   * `synth-memory`). Снимаются из lock и деактивируются — иначе старый бандл
   * продолжал бы активироваться на каждом старте.
   */
  removed: string[];
}

/** Зависимости `PluginRuntime`. */
export interface PluginRuntimeDeps {
  /** Раскладка слоя плагинов (`<home>/plugin` или `{dataDir}/plugin`). */
  layout: PluginLayout;
  /** Эффективная конфигурация слоя плагинов (runtime > config > defaults). */
  config: PluginsConfig;
  /** Версия host-приложения (Synth) — сверяется с `host` манифеста. */
  hostVersion: string;
  /** Порт журнала аудита плагинов (ADR-096). */
  audit: PluginAuditRepository;
  /** Порт lock-файла плагинов (`plugins.lock.json`) — источник истины. */
  lock: PluginLockRepository;
  /** **Тот же** экземпляр, что у композера/оркестратора (точка `promptBlocks`). */
  promptBlocks: PromptBlockRegistry;
  /** **Тот же** экземпляр, что у gateway (`orchestrator.getLlmFilters()`). */
  llmFilters: LlmFilterRegistry;
  /** **Тот же** экземпляр, что у оркестратора и permission-слоя (точка `tools`). */
  tools: ToolRegistry;
  /**
   * Порты памяти инстанса (PROP-047 §2.1, предпосылка A) — фасад отдаёт
   * плагину **scoped-доступ** (namespace `plugin:<имя плагина>` навязывает
   * хост, `engine/plugins/scoped-memory.ts`).
   *
   * Не заданы — сервис памяти плагину недоступен (`facade.memory` не задан).
   */
  memory?: Pick<StorageContext, 'memoryFacts' | 'memoryIndexes'>;
  /**
   * ADR-090 (WP-F): сервис эмбеддингов фасада (`facade.embed`).
   *
   * Инъекция из сборки приложения (`server/app/deps.ts`/`backend/app/deps.ts`):
   * провайдер оборачивается в `GatewayProvider` (инвариант 3, ADR-036).
   * Не задана — `facade.embed` есть, но бросает `plugin.embed_unavailable`.
   */
  embed?: PluginEmbedFn;
  /**
   * ADR-090 (WP-F): ридер настроек плагина (`facade.getSettings`).
   *
   * Не задан — берётся файловый ридер `plugins.json` из раскладки слоя
   * плагинов (`layout.settingsPath`).
   */
  settings?: PluginSettingsReader;
  /** Загрузчик кода плагина (по умолчанию — `inline`: `createInlinePluginLoader`). */
  loader?: PluginLoader;
  /**
   * Ф4б-2: загрузчики по транспорту. Хост сам выбирает транспорт по
   * `manifest.mode` (`inline`/`remote`/`both`): `inline` — код в процессе core,
   * `remote` — отдельный процесс на loopback (`PluginProcessManager`).
   */
  loaders?: { inline?: PluginLoader; remote?: PluginLoader };
  /**
   * Ф4б-2: менеджер процессов удалённых плагинов — его `stopAll()` вызывается
   * при `dispose()` (остановка инстанса): процессы не должны остаться висеть.
   */
  processManager?: { stopAll(): Promise<void> };
  /** Скан/проверка доверия (не задан — встроенный сканер `engine/plugins/scan/`). */
  scan?: PluginScanHook;
  /**
   * ADR-090 п. 9: хранилище подтверждений установки (content-hash, срок 24 ч).
   *
   * Не задано — файловое хранилище в корне раскладки слоя плагинов
   * (`<home>/plugin/plugin-approvals.json` или `{dataDir}/plugin/…`).
   *
   * **Тот же** экземпляр получают хост (проверка подтверждения на активации)
   * и установщик (выдача/проверка подтверждения при установке) — хранилище
   * на инстанс одно.
   */
  approvals?: PluginApprovalStore;
  /**
   * Ф7 (ADR-090): резолвер серверной политики плагинов в гибридном режиме.
   *
   * `undefined` — сервер недоступен/политика неизвестна: плагины
   * работают в режиме cooperative и помечаются «не проверен сервером».
   * `null` (или резолвер не задан) — политика не применима (standalone/
   * managed): поле `serverPolicy` в `list()` не отдаётся.
   * Политика `allowlist` без плагина в списке → активация отклоняется
   * (`plugin.hybrid_not_allowed`).
   */
  serverPolicy?: () =>
    | PluginServerPolicy
    | undefined
    | null
    | Promise<PluginServerPolicy | undefined | null>;
  /**
   * ADR-107: телеметрия recall/search-запросов памяти.
   *
   * Инъекция из сборки приложения (`server/app/deps.ts`/`backend/app/deps.ts`):
   * запись метрик `synth_memory_recall_*`. Хост отдаёт плагину только
   * счётчик (вид/исход/число фрагментов/длительность).
   *
   * Не задана — `facade.memoryTelemetry` не задаётся (плагин детектит
   * наличие фичи и работает без телеметрии).
   */
  memoryTelemetry?: PluginMemoryTelemetryFn;
  /**
   * ADR-107 / инвариант 27: шина инстанса для события `memory.updated`.
   *
   * Инъекция из сборки приложения (`server/app/deps.ts`/`backend/app/deps.ts`):
   * мутация памяти плагином (факт/индекс) публикует событие в инстансный канал,
   * чтобы раздел «Память» перечитывал данные без перезагрузки страницы.
   *
   * Не задана — публикации нет (тесты, сторонние потребители).
   */
  memoryEvents?: InstanceEventPublisherLike;
  /** ADR-160 Ф7 (S13 п4): политика секретов при записи факта плагина. */
  memorySecretPolicy?: MemorySecretPolicy;
  /** ADR-160 Ф7 (S13 п1): конфиг сервиса секретов фасада (`facade.secrets`). */
  secrets?: PluginSecretsConfig;
  /** Логгер (по умолчанию — `console.warn` с префиксом `[plugin-runtime]`). */
  logger?: PluginLogger;
  /** Инъекция часов — для детерминированных тестов (ISO-8601). */
  now?: () => string;
}

/**
 * Запись установленного плагина вместе со статусом активации
 * (для API/UI и диагностики).
 */
export interface PluginRuntimeEntry {
  /** Имя плагина. */
  name: string;
  /** Установленная версия. */
  version: string;
  /** Источник установки (`local`/`npm`/`catalog`/`builtin`/…). */
  source: string;
  /** Фактический уровень доверия (из lock). */
  trustLevel: CatalogTrustLevel;
  /** Вердикт последнего скана (из lock). */
  scanVerdict: PluginScanVerdict;
  /** Content-hash бандла (из lock). */
  contentHash: string;
  /** Точка входа бандла (из lock, если записана). */
  entry?: string;
  /** Время установки (ISO-8601, из lock). */
  installedAt: string;
  /** Время последней записи lock (ISO-8601). */
  updatedAt: string;
  /** Плагин активен в этом процессе? */
  active: boolean;
  /** Режим из активации (`inline`/`remote`/`both`), если активен. */
  mode?: PackPluginMode;
  /**
   * Ф7 (ADR-090): статус проверки сервером (только гибрид).
   *
   * `allowed` — сервер подтвердил (политика `off` или плагин в allow-list);
   * `denied` — сервер запретил; `unverified` — сервер недоступен или политика
   * неизвестна (cooperative: плагин работает, но сервер его не подтвердил).
   * Поле **отсутствует**, когда серверная политика не применима (standalone
   * без гибрид-подключения, managed).
   */
  serverPolicy?: PluginServerPolicyStatus;
}

/**
 * Сервис времени жизни плагинов инстанса (Ф5б-1).
 *
 * Держит единственные на инстанс `PluginHost` и `PluginInstaller` (установщик
 * получает хост — иначе `uninstall` не деактивировал бы плагин, а
 * `installFromDirectory({ activate: true })` не активировал). HTTP API/CLI —
 * Ф5б-2/Ф5б-3: они работают через эти же два объекта.
 */
export class PluginRuntime {
  /** Загрузчик плагинов (пайплайн активации, реестр активаций, аудит). */
  readonly host: PluginHost;
  /** Сервис установки/подтверждения/снятия (с тем же хостом). */
  readonly installer: PluginInstaller;
  /**
   * Раскладка слоя плагинов (`installed/`/`quarantine/`/lock) — нужна HTTP API
   * для чтения манифеста и `PLUGIN_INTEGRITY.json` каталога установки (Ф5б-2).
   */
  readonly layout: PluginLayout;
  /**
   * Эффективная конфигурация слоя, с которой собран этот рантайм (на старте
   * процесса). API настроек отдаёт её как `running` (применение — рестартом).
   */
  readonly config: PluginsConfig;

  private readonly _lock: PluginLockRepository;
  private readonly _logger: PluginLogger;
  /**
   * Порт журнала аудита плагинов (ADR-096) — тот же, что пишут хост и
   * установщик: чтение журнала отдаёт ровно те события, которые видны в
   * UI/CLI (ADR-090).
   */
  private readonly _audit: PluginAuditRepository;
  /** Менеджер процессов удалённых плагинов (Ф4б-2) — гасится в `dispose`. */
  private readonly _processManager: PluginRuntimeDeps['processManager'];
  /** Ридер настроек плагина (`facade.getSettings` и API настроек, ADR-160 Ф5). */
  private readonly _settings: PluginSettingsReader;

  constructor(deps: PluginRuntimeDeps) {
    this.layout = deps.layout;
    this.config = deps.config;
    this._lock = deps.lock;
    this._audit = deps.audit;
    this._processManager = deps.processManager;
    // ADR-090 (WP-F): настройки своего плагина — файл `plugins.json` в
    // раскладке слоя плагинов (по умолчанию); ридер читает снимок на
    // каждый вызов, поэтому изменения видны без рестарта.
    this._settings = deps.settings ?? createPluginSettingsReader({ path: deps.layout.settingsPath });
    this._logger = deps.logger ?? {
      warn: (message: string) => {
        console.warn(`[plugin-runtime] ${message}`);
      },
    };

    // ADR-090 п. 9: подтверждения установки — **одно** хранилище на инстанс:
    // хост проверяет его на активации, установщик выдаёт и проверяет при
    // установке (content-hash, срок 24 ч, персистентно).
    const approvals =
      deps.approvals ?? new FilePluginApprovalStore({ path: deps.layout.approvalsPath });

    this.host = new PluginHost({
      ...(deps.loaders ? { loaders: deps.loaders } : {}),
      audit: deps.audit,
      config: deps.config,
      hostVersion: deps.hostVersion,
      loader: deps.loader ?? createInlinePluginLoader(),
      promptBlocks: deps.promptBlocks,
      llmFilters: deps.llmFilters,
      tools: deps.tools,
      // PROP-047 §2.1: порты памяти — фасад отдаёт плагину scoped-обёртку
      // (namespace навязывает хост). Портов нет — сервис памяти недоступен.
      ...(deps.memory
        ? {
            memory: {
              facts: deps.memory.memoryFacts,
              indexes: deps.memory.memoryIndexes,
            },
          }
        : {}),
      // ADR-090 (WP-F): сервис эмбеддингов фасада (инъекция из сборки).
      ...(deps.embed ? { embed: deps.embed } : {}),
      // ADR-090 (WP-F): настройки своего плагина — файл `plugins.json` в
      // раскладке слоя плагинов (по умолчанию); ридер читает снимок на
      // каждый вызов, поэтому изменения видны без рестарта.
      settings: this._settings,
      // ADR-090 п. 9: подтверждение установки учитывается и на активации
      // (шаг trust) — тот же экземпляр, что у установщика.
      approvals,
      ...(deps.scan ? { scan: deps.scan } : {}),
      ...(deps.serverPolicy ? { serverPolicy: deps.serverPolicy } : {}),
      // ADR-107: телеметрия recall/search-запросов памяти (ADR-107).
      // ADR-107: телеметрия recall/search-запросов памяти (`synth_memory_recall_*`).
      ...(deps.memoryTelemetry ? { memoryTelemetry: deps.memoryTelemetry } : {}),
      // Инвариант 27: мутации памяти плагином публикуют `memory.updated`
      // (chokepoint — scoped-обёртка портов, `engine/plugins/scoped-memory.ts`).
      ...(deps.memoryEvents ? { memoryEvents: deps.memoryEvents } : {}),
      // ADR-160 Ф7: секреты фасада и политика секретов при записи факта.
      ...(deps.memorySecretPolicy ? { memorySecretPolicy: deps.memorySecretPolicy } : {}),
      ...(deps.secrets ? { secrets: deps.secrets } : {}),
      logger: this._logger,
    });
    this.installer = new PluginInstaller({
      layout: deps.layout,
      lock: deps.lock,
      audit: deps.audit,
      config: deps.config,
      // Та же версия Synth, что у хоста: семвер-гейт установки и активации
      // должен судить одинаково (иначе «установилось, но не активируется»).
      hostVersion: deps.hostVersion,
      // Тот же хост: `uninstall` деактивирует, `installFromDirectory({activate})`
      // активирует — иначе установщик и рантайм разошлись бы по реестру активаций.
      host: this.host,
      // ADR-090 п. 9: подтверждения установки — файл в корне раскладки слоя
      // плагинов (`<home>/plugin/plugin-approvals.json` или
      // `{dataDir}/plugin/plugin-approvals.json`): привязка к content-hash и
      // срок 24 ч, персистентно (переживает рестарт процесса). Тот же
      // экземпляр, что у хоста (проверка подтверждения на активации).
      approvals,
      ...(deps.scan ? { scan: deps.scan } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      logger: this._logger,
    });
  }

  // ── Старт-активация ─────────────────────────────────────────────────

  /**
   * Активировать всё установленное (deploy-time старт инстанса).
   *
   * Не бросает: сбой чтения lock или отдельного плагина логируется и
   * отражается в результате (`outcome: 'rejected'`), остальные плагины
   * активируются. Пустой массив — исполнение кода выключено
   * (`plugins.executionEnabled=false`) либо нечего активировать.
   */
  async activateInstalled(opts: { actor?: string } = {}): Promise<PluginActivationResult[]> {
    // Исполнение кода выключено политикой — ожидаемый no-op, не ошибка.
    if (!this.config.executionEnabled) return [];

    const actor = opts.actor ?? 'startup';
    let entries: PluginLockEntry[];
    try {
      entries = await this._installedEntries();
    } catch (err) {
      this._logger.warn(
        `не удалось прочитать lock-файл плагинов — старт-активация пропущена: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return [];
    }

    const results: PluginActivationResult[] = [];
    for (const entry of entries) {
      // Уже активен (повторный вызов/активация из API до старта) — не трогаем.
      if (this.host.isActive(entry.name)) continue;
      // ADR-090: выключен владельцем (`plugins.json`, `enabled: false`) —
      // на старте не активируется. Флага нет/файл отсутствует — включён.
      if (!this._isEnabled(entry.name)) continue;
      results.push(await this._activateEntrySafe(entry, actor));
    }
    return results;
  }

  // ── Установка deploy-плагинов (Ф5в) ────────────────────────────────

  /**
   * Установить бандлы из deploy-каталога (`plugins.deployDir`) — образ/PVC.
   *
   * Запускается **при старте** инстанса (managed и standalone) до
   * {@link activateInstalled}: сначала плагины ставятся (гейты те же, что у
   * ручной установки), затем активируются из lock.
   *
   * Правила:
   * 1. Каталог не задан (`deployDir` пуст) → no-op: пустой результат. Это
   *    штатный случай standalone и образов без плагинов.
   * 2. Установка — **без активации**: активация отдельным шагом, чтобы
   *    `plugins.executionEnabled` оставался единственным переключателем
   *    исполнения кода.
   * 3. Идемпотентность: та же версия и тот же `content_hash`, что в lock →
   *    `skipped` (каталог не перезаписывается).
   * 4. Ошибка одного бандла (манифест, trust-floor, скан, раскладка) **не
   *    ломает старт**: запись в `failed` + `logger.warn`; остальные ставятся.
   * 5. Доверие — `plugins.deployTrust` (образ — доверенный источник кода, но
   *    политика инстанса важнее: ниже `trustFloor` — штатный отказ
   *    `plugin.trust_below_floor`). Скан и install-policy — **те же**, что у
   *    ручной установки: образ не повод отключать проверку содержимого.
   *
   * Метод **никогда не бросает**.
   */
  async installDeployPlugins(
    opts: { actor?: string } = {},
  ): Promise<PluginDeployInstallResult> {
    const result: PluginDeployInstallResult = { installed: [], skipped: [], failed: [], removed: [] };
    const deployDir = (this.config.deployDir ?? '').trim();
    if (!deployDir) return result;

    const actor = opts.actor ?? 'startup';
    let entries: PluginDeployScanEntry[];
    try {
      entries = await listDeployPlugins(deployDir, { logger: this._logger });
    } catch (err) {
      this._logger.warn(
        `не удалось прочитать каталог deploy-плагинов «${deployDir}» — установка пропущена: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return result;
    }

    for (const entry of entries) {
      try {
        // Сверка с lock до установки: тот же бандл не переустанавливаем.
        // Лок — запись БД, раскладка бандла — файлы на томе данных: расхождение
        // (запись есть, каталога установки нет) обязано лечиться переустановкой,
        // иначе активация падает `plugin.manifest_invalid` и плагина в инстансе
        // нет (каталог потерян/том пересоздан/данные восстановлены из бэкапа).
        const existing = await this._lock.get(entry.name);
        if (existing) {
          const { files } = await collectBundleFiles(entry.dir);
          const contentHash = computePluginContentHash(files);
          const installedManifest =
            existing.version === entry.version && existing.content_hash === contentHash
              ? await this._readManifest(
                  pluginInstalledDir(this.layout, entry.name, entry.version),
                )
              : null;
          if (installedManifest) {
            result.skipped.push(entry.name);
            continue;
          }
          if (existing.version === entry.version && existing.content_hash === contentHash) {
            this._logger.warn(
              `deploy-плагин «${entry.name}@${entry.version}»: запись lock есть, но каталога ` +
                'установки (synth.pack) нет — бандл переустанавливается из deployDir.',
            );
          }
        }

        const outcome = await this.installer.installFromDirectory({
          dir: entry.dir,
          // Доверие deploy-бандлов задаёт конфиг инстанса; манифест его не
          // повышает (trust-floor проверяется установщиком до install-policy).
          trustLevel: this.config.deployTrust,
          source: 'deploy',
          identifier: entry.dir,
          installKind: 'deploy',
          actor,
        });

        if (outcome.outcome === 'installed') {
          result.installed.push(outcome.name);
          continue;
        }
        if (outcome.outcome === 'approval_required') {
          this._logger.warn(
            `deploy-плагин «${entry.name}@${entry.version}» требует подтверждения ` +
              '(install-policy ask) — бандл оставлен в карантине, установка при старте не выполнена.',
          );
          result.failed.push({ name: entry.name, reason: 'plugin.approval_required' });
          continue;
        }
        this._logger.warn(
          `deploy-плагин «${entry.name}@${entry.version}» не установлен: ` +
            `${outcome.reason} — ${outcome.message}`,
        );
        result.failed.push({ name: entry.name, reason: outcome.reason });
      } catch (err) {
        this._logger.warn(
          `deploy-плагин «${entry.name}@${entry.version}» не установлен: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
        // Бандл не читается/не раскладывается — «источник недоступен».
        result.failed.push({ name: entry.name, reason: 'plugin.source_unavailable' });
      }
    }

    // ADR-160: снять устаревшие deploy-записи — бандла плагина больше нет в
    // deployDir (его переименовали или убрали из образа). Раньше такие записи
    // оставались в lock и продолжали активироваться на каждом старте рядом с
    // новым плагином (старый `synth-plugin-memory` рядом с `synth-memory`).
    // Пользовательские плагины (`source !== 'deploy'`) не трогаем.
    const present = new Set(entries.map((entry) => entry.name));
    let locked: Awaited<ReturnType<PluginLockRepository['list']>> = [];
    try {
      locked = await this._lock.list();
    } catch (err) {
      this._logger.warn(
        `не удалось прочитать lock плагинов для чистки устаревших deploy-записей: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    for (const lockedEntry of locked) {
      if (lockedEntry.source !== 'deploy' || present.has(lockedEntry.name)) continue;
      try {
        const outcome = await this.installer.uninstall(lockedEntry.name, {
          actor,
          // Внутренняя операция развёртывания: `managedReadonly` защищает от
          // ручного снятия через API/CLI, а не от синхронизации с образом.
          internal: true,
        });
        if (outcome.removed) {
          result.removed.push(lockedEntry.name);
          this._logger.warn(
            `deploy-плагин «${lockedEntry.name}@${lockedEntry.version}» исчез из deployDir — ` +
              'запись lock снята, плагин деактивирован.',
          );
        }
      } catch (err) {
        this._logger.warn(
          `не удалось снять устаревший deploy-плагин «${lockedEntry.name}»: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return result;
  }

  // ── Список/точечные операции ────────────────────────────────────────

  /**
   * Установленные плагины + статус активации (детерминированный порядок по
   * имени). Карантин сюда не входит: он не установлен (lock не пишется).
   */
  async list(): Promise<PluginRuntimeEntry[]> {
    const entries = await this._installedEntries();
    const result: PluginRuntimeEntry[] = [];
    for (const entry of entries) {
      const activation = this.host.getActivation(entry.name);
      // Ф7: статус проверки сервером (только гибрид; `null` — политика не
      // применима, поле в запись не включаем).
      const serverPolicy = await this.host.serverPolicyStatus(entry.name);
      result.push({
        name: entry.name,
        version: entry.version,
        source: entry.source,
        trustLevel: entry.trust_level,
        scanVerdict: entry.scan_verdict,
        contentHash: entry.content_hash,
        ...(entry.entry ? { entry: entry.entry } : {}),
        installedAt: entry.installed_at,
        updatedAt: entry.updated_at,
        active: activation !== undefined,
        ...(activation?.mode ? { mode: activation.mode } : {}),
        ...(serverPolicy !== null ? { serverPolicy } : {}),
      });
    }
    return result;
  }

  /**
   * Активировать установленный плагин по имени.
   *
   * Нет lock-записи — осмысленный отказ `plugin.not_found` (не исключение):
   * «активировать нечего» — штатный ответ API/CLI.
   */
  async activate(name: string, opts: { actor?: string } = {}): Promise<PluginActivationResult> {
    const entry = await this._lock.get(name);
    if (!entry) {
      return {
        outcome: 'rejected',
        plugin: name,
        version: '',
        step: 'resolve',
        reason: 'plugin.not_found',
        message: `Плагин «${name}» не установлен (нет записи в plugins.lock.json) — активировать нечего.`,
      };
    }
    const result = await this._activateEntrySafe(entry, opts.actor ?? DEFAULT_ACTOR);
    // Явное включение = решение владельца: флаг `enabled` в `plugins.json`
    // сохраняется, иначе после рестарта плагин остался бы выключенным.
    if (result.outcome === 'activated') await this._saveEnabled(name, true);
    return result;
  }

  /**
   * Деактивировать плагин (обратная прокрутка disposers, аудит).
   *
   * Успешная деактивация — решение владельца «выключен»: флаг `enabled: false`
   * сохраняется в `plugins.json`, и старт-активация плагин пропускает.
   * Внутренние деактивации (обновление/откат/снятие/`dispose`) идут мимо этого
   * метода (`host.deactivate`) и флаг не меняют.
   */
  async deactivate(name: string, opts: { actor?: string } = {}): Promise<PluginDeactivationResult> {
    const result = await this.host.deactivate(name, { actor: opts.actor ?? DEFAULT_ACTOR });
    if (result.outcome === 'ok') await this._saveEnabled(name, false);
    return result;
  }

  /**
   * Запись в журнал аудита плагинов: выдача server-scoped токена (Ф7,
   * Уровень 2). Действие `token`; секрет токена не пишется (инвариант 13).
   */
  async recordTokenIssued(input: {
    plugin: string;
    version?: string;
    actor?: string;
  }): Promise<void> {
    await this.host.recordTokenIssued(input);
  }

  /**
   * Прочитать сохранённые настройки плагина (ADR-160 Ф5): снимок записи
   * плагина в `plugins.json` (тем же ридером, что видит `facade.getSettings`).
   */
  readSettings(plugin: string): Record<string, unknown> {
    return this._settings(plugin);
  }

  /**
   * Записать настройки плагина в `plugins.json` (ADR-160 Ф5): атомарная
   * read-modify-write запись (tmp → rename, ADR-005). Возвращает записанный
   * объект настроек.
   */
  async writeSettings(
    plugin: string,
    settings: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return writePluginSettings({ path: this.layout.settingsPath, plugin, settings });
  }

  /**
   * Запись в журнал аудита плагинов: изменение настроек плагина (ADR-160 Ф5,
   * действие `settings`). Значения настроек не пишутся (инвариант 13).
   */
  async recordSettingsUpdated(input: {
    plugin: string;
    version?: string;
    actor?: string;
  }): Promise<void> {
    await this.host.recordSettingsUpdated(input);
  }

  /**
   * Чтение журнала аудита плагинов (ADR-090): append-only журнал, записи
   * «свежие первыми» (новые → старые).
   *
   * Фильтры и `limit` — как у порта `PluginAuditRepository` (`plugin`/
   * `action`/`outcome`, последние N). Чтение **не** создаёт записей: это
   * просмотр, а не действие над плагином.
   */
  async listAudit(opts: PluginAuditListOptions = {}): Promise<PluginAuditEntry[]> {
    return this._audit.list(opts);
  }

  /**
   * Деактивировать всё (обратный порядок активации) — остановка инстанса и
   * тесты. Ошибка одного плагина не мешает остальным и не бросается наружу.
   */
  async dispose(): Promise<void> {
    const active = [...this.host.listActivations()].reverse();
    for (const handle of active) {
      try {
        await this.host.deactivate(handle.plugin, { actor: 'shutdown' });
      } catch (err) {
        this._logger.warn(
          `не удалось деактивировать плагин «${handle.plugin}»: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  // ── Вспомогательное ────────────────────────────────────────────────

  /** Записи lock в детерминированном порядке (по имени плагина). */
  private async _installedEntries(): Promise<PluginLockEntry[]> {
    const entries = await this._lock.list();
    return [...entries].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Включён ли плагин владельцем (`plugins.json`, поле `enabled`).
   *
   * Отсутствие файла/записи/поля — включён (новый установленный плагин).
   */
  private _isEnabled(name: string): boolean {
    return readPluginEnabled({ path: this.layout.settingsPath, plugin: name });
  }

  /**
   * Сохранить флаг `enabled` плагина в `plugins.json` (ADR-090).
   * Best-effort: сбой записи — предупреждение в лог, состояние хоста уже изменено.
   */
  private async _saveEnabled(name: string, enabled: boolean): Promise<void> {
    try {
      await writePluginEnabled({ path: this.layout.settingsPath, plugin: name, enabled });
    } catch (err) {
      this._logger.warn(
        `не удалось сохранить флаг enabled плагина «${name}» в plugins.json: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Активировать запись lock; любое исключение (fs/импорт/порт) превращается в
   * отказ `plugin.loader_unavailable` и предупреждение в лог — старт цел.
   */
  private async _activateEntrySafe(
    entry: PluginLockEntry,
    actor: string,
  ): Promise<PluginActivationResult> {
    try {
      return await this._activateEntry(entry, actor);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this._logger.warn(
        `активация плагина «${entry.name}@${entry.version}» завершилась ошибкой: ${message}`,
      );
      return {
        outcome: 'rejected',
        plugin: entry.name,
        version: entry.version,
        step: 'import',
        reason: 'plugin.loader_unavailable',
        message: `Активация плагина «${entry.name}» завершилась ошибкой: ${message}`,
      };
    }
  }

  /**
   * Дескриптор активации из записи lock + активация через `PluginHost`.
   *
   * `installKind: 'deploy'` — плагин лежит в инстансе (образ/PVC), а не
   * ставится во время работы, поэтому `plugins.runtimeInstall=deny` его не
   * блокирует (это политика runtime-установок).
   */
  private async _activateEntry(
    entry: PluginLockEntry,
    actor: string,
  ): Promise<PluginActivationResult> {
    const rootDir = pluginInstalledDir(this.layout, entry.name, entry.version);
    const manifest = await this._readManifest(rootDir);
    if (!manifest) {
      // Манифеста нет/он битый: дескриптор не собрать (манифест — обязательное
      // поле), отказ штатный и с тем же кодом, что у гейта resolve хоста.
      this._logger.warn(
        `плагин «${entry.name}@${entry.version}»: манифест «${MANIFEST_FILE}» в каталоге ` +
          'установки не читается — активация отклонена (plugin.manifest_invalid).',
      );
      return {
        outcome: 'rejected',
        plugin: entry.name,
        version: entry.version,
        step: 'resolve',
        reason: 'plugin.manifest_invalid',
        message:
          `В каталоге установки плагина «${entry.name}@${entry.version}» нет читаемого ` +
          `манифеста «${MANIFEST_FILE}» — активация отклонена.`,
      };
    }

    // Файлы бандла — обязательны для шага integrity: ожидаемый content-hash из
    // lock сверяется с фактическим содержимым каталога (подмена → mismatch).
    const { files } = await collectBundleFiles(rootDir);

    const descriptor: PluginActivationDescriptor = {
      name: entry.name,
      version: entry.version,
      manifest,
      files,
      rootDir,
      entry: entry.entry ?? DEFAULT_PLUGIN_ENTRY,
      // Ф4б-2: режим `remote` — хост поднимает отдельный процесс плагина;
      // точка входа сервера приходит из lock (`dist/server.js`).
      ...(entry.remote_entry ? { remoteEntry: entry.remote_entry } : {}),
      contentHash: entry.content_hash,
      trustLevel: entry.trust_level,
      installKind: 'deploy',
      source: entry.source,
      actor,
    };
    return this.host.activate(descriptor, { actor });
  }

  /**
   * Прочитать `synth.pack` каталога установки (`null` — нет/не JSON/не объект).
   *
   * Содержательная валидация манифеста остаётся за `PluginHost` (шаг `resolve`
   * и семвер-гейт): здесь только «есть ли из чего собрать дескриптор».
   */
  private async _readManifest(rootDir: string): Promise<PackManifest | null> {
    let text: string;
    try {
      text = await readFile(join(rootDir, MANIFEST_FILE), 'utf8');
    } catch {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    return raw as PackManifest;
  }
}
