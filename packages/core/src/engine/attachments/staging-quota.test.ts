/**
 * Квота **staging**-загрузок на владельца (находка аудита раунда 4 §7).
 *
 * До квоты любой аутентифицированный пользователь писал неограниченное число
 * объектов (ограничение было только на файл `maxBytesPerFile` и GC по
 * возрасту). Проверяется:
 * - пределы и чистые проверки (`stagingQuotaLimits`/`checkStagingQuota`);
 * - отказ на N+1-м объекте — по байтам и по числу объектов;
 * - расход владельца изолирован (чужая квота не видна);
 * - `0` в пределе — без ограничения;
 * - квота возвращается: удаление объекта и привязка к сообщению (объект
 *   перестаёт быть staging), GC — в `prune.test.ts`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { defaultConfig } from '@itphx/synth-shared';
import type { AttachmentsConfig } from '@itphx/synth-shared';
import { MemoryBlobStore } from '../../storage/memory/content.js';
import { MemoryBlobRefRepository } from '../../storage/memory/blob-refs.js';
import { AttachmentError, AttachmentService } from './service.js';
import {
  checkStagingQuota,
  isStagingQuotaEnabled,
  stagingQuotaLimits,
} from './staging-quota.js';

/** Конфигурация вложений для тестов квоты (прочие лимиты — «широкие»). */
function quotaConfig(overrides: Partial<AttachmentsConfig> = {}): AttachmentsConfig {
  return {
    enabled: true,
    modalities: { image: true, pdf: true, audio: true, video: true },
    maxBytesPerFile: 1024 * 1024,
    maxFilesPerMessage: 10,
    maxBytesPerSession: 10 * 1024 * 1024,
    allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
    workspaceFallback: true,
    gcDays: 30,
    compression: defaultConfig.attachments.compression,
    thumbnail: defaultConfig.attachments.thumbnail,
    maxChunkBytes: defaultConfig.attachments.maxChunkBytes,
    maxActiveUploadsPerSession: defaultConfig.attachments.maxActiveUploadsPerSession,
    maxActiveUploads: defaultConfig.attachments.maxActiveUploads,
    maxStagingBytesPerOwner: defaultConfig.attachments.maxStagingBytesPerOwner,
    maxStagingObjectsPerOwner: defaultConfig.attachments.maxStagingObjectsPerOwner,
    ...overrides,
  };
}

/**
 * Байты разного содержимого: адресация content-addressed, поэтому одинаковые
 * байты дали бы один объект (дедуп) и квоту бы не увеличили.
 */
function textBytes(tag: string, size = 32): Buffer {
  return Buffer.from(`${tag}:${'x'.repeat(Math.max(0, size - tag.length - 1))}`, 'utf-8');
}

