/**
 * ADR-095 (шаг O9b): медиа и вложения — доставка, инъекция, обработка, сжатие.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции
 * `fn(source, …)`. Методы фасада удалены: вызовы идут напрямую в модуль
 * (`bindSource` в `_depsSource()` для швов фаз).
 *
 * Здесь:
 *  - порты вложений (`getAttachmentHydrateDeps`/`getAttachmentService`/
 *    `resolveAttachmentBlobs`) — ленивые кэши живут в `source.attachmentCaches`;
 *  - инъекция медиа результатов тулов в текущий ход (`injectToolAttachments`,
 *    ADR-115 §«Медиа из инструментов») вместе с проверкой ссылки и пределами;
 *  - шаблон блока «вложения не доставлены» (`attachmentsDroppedTemplate`);
 *  - учёт aux-расхода обработки вложения (`recordDeriveUsage`, ADR-102);
 *  - единственный шов доставки медиа перед вызовом провайдера
 *    (`prepareRequestMedia`, ADR-115) — байты появляются **только** здесь;
 *  - сжатие контекста посреди хода и восстановление после переполнения
 *    (`forceCompressForOverflow`/`tryOverflowRecovery`/`tryMidTurnCompression`,
 *    ADR-119) — они пересобирают `currentMessages`, поэтому живут рядом со швом.
 *
 * Сборщики опций медиа-конвейера (derive/compress/video-audio/media-prepare) —
 * `./deps-wiring.js` (шаг O8b); финальное сообщение хода — `./persistence.js`.
 */
import type {
  MediaPartData,
  Message,
  Session,
  TokenUsage,
  ToolAttachmentRef,
} from '@itphx/synth-shared';
import {
  MessageRole,
  appendMediaPlaceholders,
  attachmentsConfigSchema,
  generateId,
  makeMediaPart,
  mediaTypeOfMime,
  nowISO,
} from '@itphx/synth-shared';
import type { CancellationToken, LLMMessage } from '../../providers/base.js';
import { warning } from '../../logger.js';
import { serializeMessage, serializeSession, SUMMARY_SERIALIZE_OPTS } from '../../server/serialize.js';
import { createFileStorage } from '../../storage/storage-context.js';
import type { BlobStore } from '../../storage/ports/blob-store.js';
import { recordAuxUsage } from '../usage-accounting.js';
import { createHydrateDeps, type HydrateDeps } from '../attachments/hydrate.js';
import {
  hasPendingMedia,
  prepareRequestMessages,
  type MediaPrepareTarget,
} from '../attachments/prepare.js';
import { AttachmentService, isAttachmentPath } from '../attachments/service.js';
import {
  compressionFailureReason,
  createCompressionSummarySaver,
  forceCompression,
  publishCompressionFailure,
  type ForceCompressionResult,
} from './compression.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import { buildMediaPrepareOptions } from './deps-wiring.js';
import { buildOverflowRetryMessages } from './overflow.js';
import { MAX_MID_TURN_COMPRESSIONS } from './phases/tool-loop-prepare.js';
import { sessionMessagesToLlm } from './prompt-info.js';

/**
 * ADR-115 §«Медиа из инструментов»: сколько вложений тулов вставляется в ход.
 *
 * Предел защищает контекст: один `web_fetch` по пяти URL или MCP-сервер с
 * десятком скриншотов не должен раздувать промпт. Лишние ссылки отбрасываются
 * с логом — модель всё равно видит текст результата тула.
 */
const MAX_TOOL_ATTACHMENTS_PER_TURN = 4;
/**
 * ADR-115 §«Медиа из инструментов»: бюджет инъекции, если
 * `attachments.maxBytesPerMessage` не задан (20 МиБ — как общий предел
 * base64-вложений запроса, `MAX_ATTACHMENT_BASE64_BYTES`).
 */
const DEFAULT_TOOL_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
/** `sha256` ссылки на объект: ровно 64 hex-символа (content-addressed адрес). */
const TOOL_ATTACHMENT_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * ADR-115 §«Медиа из инструментов»: проверка ссылки, которую вернул тул.
 *
 * Недоверенный ввод (MCP-сервер/плагин/веб-контент): `blobPath` обязан быть
 * объектом вложений (`attachments/`, без `..`), `sha256` — 64 hex, `mime`
 * непустой, `size` > 0. Иначе ссылка отбрасывается — иначе тул мог бы подсунуть
 * модели произвольный blob (лог процесса, артефакт, чужой объект).
 */
