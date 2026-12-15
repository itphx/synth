// Неблокирующие индикаторы состояния хранилища (A3).
//
// Три роли, две формы показа:
//
// 1. `disconnected` — живой обрыв БД (A2). Мутации в UI превентивно отключены,
//    работа с уже загруженными данными продолжается; видно, с какого времени.
//    Показывается тем же плавающим жёлтым баннером по центру поверх размытого
//    UI, что и «нет связи» (`FloatingStatusBanner`). Поскольку оба баннера
//    центрированные, одновременно их быть не должно: пока виден баннер связи
//    (`useConnectionBannerVisible`), этот не рендерится — приоритет у потери
//    связи с сервером.
// 2. `connecting` — `/health` не отвечает, но канал связи живой: «сервер
//    запускается или БД недоступна». Если канал тоже лёг, индикацию берёт
//    `ConnectionStatus`/`UnreachableScreen` — второй баннер не показываем.
// 3. `recovery` + свёрнутый оверлей — постоянная плашка «только чтение»:
//    человек свернул блокирующий экран, чтобы смотреть диагностику, но забыть
//    про режим восстановления интерфейс не даёт.
//
// Полосы `connecting`/`recovery` — в потоке под шапкой (как
// `HybridOfflineBanner`), без фиксированного позиционирования: они не должны
// перекрывать друг друга и плавающие баннеры.
import { Icon } from '@/components/icon/Icon'
import { FloatingStatusBanner } from '@/components/layout/FloatingStatusBanner'
import { useConnectionBannerVisible } from '@/hooks/useConnectionBannerVisible'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { useAuthStore } from '@/stores/authStore'
import { useTransportStore } from '@/stores/transportStore'
import { useStorageHealthStore } from '@/stores/storageHealthStore'

export function StorageBanners() {
  const { t, locale } = useI18n()
  const authPhase = useAuthStore((s) => s.authPhase)
  const phase = useTransportStore((s) => s.phase)
  const state = useStorageHealthStore((s) => s.state)
  const since = useStorageHealthStore((s) => s.since)
  const lastOkAt = useStorageHealthStore((s) => s.lastOkAt)
  const recoveryOverlayDismissed = useStorageHealthStore((s) => s.recoveryOverlayDismissed)
  // Пока виден баннер «нет связи», центрированный баннер обрыва БД не место:
  // приоритет у потери связи (правило видимости — общее, см. хук).
  const connectionBannerVisible = useConnectionBannerVisible()

  if (authPhase !== 'authenticated') return null

  const sinceText = since ? formatDateTime(since, locale) : null

  if (state === 'disconnected' && !connectionBannerVisible) {
    return (
      <FloatingStatusBanner
        testId="storage-banner-disconnected"
        icon="database-2"
        title={t('storage.disconnected.title')}
        message={t('storage.disconnected.message')}
        meta={
          sinceText ? (
            <span data-testid="storage-banner-since">
              {t('storage.field.since')}: {sinceText}
            </span>
          ) : lastOkAt ? (
            <span data-testid="storage-banner-last-ok">
              {t('storage.field.lastOkAt')}: {formatDateTime(lastOkAt, locale)}
            </span>
          ) : undefined
        }
      />
    )
  }

  // «Сервер перезапускается»: показываем только при живом транспорте — иначе
  // это обычная потеря связи, и её индикацию держит `ConnectionStatus`.
  if (state === 'connecting' && phase === 'online') {
    return (
      <div
        role="status"
        data-testid="storage-banner-connecting"
        className="flex flex-wrap items-center gap-2 border-b border-border/60 bg-surface-subtle px-3 py-1.5 text-xs text-muted-foreground"
      >
        <Icon name="refresh" className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="font-semibold text-foreground">{t('storage.connecting.title')}</span>
        <span className="min-w-0 opacity-90">{t('storage.connecting.message')}</span>
      </div>
    )
  }

  if (state === 'recovery' && recoveryOverlayDismissed) {
    return (
      <div
        role="status"
        data-testid="storage-banner-recovery"
        className="flex flex-wrap items-center gap-2 border-b border-status-warning/30 bg-status-warning/10 px-3 py-1.5 text-xs text-status-warning"
      >
        <Icon name="error-warning" className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 font-semibold">{t('storage.recovery.banner')}</span>
        {sinceText && <span className="shrink-0 opacity-80">{sinceText}</span>}
        <button
          type="button"
          data-testid="storage-banner-show-reason"
          onClick={() => useStorageHealthStore.getState().showRecoveryOverlay()}
          className="ml-auto shrink-0 rounded-lg border border-status-warning/40 px-2 py-1 font-medium transition-colors hover:bg-status-warning/20"
        >
          {t('storage.readonly.show')}
        </button>
      </div>
    )
  }

  return null
}
