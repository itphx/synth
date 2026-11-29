import { rm } from 'node:fs/promises';

/**
 * Удалить временный каталог данных теста — **с ретраями**.
 *
 * Тесты backend поднимают живое приложение: `POST /prompt`/`/run` запускают
 * настоящий detached-ход, при старте работают таймеры, pruner'ы, лидер-лок.
 * Их запись может совпасть с удалением каталога: на Linux это
 * `ENOTEMPTY: directory not empty` (файл успевает появиться между обходом и
 * `rmdir`), на Windows — `EBUSY`/`EPERM`. `maxRetries`/`retryDelay` у `fs.rm`
 * сделаны ровно для этого: без них тест падает не по логике, а по гонке с
 * уборкой (наблюдалось как «в изоляции зелено, под нагрузкой красно»).
 *
 * Один шов на пакет: не копировать `maxRetries` по файлам — расхождения
 * бюджетов снова сделают флейки «местными».
 */
export async function rmDataDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
