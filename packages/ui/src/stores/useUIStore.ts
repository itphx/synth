import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ThemeMode } from '../lib/theme/themes'
import {
  DEFAULT_TERMINAL_PREFERENCES,
  normalizeTerminalPreferences,
  type TerminalPreferences,
} from '@/lib/terminalPreferences'
import { profileService } from '@/lib/api/profileService'
import type { MermaidMode } from '@/lib/markdown/mermaid'
import {
  CENTER_PANE_1,
  DEFAULT_CENTER_PANE_RATIO,
  clampCenterPaneRatio,
  createDefaultCenterPane,
  normalizeCenterPaneAxis,
  normalizeCenterPanes,
  type CenterPane,
  type CenterPaneAxis,
  type CenterTab,
} from './centerTabs'
import { createCenterTabsActions } from './centerTabsActions'
import {
  applyChatScale,
  applyUiScale,
  normalizeChatScale,
  normalizeUiScale,
  persistChatScale,
  persistUiScale,
  readChatScale,
  readUiScale,
} from '@/lib/uiScale'

export type TransportMode = 'auto' | 'ws' | 'sse'

/**
 * Плотность ленты чата (первая ось режимов отображения).
 *
 * `compact` — у **прошлых** ходов скрыты размышления, карточки инструментов и
 * промежуточные тексты: вместо них одна строка-сводка, раскрываемая по клику.
 * Текущий (живой) ход и ход с ошибкой всегда раскрыты. Режим чисто визуальный:
 * контекст LLM и серверные флаги `hidden`/`disabled` он не трогает.
 */
export type ChatDensity = 'normal' | 'compact'

/**
 * Вид ленты чата (вторая ось режимов отображения, ортогональна `ChatDensity`).
 *
 * `detailed` — текущий вид: у ответа агента пузырь (фон/рамка/скругление/
 * отступы), служебные карточки — карточками. `feed` — ответ агента плоской
 * прозой на фоне чата, без пузыря; служебные строки (размышления, карточки
 * инструментов и саб-агентов) — плоские. Пузырь пользователя остаётся в обоих
 * видах. Режим чисто визуальный и задаётся CSS (классы компонентов не меняются).
 */
export type ChatViewMode = 'detailed' | 'feed'

/**
 * Область серверного поиска: текущая сессия, проект или весь инстанс.
 * Персистится (последний выбор пользователя), по умолчанию — `session`.
 */
export type ChatSearchScope = 'session' | 'project' | 'all'

/**
 * Ширина чтения markdown в просмотрщике файла.
 *
 * `column` — колонка ограниченной ширины (комфортная длина строки ~108 символов,
 * текст читается «столбиком»); `full` — во всю ширину панели (широкие таблицы,
 * код, схемы). Настройка пользователя, персистится.
 */
export type FileViewerWidth = 'column' | 'full'

/**
 * Как показывать сообщения пользователя в ленте.
 *
 * `markdown` — текст человека разбирается как markdown (по умолчанию):
 * `**жирный**`, списки, блоки кода; сырой HTML показывается как текст.
 * `plain` — текст как набран (прежнее поведение): без разметки, с сохранением
 * переносов.
 */
export type UserMessageMarkdown = 'markdown' | 'plain'

const LEFT_PANEL_MIN_WIDTH = 280
const LEFT_PANEL_MAX_WIDTH = 500
const RIGHT_PANEL_MIN_WIDTH = 320
const RIGHT_PANEL_MAX_WIDTH = 860

/**
 * Предел числа сохранённых ключей раскрытых сводок компакта: `persist` пишет их
 * в `localStorage`, а лента со временем растёт. Старые ключи вытесняются
 * (хранятся последние `MAX_REVEALED_SERVICE_GROUPS`).
 */
const MAX_REVEALED_SERVICE_GROUPS = 200

interface LeftPanelState {
  isOpen: boolean
  width: number
  minWidth: number
  maxWidth: number
}

interface RightPanelState {
  isOpen: boolean
  width: number
  minWidth: number
  maxWidth: number
}

/** Ключ-обёртка сворачивания блока «Другие проекты» в левой панели (Files/Git). */
export const OTHER_PROJECTS_COLLAPSE_KEY = '__others__'

export type { CenterPane, CenterPaneAxis, CenterTab, CenterTabType } from './centerTabs'

export type StatusType = 'info' | 'warning' | 'error' | 'success' | 'stream'

export interface StatusMessage {
  id: string
  text: string
  type: StatusType
  timestamp: number
}

export interface ForwardModeState {
  active: boolean
  sourceSessionId: string | null
  sourceIndices: number[]
  mode: 'forward' | 'merge'
}

/** Запрос фокуса на секцию настроек (nonce добавляет стор). */
export interface SettingsFocusRequest {
  categoryId: string
  sectionId?: string
}

