/**
 * Метаданные сообщения, которыми владеет **сервер**, а не клиент.
 *
 * Клиент присылает `metadata` в теле `POST /sessions/:id/prompt`, и до этого
 * шва объект копировался в сообщение как есть. Часть ключей управляет
 * серверными механизмами — доверять их клиенту нельзя:
 *
 * - `resumed` — «сообщение восстановлено после рестарта» (`sessions/manager.ts`
 *   ставит его сам). По этому признаку `QueueProcessor.claimPending` принимает
 *   элемент вне `pendingMessages`, а шов бюджета (ADR-157) **не спрашивается
 *   вовсе** (восстановление/ремонт хода нельзя блокировать, ADR-155). Клиентский
 *   `metadata.resumed: true` обходил жёсткий лимит стоимости/токенов — дефект
 *   найден аудитом 0.14.0.
 *
 * Правило: такие ключи вычищаются на входе; сервер ставит их сам, когда это
 * действительно восстановление. Новый серверный флаг добавляется в этот список,
 * а не в обработчик.
 */
export const SERVER_OWNED_MESSAGE_METADATA = ['resumed'] as const;

type Metadata = Record<string, unknown>;

/**
 * Убрать серверные ключи из клиентских метаданных.
 *
 * Не-объект (строка/массив/`null`) → пустой объект: сообщение всё равно должно
 * получить серверные поля (`stream_id` и прочие), а не упасть на спреде.
 */
export function stripServerOwnedMetadata(raw: unknown): Metadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Metadata = { ...(raw as Metadata) };
  for (const key of SERVER_OWNED_MESSAGE_METADATA) delete out[key];
  return out;
}
