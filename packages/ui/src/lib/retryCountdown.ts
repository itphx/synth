import { useEffect, useState } from 'react'

/**
 * Обратный отсчёт до повторной попытки — **от дедлайна**, а не от длительности.
 *
 * `retryAt` (epoch ms) приходит аддитивным полем кадра (`retry_at`) и из
 * durable `activity.retry.retryAt`; остаток = `retryAt - Date.now()`, тик раз в
 * секунду. Поэтому перемонтирование (переключение вкладки) продолжает отсчёт,
 * а не начинает его с полной паузы — прежняя версия считала от `retryInMs` и
 * при каждом монтировании показывала «через 5 с» заново (репорт владельца).
 *
 * Единственный источник — `retryAt` (дедлайн): длительность `retry_in` из
 * контракта удалена (решение владельца 2026-12-05 — никаких fallback'ов),
 * поэтому «нет дедлайна» = «нет повтора».
 *
 * `expired` — дедлайн прошёл: повтор уже идёт, точного остатка не знаем,
 * показывать «через 0 с» было бы враньём.
 */
export interface RetryCountdown {
  secondsLeft: number
  expired: boolean
}

export function useRetryCountdown(retryAt: number | undefined): RetryCountdown {
  const [msLeft, setMsLeft] = useState(() =>
    retryAt != null ? Math.max(0, retryAt - Date.now()) : 0,
  )

  useEffect(() => {
    // Остаток считается заново от текущего времени (а не убыванием счётчика):
    // так перемонтирование и смена дедлайна дают правдивое значение.
    const tick = (): number =>
      retryAt != null ? Math.max(0, retryAt - Date.now()) : 0
    // Пересчёт сразу при монтировании/смене дедлайна: значение из стора могло
    // устареть, пока блок был размонтирован.
    setMsLeft(tick())
    const timer = setInterval(() => {
      setMsLeft((prev) => {
        // Без дедлайна (старое ядро) — прежнее убывание от длительности.
        if (retryAt == null) return prev > 0 ? Math.max(0, prev - 1000) : 0
        return tick()
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [retryAt])

  return {
    secondsLeft: Math.ceil(msLeft / 1000),
    expired: retryAt != null && msLeft <= 0,
  }
}
