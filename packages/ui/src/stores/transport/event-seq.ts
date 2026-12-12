// Точка догона событий шины (ADR-118 §6): последний применённый номер
// события по сессиям — значение для `since` при реконнекте, — и сброс этой
// карты. Вынесено из `transportStore.ts` (ADR-095, шаг T4): карту двигает
// диспетчер событий (`transport/dispatcher/index.ts`), а читают подключение
// (`maxEventSeq`) и смена пользователя/инстанса (`resetEventSeqTracking`).
// Обратного импорта нет: модуль не знает ни о фасаде, ни о диспетчере.

/** Точка догона сбрасывается (смена пользователя/инстанса в рамках SPA). */
export function resetEventSeqTracking(): void {
  lastEventSeqBySession.clear()
}

/**
 * ADR-118 §6: последний применённый номер события по сессиям — точка догона.
 * При реконнекте клиент передаёт максимум в `since`, и сервер отдаёт журнал
 * строго после него (без разрыва и без дублей).
 */
export const lastEventSeqBySession = new Map<string, number>()

/**
 * ADR-118 §6: номер события инстансного канала (`pipeline.run.*`) живёт в
 * собственной нумерации — смешивать его с сессионной точкой догона нельзя.
 */
export const INSTANCE_CHANNEL_ID = 'instance'

/** Максимальный номер события по всем сессиям (значение для `since`). */
export function maxEventSeq(): number | undefined {
  let max: number | undefined
  for (const [sessionId, value] of lastEventSeqBySession) {
    if (sessionId === INSTANCE_CHANNEL_ID) continue
    if (max === undefined || value > max) max = value
  }
  return max
}
