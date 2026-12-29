import { useCallback, useRef, useState } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import type { ReasoningLevel } from '@itphx/synth-shared'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { useUIStore } from '@/stores/useUIStore'
import { useComposerSelection } from '@/lib/composerSelection'
import { synthApi } from '@/lib/api/synthApi'
import { usePaneCompact } from '@/components/layout/PaneNarrowContext'
import { Icon } from '../icon/Icon'
import {
  MobileMenuSheet,
  sheetTriggerHandlers,
  sheetTriggerOpenProps,
  useTriggerGap,
} from '../ui/MobileMenuSheet'

/** Доступные уровни размышлений по типу провайдера (Default — всегда первый). */
const REASONING_LEVELS_BY_PROVIDER_TYPE: Record<string, ReasoningLevel[]> = {
  openai: ['default', 'none', 'low', 'medium', 'high'],
  generic: ['default', 'none', 'low', 'medium', 'high'],
  anthropic: ['default', 'none', 'high'],
  ollama: ['default', 'none', 'low'],
}

/**
 * Классы пункта списка уровней. Общие для поппера (десктоп) и мобильного листа:
 * пункт Radix вне своего `Root` не рендерится, поэтому в листе это кнопка.
 */
const LEVEL_ITEM_CLASS =
  'text-xs flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer hover:bg-interactive-hover data-[highlighted]:bg-interactive-selection outline-none w-full text-left'

export interface ReasoningLevelSelectorProps {
  /** Сессия композера (обычный режим). В управляемом режиме не используется. */
  sessionId?: string
  /** Управляемый режим: текущий уровень (`null` — не задано). */
  value?: ReasoningLevel | null
  /**
   * Управляемый режим: выбор → только колбэк `onChange` — сессия не пишется
   * (`synthApi.updateSession` не зовётся).
   */
  onChange?: (level: ReasoningLevel | null) => void
  /** Провайдер для набора уровней; не задан — выбранный провайдер стора. */
  providerName?: string
  /** Пункт «Не задано» (`null`) в списке уровней (для проектного умолчания). */
  allowClear?: boolean
  /** Заблокировано (архив/read-only): список не открывается, выбор не меняется. */
  disabled?: boolean
}

