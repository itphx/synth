/**
 * ADR-090: загрузчик удалённых плагинов (Ф4б-1).
 *
 * Шаг `import` пайплайна `PluginHost` для `mode: 'remote' | 'both'`: вместо
 * `import()` бандла загрузчик подключается к уже запущенному процессу плагина
 * (`descriptor.remote.url`) и регистрирует **прокси-провайдеры** точек
 * `promptBlocks`/`llmFilters`/`tools` через wire-протокол
 * (`RemotePluginClient`).
 *
 * **Точка `tools`** (Ф4б-3): тул из `points.tools[]` регистрируется в общем
 * `ToolRegistry` под namespace-именем `plugin_<ns>_<tool>` (имя составляет
 * хост, как у inline-тулов). `execute` уходит в `POST /invoke` с
 * `input: { parameters, context }`; ответ — `{ content, isError? }` (как у
 * MCP-инструментов). `isError: true` — это **ошибка тула**, а не хоста:
 * контент возвращается как есть. Сетевой сбой/таймаут — бросок (деградацию
 * обеспечивает вызывающий). Схему для модели берём **из протокола**
 * (`jsonSchema`) и не выдумываем: локальная zod-схема — «проницаемая»
 * (валидирует удалённая сторона).
 *
 * **Runtime-контур (PROP-138, Ф2).** Плагин, объявивший протокол **v2**,
 * получает `ctx.runtime` по проводу: на время вызова точки `tools` хост
 * регистрирует invocation (поверхность исполнения сессии — `ctx.runtime`,
 * собранный ядром через `createPluginRuntime`) и передаёт плагину его id в
 * `context.invocationId`. Плагин ходит с этим id в `POST /runtime/*`
 * (host-side прокси) и получает команды/файлы **в контуре исполнителя
 * сессии**. Плагин v1 (протокол v1) runtime по проводу не получает —
 * поведение прежнее.
 *
 * **Управление процессом** (Ф4б-2): загрузчик получает опциональный
 * `processManager`. Если `descriptor.remote` (адрес+токен) задан — транспорт
 * работает с уже запущенным процессом (внешний/тестовый сценарий) и процесс
 * не останавливает. Иначе процесс поднимается менеджером из `rootDir` +
 * `remoteEntry` (`dist/server.js`) и останавливается disposer'ом при
 * деактивации плагина; сбой активации после запуска процесс тоже гасит.
 * Без менеджера и без `remote` — отказ (fail-closed), а не «работаем без
 * плагина».
 *
 * **Границы волны.** Точки `promptBlocks`, `llmFilters`, `tools` покрыты
 * протоколом (Ф4б-3); серверная сторона (`PluginServerFactory`) и менеджер
 * процесса — Ф4б-2. Плагин в режиме `remote`, объявивший в манифесте
 * `provides.tools`, обязан объявить те же локальные имена в `points.tools[]`:
 * иначе сверка `provides` отклонит активацию (`plugin.provides_mismatch`) —
 * ожидаемое поведение (несогласованная сборка).
 *
 * **Ошибки.** Сбой `capabilities()` (сеть, 401, чужая версия протокола) —
 * `PluginLoadError('plugin.loader_unavailable')`: активация отклоняется.
 * Ошибки **при вызове** точки (`load`/`inspect`/`execute`) пробрасываются как
 * есть — композер деградирует блок, gateway применяет `failMode` фильтра,
 * вызывающий тула деградирует сам.
 */
import {
  PLUGIN_PROTOCOL_MAX_PROMPT_BLOCK_CHARS,
  isLlmFilterVerdictKind,
  isPluginPromptBlockStatus,
  pluginProtocolSupportsRuntime,
} from '@itphx/synth-shared';
import type {
  LlmFilterVerdict,
  PromptBlockContent,
  ToolResult,
} from '@itphx/synth-shared';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import { PluginLoadError } from '../activation.js';
import type {
  PluginActivationDescriptor,
  PluginLoader,
  PluginLogger,
  PluginModule,
} from '../activation.js';
import { RemotePluginClient, type RemotePluginFetch } from './client.js';
import type { PluginProcessManager, RemotePluginProcess } from './process.js';
import type { PluginRuntimeEndpoint } from './runtime-proxy.js';

