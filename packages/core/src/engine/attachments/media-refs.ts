/**
 * ADR-115: ссылки на вложения сообщения для LLM-контекста.
 *
 * История сессии хранит вложение **ссылкой** (`part.data.blobPath`, байты — в
 * blob-хранилище, ADR-116). Маппинг истории в LLM-сообщения
 * (`orchestrator/prompt-info.ts`, `tools/task/prompt.ts`) кладёт эти ссылки в
 * `LLMMessage.mediaRefs`, а байты доставляет единственный шов перед вызовом
 * провайдера (`attachments/prepare.ts`). Так любая пересборка контекста посреди
 * хода (steering, recovery после overflow, mid-turn compression, дочерняя
 * сессия саб-агента) получает медиа автоматически — без сопоставления
 * LLM-сообщений с историей по индексу.
 *
 * Правила:
 *  - берутся только медиа-части (`image`/`audio`/`video`/`file`) — текстовые
 *    части в контекст уже попали своим содержимым;
 *  - часть без валидного `blobPath`/`mime` пропускается (недостроенная или
 *    legacy-запись не должна превращаться в пустое вложение);
 *  - заполняется **только** для реплик пользователя: медиа в assistant —
 *    исходящее (для шлюзов/UI через `stream.done.attachments`), в контекст
 *    провайдера оно не идёт (часть провайдеров, например OpenAI, вложения
 *    ассистента отвергает).
 */
import { MessageRole, type MediaPartData, type Message } from '@itphx/synth-shared';
import type { LlmMediaRef } from '../../providers/base.js';

/** Медиа-типы частей сообщения (только они несут вложение). */
const MEDIA_PART_TYPES: ReadonlySet<string> = new Set(['image', 'audio', 'video', 'file']);

/** Ссылки на вложения в частях сообщения (в порядке частей). */
export function partsMediaRefs(parts: Message['parts'] | undefined): LlmMediaRef[] {
  const refs: LlmMediaRef[] = [];
  for (const part of parts ?? []) {
    if (!MEDIA_PART_TYPES.has(part.type)) continue;
    const data = part.data as Partial<MediaPartData> | undefined;
    if (!data) continue;
    const { blobPath, mime } = data;
    // Недостроенная (пустая) ссылка неотправляема: пропускаем, иначе модель
    // получила бы вложение-пустышку.
    if (typeof blobPath !== 'string' || blobPath.trim() === '') continue;
    if (typeof mime !== 'string' || mime.trim() === '') continue;
    refs.push({
      blobPath,
      mime,
      ...(typeof data.name === 'string' && data.name ? { name: data.name } : {}),
    });
  }
  return refs;
}

/**
 * Ссылки на вложения сообщения для LLM-контекста.
 *
 * `[]` — доставлять нечего (нет медиа-частей либо реплика не пользовательская:
 * медиа assistant/системных сообщений провайдеру не отправляется).
 */
export function messageMediaRefs(message: Message): LlmMediaRef[] {
  if (message.role !== MessageRole.USER) return [];
  return partsMediaRefs(message.parts);
}
