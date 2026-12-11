/**
 * Квота **staging**-загрузок на владельца (находка аудита раунда 4 §7).
 *
 * ## Что считается staging-объектом
 *
 * Staging-объект — вложение, загруженное **вне сессии** (`POST /api/v2/attachments`
 * и его chunked-контур `/api/v2/attachments/uploads`), то есть объект, который
 * ещё не стал вложением сообщения: у него нет ссылки `blob_refs` вида
 * `message`/`pipeline-run`/`skill`/`process`. Такой объект живёт до появления
 * ссылки либо до GC (`attachments.gcDays`), и именно он занимает квоту
 * загрузчика.
 *
 * Как только путь попадает в сообщение (промпт, результат тула, шаг пайплайна)
 * или в прогон, объект перестаёт быть staging: расход владельца считается по
 * ссылкам `ownerKind:'staging'`, у которых **нет** других ссылок
 * (`BlobRefRepository.stagingUsage`). Отдельного «списания» при привязке не
 * требуется — иначе каждое место привязки (промпт, тулы, пайплайны, импорт
 * проекта) пришлось бы править вручную, а забытое место давало бы вечную утечку
 * квоты. Снятые/протухшие staging-ссылки убирает GC (`removeByPath`).
 *
 * ## Почему не обход каталога
 *
 * Расход — один запрос к порту учёта ссылок (`blob_refs` в общем хранилище,
 * ADR-096/ADR-116), а не `list()` дерева blob'ов на каждую загрузку: стоимость
 * загрузки не должна зависеть от числа объектов на томе.
 *
 * ## Значения лимитов
 *
 * `0` в любом из двух пределов — «без ограничения» (как `attachments.gcDays`):
 * инстанс, которому квота не нужна, снимает её значением, а не отдельным
 * флагом.
 */

import type { AttachmentsConfig } from '@itphx/synth-shared';
import type { BlobRefRepository, BlobRefUsage } from '../../storage/ports/blob-ref-repository.js';

/** Пределы квоты staging-загрузок (`0` — без ограничения). */
export interface StagingQuotaLimits {
  /** Предел суммарного объёма staging-объектов владельца, байт. */
  maxBytes: number;
  /** Предел числа staging-объектов владельца. */
  maxObjects: number;
}

/** Что именно превышено (машинная часть отказа `429 QUOTA_EXCEEDED`). */
export type StagingQuotaReason = 'staging_bytes' | 'staging_objects';

/** Состояние квоты владельца на момент проверки (для `details` отказа). */
export interface StagingQuotaState {
  limits: StagingQuotaLimits;
  /** Текущий расход владельца (без учёта проверяемого объекта). */
  usage: BlobRefUsage;
}

/** Пределы из эффективной конфигурации вложений (ADR-115). */
export function stagingQuotaLimits(config: AttachmentsConfig): StagingQuotaLimits {
  return {
    maxBytes: config.maxStagingBytesPerOwner ?? 0,
    maxObjects: config.maxStagingObjectsPerOwner ?? 0,
  };
}

/** Действует ли квота хотя бы по одному пределу. */
export function isStagingQuotaEnabled(limits: StagingQuotaLimits): boolean {
  return (limits.maxBytes ?? 0) > 0 || (limits.maxObjects ?? 0) > 0;
}

/**
 * Проверить, влезает ли новая загрузка в квоту владельца.
 *
 * Возвращает причину отказа либо `null`. Проверка **предварительная** (по
 * заявленному/уже принятому размеру) и не заменяет повторную проверку по
 * фактическому размеру: `content-length` — заявление клиента.
 */
export function checkStagingQuota(input: {
  limits: StagingQuotaLimits;
  usage: BlobRefUsage;
  /** Сколько байт добавит загрузка. */
  addBytes: number;
  /** Сколько объектов добавит загрузка (по умолчанию 1). */
  addObjects?: number;
}): StagingQuotaReason | null {
  const { limits, usage } = input;
  const addBytes = Number.isFinite(input.addBytes) && input.addBytes > 0 ? input.addBytes : 0;
  const addObjects = input.addObjects ?? 1;
  if (limits.maxObjects > 0 && usage.objects + addObjects > limits.maxObjects) {
    return 'staging_objects';
  }
  if (limits.maxBytes > 0 && usage.bytes + addBytes > limits.maxBytes) {
    return 'staging_bytes';
  }
  return null;
}

