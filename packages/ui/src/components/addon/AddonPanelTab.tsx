// PROP-165 §3–4: вкладка `addon-panel` — UI-панель аддона в рабочей области.
//
// Панель встраивается iframe'ом под прокси Synth (`/api/v2/addons/:name/ui/*`,
// same-origin), контекст и тема доходят по postMessage-мосту v1
// (`lib/addonBridge.ts`). Перед показом iframe аддон проверяется обычным GET
// (хэш в запрос не попадает): недоступный аддон показывает карточку ошибки с
// «Повторить» и «Открыть в новой вкладке», а не пустой/битый iframe.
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
} from '@/lib/addonBridge'
import { useInstanceCapabilitiesStore } from '@/stores/instanceCapabilitiesStore'
import { sessionChatTab } from '@/lib/chatTabs'
import { openFileTab } from '@/lib/fileTabs'
import { useUIStore, type CenterTab } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { Button } from '../ui/button'
import { Icon } from '../icon/Icon'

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

  const [phase, setPhase] = useState<'checking' | 'ready' | 'error'>('checking')
  const [panelUrl, setPanelUrl] = useState<string | null>(null)
  /** URL для новой вкладки: hosted-режим без `embed` (не iframe). */
  const [externalUrl, setExternalUrl] = useState<string | null>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  /** Номер последней проверки: ответ устаревшего запроса игнорируется. */
  const checkSeq = useRef(0)

  const configured = Boolean(pack && panel && pack.configured)

  /** Проверка доступности аддона обычным GET (перед показом iframe). */
  const runCheck = useCallback(async () => {
    if (!pack || !panel || !pack.configured) return
    const seq = ++checkSeq.current
    setPhase('checking')
    const theme = resolveAddonTheme()
    const device = getDeviceType()
    const scope_ = panel.scope ?? 'global'
    const url = buildAddonPanelUrl(pack.name, panel.path, {
      theme,
      device,
      scope: scope_,
      projectId,
      sessionId,
    })
    setPanelUrl(url)
    setExternalUrl(
      buildAddonPanelUrl(pack.name, panel.path, {
        theme,
        device,
        scope: scope_,
        projectId,
        sessionId,
        embed: false,
      }),
    )
    try {
      // Хэш (`#/drafts`) в HTTP-запрос не попадает — проверяем базу панели.
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'text/html' },
      })
      if (seq !== checkSeq.current) return
      setPhase(response.ok ? 'ready' : 'error')
    } catch {
      if (seq !== checkSeq.current) return
      setPhase('error')
    }
  }, [pack, panel, projectId, sessionId])

  const runCheckRef = useRef(runCheck)
  runCheckRef.current = runCheck

  // Ключ проверки — только идентичность панели/контекста: смена темы вживую
  // iframe не перезагружает (тема уходит мостом `synth:theme`).
  const checkKey = [
    pack?.name ?? '',
    pack?.configured ? '1' : '0',
    panel?.id ?? '',
    panel?.path ?? '/',
    panel?.scope ?? 'global',
    projectId ?? '',
    sessionId ?? '',
  ].join('|')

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
        return scopeAddonContext(
          scope,
          {
            base: addonProxyBase(pack.name),
            ...(hostVersion ? { hostVersion } : {}),
            theme: resolveAddonTheme(),
            locale: useI18nStore.getState().locale,
            device: getDeviceType(),
          },
          { projectId, sessionId },
        )
      },
      onNavigate: handleNavigate,
      onToast: handleToast,
    })
    const observer = new MutationObserver(() => bridge.setTheme(resolveAddonTheme()))
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    return () => {
      observer.disconnect()
      bridge.dispose()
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
      allow="clipboard-read; clipboard-write; fullscreen"
    />
  )
}
