import type { AttachmentModality } from '../model-metadata.js';

// --- Currency ---
/** Валюта цен моделей. Отсутствует у модели → валюта провайдера → USD. */
export const CURRENCIES = ['RUB', 'USD', 'CNY'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** Проверка, что значение — допустимая валюта (RUB/USD/CNY). */
export function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (CURRENCIES as readonly string[]).includes(value);
}

/** Ленивый разбор валюты: неизвестное значение → undefined. */
export function parseCurrency(value: unknown): Currency | undefined {
  return isCurrency(value) ? value : undefined;
}

/** Результат строгого разбора поля `currency` из тела запроса. */
export type CurrencyInputResult =
  | { ok: true; currency: Currency | undefined }
  | { ok: false };

/**
 * Строгий разбор поля `currency`:
 * - `undefined` — поле не передано (сохранить existing);
 * - `null`/`''` — явно очистить (undefined);
 * - валидная валюта — принять;
 * - иная непустая строка — ошибка (`ok: false`), чтобы не терять значение молча.
 */
export function parseCurrencyInput(raw: unknown, existing?: Currency): CurrencyInputResult {
  if (raw === null || raw === '') return { ok: true, currency: undefined };
  if (raw === undefined) return { ok: true, currency: existing };
  return isCurrency(raw) ? { ok: true, currency: raw } : { ok: false };
}

/** Присутствуют ли в теле запроса ценовые поля (snake_case или camelCase). */
export function hasPriceInput(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return 'input_price' in b || 'inputPrice' in b
    || 'output_price' in b || 'outputPrice' in b
    || 'cache_read_price' in b || 'cacheReadPrice' in b
    || 'cache_write_price' in b || 'cacheWritePrice' in b;
}

// --- Совместимость провайдеров/моделей (слой как в opencode) ---

/**
 * Поле лимита вывода в теле запроса OpenAI-совместимого протокола.
 *
 * Наш дефолт — `max_tokens` (намеренное отличие от opencode, где дефолт
 * `max_completion_tokens`): локальные и кастомные OpenAI-совместимые серверы
 * часто не знают `max_completion_tokens`, и молчаливая смена дефолта ломала бы
 * их. `max_completion_tokens` отправляется только при **явном** значении.
 */
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

/**
 * Формат inline-маркеров prompt-cache в теле OpenAI-совместимого запроса
 * (`cache_control: { type: 'ephemeral' }` на частях контента и на
 * tool-дефинишнах) — аналог `cacheFormat` в opencode
 * (`packages/ai/src/cache-policy.ts`).
 *
 *  - `anthropic` — полный AUTO-набор: последний tool-дефинишн, system-блок и
 *    граница последнего сообщения (`tail: 1`);
 *  - `alibaba` — QWEN-набор: system-блок и граница последнего сообщения,
 *    **без** маркера на tools (Qwen кеширует tools вместе с system-промптом и
 *    игнорирует маркеры на дефинишнах).
 *
 * Не задан — inline-маркеры не ставятся, работает прежний механизм:
 * implicit prefix caching через `prompt_cache_key`.
 */
export type CacheFormat = 'anthropic' | 'alibaba';

/** Канонические значения `cacheFormat` (для валидации входных данных API). */
export const CACHE_FORMATS = ['anthropic', 'alibaba'] as const;

/** Проверка, что значение — допустимый формат inline-маркеров кэша. */
export function isCacheFormat(value: unknown): value is CacheFormat {
  return typeof value === 'string' && (CACHE_FORMATS as readonly string[]).includes(value);
}

/**
 * Форма поля `content` в сообщениях OpenAI-совместимого запроса (ADR-117).
 *
 *  - `string` (**дефолт**) — каноническая форма Chat Completions: `content`
 *    строкой; массив частей появляется только когда у сообщения есть
 *    media-вложения (ADR-115). Строгие парсеры (magnitude на Rust/serde)
 *    отвергают массив текстовых частей: `400 invalid type: sequence, expected
 *    a string`;
 *  - `parts` — legacy-поведение: текстовый контент **всегда** массивом частей
 *    (`[{type:'text', text}, ...media]`) для system/assistant/user; пустой
 *    текст — без текстовой части. Escape hatch для шлюзов, которые ждут
 *    массив частей (например, чтобы inline-маркеры кэша жили на части).
 */
export type ContentFormat = 'string' | 'parts';

/** Канонические значения `contentFormat` (для валидации входных данных API). */
export const CONTENT_FORMATS = ['string', 'parts'] as const;

/** Проверка, что значение — допустимый формат контента сообщений. */
export function isContentFormat(value: unknown): value is ContentFormat {
  return typeof value === 'string' && (CONTENT_FORMATS as readonly string[]).includes(value);
}

/**
 * Аудио-контейнеры, которые транспорт провайдера принимает **нативно**
 * (блок `input_audio`/`audio` в теле запроса — без aux-модели и конвертации).
 *
 * ADR-115 × ADR-117: перечень приходит **данными** (`compatibility`), а не из
 * URL провайдера. Значение по умолчанию — эвристика по типу/хосту, но любая
 * запись каталога может перекрыть его явно.
 */
export type NativeAudioFormat = 'wav' | 'mp3' | 'ogg';

/** Канонический набор нативных аудио-форматов (для валидации и UI). */
export const NATIVE_AUDIO_FORMATS = ['wav', 'mp3', 'ogg'] as const;

/**
 * Явные особенности протокола провайдера/модели (аналог `Compatibility` в
 * opencode, `packages/schema/src/model-compatibility.ts`).
 *
 * Один и тот же контракт объявлен на двух уровнях: `ProviderConfig.compatibility`
 * (дефолты для всех моделей провайдера) и `ModelConfig.compatibility`
 * (перекрывает провайдерские поля точечно).
 */
