/**
 * Staging-загрузка вложений без сессии (ADR-115 §«API и лимиты»).
 *
 * `POST /api/v2/attachments` — multipart, поле `file`; **201** `{id, blobPath,
 * sha256, mime, size, name?}`. Нужна контурам, у которых нет пользовательской
 * сессии: шлюзы (Telegram/VK) принимают файл из внешнего канала, пайплайны —
 * из шага; полученный `blobPath` дальше передаётся в `POST /sessions/:id/prompt`
 * (`attachments: string[]`) или используется как артефакт прогона.
 *
 * `GET /api/v2/attachments/:sha256` — раздача байтов **по sha256** (outbound-
 * контур шлюзов): финальные вложения ответа приходят в `stream.done`
 * (`attachments[].sha256`), а байты забираются здесь — без доступа к сессии.
 * Content-addressed путь объекта выводится из хеша
 * (`attachments/<sha[0:2]>/<sha>`), поэтому контур ограничен тем же каталогом
 * (`isAttachmentPath`), а не произвольными blob'ами. `Range` не поддерживается
 * (шлюзу он не нужен), `HEAD` отдаёт те же заголовки без тела.
 *
 * Почему отдельный роут, а не `POST /sessions/:id/attachments`: staging-объект
 * **не привязан к сессии** — адресация content-addressed (`attachments/<sha2>/
 * <sha256>`), объект общий, ссылки (`blob_refs`) появляются только когда путь
 * попадёт в сообщение. Объект без ссылок живёт `attachments.gcDays` и
 * удаляется фоновым pruner'ом (`engine/attachments/prune.ts`) — отдельного TTL
 * у staging нет. Оригинальные байты сохраняются: очистка метаданных выполняется
 * на границе отправки провайдеру, а не при загрузке.
 *
 * ## Квота на владельца (находка аудита раунда 4 §7)
 *
 * До квоты любой аутентифицированный пользователь писал неограниченное число
 * объектов (ограничение было только на файл и GC по возрасту). Теперь у
 * владельца (id пользователя/сервис-ключа) есть квота `attachments.
 * maxStagingBytesPerOwner`/`maxStagingObjectsPerOwner` (`0` — без ограничения):
 * расход считается запросом к учёту ссылок (`blob_refs`, `ownerKind:'staging'`),
 * нарушение → `429 QUOTA_EXCEEDED` с фактическими пределами в `error.details`.
 * Проверка — **до** записи байтов (по заявленному размеру) и повторно по
 * фактическому (защита от лжи в `content-length`). Квота освобождается, когда
 * объект становится вложением сообщения/артефактом прогона (staging-ссылка
 * перестаёт учитываться) и при GC (ссылка снимается).
 *
 * Контур ограничен `attachments/` (`isAttachmentPath` в сервисе): раздавать
 * произвольные blob'ы через этот роут нельзя.
 *
 * Auth: фабрика принимает минимальный контракт `{requireAuth}`; core монтирует
 * под `requireAuth`, backend дополнительно вешает scope-гейт
 * (`opts.guard`, service-key — `events:ingest`). Гейт навешивается на `/*`,
 * поэтому покрывает и раздачу по sha (не только `POST /`). Лимиты и разбор
 * multipart — те же, что у загрузки в сессию (`readAttachmentUploadForm`).
 */
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { createMiddleware } from 'hono/factory';
import type { AttachmentsConfig } from '@itphx/synth-shared';
import { getAttachmentMetricsHook } from '../../metrics/collectors/attachments.js';
import { ATTACHMENT_DIR, AttachmentError } from '../../engine/attachments/service.js';
import type { AttachmentService, UploadedAttachmentMeta } from '../../engine/attachments/service.js';
import { UploadSessionStore } from '../../engine/attachments/uploads.js';
import {
  attachmentErrorResponse,
  attachmentPresentationHeaders,
  DEFAULT_MESSAGES,
  isMultipartUpload,
  openAttachmentRawUpload,
  readAttachmentUploadForm,
  registerUploadSessionRoutes,
  type AttachmentRouteMessages,
} from './attachments.js';
import { LOCAL_USER_ID } from '../local-owner.js';

/** SHA-256 в шестнадцатеричном виде — единственная допустимая адресация раздачи. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Тип middleware, совпадающий с core/backend AuthKit (оба на `createMiddleware`). */
type Middleware = ReturnType<typeof createMiddleware>;

/** Минимальный auth-контракт фабрики (структурно совместим с core/backend AuthKit). */
export interface StagingAttachmentRoutesAuth {
  requireAuth: Middleware;
  /** Пользователь/сервис-ключ запроса — только для аудита (необязательно). */
  getCurrentUser?: (
    c: Context,
  ) => { id?: string } | null | Promise<{ id?: string } | null>;
}

