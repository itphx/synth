import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useAgentsStore } from '@/stores/agentsStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useI18n } from '@/lib/i18n'
import { useDevice } from '@/hooks/useDevice'
import { useUIStore } from '@/stores/useUIStore'
import { usePaneCompact } from '@/components/layout/PaneNarrowContext'
import { useComposerSelection } from '@/lib/composerSelection'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
import { resolveColor } from '@/lib/utils'
import { Icon } from '../icon/Icon'
import { ScrollableOverlay } from '../ui/ScrollableOverlay'
import {
  MobileMenuSheet,
  sheetTriggerHandlers,
  sheetTriggerOpenProps,
  useTriggerGap,
} from '../ui/MobileMenuSheet'
import { Divider } from '../ui/Divider'
import { SelectorSearchRow } from './SelectorSearchRow'
import { agentTooltipLines, agentTooltipText } from '@/lib/composerTooltips'

export interface AgentModeSelectorProps {
  /** Сессия композера (обычный режим). В управляемом режиме не используется. */
  sessionId?: string
  /** Управляемый режим: id выбранного агента (`null` — не задано). */
  value?: string | null
  /**
   * Управляемый режим: выбор → только колбэк (`onChange`) — сессия не пишется,
   * `useSessionsStore`/`useAgentsStore.activeAgentId` не меняются.
   */
  onChange?: (agentId: string | null) => void
  /** Контекст реестра (как у сессии: `?project_id=`). Не задан — реестр инстанса. */
  projectId?: string
  /**
   * Какой реестр грузить: `project` — `GET /agents` (как у сессии),
   * `instance` — весь реестр `GET /agents/all` (для умолчаний проекта и т.п.).
   */
  agentsScope?: 'project' | 'instance'
  /** Пункт «Не задано» вверху списка (`null`); в управляемом режиме заменяет сброс на умолчание. */
  allowClear?: boolean
  /** Подпись триггера, когда значения нет. */
  placeholder?: string
  /** Отключить триггер. */
  disabled?: boolean
  /** Доступное имя триггера (`aria-label`). */
  ariaLabel?: string
  /** `data-testid` триггера. */
  testId?: string
}

/**
 * Потолок высоты десктопного дропдауна — реально доступное место от Radix.
 *
 * Radix-поппер (`side="top"`) высоту контента не ограничивает: `size`-middleware
 * лишь выставляет `--radix-dropdown-menu-content-available-height`. Прежний
 * потолок списка (`min(800px, calc(100dvh - 12rem))`) — константа-угадайка: она не
 * знает, где стоит триггер (в композере у нижней кромки), поэтому при большом
 * списке панель уезжала за верхнюю кромку экрана и шапка с поиском обрезалась.
 * Фоллбек сохраняет прежний потолок там, где переменная не выставлена (jsdom).
 */
const DESKTOP_CONTENT_MAX_HEIGHT =
  'var(--radix-dropdown-menu-content-available-height, min(800px, calc(100dvh - 12rem)))'

/**
 * Проект сессии — контекст реестра агентов (п.13).
 *
 * `GET /agents?project_id=` отдаёт пересечение с `project.llm.allowedAgents`:
 * селект не должен предлагать роль, которую приём промпта отклонит
 * `403 AGENT_FORBIDDEN`. Сессия без проекта — инстансный реестр.
 */
function projectIdOfSession(
  sessions: ReadonlyArray<{ id: string; project_id?: string | null }>,
  sessionId: string,
): string {
  return sessions.find((session) => session.id === sessionId)?.project_id ?? ''
}