/** Ключ persist-хранилища настроек UI (zustand `persist`). */
export const UI_SETTINGS_STORAGE_KEY = 'synth-ui-settings'

/** Поля режима отображения ленты, у которых бывает личный выбор пользователя. */
export type ChatDisplayKey =
  | 'chatViewMode'
  | 'chatDensity'
  | 'userMessageMarkdown'
  | 'mermaidRenderingMode'

/**
 * Личный выбор режима отображения ленты, **зафиксированный до гидратации**
 * стора: `persist` перезаписывает хранилище на каждый `set`, поэтому позже
 * отличить «выбор пользователя» от автоматически записанного дефолта нельзя.
 */
const persistedChatDisplay: Record<ChatDisplayKey, boolean> = readPersistedChatDisplay()
/** Явный выбор в текущей сессии (Save в настройках или значение из профиля). */
const explicitChatDisplay: Record<ChatDisplayKey, boolean> = {
  chatViewMode: false,
  chatDensity: false,
  userMessageMarkdown: false,
  mermaidRenderingMode: false,
}

function readPersistedChatDisplay(): Record<ChatDisplayKey, boolean> {
  const empty: Record<ChatDisplayKey, boolean> = {
    chatViewMode: false,
    chatDensity: false,
    userMessageMarkdown: false,
    mermaidRenderingMode: false,
  }
  if (typeof window === 'undefined') {
    return empty
  }
  try {
    const raw = window.localStorage.getItem(UI_SETTINGS_STORAGE_KEY)
    if (!raw) {
      return empty
    }
    const parsed = JSON.parse(raw) as { state?: Record<string, unknown> }
    const state = parsed?.state ?? {}
    return {
      chatViewMode: state.chatViewMode !== undefined && state.chatViewMode !== null,
      chatDensity: state.chatDensity !== undefined && state.chatDensity !== null,
      userMessageMarkdown: state.userMessageMarkdown !== undefined && state.userMessageMarkdown !== null,
      mermaidRenderingMode:
        state.mermaidRenderingMode !== undefined && state.mermaidRenderingMode !== null,
    }
  } catch {
    return empty
  }
}

/**
 * Есть ли у пользователя личный выбор режима отображения ленты
 * (сохранённый в `persist` или сделанный/пришедший из профиля в этой сессии).
 * Серверные умолчания применяются только при `false`.
 */
export function hasPersonalChatDisplay(key: ChatDisplayKey): boolean {
  return persistedChatDisplay[key] || explicitChatDisplay[key]
}

/** Черновик расписания для deep-link в вкладку «Шедулер» (ADR-051/ADR-101):
 * предзаполняет форму создания, но ничего не сохраняет. Runtime-only.
 */
export interface ScheduleDraft {
  name: string
  projectId: string
  pipelineId: string
  payload?: Record<string, unknown>
  cron?: string
}

export interface SettingsFocusTarget extends SettingsFocusRequest {
  nonce: number
}

interface UIStore {
  leftPanel: LeftPanelState
  rightPanel: RightPanelState
  toggleLeftPanel: () => void
  setLeftPanelWidth: (width: number) => void
  setLeftPanelOpen: (open: boolean) => void
  toggleRightPanel: () => void
  setRightPanelWidth: (width: number) => void
  setRightPanelOpen: (open: boolean) => void

  /** Мобильные дроверы (phone/tablet) — не персистятся и не связаны с desktop-полями. */
  mobileLeftOpen: boolean
  setMobileLeftOpen: (open: boolean) => void
  mobileRightOpen: boolean
  setMobileRightOpen: (open: boolean) => void

  /**
   * Закрепление мобильной панели (runtime, **не персистится**).
   *
   * Закреплённая и открытая панель живёт в потоке доком (`DockedPanel`), а не
   * оверлеем: чат остаётся рядом и доступен, навигация по вкладкам её не
   * закрывает. Закрепление эксклюзивно — закрепление одной панели снимает
   * закрепление другой: два дока на телефоне не помещаются.
   */
  mobileLeftPinned: boolean
  setMobileLeftPinned: (pinned: boolean) => void
  mobileRightPinned: boolean
  setMobileRightPinned: (pinned: boolean) => void

  /** Центральная колонка узкая (десктоп с открытыми панелями) — runtime-флаг,
   *  выставляется ResizeObserver'ом в App. Не персистится. */
  centralNarrow: boolean
  setCentralNarrow: (narrow: boolean) => void

  leftPanelTab: string
  setLeftPanelTab: (tab: string) => void
  rightPanelTab: string
  setRightPanelTab: (tab: string) => void
  collapsedProjects: Set<string>
  toggleProjectCollapse: (projectId: string) => void