/** Информация об успешной staging-загрузке для аудита (best-effort). */
export interface StagingAttachmentAuditInfo {
  meta: UploadedAttachmentMeta;
  /** id пользователя/сервис-ключа, если auth-контракт его отдаёт. */
  userId?: string;
}

export interface StagingAttachmentRoutesDeps {
  service: AttachmentService;
  /**
   * Лимиты вложений (`attachments.*`): статический снимок **или** резолвер
   * (ADR-115) — runtime-настройки из админки применяются на каждый запрос.
   */
  config: AttachmentsConfig | (() => AttachmentsConfig);
  /**
   * Владелец staging-объекта для квоты: id пользователя/сервис-ключа из
   * auth-контракта, иначе fallback (standalone — `local`).
   */
  ownerId?: (c: Context) => string | Promise<string>;
  /** Аудит успешной загрузки (best-effort: ошибка не отменяет загрузку). */
  audit?: (info: StagingAttachmentAuditInfo) => void | Promise<void>;
  /** Лог предупреждений (по умолчанию `console.warn`). */
  logger?: (message: string) => void;
}

export interface StagingAttachmentRoutesOptions {
  messages?: Partial<AttachmentRouteMessages>;
  /**
   * Дополнительный guard после `requireAuth` (backend — scope service-key,
   * напр. `scopeGuard('events:ingest')`). Для интерактивных кред guard — no-op.
   */
  guard?: Middleware;
}

/**
 * Роуты staging-загрузки (относительный путь `/`, монтируется на
 * `/api/v2/attachments`).
 */
