// PROP-165 §3–4: URL UI-панели аддона под прокси Synth и postMessage-мост v1.
//
// UI аддона раздаётся через origin Synth: `/api/v2/addons/:name/ui/*` (прокси
// core). iframe панели работает в `sandbox` **без** `allow-same-origin`
// (opaque origin `'null'`): cookie сессии он не шлёт, доступ к прокси — по
// панельному токену (`synth:context.token`, `Authorization: Bearer`, CORS
// `Access-Control-Allow-Origin: null`). Поэтому `postMessage` уходит с
// `targetOrigin: '*'` (у opaque origin нельзя задать origin в `targetOrigin`), а
// граница безопасности на приёме — `event.source === iframe.contentWindow` плюс
// сам `sandbox`; `origin` принимается либо `'null'` (sandboxed iframe), либо
// origin Synth (не-sandboxed контекст/тесты).
// Контракт сообщений — shared (`@itphx/synth-shared/types`, `addon-bridge.ts`).

import {
  ADDON_BRIDGE_PROTOCOL,
  addonBridgeOutboundSchema,
  isHttpUrl,
  type AddonBridgeContextMessage,
  type AddonBridgeDevice,
  type AddonBridgeHelloMessage,
  type AddonBridgeInboundMessage,
  type AddonBridgeNavigateMessage,
  type AddonBridgeOpenExternalMessage,
  type AddonBridgeOutboundMessage,
  type AddonBridgeTheme,
  type AddonBridgeThemeMessage,
  type AddonBridgeToastMessage,
  type AddonBridgeResizeMessage,
  type PackUiPanelScope,
} from '@itphx/synth-shared/types'

/** Базовый путь прокси UI аддона на origin Synth (без хвостового `/`). */
export function addonProxyBase(packName: string): string {
  return `/api/v2/addons/${encodeURIComponent(packName)}/ui`
}

/** Текущий разрешённый вариант темы Synth — по классу `<html>` (`dark`/`light`). */
export function resolveAddonTheme(): AddonBridgeTheme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

export interface AddonPanelUrlParams {
  /** Разрешённый вариант текущей темы Synth. */
  theme: AddonBridgeTheme
  /** Тип устройства (совпадает с `DeviceType` UI). */
  device: AddonBridgeDevice
  /** Скоуп панели: какие id передавать в query. */
  scope: PackUiPanelScope
  /** id проекта (только для scope `project`/`session`). */
  projectId?: string
  /** id сессии (только для scope `session`). */
  sessionId?: string
  /**
   * Режим встраивания: `true` (по умолчанию) — `embed=1` (iframe внутри Synth);
   * `false` — hosted-страница без `embed` (новая вкладка).
   */
  embed?: boolean
}

/**
 * URL UI-панели аддона под прокси Synth:
 * `<base>/<panel.path>?embed=1&theme=…&device=…[&projectId=…][&sessionId=…]#hash`.
 *
 * Query всегда вставляется **до** `#` (пути вида `/#/drafts` — history-роутинг
 * аддона: `?…` должен идти перед хешем, иначе попадает во фрагмент). В
 * `panel.path` уже может быть свой query — он сохраняется, наши параметры его
 * дополняют.
 */