export interface ModelCompatibility {
  /**
   * Имя поля reasoning в assistant-сообщениях openai-chat.
   * По умолчанию `'reasoning_content'` (DeepSeek); OpenRouter/RouterAI — `'reasoning'`.
   */
  reasoningField?: string;
  /**
   * Требовать поле reasoning у **каждого** assistant-сообщения, даже пустым
   * (thinking-режим DeepSeek: `reasoning_content` обязателен в истории).
   */
  requireReasoning?: boolean;
  /** Поле лимита вывода: `max_tokens` (дефолт) | `max_completion_tokens` (только явно). */
  maxTokensField?: MaxTokensField;
  /** Провайдеру нужен assistant-турн после tool-результатов (Mistral-семейство). */
  requireAssistantAfterTool?: boolean;
  /**
   * Отправлять `stream_options: {include_usage: true}` в стриме
   * (OpenAI-совместимые). Дефолт `true` — как в opencode.
   */
  streamUsage?: boolean;
  /**
   * Семантика `usage.prompt_tokens` в ответе провайдера: входят ли в него
   * кэшированные входные токены.
   *
   *  - `true` (**дефолт**, семантика OpenAI): `prompt_tokens` — весь вход,
   *    `prompt_tokens_details.cached_tokens` — его кэшированная часть;
   *  - `false`: `prompt_tokens` — **только некэшированная** часть, полный вход =
   *    `prompt_tokens + cached_tokens` (семантика ОБРАТНА OpenAI).
   *
   * Живой замер 2026-11-27 (cloud.ru Foundation Models, OpenAI-совместимый):
   * в ответе пришло `{prompt_tokens: 50, prompt_tokens_details: {cached_tokens:
   * 7168}}` — то есть во `prompt_tokens` лежит только некэшированная часть, и
   * без поправки `cacheReadTokens/inputTokens` давало «попадание в кэш > 100%»,
   * а full-input оказывался заниженным.
   *
   * Не задано — **авто-детект по ответу**: `cached_tokens > prompt_tokens`
   * возможно только при «вход без кэша» (у OpenAI-семантики кэш — часть входа),
   * поэтому уже настроенные инстансы исправляются без правки конфига.
   */
  cacheTokensInPrompt?: boolean;
  /**
   * Провайдер понимает `tool_choice`. Дефолт `true`; для нативного Ollama
   * `/api/chat` — `false` (эвристика по `type: 'ollama'`).
   */
  supportsToolChoice?: boolean;
  /**
   * Формат inline-маркеров prompt-cache (`cache_control`). Не задан — маркеры
   * не ставятся, кэш работает через implicit prefix caching
   * (`prompt_cache_key`). Задан — маркеры ставятся, а `prompt_cache_key` **не
   * отправляется**: это разные механизмы, и провайдер, ориентированный на
   * inline-маркеры, полагается только на них (как в opencode).
   *
   * Бюджет — не больше 4 breakpoint'ов на запрос (как `BREAKPOINT_CAP`).
   */
  cacheFormat?: CacheFormat;
  /**
   * Форма поля `content` в сообщениях запроса (ADR-117).
   *
   *  - `string` (**дефолт**) — каноническая форма Chat Completions: system и
   *    assistant — строка, user — строка (массив частей только при
   *    media-вложениях, ADR-115). Строгие парсеры (magnitude на Rust/serde)
   *    отвечают `400 invalid type: sequence, expected a string` на массив
   *    текстовых частей;
   *  - `parts` — legacy-поведение: текстовый контент **всегда** массивом
   *    частей (`[{type:'text', text}, ...media]`) для system/assistant/user;
   *    пустой текст — без текстовой части. Escape hatch для шлюзов, которые
   *    массив частей ждут.
   */
  contentFormat?: ContentFormat;
  /**
   * Требовать `finish_reason` в стриме OpenAI-совместимого протокола.
   * Дефолт **`true`** (как в opencode, `packages/ai/src/protocols/openai-chat.ts`):
   * провайдер, закрывший стрим без `finish_reason`, — недописанный ответ
   * (incomplete-stream). `false` — прежнее толерантное поведение (стрим
   * считается завершённым).
   */
  requireFinishReason?: boolean;
  /**
   * Anthropic 5.x: модель принимает `output_config.effort` (тир усилия,
   * `EffortLevel`). Включение — **только явным значением** (дефолт `false`,
   * авто-эвристики нет): иначе существующие записи каталога начали бы слать
   * поле шлюзам, которые его не знают. При `true` провайдер отправляет
   * `output_config.effort` (из `ChatOptions.effort` либо из `reasoningLevel`)
   * и **не** отправляет `thinking` — у effort-моделей это другой режим
   * (ADR-117).
   */
  supportsEffortUpdates?: boolean;
  /**
   * ADR-115 × ADR-117: транспорт принимает **видеофайл** нативно (блок
   * `video_url` в OpenAI-протоколе), без разбивки на кадры через aux-модель.
   *
   * Дефолт — эвристика по типу/хосту провайдера (RouterAI-совместимые шлюзы);
   * явное `true`/`false` перекрывает её (в т.ч. для не-routerai прокси, который
   * видео тоже понимает — например `itphx`, проверено живым тестом 2026-11-03).
   */
  supportsNativeVideo?: boolean;
  /**
   * ADR-115 × ADR-117: аудио-контейнеры, которые транспорт принимает нативно
   * (блок `input_audio`/`audio`).
   *
   * Явный **пустой массив** — осмысленное значение «ни одного формата» (не
   * «не задано»): перекрывает эвристику, аудио уходит только через aux-модель.
   */
  nativeAudioFormats?: NativeAudioFormat[];
}