function isToolAttachmentRefValid(ref: ToolAttachmentRef): boolean {
  if (!ref || typeof ref !== 'object') return false;
  if (typeof ref.blobPath !== 'string' || !isAttachmentPath(ref.blobPath)) return false;
  if (typeof ref.sha256 !== 'string' || !TOOL_ATTACHMENT_SHA256_RE.test(ref.sha256)) return false;
  if (typeof ref.mime !== 'string' || ref.mime.trim() === '') return false;
  if (typeof ref.size !== 'number' || !Number.isFinite(ref.size) || ref.size <= 0) return false;
  if (ref.name !== undefined && typeof ref.name !== 'string') return false;
  return true;
}

/**
 * ADR-115: порты чтения вложений. Порт приходит инъекцией из контекста
 * хранения (`StorageContext.blobs`, ADR-096/ADR-116); фоллбэк по `dataDir` —
 * только для тестов и прямого конструирования без порта.
 */
export function getAttachmentHydrateDeps(source: OrchestratorDepsSource): HydrateDeps {
  const caches = source.attachmentCaches;
  if (!caches.hydrateDeps) {
    caches.hydrateDeps = createHydrateDeps(
      source.blobs
        ?? createFileStorage({ dataDir: source.dataDir, env: process.env }).blobs,
    );
  }
  return caches.hydrateDeps;
}

/**
 * ADR-115: сервис вложений для тула `attach_workspace_file`.
 *
 * Тот же blob-порт, что у гидратации (`StorageContext.blobs`, ADR-096/ADR-116);
 * конфиг — live-резолвер `attachments.*` (runtime-настройки применяются без
 * рестарта). Фоллбэк по `dataDir` — только для тестов/прямого конструирования.
 */
export function getAttachmentService(source: OrchestratorDepsSource): AttachmentService {
  const caches = source.attachmentCaches;
  if (!caches.service) {
    caches.service = new AttachmentService({
      blobs: source.blobs
        ?? createFileStorage({ dataDir: source.dataDir, env: process.env }).blobs,
      config: () => source.attachmentsConfig?.() ?? attachmentsConfigSchema.parse({}),
    });
  }
  return caches.service;
}

/**
 * ADR-115: blob-порт обработки вложения (кэш результата aux-модели и
 * производные объекты). Тот же порт, что у гидратации; фоллбэк по `dataDir`
 * — только для тестов/прямого конструирования без порта.
 */
export function resolveAttachmentBlobs(source: OrchestratorDepsSource): BlobStore {
  const caches = source.attachmentCaches;
  if (!caches.blobs) {
    caches.blobs = source.blobs
      ?? createFileStorage({ dataDir: source.dataDir, env: process.env }).blobs;
  }
  return caches.blobs;
}

/**
 * ADR-115 §«Медиа из инструментов»: вставить медиа-результаты тулов итерации
 * в **текущий** ход.
 *
 * Тул возвращает ссылки (`ToolResult.attachments`), а не байты. Каждая
 * ссылка становится отдельной user-репликой (`author: 'Tool'`,
 * `metadata.source: 'tool-attachment'`, при известной роли —
 * `metadata.agent_role`), которая:
 *  - персистится в историю (`addMessage`) и публикуется (`message.added`,
 *    `session.updated`) — чат UI видит вложение сразу;
 *  - учитывается в `blob_refs` (`ownerKind: 'message'`) — иначе GC счёл бы
 *    объект сиротой (best-effort);
 *  - маппится в LLM-сообщение со ссылками на вложения (`mediaRefs`) и
 *    дописывается в `currentMessages` **после** tool-результатов. Байты
 *    доставит шов подготовки следующего шага (`prepareRequestMedia`) — тот
 *    же, что и для остальной истории: правила доставки в одном месте.
 *
 * Порядок обязателен: assistant(tool_use) → tool(tool_result) → user(media).
 * Anthropic собирает все tool_result итерации в одно user-сообщение, поэтому
 * media-реплика идёт отдельным сообщением строго после буфера — пары
 * `tool_use`/`tool_result` не рвутся.
 *
 * Сообщение — **служебное** (`isServiceUserMessage`): не реплика человека для
 * авто-заголовка, не граница автора в статистике и не граница хода в
 * `suppressDisabledTurns`. В UI оно рисуется системным блоком с подписью
 * «Агент · <имя> · вложение» (ADR-115), а не user-пузырём: `author: 'Tool'` —
 * системный актор, имя агента передаётся в `metadata.agent_role`.
 */
