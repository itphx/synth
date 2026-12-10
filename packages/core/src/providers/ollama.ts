import type { LLMChunk, LLMResponse, LlmFinishReason, TokenUsage, ResolvedModelCompatibility } from '@itphx/synth-shared';
import {
  BaseProvider,
  applyExtraBody,
  classifyCatalogError,
  classifyCatalogStatus,
  resolveProviderCompatibility,
  resolveSystemPromptText,
  toNonNegativeNumber,
  type DetailedModelInfo,
  type LLMMessage,
  type ModelCatalogError,
  type ModelCatalogOptions,
  type ModelCatalogResult,
  type SystemPromptInput,
  type CancellationToken,
  type ChatOptions,
} from './base.js';
import { info, warning } from '../logger.js';
import type { DebugCollector } from '../debug.js';
import { ContextLengthExceededError, RateLimitError } from './exceptions.js';
import { sanitizeProviderErrorBody } from './error-body.js';
// ADR-099: запросы к Ollama — через единый транспорт доверия TLS/CA.
import { egressFetch } from '../security/tls.js';

/** Максимум best-effort POST /api/show за один синк (первые N моделей). */
const MAX_CONTEXT_PROBES = 50;

/** Размер батча параллельных проб контекста (чтобы не заваливать Ollama). */
const CONTEXT_PROBE_BATCH_SIZE = 6;

/** Общий дедлайн fallback-проб контекста, мс — ограничивает серию батчей. */
const CONTEXT_PROBE_DEADLINE_MS = 20_000;

/**
 * Причина завершения Ollama (`done_reason`) → общий словарь.
 * Ollama знает `stop` (естественное завершение) и `length` (срез лимитом
 * вывода); прочие/неизвестные значения не маппим — поле считается «не
 * сообщено» (поведение прежних версий, где `done_reason` не читался вовсе).
 */
const OLLAMA_FINISH_REASONS: Record<string, LlmFinishReason> = {
  stop: 'end_turn',
  length: 'max_tokens',
};

export function normalizeOllamaFinishReason(raw: unknown): LlmFinishReason | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  return OLLAMA_FINISH_REASONS[raw];
}

/**
 * Модель, загруженная в локальный раннер (ответ Ollama `GET /api/ps`).
 *
 * Поля — только те, что осмысленны потребителю (статус провайдера в UI): имя
 * модели, размер весов и занятая VRAM в байтах, момент выгрузки из памяти.
 */
export interface OllamaRunningModel {
  /** Имя записи в раннере (`name`; у старого Ollama — `model`). */
  name: string;
  /** Имя модели (обычно совпадает с `name`). */
  model: string;
  /** Полный размер весов, байт. */
  size: number;
  /** Занятая видеопамять, байт (`0` — модель целиком в RAM). */
  sizeVram: number;
  /** Когда раннер выгрузит модель из памяти (ISO-строка; пусто — не сообщено). */
  expiresAt: string;
}

/** Таймаут запроса статуса раннера по умолчанию, мс. */
export const OLLAMA_PS_TIMEOUT_MS = 5000;

/**
 * DTO загруженных моделей для API (`GET /providers/:name/status`,
 * `POST /providers/:name/test`): без различия `name`/`model`.
 */
export function ollamaRunningModelsDto(
  models: OllamaRunningModel[],
): Array<{ model: string; size: number; sizeVram: number; expiresAt: string }> {
  return models.map((m) => ({
    model: m.model || m.name,
    size: m.size,
    sizeVram: m.sizeVram,
    expiresAt: m.expiresAt,
  }));
}

export class OllamaProvider extends BaseProvider {
  getProviderName(): string {
    return this.name;
  }