/**
 * Дефолты провайдера, наследуемые моделями. Набор полей совпадает с
 * `ModelCompatibility`; отдельный алиас оставлен, чтобы смысл был явным.
 */
export type ProviderCompatibility = ModelCompatibility;

/**
 * Полностью разрешённая совместимость: каждое поле заполнено — явное значение
 * модели → явное значение провайдера → эвристика (или встроенный дефолт).
 */
export interface ResolvedModelCompatibility {
  reasoningField: string;
  requireReasoning: boolean;
  maxTokensField: MaxTokensField;
  requireAssistantAfterTool: boolean;
  streamUsage: boolean;
  /**
   * `usage.prompt_tokens` включает кэш.
   *
   * **Единственное поле резолва, у которого «не задано» — рабочее состояние, а
   * не дефолт** (как `cacheFormat`): `true` — OpenAI-семантика (кэш — часть
   * входа), `false` — провайдер отдаёт «вход без кэша» (cloud.ru Foundation
   * Models), `undefined` — **авто-детект** по самому ответу
   * (`cached_tokens > prompt_tokens`). Подставлять здесь `true` нельзя: объект
   * резолва уходит в конфиг провайдера (`toCoreProviderConfig` на путях
   * `deps.ts`), и подставленный дефолт навсегда отключил бы авто-детект у уже
   * настроенных инстансов. Дефолт `true` применяется только в момент
   * вычисления — `normalizePromptUsage` (`providers/usage.ts`).
   */
  cacheTokensInPrompt?: boolean;
  supportsToolChoice: boolean;
  requireFinishReason: boolean;
  /**
   * Anthropic: слать `output_config.effort` вместо `thinking`. Дефолт `false`
   * (только явное включение — ADR-117).
   */
  supportsEffortUpdates: boolean;
  /**
   * Формат inline-маркеров кэша; `undefined` — маркеры не ставятся (в отличие
   * от прочих полей, «не задано» здесь — осмысленное состояние, а не дефолт).
   */
  cacheFormat?: CacheFormat;
  /**
   * Форма поля `content` в сообщениях запроса (ADR-117). Дефолт `'string'` —
   * каноническая форма Chat Completions (строгие парсеры вроде magnitude
   * отвергают массив текстовых частей); `'parts'` — legacy-поведение
   * (текст всегда массивом частей), включается только явным значением.
   */
  contentFormat: ContentFormat;
  /**
   * ADR-115: транспорт принимает видеофайл нативно (`video_url`).
   * Дефолт — эвристика (RouterAI-совместимые шлюзы), иначе `false`.
   */
  supportsNativeVideo: boolean;
  /**
   * ADR-115: аудио-контейнеры нативного пути (`input_audio`/`audio`).
   * Дефолт — эвристика; пустой массив — «ни одного формата».
   */
  nativeAudioFormats: NativeAudioFormat[];
}

/** Контекст, по которому считаются эвристики совместимости. */
export interface CompatibilityContext {
  /** Тип провайдера (`openai`/`ollama`/`deepseek`/…). */
  providerType?: string;
  /** Имя провайдера как в конфиге. */
  providerName?: string;
  /** Базовый URL (для эвристик вида `deepseek.com`). */
  baseUrl?: string;
  /** Идентификатор модели. */
  modelId?: string;
}

/** Эвристические значения совместимости (применяются только без явных). */
export type CompatibilityHeuristics = Partial<ResolvedModelCompatibility>;

/** Ключи контракта — для валидации входных данных API. */
export const MODEL_COMPATIBILITY_KEYS = [
  'reasoningField',
  'requireReasoning',
  'maxTokensField',
  'requireAssistantAfterTool',
  'streamUsage',
  'cacheTokensInPrompt',
  'supportsToolChoice',
  'cacheFormat',
  'contentFormat',
  'requireFinishReason',
  'supportsEffortUpdates',
  'supportsNativeVideo',
  'nativeAudioFormats',
] as const;

/**
 * RouterAI — прокси с расширениями протоколов (нативное аудио/видео).
 *
 * Единственный носитель host-знания в слое совместимости: **эвристика**
 * умолчания для `supportsNativeVideo`/`nativeAudioFormats`. Сами значения
 * приходят данными (`compatibility`) — этот предикат лишь задаёт дефолт,
 * который любая запись каталога перекрывает явно (ADR-117).
 *
 * Функция чистая (только строка) — `node:*` в shared не тащим.
 */
export function isRouterAiUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'routerai.ru' || host.endsWith('.routerai.ru');
  } catch {
    return false;
  }
}

/**
 * Нативный аудио-контейнер по MIME (ADR-115): `wav`/`mp3`/`ogg`.
 * Прочие MIME (в т.ч. не-аудио) → `null`.
 */
export function nativeAudioFormatForMime(mime: string): NativeAudioFormat | null {
  const normalized = (mime ?? '').toLowerCase().split(';')[0]!.trim();
  if (normalized === 'audio/wav' || normalized === 'audio/x-wav' || normalized === 'audio/wave') return 'wav';
  if (normalized === 'audio/mpeg' || normalized === 'audio/mp3') return 'mp3';
  if (normalized === 'audio/ogg' || normalized === 'audio/opus' || normalized === 'audio/oga') return 'ogg';
  return null;
}

