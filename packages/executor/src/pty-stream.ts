/**
 * Поток вывода PTY-сессии (`GET /pty/:id/stream`, протокол 8) с keepalive.
 *
 * ## Зачем heartbeat
 *
 * Поток шлёт NDJSON-кадры только при выводе терминала; молчащий терминал —
 * ни байта. Control plane читает поток через `egressFetch` (undici `fetch` с
 * глобальным `Agent`, `packages/core/src/security/tls.ts`), у которого
 * `bodyTimeout` по умолчанию **300 000 мс**: через 5 минут тишины undici
 * абортит чтение тела, клиент (`RemotePtyClient._readLoop`) видит конец
 * потока и шлёт `onExit({ signal: 'stream_lost' })` — живой терминал
 * помечается завершённым.
 *
 * Поэтому, пока поток открыт, раз в `PTY_STREAM_HEARTBEAT_MS` в него уходит
 * keepalive-строка `{"hb":1}`. Это **не кадр вывода**: `seq` не занимает,
 * буфер повтора и `lastSeq` не трогает, клиент её пропускает.
 *
 * Таймер `unref` и снимается при закрытии потока (выход PTY, abort запроса,
 * отмена чтения потребителем, ошибка постановки в поток).
 */

import type { PtyStreamFrame } from './protocol.js';
import type { PtyService } from './pty-service.js';

/**
 * Интервал keepalive-строки потока терминала, мс.
 *
 * 15 с — с запасом ниже `bodyTimeout` undici (300 с) и совпадает с
 * heartbeat'ом потока UI←backend (`packages/core/src/server/routes/terminals.ts`).
 */
export const PTY_STREAM_HEARTBEAT_MS = 15_000;

/** Keepalive-строка NDJSON потока терминала (не кадр вывода). */
export const PTY_STREAM_HEARTBEAT_LINE = '{"hb":1}\n';

/** Параметры построения NDJSON-потока вывода PTY. */
export interface PtyStreamOptions {
  /** PTY-сервис исполнителя (реестр сессий и подписки). */
  pty: PtyService;
  /** Идентификатор сессии. */
  id: string;
  /** Номер последнего кадра, который видел клиент (`?since=`). */
  since: number;
  /** Сигнал отмены запроса (разрыв соединения клиентом). */
  signal?: AbortSignal;
  /** Интервал heartbeat, мс (по умолчанию — `PTY_STREAM_HEARTBEAT_MS`). */
  heartbeatIntervalMs?: number;
}

/**
 * Собрать ответ `GET /pty/:id/stream`: NDJSON-поток кадров вывода +
 * keepalive-строка, пока поток открыт.
 */
export function createPtyStreamResponse(opts: PtyStreamOptions): Response {
  const { pty, id, since } = opts;
  const heartbeatMs = Math.max(1, opts.heartbeatIntervalMs ?? PTY_STREAM_HEARTBEAT_MS);
  const encoder = new TextEncoder();
  let teardown: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSeq = since;
      let heartbeat: ReturnType<typeof setInterval> | undefined;

      const stopHeartbeat = (): void => {
        if (heartbeat === undefined) return;
        clearInterval(heartbeat);
        heartbeat = undefined;
      };
      const close = (): void => {
        if (closed) return;
        closed = true;
        stopHeartbeat();
        try {
          controller.close();
        } catch {
          // Поток уже закрыт (клиент отключился) — не ошибка.
        }
      };
      const enqueueText = (text: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          // Ошибка постановки в поток (клиент ушёл) — закрываем и гасим таймер.
          close();
        }
      };
      const enqueue = (frame: PtyStreamFrame): void => {
        enqueueText(`${JSON.stringify(frame)}\n`);
      };
      // Подписка **до** снимка буфера повтора: кадр, выданный между
      // снимком и подпиской, иначе потерялся бы.
      const unsubscribe = pty.subscribe(id, (frame) => {
        if (frame.seq <= lastSeq) return;
        enqueue(frame);
      });
      const unsubscribeExit = pty.onExit(id, () => {
        unsubscribe?.();
        close();
      });
      for (const frame of pty.framesSince(id, since) ?? []) {
        lastSeq = frame.seq;
        enqueue(frame);
      }
      // Heartbeat не является кадром вывода: `seq` и `lastSeq` не трогаем.
      if (!closed) {
        heartbeat = setInterval(() => {
          if (closed) {
            stopHeartbeat();
            return;
          }
          enqueueText(PTY_STREAM_HEARTBEAT_LINE);
        }, heartbeatMs);
        heartbeat.unref?.();
      }
      const abortListener = (): void => {
        unsubscribe?.();
        unsubscribeExit?.();
        close();
      };
      opts.signal?.addEventListener('abort', abortListener, { once: true });
      teardown = (): void => {
        opts.signal?.removeEventListener('abort', abortListener);
        unsubscribe?.();
        unsubscribeExit?.();
        close();
      };
    },
    cancel() {
      // Потребитель отменил чтение — отписываемся и гасим heartbeat, иначе
      // таймер продолжал бы тикать в закрытый поток.
      teardown?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
  });
}
