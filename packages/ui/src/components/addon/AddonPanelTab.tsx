// PROP-165 §3–4: вкладка `addon-panel` — UI-панель аддона в рабочей области.
//
// Панель встраивается iframe'ом под прокси Synth (`/api/v2/addons/:name/ui/*`),
// контекст и тема доходят по postMessage-мосту v1 (`lib/addonBridge.ts`).
//
// Безопасность: iframe работает в `sandbox` **без** `allow-same-origin` — у
// панели opaque origin (`'null'`), она не видит DOM/cookie Synth. Cookie
// сессии в такую панель не уходят, поэтому доступ к прокси UI аддона идёт по
// короткоживущему **панельному токену** (`POST /api/v2/addons/:name/ui-session`):
// iframe получает его в `synth:context.token` и шлёт в `Authorization: Bearer`
// с `credentials: 'omit'` (прокси отвечает CORS `Access-Control-Allow-Origin:
// null`). Токен продлевается до истечения (`expiresAt`): новый `synth:context`
// уходит в уже открытый iframe.
//
// Перед показом iframe аддон проверяется обычным GET (хэш в запрос не
// попадает): недоступный аддон (или отказ выдачи токена) показывает карточку
// ошибки с «Повторить» и «Открыть в новой вкладке», а не пустой/битый iframe.
// Успешный результат проверки кэшируется по ключу панели/контекста
// (`lib/addonAvailabilityCache.ts`) — возврат к вкладке рисует iframe сразу, а
// проверка идёт фоном (без мерцания «Проверка доступности аддона…»).
//
// ADR-166 §3: метаданные панели (имя/подпись/путь/скоуп и признак заданного
// адреса UI) берутся из узкого каталога `GET /addons/ui-catalog`, доступного
// любому аутентифицированному (в managed `GET /packs` — ADMIN-only).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  type AddonBridgeNavigateMessage,
  type AddonBridgeToastMessage,
} from '@itphx/synth-shared/types'
import { useI18n, useI18nStore } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { useAddonUiCatalog } from '@/hooks/useAddonUiCatalog'
import { useActiveProject } from '@/hooks/useActiveProject'
import { getDeviceType } from '@/lib/device'
import {
  addonProxyBase,
  buildAddonPanelUrl,
  createAddonBridge,
  resolveAddonTheme,
  scopeAddonContext,
  type AddonBridge,
} from '@/lib/addonBridge'
import {
  isAddonCheckReady,
  markAddonCheckFailed,
  markAddonCheckReady,
  syncAddonCheckCatalog,
} from '@/lib/addonAvailabilityCache'
import { synthApi } from '@/lib/api/synthApi'
import type { AddonUiCatalogEntry, AddonUiSession, PackUiPanel } from '@/lib/api/packs'
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { sessionChatTab } from '@/lib/chatTabs'
import { openFileTab } from '@/lib/fileTabs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { Button } from '../ui/button'
import { Icon } from '../icon/Icon'

/** За сколько до истечения панельного токена запрашивается новый. */
const TOKEN_RENEW_LEAD_MS = 5 * 60_000
/** Минимальная пауза до продления (защита от цикла на почти истёкшем токене). */
const TOKEN_RENEW_MIN_DELAY_MS = 30_000
/** Повтор после ошибки продления: прежний токен ещё может быть жив. */
const TOKEN_RENEW_RETRY_MS = 60_000

/**
 * Ключ проверки доступности панели: пак/панель/скоуп/проект/сессия.
 * Тема и устройство в ключ не входят — их смена iframe не перезагружает
 * (тема уходит мостом `synth:theme`).
 */
function buildCheckKey(
  pack: AddonUiCatalogEntry | undefined,
  panel: PackUiPanel | undefined,
  projectId: string | undefined,
  sessionId: string | undefined,
): string {
  return [
    pack?.name ?? '',
    pack?.configured ? '1' : '0',
    panel?.id ?? '',
    panel?.path ?? '/',
    panel?.scope ?? 'global',
    projectId ?? '',
    sessionId ?? '',
  ].join('|')
}

/** Карточка состояния панели (ошибка/недоступность/не найден пак). */
function PanelNotice({ testId, text, children }: { testId: string; text: string; children?: ReactNode }) {
  return (
    <div
      className="flex flex-1 items-center justify-center overflow-auto bg-background p-4"
      data-testid={testId}
    >
      <div className="flex max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-4 text-center">
        <Icon name="rocket" className="size-6 text-muted-foreground" />
        <p className="text-sm text-foreground break-words">{text}</p>
        {children}
      </div>
    </div>
  )
}