/**
 * Эвристики совместимости — те же, что в opencode
 * (`packages/ai/src/protocols/openai-chat.ts`):
 *
 *  - `requireReasoning`: тип/имя провайдера `deepseek`, URL ~ `deepseek.com`,
 *    модель ~ `deepseek`; провайдер `minimax` или URL ~ `minimax`
 *    (adaptive thinking у MiniMax идёт в тот же бюджет вывода);
 *  - `requireAssistantAfterTool`: Mistral-семейство (`mistral`, `devstral`,
 *    `codestral`, `pixtral`, `mixtral`);
 *  - `supportsToolChoice`: `false` для нативного Ollama (`type: 'ollama'`).
 *
 * `maxTokensField` намеренно **не** эвристируется: наш дефолт — `max_tokens`,
 * `max_completion_tokens` только при явном значении (локальные серверы).
 *
 * **Нативные медиа (ADR-115 × ADR-117).** Матрица «тип провайдера ×
 * RouterAI-совместимый хост» — дефолт для `nativeAudioFormats`/
 * `supportsNativeVideo`:
 *
 * | тип          | RouterAI | nativeAudioFormats | supportsNativeVideo |
 * |--------------|----------|--------------------|---------------------|
 * | openai/generic| да      | wav, mp3, ogg      | `true`              |
 * | openai/generic| нет     | wav, mp3           | `false`             |
 * | anthropic    | да       | wav                | `false`             |
 * | anthropic    | нет      | —                  | `false`             |
 * | прочие       | любой    | —                  | `false`             |
 *
 * Основание — прежнее поведение по хосту: `anthropic` принимает аудио только в
 * `wav` и только у RouterAI (Anthropic-совместимый шлюз на ogg/mp3 отвечает 200,
 * но модель аудио не слышит — такие форматы идут через aux-модель); OpenAI-протокол
 * принимает wav/mp3 всегда, ogg — расширение RouterAI; блок `video_url` знает
 * только RouterAI-совместимый OpenAI-протокол.
 *
 * Живой тест 2026-11-03: не-routerai прокси `itphx`
 * (`https://ai.itphx.ru/api/`) нативное видео **умеет** — старый предикат по
 * хосту давал ложноотрицательный ответ. Отсюда правило: дефолт по хосту —
 * лишь эвристика, а решение принимают **данные** (`compatibility`), которыми
 * провайдер/модель перекрывают эвристику явно.
 */
export function detectCompatibilityHeuristics(
  context: CompatibilityContext,
): CompatibilityHeuristics {
  const type = (context.providerType ?? '').toLowerCase();
  const name = (context.providerName ?? '').toLowerCase();
  const url = (context.baseUrl ?? '').toLowerCase();
  const model = (context.modelId ?? '').toLowerCase();

  const requireReasoning = type === 'deepseek'
    || name === 'deepseek'
    || url.includes('deepseek.com')
    || model.includes('deepseek')
    // MiniMax: adaptive thinking включён на стороне модели и расходует тот же
    // `max_tokens` — без запаса вывода ответ приходит пустым. Определяем по
    // провайдеру/URL, а не по модели: имя `minimax` носят сторонние видео-модели.
    || name === 'minimax'
    || url.includes('minimax');

  const mistral = ['mistral', 'devstral', 'codestral', 'pixtral', 'mixtral']
    .some((family) => model.includes(family));

  // ADR-115: нативные медиа — дефолт по типу протокола и RouterAI-совместимому
  // хосту (см. матрицу в докстринге). Явные значения `compatibility` перекрывают.
  const routerAi = isRouterAiUrl(context.baseUrl ?? '');
  const openAiLike = type === 'openai' || type === 'generic';
  const nativeAudioFormats: NativeAudioFormat[] = openAiLike
    ? (routerAi ? ['wav', 'mp3', 'ogg'] : ['wav', 'mp3'])
    : type === 'anthropic'
      ? (routerAi ? ['wav'] : [])
      : [];
  const supportsNativeVideo = openAiLike && routerAi;

  return {
    requireReasoning,
    requireAssistantAfterTool: mistral,
    supportsToolChoice: type !== 'ollama',
    nativeAudioFormats,
    supportsNativeVideo,
  };
}

/**
 * Наложение слоёв совместимости: `undefined`-поля не перетирают значение.
 * Поздние слои приоритетнее (провайдер → shorthand → модель).
 */
export function mergeModelCompatibility(
  ...layers: Array<ModelCompatibility | undefined>
): ModelCompatibility {
  const merged: Record<string, unknown> = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged as ModelCompatibility;
}

/**
 * Разрешение итоговой совместимости.
 *
 * Порядок: **явное значение модели → явное значение провайдера → эвристика →
 * встроенный дефолт**. `reasoningField`, заданный явно на любом уровне, сам по
 * себе означает `requireReasoning: true` (как в opencode) — если
 * `requireReasoning` не переопределён явно (в т.ч. `false`).
 *
 * Исключения из «встроенного дефолта» — поля, у которых «не задано» само по себе
 * осмысленное состояние: `cacheFormat` (маркеры кэша только явно) и
 * `cacheTokensInPrompt` («авто-детект по ответу провайдера»; дефолт `true`
 * подставляет `normalizePromptUsage`).
 */
