/**
 * ADR-153 §5 (волна C): **секретный режим записи файла**.
 *
 * Если в аргументах пишущего тула (`write_file`, `edit_file`, `patch`) есть
 * v2-ссылка на секрет (`⟦SYNTH_SECRET:<адрес>⟧`, `findVaultSecretTokens`), то
 * в файл попадёт **значение** секрета. Такой файл пишется с правами `0600`
 * (только владелец), а содержимое не выводится в результат/метаданные тула:
 * иначе значение секрета осело бы в истории сессии, событиях и UI.
 *
 * Правило **автоматическое**, но отключаемое: параметр тула `secret`
 *
 * - `false` — «это обычные данные» (фикстура, пример конфига со ссылкой в
 *   тексте): права не сужаются, поведение прежнее;
 * - `true` — форсировать `0600` даже без ссылки (файл-получатель секрета,
 *   значение подставит следующая команда).
 *
 * Детект идёт по **входному** тексту (до деобфускации): после подстановки
 * ссылки в тексте уже значение, и признак пришлось бы угадывать по нему.
 *
 * Legacy-плейсхолдер `⟦SYNTH_SECRET_N⟧` этим правилом не покрыт осознанно:
 * `findVaultSecretTokens` его не разбирает (ADR-153 §1 — legacy навсегда), а
 * собственного адреса у него нет. Такой плейсхолдер разворачивается из карты
 * сессии, и его следует писать через `secret: true`.
 */

import { findVaultSecretTokens } from '@itphx/synth-shared';
import type { ExecutionFs } from '../../execution/ports/index.js';

/**
 * Права файла, в который попадает значение секрета: чтение/запись только
 * владельцу. Совпадает с правами прочих файловых материализаций секретов
 * (`security/instance-secrets.ts` — `materializeSecretFile`).
 */
export const SECRET_FILE_MODE = 0o600;

/** В тексте есть v2-ссылка на секрет (`⟦SYNTH_SECRET:<адрес>⟧`). */
export function containsSecretToken(text: string): boolean {
  return findVaultSecretTokens(text).length > 0;
}

/**
 * Нужен ли секретный режим записи.
 *
 * @param texts — входные тексты правки (у `patch` — по одной правке: `content`
 *   для `add`, `new_string` для `update`);
 * @param secret — явный флаг тула: `false` отключает авторежим, `true`
 *   форсирует его.
 */
export function isSecretFileWrite(texts: readonly string[], secret?: boolean): boolean {
  if (secret === true) return true;
  if (secret === false) return false;
  return texts.some((text) => (typeof text === 'string' ? containsSecretToken(text) : false));
}

/**
 * Записать текст через порт исполнения.
 *
 * Секретный файл — с явными правами (`0600`): и inline-, и remote-реализация
 * порта получают один и тот же `mode` (у исполнителя — полем `mode` тела
 * `POST /fs/write-file`). Обычная запись идёт прежним вызовом без опций:
 * поведение сторонних реализаций порта и моков не меняется.
 */
export async function writeFileViaPort(
  fs: ExecutionFs,
  path: string,
  content: string,
  secret: boolean,
): Promise<void> {
  if (!secret) {
    await fs.writeFile(path, content);
    return;
  }
  await fs.writeFile(path, content, { mode: SECRET_FILE_MODE });
}