  /**
   * Выделенный проект в левой панели (runtime-навигация, **не персистится**).
   *
   * Выделение переключает контекст панелей на проект: `useActiveProject`
   * отдаёт его вместо проекта активного центр-таба, а в правой панели
   * сессионные вкладки становятся недоступны («Нужна сессия»).
   * Снимается при переходе в сессионный контекст (открытие/переключение
   * на chat-таб) — см. `openTab`/`setActiveCenterTab`.
   */
  selectedProjectId: string | null
  /** Выделить проект (id) или снять выделение (null). */
  selectProject: (id: string | null) => void

  /** Вкладки Files/Git: показывать только проект активного контекста (сессия/файл/коммит). */
  onlyActiveProject: boolean
  setOnlyActiveProject: (value: boolean) => void

  isSettingsDialogOpen: boolean
  setSettingsDialogOpen: (open: boolean) => void
  settingsPage: string
  setSettingsPage: (page: string) => void
  /** Показывать продвинутые категории/секции в настройках (персистится). */
  settingsShowAdvanced: boolean
  setSettingsShowAdvanced: (value: boolean) => void
  /** Одноразовый запрос фокуса на секцию панели (runtime, не персистится). */
  settingsFocus: SettingsFocusTarget | null
  focusSettings: (target: SettingsFocusRequest) => void

  /** Одноразовый черновик расписания для вкладки «Шедулер» (runtime, не персистится). */
  scheduleDraft: ScheduleDraft | null
  setScheduleDraft: (draft: ScheduleDraft | null) => void

  isLogsDialogOpen: boolean
  setLogsDialogOpen: (open: boolean) => void
  logsPage: string
  setLogsPage: (page: string) => void

  /** ADR-102: модальное окно «Аналитика и отчёты» (открытие — меню пользователя / правая панель). */
  isAnalyticsDialogOpen: boolean
  setAnalyticsDialogOpen: (open: boolean) => void

  forwardMode: ForwardModeState
  enterForwardMode: (sourceSessionId: string, sourceIndices: number[], mode: 'forward' | 'merge') => void
  cancelForwardMode: () => void
  forwardConfirmAction: ((targetSessionId: string, position: 'after' | 'before', summarize: boolean) => void) | null

  theme: string
  setTheme: (theme: string) => void
  themeMode: ThemeMode
  setThemeMode: (mode: ThemeMode) => void

  uiScale: number
  setUiScale: (scale: number) => void
  /** Масштаб области чата (множитель поверх `uiScale`); живёт в localStorage. */
  chatScale: number
  setChatScale: (scale: number) => void
  /** Live-preview настроек внешнего вида из панели «Внешний вид» (без записи в профиль). */
  setAppearancePreview: (patch: {
    theme?: string
    themeMode?: ThemeMode
    uiScale?: number
    chatScale?: number
  }) => void

  centerTabs: CenterTab[]
  activeCenterTabId: string | null
  /** Секции рабочей области (1–2) — PROP-165. */
  centerPanes: CenterPane[]
  activePaneId: string
  /** Доля первой секции по горизонтали (clamp 0.2…0.8). */
  centerPaneRatio: number
  /** Ось раскладки двух секций: рядом (`row`) или стопкой (`column`). */
  centerPaneAxis: CenterPaneAxis
  /** Доля верхней секции по вертикали (clamp 0.2…0.8). */
  centerPaneColumnRatio: number
  openTab: (tab: CenterTab) => void
  updateTabTitle: (tabId: string, newTitle: string) => void
  /**
   * Точечная правка `data` вкладки (например, активный терминал во вкладке
   * сессии: `terminalId`). Данные **сливаются** — переданные ключи
   * перезаписывают прежние, остальные сохраняются.
   */
  updateTabData: (tabId: string, data: Partial<CenterTab['data']>) => void
  setTabEditingState: (tabId: string, editingState: CenterTab['editingState']) => void
  closeTab: (tabId: string) => void
  setActiveCenterTab: (tabId: string) => void
  reorderTabs: (fromIndex: number, toIndex: number) => void
  reorderPaneTabs: (paneId: string, fromIndex: number, toIndex: number) => void
  splitPane: (tabId?: string, axis?: CenterPaneAxis) => void
  openTabInOtherPane: (tabId: string) => void
  openInOtherPane: (tab: CenterTab, opts?: { axis?: CenterPaneAxis; placement?: 'before' | 'after' }) => void
  moveTabToPane: (tabId: string, targetPaneId: string) => void
  closePane: (paneId: string) => void
  setActivePane: (paneId: string) => void
  setPaneActiveTab: (paneId: string, tabId: string) => void
  setCenterPaneRatio: (ratio: number) => void
  setCenterPaneAxis: (axis: CenterPaneAxis) => void
  setCenterPaneColumnRatio: (ratio: number) => void
  collapseAddonTabs: (packNames: string[]) => void
  /** Прозрачно перевести вкладки viewer/editor с путём sourcePath (и потомками) на targetPath. */
  remapFileTabs: (
    sourceProjectId: string,
    sourcePath: string,
    targetProjectId: string,
    targetPath: string,
  ) => void