export function AddonPanelTab({ tab }: { tab: CenterTab }) {
  const { t } = useI18n()
  const { notify } = useNotification()
  const { catalog, status, reload } = useAddonUiCatalog()
  const selectedProjectId = useUIStore((s) => s.selectedProjectId)
  const active = useActiveProject()

  const packName = tab.data.addonPack
  const panelId = tab.data.addonPanelId
  const pack = useMemo(
    () => (catalog ?? []).find((p) => p.name === packName),
    [catalog, packName],
  )
  const panel = useMemo(
    () => pack?.panels?.find((p) => p.id === panelId),
    [pack, panelId],
  )
  const projectId = tab.data.projectId ?? active.projectId ?? selectedProjectId ?? undefined
  const sessionId = tab.data.sessionId
  const scope = panel?.scope ?? 'global'
  const configured = Boolean(pack && panel && pack.configured)

  // Перечитанный каталог UI-панелей инвалидирует кэш проверок — обязательно до
  // первого чтения кэша (порядок хуков: memo раньше useState).
  useMemo(() => syncAddonCheckCatalog(catalog), [catalog])

  // Ключ проверки — только идентичность панели/контекста.
  const checkKey = buildCheckKey(pack, panel, projectId, sessionId)

  // Известная готовая панель — сразу `ready`: iframe рисуется без ожидания,
  // проверка идёт фоном (в `checking` UI не возвращается, ошибка — `error`).
  const [phase, setPhase] = useState<'checking' | 'ready' | 'error'>(() =>
    configured && isAddonCheckReady(checkKey) ? 'ready' : 'checking',
  )
  const iframeRef = useRef<HTMLIFrameElement>(null)
  /** Мост живого iframe (нужен для продления токена — повторный `synth:context`). */
  const bridgeRef = useRef<AddonBridge | null>(null)
  /** Текущий панельный токен (уходит iframe в `synth:context.token`). */
  const tokenRef = useRef<string | null>(null)
  /** Таймер продления панельного токена. */
  const renewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** Компонент смонтирован: ответы после unmount игнорируются. */
  const mountedRef = useRef(true)
  /** Номер последней проверки: ответ устаревшего запроса игнорируется. */
  const checkSeq = useRef(0)

  const clearRenewTimer = useCallback(() => {
    if (renewTimerRef.current !== null) {
      clearTimeout(renewTimerRef.current)
      renewTimerRef.current = null
    }
  }, [])

  /**
   * URL iframe и hosted-страницы («Открыть в новой вкладке»). Строятся на момент
   * запуска проверки (и в начальном состоянии — синхронно): смена темы вживую
   * iframe не перезагружает (тема уходит мостом `synth:theme`).
   */
  const buildUrls = useCallback((): { iframe: string | null; external: string | null } => {
    if (!pack || !panel || !pack.configured) return { iframe: null, external: null }
    const theme = resolveAddonTheme()
    const device = getDeviceType()
    const scope_ = panel.scope ?? 'global'
    return {
      iframe: buildAddonPanelUrl(pack.name, panel.path, {
        theme,
        device,
        scope: scope_,
        projectId,
        sessionId,
      }),
      external: buildAddonPanelUrl(pack.name, panel.path, {
        theme,
        device,
        scope: scope_,
        projectId,
        sessionId,
        embed: false,
      }),
    }
  }, [pack, panel, projectId, sessionId])

  const [panelUrl, setPanelUrl] = useState<string | null>(() => buildUrls().iframe)
  /** URL для новой вкладки: hosted-режим без `embed` (не iframe). */
  const [externalUrl, setExternalUrl] = useState<string | null>(() => buildUrls().external)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearRenewTimer()
    }
  }, [clearRenewTimer])

  /** Запрос панельного токена; `null` — отказ выдачи (карточка ошибки). */
  const requestToken = useCallback(async (name: string): Promise<AddonUiSession | null> => {
    try {
      const session = await synthApi.createAddonUiSession(name)
      if (!session || typeof session.token !== 'string' || session.token.length === 0) return null
      return session
    } catch {
      return null
    }
  }, [])

  /** Запланировать продление токена по `expiresAt` (за `TOKEN_RENEW_LEAD_MS`). */
  const scheduleRenew = useCallback(
    (name: string, expiresAt: string) => {
      clearRenewTimer()
      const at = Date.parse(expiresAt)
      if (!Number.isFinite(at)) return
      const delay = Math.max(at - Date.now() - TOKEN_RENEW_LEAD_MS, TOKEN_RENEW_MIN_DELAY_MS)
      renewTimerRef.current = setTimeout(() => {
        void renewTokenRef.current(name)
      }, delay)
    },
    [clearRenewTimer],
  )

  /** Продление: новый токен + повторный `synth:context` в уже открытый iframe. */
  const renewToken = useCallback(
    async (name: string) => {
      // Номер проверки на старте: если за время запроса сменилась панель/контекст,
      // ответ устарел (токен чужого пака в iframe не уйдёт).
      const seq = checkSeq.current
      const session = await requestToken(name)
      if (!mountedRef.current || seq !== checkSeq.current) return
      if (!session) {
        // Прежний токен ещё может быть жив — повторим позже, iframe не трогаем.
        renewTimerRef.current = setTimeout(() => {
          void renewTokenRef.current(name)
        }, TOKEN_RENEW_RETRY_MS)
        return
      }
      tokenRef.current = session.token
      // Мост шлёт `synth:context` только после `synth:hello` панели: если он
      // ещё не пришёл, свежий токен уйдёт с самим `hello`.
      bridgeRef.current?.sendContext()
      scheduleRenew(name, session.expiresAt)
    },
    [requestToken, scheduleRenew],
  )
  const renewTokenRef = useRef(renewToken)
  renewTokenRef.current = renewToken

  /** Проверка доступности аддона + выдача панельного токена (перед показом iframe). */
  const runCheck = useCallback(async () => {
    if (!pack || !panel || !pack.configured) return
    const seq = ++checkSeq.current
    const key = buildCheckKey(pack, panel, projectId, sessionId)
    // Уже известный `ready` — iframe не прячем: перепроверка идёт фоном.
    const knownReady = isAddonCheckReady(key)
    setPhase(knownReady ? 'ready' : 'checking')
    clearRenewTimer()
    const urls = buildUrls()
    setPanelUrl(urls.iframe)
    setExternalUrl(urls.external)
    if (!urls.iframe) return
    try {
      // Хэш (`#/drafts`) в HTTP-запрос не попадает — проверяем базу панели.
      const response = await fetch(urls.iframe, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'text/html' },
      })
      if (seq !== checkSeq.current) return
      if (!response.ok) {
        markAddonCheckFailed(key)
        setPhase('error')
        return
      }
      const session = await requestToken(pack.name)
      if (seq !== checkSeq.current) return
      if (!session) {
        markAddonCheckFailed(key)
        setPhase('error')
        return
      }
      tokenRef.current = session.token
      markAddonCheckReady(key)
      setPhase('ready')
      // Iframe мог уже загрузиться и поздороваться (`synth:hello`) до ответа
      // проверки — токен доезжает повторным `synth:context` (до `hello` — no-op).
      bridgeRef.current?.sendContext()
      scheduleRenew(pack.name, session.expiresAt)
    } catch {
      if (seq !== checkSeq.current) return
      markAddonCheckFailed(key)
      setPhase('error')
    }
  }, [pack, panel, projectId, sessionId, buildUrls, requestToken, scheduleRenew, clearRenewTimer])

  const runCheckRef = useRef(runCheck)
  runCheckRef.current = runCheck

  useEffect(() => {
    if (!configured) {
      setPanelUrl(null)
      setExternalUrl(null)
      return
    }
    void runCheckRef.current()
  }, [checkKey, configured])

  const handleNavigate = useCallback(
    (message: AddonBridgeNavigateMessage) => {
      const ui = useUIStore.getState()
      if (message.kind === 'session' && message.id) {
        const session = useSessionsStore.getState().sessions.find((s) => s.id === message.id)
        ui.openTab(
          session
            ? { ...sessionChatTab(session), preview: true }
            : {
                id: `chat-${message.id}`,
                type: 'chat',
                title: message.id,
                data: { sessionId: message.id },
                preview: true,
              },
        )
        return
      }
      if (message.kind === 'file' && message.path && projectId) {
        openFileTab(ui.openTab, { projectId, filePath: message.path, preview: true })
        return
      }
      if (message.kind === 'project' && message.id) {
        ui.selectProject(message.id)
        return
      }
      if (message.kind === 'tab' && message.id) {
        if (ui.centerTabs.some((tab_) => tab_.id === message.id)) {
          ui.setActiveCenterTab(message.id)
        }
      }
    },
    [projectId],
  )

  const handleToast = useCallback(
    (message: AddonBridgeToastMessage) => {
      notify({
        text: message.text,
        type: message.level,
        category: message.level === 'error' ? 'error' : 'system',
      })
    },
    [notify],
  )

  // Мост postMessage подключается к отрисованному iframe; смена темы вживую —
  // через `MutationObserver` класса на `<html>` (`dark`/`light`).
  useEffect(() => {
    const iframe = iframeRef.current
    if (phase !== 'ready' || !iframe || !panelUrl || !panel || !pack) return
    const bridge = createAddonBridge({
      iframe,
      getContext: () => {
        // Версия хоста — только если мета уже загружена (без нового запроса).
        const hostVersion = useInstanceCapabilitiesStore.getState().capabilities?.version
        const token = tokenRef.current
        return scopeAddonContext(
          scope,
          {
            base: addonProxyBase(pack.name),
            ...(hostVersion ? { hostVersion } : {}),
            theme: resolveAddonTheme(),
            locale: useI18nStore.getState().locale,
            device: getDeviceType(),
            // Панельный токен: sandboxed iframe шлёт его в `Authorization: Bearer`
            // к прокси UI аддона (cookie сессии у него нет).
            ...(token ? { token } : {}),
          },
          { projectId, sessionId },
        )
      },
      onNavigate: handleNavigate,
      onToast: handleToast,
    })
    bridgeRef.current = bridge
    const observer = new MutationObserver(() => bridge.setTheme(resolveAddonTheme()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    return () => {
      observer.disconnect()
      bridge.dispose()
      if (bridgeRef.current === bridge) bridgeRef.current = null
    }
  }, [phase, panelUrl, panel, pack, scope, projectId, sessionId, handleNavigate, handleToast])

  // 1. Каталог UI-панелей ещё грузится / ошибка загрузки.
  if (catalog === null) {
    if (status === 'error') {
      return (
        <PanelNotice testId="addon-panel-unavailable" text={t('addons.panel.unavailable')}>
          <Button variant="primary" size="sm" onClick={() => void reload()}>
            {t('addons.panel.retry')}
          </Button>
        </PanelNotice>
      )
    }
    return (
      <div
        className="flex flex-1 items-center justify-center gap-2 bg-background p-4 text-muted-foreground"
        data-testid="addon-panel-loading"
      >
        <Icon name="loader-2" className="size-5 animate-spin" />
        <span className="text-sm">{t('addons.panel.checking')}</span>
      </div>
    )
  }

  // 2. Пакет/панель не найдены или у пакета не задан адрес UI.
  if (!pack) {
    return <PanelNotice testId="addon-panel-no-pack" text={t('addons.panel.noPack')} />
  }
  if (!pack.configured || !(pack.panels?.length)) {
    return <PanelNotice testId="addon-panel-not-configured" text={t('addons.panel.notConfigured')} />
  }
  if (!panel) {
    return <PanelNotice testId="addon-panel-no-panel" text={t('addons.panel.noPanel')} />
  }

  // 3. Проверка доступности / ошибка (карточка с «Повторить» и «Открыть в новой вкладке»).
  if (phase === 'checking') {
    return (
      <div
        className="flex flex-1 items-center justify-center gap-2 bg-background p-4 text-muted-foreground"
        data-testid="addon-panel-checking"
      >
        <Icon name="loader-2" className="size-5 animate-spin" />
        <span className="text-sm">{t('addons.panel.checking')}</span>
      </div>
    )
  }
  if (phase === 'error' || !panelUrl) {
    return (
      <PanelNotice testId="addon-panel-unavailable" text={t('addons.panel.unavailable')}>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="primary" size="sm" onClick={() => void runCheckRef.current()}>
            {t('addons.panel.retry')}
          </Button>
          {(externalUrl ?? panelUrl) && (
            <Button
              variant="outline-muted"
              size="sm"
              onClick={() =>
                window.open(
                  externalUrl ?? panelUrl ?? '',
                  '_blank',
                  'noopener,noreferrer',
                )
              }
            >
              {t('addons.panel.openExternal')}
            </Button>
          )}
        </div>
      </PanelNotice>
    )
  }

  return (
    <iframe
      ref={iframeRef}
      src={panelUrl}
      title={panel.title}
      className="h-full w-full border-0 bg-background"
      data-testid="addon-panel-iframe"
      // sandbox без `allow-same-origin`: opaque origin `'null'` — панель не видит
      // DOM/cookie Synth; доступ к прокси UI аддона — по панельному токену.
      sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
      // `clipboard-read` не выдаём: читать буфер обмена панели незачем.
      allow="clipboard-write; fullscreen"
    />
  )
}
