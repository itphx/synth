import { useState } from 'react'
import { useUIStore, type ChatDensity, type ChatViewMode } from '@/stores/useUIStore'
import { useI18n } from '@/lib/i18n'
import { profileService } from '@/lib/api/profileService'
import { Icon } from '../icon/Icon'
import { cn } from '@/lib/utils'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { SegmentedControl, type SegmentedControlOption } from '../ui/settings'

interface ChatViewControlsProps {
  /** Уведомление об открытии/закрытии поповера (нужно плавающему тулбару, чтобы не гаснуть, пока открыт поповер). */
  onOpenChange?: (open: boolean) => void
  /** Зазор между кнопкой-триггером и поповером (px); в тулбаре нужен больше, чтобы был видимый отступ от панели. */
  sideOffset?: number
}

/**
 * Быстрый переключатель вида и плотности ленты (плавающий тулбар чата).
 *
 * Значения берутся из `useUIStore`, изменение применяется сразу (стор
 * персистит его сам), а в профиль уезжает best-effort — ошибки глушит
 * `profileService` (managed; в standalone профиля нет).
 */
export const ChatViewControls = ({ onOpenChange, sideOffset = 4 }: ChatViewControlsProps) => {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(false)
  const chatViewMode = useUIStore((s) => s.chatViewMode)
  const setChatViewMode = useUIStore((s) => s.setChatViewMode)
  const chatDensity = useUIStore((s) => s.chatDensity)
  const setChatDensity = useUIStore((s) => s.setChatDensity)

  const title = t('header.chatView.title')

  // Подписи переиспользуют раздел «Настройки → Чат»: новых формулировок не плодим.
  const viewOptions: SegmentedControlOption<ChatViewMode>[] = [
    { value: 'detailed', label: t('chatSettings.viewModeDetailed') },
    { value: 'feed', label: t('chatSettings.viewModeFeed') },
  ]
  const densityOptions: SegmentedControlOption<ChatDensity>[] = [
    { value: 'normal', label: t('chatSettings.densityNormal') },
    { value: 'compact', label: t('chatSettings.densityCompact') },
  ]

  const handleViewModeChange = (mode: ChatViewMode) => {
    setChatViewMode(mode)
    void profileService.syncChatViewModeToProfile(mode)
  }

  const handleDensityChange = (density: ChatDensity) => {
    setChatDensity(density)
    void profileService.syncChatDensityToProfile(density)
  }

  const handleOpenChange = (next: boolean) => {
    setIsOpen(next)
    onOpenChange?.(next)
  }

  return (
    <Popover open={isOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground',
            'transition-colors hover:bg-interactive-hover hover:text-foreground',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          )}
          title={title}
          aria-label={title}
          aria-haspopup="dialog"
          data-testid="chat-view-controls"
        >
          <Icon name="menu" className="size-3.5" />
        </button>
      </PopoverTrigger>

      {/* `collisionPadding` у PopoverContent + ограничение ширины: поповер не
          вылезает за экран на телефоне. */}
      <PopoverContent align="end" sideOffset={sideOffset} className="w-64 max-w-[calc(100vw-1rem)] p-2">
        <div className="space-y-2.5">
          <div className="space-y-1">
            <span className="text-[0.6875rem] font-medium text-muted-foreground">
              {t('chatSettings.viewMode')}
            </span>
            <SegmentedControl
              value={chatViewMode}
              options={viewOptions}
              onChange={handleViewModeChange}
              ariaLabel={t('chatSettings.viewMode')}
              className="w-full"
            />
          </div>
          <div className="space-y-1">
            <span className="text-[0.6875rem] font-medium text-muted-foreground">
              {t('chatSettings.density')}
            </span>
            <SegmentedControl
              value={chatDensity}
              options={densityOptions}
              onChange={handleDensityChange}
              ariaLabel={t('chatSettings.density')}
              className="w-full"
            />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