  transportMode: TransportMode
  setTransportMode: (mode: TransportMode) => void

  intermediateTextDisplay: 'inline' | 'bottom'
  setIntermediateTextDisplay: (mode: 'inline' | 'bottom') => void

  /** Плотность ленты чата (персистится; см. `ChatDensity`). */
  chatDensity: ChatDensity
  setChatDensity: (density: ChatDensity) => void

  /** Вид ленты чата (персистится; см. `ChatViewMode`). */
  chatViewMode: ChatViewMode
  setChatViewMode: (mode: ChatViewMode) => void

  /** Рейлы-навигаторы по ленте чата (минимап; персистится, по умолчанию включены). */
  chatNavigatorEnabled: boolean
  setChatNavigatorEnabled: (enabled: boolean) => void

  /** Плавающая панель поиска (runtime, не персистится). */
  chatSearchOpen: boolean
  /** Nonce запроса фокуса в поле поиска (растёт при каждом открытии). */
  chatSearchFocusRequest: number
  /** Область поиска (персистится; по умолчанию — текущая сессия). */
  chatSearchScope: ChatSearchScope
  openChatSearch: () => void
  closeChatSearch: () => void
  setChatSearchScope: (scope: ChatSearchScope) => void
  /** «Перейти к сообщению после открытия сессии» (результат глобального поиска). */
  pendingMessageFocus: { sessionId: string; messageId: string } | null
  setPendingMessageFocus: (value: { sessionId: string; messageId: string } | null) => void

  /**
   * Рендер сообщений пользователя (персистится; см. `UserMessageMarkdown`).
   * По умолчанию — `markdown`: текст человека разбирается как разметка.
   */
  userMessageMarkdown: UserMessageMarkdown
  setUserMessageMarkdown: (mode: UserMessageMarkdown) => void

  /**
   * Рендер диаграмм Mermaid (персистится; см. `MermaidMode`).
   *
   * `svg` — схема (по умолчанию), `ascii` — текстовое представление,
   * `off` — блок остаётся кодом. Настройка одна на пользователя и действует
   * и в чате, и в просмотрщике файла (рендер — общий, `lib/markdown/mermaid.ts`).
   */
  mermaidRenderingMode: MermaidMode
  setMermaidRenderingMode: (mode: MermaidMode) => void

  /**
   * Ширина чтения markdown в просмотрщике файла (персистится; см. `FileViewerWidth`).
   *
   * `column` — колонка `max-w-[108ch]` по центру панели, `full` — во всю ширину.
   */
  fileViewerWidth: FileViewerWidth
  setFileViewerWidth: (width: FileViewerWidth) => void

  /**
   * Настройки внешнего вида терминала (PROP-132).
   *
   * Локальный кэш: терминал должен стартовать сразу, до ответа профиля.
   * Источник истины — профиль (`preferences.terminal`), сюда пишется
   * отсортированная копия.
   */
  terminalPreferences: TerminalPreferences
  setTerminalPreferences: (prefs: TerminalPreferences) => void

  /**
   * Ключ развёрнутой панели ответа (`MessageGroup.key`, `null` — свёрнуто).
   * Персистится: панель переживает перезагрузку и остаётся открытой, пока
   * группа есть в ленте (`pruneChatViewState`).
   */
  expandedChatGroup: string | null
  /** Тумблер разворота: тот же ключ → `null`, другой → новый. */
  toggleChatExpanded: (key: string) => void

  /**
   * Ключи раскрытых сводок скрытых шагов (компактная плотность). Массив, а не
   * `Set`: `persist` сериализует состояние в JSON.
   */
  revealedServiceGroups: string[]
  toggleServiceRevealed: (key: string) => void

  /**
   * Убрать из сохранённого состояния ключи, которых больше нет в ленте
   * (и ограничить размер). Вызывается лентой, когда состав групп изменился.
   */
  pruneChatViewState: (validKeys: string[]) => void

  /**
   * Серверные умолчания вида/плотности ленты инстанса: применяются только если
   * у пользователя нет личного выбора (`hasPersonalChatDisplay`).
   */
  setServerChatDisplayDefaults: (patch: {
    viewMode?: ChatViewMode | null
    density?: ChatDensity | null
    userMessageMarkdown?: UserMessageMarkdown | null
    mermaidRenderingMode?: MermaidMode | null
  }) => void

  /**
   * Личные значения из профиля (managed): приоритетнее серверных умолчаний,
   * но не перекрывают локальный выбор пользователя.
   */
  applyPersonalChatDisplay: (patch: {
    viewMode?: ChatViewMode
    density?: ChatDensity
    userMessageMarkdown?: UserMessageMarkdown
    mermaidRenderingMode?: MermaidMode
  }) => void

