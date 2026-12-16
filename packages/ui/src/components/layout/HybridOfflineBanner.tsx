import { useHybridStore, selectIsOffline } from '@/stores/hybridStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useProjectsStore } from '@/stores/projectsStore'
import { useTransportStore } from '@/stores/transportStore'
import { useI18n } from '@/lib/i18n'
import { FloatingStatusBanner } from '@/components/layout/FloatingStatusBanner'
import { useStorageBannerKind } from '@/components/storage/StorageBanners'

/**
 * Неблокирующий баннер offline-деградации (гибридный режим).
 * Показывается, когда гибрид включён, но backend недоступен
 * (`enabled && !connected`) либо списки ответили offline-деградацией
 * (`remote_offline` → `hybridStore.remoteDegraded`): удалённые проекты/сессии
 * неактивны, локальные работают.
 *
 * Если показаны ранее загруженные данные (`stale` в сторах сессий/проектов),
 * добавляется пояснение «Показаны данные до потери связи» — иначе пустой/
 * усечённый список выглядит как «всё пропало».
 *
 * Вид — тот же жёлтый плавающий баннер по центру поверх размытого UI
 * (`FloatingStatusBanner`), что у `ConnectionStatus` и баннеров хранилища.
 * Карточки центрированные, поэтому одновременно их быть не должно:
 * приоритет — баннер связи (`useConnectionBannerVisible`) > storage-баннер
 * (`useStorageBannerKind`) > этот гибридный баннер. Пока транспорт не в
 * `online`, индикацию держит `ConnectionStatus`; пока виден любой
 * storage-баннер — этот не рендерится (ADR-123).
 */
export function HybridOfflineBanner() {
  const { t } = useI18n()
  const isOffline = useHybridStore(selectIsOffline)
  const sessionsStale = useSessionsStore((s) => s.stale)
  const projectsStale = useProjectsStore((s) => s.stale)
  const phase = useTransportStore((s) => s.phase)
  const storageBannerKind = useStorageBannerKind()

  if (!isOffline || phase !== 'online') return null
  if (storageBannerKind !== null) return null

  const stale = sessionsStale || projectsStale

  return (
    <FloatingStatusBanner
      testId="hybrid-offline-banner"
      icon="error-warning"
      title={t('hybrid.offlineBanner')}
      meta={
        stale ? (
          <span data-testid="hybrid-stale-list">{t('hybrid.staleList')}</span>
        ) : undefined
      }
    />
  )
}
