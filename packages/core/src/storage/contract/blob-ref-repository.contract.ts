import { describe, expect, it } from 'vitest';
import type { BlobOwnerKind, BlobRef, BlobRefRepository } from '../ports/index.js';

/**
 * Паспорт порта `BlobRefRepository` (ADR-115 §«Хранение», ADR-116 §3,
 * ADR-096).
 *
 * Проверяется общий для всех backend'ов контракт:
 * - `add` **идемпотентен** (первичный ключ — тройка
 *   `blobPath`/`ownerKind`/`ownerId`): повторная запись не создаёт дубля;
 * - `remove` снимает ровно одну ссылку; отсутствие ссылки — не ошибка;
 * - `removeByOwner` снимает все ссылки владельца и возвращает их число;
 *   чужие ссылки не трогает;
 * - `listByOwner` отдаёт пути объектов владельца (детерминированный порядок);
 * - `countRefs` считает ссылки на объект (0 — объект можно удалять), умея
 *   исключать виды владельцев (`excludeKinds` — GC считает только устойчивые);
 * - `removeByPath` снимает ссылки указанного вида на объект (владелец по пути
 *   неизвестен), возвращает число снятых и не трогает другие виды;
 * - `stagingUsage` считает расход владельца для квоты staging-загрузок
 *   (находка аудита раунда 4 §7): объект, ставший вложением сообщения
 *   (ссылка другого вида), квоту не занимает; чужой расход не виден.
 *
 * Байты в `stagingUsage` берутся из необязательного `size` ссылки: реализация,
 * которая размер не хранит, обязана считать `bytes: 0` (счётчик объектов при
 * этом остаётся верным) — паритет file/PG проверяется теми же ожиданиями.
 */
