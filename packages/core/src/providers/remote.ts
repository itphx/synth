// RemoteProvider — виртуальный LLM-провайдер гибридного режима (Часть 6).
// Локальный core ходит за LLM через серверный /api/v2/llm/chat/completions
// (LLM Proxy backend, OpenAI-совместимый): все LLM-запросы проходят централизованно
// через backend (gateway ADR-036 применяется на сервере).
//
// Токен берётся из:
//   1. this.getToken (конструктор) — обычно RemoteSession.getToken (авто-refresh);
//   2. реестра setRemoteTokenProvider (для провайдеров, созданных через ProviderFactory);
//   3. this.apiKey как последний fallback.
// Если токена нет — ProviderError (оркестратор не ретраит бесконечно).

import type { LLMChunk, LLMResponse, ReasoningLevel, TokenUsage } from '@itphx/synth-shared';
import { effortForReasoningLevel } from '@itphx/synth-shared';
import { BaseProvider, resolveSystemPromptText, type LLMMessage, type SystemPromptInput, type CancellationToken, type ChatOptions } from './base.js';
import { ProviderError, ContextLengthExceededError, RateLimitError, RemoteAuthExpiredError } from './exceptions.js';
import { normalizePromptUsage, parseUsageCost } from './usage.js';
import { accumulateToolCalls, createToolCallsAccumulator } from './tool-calls.js';
import { info, warning } from '../logger.js';
import { t as sm } from '../engine/system-messages.js';
// ADR-099: запросы к backend-прокси — через единый транспорт доверия TLS/CA.
import { egressFetch } from '../security/tls.js';
// Причина сетевой ошибки undici (`ECONNRESET`, `UND_ERR_SOCKET`, …) живёт в
// `error.cause.code` — без неё «fetch failed» не подсказывает, что чинить.
import { extractTransportErrorCode } from '../remote/transport-error.js';
import type { DebugCollector } from '../debug.js';

/** Параметры RemoteProvider. url — базовый URL backend (без /api/v2). */
export interface RemoteProviderOptions {
  url: string;
  apiKey: string;
  model: string;
  /** Поставщик токена для Authorization: Bearer (обычно RemoteSession.getToken). */
  getToken?: () => Promise<string | null>;
  timeout?: number;
  temperature?: number;
  maxTokens?: number;
  name?: string;
  type?: string;
  /**
   * Имя провайдера НА СЕРВЕРЕ (отправляется в теле LLM Proxy, чтобы backend
   * резолвил явного провайдера). В отличие от name — локального имени, по
   * которому резолвится токен/движок. По умолчанию совпадает с name (зеркала
   * серверных провайдеров называются их настоящими именами).
   */
  provider?: string;
  /**
   * ADR-117: уровень размышлений, с которым создан провайдер (из сессии при
   * создании в пуле). Используется как fallback для `reasoning_effort`, когда
   * вызов не передал явный `ChatOptions.effort` (иначе поле терялось бы у
   * путей, которые опции не собирают).
   */
  reasoningLevel?: ReasoningLevel;
}

/** Путь LLM Proxy на backend. */
const LLM_PROXY_PATH = '/api/v2/llm/chat/completions';

/**
 * Реестр поставщиков токена для RemoteProvider, созданных через ProviderFactory
 * (фабрика не передаёт getToken). Заполняется при инъекции remote-провайдера
 * в createStandaloneApp; живёт in-memory, в store не пишется.
 */
const REMOTE_TOKEN_PROVIDERS = new Map<string, () => Promise<string | null>>();

/** Зарегистрировать поставщика токена для RemoteProvider по имени провайдера. */
export function setRemoteTokenProvider(name: string, getToken: () => Promise<string | null>): void {
  REMOTE_TOKEN_PROVIDERS.set(name.toLowerCase(), getToken);
}

/** Удалить поставщика токена (при отключении remote-провайдера). */
export function removeRemoteTokenProvider(name: string): void {
  REMOTE_TOKEN_PROVIDERS.delete(name.toLowerCase());
}

/** Сброс реестра (для тестов). */
export function clearRemoteTokenProviders(): void {
  REMOTE_TOKEN_PROVIDERS.clear();
}

function lookupRemoteTokenProvider(name: string): (() => Promise<string | null>) | undefined {
  return REMOTE_TOKEN_PROVIDERS.get(name.toLowerCase());
}