  /** ADR-071 §2.6: сигнал изменения instance-wide `tools.disabled` — статистика
   *  и таблицы MCP перезапрашиваются без рестарта. Runtime, не персистится. */
  toolsDisabledTick: number
  bumpToolsDisabledTick: () => void
}

export const useUIStore = create<UIStore>()(
  persist(
    (set, get) => ({
      leftPanel: {
        isOpen: true,
        width: LEFT_PANEL_MIN_WIDTH,
        minWidth: LEFT_PANEL_MIN_WIDTH,
        maxWidth: LEFT_PANEL_MAX_WIDTH,
      },
      rightPanel: {
        isOpen: false,
        width: RIGHT_PANEL_MIN_WIDTH,
        minWidth: RIGHT_PANEL_MIN_WIDTH,
        maxWidth: RIGHT_PANEL_MAX_WIDTH,
      },

      toggleLeftPanel: () =>
        set((state) => ({
          leftPanel: {
            ...state.leftPanel,
            isOpen: !state.leftPanel.isOpen,
          },
        })),

      setLeftPanelOpen: (open) =>
        set((state) => ({
          leftPanel: {
            ...state.leftPanel,
            isOpen: open,
          },
        })),

      setLeftPanelWidth: (width) =>
        set((state) => ({
          leftPanel: {
            ...state.leftPanel,
            width: Math.min(
              state.leftPanel.maxWidth,
              Math.max(state.leftPanel.minWidth, width)
            ),
          },
        })),

      toggleRightPanel: () =>
        set((state) => ({
          rightPanel: {
            ...state.rightPanel,
            isOpen: !state.rightPanel.isOpen,
          },
        })),

      setRightPanelOpen: (open) =>
        set((state) => ({
          rightPanel: {
            ...state.rightPanel,
            isOpen: open,
          },
        })),

      setRightPanelWidth: (width) =>
        set((state) => ({
          rightPanel: {
            ...state.rightPanel,
            width: Math.min(
              state.rightPanel.maxWidth,
              Math.max(state.rightPanel.minWidth, width)
            ),
          },
        })),

      mobileLeftOpen: false,
      setMobileLeftOpen: (open) => set({ mobileLeftOpen: open }),
      mobileRightOpen: false,
      setMobileRightOpen: (open) => set({ mobileRightOpen: open }),

      mobileLeftPinned: false,
      setMobileLeftPinned: (pinned) =>
        set(pinned
          ? { mobileLeftPinned: true, mobileRightPinned: false }
          : { mobileLeftPinned: false }),
      mobileRightPinned: false,
      setMobileRightPinned: (pinned) =>
        set(pinned
          ? { mobileRightPinned: true, mobileLeftPinned: false }
          : { mobileRightPinned: false }),

      centralNarrow: false,
      setCentralNarrow: (narrow) => set({ centralNarrow: narrow }),

      leftPanelTab: 'projects',
      setLeftPanelTab: (tab) => set({ leftPanelTab: tab }),
      // ADR-071: дефолтная вкладка правой панели — «Контекст».
      rightPanelTab: 'context',
      setRightPanelTab: (tab) => set({ rightPanelTab: tab }),
      collapsedProjects: new Set<string>(),
      toggleProjectCollapse: (projectId) =>
        set((state) => {
          const next = new Set(state.collapsedProjects)
          if (next.has(projectId)) {
            next.delete(projectId)
          } else {
            next.add(projectId)
          }
          return { collapsedProjects: next }
        }),

      selectedProjectId: null,
      selectProject: (id) => set({ selectedProjectId: id }),

      onlyActiveProject: false,
      setOnlyActiveProject: (value) => set({ onlyActiveProject: value }),

      isSettingsDialogOpen: false,
      setSettingsDialogOpen: (open) => set({ isSettingsDialogOpen: open }),
      settingsPage: 'appearance',
      setSettingsPage: (page) => set({ settingsPage: page }),
      settingsShowAdvanced: false,
      setSettingsShowAdvanced: (value) => set({ settingsShowAdvanced: value }),
      settingsFocus: null,
      focusSettings: (target) =>
        set((state) => ({
          settingsFocus: {
            ...target,
            nonce: (state.settingsFocus?.nonce ?? 0) + 1,
          },
        })),

      scheduleDraft: null,
      setScheduleDraft: (draft) => set({ scheduleDraft: draft }),

      isLogsDialogOpen: false,
      setLogsDialogOpen: (open) => set({ isLogsDialogOpen: open }),
      logsPage: 'core',
      setLogsPage: (page) => set({ logsPage: page }),

      isAnalyticsDialogOpen: false,
      setAnalyticsDialogOpen: (open) => set({ isAnalyticsDialogOpen: open }),

      forwardMode: {
        active: false,
        sourceSessionId: null,
        sourceIndices: [],
        mode: 'forward',
      },
      enterForwardMode: (sourceSessionId, sourceIndices, mode) =>
        set({ forwardMode: { active: true, sourceSessionId, sourceIndices, mode } }),
      cancelForwardMode: () =>
        set({ forwardMode: { active: false, sourceSessionId: null, sourceIndices: [], mode: 'forward' } }),
      forwardConfirmAction: null,

      theme: 'synthesis',
      setTheme: (theme) => {
        set({ theme })
        profileService.syncThemeToProfile(theme)
      },
      themeMode: 'system',
      setThemeMode: (mode) => {
        set({ themeMode: mode })
        profileService.syncThemeModeToProfile(mode)
      },

      uiScale: readUiScale(),
      setUiScale: (scale) => {
        applyUiScale(scale)
        persistUiScale(scale)
        set({ uiScale: normalizeUiScale(scale) })
      },
      chatScale: readChatScale(),
      setChatScale: (scale) => {
        applyChatScale(scale)
        persistChatScale(scale)
        set({ chatScale: normalizeChatScale(scale) })
      },
      setAppearancePreview: (patch) => {
        set(patch)
      },

      centerTabs: [],
      activeCenterTabId: null,
      centerPanes: [createDefaultCenterPane()],
      activePaneId: CENTER_PANE_1,
      centerPaneRatio: DEFAULT_CENTER_PANE_RATIO,
      centerPaneAxis: 'row',
      centerPaneColumnRatio: DEFAULT_CENTER_PANE_RATIO,

      ...createCenterTabsActions(set, get),

      transportMode: 'auto',
      setTransportMode: (mode: TransportMode) => {
        set({ transportMode: mode })
        profileService.syncTransportModeToProfile(mode)
      },

      intermediateTextDisplay: 'inline',
      setIntermediateTextDisplay: (mode) => {
        set({ intermediateTextDisplay: mode })
        profileService.syncIntermediateTextDisplayToProfile(mode)
      },

      chatDensity: 'normal',
      setChatDensity: (density) => {
        explicitChatDisplay.chatDensity = true
        set({ chatDensity: density })
      },

      chatViewMode: 'detailed',
      setChatViewMode: (mode) => {
        explicitChatDisplay.chatViewMode = true
        set({ chatViewMode: mode })
      },

      chatNavigatorEnabled: true,
      setChatNavigatorEnabled: (enabled) => set({ chatNavigatorEnabled: enabled }),

      chatSearchOpen: false,
      chatSearchFocusRequest: 0,
      chatSearchScope: 'session',
      openChatSearch: () =>
        set((state) => ({
          chatSearchOpen: true,
          chatSearchFocusRequest: state.chatSearchFocusRequest + 1,
          // Мобильный дровер левой панели — оверлей поверх чата: открывая поиск
          // (иконка в шапке левой панели), закрываем его, иначе панель поиска
          // остаётся под дровером. Закреплённый док — часть раскладки, его не трогаем.
          mobileLeftOpen: state.mobileLeftPinned ? state.mobileLeftOpen : false,
        })),
      closeChatSearch: () => set({ chatSearchOpen: false }),
      setChatSearchScope: (scope) => set({ chatSearchScope: scope }),
      pendingMessageFocus: null,
      setPendingMessageFocus: (value) => set({ pendingMessageFocus: value }),

      userMessageMarkdown: 'markdown',
      setUserMessageMarkdown: (mode) => {
        explicitChatDisplay.userMessageMarkdown = true
        set({ userMessageMarkdown: mode })
      },

      mermaidRenderingMode: 'svg',
      setMermaidRenderingMode: (mode) => {
        explicitChatDisplay.mermaidRenderingMode = true
        set({ mermaidRenderingMode: mode })
      },

      fileViewerWidth: 'column',
      setFileViewerWidth: (width) => set({ fileViewerWidth: width }),

      terminalPreferences: DEFAULT_TERMINAL_PREFERENCES,
      setTerminalPreferences: (prefs) =>
        set({ terminalPreferences: normalizeTerminalPreferences(prefs) }),

      expandedChatGroup: null,
      toggleChatExpanded: (key) =>
        set((state) => ({
          expandedChatGroup: state.expandedChatGroup === key ? null : key,
        })),

      revealedServiceGroups: [],
      toggleServiceRevealed: (key) =>
        set((state) => {
          if (state.revealedServiceGroups.includes(key)) {
            return { revealedServiceGroups: state.revealedServiceGroups.filter((k) => k !== key) }
          }
          // Храним последние ключи: `localStorage` не растёт вместе с лентой.
          return {
            revealedServiceGroups: [...state.revealedServiceGroups, key].slice(-MAX_REVEALED_SERVICE_GROUPS),
          }
        }),

      pruneChatViewState: (validKeys) => {
        const state = get()
        const valid = new Set(validKeys)
        const revealed = state.revealedServiceGroups.filter((key) => valid.has(key))
        const expanded = state.expandedChatGroup && valid.has(state.expandedChatGroup)
          ? state.expandedChatGroup
          : null
        // Ничего не изменилось — не пишем в стор (и не дёргаем persist/localStorage).
        if (
          expanded === state.expandedChatGroup &&
          revealed.length === state.revealedServiceGroups.length
        ) {
          return
        }
        set({ expandedChatGroup: expanded, revealedServiceGroups: revealed })
      },

      setServerChatDisplayDefaults: ({ viewMode, density, userMessageMarkdown, mermaidRenderingMode }) =>
        set(() => {
          const next: Partial<UIStore> = {}
          if (
            (viewMode === 'feed' || viewMode === 'detailed') &&
            !hasPersonalChatDisplay('chatViewMode')
          ) {
            next.chatViewMode = viewMode
          }
          if (
            (density === 'normal' || density === 'compact') &&
            !hasPersonalChatDisplay('chatDensity')
          ) {
            next.chatDensity = density
          }
          if (
            (userMessageMarkdown === 'markdown' || userMessageMarkdown === 'plain') &&
            !hasPersonalChatDisplay('userMessageMarkdown')
          ) {
            next.userMessageMarkdown = userMessageMarkdown
          }
          if (
            (mermaidRenderingMode === 'svg' ||
              mermaidRenderingMode === 'ascii' ||
              mermaidRenderingMode === 'off') &&
            !hasPersonalChatDisplay('mermaidRenderingMode')
          ) {
            next.mermaidRenderingMode = mermaidRenderingMode
          }
          return next
        }),

      applyPersonalChatDisplay: ({ viewMode, density, userMessageMarkdown, mermaidRenderingMode }) =>
        set(() => {
          const next: Partial<UIStore> = {}
          if (viewMode && !hasPersonalChatDisplay('chatViewMode')) {
            next.chatViewMode = viewMode
            // Значение из профиля — тоже личный выбор: умолчания его не перекрывают.
            explicitChatDisplay.chatViewMode = true
          }
          if (density && !hasPersonalChatDisplay('chatDensity')) {
            next.chatDensity = density
            explicitChatDisplay.chatDensity = true
          }
          if (
            (userMessageMarkdown === 'markdown' || userMessageMarkdown === 'plain') &&
            !hasPersonalChatDisplay('userMessageMarkdown')
          ) {
            next.userMessageMarkdown = userMessageMarkdown
            explicitChatDisplay.userMessageMarkdown = true
          }
          if (
            (mermaidRenderingMode === 'svg' ||
              mermaidRenderingMode === 'ascii' ||
              mermaidRenderingMode === 'off') &&
            !hasPersonalChatDisplay('mermaidRenderingMode')
          ) {
            next.mermaidRenderingMode = mermaidRenderingMode
            explicitChatDisplay.mermaidRenderingMode = true
          }
          return next
        }),

      toolsDisabledTick: 0,
      bumpToolsDisabledTick: () => set((state) => ({ toolsDisabledTick: state.toolsDisabledTick + 1 })),
    }),
    {
      name: UI_SETTINGS_STORAGE_KEY,
      partialize: (state) => ({
        leftPanelWidth: state.leftPanel.width,
        rightPanelWidth: state.rightPanel.width,
        leftPanelIsOpen: state.leftPanel.isOpen,
        rightPanelIsOpen: state.rightPanel.isOpen,
        leftPanelTab: state.leftPanelTab,
        rightPanelTab: state.rightPanelTab,
        centerTabs: state.centerTabs,
        activeCenterTabId: state.activeCenterTabId,
        centerPanes: state.centerPanes,
        activePaneId: state.activePaneId,
        centerPaneRatio: state.centerPaneRatio,
        centerPaneAxis: state.centerPaneAxis,
        centerPaneColumnRatio: state.centerPaneColumnRatio,
        collapsedProjects: [...state.collapsedProjects],
        onlyActiveProject: state.onlyActiveProject,
        settingsShowAdvanced: state.settingsShowAdvanced,
        chatDensity: state.chatDensity,
        chatViewMode: state.chatViewMode,
        chatNavigatorEnabled: state.chatNavigatorEnabled,
        chatSearchScope: state.chatSearchScope,
        userMessageMarkdown: state.userMessageMarkdown,
        mermaidRenderingMode: state.mermaidRenderingMode,
        fileViewerWidth: state.fileViewerWidth,
        expandedChatGroup: state.expandedChatGroup,
        revealedServiceGroups: state.revealedServiceGroups,
        terminalPreferences: state.terminalPreferences,
      }),
      merge: (persisted, current) => {
        const p = persisted as Record<string, unknown> | undefined
        const centerTabs = Array.isArray(p?.centerTabs) ? (p.centerTabs as CenterTab[]) : current.centerTabs
        const activeCenterTabId = typeof p?.activeCenterTabId === 'string' ? p.activeCenterTabId : null
        // Миграция старого persisted-состояния: есть `centerTabs`, нет `centerPanes`
        // → одна колонка со всеми вкладками и прежней активной.
        const rawPanes = Array.isArray(p?.centerPanes)
          ? (p.centerPanes as CenterPane[])
          : centerTabs.length > 0 || activeCenterTabId
            ? [
                {
                  id: CENTER_PANE_1,
                  tabIds: centerTabs.map((t) => t.id),
                  activeTabId: activeCenterTabId,
                },
              ]
            : current.centerPanes
        const panes = normalizeCenterPanes(
          rawPanes,
          centerTabs,
          activeCenterTabId,
          (p?.activePaneId as string | null) ?? current.activePaneId,
        )
        return {
          ...current,
          leftPanel: {
            ...current.leftPanel,
            width: Math.min(current.leftPanel.maxWidth, Math.max(current.leftPanel.minWidth, (p?.leftPanelWidth as number) ?? current.leftPanel.width)),
            isOpen: (p?.leftPanelIsOpen as boolean) ?? current.leftPanel.isOpen,
          },
          rightPanel: {
            ...current.rightPanel,
            width: Math.min(current.rightPanel.maxWidth, Math.max(current.rightPanel.minWidth, (p?.rightPanelWidth as number) ?? current.rightPanel.width)),
            isOpen: (p?.rightPanelIsOpen as boolean) ?? current.rightPanel.isOpen,
          },
          leftPanelTab: (p?.leftPanelTab as string) ?? current.leftPanelTab,
          rightPanelTab: (p?.rightPanelTab as string) ?? current.rightPanelTab,
          centerTabs,
          activeCenterTabId: panes.activeCenterTabId,
          centerPanes: panes.centerPanes,
          activePaneId: panes.activePaneId,
          centerPaneRatio: clampCenterPaneRatio(p?.centerPaneRatio ?? current.centerPaneRatio),
          centerPaneAxis: normalizeCenterPaneAxis(p?.centerPaneAxis),
          centerPaneColumnRatio: clampCenterPaneRatio(p?.centerPaneColumnRatio ?? current.centerPaneColumnRatio),
          collapsedProjects: new Set(p?.collapsedProjects as string[] ?? []),
          onlyActiveProject: (p?.onlyActiveProject as boolean) ?? current.onlyActiveProject,
          settingsShowAdvanced:
            (p?.settingsShowAdvanced as boolean) ?? current.settingsShowAdvanced,
          // Неизвестное/отсутствующее значение — `normal` (валидация восстановления).
          chatDensity: p?.chatDensity === 'compact' ? 'compact' : 'normal',
          // `feed` — только явное сохранённое значение, иначе подробный вид.
          chatViewMode: p?.chatViewMode === 'feed' ? 'feed' : 'detailed',
          // Рейлы-навигаторы: выключены только явным сохранённым `false`.
          chatNavigatorEnabled: p?.chatNavigatorEnabled !== false,
          // Область поиска: только явные сохранённые значения, иначе сессия.
          chatSearchScope:
            p?.chatSearchScope === 'project' || p?.chatSearchScope === 'all'
              ? (p.chatSearchScope as ChatSearchScope)
              : 'session',
          // Рендер сообщений пользователя: только явное сохранённое значение,
          // иначе разметка markdown (значение по умолчанию).
          userMessageMarkdown: p?.userMessageMarkdown === 'plain' ? 'plain' : 'markdown',
          // Режим диаграмм Mermaid: только явное сохранённое значение,
          // иначе SVG (значение по умолчанию).
          mermaidRenderingMode:
            p?.mermaidRenderingMode === 'ascii'
              ? 'ascii'
              : p?.mermaidRenderingMode === 'off'
                ? 'off'
                : 'svg',
          // Ширина чтения в просмотрщике: `full` — только явное сохранённое
          // значение, иначе колонка (значение по умолчанию).
          fileViewerWidth: p?.fileViewerWidth === 'full' ? 'full' : 'column',
          // Сохранённая развёрнутая панель: только непустая строка.
          expandedChatGroup: typeof p?.expandedChatGroup === 'string' && p.expandedChatGroup !== '' ? p.expandedChatGroup : null,
          // Мусор в массиве отбрасываем; порядок сохраняем, хвост ограничиваем.
          revealedServiceGroups: Array.isArray(p?.revealedServiceGroups)
            ? (p.revealedServiceGroups as unknown[]).filter((key): key is string => typeof key === 'string' && key !== '').slice(-MAX_REVEALED_SERVICE_GROUPS)
            : [],
          // Настройки терминала: битое значение → дефолты (нормализация).
          terminalPreferences: normalizeTerminalPreferences(p?.terminalPreferences),
        }
      },
    }
  )
)