export function resolveModelCompatibility(
  providerCompat?: ModelCompatibility,
  modelCompat?: ModelCompatibility,
  heuristics: CompatibilityHeuristics = {},
): ResolvedModelCompatibility {
  const explicitReasoningField = modelCompat?.reasoningField ?? providerCompat?.reasoningField;
  const explicitRequireReasoning = modelCompat?.requireReasoning ?? providerCompat?.requireReasoning;
  const requireReasoning = explicitRequireReasoning
    ?? (explicitReasoningField !== undefined ? true : (heuristics.requireReasoning ?? false));

  return {
    reasoningField: explicitReasoningField ?? heuristics.reasoningField ?? 'reasoning_content',
    requireReasoning,
    maxTokensField: modelCompat?.maxTokensField
      ?? providerCompat?.maxTokensField
      ?? heuristics.maxTokensField
      ?? 'max_tokens',
    requireAssistantAfterTool: modelCompat?.requireAssistantAfterTool
      ?? providerCompat?.requireAssistantAfterTool
      ?? heuristics.requireAssistantAfterTool
      ?? false,
    streamUsage: modelCompat?.streamUsage
      ?? providerCompat?.streamUsage
      ?? heuristics.streamUsage
      ?? true,
    // Семантика `prompt_tokens`: явное значение модели → провайдера → эвристика,
    // иначе `undefined` — «авто-детект по ответу» (дефолт `true` подставляет
    // `normalizePromptUsage` в момент вычисления, а не резолвер: иначе
    // подставленное значение уехало бы в конфиг провайдера и отключило
    // авто-детект — см. `ResolvedModelCompatibility.cacheTokensInPrompt`).
    cacheTokensInPrompt: modelCompat?.cacheTokensInPrompt
      ?? providerCompat?.cacheTokensInPrompt
      ?? heuristics.cacheTokensInPrompt,
    supportsToolChoice: modelCompat?.supportsToolChoice
      ?? providerCompat?.supportsToolChoice
      ?? heuristics.supportsToolChoice
      ?? true,
    // Дефолт — `true` (как в opencode): стрим без `finish_reason` считается
    // недописанным. Явный `false` возвращает толерантное поведение.
    requireFinishReason: modelCompat?.requireFinishReason
      ?? providerCompat?.requireFinishReason
      ?? heuristics.requireFinishReason
      ?? true,
    // Effort-режим Anthropic — только явным значением (без авто-эвристики):
    // включение меняет тело запроса (output_config вместо thinking), и
    // угадывание по модели сломало бы шлюзы без поддержки поля.
    supportsEffortUpdates: modelCompat?.supportsEffortUpdates
      ?? providerCompat?.supportsEffortUpdates
      ?? heuristics.supportsEffortUpdates
      ?? false,
    // Inline-маркеры кэша — только явным значением: эвристики по типу
    // провайдера не ставятся, иначе менялось бы поведение существующих записей.
    cacheFormat: modelCompat?.cacheFormat ?? providerCompat?.cacheFormat ?? heuristics.cacheFormat,
    // Форма `content`: дефолт `'string'` — каноническая форма Chat Completions
    // (строгие парсеры вроде magnitude отвергают массив текстовых частей).
    // `'parts'` — legacy-поведение, включается только явным значением.
    contentFormat: modelCompat?.contentFormat
      ?? providerCompat?.contentFormat
      ?? heuristics.contentFormat
      ?? 'string',
    // ADR-115: нативные медиа — тот же порядок «модель → провайдер → эвристика».
    // Важно: `??` не схлопывает пустой массив (`[]` — не null/undefined), поэтому
    // явный пустой перечень форматов перекрывает эвристику («ни одного»).
    nativeAudioFormats: modelCompat?.nativeAudioFormats
      ?? providerCompat?.nativeAudioFormats
      ?? heuristics.nativeAudioFormats
      ?? [],
    supportsNativeVideo: modelCompat?.supportsNativeVideo
      ?? providerCompat?.supportsNativeVideo
      ?? heuristics.supportsNativeVideo
      ?? false,
  };
}

/** Результат строгого разбора поля `compatibility` из тела запроса. */
export type CompatibilityInputResult =
  | { ok: true; value: ModelCompatibility | undefined }
  | { ok: false; reason: string };

/** Роли инстанса, допустимые в `ModelAccess.allowRoles`/`denyRoles`. */
export const MODEL_ACCESS_ROLES: readonly string[] = ['ADMIN', 'USER', 'LEAD', 'AUDITOR'];

/** Результат строгого разбора поля `access` из тела запроса. */
export type ModelAccessInputResult =
  | { ok: true; value: ModelAccess | undefined }
  | { ok: false; reason: string };

/**
 * Строгий разбор `access` из тела API (форма — как у `compatibility`):
 *
 * - `undefined` — поле не передано (сохранить существующее);
 * - `null` — **снять ограничение** (модель снова доступна всем);
 * - объект — **замена** целиком; пустой объект равнозначен снятию
 *   (`isModelAccessRestricted` = false, ограничения нет);
 * - неизвестное поле, не-массив или нестроковое/пустое значение в списке,
 *   неизвестная роль — ошибка `{ok:false, reason}`: опечатка в ACL не должна
 *   молча превращаться в «ограничения нет» или «никому».
 */
export function parseModelAccessInput(
  raw: unknown,
  existing?: ModelAccess,
): ModelAccessInputResult {
  if (raw === undefined) return { ok: true, value: existing };
  if (raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'access должен быть объектом или null' };
  }

  const source = raw as Record<string, unknown>;
  const roles: Record<'allowRoles' | 'denyRoles', string[]> = { allowRoles: [], denyRoles: [] };
  const ids: Record<'allowUsers' | 'allowGroups', string[]> = { allowUsers: [], allowGroups: [] };
  const isRoleField = (key: string): key is 'allowRoles' | 'denyRoles' => key === 'allowRoles' || key === 'denyRoles';
  const isIdField = (key: string): key is 'allowUsers' | 'allowGroups' => key === 'allowUsers' || key === 'allowGroups';
  for (const key of Object.keys(source)) {
    if (!isRoleField(key) && !isIdField(key)) {
      return { ok: false, reason: `access.${key}: неизвестное поле` };
    }
    const value = source[key];
    if (value === null || value === undefined) continue;
    if (!Array.isArray(value)) {
      return { ok: false, reason: `access.${key} должен быть массивом строк` };
    }
    const items: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') {
        return { ok: false, reason: `access.${key}: ожидается строка, получено ${typeof item}` };
      }
      const entry = item.trim();
      if (entry === '') {
        return { ok: false, reason: `access.${key}: пустая строка в списке` };
      }
      if (isRoleField(key) && !MODEL_ACCESS_ROLES.includes(entry)) {
        return {
          ok: false,
          reason: `access.${key}: неизвестная роль «${entry}» (допустимы ${MODEL_ACCESS_ROLES.join(', ')})`,
        };
      }
      if (!items.includes(entry)) items.push(entry);
    }
    if (isRoleField(key)) roles[key] = items;
    else ids[key] = items;
  }

  const parsed: ModelAccess = {
    ...(roles.allowRoles.length > 0 ? { allowRoles: roles.allowRoles } : {}),
    ...(ids.allowUsers.length > 0 ? { allowUsers: ids.allowUsers } : {}),
    ...(ids.allowGroups.length > 0 ? { allowGroups: ids.allowGroups } : {}),
    ...(roles.denyRoles.length > 0 ? { denyRoles: roles.denyRoles } : {}),
  };

  return { ok: true, value: Object.keys(parsed).length > 0 ? parsed : undefined };
}

