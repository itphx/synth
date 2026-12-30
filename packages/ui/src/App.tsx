import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { ToastContainer } from 'react-toastify'
import { TooltipProvider } from './components/ui/tooltip'
import { TitleTooltipBridge } from './components/ui/TitleTooltipBridge'
import { useUIStore } from '@/stores/useUIStore'
import { useI18nStore } from '@/lib/i18n/store'
import { DEFAULT_THEME, DEFAULT_THEME_MODE, DEFAULT_LOCALE } from '@/lib/defaults'
import { Sidebar } from './components/layout/Sidebar'
import { PanelRail } from './components/layout/PanelRail'
import { Header } from './components/layout/Header'
import { LeftPanel } from './components/panels/LeftPanel'
import { RightPanel } from './components/panels/RightPanel'
import { ProjectsTabToolbar } from './components/panels/ProjectsTabToolbar'
import { FilesTabToolbar } from './components/panels/FilesTabToolbar'
import { GitTabToolbar } from './components/panels/GitTabToolbar'
import { CenterWorkspace } from './components/layout/CenterWorkspace'
import { MobileDrawer } from './components/layout/MobileDrawer'
import { DockedPanel } from './components/layout/DockedPanel'
import { BackendConnection } from './components/layout/BackendConnection'
import { ConnectionStatus } from './components/layout/ConnectionStatus'
import { PwaUpdatePrompt } from './components/layout/PwaUpdatePrompt'
import { HybridOfflineBanner } from './components/layout/HybridOfflineBanner'
import { StorageBanners } from './components/storage/StorageBanners'
import { EntityEditDialog } from './components/ui/EntityEditDialog'
import { ConfirmDialog } from './components/ui/confirm-dialog'
import { AuthGate } from './components/auth/AuthGate'
import { profileService } from '@/lib/api/profileService'
import {
  applyServerDefaultChatScale,
  applyServerDefaultUiScale,
  getDefaultChatScale,
  getDefaultUiScale,
  normalizeChatScale,
  normalizeUiScale,
  setServerChatScaleDefaults,
  setServerScaleDefaults,
} from '@/lib/uiScale'
import { useAuthStore } from '@/stores/authStore'
import { useConfirmStore } from '@/stores/confirmStore'
import { useDevice } from '@/hooks/useDevice'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { DOCK_FULL_WIDTH_MAX } from '@/lib/device'
import { cn } from '@/lib/utils'
import { useToastPlacement } from '@/hooks/useToastPlacement'
import { useViewportHeight } from '@/hooks/useViewportHeight'
import { useStaleTurnGuard } from '@/hooks/useStaleTurnGuard'

/**
 * Тяжёлые модалки (настройки+админка ≈ 0.8 МБ, логи и аудит, аналитика и
 * отчёты) грузятся лениво: в entry-граф их код не входит, чанк подтягивается при
 * первом открытии (и прогревается в простое — см. эффект в `App`), см.
 * `useMountedOnce`.
 */