export function describeBlobRefRepository(
  name: string,
  make: () => Promise<{ repo: BlobRefRepository; dispose?: () => Promise<void> }>,
): void {
  describe(name, () => {
    it('пустой репозиторий: ссылок нет, список пуст', async () => {
      const { repo } = await make();
      expect(await repo.listByOwner('message', 'msg-1')).toEqual([]);
      expect(await repo.countRefs('attachments/ab/aa')).toBe(0);
    });

    it('add идемпотентен: повторная запись не создаёт дубля', async () => {
      const { repo } = await make();
      const ref = blobRef('attachments/ab/aa', 'message', 'msg-1');
      await repo.add(ref);
      await repo.add({ ...ref });

      expect(await repo.listByOwner('message', 'msg-1')).toEqual(['attachments/ab/aa']);
      expect(await repo.countRefs('attachments/ab/aa')).toBe(1);
    });

    it('разные владельцы дают разные ссылки на один объект', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));
      await repo.add(blobRef('attachments/ab/aa', 'process', 'proc-1'));

      expect(await repo.countRefs('attachments/ab/aa')).toBe(2);
      expect(await repo.listByOwner('message', 'msg-1')).toEqual(['attachments/ab/aa']);
      expect(await repo.listByOwner('process', 'proc-1')).toEqual(['attachments/ab/aa']);
    });

    it('remove снимает ровно одну ссылку; повтор — не ошибка', async () => {
      const { repo } = await make();
      const ref = blobRef('attachments/ab/aa', 'message', 'msg-1');
      await repo.add(ref);
      await repo.add(blobRef('attachments/ab/aa', 'process', 'proc-1'));

      await repo.remove(ref);
      expect(await repo.countRefs('attachments/ab/aa')).toBe(1);
      expect(await repo.listByOwner('message', 'msg-1')).toEqual([]);

      // Идемпотентность: снятие отсутствующей ссылки — не ошибка.
      await expect(repo.remove(ref)).resolves.toBeUndefined();
      expect(await repo.countRefs('attachments/ab/aa')).toBe(1);
    });

    it('removeByOwner снимает все ссылки владельца и считает их', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));
      await repo.add(blobRef('attachments/ac/bb', 'message', 'msg-1'));
      await repo.add(blobRef('attachments/ab/aa', 'process', 'proc-1'));

      expect(await repo.removeByOwner('message', 'msg-1')).toBe(2);
      expect(await repo.listByOwner('message', 'msg-1')).toEqual([]);
      // Чужой владелец не тронут.
      expect(await repo.listByOwner('process', 'proc-1')).toEqual(['attachments/ab/aa']);

      // Повторный вызов — 0 (ссылок владельца уже нет).
      expect(await repo.removeByOwner('message', 'msg-1')).toBe(0);
      expect(await repo.removeByOwner('message', 'msg-never')).toBe(0);
    });

    it('listByOwner отдаёт пути в детерминированном порядке', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ac/bb', 'message', 'msg-1'));
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));

      expect(await repo.listByOwner('message', 'msg-1')).toEqual([
        'attachments/ab/aa',
        'attachments/ac/bb',
      ]);
    });

    it('countRefs считает ссылки всех владельцев объекта', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));
      await repo.add(blobRef('attachments/ab/aa', 'skill', 'skill-1'));
      await repo.add(blobRef('attachments/ab/aa', 'pipeline-run', 'run-1'));

      expect(await repo.countRefs('attachments/ab/aa')).toBe(3);
      expect(await repo.countRefs('attachments/zz/zz')).toBe(0);
    });

    it('countRefs с excludeKinds не считает staging (устойчивые ссылки GC)', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'staging', 'user-1', 10));
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));

      // Все ссылки — 2; устойчивая (не staging) — 1.
      expect(await repo.countRefs('attachments/ab/aa')).toBe(2);
      expect(await repo.countRefs('attachments/ab/aa', { excludeKinds: ['staging'] })).toBe(1);

      // Исключение всех видов: объект выглядит осиротевшим (GC его удалит).
      await repo.removeByOwner('message', 'msg-1');
      expect(
        await repo.countRefs('attachments/ab/aa', { excludeKinds: ['staging'] }),
      ).toBe(0);
    });

    it('removeByPath снимает ссылки только указанного вида', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'staging', 'user-1', 10));
      await repo.add(blobRef('attachments/ab/aa', 'staging', 'user-2', 10));
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));

      // Чужой вид не тронут, сняты обе staging-ссылки (владельцы разные).
      expect(await repo.removeByPath('attachments/ab/aa', 'staging')).toBe(2);
      expect(await repo.countRefs('attachments/ab/aa')).toBe(1);
      expect(await repo.listByOwner('staging', 'user-1')).toEqual([]);
      expect(await repo.listByOwner('staging', 'user-2')).toEqual([]);
      expect(await repo.listByOwner('message', 'msg-1')).toEqual(['attachments/ab/aa']);

      // Повтор — 0 (идемпотентно).
      expect(await repo.removeByPath('attachments/ab/aa', 'staging')).toBe(0);
    });

    it('stagingUsage считает объекты и байты владельца', async () => {
      const { repo } = await make();
      expect(await repo.stagingUsage('user-1')).toEqual({ objects: 0, bytes: 0 });

      await repo.add(blobRef('attachments/ab/aa', 'staging', 'user-1', 100));
      await repo.add(blobRef('attachments/ac/bb', 'staging', 'user-1', 250));
      // Ссылка без размера (legacy/иная запись) — объект есть, байты 0.
      await repo.add(blobRef('attachments/ad/cc', 'staging', 'user-1'));

      expect(await repo.stagingUsage('user-1')).toEqual({ objects: 3, bytes: 350 });
      // Чужой расход не виден.
      expect(await repo.stagingUsage('user-2')).toEqual({ objects: 0, bytes: 0 });
    });

    it('stagingUsage не считает объект, ставший вложением сообщения', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'staging', 'user-1', 100));
      await repo.add(blobRef('attachments/ac/bb', 'staging', 'user-1', 250));
      // Объект `ab/aa` привязан к сообщению — квоту загрузчика не занимает.
      await repo.add(blobRef('attachments/ab/aa', 'message', 'msg-1'));

      expect(await repo.stagingUsage('user-1')).toEqual({ objects: 1, bytes: 250 });

      // Снятие ссылки сообщения возвращает объект в расход загрузчика.
      await repo.removeByOwner('message', 'msg-1');
      expect(await repo.stagingUsage('user-1')).toEqual({ objects: 2, bytes: 350 });
    });

    it('stagingUsage не учитывает ссылки других видов как расход', async () => {
      const { repo } = await make();
      await repo.add(blobRef('attachments/ab/aa', 'message', 'user-1'));
      await repo.add(blobRef('attachments/ac/bb', 'process', 'user-1'));

      expect(await repo.stagingUsage('user-1')).toEqual({ objects: 0, bytes: 0 });
    });
  });
}

/** Ссылка на объект blob-хранилища для контрактного прогона. */
function blobRef(
  blobPath: string,
  ownerKind: BlobOwnerKind,
  ownerId: string,
  size?: number,
): BlobRef {
  return { blobPath, ownerKind, ownerId, ...(size !== undefined ? { size } : {}) };
}