export function ReasoningLevelSelector({
  sessionId,
  value,
  onChange,
  providerName,
  allowClear = false,
  disabled = false,
}: ReasoningLevelSelectorProps) {
  /** Управляемый режим: `onChange` задан — сессия не трогается. */
  const controlled = typeof onChange === 'function'
  const { t } = useI18n()
  const { deviceType } = useDevice()
  const centralNarrow = useUIStore((s) => s.centralNarrow)
  // PROP-165: узкая колонка центра (две колонки) — тот же мобильный режим.
  const paneCompact = usePaneCompact()
  const isMobile = deviceType !== 'desktop' || centralNarrow || paneCompact
  const [open, setOpen] = useState(false)
  const providers = useProvidersStore((s) => s.providers)
  const storeProviderName = useProvidersStore((s) => s.selectedProviderName)
  /** Провайдер набора уровней: проп важнее глобального выбора (управляемый режим). */
  const effectiveProviderName = providerName ?? storeProviderName
  const session = useSessionsStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined))
  /**
   * Рамка кнопки — якорь мобильного листа: панель встаёт над **рамкой**, а не над
   * внутренней кнопкой (она ниже на толщину рамки и паддинга).
   */
  const frameRef = useRef<HTMLDivElement | null>(null)
  /**
   * `sideOffset` десктопного поппера = зазор под кнопкой (замер при открытии):
   * интервал над кнопкой равен интервалу под ней, как в мобильном листе. Якорь —
   * та же рамка кнопки, что и у листа (мобильной ветке зазор не нужен: его
   * считает лист, поэтому `open && !isMobile`).
   */
  const triggerGap = useTriggerGap(open && !isMobile, frameRef)

  const currentProvider = providers.find((p) => p.name === effectiveProviderName)
  const availableLevels = REASONING_LEVELS_BY_PROVIDER_TYPE[currentProvider?.type ?? ''] ?? ['default', 'none']
  // Уровень — по единому правилу композера (`lib/composerSelection`).
  const composerLevel = useComposerSelection(controlled ? undefined : sessionId).reasoningLevel as ReasoningLevel
  /** Текущее значение: в управляемом режиме — из `value` (`null` — не задано). */
  const currentLevel: ReasoningLevel | null = controlled ? (value ?? null) : composerLevel
  /** Подпись триггера: при `null` — уровень по умолчанию. */
  const shownLevel: ReasoningLevel = currentLevel ?? 'default'
  /** Пункт «Не задано» — только в управляемом режиме с `allowClear`. */
  const showClear = controlled && allowClear

  /**
   * Открытие/закрытие — стабильные колбэки, как у модели и агента: одна и та же
   * последовательность обработчиков во всех трёх списках (лист не должен
   * пересоздавать обработчик `Escape` на каждый рендер).
   */
  const openSheet = useCallback(() => setOpen(true), [])
  const closeSheet = useCallback(() => setOpen(false), [])

  const handleSelect = async (level: ReasoningLevel | null) => {
    if (disabled) return
    if (level === currentLevel) {
      setOpen(false)
      return
    }
    setOpen(false)
    if (controlled) {
      // Управляемый режим: только колбэк, без записи в сессию.
      onChange?.(level)
      return
    }
    if (!level || !sessionId) return
    try {
      const updated = await synthApi.updateSession(sessionId, {
        settings: { ...(session?.settings ?? {}), reasoningLevel: level },
      })
      useSessionsStore.getState().upsertSession(updated)
    } catch {
      // ignore
    }
  }

  /** Пункт «Не задано»: сброс значения (управляемый режим + `allowClear`). */
  const clearRow = (inSheet: boolean) => {
    const active = currentLevel === null
    const content = (
      <>
        <span className={`font-medium truncate flex-1 ${active ? 'text-primary' : 'text-foreground'}`}>
          {t('chat.reasoning.notSet')}
        </span>
        {active && <Icon name="check" className="size-3.5 text-primary shrink-0" />}
      </>
    )
    return inSheet ? (
      <button
        key="__not_set"
        type="button"
        role="menuitem"
        onClick={() => void handleSelect(null)}
        className={LEVEL_ITEM_CLASS}
        data-testid="reasoning-clear"
      >
        {content}
      </button>
    ) : (
      <DropdownMenu.Item
        key="__not_set"
        onSelect={() => void handleSelect(null)}
        className={LEVEL_ITEM_CLASS}
        data-testid="reasoning-clear"
      >
        {content}
      </DropdownMenu.Item>
    )
  }

  /**
   * Мобильная зона (телефон/планшет и узкая центральная колонка — `centralNarrow`):
   * тот же список уровней в общем мобильном листе (`MobileMenuSheet`) — панель
   * растёт вверх от кнопки, зазор над кнопкой равен зазору под ней. Ширина —
   * **по содержимому** (`widthMode="content"`, минимум 140px) с выравниванием по
   * правому краю кнопки: уровни — компактный список, растягивать его на всю
   * ширину композера (как модель и агент) не нужно, раньше это был компактный
   * поппер. Раньше здесь был поппер `side="top"`: при открытой клавиатуре тап по
   * кнопке скрывал её, поле ввода уезжало вниз, а список «повисал посреди
   * экрана». Десктопная ветка (ниже) остаётся прежним поппером.
   */
  if (isMobile) {
    const triggerOpen = sheetTriggerOpenProps(open)
    // Переключение по `pointerdown` с подавлением парного `click`: `click` на
    // Android после закрытия по backdrop открывал список заново («моргание»),
    // а при скрытии клавиатуры мог не прийти вовсе.
    const triggerHandlers = sheetTriggerHandlers({
      open,
      onOpen: openSheet,
      onClose: closeSheet,
    })
    return (
      // Рамка вокруг кнопки — тот же вид, что и на десктопе.
      <div
        ref={frameRef}
        className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border/80 bg-surface-subtle p-0.5"
      >
        <button
          type="button"
          disabled={disabled}
          className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium text-foreground hover:bg-interactive-hover transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed${triggerOpen.className ? ` ${triggerOpen.className}` : ''}`}
          title={t('chat.reasoning.title')}
          aria-label={t('chat.reasoning.title')}
          aria-haspopup="menu"
          aria-expanded={open}
          // Маркер открытого листа: подсветка триггера читается программно.
          data-sheet-open={triggerOpen['data-sheet-open']}
          {...triggerHandlers}
        >
          <Icon name="brain" className="size-3 shrink-0 text-muted-foreground" />
        </button>
        <MobileMenuSheet
          open={open}
          onClose={closeSheet}
          anchorRef={frameRef}
          ariaLabel={t('chat.reasoning.title')}
          widthMode="content"
          scrollClassName="p-1"
        >
          <div className="px-2 py-1 text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground">
            {t('chat.reasoning.title')}
          </div>
          {showClear ? clearRow(true) : null}
          {availableLevels.map((level) => {
            const active = currentLevel === level
            return (
              <button
                key={level}
                type="button"
                role="menuitem"
                onClick={() => void handleSelect(level)}
                className={LEVEL_ITEM_CLASS}
              >
                <span className={`font-medium truncate flex-1 ${active ? 'text-primary' : 'text-foreground'}`}>
                  {t(`chat.reasoning.${level}`)}
                </span>
                {active && <Icon name="check" className="size-3.5 text-primary shrink-0" />}
              </button>
            )
          })}
        </MobileMenuSheet>
      </div>
    )
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={(next) => { if (!disabled) setOpen(next) }}>
      <div
        ref={frameRef}
        className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border/80 bg-surface-subtle p-0.5"
      >
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            disabled={disabled}
            className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium text-foreground hover:bg-interactive-hover transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            title={t('chat.reasoning.title')}
            aria-label={t('chat.reasoning.title')}
          >
            <Icon name="brain" className="size-3 shrink-0 text-muted-foreground" />
            <span className="@max-[212px]:hidden">{t(`chat.reasoning.${shownLevel}`)}</span>
          </button>
        </DropdownMenu.Trigger>
      </div>

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side="top"
          sideOffset={triggerGap}
          align="end"
          collisionPadding={8}
          className="min-w-[8.75rem] p-1 bg-popover text-popover-foreground rounded-xl ring-1 ring-foreground/10 shadow-lg z-50"
        >
          <div className="px-2 py-1 text-[0.625rem] font-medium uppercase tracking-wide text-muted-foreground">
            {t('chat.reasoning.title')}
          </div>
          {showClear ? clearRow(false) : null}
          {availableLevels.map((level) => {
            const active = currentLevel === level
            return (
              <DropdownMenu.Item
                key={level}
                onSelect={() => handleSelect(level)}
                className={LEVEL_ITEM_CLASS}
              >
                <span className={`font-medium truncate flex-1 ${active ? 'text-primary' : 'text-foreground'}`}>
                  {t(`chat.reasoning.${level}`)}
                </span>
                {active && <Icon name="check" className="size-3.5 text-primary shrink-0" />}
              </DropdownMenu.Item>
            )
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
