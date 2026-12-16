import { useEffect, useState } from 'react'
import { useAuthStore } from '@/stores/authStore'
import { useTransportStore } from '@/stores/transportStore'

/** Сколько связь должна оставаться потерянной, прежде чем показать баннер. */
export const CONNECTION_BANNER_DELAY_MS = 15_000

/**
 * Виден ли баннер «нет связи» (`ConnectionStatus`).
 *
 * Одно правило для двух мест: сам баннер связи и подавление storage-баннеров
 * (`StorageBanners` — `disconnected` и `recovery`; `connecting` и так требует
 * `phase === 'online'`). Все баннеры — центрированные плавающие карточки, поэтому
 * одновременно их быть не должно; приоритет у потери связи с сервером (если
 * сервер недоступен, «БД недоступна» — лишь догадка).
 *
 * Условия видимости: сессия подтверждена (`authPhase === 'authenticated'`),
 * фаза транспорта любая не-`online` (включая залипший первый `connecting`)
 * дольше `CONNECTION_BANNER_DELAY_MS`, и это не `versionMismatch`
 * (несовместимая модель сообщений — отдельный error-тост, баннер «нет связи»
 * вводил бы в заблуждение).
 */
export function useConnectionBannerVisible(): boolean {
  const authPhase = useAuthStore((s) => s.authPhase)
  const phase = useTransportStore((s) => s.phase)
  const phaseSince = useTransportStore((s) => s.phaseSince)
  const versionMismatch = useTransportStore((s) => s.versionMismatch)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const isLost = phase !== 'online' && !versionMismatch
    if (authPhase !== 'authenticated' || !isLost) {
      setVisible(false)
      return
    }
    const elapsed = Date.now() - phaseSince
    if (elapsed >= CONNECTION_BANNER_DELAY_MS) {
      setVisible(true)
      return
    }
    const timer = setTimeout(() => setVisible(true), CONNECTION_BANNER_DELAY_MS - elapsed)
    return () => clearTimeout(timer)
  }, [authPhase, phase, phaseSince, versionMismatch])

  return visible
}