  /**
   * Совместимость: явный `compatibility` (provider+model) → эвристика.
   * Для нативного Ollama `/api/chat` `supportsToolChoice` по умолчанию `false`
   * (поля `tool_choice` сервер не знает).
   */
  private _resolveCompatibility(): ResolvedModelCompatibility {
    return resolveProviderCompatibility({
      type: this.type,
      name: this.name,
      url: this.url,
      model: this.model,
      compatibility: this.compatibility,
      requiresReasoning: this.requiresReasoning,
    });
  }

  /**
   * `think` нативного `/api/chat`: `low|medium|high` → `true`, `none` → `false`,
   * `default` → поле не отправляется (дефолт модели).
   */
  private _applyThink(body: Record<string, unknown>): void {
    if (this.reasoningLevel === 'none') body.think = false;
    else if (this.reasoningLevel !== 'default') body.think = true;
  }

  /**
   * `keep_alive` нативного `/api/chat`: сколько держать модель загруженной
   * после запроса (`'30m'`/`'1h'`, `-1` — бесконечно, `0` — выгрузить сразу).
   *
   * Поле уходит только если задано явно (`ProviderConfig.keepAlive`): без него
   * действует дефолт раннера (`OLLAMA_KEEP_ALIVE`, обычно 5m), и наш `undefined`
   * не должен его подменять.
   */
  private _applyKeepAlive(body: Record<string, unknown>): void {
    if (this.keepAlive !== undefined && this.keepAlive !== '') body.keep_alive = this.keepAlive;
  }

  /**
   * Базовый адрес Ollama без пути запроса (`/api/chat`, `/v1/chat/completions`).
   * Нужен для служебных эндпоинтов раннера (`/api/tags`, `/api/ps`).
   */
  private _baseUrl(): string {
    return this.url.replace('/api/chat', '').replace('/v1/chat/completions', '');
  }

  async chat(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    stream?: boolean,
    debugCollector?: DebugCollector,
    options?: ChatOptions,
  ): Promise<LLMResponse> {
    const formattedMessages = this._formatMessages(messages);
    // Ollama /api/chat игнорирует top-level `system` (это поле есть только у
    // /api/generate) — системный промпт обязан идти первым сообщением с
    // role:'system', иначе он молча теряется целиком (роль, инструкции, режим).
    const systemText = resolveSystemPromptText(systemPrompt);
    if (systemText) formattedMessages.unshift({ role: 'system', content: systemText });
    const body: Record<string, unknown> = {
      model: this.model,
      messages: formattedMessages,
      stream: !!stream,
    };
    this._applyTemperature(body);
    this._applyThink(body);
    if (tools?.length) {
      body.tools = this._formatTools(tools);
      // `tool_choice` — только если провайдер его понимает (у нативного
      // Ollama /api/chat — нет: `supportsToolChoice` по умолчанию `false`);
      // без инструментов не отправляем — часть API отвечает ошибкой.
      if (options?.toolChoice && this._resolveCompatibility().supportsToolChoice) {
        body.tool_choice = options.toolChoice;
      }
    }
    if (this.numCtx && this.numCtx > 0) body.options = { num_ctx: this.numCtx };
    this._applyKeepAlive(body);
    // Доп. провайдерские поля (`extraBody`) — после базовых: зарезервированные
    // ключи (`model`/`messages`/`options`/…) не перекрываются (`applyExtraBody`).
    applyExtraBody(body, this.extraBody, this.name);

    const headers = { 'Content-Type': 'application/json' };
    debugCollector?.captureApiRequest(this.url, 'POST', headers, body);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout * 1000);

    try {
      const resp = await egressFetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errorText = await resp.text();
        this._handleErrors(resp.status, errorText);
        // Тело ошибки — наружу только очищенным: шлюзы отвечают HTML-страницей,
        // и она попадала бы как есть в историю, `last_error` и плашку UI.
        const detail = sanitizeProviderErrorBody(errorText);
        throw new Error(
          detail ? `Ollama API error ${resp.status}: ${detail}` : `Ollama API error ${resp.status}`,
        );
      }

