/**
 * Мини-хелперы над DTO сообщения (ADR-095, шаг T1 декомпозиции `transportStore.ts`).
 *
 * Модуль без состояния и без импортов из сторов: его читают **обе** стороны
 * разреза — ось истории (`transport/history.ts`) и фасад
 * (`stores/transportStore.ts`). Отдельный файл нужен именно поэтому: положить
 * хелперы в `history.ts` значило бы тянуть ось истории в фасад ради
 * трёхстрочных предикатов, а оставить их в фасаде — получить обратный импорт
 * `history → transportStore` (цикл).
 */

import type { MessageStatus } from '../chatStore'

/**
 * ADR-118 §5: терминальный статус сообщения — «финал» шага. Сообщение с таким
 * статусом не воскрешаем: поздняя дельта/обновление к нему — мусор.
 */
export function isTerminalMessageStatus(status: MessageStatus | null | undefined): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'error'
}

/** Непустая строка из произвольного значения (DTO API без типизации). */
export function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : ''
}