export function AgentModeSelector({
  sessionId,
  value,
  onChange,
  projectId: projectIdProp,
  agentsScope = 'project',
  allowClear = false,
  placeholder,
  disabled = false,
  ariaLabel,
  testId,
}: AgentModeSelectorProps) {
  /** Управляемый режим: `onChange` задан — сессия и глобальный выбор не трогаются. */
  const controlled = typeof onChange === 'function'
  const storeAgents = useAgentsStore(s => s.agents)
  const defaultAgentId = useAgentsStore(s => s.defaultAgentId)
  const setActiveAgentId = useAgentsStore(s => s.setActiveAgentId)
  const loadAgents = useAgentsStore(s => s.loadAgents)
  const storeLoading = useAgentsStore(s => s.loading)
  const revision = useAgentsStore(s => s.revision)
  /** п.13: проект сессии — реестр запрашивается с `?project_id=`. */
  const sessionProjectId = useSessionsStore((s) => (sessionId ? projectIdOfSession(s.sessions, sessionId) : ''))
  /** Управляемый режим: проект приходит пропом; иначе — проект сессии. */
  const projectId = controlled ? (projectIdProp ?? '') : sessionProjectId
  /**
   * Локальный реестр (управляемый режим или `agentsScope='instance'`):
   * запрос идёт мимо стора, чтобы не менять `activeAgentId` и не сужать allowlist.
   */
  const useLocalRegistry = controlled || agentsScope === 'instance'
  const [localAgents, setLocalAgents] = useState<AgentInfo[] | null>(null)
  const [localLoading, setLocalLoading] = useState(false)
  const agents = useLocalRegistry ? (localAgents ?? []) : storeAgents
  const agentsLoading = useLocalRegistry ? localLoading : storeLoading
  const { t } = useI18n()
  const { deviceType } = useDevice()
  const centralNarrow = useUIStore((s) => s.centralNarrow)
  // PROP-165: узкая колонка центра (две колонки) — тот же мобильный режим.
  const paneCompact = usePaneCompact()
  const isMobile = deviceType !== 'desktop' || centralNarrow || paneCompact
  const [open, setOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const sheetScrollRef = useRef<HTMLElement | null>(null)
  /**
   * `sideOffset` десктопного дропдауна = зазор под кнопкой (замер при открытии):
   * интервал над кнопкой равен интервалу под ней, как в мобильном листе
   */
  const triggerGap = useTriggerGap(open && !isMobile, triggerRef)

  /** Загрузка реестра: стор (обычный режим) или локально (`instance`/управляемый). */
  const reloadAgents = useCallback(async () => {
    if (!useLocalRegistry) {
      await loadAgents(sessionId, projectId || undefined)
      return
    }
    setLocalLoading(true)
    try {
      const response = agentsScope === 'instance'
        ? await synthApi.getAllAgents()
        : await synthApi.getAgents(sessionId, projectId ? { projectId } : undefined)
      setLocalAgents(response.agents)
    } catch {
      // Ошибка загрузки — список остаётся пустым (в управляемом режиме нечего показать).
    } finally {
      setLocalLoading(false)
    }
  }, [useLocalRegistry, agentsScope, sessionId, projectId, loadAgents])

  useEffect(() => {
    void reloadAgents()
  }, [reloadAgents, revision])

  // Показ — по единому правилу (`lib/composerSelection`): настройки сессии →
  // глобальный выбор. Глобальный `activeAgentId` один на клиент и
  // переключается при открытии любой вкладки, поэтому раньше после смены
  // сессии в поле ввода показывался агент предыдущей.
  // Фоллбек на глобальный выбор уже внутри правила — здесь только результат.
  // В управляемом режиме значение берётся только из `value`.
  const composerShownAgentId = useComposerSelection(controlled ? undefined : sessionId).agentRole
  const shownAgentId: string | null = controlled ? (value ?? null) : (composerShownAgentId ?? null)
  const activeAgent = agents.find((a) => a.id === shownAgentId)
  const defaultAgent = agents.find((a) => a.id === defaultAgentId)
  /** Подпись пустого значения: у управляемого — `placeholder`, у обычного — `Agent`. */
  const emptyLabel = placeholder ?? (controlled ? '—' : 'Agent')
  const shownLabel = activeAgent?.display_name || shownAgentId || emptyLabel

  const sortedAgents = useMemo(() => {
    const list = [...agents]
    const assistantIdx = list.findIndex((a) => a.id === 'assistant')
    if (assistantIdx > -1) {
      const [assistant] = list.splice(assistantIdx, 1)
      list.unshift(assistant)
    }
    return list
  }, [agents])

  const filtered = searchQuery.trim()
    ? sortedAgents.filter((a) => {
        const q = searchQuery.toLowerCase()
        return (
          a.agent_mode == null || a.agent_mode.includes('primary')
        ) && (
          a.display_name.toLowerCase().includes(q) ||
          a.id.toLowerCase().includes(q) ||
          (a.description && a.description.toLowerCase().includes(q))
        )
      })
    : sortedAgents.filter((a) => a.agent_mode == null || a.agent_mode.includes('primary'))

  /** Один путь закрытия: пункт/Escape/тап вне — сбрасываем и поиск. */
  const closeMenu = useCallback(() => {
    setOpen(false)
    setSearchQuery('')
  }, [])
  /** Один путь открытия — та же последовательность, что у модели и размышлений. */
  const openMenu = useCallback(() => {
    if (disabled) return
    setOpen(true)
  }, [disabled])

  const selectAgent = (agentId: string | null) => {
    if (controlled) {
      onChange?.(agentId)
      closeMenu()
      return
    }
    if (!agentId) {
      closeMenu()
      return
    }
    setActiveAgentId(agentId)
    if (sessionId) {
      synthApi.updateSession(sessionId, { settings: { agentRole: agentId } }).catch(() => {})
    }
    closeMenu()
  }

  // Сравниваем с **эффективным** агентом (как показывает кнопка), а не с
  // глобальным выбором: иначе «сбросить к умолчанию» пропадала/появлялась
  // ложно после смены вкладки. В управляемом режиме сброс заменён пунктом «не задано».
  const showResetToDefault = !controlled && !searchQuery.trim() && defaultAgent && shownAgentId !== defaultAgent.id

  /**
   * Шапка с поиском — общая для дропдауна и мобильной панели.
   * На мобильном поиск не автофокусится: фокус поднял бы клавиатуру сразу
   * поверх только что открытой панели.
   */
  /**
   * Строка поиска — общая для селекторов композера (`SelectorSearchRow`),
   * с тем же набором кнопок, что у модели: обновить реестр и сброс на агента
   * по умолчанию (прежний пункт списка «Сбросить на умолчание» переехал сюда).
   */
  const searchHeader = (
    <div className="p-2 shrink-0">
      <SelectorSearchRow
        value={searchQuery}
        placeholder={t('chat.modelControls.searchAgents')}
        onChange={setSearchQuery}
        onClear={() => setSearchQuery('')}
        clearTitle={t('chat.modelControls.clearSearch')}
        autoFocus={!isMobile}
        actions={[
          {
            icon: 'refresh',
            title: t('chat.modelControls.refresh'),
            testId: 'agents-refresh',
            disabled: agentsLoading,
            spinning: agentsLoading,
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation()
              void reloadAgents()
            },
          },
          ...(showResetToDefault && defaultAgent
            ? [{
                icon: 'arrow-go-back',
                title: t('chat.modelControls.resetToDefault'),
                testId: 'agents-reset-default',
                onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
                  event.stopPropagation()
                  selectAgent(defaultAgent.id)
                },
              }]
            : []),
        ]}
      />
    </div>
  )

  /** «Сбросить на умолчание» переехал в строку поиска (`SelectorSearchRow`). */

  /**
   * Список агентов. На десктопе пункты — `DropdownMenu.Item` (клавиатурная
   * навигация Radix), в мобильной панели — обычные кнопки `role="menuitem"`:
   * пункт Radix вне своего `Root` не рендерится.
   */
  const renderAgentItem = (agent: (typeof agents)[number], inSheet: boolean) => {
    const disabled = !agent.available
    const className = `text-xs group flex flex-col gap-0.5 px-2 py-1.5 rounded-lg outline-none text-left w-full ${
      disabled
        ? 'opacity-40 cursor-not-allowed'
        : 'cursor-pointer hover:bg-interactive-hover data-[highlighted]:bg-interactive-selection data-[highlighted]:text-foreground'
    }`
    const content = (
      <>
        <div className="flex items-center gap-1.5">
          {agent.icon ? (
            <Icon
              name={agent.icon}
              className="h-3.5 w-3.5 shrink-0"
              style={agent.color ? { color: resolveColor(agent.color) } : undefined}
            />
          ) : (
            <div
              className="h-1 w-1 rounded-full shrink-0"
              style={agent.color ? { backgroundColor: resolveColor(agent.color) } : undefined}
            />
          )}
          <span className="font-medium truncate">{agent.display_name}</span>
          {shownAgentId === agent.id && (
            <Icon name="check" className="h-3.5 w-3.5 text-primary shrink-0" />
          )}
        </div>
        {agent.description && (
          <span className="text-[0.625rem] text-muted-foreground max-w-[12.5rem] ml-[1.375rem] break-words leading-tight">
            {agent.description}
          </span>
        )}
      </>
    )
    const select = () => {
      if (disabled) return
      selectAgent(agent.id)
    }
    const node = inSheet ? (
      <button key={agent.id} type="button" role="menuitem" disabled={disabled} onClick={select} className={className}>
        {content}
      </button>
    ) : (
      <DropdownMenu.Item key={agent.id} disabled={disabled} onClick={select} className={className}>
        {content}
      </DropdownMenu.Item>
    )
    return disabled ? (
      <div key={agent.id} title={t('chat.modelControls.agentProjectOnly')}>
        {node}
      </div>
    ) : (
      node
    )
  }

  const emptyRow = filtered.length === 0 ? (
    <div className="px-2 py-4 text-center text-xs text-muted-foreground">
      {t('chat.modelControls.noAgentsFound')}
    </div>
  ) : null

  /**
   * Пункт «Не задано» (начало списка, управляемый режим + `allowClear`):
   * сброс значения → `onChange(null)`.
   */
  const renderClearItem = (inSheet: boolean) => {
    const clearSelected = shownAgentId == null
    const className = 'text-xs group flex items-center gap-2 px-2 py-1.5 rounded-lg outline-none text-left w-full cursor-pointer hover:bg-interactive-hover data-[highlighted]:bg-interactive-selection data-[highlighted]:text-foreground'
    const content = (
      <>
        <Icon name="close" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium truncate flex-1">{t('chat.modelControls.notSet')}</span>
        {clearSelected && <Icon name="check" className="h-3.5 w-3.5 text-primary shrink-0" />}
      </>
    )
    return inSheet ? (
      <button
        key="__not_set"
        type="button"
        role="menuitem"
        onClick={() => selectAgent(null)}
        className={className}
        data-testid="agent-selector-clear"
      >
        {content}
      </button>
    ) : (
      <DropdownMenu.Item
        key="__not_set"
        onClick={() => selectAgent(null)}
        className={className}
        data-testid="agent-selector-clear"
      >
        {content}
      </DropdownMenu.Item>
    )
  }
  const clearAllowed = controlled && allowClear

  const triggerInner = (
    <>
      {activeAgent?.icon ? (
        <Icon
          name={activeAgent.icon}
          className="size-3.5 shrink-0"
          style={activeAgent.color ? { color: resolveColor(activeAgent.color) } : undefined}
        />
      ) : (
        <div
          className="h-2 w-2 rounded-full shrink-0"
          style={activeAgent?.color ? { backgroundColor: resolveColor(activeAgent.color) } : undefined}
        />
      )}
      {!isMobile && (
        <span
          className={`font-medium text-xs whitespace-nowrap max-w-[12.5rem] truncate ${activeAgent?.color ? '' : 'text-foreground'}`}
          style={activeAgent?.color ? { color: resolveColor(activeAgent.color) } : undefined}
        >
          {shownLabel}
        </span>
      )}
    </>
  )

  /**
   * Подсказка — через `title`: её показывает общий `TitleTooltipBridge` (тот же
   * вид, что у соседних кнопок тулбара). Многострочно: имя и описание роли.
   */
  const tooltipText = agentTooltipText({
    displayName: activeAgent?.display_name,
    description: activeAgent?.description,
    fallbackName: shownAgentId,
  })
  /** Строки для общего тултипа: имя — обычное, описание — приглушённое. */
  const tooltipLines = JSON.stringify(
    agentTooltipLines({
      displayName: activeAgent?.display_name,
      description: activeAgent?.description,
      fallbackName: shownAgentId,
    }),
  )

  /** Доступное имя триггера: явный `ariaLabel` важнее вычисленного. */
  const triggerAriaLabel = ariaLabel ?? (activeAgent?.display_name || shownAgentId || placeholder || t('chat.modelControls.searchAgents'))

  /**
   * Кнопка выбора агента с подсказкой (наведение мышью): имя и описание роли.
   * Описание есть у всех встроенных агентов; пустое — подсказка без него.
   */
  const agentTrigger = (
    <DropdownMenu.Trigger asChild>
      <button
        ref={triggerRef}
        className="model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0 disabled:opacity-50 disabled:cursor-not-allowed"
        aria-label={triggerAriaLabel}
        title={tooltipText || undefined}
        data-title-tip-lines={tooltipLines}
        data-testid={testId}
        disabled={disabled}
      >
        {triggerInner}
      </button>
    </DropdownMenu.Trigger>
  )

  /**
   * Мобильная зона (телефон/планшет и узкая центральная колонка — `centralNarrow`):
   * вместо Radix-поппера `side="top"` — общий мобильный лист (`MobileMenuSheet`):
   * панель растёт **вверх от кнопки** (зазор над кнопкой равен зазору под ней),
   * ширина — на всю ширину поля ввода. Иначе список открывался только вверх,
   * верхние пункты уходили за край экрана, а внутреннего скролла у поппера нет.
   * Для `centralNarrow` — осознанно: в узком столбце поппер тоже перекрывает
   * поле ввода.
   */
  if (isMobile) {
    const triggerOpen = sheetTriggerOpenProps(open)
    // Переключение по `pointerdown` с подавлением парного `click`: `click` на
    // Android при скрытии клавиатуры мог не прийти, а после закрытия по
    // backdrop открывал список заново («моргание»). Закрытие — тот же
    // `closeMenu`, что и у остальных путей (сбрасывает поиск).
    //
    // Последовательность — **точно та же**, что у модели и размышлений: один и
    // тот же `sheetTriggerHandlers`, один и тот же `MobileMenuSheet` (в нём же —
    // «карантин открытия», поэтому дребезг тапа после скрытия клавиатуры не
    // роняет список). Отличие только в якоре: у агента кнопка без рамки, поэтому
    // якорем служит сама кнопка (у размышлений — рамка вокруг неё).
    const triggerHandlers = sheetTriggerHandlers({
      open,
      onOpen: openMenu,
      onClose: closeMenu,
    })
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className={`model-selector-trigger flex shrink-0 items-center gap-1.5 cursor-pointer hover:opacity-70 min-w-0 disabled:opacity-50 disabled:cursor-not-allowed${triggerOpen.className ? ` ${triggerOpen.className}` : ''}`}
          aria-label={triggerAriaLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          title={tooltipText || undefined}
          data-title-tip-lines={tooltipLines}
          data-testid={testId}
          disabled={disabled}
          // Маркер открытого листа: подсветка триггера читается программно.
          data-sheet-open={triggerOpen['data-sheet-open']}
          {...triggerHandlers}
        >
          {triggerInner}
        </button>
        <MobileMenuSheet
          open={open}
          onClose={closeMenu}
          anchorRef={triggerRef}
          ariaLabel={t('chat.modelControls.searchAgents')}
          scrollRef={sheetScrollRef}
          scrollClassName="p-1"
          header={
            <>
              {searchHeader}
              <Divider inset tone="raised" />
            </>
          }
        >
          {clearAllowed ? renderClearItem(true) : null}
          {emptyRow}
          {filtered.map((agent) => renderAgentItem(agent, true))}
        </MobileMenuSheet>
      </>
    )
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      {agentTrigger}

      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side="top"
          sideOffset={triggerGap}
          className="w-[min(280px,calc(100vw-2rem))] p-0 flex flex-col min-h-0 overflow-hidden bg-popover text-popover-foreground rounded-xl ring-1 ring-foreground/10 shadow-lg z-50"
          style={{ maxHeight: DESKTOP_CONTENT_MAX_HEIGHT }}
          align="end"
          alignOffset={-40}
          collisionPadding={8}
        >
          {searchHeader}

          <Divider inset tone="raised" />

          <ScrollableOverlay
            outerClassName="flex-1 min-h-0"
            className="p-1"
          >
            {clearAllowed ? renderClearItem(false) : null}
            {emptyRow}

            {filtered.map((agent) => renderAgentItem(agent, false))}
          </ScrollableOverlay>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