export class RemoteProvider extends BaseProvider {
  private readonly _getToken?: () => Promise<string | null>;
  /** Имя серверного провайдера для тела LLM Proxy (по умолчанию — локальное name). */
  private readonly _providerName?: string;

  constructor(opts: RemoteProviderOptions) {
    super({
      url: opts.url,
      apiKey: opts.apiKey,
      model: opts.model,
      timeout: opts.timeout,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      name: opts.name ?? 'synth-remote',
      type: opts.type ?? 'remote',
      reasoningLevel: opts.reasoningLevel,
    });
    this._getToken = opts.getToken;
    this._providerName = opts.provider ?? opts.name;
  }

  getProviderName(): string {
    return this.name;
  }

  async chat(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    _stream?: boolean,
    debugCollector?: DebugCollector,
    options?: ChatOptions,
  ): Promise<LLMResponse> {
    info('REMOTE', `чат: model=${this.model}, сообщений=${messages.length}`);

    const resp = await this._request(messages, systemPrompt, tools, false, undefined, options);
    const data = (await resp.json()) as Record<string, unknown>;
    debugCollector?.captureApiResponse(data);
    debugCollector?.captureRawModelResponse(JSON.stringify(data));

    return this._parseResponse(data);
  }

  async *chatAsync(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    debugCollector?: DebugCollector,
    cancellationToken?: CancellationToken,
    options?: ChatOptions,
  ): AsyncGenerator<LLMChunk> {
    info('REMOTE', `чатAsync: model=${this.model}, сообщений=${messages.length}`);

    let accumulatedContent = '';
    let accumulatedReasoning = '';
    let accumulatedUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    // Группировка дельт `tool_calls`: `index` → `id` → продолжение текущего
    // вызова (см. `tool-calls.ts`). Раньше искали только по `index`, и без него
    // все вызовы схлопывались в один.
    const toolCalls = createToolCallsAccumulator();

    const controller = new AbortController();
    // Таймаут — на заголовки и ПЕРВЫЙ чанк тела (как в OpenAIProvider):
    // backend проксирует заголовки сразу, а тело длинной генерации может
    // молча не начаться. Как только пришёл первый чанк, таймер снимается —
    // дальше стрим длится сколько нужно.
    const timer = setTimeout(() => controller.abort(), this.timeout * 1000);
    const startedAt = Date.now();
    let firstChunkReceived = false;
    let bytesReceived = 0;
    let chunkCount = 0;
    // Номер разобранной строки `data:` — для диагностики битых чанков (без
    // содержимого аргументов).
    let lineSeq = 0;

    // Кнопка «Стоп»: отмена пользователя немедленно прерывает fetch/reader.read().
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

    let resp: Response;
    try {
      resp = await this._request(messages, systemPrompt, tools, true, controller.signal, options);
    } catch (e) {
      clearTimeout(timer);
      // Отмена пользователя — молча завершаем генератор.
      if (cancellationToken?.cancelled || cancellationToken?.interrupted) return;
      // Таймаут/обрыв до начала стрима: AbortError от нашего таймера.
      // Это именно таймаут заголовков — не путать с ожиданием первого чанка.
      if (e instanceof Error && e.name === 'AbortError') {
        throw new ProviderError(`Таймаут удалённого LLM-провайдера (${this.timeout}с)`, this.name);
      }
      throw e;
    }

    if (!resp.body) {
      clearTimeout(timer);
      throw new ProviderError('Нет тела ответа от удалённого LLM-провайдера', this.name);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // ADR-117: `finish_reason` — признак корректного завершения стрима.
    // Backend-прокси всегда шлёт финальный чанк `finish_reason:'stop'`
    // (routes/llm.ts), поэтому закрытие без него = недописанный ответ.
    let finishReasonSeen = false;
    // `[DONE]` завершает весь стрим, а не только внутренний проход по строкам.
    let streamDone = false;

    try {
      while (true) {
        if (cancellationToken?.cancelled || cancellationToken?.interrupted) {
          reader.cancel();
          break;
        }

        const { done, value } = await reader.read();
        if (done) break;

        bytesReceived += value.byteLength;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;

          const dataStr = trimmed.slice(5).trim();
          if (dataStr === '[DONE]') {
            streamDone = true;
            break;
          }

          lineSeq += 1;
          try {
            const chunkData = JSON.parse(dataStr) as Record<string, unknown>;
            chunkCount += 1;
            debugCollector?.captureRawModelResponse(dataStr);

            // Ошибка провайдера в середине стрима: backend шлёт
            // data: {error:{code,message}} и закрывает поток.
            if (chunkData.error && typeof chunkData.error === 'object') {
              const err = chunkData.error as Record<string, unknown>;
              throw this.mapError(502, String(err.code ?? ''), String(err.message ?? 'Ошибка удалённого LLM-провайдера'));
            }

            const choices = chunkData.choices as Array<Record<string, unknown>> | undefined;
            const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
            const rawFinishReason = choices?.[0]?.finish_reason;
            if (rawFinishReason) finishReasonSeen = true;

            if (delta) {
              if (delta.reasoning_content && typeof delta.reasoning_content === 'string') {
                if (delta.reasoning_content === '.' || delta.reasoning_content === '.\n') continue;
                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  clearTimeout(timer);
                }
                accumulatedReasoning += delta.reasoning_content;
                yield {
                  content: '',
                  isFinal: false,
                  usage: accumulatedUsage,
                  reasoning: accumulatedReasoning,
                };
              }

              if (delta.content && typeof delta.content === 'string') {
                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  clearTimeout(timer);
                }
                accumulatedContent += delta.content;
                yield {
                  content: delta.content,
                  isFinal: false,
                  usage: accumulatedUsage,
                  reasoning: accumulatedReasoning || undefined,
                };
              }

              if (delta.tool_calls) {
                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  clearTimeout(timer);
                }
                accumulateToolCalls(toolCalls, delta.tool_calls);
              }
            }

            if (chunkData.usage) {
              accumulatedUsage = this._parseUsage(chunkData.usage as Record<string, unknown>);
            }
          } catch (e) {
            // Ошибки классификации (ProviderError и т.п.) пробрасываем наружу —
            // иначе генератор «успешно» завершится с пустым ответом.
            if (e instanceof ProviderError || e instanceof ContextLengthExceededError || e instanceof RateLimitError) {
              throw e;
            }
            // Невалидный JSON — пропускаем строку, но не молча: битый чанк
            // терял бы вызов/аргументы без следа в логе. Содержимое (текст,
            // аргументы) не пишем — только номер чанка и длину строки.
            warning(
              'REMOTE',
              `Битый чанк стрима #${lineSeq}: не разобран JSON (${dataStr.length} символов) — пропущен`,
            );
            continue;
          }
        }