export function buildAddonPanelUrl(
  packName: string,
  panelPath: string | undefined,
  params: AddonPanelUrlParams,
): string {
  const base = addonProxyBase(packName)
  const rawPath = typeof panelPath === 'string' && panelPath.length > 0 ? panelPath : '/'
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`

  const hashIndex = normalized.indexOf('#')
  const beforeHash = hashIndex >= 0 ? normalized.slice(0, hashIndex) : normalized
  const hash = hashIndex >= 0 ? normalized.slice(hashIndex) : ''

  const queryIndex = beforeHash.indexOf('?')
  const pathname = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash
  const search = new URLSearchParams(queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '')

  if (params.embed === false) {
    // Hosted-режим: `embed` не передаём (и убираем, если он пришёл в `panel.path`).
    search.delete('embed')
  } else {
    search.set('embed', '1')
  }
  search.set('theme', params.theme)
  search.set('device', params.device)
  if (params.scope === 'project' || params.scope === 'session') {
    if (params.projectId) search.set('projectId', params.projectId)
  }
  if (params.scope === 'session' && params.sessionId) {
    search.set('sessionId', params.sessionId)
  }

  const qs = search.toString()
  return `${base}${pathname}${qs ? `?${qs}` : ''}${hash}`
}

/** Контекст панели для `synth:context` (parent → iframe). */
export interface AddonBridgeContext {
  /** Хост моста — всегда Synth (константа протокола). */
  host?: 'synth'
  /** Признак встроенности (константа протокола). */
  embedded?: true
  /** Публичный префикс прокси UI панели (без хвостового `/`). */
  base: string
  /** Версия Synth-хоста (если известна). */
  hostVersion?: string
  theme: AddonBridgeTheme
  locale: string
  device: AddonBridgeDevice
  projectId?: string
  sessionId?: string
  /**
   * Панельный токен (`POST /addons/:name/ui-session`) — sandboxed iframe шлёт
   * его в `Authorization: Bearer` к прокси UI аддона (cookie недоступны).
   */
  token?: string
}

export interface AddonBridgeOptions {
  iframe: HTMLIFrameElement
  /** Текущий контекст панели (читается в момент `synth:hello`). */
  getContext: () => AddonBridgeContext
  /** `synth:navigate` от панели. */
  onNavigate?: (message: AddonBridgeNavigateMessage) => void
  /** `synth:toast` от панели (уровень — поле `level`). */
  onToast?: (message: AddonBridgeToastMessage) => void
  /** `synth:openExternal` от панели (URL уже провалидирован http(s)). */
  onOpenExternal?: (url: string) => void
  /** Окно для `message`-слушателя и `postMessage` (подмена в тестах). */
  win?: Window
}

export interface AddonBridge {
  /** Отправить в iframe сообщение протокола (parent → iframe). */
  send(message: AddonBridgeInboundMessage): void
  /**
   * Повторно отправить `synth:context` с текущим `getContext()` — продление
   * панельного токена: iframe уже открыт, `synth:hello` второй раз не придёт.
   * До `synth:hello` не шлётся: контекст принесёт обработка самого `hello`
   * (к тому моменту токен уже свежий).
   */
  sendContext(): void
  /** Сообщить о смене темы вживую (`synth:theme`, только после `synth:hello`). */
  setTheme(theme: AddonBridgeTheme): void
  /** Снять слушатель `message` (unmount панели). */
  dispose(): void
}

/** Контекст панели по скоупу: `global` — без id, `project` — projectId, `session` — оба. */
export function scopeAddonContext(
  scope: PackUiPanelScope,
  base: AddonBridgeContext,
  ids: { projectId?: string; sessionId?: string },
): AddonBridgeContext {
  return {
    base: base.base,
    ...(base.host ? { host: base.host } : {}),
    ...(base.embedded === true ? { embedded: true } : {}),
    ...(base.hostVersion ? { hostVersion: base.hostVersion } : {}),
    theme: base.theme,
    locale: base.locale,
    device: base.device,
    ...(scope !== 'global' && ids.projectId ? { projectId: ids.projectId } : {}),
    ...(scope === 'session' && ids.sessionId ? { sessionId: ids.sessionId } : {}),
    // Панельный токен от скоупа не зависит — уходит панели всегда.
    ...(base.token ? { token: base.token } : {}),
  }
}

/**
 * Мост postMessage «Synth ↔ iframe UI-панели аддона» (протокол v1).
 *
 * Входящие сообщения (`synth:hello`/`navigate`/`toast`/`resize`/`openExternal`)
 * принимаются только от `iframe.contentWindow` и только с `origin` `'null'`
 * (sandboxed iframe, opaque origin) либо Synth (не-sandboxed контекст/тесты);
 * валидация — `addonBridgeOutboundSchema` (неизвестное/битое — молча игнор).
 */
export function createAddonBridge(options: AddonBridgeOptions): AddonBridge {
  const { iframe, getContext, onNavigate, onToast, onOpenExternal } = options
  const win = options.win ?? window

  let disposed = false
  /** iframe прислал `synth:hello` — можно слать `synth:theme`. */
  let ready = false
  /** Последняя известная тема (для `synth:theme` при смене). */
  let liveTheme: AddonBridgeTheme | null = null

  const send = (message: AddonBridgeInboundMessage): void => {
    if (disposed) return
    const target = iframe.contentWindow
    if (!target) return
    // `targetOrigin: '*'`: у sandboxed iframe без `allow-same-origin` opaque
    // origin `'null'`, задать его в `targetOrigin` нельзя — браузер отбросил бы
    // сообщение. Граница безопасности — сам `sandbox` iframe и `event.source`
    // на приёме: получатель — ровно окно нашего iframe.
    target.postMessage(message, '*')
  }

  const handleOutbound = (message: AddonBridgeOutboundMessage): void => {
    switch (message.type) {
      case 'synth:hello':
        handleHello(message)
        break
      case 'synth:navigate':
        onNavigate?.(message)
        break
      case 'synth:toast':
        onToast?.(message)
        break
      case 'synth:resize':
        // Докнутая панель занимает высоту колонки: высота iframe не меняется,
        // сообщение принимаем без ошибок (протокол его допускает).
        break
      case 'synth:openExternal':
        handleOpenExternal(message)
        break
    }
  }

  const handleHello = (message: AddonBridgeHelloMessage): void => {
    if (message.protocol !== ADDON_BRIDGE_PROTOCOL) return
    ready = true
    sendContext()
  }

  const sendContext = (): void => {
    // До `hello` не шлём: контекст придёт в обработке `hello` (свежий токен
    // и актуальная тема на тот момент).
    if (disposed || !ready) return
    const context = getContext()
    // Тему, пришедшую до `hello`, не теряем: она уже могла измениться вживую.
    const theme = liveTheme ?? context.theme
    liveTheme = theme
    const payload = scopeAddonContextForContext(context, theme)
    send({ type: 'synth:context', ...payload })
  }

  const handleOpenExternal = (message: AddonBridgeOpenExternalMessage): void => {
    // Страховка поверх zod-схемы: наружу — только http(s).
    if (!isHttpUrl(message.url)) return
    if (onOpenExternal) {
      onOpenExternal(message.url)
      return
    }
    win.open(message.url, '_blank', 'noopener,noreferrer')
  }

  const listener = (event: MessageEvent): void => {
    const iframeWindow = iframe.contentWindow
    if (!iframeWindow) return
    // Обе проверки обязательны: `source` — ровно окно нашего iframe (граница
    // безопасности), `origin` — `'null'` у sandboxed iframe (opaque origin,
    // `allow-same-origin` не выдан) либо origin Synth (не-sandboxed контекст).
    if (event.source !== iframeWindow) return
    if (event.origin !== 'null' && event.origin !== win.location.origin) return
    const parsed = addonBridgeOutboundSchema.safeParse(event.data)
    if (!parsed.success) return
    handleOutbound(parsed.data)
  }

  win.addEventListener('message', listener)

  return {
    send,
    sendContext,
    setTheme: (theme) => {
      if (disposed) return
      const previous = liveTheme ?? getContext().theme
      liveTheme = theme
      if (!ready || previous === theme) return
      const payload: AddonBridgeThemeMessage = { type: 'synth:theme', theme }
      send(payload)
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      win.removeEventListener('message', listener)
    },
  }
}

/** Контекст `synth:context` с подставленной актуальной темой (ровно по схеме shared). */
function scopeAddonContextForContext(
  context: AddonBridgeContext,
  theme: AddonBridgeTheme,
): Omit<AddonBridgeContextMessage, 'type'> {
  return {
    host: 'synth',
    embedded: true,
    base: context.base,
    ...(context.hostVersion ? { hostVersion: context.hostVersion } : {}),
    theme,
    locale: context.locale,
    device: context.device,
    ...(context.projectId ? { projectId: context.projectId } : {}),
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    // Панельный токен (`addonBridgeContextMessageSchema.token`): по нему sandboxed
    // iframe получает доступ к прокси UI аддона (cookie у него нет).
    ...(context.token ? { token: context.token } : {}),
  }
}

export type {
  AddonBridgeContextMessage,
  AddonBridgeNavigateMessage,
  AddonBridgeOutboundMessage,
  AddonBridgeResizeMessage,
  AddonBridgeThemeMessage,
  AddonBridgeToastMessage,
}