/** Опции загрузчика `out-of-process`. */
export interface RemotePluginLoaderOptions {
  /** Таймаут одного вызова протокола, мс (по умолчанию 5 000; client). */
  timeoutMs?: number;
  /** Инъекция fetch — тесты (по умолчанию глобальный `fetch`). */
  fetch?: RemotePluginFetch;
  /**
   * Менеджер процессов плагинов (Ф4б-2).
   *
   * Задан — загрузчик сам поднимает процесс из `descriptor.rootDir` +
   * `descriptor.remoteEntry`, если в дескрипторе нет готового `remote`
   * (адрес+токен). Не задан — транспорт принимает только **уже запущенный**
   * процесс (`descriptor.remote`), иначе отказ (fail-closed).
   */
  processManager?: PluginProcessManager;
  /** Логгер (по умолчанию `console.warn`). */
  logger?: PluginLogger;
}

/** Контекст нормализации ответа точки (для сообщений и лога). */
interface ResponseContext {
  plugin: string;
  /** Ключ блока / id фильтра / локальное имя тула. */
  id: string;
  logger: PluginLogger;
}

/**
 * Локальная zod-схема параметров удалённого тула — **проницаемая**.
 *
 * Валидация аргументов не нужна: их проверяет удалённая сторона (она знает
 * свой контракт), а схема для модели приходит из протокола (`jsonSchema`) и
 * реестр берёт именно её (`tool.jsonSchema ?? zodToJsonSchema(tool.parameters)`).
 */
const PASSTHROUGH_TOOL_PARAMETERS = z.object({}).passthrough();

/**
 * Минимальная JSON-Schema, когда процесс не прислал свою: пустой объект с
 * разрешёнными дополнительными полями. Схему «из головы» не выдумываем —
 * иначе модель получила бы ложный контракт аргументов.
 */
const MINIMAL_TOOL_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: true,
};

/**
 * Создать загрузчик `out-of-process` (`PluginLoader`).
 *
 * С заданным `processManager` загрузчик сам поднимает процесс и ждёт его
 * готовности/health (`PluginProcessManager.start`), а при деактивации плагина
 * останавливает его. Без менеджера — только протокол и регистрация
 * прокси-провайдеров для уже запущенного процесса (`descriptor.remote`).
 */