      const data = await resp.json() as Record<string, unknown>;
      debugCollector?.captureApiResponse(data);
      debugCollector?.captureRawModelResponse(JSON.stringify(data));

      return this._parseResponse(data, debugCollector);
    } finally {
      clearTimeout(timer);
    }
  }

  async *chatAsync(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    debugCollector?: DebugCollector,
    cancellationToken?: CancellationToken,
    options?: ChatOptions,
  ): AsyncGenerator<LLMChunk> {
    const formattedMessages = this._formatMessages(messages);
    // Ollama /api/chat игнорирует top-level `system` (см. chat()) — промпт
    // уходит первым сообщением role:'system', одним ведущим system-ходом.
    const systemText = resolveSystemPromptText(systemPrompt);
    if (systemText) formattedMessages.unshift({ role: 'system', content: systemText });
    const body: Record<string, unknown> = {
      model: this.model,
      messages: formattedMessages,
      stream: true,
    };
    this._applyTemperature(body);
    this._applyThink(body);
    if (tools?.length) {
      body.tools = this._formatTools(tools);
      // `tool_choice` — только если провайдер его понимает (у нативного
      // Ollama /api/chat — нет: `supportsToolChoice` по умолчанию `false`);
      // без инструментов не отправляем — часть API отвечает ошибкой.
      if (options?.toolChoice && this._resolveCompatibility().supportsToolChoice) {
        body.tool_choice = options.toolChoice;
      }
    }
    if (this.numCtx && this.numCtx > 0) body.options = { num_ctx: this.numCtx };
    this._applyKeepAlive(body);
    // Доп. провайдерские поля (`extraBody`) — после базовых: зарезервированные
    // ключи (`model`/`messages`/`options`/…) не перекрываются (`applyExtraBody`).
    applyExtraBody(body, this.extraBody, this.name);

    const headers = { 'Content-Type': 'application/json' };
    debugCollector?.captureApiRequest(this.url, 'POST', headers, body);

    let accumulatedReasoning = '';
    let accumulatedContent = '';
    // ADR-070 §2.3: у Ollama cache-полей нет — cacheRead/cacheWrite = 0.
    const accumulatedUsage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const accumulatedToolCalls: Record<string, unknown>[] = [];
    /**
     * Причина завершения: Ollama отдаёт `done_reason` (`stop`/`length`) в
     * финальном чанке. Нет поля — `undefined`, прежнее поведение.
     */
    let accumulatedFinishReason: LlmFinishReason | undefined;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout * 1000);

    // Таймаут — только на ожидание первого чанка. Как только стрим пошёл,
    // таймер снимается, дальше стрим длится сколько нужно.
    let firstChunkReceived = false;

    // Кнопка «Стоп»: отмена пользователя (cancellationToken.cancel) немедленно
    // прерывает висящий fetch/reader.read() через AbortController — иначе
    // reader.read() висит до таймаута 120с и отмена не работает.
    if (cancellationToken) {
      const originalCancel = cancellationToken.cancel.bind(cancellationToken);
      cancellationToken.cancel = () => {
        originalCancel();
        controller.abort();
      };
      // ADR-104 (этап 2): прерывание генерации без отмены хода — тот же обрыв
      // сетевого запроса, что и у «Стоп», но токен НЕ помечается отменённым:
      // ход продолжается (оркестратор применяет инъекцию на границе шага).
      const originalInterrupt = cancellationToken.interrupt?.bind(cancellationToken);
      cancellationToken.interrupt = () => {
        originalInterrupt?.();
        controller.abort();
      };
    }

    try {
      let resp: Response;
      try {
        resp = await egressFetch(this.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (e) {
        // Отмена пользователя — abort() из cancellationToken до/во время fetch:
        // молча завершаем генератор, не превращая в stream.error.
        if (cancellationToken?.cancelled || cancellationToken?.interrupted) return;
        throw e;
      }

      if (!resp.ok) {
        const errorText = await resp.text();
        this._handleErrors(resp.status, errorText);
        // Тело ошибки — наружу только очищенным: шлюзы отвечают HTML-страницей,
        // и она попадала бы как есть в историю, `last_error` и плашку UI.
        const detail = sanitizeProviderErrorBody(errorText);
        throw new Error(
          detail ? `Ollama API error ${resp.status}: ${detail}` : `Ollama API error ${resp.status}`,
        );
      }

      if (!resp.body) throw new Error('Нет тела ответа');

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      try {
        while (true) {
          if (cancellationToken?.cancelled || cancellationToken?.interrupted) {
            reader.cancel();
            return;
          }

          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;

            try {
              const chunkData = JSON.parse(trimmed) as Record<string, unknown>;
              debugCollector?.captureRawModelResponse(trimmed);

              const msg = chunkData.message as Record<string, unknown> | undefined;

              // ADR-070: накапливаем usage ДО yield'ов, иначе чанк уносит
              // предыдущее (устаревшее) значение, а актуальное попадёт только
              // в следующий чанк/финал. Семантика — running total.
              if (typeof chunkData.prompt_eval_count === 'number') {
                accumulatedUsage.inputTokens += chunkData.prompt_eval_count;
              }
              if (typeof chunkData.eval_count === 'number') {
                accumulatedUsage.outputTokens += chunkData.eval_count;
              }
              accumulatedUsage.totalTokens =
                accumulatedUsage.inputTokens + accumulatedUsage.outputTokens;

              // Финальный чанк стрима несёт `done_reason` (`stop`/`length`).
              const doneReason = normalizeOllamaFinishReason(chunkData.done_reason);
              if (doneReason) accumulatedFinishReason = doneReason;

              if (msg?.content && typeof msg.content === 'string') {
                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  clearTimeout(timer);
                }
                const hasReasoning = !!accumulatedReasoning;
                accumulatedContent += msg.content;
                yield {
                  content: msg.content,
                  isFinal: false,
                  usage: accumulatedUsage,
                  toolCalls: accumulatedToolCalls.length ? accumulatedToolCalls : undefined,
                  reasoning: hasReasoning ? accumulatedReasoning : undefined,
                };
                if (hasReasoning) accumulatedReasoning = '';
              }

              if (msg?.tool_calls) {
                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  clearTimeout(timer);
                }
                for (const tc of msg.tool_calls as Record<string, unknown>[]) {
                  accumulatedToolCalls.push({
                    id: tc.id,
                    type: 'function',
                    function: {
                      name: (tc.function as Record<string, unknown>)?.name,
                      // Строку → объект: единообразие с _parseResponse.
                      arguments: this._normalizeToolArguments(
                        (tc.function as Record<string, unknown>)?.arguments,
                      ),
                    },
                  });
                }
              }

              if (msg?.thinking && typeof msg.thinking === 'string') {
                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  clearTimeout(timer);
                }
                accumulatedReasoning += msg.thinking;
                debugCollector?.captureReasoning(accumulatedReasoning);
                yield {
                  content: '',
                  isFinal: false,
                  usage: accumulatedUsage,
                  reasoning: accumulatedReasoning || undefined,
                };
              }
            } catch {
              continue;
            }
          }
        }
      } catch (e) {
        // Ошибки чтения стрима (таймаут/обрыв сети/AbortError) пробрасываем
        // наружу — иначе генератор «успешно» завершится с пустым ответом и
        // оркестратор не узнает о сбое провайдера. При пользовательской
        // отмене (cancellationToken) и при прерывании генерации (ADR-104)
        // молча выходим.
        if (!cancellationToken?.cancelled && !cancellationToken?.interrupted) {
          info('OLLAMA', `Стрим прерван: ${e}`);
          throw e;
        }
      } finally {
        reader.releaseLock();
      }

      if (!cancellationToken?.cancelled && !cancellationToken?.interrupted) {
        debugCollector?.captureApiResponse({
          usage: accumulatedUsage,
          model: this.model,
          tool_calls: accumulatedToolCalls.length ? accumulatedToolCalls : undefined,
        });

        yield {
          content: accumulatedContent,
          isFinal: true,
          usage: accumulatedUsage,
          toolCalls: accumulatedToolCalls.length ? accumulatedToolCalls : undefined,
          reasoning: accumulatedReasoning || undefined,
          model: this.model,
          finishReason: accumulatedFinishReason,
        };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async embed(text: string): Promise<number[]> {
    const baseUrl = this.url.replace(/\/api\/chat\/?$/, '').replace(/\/v1\/?$/, '');
    // Имя модели без префикса local. — Ollama знает модель без него
    const ollamaModel = this.model.startsWith('local.') ? this.model.slice('local.'.length) : this.model;

    // Формат 1: новый /api/embed с полем input → embeddings[0]
    try {
      const resp = await egressFetch(`${baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: ollamaModel, input: text }),
        signal: AbortSignal.timeout(this.timeout * 1000),
      });
      if (resp.ok) {
        const data = await resp.json() as { embeddings?: number[][] };
        if (data.embeddings?.[0]?.length) return data.embeddings[0];
      }
    } catch {
      // fallback
    }

    // Формат 2: старый /api/embeddings с полем prompt → embedding
    const resp2 = await egressFetch(`${baseUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: ollamaModel, prompt: text }),
      signal: AbortSignal.timeout(this.timeout * 1000),
    });
    if (!resp2.ok) throw new Error(`Ollama embeddings error ${resp2.status}`);
    const data2 = await resp2.json() as { embedding?: number[] };
    return data2.embedding ?? [];
  }

  async listModels(): Promise<string[]> {
    const models = await this.listModelsDetailed();
    return models.map((m) => m.id);
  }

  /**
   * Список моделей из /api/tags: контекстное окно (details.context_length /
   * model_info), а также метаданные (размер, параметры, квантизация,
   * capabilities). Если окно из tags не определено — best-effort POST
   * /api/show {model} и `model_info["<arch>.context_length"]`. Пробы идут
   * батчами параллельно, ограничены первыми MAX_CONTEXT_PROBES моделями,
   * имеют общий дедлайн и не роняют синк при ошибках.
   */
  async listModelsDetailed(): Promise<DetailedModelInfo[]> {
    return (await this.listModelsChecked()).models;
  }

  /**
   * Каталог `/api/tags` с причиной неудачи — для честной проверки доступности
   * (`POST /providers/:name/test`) и ошибок в `errors[]` у `POST /models/fetch`.
   * Таймаут по умолчанию — прежние 10 с; проверка провайдера передаёт свой
   * (`ProviderConfig.timeout`, кламп 5..60 с).
   */
  async listModelsChecked(opts?: ModelCatalogOptions): Promise<ModelCatalogResult> {
    const baseUrl = this._baseUrl();
    const tagsUrl = `${baseUrl}/api/tags`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts?.timeoutMs ?? 10_000);

    let models: DetailedModelInfo[] | undefined;
    let error: ModelCatalogError | undefined;
    try {
      const resp = await egressFetch(tagsUrl, { signal: controller.signal });

      if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        error = classifyCatalogStatus(resp.status, detail);
      } else {
        const data = await resp.json() as {
          models?: Array<{
            name: string;
            size?: number;
            details?: {
              context_length?: number;
              parameter_size?: string;
              quantization_level?: string;
            };
            model_info?: Record<string, unknown>;
            capabilities?: unknown;
          }>;
        };

        if (!Array.isArray(data.models)) {
          error = {
            kind: 'bad_response',
            status: resp.status,
            message: 'Ответ Ollama без массива models',
          };
        } else {
          models = data.models
            .map((m) => this._parseTagModel(m))
            .filter((m) => m.id);
        }
      }
    } catch (err) {
      error = classifyCatalogError(err);
    } finally {
      clearTimeout(timer);
    }

    if (!models) return { models: [], ...(error ? { error } : {}) };

    // Fallback-пробы контекста: только пока окно неизвестно и в пределах
    // первых MAX_CONTEXT_PROBES моделей.
    await this._probeContextWindows(models, baseUrl);

    return error ? { models, error } : { models };
  }

  /**
   * Модели, загруженные в локальный раннер: `GET /api/ps`.
   *
   * `null` — «неизвестно», а не ошибка: старый Ollama (или совместимый
   * шлюз) может не знать эндпоинта (`404`), не ответить вовсе или отдать не
   * тот формат. Статус провайдера в этом случае остаётся доступным, а поле
   * `unknown` в ответе честно говорит, что загруженные модели неизвестны.
   *
   * Время ответа ограничено (`OLLAMA_PS_TIMEOUT_MS`, по умолчанию 5 с): это
   * служебный запрос статуса, он не должен висеть как LLM-вызов.
   */
  async listRunningModels(timeoutMs: number = OLLAMA_PS_TIMEOUT_MS): Promise<OllamaRunningModel[] | null> {
    const psUrl = `${this._baseUrl()}/api/ps`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resp = await egressFetch(psUrl, { signal: controller.signal });
      if (!resp.ok) return null;

      const data = await resp.json() as {
        models?: Array<{
          name?: unknown;
          model?: unknown;
          size?: unknown;
          size_vram?: unknown;
          expires_at?: unknown;
        }>;
      };
      if (!Array.isArray(data.models)) return null;

      return data.models.map((m) => {
        const name = typeof m.name === 'string' && m.name ? m.name
          : typeof m.model === 'string' ? m.model : '';
        return {
          name,
          model: typeof m.model === 'string' && m.model ? m.model : name,
          size: toNonNegativeNumber(m.size) ?? 0,
          sizeVram: toNonNegativeNumber(m.size_vram) ?? 0,
          expiresAt: typeof m.expires_at === 'string' ? m.expires_at : '',
        };
      }).filter((m) => m.name !== '');
    } catch {
      // Таймаут/сеть/не-JSON — «неизвестно», не ошибка статуса.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Best-effort дозапрос контекстных окон через POST /api/show.
   *
   * Пробы идут батчами по CONTEXT_PROBE_BATCH_SIZE параллельно
   * (`Promise.allSettled`), только для моделей без уже известного окна и не
   * более чем для первых MAX_CONTEXT_PROBES моделей. Результаты раскладываются
   * по исходным индексам — порядок и детерминизм моделей сохраняются. Общий
   * дедлайн ограничивает длительность всей серии проб.
   */
  private async _probeContextWindows(
    models: DetailedModelInfo[],
    baseUrl: string,
  ): Promise<void> {
    const candidates: number[] = [];
    for (let i = 0; i < models.length && i < MAX_CONTEXT_PROBES; i++) {
      if (models[i]!.contextWindow === undefined) candidates.push(i);
    }

    const deadline = Date.now() + CONTEXT_PROBE_DEADLINE_MS;
    for (let start = 0; start < candidates.length; start += CONTEXT_PROBE_BATCH_SIZE) {
      if (Date.now() >= deadline) break;

      const batch = candidates.slice(start, start + CONTEXT_PROBE_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((index) => this._fetchContextFromShow(baseUrl, models[index]!.id)),
      );

      for (let j = 0; j < batch.length; j++) {
        const result = results[j]!;
        if (result.status !== 'fulfilled') continue;
        const contextWindow = result.value;
        if (contextWindow !== undefined) {
          models[batch[j]!]!.contextWindow = contextWindow;
        }
      }
    }
  }

  private _parseTagModel(model: {
    name: string;
    size?: number;
    details?: {
      context_length?: number;
      parameter_size?: string;
      quantization_level?: string;
    };
    model_info?: Record<string, unknown>;
    capabilities?: unknown;
  }): DetailedModelInfo {
    const result: DetailedModelInfo = { id: model.name };

    const contextWindow = this._extractContextWindow(model);
    if (contextWindow !== undefined) result.contextWindow = contextWindow;

    if (typeof model.details?.parameter_size === 'string' && model.details.parameter_size) {
      result.parameterSize = model.details.parameter_size;
    }
    if (typeof model.details?.quantization_level === 'string' && model.details.quantization_level) {
      result.quantization = model.details.quantization_level;
    }

    const sizeBytes = toNonNegativeNumber(model.size);
    if (sizeBytes !== undefined && sizeBytes > 0) result.sizeBytes = sizeBytes;

    if (Array.isArray(model.capabilities)) {
      const capabilities = model.capabilities.filter((c): c is string => typeof c === 'string' && c.length > 0);
      if (capabilities.length) result.capabilities = capabilities;
    }

    return result;
  }

  /**
   * Best-effort контекст из POST /api/show: архитектура → ключ
   * `"<arch>.context_length"` в model_info. Любая ошибка/таймаут → undefined.
   */
  private async _fetchContextFromShow(baseUrl: string, model: string): Promise<number | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    try {
      const resp = await egressFetch(`${baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: controller.signal,
      });

      if (!resp.ok) return undefined;

      const data = await resp.json() as { model_info?: Record<string, unknown> };
      const info = data.model_info ?? {};
      const arch = typeof info['general.architecture'] === 'string'
        ? info['general.architecture']
        : undefined;
      if (!arch) return undefined;

      const raw = info[`${arch}.context_length`];
      const num = toNonNegativeNumber(raw);
      return num !== undefined && num > 0 ? num : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Извлекает размер контекстного окна из записи /api/tags.
   * Поле может лежать в details.context_length или model_info
   * (context_length / ContextLength / llama.context_length) — берём
   * первый числовой вариант. Если окно неизвестно — возвращаем undefined.
   */
  private _extractContextWindow(model: {
    details?: { context_length?: number };
    model_info?: Record<string, unknown>;
  }): number | undefined {
    const info = model.model_info ?? {};
    const raw = model.details?.context_length
      ?? info.context_length
      ?? info.ContextLength
      ?? info['llama.context_length'];
    const num = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(num) && num > 0 ? num : undefined;
  }

  /**
   * Нормализует function.arguments в tool_calls: JSON-строка → объект.
   * Сборка Ollama (0.32.x, llama-server c --spec-type draft-mtp) принимает
   * только объект и падает с 400 «can't find closing '}'» на строке.
   * Если парсинг не удался — оставляем строку как есть (не роняем запрос).
   */
  private _normalizeToolArguments(args: unknown): unknown {
    if (typeof args !== 'string') return args;
    try {
      return JSON.parse(args);
    } catch {
      return args;
    }
  }

  private _formatMessages(messages: LLMMessage[]): Array<Record<string, unknown>> {
    const formatted: Array<Record<string, unknown>> = [];

    for (const msg of messages) {
      if (msg.disabled) continue;
      if (msg.role === 'info' || msg.role === 'model') continue;

      if (msg.role === 'tool') {
        formatted.push({
          role: 'tool',
          content: msg.content,
          tool_call_id: msg.toolCallId,
        });
        continue;
      }

      const entry: Record<string, unknown> = { role: msg.role, content: msg.content };
      // ADR-115: Ollama принимает изображения массивом base64 в поле
      // `images` сообщения (без data-URI). Остальные типы (audio/pdf/video)
      // здесь не кодируются: модель без соответствующей capability их не
      // увидит — гидратация заранее отбрасывает/обрабатывает aux-моделью.
      if (msg.attachments?.length) {
        const images = msg.attachments
          .filter((attachment) => attachment.mime.toLowerCase().startsWith('image/'))
          .map((attachment) => attachment.base64);
        if (images.length > 0) entry.images = images;
      }
      if (msg.toolUse) {
        // Старые сессии хранят arguments строкой — приводим к объекту
        // перед отправкой, иначе Ollama вернёт 400.
        //
        // `index` — служебный ключ сборки стрима (`tool-calls.ts`), в протоколе
        // его нет: на провод он не уходит (паритет с `OpenAIProvider`/
        // `RemoteProvider` — часть провайдеров/прокси отвергает лишнее поле в
        // `tool_calls` истории).
        entry.tool_calls = msg.toolUse.map((raw) => {
          const { index: _index, ...tc } = raw;
          const fn = tc.function as Record<string, unknown> | undefined;
          if (!fn || typeof fn.arguments === 'undefined') return tc;
          return {
            ...tc,
            function: {
              ...fn,
              arguments: this._normalizeToolArguments(fn.arguments),
            },
          };
        });
      }
      formatted.push(entry);
    }

    return formatted;
  }

  private _parseResponse(
    data: Record<string, unknown>,
    debugCollector?: DebugCollector,
  ): LLMResponse {
    const message = data.message as Record<string, unknown> | undefined;
    const content = String(message?.content ?? '');
    const reasoning = message?.thinking as string | undefined;

    if (reasoning) debugCollector?.captureReasoning(reasoning);

    let toolCalls: Record<string, unknown>[] | undefined;
    if (message?.tool_calls) {
      toolCalls = (message.tool_calls as Record<string, unknown>[]).map((tc) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: (tc.function as Record<string, unknown>)?.name,
          // Строку → объект, чтобы в сессию сохранялись объекты (единообразие)
          // и повторная отправка не ломалась.
          arguments: this._normalizeToolArguments(
            (tc.function as Record<string, unknown>)?.arguments,
          ),
        },
      }));
    }

    const inputTokens = (data.prompt_eval_count as number) || 0;
    const outputTokens = (data.eval_count as number) || 0;
    // ADR-070 §2.3: у Ollama cache-полей нет — cacheRead/cacheWrite = 0.
    const parsedUsage: TokenUsage = {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    return {
      content,
      model: this.model,
      usage: parsedUsage,
      toolCalls,
      reasoning,
      // Причина завершения (`done_reason`) — нестримовый ответ; нет поля —
      // ничего не заполняем (поведение прежних версий).
      finishReason: normalizeOllamaFinishReason(data.done_reason),
    };
  }

  private _formatTools(tools: Record<string, unknown>[]): Record<string, unknown>[] {
    return tools.map((tool) => {
      if (tool.type === 'function' && tool.function) return tool;
      return {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || '',
          parameters: tool.parameters || tool.input_schema || {},
        },
      };
    });
  }

  private _handleErrors(statusCode: number, errorText: string): void {
    // Наружу тело уходит только очищенным (паритет с anthropic/openai):
    // разметка HTML-страницы шлюза в контексте модели бесполезна, а `<` из неё
    // мог разорвать XML-конверт `execution_stopped`. Разбор статусов — по
    // СЫРОМУ тексту, логика не меняется.
    const detail = sanitizeProviderErrorBody(errorText);
    if (statusCode === 400) {
      const lower = errorText.toLowerCase();
      if (lower.includes('context') || lower.includes('length') || lower.includes('token')) {
        throw new ContextLengthExceededError();
      }
      throw new Error(`Ollama bad request: ${detail}`);
    }
    if (statusCode === 429) {
      // `Retry-After` здесь сознательно не разбирается: маппинг идёт по статусу, а
      // заголовок на этом уровне не передаётся — паузу даёт эскалация
      // `retryDelayMs` для `rate_limit` (`engine/llm-error.ts`).
      throw new RateLimitError();
    }
    warning('OLLAMA', `HTTP ${statusCode}: ${detail}`);
  }
}