/**
 * Текущий расход владельца по квоте staging-загрузок.
 *
 * `blobRefs` не задан (контур без учёта ссылок — например, сервис вложений без
 * хранилища в тестах) → расход `0`: квота не срабатывает, поведение прежнее.
 */
export async function readStagingUsage(
  blobRefs: BlobRefRepository | undefined,
  ownerId: string,
): Promise<BlobRefUsage> {
  if (!blobRefs) return { objects: 0, bytes: 0 };
  return blobRefs.stagingUsage(ownerId);
}

/** Машинные подробности отказа по квоте staging-загрузок (`error.details`). */
export interface StagingQuotaErrorDetails {
  /** Сработавший предел объёма, байт (`0` — предел не задан). */
  maxStagingBytesPerOwner: number;
  /** Сработавший предел числа объектов (`0` — предел не задан). */
  maxStagingObjectsPerOwner: number;
  /** Текущий расход владельца без проверяемого объекта, байт. */
  stagingBytes: number;
  /** Текущий расход владельца без проверяемого объекта, объектов. */
  stagingObjects: number;
  /** Что именно превышено. */
  reason: StagingQuotaReason;
}

/** Итог проверки квоты: «влезает» либо «превышено» с причиной и расходом. */
export type StagingQuotaVerdict =
  | { ok: true }
  | (StagingQuotaState & { ok: false; reason: StagingQuotaReason; addBytes: number });

/**
 * Проверить загрузку владельца по квоте и вернуть вердикт.
 *
 * `ownerId` не задан либо квота выключена (`0`) либо учёта ссылок нет —
 * `{ok:true}` (поведение прежнее). Расход читается из учёта ссылок
 * (`BlobRefRepository.stagingUsage`) — без обхода blob-каталога.
 *
 * Гонка двух одновременных загрузок одного владельца в пределы квоты допустима:
 * квота — грубый ограничитель терпения диска (проверка и запись расхода — два
 * вызова порта без общей транзакции); расхождение ограничено одним файлом.
 *
 * Проверка консервативна: повторная загрузка тех же байтов (дедуп по
 * content-addressed пути, расход не растёт) тоже считается за +1 объект —
 * загрузчику у самого предела выгоднее переиспользовать уже полученный
 * `blobPath`, а не заливать файл заново.
 */
export async function evaluateStagingQuota(input: {
  blobRefs: BlobRefRepository | undefined;
  config: AttachmentsConfig;
  ownerId: string | undefined;
  /** Сколько байт добавит загрузка. */
  addBytes: number;
}): Promise<StagingQuotaVerdict> {
  const { blobRefs, ownerId } = input;
  if (!ownerId || !blobRefs) return { ok: true };
  const limits = stagingQuotaLimits(input.config);
  if (!isStagingQuotaEnabled(limits)) return { ok: true };
  const usage = await readStagingUsage(blobRefs, ownerId);
  const addBytes = Number.isFinite(input.addBytes) && input.addBytes > 0 ? input.addBytes : 0;
  const reason = checkStagingQuota({ limits, usage, addBytes });
  if (!reason) return { ok: true };
  return { ok: false, reason, limits, usage, addBytes };
}

/**
 * Текст и машинные `details` отказа `429 QUOTA_EXCEEDED` из вердикта.
 *
 * Сообщение — для человека (клиент показывает его, если не хочет разбирать
 * `details`); значения пределов и расхода — в `details`, чтобы UI не парсил текст.
 */
export function stagingQuotaRejection(
  verdict: Extract<StagingQuotaVerdict, { ok: false }>,
): { message: string; details: StagingQuotaErrorDetails } {
  const { reason, limits, usage, addBytes } = verdict;
  const detail =
    reason === 'staging_objects'
      ? `объектов ${usage.objects} + 1 > ${limits.maxObjects}`
      : `объём ${usage.bytes + addBytes} Б > ${limits.maxBytes} Б`;
  return {
    message: `Квота staging-загрузок владельца исчерпана: ${detail}`,
    details: {
      reason,
      maxStagingBytesPerOwner: limits.maxBytes,
      maxStagingObjectsPerOwner: limits.maxObjects,
      stagingBytes: usage.bytes,
      stagingObjects: usage.objects,
    },
  };
}