export function createRemotePluginLoader(
  options: RemotePluginLoaderOptions = {},
): PluginLoader {
  const logger: PluginLogger = options.logger ?? {
    warn: (message: string) => {
      console.warn(`[plugin-remote] ${message}`);
    },
  };

  return async (descriptor: PluginActivationDescriptor): Promise<PluginModule> => {
    const mode = descriptor.manifest.mode;
    if (mode !== 'remote' && mode !== 'both') {
      throw new PluginLoadError(
        `Плагин «${descriptor.name}»: режим исполнения «${mode ?? 'inline'}», а удалённый ` +
        `загрузчик обслуживает только remote|both — активация отклонена.`,
      );
    }

    const remote = descriptor.remote;
    let process: RemotePluginProcess | undefined;
    let url: string;
    let token: string;

    if (remote && isNonEmptyString(remote.url) && isNonEmptyString(remote.token)) {
      // Явный адрес+токен приоритетнее: процесс уже запущен (внешний или
      // тестовый), загрузчик его не поднимает и не останавливает.
      url = remote.url;
      token = remote.token;
    } else if (options.processManager) {
      if (!isNonEmptyString(descriptor.rootDir)) {
        throw new PluginLoadError(
          `Плагин «${descriptor.name}»: не задан каталог бандла (rootDir) — ` +
            'поднять процесс out-of-process неоткуда.',
        );
      }
      try {
        process = await options.processManager.start({
          name: descriptor.name,
          rootDir: descriptor.rootDir,
          ...(descriptor.remoteEntry ? { entry: descriptor.remoteEntry } : {}),
        });
      } catch (err) {
        throw new PluginLoadError(describeProcessFailure(descriptor, err));
      }
      url = process.url;
      token = process.token;
    } else {
      throw new PluginLoadError(
        `Плагин «${descriptor.name}»: не задан адрес/токен удалённого процесса ` +
          '(descriptor.remote) и не подключён менеджер процессов — загрузчик ' +
          'out-of-process не угадывает адрес и не поднимает процесс.',
      );
    }

    let client: RemotePluginClient;
    try {
      client = new RemotePluginClient({
        baseUrl: url,
        token,
        name: descriptor.name,
        version: descriptor.version,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
    } catch (err) {
      await process?.stop();
      throw new PluginLoadError(describeLoadFailure(descriptor, token, err));
    }

    let capabilities;
    try {
      capabilities = await client.capabilities();
    } catch (err) {
      // Активация не состоялась — процесс, поднятый нами, останавливаем:
      // иначе он остался бы висеть без владельца.
      await process?.stop();
      throw new PluginLoadError(describeLoadFailure(descriptor, token, err));
    }

    const plugin = descriptor.name;

    // PROP-138 (Ф2): runtime-контур по проводу.
    //
    // Runtime есть только у плагина, который **объявил протокол v2**
    // (плагин v1 — прежнее поведение: runtime по проводу нет) **и** чей
    // процесс поднял хост (у внешнего процесса `descriptor.remote` нет
    // адреса прокси — плагин не знает, куда ходить).
    const runtimeEndpoint: PluginRuntimeEndpoint | undefined =
      pluginProtocolSupportsRuntime(capabilities.protocol) ? process?.runtime : undefined;

    return {
      apply: async (facade) => {
        // Процесс, поднятый загрузчиком, живёт ровно столько, сколько активен
        // плагин: деактивация (обратная прокрутка disposers) его останавливает.
        if (process) {
          const running = process;
          facade.registerDisposer(() => running.stop());
        }

        for (const block of capabilities.points.promptBlocks ?? []) {
          const ctx: ResponseContext = { plugin, id: block.key, logger };
          facade.registerPromptBlock({
            key: block.key,
            tier: block.tier,
            order: block.order,
            ...(block.title ? { title: block.title } : {}),
            load: async (input) =>
              normalizePromptBlockContent(
                await client.invoke('promptBlocks', block.key, input),
                ctx,
              ),
          });
        }

        for (const filter of capabilities.points.llmFilters ?? []) {
          const ctx: ResponseContext = { plugin, id: filter.id, logger };
          facade.registerLlmFilter({
            id: filter.id,
            phase: filter.phase,
            ...(filter.failMode ? { failMode: filter.failMode } : {}),
            ...(filter.timeoutMs !== undefined ? { timeoutMs: filter.timeoutMs } : {}),
            inspect: async (input) =>
              normalizeLlmFilterVerdict(
                await client.invoke('llmFilters', filter.id, input),
                ctx,
              ),
          });
        }

        // Точка `tools` (Ф4б-3): локальное имя из протокола; полное
        // `plugin_<ns>_<tool>` составит хост (`ToolRegistry.registerPlugin`).
        for (const tool of capabilities.points.tools ?? []) {
          const ctx: ResponseContext = { plugin, id: tool.name, logger };
          facade.registerTool({
            name: tool.name,
            description: tool.description,
            parameters: PASSTHROUGH_TOOL_PARAMETERS,
            jsonSchema: tool.parameters ?? MINIMAL_TOOL_JSON_SCHEMA,
            capabilities: tool.capabilities,
            execute: async (args, toolCtx) => {
              // Runtime-контур: на время вызова регистрируем invocation и
              // отдаём плагину его id — по нему плагин ходит в
              // `POST /runtime/*`. Привязка снимается сразу после вызова
              // (`finally`): «зависшая» привязка дала бы плагину команды вне
              // своего вызова.
              const runtime = toolCtx.runtime;
              const invocationId = runtimeEndpoint && runtime ? randomUUID() : undefined;
              if (invocationId && runtimeEndpoint && runtime) {
                runtimeEndpoint.registerInvocation(invocationId, runtime);
              }
              try {
                return normalizeToolResult(
                  await client.invoke('tools', tool.name, {
                    parameters: args,
                    context: {
                      sessionId: toolCtx.sessionId,
                      messageId: toolCtx.messageId,
                      workingDir: toolCtx.workingDir,
                      ...(invocationId ? { invocationId } : {}),
                    },
                  }),
                  ctx,
                );
              } finally {
                if (invocationId && runtimeEndpoint) {
                  runtimeEndpoint.unregisterInvocation(invocationId);
                }
              }
            },
          });
        }
      },
    };
  };
}

// ── Нормализация ответов точек (fail-closed) ─────────────────────────────

/**
 * Ответ точки `promptBlocks` → `PromptBlockContent`.
 *
 * Допустимы строка и объект с `content: string` (ADR-090). Всё прочее — ошибка: композер зафиксирует предупреждение и
 * сделает блок пустым (ход не падает). Содержимое ограничено
 * `PLUGIN_PROTOCOL_MAX_PROMPT_BLOCK_CHARS` (64 КиБ) — защита от «случайного»
 * мегабайта на проводе (дальше блок всё равно обрезается бюджетом
 * `plugins.promptBlockMaxChars`).
 */
function normalizePromptBlockContent(
  raw: unknown,
  ctx: ResponseContext,
): PromptBlockContent {
  if (typeof raw === 'string') {
    assertBlockLength(raw, ctx);
    return { content: raw };
  }

  if (isRecord(raw) && typeof raw.content === 'string') {
    assertBlockLength(raw.content, ctx);
    const meta = normalizeBlockMeta(raw.meta);
    return {
      content: raw.content,
      ...(typeof raw.provenance === 'string' && raw.provenance.length > 0
        ? { provenance: raw.provenance }
        : {}),
      ...(isPluginPromptBlockStatus(raw.status) ? { status: raw.status } : {}),
      ...(meta ? { meta } : {}),
    };
  }

  throw responseError(ctx, 'ожидается строка или объект { content: string }');
}

/**
 * ADR-160: предел размера `meta` блока на проводе (~8 КиБ JSON) — более
 * крупные метаданные отбрасываются; сам блок при этом остаётся валидным.
 */
const PROMPT_BLOCK_META_MAX_BYTES = 8 * 1024;

/**
 * ADR-160: `meta` ответа точки `promptBlocks` — только plain object (не
 * массив/null) и не больше `PROMPT_BLOCK_META_MAX_BYTES` после
 * JSON-сериализации. Иначе поле отбрасывается (не ошибка).
 */
function normalizeBlockMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  try {
    const json = JSON.stringify(raw);
    if (typeof json !== 'string') return undefined;
    if (Buffer.byteLength(json, 'utf8') > PROMPT_BLOCK_META_MAX_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return raw;
}

/** Длина содержимого блока в пределах провода. */
function assertBlockLength(content: string, ctx: ResponseContext): void {
  if (content.length > PLUGIN_PROTOCOL_MAX_PROMPT_BLOCK_CHARS) {
    throw responseError(
      ctx,
      `содержимое ${content.length} символов превышает предел ` +
      `${PLUGIN_PROTOCOL_MAX_PROMPT_BLOCK_CHARS} — ответ отклонён`,
    );
  }
}

/**
 * Ответ точки `llmFilters` → `LlmFilterVerdict`.
 *
 * Минимальная проверка формы: `verdict` из `LLM_FILTER_VERDICTS`,
 * `redactedContent` — строка, `redactedTexts` — массив строк. Право вето и
 * согласованность вердикта с фазой решает хост/`GatewayProvider`; ошибка здесь
 * означает «фильтр ответил не по контракту» — gateway применит `failMode`.
 */
function normalizeLlmFilterVerdict(
  raw: unknown,
  ctx: ResponseContext,
): LlmFilterVerdict {
  if (!isRecord(raw)) throw responseError(ctx, 'вердикт — не JSON-объект');
  if (!isLlmFilterVerdictKind(raw.verdict)) {
    throw responseError(ctx, 'поле verdict отсутствует или неизвестно (allow|deny|redact)');
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    throw responseError(ctx, 'поле reason должно быть строкой');
  }
  if (raw.code !== undefined && typeof raw.code !== 'string') {
    throw responseError(ctx, 'поле code должно быть строкой');
  }
  if (raw.redactedContent !== undefined && typeof raw.redactedContent !== 'string') {
    throw responseError(ctx, 'поле redactedContent должно быть строкой');
  }
  if (raw.redactedTexts !== undefined) {
    const texts = raw.redactedTexts;
    if (!Array.isArray(texts) || !texts.every((text) => typeof text === 'string')) {
      throw responseError(ctx, 'поле redactedTexts должно быть массивом строк');
    }
  }

  return {
    verdict: raw.verdict,
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    ...(typeof raw.code === 'string' ? { code: raw.code } : {}),
    ...(typeof raw.redactedContent === 'string'
      ? { redactedContent: raw.redactedContent }
      : {}),
    ...(Array.isArray(raw.redactedTexts)
      ? { redactedTexts: raw.redactedTexts as string[] }
      : {}),
  };
}

/**
 * Ответ точки `tools` → `ToolResult` (`{ content, isError? }`, как у
 * MCP-инструментов).
 *
 * `isError: true` — **ошибка тула**, а не хоста: контент возвращается модели
 * как есть (без броска). Не по контракту (нет `content: string`, `isError` не
 * boolean) — ошибка вызова: вызывающий деградирует, ход не падает.
 */
function normalizeToolResult(raw: unknown, ctx: ResponseContext): ToolResult {
  if (!isRecord(raw)) {
    throw responseError(ctx, 'результат тула — не JSON-объект { content: string }');
  }
  if (typeof raw.content !== 'string') {
    throw responseError(ctx, 'поле content результата тула должно быть строкой');
  }
  if (raw.isError !== undefined && typeof raw.isError !== 'boolean') {
    throw responseError(ctx, 'поле isError результата тула должно быть boolean');
  }
  return raw.isError === true ? { content: raw.content, isError: true } : { content: raw.content };
}

/** Ошибка «ответ точки не по контракту»: лог (без полезной нагрузки) + throw. */
function responseError(ctx: ResponseContext, reason: string): Error {
  const message =
    `плагин «${ctx.plugin}»: ответ точки «${ctx.id}» не по контракту — ${reason}.`;
  ctx.logger.warn(message);
  return new Error(message);
}

/** Ошибка запуска процесса плагина (текст уже без токена — его чистит менеджер). */
function describeProcessFailure(
  descriptor: PluginActivationDescriptor,
  err: unknown,
): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `Плагин «${descriptor.name}»: процесс out-of-process не запущен — ${detail}`;
}

/** Ошибка загрузки: сообщение без токена (и без «сырого» стека процесса). */
function describeLoadFailure(
  descriptor: PluginActivationDescriptor,
  token: string,
  err: unknown,
): string {
  const detail = err instanceof Error ? err.message : String(err);
  const safe = token.length > 0 ? detail.split(token).join('***') : detail;
  return (
    `Плагин «${descriptor.name}»: удалённый процесс недоступен — ${safe}`
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