describe('checkStagingQuota (находка аудита раунда 4 §7)', () => {
  const usage = { objects: 0, bytes: 0 };

  it('пределы из конфигурации читаются как есть', () => {
    expect(stagingQuotaLimits(quotaConfig())).toEqual({
      maxBytes: defaultConfig.attachments.maxStagingBytesPerOwner,
      maxObjects: defaultConfig.attachments.maxStagingObjectsPerOwner,
    });
    expect(
      stagingQuotaLimits(quotaConfig({ maxStagingBytesPerOwner: 0, maxStagingObjectsPerOwner: 0 })),
    ).toEqual({ maxBytes: 0, maxObjects: 0 });
  });

  it('квота действует, если задан хотя бы один предел', () => {
    expect(isStagingQuotaEnabled({ maxBytes: 0, maxObjects: 0 })).toBe(false);
    expect(isStagingQuotaEnabled({ maxBytes: 10, maxObjects: 0 })).toBe(true);
    expect(isStagingQuotaEnabled({ maxBytes: 0, maxObjects: 10 })).toBe(true);
  });

  it('ровно на пределе — можно, на байт больше — отказ', () => {
    const limits = { maxBytes: 100, maxObjects: 2 };
    expect(checkStagingQuota({ limits, usage, addBytes: 100 })).toBeNull();
    expect(checkStagingQuota({ limits, usage, addBytes: 101 })).toBe('staging_bytes');
  });

  it('N+1-й объект по количеству — отказ', () => {
    const limits = { maxBytes: 1_000_000, maxObjects: 2 };
    expect(checkStagingQuota({ limits, usage: { objects: 1, bytes: 10 }, addBytes: 1 })).toBeNull();
    expect(
      checkStagingQuota({ limits, usage: { objects: 2, bytes: 10 }, addBytes: 1 }),
    ).toBe('staging_objects');
  });

  it('`0` в пределе — без ограничения по этому измерению', () => {
    const limits = { maxBytes: 0, maxObjects: 0 };
    expect(
      checkStagingQuota({ limits, usage: { objects: 10_000, bytes: 10 ** 12 }, addBytes: 10 ** 9 }),
    ).toBeNull();
  });

  it('количество проверяется первым (мелкий файл не должен проскочить)', () => {
    const result = checkStagingQuota({
      limits: { maxBytes: 10, maxObjects: 1 },
      usage: { objects: 1, bytes: 100 },
      addBytes: 100,
    });
    expect(result).toBe('staging_objects');
  });
});