const LazySettingsModal = lazy(() =>
  import('./components/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
)
const LazyLogsModal = lazy(() =>
  import('./components/logviewer/LogsModal').then((m) => ({ default: m.LogsModal })),
)
const LazyAnalyticsModal = lazy(() =>
  import('./components/analytics/AnalyticsModal').then((m) => ({ default: m.AnalyticsModal })),
)

function SettingsModal() {
  return (
    <Suspense fallback={null}>
      <LazySettingsModal />
    </Suspense>
  )
}

function LogsModal() {
  return (
    <Suspense fallback={null}>
      <LazyLogsModal />
    </Suspense>
  )
}

function AnalyticsModal() {
  return (
    <Suspense fallback={null}>
      <LazyAnalyticsModal />
    </Suspense>
  )
}

/**
 * Монтирует узел при первом открытии и оставляет смонтированным. Так тяжёлый чанк
 * не тянется при загрузке, но закрытие остаётся анимированным: Base UI держит popup
 * в DOM до конца transition (`data-[ending-style]`), поэтому мгновенный unmount
 * «съедал» бы анимацию и сбрасывал внутреннее состояние диалога.
 */
function useMountedOnce(open: boolean): boolean {
  const [mounted, setMounted] = useState(open)

  useEffect(() => {
    if (open) setMounted(true)
  }, [open])

  return mounted
}

function DefaultsSync() {
  const isAuthenticated = useAuthStore(s => s.isAuthenticated)
  const isInitialized = useAuthStore(s => s.isInitialized)
  const authPhase = useAuthStore(s => s.authPhase)

  useEffect(() => {
    if (!isInitialized) {
      return
    }

    // Недоступный/проверяемый сервер — не гость: ничего не применяем, иначе
    // холодный старт без сети сбрасывал бы локаль на DEFAULT_LOCALE.
    if (authPhase === 'checking' || authPhase === 'unreachable') {
      return
    }

    if (!isAuthenticated) {
      // Тему/режим НЕ сбрасываем: ThemeSystemContext на старте применил
      // последнюю использованную тему из cookie/localStorage
      // (theme-persistence), и экран входа должен остаться в ней.
      // Авторизованная ветка ниже перезапишет её темой профиля с сервера.
      useI18nStore.getState().setLocale(DEFAULT_LOCALE)
      return
    }

    const apply = async () => {
      const prefs = await profileService.getEffectivePreferences()
      if (prefs) {
        useUIStore.setState({
          theme: prefs.theme || DEFAULT_THEME,
          themeMode: prefs.themeMode || DEFAULT_THEME_MODE,
        })
        // Язык — единственный источник истины `useI18nStore` (персистится).
        useI18nStore.getState().setLocale(prefs.locale || DEFAULT_LOCALE)
      }

      const defaults = await profileService.getDefaults()
      setServerScaleDefaults({
        mobile: defaults.uiScaleMobile ?? null,
        desktop: defaults.uiScaleDesktop ?? null,
      })
      if (applyServerDefaultUiScale()) {
        useUIStore.setState({ uiScale: normalizeUiScale(getDefaultUiScale()) })
      }

      // Отображение ленты чата: серверные умолчания применяются только тем,
      // у кого нет личного выбора (локальный persist или профиль).
      setServerChatScaleDefaults({
        mobile: defaults.chatScaleMobile ?? null,
        desktop: defaults.chatScaleDesktop ?? null,
      })
      if (applyServerDefaultChatScale()) {
        useUIStore.setState({ chatScale: normalizeChatScale(getDefaultChatScale()) })
      }
      useUIStore.getState().setServerChatDisplayDefaults({
        viewMode: defaults.chatViewMode ?? null,
        density: defaults.chatDensity ?? null,
        userMessageMarkdown: defaults.userMessageMarkdown ?? null,
        mermaidRenderingMode: defaults.mermaidRenderingMode ?? null,
      })
    }
    apply()
  }, [isAuthenticated, isInitialized, authPhase])

  return null
}

function App() {
  const leftPanel = useUIStore(s => s.leftPanel)
  const rightPanel = useUIStore(s => s.rightPanel)
  const setLeftPanelWidth = useUIStore(s => s.setLeftPanelWidth)
  const setRightPanelWidth = useUIStore(s => s.setRightPanelWidth)
  const setSettingsDialogOpen = useUIStore(s => s.setSettingsDialogOpen)
  const setSettingsPage = useUIStore(s => s.setSettingsPage)
  const isSettingsDialogOpen = useUIStore(s => s.isSettingsDialogOpen)
  const isLogsDialogOpen = useUIStore(s => s.isLogsDialogOpen)
  const isAnalyticsDialogOpen = useUIStore(s => s.isAnalyticsDialogOpen)
  const settingsModalMounted = useMountedOnce(isSettingsDialogOpen)
  const logsModalMounted = useMountedOnce(isLogsDialogOpen)
  const analyticsModalMounted = useMountedOnce(isAnalyticsDialogOpen)
  const leftPanelTab = useUIStore(s => s.leftPanelTab)
  const mobileLeftOpen = useUIStore(s => s.mobileLeftOpen)
  const mobileRightOpen = useUIStore(s => s.mobileRightOpen)
  const setMobileLeftOpen = useUIStore(s => s.setMobileLeftOpen)
  const setMobileRightOpen = useUIStore(s => s.setMobileRightOpen)
  const mobileLeftPinned = useUIStore(s => s.mobileLeftPinned)
  const mobileRightPinned = useUIStore(s => s.mobileRightPinned)
  const setMobileLeftPinned = useUIStore(s => s.setMobileLeftPinned)
  const setMobileRightPinned = useUIStore(s => s.setMobileRightPinned)
  const forwardMode = useUIStore(s => s.forwardMode)
  const { deviceType } = useDevice()
  // На телефоне тосты идут сверху (не перекрывают композер), на планшете и
  // десктопе — прежний `bottom-right`. Источник признака — `useDevice`,
  // см. `hooks/useToastPlacement.ts`.
  const toastPlacement = useToastPlacement()
  useViewportHeight()
  // Один экземпляр на приложение: сторож зависших ходов смотрит глобальный
  // `chatStore` и не должен зависеть от открытой вкладки чата (ADR-118 §5).
  useStaleTurnGuard()
  const isMobile = deviceType !== 'desktop'
  // Узкий экран: закреплённая панель занимает всю ширину, чат скрыт (но остаётся
  // смонтированным — иначе терялось бы состояние ленты и композера).
  const dockFullWidth = useMediaQuery(`(max-width: ${DOCK_FULL_WIDTH_MAX}px)`)
  const leftDocked = mobileLeftPinned && mobileLeftOpen
  const rightDocked = mobileRightPinned && mobileRightOpen
  const fullWidthDock = dockFullWidth && (leftDocked || rightDocked)
  const confirmOpen = useConfirmStore(s => s.open)
  const confirmOptions = useConfirmStore(s => s.options)
  const closeConfirm = useConfirmStore(s => s.closeConfirm)

  // Полноэкранный режим секции центра (своё UI-состояние, не Fullscreen API):
  // скрывает хром (Header/панели/рейки/дроверы) CSS-классом `hidden`, не размонтируя.
  const centerFullscreen = useUIStore(
    (s) =>
      s.centerFullscreenPaneId !== null &&
      s.centerPanes.some((p) => p.id === s.centerFullscreenPaneId),
  )

  const centerNodeRef = useRef<HTMLDivElement | null>(null)
  const roRef = useRef<ResizeObserver | null>(null)

  const applyCentralNarrow = useCallback((narrow: boolean) => {
    useUIStore.getState().setCentralNarrow(narrow)
    document.documentElement.classList.toggle('central-narrow', narrow)
  }, [])

  const centerRef = useCallback((node: HTMLDivElement | null) => {
    centerNodeRef.current = node
    roRef.current?.disconnect()
    roRef.current = null
    if (!node) {
      applyCentralNarrow(false)
      return
    }
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width
        applyCentralNarrow(w > 0 && w < 800)
      }
    })
    ro.observe(node)
    roRef.current = ro
  }, [applyCentralNarrow])

  useEffect(() => {
    if (typeof ResizeObserver !== 'undefined') return
    const onResize = () => {
      const el = centerNodeRef.current
      if (!el) return
      const w = el.getBoundingClientRect().width
      applyCentralNarrow(w > 0 && w < 800)
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [applyCentralNarrow])

  useEffect(() => {
    if (isMobile) {
      useUIStore.getState().setMobileLeftOpen(false)
      useUIStore.getState().setMobileRightOpen(false)
      // Закрепление — свойство мобильной раскладки: при смене зоны устройства
      // оно сбрасывается вместе с открытостью панелей.
      useUIStore.getState().setMobileLeftPinned(false)
      useUIStore.getState().setMobileRightPinned(false)
    }
  }, [isMobile])

  // Прогрев ленивых чанков в простое: первый открытый диалог не ждёт сеть.
  // Тот же `import()` переиспользует уже созданный чанк (и кэш SW).
  useEffect(() => {
    const warm = () => {
      void import('./components/settings/SettingsModal')
      void import('./components/logviewer/LogsModal')
      void import('./components/analytics/AnalyticsModal')
    }
    const idle = window.requestIdleCallback?.bind(window)
    if (!idle) {
      const timer = window.setTimeout(warm, 3000)
      return () => window.clearTimeout(timer)
    }
    const handle = idle(warm, { timeout: 8000 })
    return () => window.cancelIdleCallback?.(handle)
  }, [])

  const leftHeaderActions = leftPanelTab === 'projects' ? <ProjectsTabToolbar />
    : leftPanelTab === 'files' ? <FilesTabToolbar />
    : leftPanelTab === 'git' ? <GitTabToolbar />
    : undefined

  const panelContent = <LeftPanel />

  const centerColumn = (
    <div ref={centerRef} className="flex flex-col flex-1 min-w-0 min-h-0 relative">
      <div className={cn('contents', centerFullscreen && 'hidden')}>
        <Header onSettingsClick={() => { setSettingsPage('profile'); setSettingsDialogOpen(true) }} />
      </div>
      {/* Индикаторы недоступности: все — плавающие жёлтые карточки по центру
          поверх размытого UI (`FloatingStatusBanner`), взаимно исключающие
          (приоритет: `ConnectionStatus` > `StorageBanners` > гибридный offline). */}
      <HybridOfflineBanner />
      {/* A3: состояние хранилища (обрыв БД / перезапуск / режим восстановления) —
          тот же `FloatingStatusBanner`. Блокирующий экран (`unavailable`/`recovery`)
          живёт в `AuthGate`. */}
      <StorageBanners />
      <CenterWorkspace />
      {forwardMode.active && (
        <div
          className="absolute inset-0 z-50 bg-black/40 pointer-events-auto"
          onClick={() => useUIStore.getState().cancelForwardMode()}
        />
      )}
    </div>
  )

  const desktopLayout = (
    <div className="flex desktop-shell">
      {/* ADR-166 §3: рейки панелей по внешним краям, видны всегда (в т.ч. при
          свёрнутой панели) и заменяют верхние переключатели вкладок на десктопе.
          В полноэкранном режиме секции центра хром скрывается (`hidden`), но
          остаётся смонтированным (`contents`-обёртки не меняют flex-цепочку). */}
      <div className={cn('contents', centerFullscreen && 'hidden')}>
        <PanelRail side="left" />
        <Sidebar
          side="left"
          width={leftPanel.width}
          isOpen={leftPanel.isOpen}
          onWidthChange={setLeftPanelWidth}
          headerActions={leftHeaderActions}
        >
          {panelContent}
        </Sidebar>
      </div>

      {centerColumn}

      <div className={cn('contents', centerFullscreen && 'hidden')}>
        <Sidebar
          side="right"
          width={rightPanel.width}
          isOpen={rightPanel.isOpen}
          onWidthChange={setRightPanelWidth}
        >
          <RightPanel />
        </Sidebar>
        <PanelRail side="right" />
      </div>
    </div>
  )

  const mobileLayout = (
    <div className="app-shell relative flex w-full flex-col overflow-hidden bg-background pt-safe">
      <div className="flex min-h-0 w-full flex-1">
        <div className={cn('contents', centerFullscreen && 'hidden')}>
          {leftDocked && (
            <DockedPanel
              side="left"
              fullWidth={fullWidthDock}
              onClose={() => setMobileLeftOpen(false)}
              onTogglePin={() => setMobileLeftPinned(false)}
              headerActions={leftHeaderActions}
            >
              <LeftPanel />
            </DockedPanel>
          )}
        </div>
        {/* Центральная колонка не размонтируется: при доке на всю ширину она
            только скрыта, чтобы чат сохранил состояние. */}
        <div
          className={cn(
            'flex min-h-0 min-w-0 flex-1 flex-col',
            fullWidthDock && !centerFullscreen && 'hidden',
          )}
        >
          {centerColumn}
        </div>
        <div className={cn('contents', centerFullscreen && 'hidden')}>
          {rightDocked && (
            <DockedPanel
              side="right"
              fullWidth={fullWidthDock}
              onClose={() => setMobileRightOpen(false)}
              onTogglePin={() => setMobileRightPinned(false)}
            >
              <RightPanel />
            </DockedPanel>
          )}
        </div>
      </div>
      <div className={cn('contents', centerFullscreen && 'hidden')}>
        {!leftDocked && (
          <MobileDrawer
            side="left"
            open={mobileLeftOpen}
            onClose={() => setMobileLeftOpen(false)}
            pinned={false}
            onTogglePin={() => setMobileLeftPinned(true)}
            headerActions={leftHeaderActions}
          >
            <LeftPanel />
          </MobileDrawer>
        )}
        {!rightDocked && (
          <MobileDrawer
            side="right"
            open={mobileRightOpen}
            onClose={() => setMobileRightOpen(false)}
            pinned={false}
            onTogglePin={() => setMobileRightPinned(true)}
          >
            <RightPanel />
          </MobileDrawer>
        )}
      </div>
    </div>
  )

  return (
    <>
      <DefaultsSync />
      {/* Транспорт и индикация связи живут вне AuthGate: гейт не должен
          размонтировать переподключение при смене authPhase. */}
      <BackendConnection />
      <ConnectionStatus />
      <AuthGate>
        <TooltipProvider>
          <TitleTooltipBridge />
          {isMobile ? mobileLayout : desktopLayout}

          {/* Ленивые модалки монтируются при первом открытии (дальше живут в DOM,
              чтобы закрытие анимировалось; `open` управляется стором). */}
          {settingsModalMounted && <SettingsModal />}
          {logsModalMounted && <LogsModal />}
          {analyticsModalMounted && <AnalyticsModal />}
          <EntityEditDialog />
        </TooltipProvider>

        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={(open) => { if (!open) closeConfirm(false) }}
          title={confirmOptions?.title ?? ''}
          message={confirmOptions?.message}
          confirmLabel={confirmOptions?.confirmLabel}
          cancelLabel={confirmOptions?.cancelLabel}
          variant={confirmOptions?.variant ?? 'default'}
          icon={confirmOptions?.icon}
          onConfirm={() => closeConfirm(true)}
        >
          {confirmOptions?.children}
        </ConfirmDialog>
      </AuthGate>
      <PwaUpdatePrompt />
      {/*
        Позиция зависит от устройства (`useToastPlacement`): телефон — `top-center`,
        планшет/десктоп — `bottom-right`. Узел контейнера не пересоздаётся (нет
        `key`), поэтому смена позиции в рантайме открытые тосты не теряет:
        react-toastify запоминает `position` в пропсах тоста при создании и
        группирует вывод по ней, так что уже показанные тосты доигрывают на
        прежнем месте, а новые появляются на новом.
      */}
      <ToastContainer
        position={toastPlacement}
        newestOnTop
        limit={5}
        autoClose={5000}
        closeButton
        hideProgressBar
        closeOnClick={false}
        // Иначе при уходе приложения в фон таймер авто-закрытия замирает и
        // тосты «залипают» после возврата (react-toastify 11: дефолт `true`).
        pauseOnFocusLoss={false}
        toastClassName="synth-toast"
        style={{
          // @ts-expect-error CSS custom properties
          '--toastify-toast-min-height': '2.75rem',
          '--toastify-toast-padding': '0.625rem 0.875rem',
          '--toastify-color-success': 'oklch(0.68 0.12 145)',
          '--toastify-color-warning': 'oklch(0.7 0.13 95)',
          '--toastify-color-error': 'oklch(0.65 0.15 30)',
          '--toastify-color-info': 'oklch(0.68 0.12 230)',
          '--toastify-icon-color-success': 'oklch(0.68 0.12 145)',
          '--toastify-icon-color-warning': 'oklch(0.7 0.13 95)',
          '--toastify-icon-color-error': 'oklch(0.65 0.15 30)',
          '--toastify-icon-color-info': 'oklch(0.68 0.12 230)',
          '--toastify-color-progress-success': 'oklch(0.68 0.12 145)',
          '--toastify-color-progress-warning': 'oklch(0.7 0.13 95)',
          '--toastify-color-progress-error': 'oklch(0.65 0.15 30)',
          '--toastify-color-progress-info': 'oklch(0.68 0.12 230)',
        }}
      />
    </>
  )
}

export default App
