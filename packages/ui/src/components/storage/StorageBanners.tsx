// Неблокирующие индикаторы состояния хранилища (A3).
//
// Три роли, одна форма показа: жёлтая плавающая скруглённая карточка по центру
// поверх размытого UI (`FloatingStatusBanner`) — та же, что у баннера «нет
// связи» (`ConnectionStatus`).
//
// 1. `disconnected` — живой обрыв БД (A2). Мутации в UI превентивно отключены,
//    работа с уже загруженными данными продолжается; видно, с какого времени.
// 2. `connecting` — `/health` не отвечает, но канал связи живой: «сервер
//    запускается или БД недоступна». Если канал тоже лёг, индикацию берёт
//    `ConnectionStatus`/`UnreachableScreen` — второй баннер не показываем.
// 3. `recovery` + свёрнутый оверлей — постоянная карточка «только чтение»:
//    человек свернул блокирующий экран, чтобы смотреть диагностику, но забыть
//    про режим восстановления интерфейс не даёт.
//
// Поскольку все карточки центрированные, одновременно их быть не должно.
// Приоритет: баннер связи (`useConnectionBannerVisible`) > storage-баннер >
// hybrid offline (`HybridOfflineBanner`). Правило видимости storage-баннера
// вычисляет один экспортируемый селектор `selectStorageBanner` (он же хук
// `useStorageBannerKind`) — им пользуются и этот компонент, и
// `HybridOfflineBanner`, чтобы условия не разъехались.
import { FloatingStatusBanner } from '@/components/layout/FloatingStatusBanner'
import { useConnectionBannerVisible } from '@/hooks/useConnectionBannerVisible'
import { useI18n } from '@/lib/i18n'
import { formatDateTime } from '@/lib/formatDate'
import { useAuthStore, type AuthPhase } from '@/stores/authStore'
import { useTransportStore, type ConnectionPhase } from '@/stores/transportStore'
import {
  useStorageHealthStore,
  type StorageHealthState,
} from '@/stores/storageHealthStore'

/** Какой из неблокирующих storage-баннеров показан сейчас (или `null`). */
export type StorageBannerKind = 'disconnected' | 'connecting' | 'recovery'

/** Вход селектора видимости — значения сторов (чистая функция, без хуков). */
export interface StorageBannerInput {
  authPhase: AuthPhase
  phase: ConnectionPhase
  state: StorageHealthState
  recoveryOverlayDismissed: boolean
  /** Виден ли сейчас баннер «нет связи» (`useConnectionBannerVisible`). */
  connectionBannerVisible: boolean
}

/**
 * Какой storage-баннер виден — **единое правило** для `StorageBanners` и
 * `HybridOfflineBanner`.
 *
 * Приоритеты: до входа (`authPhase !== 'authenticated'`) не показываем ничего;
 * пока виден баннер связи — storage-баннеры (`disconnected`, `recovery`)
 * молчат (их карточки центрированные, накладываться нельзя); `connecting` и
 * так требует живого транспорта (`phase === 'online'`).
 */
export function selectStorageBanner(input: StorageBannerInput): StorageBannerKind | null {
  const { authPhase, phase, state, recoveryOverlayDismissed, connectionBannerVisible } = input
  if (authPhase !== 'authenticated') return null
  if (state === 'disconnected') return connectionBannerVisible ? null : 'disconnected'
  // «Сервер перезапускается»: показываем только при живом транспорте — иначе
  // это обычная потеря связи, и её индикацию держит `ConnectionStatus`.
  if (state === 'connecting') return phase === 'online' ? 'connecting' : null
  // `recovery` может пережить потерю связи (состояние из последнего `/health`),
  // поэтому и он подавляется видимым баннером связи.
  if (state === 'recovery') {
    return recoveryOverlayDismissed && !connectionBannerVisible ? 'recovery' : null
  }
  return null
}

/** React-хук к тому же правилу: подписывается на сторы и отдаёт вид баннера. */
export function useStorageBannerKind(): StorageBannerKind | null {
  const authPhase = useAuthStore((s) => s.authPhase)
  const phase = useTransportStore((s) => s.phase)
  const state = useStorageHealthStore((s) => s.state)
  const recoveryOverlayDismissed = useStorageHealthStore((s) => s.recoveryOverlayDismissed)
  const connectionBannerVisible = useConnectionBannerVisible()
  return selectStorageBanner({
    authPhase,
    phase,
    state,
    recoveryOverlayDismissed,
    connectionBannerVisible,
  })
}

export function StorageBanners() {
  const { t, locale } = useI18n()
  const since = useStorageHealthStore((s) => s.since)
  const lastOkAt = useStorageHealthStore((s) => s.lastOkAt)
  const kind = useStorageBannerKind()

  if (!kind) return null

  const sinceText = since ? formatDateTime(since, locale) : null

  if (kind === 'disconnected') {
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

  if (kind === 'connecting') {
    return (
      <FloatingStatusBanner
        testId="storage-banner-connecting"
        icon="refresh"
        title={t('storage.connecting.title')}
        message={t('storage.connecting.message')}
      />
    )
  }

  return (
    <FloatingStatusBanner
      testId="storage-banner-recovery"
      icon="error-warning"
      title={t('storage.recovery.banner')}
      meta={
        sinceText ? (
          <span data-testid="storage-banner-since">{sinceText}</span>
        ) : undefined
      }
      actions={
        <button
          type="button"
          data-testid="storage-banner-show-reason"
          onClick={() => useStorageHealthStore.getState().showRecoveryOverlay()}
          className="shrink-0 rounded-lg border border-status-warning/40 px-3 py-1.5 text-xs font-medium text-status-warning transition-colors hover:bg-status-warning/20 min-h-9 pointer-coarse:min-h-10"
        >
          {t('storage.readonly.show')}
        </button>
      }
    />
  )
}
