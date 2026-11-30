import { useEffect, useRef } from 'react'
import { useTransportStore } from '@/stores/transportStore'
import { useUIStore } from '@/stores/useUIStore'
import { useAuthStore } from '@/stores/authStore'
import { startSessionPulse, stopSessionPulse } from '@/lib/api/sessionPulse'
import { startStorageHealthPolling, stopStorageHealthPolling } from '@/stores/storageHealthStore'

/**
 * Единый менеджер транспорта.
 *
 * Транспорт запускается по факту авторизации (`authPhase === 'authenticated'`),
 * а не по наличию профиля: ошибка `GET /auth/profile` (профиль не загрузился)
 * больше не блокирует подключение. При уходе в `guest`/`unreachable` —
 * отключается.
 *
 * Здесь же (компонент смонтирован **вне** `AuthGate` и живёт всё время) —
 * независимый пульс сессии: `GET /auth/status` раз в
 * `SESSION_PULSE_INTERVAL_MS` (+ мгновенно при возврате фокуса/вкладки). Без
 * него истёкшая сессия при живом WS оставалась незамеченной: события шли,
 * REST отвечал 401, а форма входа не появлялась.
 */
export function BackendConnection() {
  const authPhase = useAuthStore((s) => s.authPhase)
  const transportMode = useUIStore((s) => s.transportMode)
  const wasInitRef = useRef(false)
  const prevModeRef = useRef<typeof transportMode | null>(null)

  useEffect(() => {
    if (authPhase !== 'authenticated') {
      if (wasInitRef.current) {
        useTransportStore.getState().disconnect()
        wasInitRef.current = false
        prevModeRef.current = null
      }
      return
    }

    const isInit = prevModeRef.current === null
    const modeChanged = prevModeRef.current !== null && prevModeRef.current !== transportMode
    prevModeRef.current = transportMode

    if (isInit || modeChanged) {
      useTransportStore.getState().setTransportMode(transportMode)
    }

    if (!wasInitRef.current) {
      wasInitRef.current = true
    }
  }, [authPhase, transportMode])

  // Пульс сессии: один таймер на приложение, только для авторизованного
  // пользователя. Уход в `guest` (истёкшая сессия, выход) гасит его — гостю
  // проверять нечего, а размонтирование снимает таймер и слушатели.
  useEffect(() => {
    if (authPhase !== 'authenticated') {
      stopSessionPulse()
      return
    }
    startSessionPulse()
    return () => stopSessionPulse()
  }, [authPhase])

  // A3: опрос состояния хранилища (`GET /health` раз в 12 с + пауза в скрытой
  // вкладке). Живёт рядом с пульсом сессии и по тем же правилам: гостю
  // хранилище не нужно, а смена `authPhase` гасит таймер.
  useEffect(() => {
    if (authPhase !== 'authenticated') {
      stopStorageHealthPolling()
      return
    }
    startStorageHealthPolling()
    return () => stopStorageHealthPolling()
  }, [authPhase])

  return null
}
