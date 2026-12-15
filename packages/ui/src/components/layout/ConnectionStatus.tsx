import { useEffect } from 'react'
import { FloatingStatusBanner } from '@/components/layout/FloatingStatusBanner'
import { probeSession } from '@/lib/api/sessionPulse'
import { useI18n } from '@/lib/i18n'
import { useTransportStore } from '@/stores/transportStore'
import {
  CONNECTION_BANNER_DELAY_MS,
  useConnectionBannerVisible,
} from '@/hooks/useConnectionBannerVisible'

export { CONNECTION_BANNER_DELAY_MS }
/** Период проверки сессии, пока баннер висит. */
export const CONNECTION_PROBE_INTERVAL_MS = 15_000

/**
 * Индикация потери связи.
 *
 * Заменяет `ConnectionGuard`: никаких confirm-диалогов и тостов о связи.
 * После 15 с непрерывного не-`online` (включая залипший первый `connecting`)
 * показывает плавающий жёлтый баннер по центру поверх размытого UI с
 * «Повторить»/«Обновить страницу» (общий вид — `FloatingStatusBanner`); при
 * `online` исчезает. Условие видимости — общий хук
 * `useConnectionBannerVisible` (им же подавляется баннер обрыва БД, чтобы два
 * центрированных баннера не наложились).
 * В гибриде баннер показывается тоже (перекрывает inline-баннер гибрида — зато
 * у него есть действия по реконнекту/перезагрузке).
 * `versionMismatch` — не «нет связи»: там уже есть error-тост о несовместимой
 * модели сообщений, баннер связи вводил бы в заблуждение.
 *
 * Раз в 15 с (пока баннер висит) — один probe `GET /auth/status`: если сервер
 * ответил и `authenticated === false`, это реальное истечение сессии (перевод в
 * гостя); сетевая ошибка/таймаут ничего не меняют. Сама проверка и реакция на
 * неё живут в `lib/api/sessionPulse.ts` (там же независимый пульс сессии:
 * живой WS не должен скрывать истёкшую сессию) — здесь только повод.
 *
 * Монтируется вне `AuthGate`, активность — только при `authPhase === 'authenticated'`.
 */
export function ConnectionStatus() {
  const { t } = useI18n()
  const phase = useTransportStore((s) => s.phase)
  const showBanner = useConnectionBannerVisible()

  useEffect(() => {
    if (!showBanner) return
    // Баннер висит — держим сессию под наблюдением. `probeSession` сам решает,
    // можно ли проверять (только `authenticated`), не даёт параллельных
    // запросов и сам обрабатывает `authenticated: false`.
    void probeSession()
    const timer = setInterval(() => void probeSession(), CONNECTION_PROBE_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [showBanner])

  if (!showBanner) return null

  return (
    <FloatingStatusBanner
      testId="connection-banner"
      dataPhase={phase}
      icon="error-warning"
      title={t('connection.banner.title')}
      message={t('connection.banner.message')}
      actions={
        <>
          <button
            type="button"
            data-testid="connection-banner-retry"
            onClick={() => useTransportStore.getState().restart()}
            className="shrink-0 rounded-lg border border-status-warning/40 px-3 py-1.5 text-xs font-medium text-status-warning transition-colors hover:bg-status-warning/20 min-h-9 pointer-coarse:min-h-10"
          >
            {t('connection.banner.retry')}
          </button>
          <button
            type="button"
            data-testid="connection-banner-reload"
            onClick={() => window.location.reload()}
            className="shrink-0 rounded-lg bg-status-warning/20 px-3 py-1.5 text-xs font-medium text-status-warning transition-colors hover:bg-status-warning/30 min-h-9 pointer-coarse:min-h-10"
          >
            {t('connection.banner.reload')}
          </button>
        </>
      }
    />
  )
}