/**
 * Строгий разбор `compatibility` из тела API. Семантика — **замена**:
 * - `undefined` — поле не передано (сохранить existing);
 * - `null` — явно сбросить;
 * - объект — **заменить** значение целиком (UI присылает полный объект из
 *   черновика, поэтому отсутствующее в объекте поле означает «авто», а не
 *   «оставить как было»); пустой объект равнозначен сбросу;
 * - неизвестные поля и значения неверного типа — ошибка (не терять опечатки
 *   молча); иное — ошибка.
 */
export function parseModelCompatibilityInput(
  raw: unknown,
  existing?: ModelCompatibility,
): CompatibilityInputResult {
  if (raw === undefined) return { ok: true, value: existing };
  if (raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'compatibility должен быть объектом или null' };
  }

  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!(MODEL_COMPATIBILITY_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: `compatibility: неизвестное поле «${key}»` };
    }
  }

  // Присланный объект — полное новое значение: прежние поля не наследуются.
  const replaced: ModelCompatibility = {};

  if ('reasoningField' in input) {
    const value = input.reasoningField;
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, reason: 'compatibility.reasoningField должен быть непустой строкой' };
    }
    replaced.reasoningField = value.trim();
  }
  if ('maxTokensField' in input) {
    const value = input.maxTokensField;
    if (value !== 'max_tokens' && value !== 'max_completion_tokens') {
      return { ok: false, reason: 'compatibility.maxTokensField должен быть max_tokens или max_completion_tokens' };
    }
    replaced.maxTokensField = value;
  }
  if ('cacheFormat' in input) {
    const value = input.cacheFormat;
    if (!isCacheFormat(value)) {
      return { ok: false, reason: 'compatibility.cacheFormat должен быть anthropic или alibaba' };
    }
    replaced.cacheFormat = value;
  }
  if ('contentFormat' in input) {
    const value = input.contentFormat;
    if (!isContentFormat(value)) {
      return { ok: false, reason: 'compatibility.contentFormat должен быть string или parts' };
    }
    replaced.contentFormat = value;
  }
  for (const key of [
    'requireReasoning',
    'requireAssistantAfterTool',
    'streamUsage',
    'cacheTokensInPrompt',
    'supportsToolChoice',
    'requireFinishReason',
    'supportsEffortUpdates',
    'supportsNativeVideo',
  ] as const) {
    if (!(key in input)) continue;
    const value = input[key];
    if (typeof value !== 'boolean') {
      return { ok: false, reason: `compatibility.${key} должен быть boolean` };
    }
    replaced[key] = value;
  }
  if ('nativeAudioFormats' in input) {
    const value = input.nativeAudioFormats;
    if (!Array.isArray(value)) {
      return { ok: false, reason: 'compatibility.nativeAudioFormats должен быть массивом' };
    }
    const formats: NativeAudioFormat[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || !(NATIVE_AUDIO_FORMATS as readonly string[]).includes(item)) {
        return {
          ok: false,
          reason: `compatibility.nativeAudioFormats: неизвестный формат «${String(item)}» (допустимы ${NATIVE_AUDIO_FORMATS.join(', ')})`,
        };
      }
      if (!formats.includes(item as NativeAudioFormat)) formats.push(item as NativeAudioFormat);
    }
    // Пустой массив — валидное явное значение («ни одного формата»).
    replaced.nativeAudioFormats = formats;
  }

  return { ok: true, value: Object.keys(replaced).length > 0 ? replaced : undefined };
}

// --- Provider ---

/**
 * PROP-145 (шаг 3b): **ссылка** провайдера на секрет vault вместо plaintext
 * `apiKey` в `providers/<name>.json`.
 *
 * Провайдер — сущность инстанса, поэтому скоуп ссылки всегда `instance`
 * (проектного скоупа у провайдера нет). Значение читается единым резолвером
 * `resolveProviderApiKey` (`packages/core/src/security/provider-api-key.ts`):
 * `env` > vault по ссылке > legacy `apiKey` > `none`.
 */
export interface ProviderApiKeyRef {
  /** id записи `VaultSecretRepository` (вид `token`, скоуп `instance`). */
  secretId: string;
  /**
   * Скоуп записи: у провайдера он единственный — `instance`. Поле обязательно,
   * чтобы ссылка была самодостаточной (как у MCP `envSecrets`).
   */
  scope: 'instance';
}

