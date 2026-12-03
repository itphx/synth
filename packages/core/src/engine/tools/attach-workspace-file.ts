/**
 * ADR-115, подраздел «Повторная привязка файла из workspace»: тул
 * `attach_workspace_file` — приложить файл из рабочего каталога к диалогу
 * **как обычное вложение**.
 *
 * ## Зачем
 *
 * Отброшенное вложение материализуется в `<workspace>/attachments/<name>` и
 * модели сообщается путь. Но `read_file` читает файл как UTF-8: изображение,
 * аудио или PDF так не прочитать (`engine/tools/fs-read.ts`), а `ToolResult`
 * умеет отдавать только строку — медиа-блоков в результатах тулов нет. Тул
 * замыкает круг: файл с диска загружается в сервис вложений и доставляется в
 * сессию обычным user-сообщением с медиа-частью, поэтому следующий ход модели
 * получает вложение штатной гидратацией (ADR-115).
 *
 * ## Границы
 *
 * - **Только внутри рабочего каталога.** Абсолютный путь, `..` за пределы
 *   workspace и побег через симлинк отклоняются (containment как у
 *   `fs-read.ts`, но строже: абсолютные пути не принимаются вовсе — файл
 *   прикладывается из проекта, а не из ФС хоста). Периметр считается **по
 *   реальным путям точки исполнения** (PROP-135): симлинк наружу там виден.
 * - **Файл читается через порт исполнения** (PROP-135, Ф3): в split-топологии
 *   рабочий каталог живёт на исполнителе, а control plane — тонкий. Байты
 *   едут **бинарно** (`fs.download`), без base64: вложения идут бинарно.
 * - **Лимиты и allowlist — общие** (`attachments.*`): размер проверяется по
 *   `stat` **до** чтения файла, MIME/модальность/белый список — в
 *   `AttachmentService.upload` (единственная точка записи байтов).
 * - **Заведомо отбрасываемое не ставим в очередь.** Если модальности текущей
 *   модели известны и не содержат семейство файла, а aux-модель семейства не
 *   назначена (`attachments.modalityModels`), вложение всё равно было бы
 *   отброшено гидратацией — тул возвращает отказ
 *   `attach.tool.modality_unsupported` и **не** доставляет user-сообщение
 *   (иначе модель зацикливалась: приложила → снова отброшено → приложила).
 *   Модальности неизвестны — прежнее поведение (тихая потеря недопустима).
 * - **Доставка — в текущий ход.** Тул возвращает `ToolResult.attachments`;
 *   оркестратор (`_injectToolAttachments`) вставляет медиа-часть в
 *   `currentMessages` следующей итерации того же хода. Нового user-сообщения
 *   в очередь **нет** — иначе модель не видит результат в текущем ходе и
 *   зацикливается на повторных вызовах.
 * - Чисел метрик не добавляем: `upload`/`buildMediaPart` сами пишут
 *   `synth_attachment_*` (ADR-094).
 */
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  attachmentsConfigSchema,
  ToolCapability,
  type AttachmentsConfig,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '@itphx/synth-shared';
import {
  AttachmentError,
  attachmentModalityOf,
  type AttachmentService,
} from '../attachments/service.js';
import { sniffMime } from '../attachments/sniff-mime.js';
import { isAborted, abortedResult } from './abort.js';
import {
  isLexicallyInside,
  pathEscapesWorkspaceResult,
  resolvePath,
  toolRoots,
  validateInputPath,
} from './path-utils.js';
import { t as sm, i18n as i18nMeta } from '../system-messages.js';
import { argErrorResult } from './arg-error.js';
// PROP-135 (Ф3): файл из workspace читается в контуре исполнения — там, где
// в split-топологии лежит рабочий каталог проекта.
import { resolveExecutionPort } from '../../execution/tool-port.js';
import { escapesWorkspace, FS_UNAVAILABLE_TEXT } from '../../execution/fs-perimeter.js';
import { fsCall } from '../../execution/fs-tool-call.js';
import { isFsPathError, type FsStat } from '../../execution/ports/index.js';

/** Имя тула (используется в текстах и в permission-группах). */
export const ATTACH_WORKSPACE_FILE_TOOL = 'attach_workspace_file';