export function createStagingAttachmentRoutes(
  auth: StagingAttachmentRoutesAuth,
  deps: StagingAttachmentRoutesDeps,
  opts: StagingAttachmentRoutesOptions = {},
): Hono {
  const app = new Hono();
  const messages: AttachmentRouteMessages = { ...DEFAULT_MESSAGES, ...opts.messages };
  const log = deps.logger ?? ((message: string) => console.warn(message));
  /** Эффективные настройки на текущий запрос (ADR-115: runtime без рестарта). */
  const resolveConfig = (): AttachmentsConfig =>
    typeof deps.config === 'function' ? deps.config() : deps.config;
  // B2a: chunked-загрузка (состояние сессий — на томе; см. `uploads.ts`).
  const uploads = new UploadSessionStore({ service: deps.service, config: deps.config });

  /**
   * Владелец staging-объекта (квота, находка аудита раунда 4 §7).
   *
   * Источник — auth-контракт (`getCurrentUser`), иначе `deps.ownerId`, иначе
   * `local` (standalone-инстанс: человек один). Владелец нужен только для квоты:
   * он не влияет на адресацию и доступ к объекту (content-addressed, общий).
   */
  const ownerIdOf = async (c: Context): Promise<string> => {
    if (deps.ownerId) return deps.ownerId(c);
    const user = (await auth.getCurrentUser?.(c)) ?? null;
    return user?.id ?? LOCAL_USER_ID;
  };

  // Гейт навешивается на `/*`: покрывает и `POST /` (загрузка), и
  // `GET /:sha256` (раздача) — `use('/')` матчил бы только корень.
  app.use('/*', auth.requireAuth);
  if (opts.guard) app.use('/*', opts.guard);

  app.post('/', async (c) => {
    const config = resolveConfig();
    if (!config.enabled) {
      getAttachmentMetricsHook()?.onUpload({ outcome: 'unsupported', kind: 'file' });
      return c.json(
        { error: { code: 'attachments_disabled', message: messages.attachmentsDisabled(c) } },
        415,
      );
    }

    let meta: UploadedAttachmentMeta;
    try {
      if (isMultipartUpload(c)) {
        const form = await readAttachmentUploadForm(c, config, messages);
        if (!form.ok) return form.response;
        // Сессии нет: объект живёт до появления ссылки либо до GC (`gcDays`).
        meta = await deps.service.upload({
          bytes: form.bytes,
          ...(form.name ? { name: form.name } : {}),
          ...(form.declaredMime ? { declaredMime: form.declaredMime } : {}),
          stagingOwnerId: await ownerIdOf(c),
        });
      } else {
        // Raw-body (ADR-115 этап B1): тело запроса — файл, байты идут потоком.
        const raw = openAttachmentRawUpload(c, config, messages);
        if (!raw.ok) return raw.response;
        const declaredLength = Number.parseInt(c.req.header('content-length') ?? '', 10);
        meta = await deps.service.ingestStream({
          stream: raw.upload.stream,
          ...(raw.upload.name ? { name: raw.upload.name } : {}),
          ...(raw.upload.declaredMime ? { declaredMime: raw.upload.declaredMime } : {}),
          // Заявленный размер — ранняя проверка квоты до чтения тела.
          ...(Number.isFinite(declaredLength) ? { sizeHint: declaredLength } : {}),
          stagingOwnerId: await ownerIdOf(c),
        });
      }
    } catch (err) {
      if (err instanceof AttachmentError) {
        return attachmentErrorResponse(c, err, messages, config.maxBytesPerFile);
      }
      throw err;
    }

    if (deps.audit) {
      const user = (await auth.getCurrentUser?.(c)) ?? null;
      try {
        await deps.audit({ meta, ...(user?.id ? { userId: user.id } : {}) });
      } catch (err) {
        // Аудит не должен отменять уже записанный объект.
        log(
          `[attachments] аудит staging-загрузки не записан: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return c.json(meta, 201);
  });

  // GET /:sha256 — байты вложения по sha256 (outbound-контур шлюзов).
  //
  // Адрес объекта выводится из хеша (content-addressed), поэтому раздавать
  // что-то вне `attachments/` через роут нельзя; `AttachmentService.resolve`/
  // `read` дополнительно отказывают на чужих путях. Невалидный sha и
  // отсутствующий объект неотличимы (404) — существование не раскрывается.
  app.get('/:sha256', async (c) => {
    // ADR-094: исход раздачи — `ok`/`not_found`; id и пути в лейблы не идут.
    const metrics = getAttachmentMetricsHook();
    const notFound = () => {
      metrics?.onDownload({ outcome: 'not_found' });
      return c.json({ error: { code: 'NOT_FOUND', message: messages.attachmentNotFound(c) } }, 404);
    };

    const sha256 = c.req.param('sha256').trim().toLowerCase();
    if (!SHA256_PATTERN.test(sha256)) return notFound();

    const blobPath = `${ATTACHMENT_DIR}/${sha256.slice(0, 2)}/${sha256}`;
    const resolved = await deps.service.resolve(blobPath);
    if (!resolved) return notFound();

    // ADR-115: `?variant=thumb` — серверная миниатюра JPEG (тот же контур
    // доступа и content-addressed адресация). Нет миниатюры — 404.
    if (c.req.query('variant') === 'thumb') {
      let thumb = await deps.service.thumbnail(blobPath);
      if (!thumb) {
        // Ленивая генерация (объект загружен до появления миниатюр).
        await deps.service.ensureThumbnail(blobPath, resolved.mime);
        thumb = await deps.service.thumbnail(blobPath);
      }
      if (!thumb) return notFound();
      const etag = `"thumb-${resolved.sha256}-${thumb.width}"`;
      const thumbHeaders: Record<string, string> = {
        // Миниатюра серверная (JPEG), но правило раздачи общее: `nosniff`.
        'Content-Type': thumb.mime,
        'Content-Length': String(thumb.size),
        ETag: etag,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      };
      if (c.req.method === 'HEAD') {
        metrics?.onDownload({ outcome: 'ok' });
        return c.body(null, 200, thumbHeaders);
      }
      metrics?.onDownload({ outcome: 'ok' });
      return new Response(Readable.toWeb(thumb.stream) as unknown as ReadableStream, {
        status: 200,
        headers: thumbHeaders,
      });
    }

    // `Cache-Control: private, no-store` — staging-объект не кэшируется
    // посредниками; `Range` не поддерживаем (шлюзу нужен весь файл).
    // Тип/способ отдачи — то же правило, что у раздачи вложения сессии и
    // `/fs/raw`: inline только для медиа, иначе `application/octet-stream` +
    // `attachment` + `nosniff` (иначе `text/html` из клиентского MIME исполнился
    // бы в origin приложения).
    const headers: Record<string, string> = {
      ...attachmentPresentationHeaders(resolved.mime, resolved.name ?? sha256),
      'Content-Length': String(resolved.stat.size),
      'Cache-Control': 'private, no-store',
    };

    // HEAD — те же заголовки без тела и без открытия потока (дескриптор файла
    // иначе висел бы до сборки мусора).
    if (c.req.method === 'HEAD') {
      metrics?.onDownload({ outcome: 'ok' });
      return c.body(null, 200, headers);
    }

    const stream = await deps.service.read(blobPath);
    if (!stream) return notFound();
    metrics?.onDownload({ outcome: 'ok' });
    // Отдаём потоком (без буферизации в память), как раздача вложения сессии.
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 200,
      headers,
    });
  });

  // B2a: chunked-загрузка под тем же контуром (`/api/v2/attachments/uploads…`).
  // Аудит — как у `POST /` (best-effort после публикации вложения).
  registerUploadSessionRoutes(app, {
    uploads,
    resolveConfig,
    messages,
    basePath: '/uploads',
    // Квота staging-загрузок: владелец — тот же, что у `POST /`.
    resolveStagingOwnerId: (c) => ownerIdOf(c),
    onComplete: async (meta, c) => {
      if (!deps.audit) return;
      const user = (await auth.getCurrentUser?.(c)) ?? null;
      try {
        await deps.audit({ meta, ...(user?.id ? { userId: user.id } : {}) });
      } catch (err) {
        // Аудит не должен отменять уже записанный объект.
        log(
          `[attachments] аудит staging-загрузки не записан: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  });

  return app;
}