        if (streamDone) break;
      }
    } catch (e) {
      // Ошибки чтения стрима (обрыв/AbortError) пробрасываем наружу.
      // При пользовательской отмене и при прерывании генерации (ADR-104)
      // молча выходим — отмена не превращается в ошибку.
      if (!cancellationToken?.cancelled && !cancellationToken?.interrupted) {
        if (e instanceof ProviderError || e instanceof ContextLengthExceededError || e instanceof RateLimitError) {
          throw e;
        }
        // Наш таймер истёк до первого чанка: заголовки уже пришли, а тело
        // молчит. Это НЕ таймаут заголовков — отдельный, понятный текст.
        if (!firstChunkReceived && e instanceof Error && e.name === 'AbortError') {
          throw new ProviderError(
            `Удалённый LLM-провайдер не прислал первый чанк за ${this.timeout}с`,
            this.name,
          );
        }
        throw this._describeTransportFailure('body', e, {
          startedAt,
          chunkCount,
          bytesReceived,
        });
      }
    } finally {
      reader.releaseLock();
      clearTimeout(timer);
    }

    if (!cancellationToken?.cancelled && !cancellationToken?.interrupted) {
      // ADR-117: полный стрим — это либо финальный чанк с `finish_reason`
      // (наш backend всегда шлёт `'stop'`), либо стандартный SSE-маркер
      // `[DONE]` (сторонний/старый OpenAI-совместимый прокси может не слать
      // финальный чанк). `[DONE]` нашего прокси приходит и после error-чанка,
      // но error-чанк обрабатывается и бросает раньше — поэтому `[DONE]`
      // безопасно считать признаком завершения. Ошибка — только при тихом
      // закрытии: нет ни `finish_reason`, ни `[DONE]`.
      // `finish_reason` в тексте → `UNRECOVERABLE_PATTERNS` (повтор не поможет).
      if (!finishReasonSeen && !streamDone) {
        throw new ProviderError(
          'Удалённый LLM-провайдер закрыл стрим без finish_reason (недописанный ответ)',
          this.name,
        );
      }

      debugCollector?.captureApiResponse({
        usage: accumulatedUsage,
        model: this.model,
        tool_calls: toolCalls.calls.length ? toolCalls.calls : undefined,
      });

      yield {
        content: accumulatedContent || '',
        isFinal: true,
        usage: accumulatedUsage,
        toolCalls: toolCalls.calls.length ? toolCalls.calls : undefined,
        reasoning: accumulatedReasoning || undefined,
        model: this.model,
      };
    }
  }

  /**
   * Маппинг ошибок LLM Proxy (backend) на исключения ядра.
   * Ошибки: { error: { code, message } }, статусы 400/404/429/401/502.
   */
  mapError(status: number, code?: string, message?: string): Error {
    const codeLower = (code || '').toLowerCase();
    const text = (message || '').toLowerCase();

    if (status === 404 || codeLower === 'model_not_found') {
      return new ProviderError(`Модель не найдена на удалённом сервере: ${message ?? `HTTP ${status}`}`, this.name);
    }
    if (status === 429 || codeLower === 'rate_limited') {
      return new RateLimitError(message || undefined);
    }
    if (status === 400 || codeLower === 'context_length_exceeded' || text.includes('context length')) {
      return new ContextLengthExceededError(message || undefined);
    }
    if (status === 401 || codeLower === 'unauthorized') {
      return new ProviderError('Не авторизован на удалённом сервере (токен истёк?)', this.name);
    }
    return new ProviderError(message || `Удалённый LLM-провайдер вернул ошибку HTTP ${status}`, this.name);
  }

  /** Модели подтягиваются через models-роут backend — список не нужен. */
  async listModels(): Promise<string[]> {
    return [];
  }

  /**
   * POST /api/v2/llm/chat/completions (OpenAI-совместимый).
   * Возвращает raw Response: для chat() — JSON, для chatAsync() — SSE-стрим.
   */
  private async _request(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    stream?: boolean,
    signal?: AbortSignal,
    options?: ChatOptions,
  ): Promise<Response> {
    const token = await this._resolveToken();
    const base = this.url.replace(/\/api\/v2\/?$/, '').replace(/\/+$/, '');
    const url = `${base}${LLM_PROXY_PATH}`;
    const body = this._buildBody(messages, systemPrompt, tools, stream, options);

    // Таймер заголовков живёт только у non-stream вызова: в стриме фазу
    // заголовков и первого чанка покрывает таймер chatAsync (один на запрос),
    // второй контроллер здесь был no-op и путал фазу.
    const controller = signal ? undefined : new AbortController();
    const timer = controller
      ? setTimeout(() => controller.abort(), this.timeout * 1000)
      : undefined;
    const effectiveSignal = signal ?? controller!.signal;
    const startedAt = Date.now();

    try {
      const resp = await egressFetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: effectiveSignal,
      });

      if (!resp.ok) {
        const errorBody = (await resp.json().catch(() => null)) as
          | { error?: { code?: string; message?: string } }
          | null;
        const code = errorBody?.error?.code;
        const message = errorBody?.error?.message ?? `HTTP ${resp.status}`;
        throw this.mapError(resp.status, code, message);
      }
      return resp;
    } catch (err) {
      // Уже классифицированные ошибки провайдера не трогаем.
      if (err instanceof ProviderError || err instanceof ContextLengthExceededError || err instanceof RateLimitError) {
        throw err;
      }
      // Таймаут нашего таймера (когда сигнал не передан извне).
      if (err instanceof Error && err.name === 'AbortError' && !signal?.aborted) {
        throw new ProviderError(`Таймаут удалённого LLM-провайдера (${this.timeout}с)`, this.name);
      }
      throw this._describeTransportFailure('headers', err, {
        startedAt,
        chunkCount: 0,
        bytesReceived: 0,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Диагностика транспортной ошибки (undici/fetch): причина лежит в
   * `error.cause.code`. Пишем в лог фазу/время/объём (без секретов) и
   * возвращаем ошибку с ИСХОДНЫМ текстом + кодом в скобках — `classifyLlmError`
   * продолжает видеть `fetch failed` и относит сбой к сетевым.
   */
  private _describeTransportFailure(
    phase: 'headers' | 'body',
    err: unknown,
    meta: { startedAt: number; chunkCount: number; bytesReceived: number },
  ): Error {
    const code = extractTransportErrorCode(err);
    const message = err instanceof Error ? err.message : String(err);
    if (code !== undefined) {
      warning(
        'REMOTE',
        `транспортная ошибка (${phase}): provider=${this.name}, model=${this.model}, code=${code}, `
          + `elapsed_ms=${Date.now() - meta.startedAt}, chunks=${meta.chunkCount}, bytes=${meta.bytesReceived}`,
      );
    }
    if (code === undefined || message.includes(code)) {
      return err instanceof Error ? err : new Error(message);
    }
    return new Error(`${message} (${code})`, { cause: err });
  }

  private async _resolveToken(): Promise<string> {
    let token: string | null = null;
    let providerMissing = false;
    if (this._getToken) {
      token = await this._getToken();
      if (!token) {
        warning('REMOTE', `Поставщик токена вернул null (сессия на сервере истекла?) — провайдер ${this.name}`);
      }
    } else {
      const registered = lookupRemoteTokenProvider(this.name);
      if (registered) {
        token = await registered();
        if (!token) {
          warning('REMOTE', `Поставщик токена вернул null (сессия на сервере истекла?) — провайдер ${this.name}`);
        }
      } else {
        providerMissing = true;
        token = this.apiKey || null;
      }
    }
    if (!token) {
      // Пользователю — один понятный текст (ADR-041): частая причина в гибриде —
      // истёкшая серверная сессия. Диагностика различается в логе выше.
      if (providerMissing) {
        warning('REMOTE', `Нет зарегистрированного поставщика токена (провайдер не зеркало / гибрид отключён) — провайдер ${this.name}`);
      }
      throw new RemoteAuthExpiredError(sm('router.remote_auth_expired'), this.name);
    }
    return token;
  }

  private _buildBody(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
    tools?: Record<string, unknown>[],
    stream?: boolean,
    options?: ChatOptions,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: this._formatMessages(messages, systemPrompt),
    };
    this._applyTemperature(body);
    if (stream) body.stream = true;
    // ADR-070: просим backend-proxy отдать usage в стриме (как OpenAIProvider),
    // иначе live-статистика remote-провайдера до финального чанка недоступна.
    if (stream) body.stream_options = { include_usage: true };
    if (tools?.length) {
      body.tools = tools;
      // OpenAI-совместимое поле прокси; без инструментов не отправляем.
      if (options?.toolChoice) body.tool_choice = options.toolChoice;
    }
    if (this.maxTokens && this.maxTokens > 0) body.max_tokens = this.maxTokens;
    // ADR-117: тир усилия в OpenAI-совместимом поле прокси (`reasoning_effort`).
    // Приоритет: явный `ChatOptions.effort` → tier из `reasoningLevel`; нет
    // значения — поля в теле нет (старый сервер поле просто не знает: схема
    // запроса не strict, неизвестный ключ отбрасывается — деградация аддитивная).
    // Guard `compatibility.supportsEffortUpdates` применяет удалённая сторона:
    // у неё есть каталог провайдера/модели, а решение всё равно за ней.
    const effort = options?.effort ?? effortForReasoningLevel(this.reasoningLevel);
    if (effort) body.reasoning_effort = effort;
    // ADR-070 §2.2: prompt_cache_key пробрасывается на backend LLM Proxy, который
    // исполняет провайдера с этим именем; при cachePolicy:'none' — не отправляем.
    if (
      typeof systemPrompt === 'object'
      && systemPrompt !== null
      && systemPrompt.cachePolicy !== 'none'
      && systemPrompt.cacheKey
    ) {
      body.prompt_cache_key = systemPrompt.cacheKey;
    }
    // Явный провайдер: backend исполняет своего провайдера с этим именем
    // (см. chatCompletionsSchema.provider в routes/llm.ts backend).
    if (this._providerName) body.provider = this._providerName;
    return body;
  }

  /**
   * OpenAI-формат сообщений для LLM Proxy. В отличие от OpenAIProvider здесь
   * content — всегда строка (схема backend chatCompletionsSchema требует string).
   */
  private _formatMessages(
    messages: LLMMessage[],
    systemPrompt?: SystemPromptInput,
  ): Array<Record<string, unknown>> {
    const formatted: Array<Record<string, unknown>> = [];

    const systemText = resolveSystemPromptText(systemPrompt);
    if (systemText) {
      formatted.push({ role: 'system', content: systemText });
    }

    for (const msg of messages) {
      if (msg.disabled) continue;
      if (msg.role === 'info' || msg.role === 'model') continue;

      const entry: Record<string, unknown> = {
        role: msg.role,
        content: msg.content,
      };

      if (msg.toolUse) {
        // Нормализация function.arguments: объект → JSON-строка (как в OpenAIProvider).
        // `index` — служебный ключ сборки стрима (`tool-calls.ts`), в протоколе
        // его нет: на провод не уходит.
        entry.tool_calls = msg.toolUse.map((raw) => {
          const { index: _index, ...tc } = raw;
          const fn = tc.function as Record<string, unknown> | undefined;
          if (!fn || typeof fn.arguments !== 'object' || fn.arguments === null) return tc;
          try {
            return {
              ...tc,
              function: { ...fn, arguments: JSON.stringify(fn.arguments) },
            };
          } catch {
            return tc;
          }
        });
      }
      if (msg.toolCallId) entry.tool_call_id = msg.toolCallId;
      if (msg.role === 'assistant' && msg.reasoning) {
        entry.reasoning_content = msg.reasoning;
      }

      formatted.push(entry);
    }

    return formatted;
  }

  private _parseResponse(data: Record<string, unknown>): LLMResponse {
    const choices = data.choices as Array<Record<string, unknown>> | undefined;
    const message = choices?.[0]?.message as Record<string, unknown> | undefined;
    const content = String(message?.content ?? '');
    const toolCalls = message?.tool_calls as Record<string, unknown>[] | undefined;
    const reasoning = message?.reasoning_content as string | undefined;

    return {
      content,
      model: this.model,
      usage: this._parseUsage(data.usage as Record<string, unknown> | undefined),
      toolCalls,
      reasoning: reasoning || undefined,
    };
  }

  /**
   * ADR-070 §2.3: backend LLM Proxy отдаёт OpenAI-совместимый usage; cache read
   * приходит в `prompt_tokens_details.cached_tokens` (fallback — Anthropic-поле
   * `cache_read_input_tokens`), cache write — `cache_creation_input_tokens`.
   *
   * Семантика `prompt_tokens` за прокси — та же, что у нижележащего провайдера:
   * cloud.ru Foundation Models отдаёт **только некэшированную** часть, поэтому
   * нормализация общая с `OpenAIProvider` (`normalizePromptUsage`: явный флаг
   * `cacheTokensInPrompt` → авто-детект по ответу → OpenAI-семантика).
   */
  private _parseUsage(usage?: Record<string, unknown>): TokenUsage {
    if (!usage) {
      return { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    }
    const completionDetails = usage.completion_tokens_details as Record<string, number> | undefined;
    const promptDetails = usage.prompt_tokens_details as Record<string, number> | undefined;
    const normalized = normalizePromptUsage({
      promptTokens: (usage.prompt_tokens as number) || 0,
      cachedTokens: promptDetails?.cached_tokens
        ?? (usage.cache_read_input_tokens as number)
        ?? 0,
      outputTokens: (usage.completion_tokens as number) || 0,
      totalTokens: (usage.total_tokens as number) || 0,
      cacheTokensInPrompt: this.compatibility?.cacheTokensInPrompt,
    });
    const cost = parseUsageCost(usage);
    return {
      inputTokens: normalized.inputTokens,
      outputTokens: normalized.outputTokens,
      totalTokens: normalized.totalTokens,
      cacheReadTokens: normalized.cacheReadTokens,
      cacheWriteTokens: (usage.cache_creation_input_tokens as number) || 0,
      reasoningTokens: completionDetails?.reasoning_tokens || 0,
      ...(cost ? { cost } : {}),
    };
  }
}