/**
 * Зависимости тула из `ToolContext.extra` (упаковка — оркестратор).
 *
 * - `attachmentService` — сервис вложений (ADR-115): загрузка байтов и сборка
 *   медиа-части. Не задан — привязка недоступна (`attach.tool.deps_unavailable`).
 * - `attachmentsConfig` — live-конфиг `attachments.*` (резолвер): ранние
 *   проверки (`enabled`, `maxBytesPerFile`) **до** чтения файла. Не задан —
 *   дефолты схемы (как у сервиса без runtime-настроек).
 * - `modelModalities` — модальности **текущей** модели хода (из каталога
 *   провайдера, тот же резолвер, что у гидратации). Нужны, чтобы не
 *   доставлять заведомо отбрасываемое вложение. Не заданы (модальности
 *   неизвестны) — фильтра нет, прежнее поведение.
 */
export interface AttachWorkspaceFileExtra {
  attachmentService?: AttachmentService;
  attachmentsConfig?: () => AttachmentsConfig;
  modelModalities?: readonly string[];
}

/** Отказ с ключом i18n и (необязательным) блоком metadata. */
function failureResult(
  key: Parameters<typeof sm>[0],
  params: Record<string, string>,
  metadata: Record<string, unknown> = {},
): ToolResult {
  return {
    content: sm(key, params),
    isError: true,
    metadata: { ...metadata, i18n: i18nMeta(key, params) },
  };
}

/** Лексическая проверка вхождения пути в любой из корней perimeter'а (без ФС). */
function isLexicallyInsideRoots(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => isLexicallyInside(root, candidate));
}