export async function injectToolAttachments(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    /** Все tool-вызовы хода (фильтруются по `iteration`). */
    toolCalls: Array<Record<string, unknown>>;
    iteration: number;
    currentMessages: LLMMessage[];
    providerName: string;
    modelId: string;
    language: string;
    workingDir: string;
    workspaceReady: boolean;
    agentRole?: string;
    author?: string;
    publishChunk: (event: string, data: Record<string, unknown>) => void;
  },
): Promise<void> {
  const config = source.attachmentsConfig?.() ?? attachmentsConfigSchema.parse({});
  const maxBytes = config.maxBytesPerMessage ?? DEFAULT_TOOL_ATTACHMENT_MAX_BYTES;
  const picked: Array<{ ref: ToolAttachmentRef; tool: string; callId: string }> = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  // Сбор — в порядке tool-результатов итерации; дубли по `blobPath` схлопываются
  // (один и тот же объект из двух тулов — одно вложение), бюджет хода общий.
  for (const call of args.toolCalls) {
    if (call.iteration !== args.iteration) continue;
    const result = call.result as { attachments?: unknown; isError?: boolean } | undefined;
    // Ошибка тула — вложений не берём: результат не считается доставленным.
    if (!result || result.isError === true) continue;
    if (!Array.isArray(result.attachments)) continue;
    for (const ref of result.attachments as ToolAttachmentRef[]) {
      if (!isToolAttachmentRefValid(ref)) {
        warning(
          'ATTACHMENTS',
          `вложение тула ${String(call.name ?? '?')} отброшено: невалидная ссылка `
          + `(${JSON.stringify({ blobPath: ref?.blobPath, mime: ref?.mime, size: ref?.size })})`,
        );
        continue;
      }
      if (seen.has(ref.blobPath)) continue;
      if (picked.length >= MAX_TOOL_ATTACHMENTS_PER_TURN) {
        warning(
          'ATTACHMENTS',
          `вложение ${ref.blobPath} отброшено: предел ${MAX_TOOL_ATTACHMENTS_PER_TURN} вложений тулов за ход`,
        );
        continue;
      }
      if (totalBytes + ref.size > maxBytes) {
        warning(
          'ATTACHMENTS',
          `вложение ${ref.blobPath} отброшено: бюджет хода ${maxBytes} Б превышен `
          + `(уже ${totalBytes} Б + ${ref.size} Б)`,
        );
        continue;
      }
      seen.add(ref.blobPath);
      totalBytes += ref.size;
      picked.push({ ref, tool: String(call.name ?? ''), callId: String(call.id ?? '') });
    }
  }
  if (picked.length === 0) return;

  for (const item of picked) {
    const { ref } = item;
    try {
      const data: MediaPartData = {
        blobPath: ref.blobPath,
        sha256: ref.sha256,
        mime: ref.mime,
        size: ref.size,
        ...(ref.name ? { name: ref.name } : {}),
      };
      const parts = [makeMediaPart(mediaTypeOfMime(ref.mime), data)];
      const message: Message = {
        id: generateId(),
        role: MessageRole.USER,
        seq: 0,
        origin: 'local',
        parts,
        content: appendMediaPlaceholders('', parts),
        createdAt: nowISO(),
        disabled: false,
        pinned: false,
        hidden: false,
        author: 'Tool',
        metadata: {
          source: 'tool-attachment',
          tool: item.tool,
          call_id: item.callId,
          ...(args.agentRole ? { agent_role: args.agentRole } : {}),
        },
      };

      const updated = await source.sessionManager.addMessage(args.session.id, message);
      if (updated) {
        const index = updated.messages.length - 1;
        args.publishChunk('message.added', {
          message: serializeMessage(updated.messages[index]!, index),
          index,
        });
        args.publishChunk('session.updated', serializeSession(updated, SUMMARY_SERIALIZE_OPTS));
      }
      // Учёт ссылки: без него GC удалил бы объект по TTL, хотя сообщение на
      // него ссылается. Best-effort — вложение уже в истории.
      if (source.blobRefs) {
        try {
          await source.blobRefs.add({
            blobPath: ref.blobPath,
            ownerKind: 'message',
            ownerId: message.id,
          });
        } catch {
          // учёт ссылок — производная: не отменяет вложение и не роняет ход
        }
      }

      const llm = sessionMessagesToLlm([message], args.agentRole, args.author, {
        provider: args.providerName,
        model: args.modelId,
      });
      // ADR-115: вложения — ссылками (`mediaRefs`); байты доставит шов
      // подготовки запроса на следующем шаге (`prepareRequestMedia`) — с теми
      // же настройками (модальности/derive/сжатие/материализация), что и
      // остальная история. Гидратации по месту больше нет: иначе правила
      // доставки в двух точках расходились бы.
      args.currentMessages.push(...llm);
    } catch (err) {
      // Инъекция вложения — вспомогательный шаг: текст результата тула у
      // модели уже есть, поэтому ошибка не отменяет ход.
      warning(
        'ATTACHMENTS',
        `вложение тула ${ref.blobPath} не вставлено: `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * ADR-115: шаблон блока «вложения не доставлены» для LLM-сообщения
 * (`prompts/system/ATTACHMENTS_DROPPED.{lang}.md`). Файла нет / порт его не
 * отдаёт — пустая строка: гидратация возьмёт техническую строку (en).
 */
export function attachmentsDroppedTemplate(
  source: OrchestratorDepsSource,
  language: string,
): string {
  return source.contextConfig?.getAttachmentsDroppedTemplate(language) ?? '';
}

/**
 * ADR-102: расход aux-вызова обработки вложения (best-effort).
 *
 * Учитывается общим швом `recordAuxUsage`: счётчики сессии **и** роллап
 * `usage` (оси aux-модели, `requests=1`, без `messages`) — один раз.
 * Стоимость — провайдерская (`usage.cost`) либо каталожная.
 */
export function recordDeriveUsage(
  source: OrchestratorDepsSource,
  session: Session | undefined,
  ref: { provider: string; model: string },
  usage: TokenUsage | undefined,
): void {
  if (!session || !usage) return;
  void recordAuxUsage(
    {
      sessionManager: source.sessionManager,
      analytics: source.analytics,
      modelPriceLoader: source.modelPriceLoader,
    },
    {
      sessionId: session.id,
      provider: ref.provider,
      model: ref.model,
      usage,
      source: 'attachment-derive',
    },
  );
}

/**
 * Принудительное сжатие для overflow — только в цикле LLM-вызова (после
 * `context_length`). Ошибки сжатия не валят ход: возвращается `null`
 * (вызывающий деградирует к штатной обработке ошибки LLM).
 */
export async function forceCompressForOverflow(
  source: OrchestratorDepsSource,
  session: Session,
  opts: { reason: 'overflow'; minKeepFromIndex?: number },
): Promise<Session | null> {
  if (!source.optimizer) return null;
  try {
    const result: ForceCompressionResult = await forceCompression(
      session,
      {
        optimizer: source.optimizer,
        sessionManager: source.sessionManager,
        eventBus: source.eventBus,
        saveSummary: createCompressionSummarySaver((...args) => source.saveAssistantMessage(...args)),
      },
      opts,
    );
    return result.session;
  } catch (e) {
    warning(
      'CONTEXT',
      `Forced compression failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    // Провал виден пользователю: сжатие не сняло переполнение окна —
    // сигнал `context.summarization_failed` (фаза `overflow`).
    // Публикация — best-effort: диагностика не должна менять исходную
    // ошибку хода (иначе `context_length` превратится в `unknown`).
    try {
      const reason = compressionFailureReason(e);
      const mode = typeof source.optimizer?.effectiveMode === 'function'
        ? (source.optimizer.effectiveMode(session) ?? 'compaction')
        : 'compaction';
      publishCompressionFailure(source.eventBus, session.id, {
        // Причина не теряется: обрезка лимитом вывода (даже после
        // shorten-повтора) — честный `output_limit`, а не общий `overflow`.
        // Прочие причины — прежнее поведение (`overflow`, кроме собственно
        // `error`).
        reason: reason === 'error' || reason === 'output_limit' ? reason : 'overflow',
        message: e instanceof Error ? e.message : String(e),
        mode,
        phase: 'overflow',
      });
    } catch (publishError) {
      warning(
        'CONTEXT',
        `Не удалось опубликовать провал сжатия: ${publishError instanceof Error ? publishError.message : String(publishError)}`,
      );
    }
    return null;
  }
}

/**
 * Собрать `currentMessages` для повтора после overflow: сжать сессию,
 * перечитать её, взять живой хвост и чекпоинт. `false` — повтор невозможен
 * (нечего сжимать / разорваны tool-пары) — вызывающий отдаёт исходную ошибку.
 */
export async function tryOverflowRecovery(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    currentMessages: LLMMessage[];
    baseLlmMessages: LLMMessage[];
  },
): Promise<boolean> {
  if (!source.optimizer) return false;

  const updated = await forceCompressForOverflow(source, args.session, { reason: 'overflow' });
  if (!updated) return false;

  const summary = [...updated.messages]
    .reverse()
    .find((m) => m.role === MessageRole.SUMMARY && !m.disabled)
    ?.content ?? '';
  if (!summary.trim()) return false;

  const live = source.optimizer
    .getMessagesForLlm(updated)
    .filter((m) => m.role !== MessageRole.SUMMARY);
  const tail = sessionMessagesToLlm(live, args.effectiveAgentRole, args.author, {
    provider: args.providerName,
    model: args.model,
  });

  // Текущий ход: с его user-реплики (последняя в baseLlmMessages) и до
  // текущего момента. Пересечение с хвостом схлопывает helper.
  const turnStart = Math.max(0, args.baseLlmMessages.length - 1);
  const currentTurn = args.currentMessages.slice(turnStart);

  const rebuilt = buildOverflowRetryMessages({ summary, tail, currentTurn });
  if (!rebuilt) return false;

  args.currentMessages.length = 0;
  args.currentMessages.push(...rebuilt);
  return true;
}

/**
 * ADR-119: авто-компактизация ПОСРЕДИ хода — на границе шага.
 *
 * Сжатие применяется к живой сессии (покрытые сообщения отключаются,
 * резюме сохраняется), а в текущий запрос подставляется **пересобранная**
 * выборка: `[CONTEXT CHECKPOINT] + живой хвост`. Системный промпт не
 * пересобирается — резюме едет чекпоинтом в `currentMessages`.
 *
 * Текущий ход **не защищён** (`minKeepFromIndex` не передаётся): иначе
 * длинный ход не сжать. Хвост срезан по шагу (уже сделано в оптимизаторе),
 * поэтому пары tool-вызовов не рвутся.
 *
 * `null` — сжатие не состоялось (нет триггера / cooldown / потолок
 * попыток / отмена / ошибка). Тогда ход продолжается как обычно.
 */
export async function tryMidTurnCompression(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    cancelToken: CancellationToken;
    author: string;
    effectiveAgentRole: string | undefined;
    providerName: string;
    model: string;
    /** Сколько сжатий уже было за ход (потолок — `MAX_MID_TURN_COMPRESSIONS`). */
    attempts: number;
  },
): Promise<LLMMessage[] | null> {
  const optimizer = source.optimizer;
  if (!optimizer) return null;
  if (args.attempts >= MAX_MID_TURN_COMPRESSIONS) return null;
  if (
    typeof optimizer.isCompressionCoolingDown === 'function'
    && optimizer.isCompressionCoolingDown(args.session.id)
  ) {
    return null;
  }

  try {
    const fresh = await source.sessionManager.getSession(args.session.id);
    if (!fresh) return null;
    if (!optimizer.shouldCompress(fresh).triggered) return null;
    if (typeof optimizer.canCompress === 'function' && !optimizer.canCompress(fresh)) return null;

    const result: ForceCompressionResult = await forceCompression(
      fresh,
      {
        optimizer,
        sessionManager: source.sessionManager,
        eventBus: source.eventBus,
        saveSummary: createCompressionSummarySaver((...args) => source.saveAssistantMessage(...args)),
      },
      { reason: 'auto', cancelToken: args.cancelToken, phase: 'mid_turn' },
    );
    const updated = result.session;

    const summary = [...updated.messages]
      .reverse()
      .find((m) => m.role === MessageRole.SUMMARY && !m.disabled)
      ?.content ?? '';
    if (!summary.trim()) {
      warning('CONTEXT', `Mid-turn compression: пустое резюме, сессия ${args.session.id}`);
      return null;
    }

    const live = optimizer
      .getMessagesForLlm(updated)
      .filter((m) => m.role !== MessageRole.SUMMARY);
    const tail = sessionMessagesToLlm(live, args.effectiveAgentRole, args.author, {
      provider: args.providerName,
      model: args.model,
    });

    // Текущий ход уже в хвосте (шаги и результаты тулов персистятся), поэтому
    // отдельный `currentTurn` не нужен — иначе он бы продублировался.
    const rebuilt = buildOverflowRetryMessages({ summary, tail, currentTurn: [] });
    if (!rebuilt) {
      warning(
        'CONTEXT',
        `Mid-turn compression: не удалось пересобрать контекст (разорваны tool-пары), сессия ${args.session.id}`,
      );
      return null;
    }

    // Прогресс-гард: сжатие обязано снять порог триггера. Если порог остался
    // — сжатие не помогло: cooldown, чтобы авто-триггер не звал LLM по кругу.
    if (optimizer.shouldCompress(updated, { ignoreCooldown: true }).triggered) {
      if (typeof optimizer.noteCompressionFailure === 'function') {
        optimizer.noteCompressionFailure(fresh.id);
      }
      warning(
        'CONTEXT',
        `Mid-turn compression не снял порог триггера, сессия ${args.session.id}`,
      );
    }

    return rebuilt;
  } catch (e) {
    // Отмена хода — не провал сжатия: cooldown не ставим (иначе следующий
    // ход не сможет сжаться ещё 10 минут).
    if (args.cancelToken.cancelled) return null;
    if (typeof optimizer.noteCompressionFailure === 'function') {
      optimizer.noteCompressionFailure(args.session.id);
    }
    warning(
      'CONTEXT',
      `Mid-turn compression failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    // Провал виден пользователю: сжатие на границе шага не состоялось —
    // событие `context.summarization_failed` (фаза `mid_turn`).
    // Публикация — best-effort: диагностика не должна менять исходную
    // ошибку хода.
    try {
      const mode = typeof optimizer?.effectiveMode === 'function'
        ? (optimizer.effectiveMode(args.session) ?? 'compaction')
        : 'compaction';
      publishCompressionFailure(source.eventBus, args.session.id, {
        reason: compressionFailureReason(e),
        message: e instanceof Error ? e.message : String(e),
        mode,
        phase: 'mid_turn',
      });
    } catch (publishError) {
      warning(
        'CONTEXT',
        `Не удалось опубликовать провал сжатия: ${publishError instanceof Error ? publishError.message : String(publishError)}`,
      );
    }
    return null;
  }
}

/**
 * ADR-115: единственный шов доставки медиа перед вызовом провайдера.
 *
 * Ошибка подготовки не роняет ход: сообщения уходят без новых байтов
 * (плейсхолдеры `[image: …]` в тексте уже есть), в лог — предупреждение.
 * Повторный вызов в следующей итерации бесплатен (идемпотентность шва).
 */
export async function prepareRequestMedia(
  source: OrchestratorDepsSource,
  messages: LLMMessage[],
  session: Session | undefined,
  target: MediaPrepareTarget,
): Promise<LLMMessage[]> {
  // Быстрый путь: готовить нечего — не строим зависимости шва (сервис
  // вложений, лоадер провайдера, derive/сжатие). Иначе каждый шаг любого
  // хода платил бы за это, хотя медиа в запросе нет вовсе.
  if (!hasPendingMedia(messages)) return messages;
  try {
    return await prepareRequestMessages(
      messages,
      getAttachmentHydrateDeps(source),
      buildMediaPrepareOptions(source, session, target),
    );
  } catch (err) {
    warning(
      'ATTACHMENTS',
      `Не удалось подготовить вложения запроса: ${err instanceof Error ? err.message : String(err)}`,
    );
    return messages;
  }
}