export interface ProviderConfig {
  name: string;
  type: string;
  baseUrl?: string;
  /**
   * PROP-145 (шаг 3b): ссылка на секрет vault с API-ключом провайдера —
   * **единственный** способ записи через API (`POST/PATCH /api/v2/providers`).
   *
   * @deprecated PROP-145 (шаг 3b): plaintext-ключ. Читается как legacy, если
   * ссылки нет (обратная совместимость существующих установок); через API
   * больше не пишется, переносится в vault миграцией
   * `POST /api/v2/providers/migrate-keys` (doctor: `provider-plaintext-key`).
   */
  apiKey?: string;
  /**
   * PROP-145 (шаг 3b): ссылка на секрет vault. Значение ключа в файле не
   * хранится: в ответах API — только маска (`apiKey`) и `apiKeySource`.
   */
  apiKeyRef?: ProviderApiKeyRef;
  defaultModel?: string;
  timeout?: number;
  /**
   * Индивидуальная политика ретраев провайдера (решение владельца 2026-12-03,
   * пакет «индивидуальные параметры провайдера»): перекрывает глобальный
   * `llm.maxRetries` только количеством попыток — лестница пауз
   * (`LLM_RETRY_DELAYS_MS`) и эскалация `rate_limit` остаются единой политикой.
   *
   * - `maxAttempts` — всего попыток LLM-вызова, 0..10 (0 — без ретраев,
   *   терминальный отказ с первого сбоя); не задано — глобальный дефолт;
   * - `delaysMs` — лестница пауз между попытками (пусто — единая политика).
   *
   * Пустое значение (`undefined`) — «дефолт»; запись с `maxAttempts: 3`
   * равнозначна отсутствию записи. Границы (0..10, целое) валидирует API
   * (`parseRetryInput` в `server/routes/providers.ts`), рантайм клампит
   * (`clampMaxAttempts` в `engine/llm-error.ts`).
   */
  retry?: { maxAttempts?: number; delaysMs?: number[] };
  enabled?: boolean;
  icon?: string;
  /** Валюта по умолчанию для моделей провайдера. Отсутствует → USD. */
  currency?: Currency;
  /**
   * Размер контекстного окна провайдера (`num_ctx` Ollama). Опционально;
   * приоритетнее `ModelConfig.contextWindow`. Применяется только нативным
   * путём Ollama (`/api/chat`).
   */
  numCtx?: number;
  /**
   * Ollama `keep_alive`: сколько держать модель загруженной после запроса.
   *
   * - строка — длительность (`'30m'`, `'1h'`, `'0'` — выгрузить сразу),
   *   не длиннее {@link PROVIDER_KEEP_ALIVE_MAX_LENGTH} символов;
   * - целое в диапазоне {@link PROVIDER_KEEP_ALIVE_MIN_SECONDS}..{@link
   *   PROVIDER_KEEP_ALIVE_MAX_SECONDS} — секунды; `-1` — держать бесконечно.
   *
   * Отправляется **только нативным путём** Ollama (`POST /api/chat`,
   * тело `keep_alive`); у OpenAI-совместимых путей поле игнорируется (там
   * временем жизни модели управляет сам сервер/шлюз).
   */
  keepAlive?: string | number;
  /**
   * Максимум одновременных LLM-запросов к провайдеру (целое
   * {@link PROVIDER_CONCURRENCY_MIN}..{@link PROVIDER_CONCURRENCY_MAX}).
   *
   * Пока поле **только читается и валидируется** API и попадает в конфиг
   * ядра: планировщик (семафор на провайдера) — отдельная задача. `0`/не
   * задано — без лимита.
   */
  concurrency?: number;
  /**
   * Дополнительные поля тела запроса провайдера — провайдерские параметры,
   * которых нет в нашем контракте (`top_k`, `min_p`, `repeat_penalty`, `seed`,
   * `mirostat`, …).
   *
   * Мержатся в тело **после** базовых полей, но не могут перекрыть
   * зарезервированные ключи ({@link PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS}):
   * `messages`/`model`/`stream`/`tools`/`tool_choice` — протокол, а `options`
   * (Ollama) собирается кодом, иначе поехало бы `num_ctx`. Запрещённый ключ
   * или значение неверного вида → `400 VALIDATION_ERROR` при записи; уже
   * сохранённые записи страхуются на отправке (ключ отбрасывается с `warn`).
   *
   * Путь применения: `openai`/`generic` — тело Chat Completions; `ollama` —
   * верхний уровень тела `/api/chat` (не внутрь `options`).
   */
  extraBody?: Record<string, unknown>;
  /**
   * Особенности протокола провайдера (дефолты для всех его моделей):
   * поле reasoning, лимит вывода, `stream_options`, поддержка `tool_choice`.
   * Модель перекрывает поля точечно (`ModelConfig.compatibility`).
   */
  compatibility?: ModelCompatibility;
}

/** Зарезервированные ключи `extraBody` — их задаёт код, а не конфиг. */
export const PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS = [
  'messages',
  'model',
  'stream',
  'tools',
  'tool_choice',
  'options',
] as const;

/** Зарезервированный ключ `extraBody` (см. {@link PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS}). */
export type ProviderExtraBodyForbiddenKey = (typeof PROVIDER_EXTRA_BODY_FORBIDDEN_KEYS)[number];

/** Границы `keepAlive` в секундах (строка — длительность Ollama, ограничение по длине). */
export const PROVIDER_KEEP_ALIVE_MIN_SECONDS = -1;
export const PROVIDER_KEEP_ALIVE_MAX_SECONDS = 86_400;
/** Максимальная длина строкового `keepAlive` (`'30m'`, `'1h30m'`, `'3600s'`). */
export const PROVIDER_KEEP_ALIVE_MAX_LENGTH = 32;

/** Границы `concurrency` (одновременных LLM-запросов к провайдеру). */
export const PROVIDER_CONCURRENCY_MIN = 1;
export const PROVIDER_CONCURRENCY_MAX = 64;

/**
 * Предел сериализованного размера `extraBody`, байт.
 *
 * Тело запроса не должно превращаться в свалку: 4 КБ хватает на любые
 * провайдерские параметры сэмплинга, а всё большое — уже не «параметр».
 */
export const PROVIDER_EXTRA_BODY_MAX_BYTES = 4096;

