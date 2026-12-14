/**
 * ADR-160 (Ф10): **шаблоны пайплайнов плагинов**.
 *
 * Плагин объявляет свои шаблоны пайплайнов в манифесте
 * (`provides.pipelines[].definition`, id — `plugin:<name>:<id>`,
 * ADR-160 «Модель» → «Пайплайны», Q6). Ядро больше не несёт встроенных
 * шаблонов памяти (`builtin:memory-*` удалены): источник шаблонов инстанса —
 * активные плагины и их активации (`PluginHost.listActivations()`).
 *
 * ## Что делает синхронизация
 *
 * Для каждого активного плагина и каждого inline-`definition` из
 * `provides.pipelines` создаёт запись шаблона инстанса (`PipelineRecord`
 * `scope: 'instance'`, id = `provides.pipelines[].id`) и опубликованную
 * версию 1 (`{...definition, version: 1, status: 'published'}`).
 *
 * ## Идемпотентность и очистка
 *
 * - существующий шаблон **не перезаписывается** (правка шаблона в UI
 *   переживает рестарт и повторные синхронизации) — запись попадает в
 *   `skipped`;
 * - записи `scope: 'instance'` с `installedBy.pack` плагина, который больше
 *   не активен или больше не объявляет этот пайплайн, **удаляются**
 *   (`deletePipeline` порта удаляет и версии);
 * - legacy-шаблоны с провенансом `builtin` **не трогаются** — их удаляет
 *   миграция Ф11 (чужой шаг, синхронизация не делает миграцию данных).
 *
 * Ошибка чтения/записи одного шаблона не мешает остальным и **не
 * пробрасывается** — она попадает в лог (`warn`) и в `failed`.
 */
import { nowISO, pipelineSpecSchema, validatePipelineSpec } from '@itphx/synth-shared';
import type { PipelineSpec } from '@itphx/synth-shared';

import type { PluginActivationHandle } from '../plugins/activation.js';
import type {
  PipelineRecord,
  PipelineVersionRecord,
  ProjectPipelineRepository,
} from '../../storage/ports/project-pipeline-repository.js';

/** Провенанс legacy-встроенных шаблонов: удаляется миграцией Ф11, не синхронизацией. */
const LEGACY_BUILTIN_PACK = 'builtin';

/** Кто опубликовал версию шаблона плагина (системная запись сида). */
const PLUGIN_PUBLISHED_BY = 'system';

/** Зависимости синхронизации шаблонов пайплайнов плагинов. */
export interface SyncPluginPipelinesDeps {
  /** Порт спецификаций пайплайнов (ADR-096). */
  pipelines: ProjectPipelineRepository;
  /** Активные плагины — снимок `PluginHost.listActivations()`. */
  activations: readonly PluginActivationHandle[];
  /**
   * Удалять ли шаблоны неактивных плагинов (по умолчанию `true`).
   *
   * `false` — «только создание»: используется на раннем старте процесса, когда
   * хост плагинов ещё не активировал установленные плагины (`main.ts` делает
   * старт-активацию позже сборки зависимостей) — иначе синхронизация удалила бы
   * живые шаблоны до того, как плагины станут активными.
   */
  pruneInactive?: boolean;
  /** Логгер (best-effort; сообщения — только технические, без секретов). */
  logger?: {
    info?: (message: string) => void;
    warn?: (message: string) => void;
  };
}

/** Итог синхронизации шаблонов пайплайнов плагинов. */
export interface SyncPluginPipelinesResult {
  /** id созданных шаблонов. */
  created: string[];
  /** id уже существовавших/пропущенных шаблонов. */
  skipped: string[];
  /** id шаблонов, которые не удалось записать/разобрать (ошибка — в лог). */
  failed: string[];
  /** id удалённых шаблонов неактивных плагинов. */
  removed: string[];
}

/** Похоже ли значение на inline-определение пайплайна (`PipelineSpec`-форма). */
function isSpecDefinition(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Array.isArray((value as { nodes?: unknown }).nodes) &&
    Array.isArray((value as { exits?: unknown }).exits)
  );
}

/** Описание ошибки для лога. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Синхронизировать шаблоны пайплайнов инстанса с активными плагинами.
 *
 * @param deps — порт спецификаций, активации плагинов и логгер.
 * @param now — источник времени (тесты подставляют свой).
 */
