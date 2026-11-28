/**
 * Единая точка публикации **сводки** сессии в её канал событий.
 *
 * Инвариант 27 (`AGENTS.md`): мутация, видимая другому клиенту, публикует
 * событие, а `session.updated` несёт **сводку** без истории
 * (`SUMMARY_SERIALIZE_OPTS`, ADR-148) — иначе кадр на длинной сессии весит
 * как сама история. До этого хелпера трёхшаговый ритуал
 * (`getSessionMeta` → `serializeSession(…, SUMMARY_SERIALIZE_OPTS)` →
 * `eventBus.publish(id, 'session.updated', …)`) копировался по месту, а
 * расхождение в опциях давало «частичные» payload'ы в канале сессии
 * (PROP-154 Ф3: авто-снятие отметки «завершена» публиковало `{completed_at:null}`).
 *
 * Хелпер намеренно структурный (без импорта `SessionManager`): принимает
 * источник метаданных — так его используют и роуты, и тулы, и очередь, и
 * тесты без сборки всего менеджера.
 */

import type { Session } from '@itphx/synth-shared';
import type { EventBus } from '../events/bus.js';
import { serializeSession, SUMMARY_SERIALIZE_OPTS, type SerializeSessionOptions } from '../server/serialize.js';

/** Минимум менеджера сессий, нужный хелперу (structural — без цикла импортов). */
export interface SessionMetaSource {
  getSessionMeta(sessionId: string): Promise<Session | null>;
}

/**
 * Прочитать сессию и опубликовать `session.updated` (сводку) в её канал.
 *
 * Возвращает прочитанные метаданные (`null` — сессии нет: ничего не публикуем).
 * Шина или источник не заданы — хелпер молча ничего не делает (тесты и
 * контуры без событий).
 */
export async function publishSessionSummary(
  bus: EventBus | undefined,
  sessions: SessionMetaSource | undefined,
  sessionId: string,
  opts: Pick<SerializeSessionOptions, 'agentRegistry'> = {},
): Promise<Session | null> {
  if (!bus || !sessions || !sessionId) return null;
  const meta = await sessions.getSessionMeta(sessionId);
  if (!meta) return null;
  bus.publish(
    sessionId,
    'session.updated',
    serializeSession(meta, {
      ...(opts.agentRegistry ? { agentRegistry: opts.agentRegistry } : {}),
      ...SUMMARY_SERIALIZE_OPTS,
    }),
  );
  return meta;
}