/** Максимальная глубина вложенности значений `extraBody`. */
export const PROVIDER_EXTRA_BODY_MAX_DEPTH = 2;

export type ContextSource = 'api' | 'reference' | 'manual' | 'unknown';

/**
 * Источник цен модели: `api` — получены синхронизацией с провайдером,
 * `manual` — заданы пользователем вручную, `unknown` — не определены.
 */
export type PriceSource = 'api' | 'manual' | 'unknown';

export type ContextCategory = 'user' | 'role' | 'system';

export interface ContextFileInfo {
  filename: string;
  isSystem: boolean;
  isOverridden: boolean;
  category: ContextCategory;
  size: number;
  modifiedAt?: number;
  enabled?: boolean;
}

export interface ContextFileContent {
  filename: string;
  content: string;
  isSystem: boolean;
  isOverridden: boolean;
  category: ContextCategory;
}

/**
 * ACL модели: кому она доступна (решение владельца — «по умолчанию модель
 * доступна всем, ограничение включается явным списком»).
 *
 * Модели — **инстансные** сущности: проектных ролей здесь нет, только
 * пользователи инстанса, их роли (`GlobalRole`: `ADMIN`/`USER`/`LEAD`/`AUDITOR`)
 * и группы из claim'а IdP (`User.groups`).
 *
 * **Семантика (единый резолвер — `canUseModel` в
 * `packages/core/src/models/model-access.ts`):**
 * - ACL «активен», если задан хотя бы один **непустой** список `allow*`
 *   либо `denyRoles`. Непустой `access` без активных списков (например `{}`)
 *   ограничением не считается;
 * - ACL не активен → модель доступна всем;
 * - ACL активен → доступ = (`allowRoles` пуст **или** роль в списке)
 *   **И** (`allowUsers` пуст **или** `userId` в списке)
 *   **И** (`allowGroups` пуст **или** пересечение групп непусто)
 *   **И** роль **не** в `denyRoles` (запрет приоритетнее любого `allow*`);
 * - `ADMIN` и сквозной `LEAD` — bypass: видят и используют модель всегда
 *   (иначе администратор запирает сам себя);
 * - сессия без владельца (standalone `local`) — доступна.
 */
export interface ModelAccess {
  /**
   * Роли, которым модель доступна (`GlobalRole`). Пусто/не задано —
   * ограничения по ролям нет.
   */
  allowRoles?: string[];
  /** Явный список пользователей (id профиля). */
  allowUsers?: string[];
  /**
   * Явный список групп пользователей (id из claim'а IdP — `User.groups`,
   * тот же снимок, что у `resolveUserGroups`).
   */
  allowGroups?: string[];
  /** Роли, у которых модель отобрана (приоритетнее `allow*`). */
  denyRoles?: string[];
}

export interface ModelConfig {
  id: string;
  /**
   * Идентификатор модели у провайдера (уходит на провод — в тело LLM-запроса).
   * Менять его нельзя: это не подпись для человека, а ключ у провайдера.
   */
  name: string;
  /**
   * Отображаемое имя модели (подпись в UI); пусто → `name`.
   *
   * Отдельное поле, потому что `name` — идентификатор модели у провайдера и
   * уходит на провод: переименовать модель «для человека» без смены провода
   * иначе невозможно. В запрос к провайдеру `displayName` не попадает никогда.
   */
  displayName?: string;
  /**
   * Откуда запись появилась: `catalog` — синхронизация с провайдером
   * (`POST /api/v2/models/fetch`), `manual` — создана руками (`POST /api/v2/models`)
   * и синхронизацией **не удаляется**. Поля нет — legacy-запись, трактуется как
   * `catalog` (модель, которой провайдер больше не отдаёт, будет удалена при
   * следующей синхронизации).
   */
  origin?: 'catalog' | 'manual';
  provider: string;
  description?: string;
  enabled: boolean;
  isDefault?: boolean;
  contextWindow?: number;
  contextSource?: ContextSource;
  maxOutputTokens?: number;
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  /** Откуда взяты цены: `api` — синхронизация, `manual` — ручной ввод. */
  priceSource?: PriceSource;
  /** Валюта цен модели; отсутствует → валюта провайдера → USD. */
  currency?: Currency;
  /**
   * ADR-115: модальности входа модели (какие вложения она принимает).
   *
   * Источник истины — каталог провайдера (`architecture.input_modalities` при
   * синхронизации моделей, `POST /api/v2/models/fetch`) либо ручной override
   * (`POST /api/v2/models`). Не задано — модальности неизвестны: вложения
   * **не фильтруются** (ошибку непринятого типа вернёт провайдер);
   * захардкоженного справочника модальностей нет (решение 2026-10-27).
   */
  modalities?: AttachmentModality[];
  /**
   * Особенности протокола модели (перекрывает `ProviderConfig.compatibility`
   * по каждому полю). Например, для одной модели провайдера нужен
   * `max_completion_tokens`, для остальных — дефолт.
   */
  compatibility?: ModelCompatibility;
  /**
   * Shorthand для `compatibility.requireReasoning` (thinking-модели DeepSeek):
   * провайдер требует `reasoning_content` у assistant-сообщений;
   * `undefined` — автоопределение по провайдеру/имени модели, `false` —
   * принудительно выключить. Нормализация:
   * `compatibility.requireReasoning ?? requiresReasoning`.
   */
  requiresReasoning?: boolean;
  /**
   * ACL модели: кому она доступна (роли/пользователи/группы). Не задано —
   * модель доступна **всем** (дефолт: ограничение включается явным списком).
   * Семантика и правило — `ModelAccess` (выше); единый резолвер —
   * `canUseModel` (`packages/core/src/models/model-access.ts`), он же
   * используется сервером (списки/приём промпта) и движком (fail-closed).
   */
  access?: ModelAccess;
}