describe('AttachmentService: квота staging-загрузок', () => {
  let blobs: MemoryBlobStore;
  let blobRefs: MemoryBlobRefRepository;
  let config: AttachmentsConfig;
  let service: AttachmentService;

  const OWNER = 'user-1';
  const OTHER = 'user-2';

  function makeService(next: AttachmentsConfig): AttachmentService {
    config = next;
    return new AttachmentService({ blobs, config: () => config, blobRefs });
  }

  beforeEach(() => {
    blobs = new MemoryBlobStore();
    blobRefs = new MemoryBlobRefRepository();
    service = makeService(quotaConfig());
  });

  /** Загрузить объект из буфера от имени владельца staging-контура. */
  async function upload(ownerId: string | undefined, bytes: Buffer) {
    // Сигнатуры у текста нет — тип заявленный (`text/` в allowlist).
    return service.upload({
      bytes,
      name: 'a.txt',
      declaredMime: 'text/plain',
      ...(ownerId !== undefined ? { stagingOwnerId: ownerId } : {}),
    });
  }

  it('учёт: загрузка пишет staging-ссылку с размером', async () => {
    const meta = await upload(OWNER, textBytes('one'));

    const refs = await blobRefs.listByOwner('staging', OWNER);
    expect(refs).toEqual([meta.blobPath]);
    expect(await blobRefs.stagingUsage(OWNER)).toEqual({
      objects: 1,
      bytes: meta.size,
    });
  });

  it('загрузка в сессию (без владельца staging) расход не пишет', async () => {
    await upload(undefined, textBytes('session'));

    expect(await blobRefs.stagingUsage(OWNER)).toEqual({ objects: 0, bytes: 0 });
    expect(await blobRefs.countRefs('staging')).toBe(0);
  });

  it('N+1-й объект по байтам → quota_exceeded (429 QUOTA_EXCEEDED)', async () => {
    const first = textBytes('first', 60);
    const second = textBytes('second', 60);
    service = makeService(
      quotaConfig({ maxStagingBytesPerOwner: first.length + second.length - 1 }),
    );

    await upload(OWNER, first);

    const err = await upload(OWNER, second).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AttachmentError);
    const quotaErr = err as AttachmentError;
    expect(quotaErr.code).toBe('quota_exceeded');
    expect(quotaErr.details?.reason).toBe('staging_bytes');
    expect(quotaErr.details?.stagingBytes).toBe(first.length);
    expect(quotaErr.details?.maxStagingBytesPerOwner).toBe(
      first.length + second.length - 1,
    );

    // Отказ не публикует объект: расход владельца не вырос.
    expect((await blobRefs.stagingUsage(OWNER)).objects).toBe(1);
  });

  it('N+1-й объект по количеству → quota_exceeded, даже если байты влезают', async () => {
    service = makeService(quotaConfig({ maxStagingObjectsPerOwner: 2 }));
    await upload(OWNER, textBytes('one'));
    await upload(OWNER, textBytes('two'));

    const err = await upload(OWNER, textBytes('three')).catch((e: unknown) => e);
    expect((err as AttachmentError).code).toBe('quota_exceeded');
    expect((err as AttachmentError).details?.reason).toBe('staging_objects');
    expect((err as AttachmentError).details?.stagingObjects).toBe(2);
  });

  it('чужая квота не видна: исчерпание у одного не мешает другому', async () => {
    service = makeService(quotaConfig({ maxStagingObjectsPerOwner: 1 }));
    await upload(OWNER, textBytes('mine'));

    // Свой предел исчерпан…
    await expect(upload(OWNER, textBytes('mine-2'))).rejects.toMatchObject({
      code: 'quota_exceeded',
    });
    // …чужой владелец пишет свободно.
    await expect(upload(OTHER, textBytes('theirs'))).resolves.toMatchObject({ size: expect.any(Number) });
    expect((await blobRefs.stagingUsage(OTHER)).objects).toBe(1);
  });

  it('`0` — без ограничения по байтам и по количеству', async () => {
    service = makeService(
      quotaConfig({ maxStagingBytesPerOwner: 0, maxStagingObjectsPerOwner: 0 }),
    );

    // Много объектов больше любого «дефолтного» предела (500).
    for (let i = 0; i < 505; i += 1) {
      await upload(OWNER, textBytes(`obj-${i}`, 16));
    }
    expect((await blobRefs.stagingUsage(OWNER)).objects).toBe(505);
  });

  it('освобождение: удаление объекта возвращает квоту', async () => {
    service = makeService(quotaConfig({ maxStagingObjectsPerOwner: 1 }));
    const meta = await upload(OWNER, textBytes('only'));

    await expect(upload(OWNER, textBytes('next'))).rejects.toMatchObject({
      code: 'quota_exceeded',
    });

    // Удаление объекта (как это делает раздача/очистка) снимает staging-ссылку.
    await blobRefs.removeByPath(meta.blobPath, 'staging');
    await expect(upload(OWNER, textBytes('next'))).resolves.toBeTruthy();
    expect((await blobRefs.stagingUsage(OWNER)).objects).toBe(1);
  });

  it('освобождение: привязка к сообщению перестаёт занимать квоту', async () => {
    service = makeService(quotaConfig({ maxStagingObjectsPerOwner: 1 }));
    const meta = await upload(OWNER, textBytes('to-message'));

    // Объект стал вложением сообщения — staging больше не расход владельца.
    await blobRefs.add({ blobPath: meta.blobPath, ownerKind: 'message', ownerId: 'msg-1' });
    expect(await blobRefs.stagingUsage(OWNER)).toEqual({ objects: 0, bytes: 0 });

    await expect(upload(OWNER, textBytes('after-attach'))).resolves.toBeTruthy();
  });

  it('потоковая загрузка: квота проверяется по заявленному и по фактическому размеру', async () => {
    service = makeService(quotaConfig({ maxStagingBytesPerOwner: 100 }));
    await upload(OWNER, textBytes('filler', 90));

    // Заявленный `content-length` врёт (10 вместо 50) — ловит повторная проверка
    // по фактическому размеру, объект не публикуется.
    const { Readable } = await import('node:stream');
    const actual = textBytes('actual', 50);
    const err = await service
      .ingestStream({
        stream: Readable.from([actual]) as never,
        declaredMime: 'text/plain',
        stagingOwnerId: OWNER,
        sizeHint: 10,
      })
      .catch((e: unknown) => e);
    expect((err as AttachmentError).code).toBe('quota_exceeded');
    expect((await blobRefs.stagingUsage(OWNER)).bytes).toBe(90);
  });
});
