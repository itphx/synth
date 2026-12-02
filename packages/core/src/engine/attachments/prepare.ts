/**
 * ADR-115: **единственный шов** подготовки медиа перед вызовом провайдера.
 *
 * Маппинг истории кладёт в LLM-сообщение ссылки (`LLMMessage.mediaRefs`,
 * `attachments/media-refs.ts`), но не читает хранилище. Всё, что нужно
 * провайдеру — base64, фильтр модальностей/транспорта, aux-обработка, сжатие,
 * бюджет объёма и блок «вложения не доставлены» — делается здесь, ровно перед
 * `provider.chatAsync`/`chat`.
 *
 * Почему один шов, а не гидратация в точке сборки контекста: контекст
 * достраивается посреди хода в нескольких местах — steering-инъекция
 * (ADR-104), recovery после overflow, mid-turn compression (ADR-119), цикл
 * саб-агента. Любая из этих пересборок, собранная через
 * `sessionMessagesToLlm`/`messageToLLMMessage`, получает `mediaRefs`, а значит и
 * медиа — без отдельного вызова «не забыть подготовить».
 *
 * Семантика:
 *  - рассматриваются только сообщения с непустым `mediaRefs`; сообщения без
 *    ссылок не трогаются вообще (тот же объект в результате);
 *  - **идемпотентность**: после подготовки `attachments` заполнены, `mediaRefs`
 *    сняты. Повторный вызов на следующей итерации хода ничего не делает —
 *    второй блок `[ATTACHMENTS NOT DELIVERED]` не дописывается, blob не
 *    перечитывается;
 *  - **бюджет на весь запрос**: `maxTotalBase64Bytes` минус суммарная длина
 *    base64 уже присутствующих `attachments` (самые старые вложения
 *    отбрасываются, как и раньше);
 *  - ошибка чтения отдельного объекта и сбой aux-вызова ход не роняют —
 *    вложение помечается недоставленным (текущее поведение `hydrate.ts`);
 *  - вход не мутируется: возвращаются новые объекты.
 */
import type { LLMMessage } from '../../providers/base.js';
import {
  hydrateMediaRefs,
  MAX_ATTACHMENT_BASE64_BYTES,
  type HydrateDeps,
  type HydrateOptions,
} from './hydrate.js';

/** Опции шва — те же, что у гидратации (модальности, aux, сжатие, материализация). */
export type PrepareRequestOptions = HydrateOptions;

/**
 * Цель подготовки запроса: чья модель/провайдер принимает вложения и куда
 * материализовать отброшенное. Основная сессия берёт её из подготовки хода,
 * дочерняя — из своего прогона (модель ребёнка, рабочий каталог ребёнка).
 */
export interface MediaPrepareTarget {
  /** Имя провайдера хода (для модальностей/совместимости транспорта). */
  providerName: string;
  /** id модели хода. */
  modelId: string;
  /** Язык сессии — для шаблона блока «вложения не доставлены». */
  language: string;
  /**
   * Рабочий каталог для материализации отброшенного вложения;
   * пустая строка — workspace не готов, файлы не сохраняются.
   */
  workingDir: string;
}

/**
 * Готовый шов как зависимость (`TaskExtra`, resume-депсы, тесты): собирается
 * там, где живут настройки вложений (оркестратор), и вызывается циклами,
 * которые ведут собственный провайдер.
 */
export type PrepareRequestMedia = (
  messages: LLMMessage[],
  target: MediaPrepareTarget,
) => Promise<LLMMessage[]>;

/** Есть ли в запросе сообщения, ожидающие доставки медиа. */
export function hasPendingMedia(messages: readonly LLMMessage[]): boolean {
  return messages.some((message) => (message.mediaRefs?.length ?? 0) > 0);
}

/**
 * Подготовить медиа запроса: ссылки → байты, ровно перед вызовом провайдера.
 *
 * Вызывается на каждом шаге хода (и в цикле саб-агента) — повторные вызовы
 * бесплатны: после первой подготовки `mediaRefs` сняты.
 */
export async function prepareRequestMessages(
  messages: LLMMessage[],
  deps: HydrateDeps,
  options: PrepareRequestOptions = {},
): Promise<LLMMessage[]> {
  // Нечего готовить — сообщения уходят как есть (тот же массив).
  if (!hasPendingMedia(messages)) return messages;

  // Бюджет запроса общий: base64 уже подготовленных сообщений (прошлые шаги,
  // восстановленный контекст) вычитается из предела — иначе запрос мог бы
  // превысить `MAX_ATTACHMENT_BASE64_BYTES` суммой старых и новых вложений.
  const maxTotal = options.maxTotalBase64Bytes ?? MAX_ATTACHMENT_BASE64_BYTES;
  let usedBase64 = 0;
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) usedBase64 += attachment.base64.length;
  }
  const remaining = Math.max(0, maxTotal - usedBase64);

  const hydrated = await hydrateMediaRefs(messages, deps, {
    ...options,
    maxTotalBase64Bytes: remaining,
  });

  // Идемпотентность: ссылки сняты у всех сообщений, которые шов обработал (в том
  // числе у отброшенных — иначе блок-пометка дописывался бы на каждом шаге).
  return hydrated.map((message) => {
    if (!message.mediaRefs) return message;
    const next: LLMMessage = { ...message };
    delete next.mediaRefs;
    return next;
  });
}