export const attachWorkspaceFileTool: ToolDefinition = {
  name: ATTACH_WORKSPACE_FILE_TOOL,
  description:
    'Attach a file from the project working directory to the dialog as a regular attachment '
    + '(image, audio, video, PDF, …), so the model receives it on the next turn. Use it for files '
    + 'that cannot be read as text (read_file reads UTF-8 only). Path must be relative to the '
    + 'working directory; absolute paths and paths outside the working directory are rejected. '
    + 'Attachment limits and allowed MIME types of the instance apply.',
  parameters: z.object({
    path: z
      .string()
      .describe('Path to the file relative to the working directory (absolute paths are rejected)'),
    name: z
      .string()
      .optional()
      .describe('File name to show to the model (defaults to the file basename)'),
  }),
  capabilities: [ToolCapability.FILE_READ],
  recovery: 'tombstone',
  async execute(args, ctx: ToolContext): Promise<ToolResult> {
    // «Стоп» пришёл до запуска — операция не выполняется (см. tools/abort.ts)
    if (isAborted(ctx)) return abortedResult(this.name);
    const parsed = this.parameters.safeParse(args);
    if (!parsed.success) {
      return argErrorResult(this.name, parsed.error.issues);
    }
    const params = parsed.data as { path: string; name?: string };
    try {
      validateInputPath(params.path, 'path');
    } catch (err) {
      return argErrorResult(this.name, err instanceof Error ? err.message : String(err));
    }
    // Абсолютный путь — не «внешний доступ по правилу», а отказ: тул прикладывает
    // файл проекта из workspace (иначе агент тянул бы в диалог файлы хоста).
    if (isAbsolute(params.path)) return pathEscapesWorkspaceResult(params.path);
    const roots = toolRoots(ctx);
    const resolvedPath = resolvePath(params.path, ctx.workingDir);
    if (!isLexicallyInsideRoots(roots, resolvedPath)) {
      return pathEscapesWorkspaceResult(resolvedPath);
    }

    // PROP-135 (Ф3): файл — в контуре исполнения. В remote-режиме его читает
    // исполнитель (там лежит рабочий каталог проекта), а control plane лишь
    // спрашивает сведения и байты.
    const port = resolveExecutionPort(ctx);
    const fs = port.fs;
    if (!fs) {
      return { content: FS_UNAVAILABLE_TEXT, isError: true };
    }
    // Симлинк-побег проверяется по реальным путям (у точки исполнения):
    // лексическая проверка в control plane симлинк наружу не видит.
    const perimeter = await fsCall(() => escapesWorkspace(fs, roots, resolvedPath));
    if (!perimeter.ok) return perimeter.result;
    if (perimeter.value) {
      return pathEscapesWorkspaceResult(resolvedPath);
    }

    const extra = ctx.extra as AttachWorkspaceFileExtra | undefined;
    const service = extra?.attachmentService;
    if (!service) {
      return failureResult('attach.tool.deps_unavailable', {}, { path: resolvedPath });
    }
    const config = extra?.attachmentsConfig?.() ?? attachmentsConfigSchema.parse({});
    if (!config.enabled) {
      return failureResult('attach.tool.disabled', {}, { path: resolvedPath });
    }

    // Файл существует и это файл (каталог/устройство приложить нельзя).
    let info: FsStat;
    try {
      info = await fs.stat(resolvedPath);
    } catch (err) {
      if (isFsPathError(err)) {
        // «Пути нет» и «путь есть, но это не каталог» — прежний один отказ.
        if (err.code === 'not_found' || err.code === 'not_directory') {
          return failureResult('attach.tool.not_found', { path: params.path }, { path: resolvedPath });
        }
        // Прочие причины (нет доступа, путь не разрешается) — не «пути нет»:
        // отказ с кодом причины, а не падение тула.
        return {
          content: `Error: ${err.message}`,
          isError: true,
          metadata: { code: err.code, path: resolvedPath },
        };
      }
      throw err;
    }
    if (info.kind !== 'file') {
      return failureResult('attach.tool.not_a_file', { path: params.path }, { path: resolvedPath });
    }
    // Размер — по `stat`, до чтения: гигабайтный файл в память не тянем.
    if (info.size > config.maxBytesPerFile) {
      return failureResult(
        'attach.tool.too_large',
        { path: params.path, size: String(info.size), limit: String(config.maxBytesPerFile) },
        { path: resolvedPath, size: info.size, limit: config.maxBytesPerFile },
      );
    }

    // ADR-115: заведомо отбрасываемое вложение в очередь не ставим. MIME
    // определяется по сигнатуре (как в `AttachmentService`), поэтому байты
    // читаются один раз — они же уходят в `upload`.
    let bytes: Buffer;
    try {
      // Бинарная передача файла (PROP-135, Ф3): байты без base64.
      bytes = await fs.download(resolvedPath, config.maxBytesPerFile);
    } catch (err) {
      if (isFsPathError(err)) {
        if (err.code === 'too_large') {
          return failureResult(
            'attach.tool.too_large',
            { path: params.path, size: String(info.size), limit: String(config.maxBytesPerFile) },
            { path: resolvedPath, size: info.size, limit: config.maxBytesPerFile },
          );
        }
        if (err.code === 'not_found' || err.code === 'not_directory') {
          return failureResult('attach.tool.not_found', { path: params.path }, { path: resolvedPath });
        }
        return {
          content: `Error: ${err.message}`,
          isError: true,
          metadata: { code: err.code, path: resolvedPath },
        };
      }
      throw err;
    }
    const sniffed = sniffMime(bytes);
    const family = sniffed ? attachmentModalityOf(sniffed) : null;
    const modelModalities = extra?.modelModalities;
    if (
      family
      && modelModalities
      && modelModalities.length > 0
      && !modelModalities.includes(family)
      // Назначена aux-модель семейства — гидратация отдаст модели текст, привязка осмысленна.
      && !config.modalityModels?.[family]
    ) {
      return failureResult(
        'attach.tool.modality_unsupported',
        { path: params.path, modality: family },
        { path: resolvedPath, modality: family, mime: sniffed },
      );
    }

    let meta;
    try {
      meta = await service.upload({
        sessionId: ctx.sessionId,
        bytes,
        ...(params.name ? { name: params.name } : {}),
      });
    } catch (err) {
      if (err instanceof AttachmentError) {
        if (err.code === 'attachments_disabled') {
          return failureResult('attach.tool.disabled', {}, { path: resolvedPath });
        }
        if (err.code === 'too_large') {
          return failureResult(
            'attach.tool.too_large',
            { path: params.path, size: String(info.size), limit: String(config.maxBytesPerFile) },
            { path: resolvedPath, size: info.size, limit: config.maxBytesPerFile },
          );
        }
        return failureResult(
          'attach.tool.unsupported_mime',
          { path: params.path, detail: err.message },
          { path: resolvedPath },
        );
      }
      throw err;
    }

    // Медиа-часть сообщения собирает сервис (тип части по MIME, sidecar-метаданные).
    const part = await service.buildMediaPart(meta.blobPath);
    if (!part) {
      return failureResult(
        'attach.tool.unrecognized',
        { path: params.path },
        { path: resolvedPath, blob_path: meta.blobPath },
      );
    }

    // Вложение возвращаем в результате тула: оркестратор вставит медиа-часть
    // в `currentMessages` следующей итерации этого же хода
    // (`_injectToolAttachments`). Нового user-сообщения в очереди нет —
    // модель видит вложение сразу и не зацикливается на повторных вызовах.
    return {
      content: sm('attach.tool.attached', { path: params.path }),
      metadata: {
        i18n: i18nMeta('attach.tool.attached', { path: params.path }),
        blob_path: meta.blobPath,
        mime: meta.mime,
        size: meta.size,
        path: params.path,
      },
      attachments: [{
        blobPath: meta.blobPath,
        sha256: meta.sha256,
        mime: meta.mime,
        size: meta.size,
        ...(meta.name ? { name: meta.name } : {}),
      }],
    };
  },
};
