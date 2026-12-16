// Single-flight с «dirty»-повтором (ADR-162).
//
// Поток проектных сигналов (сотни `project.updated` подряд) не должен плодить
// параллельные перечитывания одного и того же проекта. Семантика:
//
//  * вызовы, пришедшие **до старта** запроса (синхронная пачка, `Promise.all`)
//    схлопываются в один запрос — все получают его результат;
//  * вызов, пришедший **во время** запроса (после старта), помечает `dirty`:
//    после завершения текущего запроса выполняется ровно один повторный
//    (latest-wins);
//  * ошибка не залипает в карте in-flight — слот снимается в `finally`.
//
// Старт запроса откладывается на микрозадачу — именно это отличает
// «параллельные вызовы» (один тик) от «нового запроса во время in-flight».

/** Слот in-flight запроса. */
export interface SingleFlightSlot<T> {
  /** Запрос уже начал выполняться (после микрозадачи старта). */
  started: boolean
  /** Во время запроса пришёл ещё один вызов — нужен один повтор. */
  dirty: boolean
  promise: Promise<T>
}

/**
 * Выполнить `once` в режиме single-flight по ключу `key`.
 *
 * `once` вызывается один раз (или два — если во время запроса пришёл новый
 * вызов), результат последнего вызова возвращается всем ожидающим.
 */
export function runSingleFlight<T>(
  inFlight: Map<string, SingleFlightSlot<T>>,
  key: string,
  once: () => Promise<T>,
): Promise<T> {
  const existing = inFlight.get(key)
  if (existing) {
    if (existing.started) existing.dirty = true
    return existing.promise
  }
  const slot: SingleFlightSlot<T> = {
    started: false,
    dirty: false,
    promise: Promise.resolve() as unknown as Promise<T>,
  }
  inFlight.set(key, slot)
  slot.promise = Promise.resolve().then(async () => {
    slot.started = true
    let result!: T
    try {
      do {
        slot.dirty = false
        result = await once()
      } while (slot.dirty)
    } finally {
      // Снимаем слот синхронно по завершении работы (до резолва промиса
      // ожидающим): вызов, пришедший после, обязан начать новый запрос, а не
      // получить уже устаревший результат.
      if (inFlight.get(key) === slot) inFlight.delete(key)
    }
    return result
  })
  return slot.promise
}
