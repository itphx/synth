// PROP-154: общий баннер «в архиве — настройки доступны только для чтения».
//
// Один вид плашки для всех вкладок правой панели (сессия и проект): стиль —
// как у плашки вкладки «Сессия» (`SessionSettingsTab`, там она уже была).
// Текст — из i18n (`archive.readOnly.session` / `archive.readOnly.project`).

import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'

export interface ArchiveReadOnlyBannerProps {
  /** Что именно в архиве: сессия или проект (выбирает текст). */
  kind: 'session' | 'project'
}

export function ArchiveReadOnlyBanner({ kind }: ArchiveReadOnlyBannerProps) {
  const { t } = useI18n()
  return (
    <div
      role="status"
      data-testid="archive-readonly-banner"
      className="flex items-center gap-2 rounded-lg border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs text-status-warning"
    >
      <Icon name="information" className="size-4 shrink-0" />
      <span>{t(kind === 'project' ? 'archive.readOnly.project' : 'archive.readOnly.session')}</span>
    </div>
  )
}