export async function syncPluginPipelines(
  deps: SyncPluginPipelinesDeps,
  now: () => string = nowISO,
): Promise<SyncPluginPipelinesResult> {
  const result: SyncPluginPipelinesResult = {
    created: [],
    skipped: [],
    failed: [],
    removed: [],
  };
  const pruneInactive = deps.pruneInactive !== false;
  /** Активные плагины → id объявленных ими пайплайнов. */
  const expectedByPack = new Map<string, Set<string>>();
  /** Все id пайплайнов, объявленные активными плагинами. */
  const declaredIds = new Set<string>();

  for (const activation of deps.activations ?? []) {
    const plugin = activation?.plugin;
    if (typeof plugin !== 'string' || plugin === '') continue;
    const provides = activation.provides;
    const declared = Array.isArray(provides?.pipelines) ? provides.pipelines : [];
    for (const provide of declared) {
      if (!provide || typeof provide !== 'object') continue;
      const id = typeof provide.id === 'string' ? provide.id.trim() : '';
      if (!id) {
        deps.logger?.warn?.(
          `[pipelines] плагин «${plugin}»: provides.pipelines без id — запись пропущена`,
        );
        continue;
      }
      const packIds = expectedByPack.get(plugin) ?? new Set<string>();
      packIds.add(id);
      expectedByPack.set(plugin, packIds);
      declaredIds.add(id);

      const definition: unknown = provide.definition;
      if (definition === undefined) {
        deps.logger?.warn?.(
          `[pipelines] плагин «${plugin}»: пайплайн «${id}» без inline definition — пропущен`,
        );
        result.skipped.push(id);
        continue;
      }
      if (!isSpecDefinition(definition)) {
        // Legacy-определение ADR-100 (`steps`) не является спецификацией
        // движка — шаблоны инстанса из него не создаются (конвертация на
        // лету живёт у legacy-инстанцирования, ADR-101).
        deps.logger?.warn?.(
          `[pipelines] плагин «${plugin}»: пайплайн «${id}» — definition не является спецификацией движка (нет nodes/exits)`,
        );
        result.skipped.push(id);
        continue;
      }

      const declaredId = definition.id;
      if (typeof declaredId === 'string' && declaredId !== id) {
        deps.logger?.warn?.(
          `[pipelines] плагин «${plugin}»: id определения («${declaredId}») не совпадает с id вклада («${id}») — используется id вклада`,
        );
      }

      try {
        const existing = await deps.pipelines.getPipeline(id);
        if (existing) {
          result.skipped.push(id);
          deps.logger?.info?.(
            `[pipelines] шаблон «${id}» уже есть — не перезаписываем`,
          );
          continue;
        }

        // Серверные поля (`id`/`version`/`status`/`projectId`) проставляются
        // здесь: шаблон инстанса — не проектный пайплайн, а версия — 1.
        const candidate: Record<string, unknown> = {
          ...definition,
          id,
          version: 1,
          status: 'draft',
        };
        delete candidate.projectId;
        const parsed = pipelineSpecSchema.safeParse(candidate);
        if (!parsed.success) {
          result.failed.push(id);
          const issues = parsed.error.issues
            .map((issue) => {
              const path = issue.path.join('.');
              return path ? `${path}: ${issue.message}` : issue.message;
            })
            .join('; ');
          deps.logger?.warn?.(
            `[pipelines] плагин «${plugin}»: некорректное определение пайплайна «${id}»: ${issues}`,
          );
          continue;
        }
        const draftSpec: PipelineSpec = parsed.data;
        const validation = validatePipelineSpec(draftSpec);
        if (!validation.ok) {
          result.failed.push(id);
          deps.logger?.warn?.(
            `[pipelines] плагин «${plugin}»: пайплайн «${id}» не прошёл проверку графа: ${validation.problems.join('; ')}`,
          );
          continue;
        }

        const ts = now();
        const record: PipelineRecord = {
          id,
          scope: 'instance',
          name: draftSpec.name,
          ...(draftSpec.description ? { description: draftSpec.description } : {}),
          draft: draftSpec,
          draftVersion: 1,
          publishedVersion: 1,
          installedBy: { pack: plugin, version: activation.version },
          createdAt: ts,
          updatedAt: ts,
        };
        await deps.pipelines.savePipeline(record);
        const publishedSpec: PipelineSpec = {
          ...draftSpec,
          version: 1,
          status: 'published',
        };
        const version: PipelineVersionRecord = {
          pipelineId: id,
          version: 1,
          spec: publishedSpec,
          publishedAt: ts,
          publishedBy: PLUGIN_PUBLISHED_BY,
        };
        await deps.pipelines.saveVersion(version);

        result.created.push(id);
        deps.logger?.info?.(
          `[pipelines] создан шаблон плагина «${id}» (версия 1)`,
        );
      } catch (err) {
        result.failed.push(id);
        deps.logger?.warn?.(
          `[pipelines] не удалось синхронизировать шаблон «${id}»: ${messageOf(err)}`,
        );
      }
    }
  }

  // Очистка шаблонов неактивных плагинов (и плагинов, убравших пайплайн из
  // манифеста). Legacy `builtin` не трогаем — его удаляет миграция Ф11.
  if (pruneInactive) {
    try {
      const instanceTemplates = await deps.pipelines.listPipelines({ scope: 'instance' });
      for (const record of instanceTemplates) {
        const pack = record.installedBy?.pack;
        if (!pack) continue;
        if (pack === LEGACY_BUILTIN_PACK) continue;
        if (expectedByPack.get(pack)?.has(record.id)) continue;
        if (declaredIds.has(record.id)) continue;
        try {
          const deleted = await deps.pipelines.deletePipeline(record.id);
          if (deleted) {
            result.removed.push(record.id);
            deps.logger?.info?.(
              `[pipelines] удалён шаблон «${record.id}» неактивного плагина «${pack}»`,
            );
          }
        } catch (err) {
          result.failed.push(record.id);
          deps.logger?.warn?.(
            `[pipelines] не удалось удалить шаблон «${record.id}»: ${messageOf(err)}`,
          );
        }
      }
    } catch (err) {
      deps.logger?.warn?.(
        `[pipelines] не удалось прочитать шаблоны инстанса для очистки: ${messageOf(err)}`,
      );
    }
  }

  return result;
}
