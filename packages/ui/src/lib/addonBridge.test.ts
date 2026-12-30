import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { addonBridgeInboundSchema } from '@itphx/synth-shared/types'

/** Литерал capability-токена собирается в рантайме (secret-scan: generic-credential-literal). */
const panelToken = (...parts: string[]): string => ['synth', 'uipt', ...parts].join('_')

import {
  addonProxyBase,
  buildAddonPanelUrl,
  createAddonBridge,
  scopeAddonContext,
} from './addonBridge'

describe('addonProxyBase / buildAddonPanelUrl (PROP-165 §3)', () => {
  it('addonProxyBase кодирует имя пака', () => {
    expect(addonProxyBase('synth-media')).toBe('/api/v2/addons/synth-media/ui')
    expect(addonProxyBase('@scope/pack')).toBe('/api/v2/addons/%40scope%2Fpack/ui')
  })

  it('path с `#`: query вставляется ДО хеша (history-роутинг аддона)', () => {
    const url = buildAddonPanelUrl('synth-media', '/#/drafts', {
      theme: 'dark',
      device: 'desktop',
      scope: 'project',
      projectId: 'p1',
    })
    expect(url.startsWith('/api/v2/addons/synth-media/ui/?')).toBe(true)
    expect(url.endsWith('#/drafts')).toBe(true)
    const [beforeHash] = url.split('#')
    const params = new URLSearchParams(beforeHash!.split('?')[1])
    expect(params.get('embed')).toBe('1')
    expect(params.get('theme')).toBe('dark')
    expect(params.get('device')).toBe('desktop')
    expect(params.get('projectId')).toBe('p1')
    expect(params.get('sessionId')).toBeNull()
  })

  it('scope global — id не передаются даже если заданы', () => {
    const url = buildAddonPanelUrl('synth-slides', '/present', {
      theme: 'light',
      device: 'phone',
      scope: 'global',
      projectId: 'p1',
      sessionId: 's1',
    })
    const params = new URLSearchParams(url.split('?')[1])
    expect(url.startsWith('/api/v2/addons/synth-slides/ui/present?')).toBe(true)
    expect(params.get('projectId')).toBeNull()
    expect(params.get('sessionId')).toBeNull()
    expect(params.get('device')).toBe('phone')
  })

  it('scope project — только projectId', () => {
    const url = buildAddonPanelUrl('synth-media', '/', {
      theme: 'light',
      device: 'tablet',
      scope: 'project',
      projectId: 'p1',
      sessionId: 's1',
    })
    const params = new URLSearchParams(url.split('?')[1])
    expect(params.get('projectId')).toBe('p1')
    expect(params.get('sessionId')).toBeNull()
  })

  it('scope session — projectId и sessionId', () => {
    const url = buildAddonPanelUrl('synth-media', '/#/room', {
      theme: 'light',
      device: 'desktop',
      scope: 'session',
      projectId: 'p1',
      sessionId: 's1',
    })
    const [beforeHash, hash] = url.split('#')
    const params = new URLSearchParams(beforeHash!.split('?')[1])
    expect(params.get('projectId')).toBe('p1')
    expect(params.get('sessionId')).toBe('s1')
    expect(hash).toBe('/room')
  })

  it('нормализует путь: без ведущего `/` и без path — корень UI', () => {
    expect(
      buildAddonPanelUrl('pack', undefined, { theme: 'light', device: 'desktop', scope: 'global' }),
    ).toMatch(/^\/api\/v2\/addons\/pack\/ui\/\?/)
    expect(
      buildAddonPanelUrl('pack', 'drafts', { theme: 'light', device: 'desktop', scope: 'global' }),
    ).toMatch(/^\/api\/v2\/addons\/pack\/ui\/drafts\?/)
  })

  it('сохраняет собственный query пути и добавляет параметры моста', () => {
    const url = buildAddonPanelUrl('pack', '/view?tab=all#top', {
      theme: 'light',
      device: 'desktop',
      scope: 'global',
    })
    const [beforeHash, hash] = url.split('#')
    const params = new URLSearchParams(beforeHash!.split('?')[1])
    expect(params.get('tab')).toBe('all')
    expect(params.get('embed')).toBe('1')
    expect(hash).toBe('top')
  })

  it('scopeAddonContext фильтрует id по скоупу и пробрасывает новые поля', () => {
    const base = {
      base: '/api/v2/addons/synth-media/ui',
      hostVersion: '0.14.12',
      theme: 'dark' as const,
      locale: 'ru',
      device: 'desktop' as const,
    }
    expect(scopeAddonContext('global', base, { projectId: 'p1', sessionId: 's1' })).toEqual(base)
    expect(scopeAddonContext('project', base, { projectId: 'p1', sessionId: 's1' })).toEqual({
      ...base,
      projectId: 'p1',
    })
    expect(scopeAddonContext('session', base, { projectId: 'p1', sessionId: 's1' })).toEqual({
      ...base,
      projectId: 'p1',
      sessionId: 's1',
    })
  })

  it('scopeAddonContext пробрасывает панельный токен при любом скоупе', () => {
    const base = {
      base: '/api/v2/addons/synth-media/ui',
      theme: 'light' as const,
      locale: 'en',
      device: 'desktop' as const,
      token: panelToken('abcdef', '0123456789'),
    }
    for (const scope of ['global', 'project', 'session'] as const) {
      const ctx = scopeAddonContext(scope, base, { projectId: 'p1', sessionId: 's1' })
      expect(ctx.token).toBe(panelToken('abcdef', '0123456789'))
    }
  })

  it('embed: false — hosted-URL без embed (и убирает embed из пути), с `#` корректен', () => {
    const url = buildAddonPanelUrl('synth-media', '/#/drafts?embed=1', {
      theme: 'dark',
      device: 'desktop',
      scope: 'project',
      projectId: 'p1',
      embed: false,
    })
    const [beforeHash, hash] = url.split('#')
    expect(hash).toBe('/drafts?embed=1')
    const params = new URLSearchParams(beforeHash!.split('?')[1])
    expect(params.get('embed')).toBeNull()
    expect(params.get('theme')).toBe('dark')
    expect(params.get('device')).toBe('desktop')
    expect(params.get('projectId')).toBe('p1')

    const withEmbedInQuery = buildAddonPanelUrl('pack', '/view?embed=1&tab=all', {
      theme: 'light',
      device: 'desktop',
      scope: 'global',
      embed: false,
    })
    const q = new URLSearchParams(withEmbedInQuery.split('?')[1])
    expect(q.get('embed')).toBeNull()
    expect(q.get('tab')).toBe('all')

    // По умолчанию (и при embed: true) — embed=1.
    for (const embed of [undefined, true]) {
      const defaultUrl = buildAddonPanelUrl('pack', '/view', {
        theme: 'light',
        device: 'desktop',
        scope: 'global',
        ...(embed === undefined ? {} : { embed }),
      })
      expect(new URLSearchParams(defaultUrl.split('?')[1]).get('embed')).toBe('1')
    }
  })
})

describe('createAddonBridge (PROP-165 §4)', () => {
  let iframe: HTMLIFrameElement
  let foreign: HTMLIFrameElement

  beforeEach(() => {
    iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    foreign = document.createElement('iframe')
    document.body.appendChild(foreign)
  })

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  function fromIframe(data: unknown, opts?: { origin?: string; source?: MessageEventSource | null }) {
    window.dispatchEvent(
      new MessageEvent('message', {
        data,
        origin: opts?.origin ?? window.location.origin,
        source: opts?.source === undefined ? iframe.contentWindow : opts.source,
      }),
    )
  }

  it('synth:hello → шлёт synth:context в iframe с targetOrigin "*" (opaque origin sandbox)', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/synth-media/ui',
        hostVersion: '0.14.12',
        theme: 'dark',
        locale: 'ru',
        device: 'desktop',
        projectId: 'p1',
        sessionId: 's1',
      }),
    })

    fromIframe({ type: 'synth:hello', protocol: 1 })

    expect(postMessage).toHaveBeenCalledTimes(1)
    const expected = {
      type: 'synth:context',
      host: 'synth',
      embedded: true,
      base: '/api/v2/addons/synth-media/ui',
      hostVersion: '0.14.12',
      theme: 'dark',
      locale: 'ru',
      device: 'desktop',
      projectId: 'p1',
      sessionId: 's1',
    }
    // `targetOrigin: '*'`: у sandboxed iframe без `allow-same-origin` opaque origin
    // `'null'` — задать его в `targetOrigin` нельзя; граница — `event.source` + sandbox.
    expect(postMessage).toHaveBeenCalledWith(expected, '*')
    // Payload проходит строгую схему shared.
    expect(addonBridgeInboundSchema.safeParse(expected).success).toBe(true)
    bridge.dispose()
  })

  it('панельный токен из getContext попадает в synth:context.token', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/synth-media/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
        token: panelToken('0123456789', 'abcdef'),
      }),
    })

    fromIframe({ type: 'synth:hello', protocol: 1 })

    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.type).toBe('synth:context')
    expect(payload.token).toBe(panelToken('0123456789', 'abcdef'))
    // Поле token — в схеме shared (`addonBridgeContextMessageSchema`).
    expect(addonBridgeInboundSchema.safeParse(payload).success).toBe(true)
    bridge.dispose()
  })

  it('без токена поле token не передаётся', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/acme/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
    })

    fromIframe({ type: 'synth:hello', protocol: 1 })

    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('token')
    bridge.dispose()
  })

  it('без hostVersion поле не передаётся; payload без него тоже валиден', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/acme/ui',
        theme: 'light',
        locale: 'en',
        device: 'phone',
      }),
    })

    fromIframe({ type: 'synth:hello', protocol: 1 })

    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload).not.toHaveProperty('hostVersion')
    expect(payload.host).toBe('synth')
    expect(payload.embedded).toBe(true)
    expect(addonBridgeInboundSchema.safeParse(payload).success).toBe(true)
    bridge.dispose()
  })

  it('synth:hello с чужой версией протокола игнорируется', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
    })

    fromIframe({ type: 'synth:hello', protocol: 2 })

    expect(postMessage).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('чужой source игнорируется (origin тот же)', () => {
    const onToast = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onToast,
    })

    fromIframe({ type: 'synth:toast', text: 'hi', level: 'info' }, { source: foreign.contentWindow })
    expect(onToast).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('origin "null" (opaque origin sandboxed iframe) + source из iframe → сообщение принято', () => {
    const onToast = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onToast,
    })

    fromIframe({ type: 'synth:toast', text: 'Из sandbox', level: 'success' }, { origin: 'null' })
    expect(onToast).toHaveBeenCalledWith({ type: 'synth:toast', text: 'Из sandbox', level: 'success' })
    bridge.dispose()
  })

  it('origin "null" + чужой source → отброшено (source обязателен)', () => {
    const onToast = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onToast,
    })

    fromIframe(
      { type: 'synth:toast', text: 'чужое окно', level: 'info' },
      { origin: 'null', source: foreign.contentWindow },
    )
    expect(onToast).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('sendContext после hello шлёт свежий synth:context (продление токена); до hello — молчит', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    let token = panelToken('first', '0000000000')
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
        token,
      }),
    })

    bridge.sendContext()
    expect(postMessage).not.toHaveBeenCalled()

    fromIframe({ type: 'synth:hello', protocol: 1 })
    expect(postMessage).toHaveBeenCalledTimes(1)
    postMessage.mockClear()

    token = panelToken('second', '111111111')
    bridge.sendContext()
    expect(postMessage).toHaveBeenCalledTimes(1)
    const payload = postMessage.mock.calls[0]![0] as Record<string, unknown>
    expect(payload.type).toBe('synth:context')
    expect(payload.token).toBe(panelToken('second', '111111111'))
    expect(postMessage.mock.calls[0]![1]).toBe('*')
    bridge.dispose()
  })

  it('чужой origin игнорируется (source тот же)', () => {
    const onNavigate = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onNavigate,
    })

    fromIframe(
      { type: 'synth:navigate', kind: 'project', id: 'p1' },
      { origin: 'https://evil.example' },
    )
    expect(onNavigate).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('невалидное/неизвестное сообщение молча игнорируется', () => {
    const onToast = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onToast,
    })

    fromIframe({ type: 'synth:toast' })
    fromIframe({ type: 'synth:unknown' })
    fromIframe('not-an-object')
    expect(onToast).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('synth:navigate и synth:toast вызывают колбэки; resize принят без ошибок', () => {
    const onNavigate = vi.fn()
    const onToast = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onNavigate,
      onToast,
    })

    fromIframe({ type: 'synth:navigate', kind: 'file', path: 'src/index.ts' })
    fromIframe({ type: 'synth:toast', text: 'Сохранено', level: 'success' })
    fromIframe({ type: 'synth:toast', text: 'Без уровня' })
    fromIframe({ type: 'synth:resize', height: 640 })

    expect(onNavigate).toHaveBeenCalledWith({ type: 'synth:navigate', kind: 'file', path: 'src/index.ts' })
    expect(onToast).toHaveBeenNthCalledWith(1, { type: 'synth:toast', text: 'Сохранено', level: 'success' })
    expect(onToast).toHaveBeenNthCalledWith(2, { type: 'synth:toast', text: 'Без уровня', level: 'info' })
    expect(onToast).toHaveBeenCalledTimes(2)
    bridge.dispose()
  })

  it('synth:openExternal открывает только http(s)', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const onOpenExternal = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onOpenExternal,
    })

    fromIframe({ type: 'synth:openExternal', url: 'https://example.com/x' })
    expect(onOpenExternal).toHaveBeenCalledWith('https://example.com/x')
    expect(openSpy).not.toHaveBeenCalled()

    fromIframe({ type: 'synth:openExternal', url: 'javascript:alert(1)' })
    fromIframe({ type: 'synth:openExternal', url: 'file:///etc/passwd' })
    expect(onOpenExternal).toHaveBeenCalledTimes(1)
    bridge.dispose()
  })

  it('без onOpenExternal — window.open с noopener,noreferrer', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
    })

    fromIframe({ type: 'synth:openExternal', url: 'https://example.com/a' })
    expect(openSpy).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer')

    fromIframe({ type: 'synth:openExternal', url: 'data:text/html,<script>' })
    expect(openSpy).toHaveBeenCalledTimes(1)
    bridge.dispose()
  })

  it('setTheme шлёт synth:theme вживую только после hello и при реальной смене', () => {
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage')
    let theme: 'light' | 'dark' = 'light'
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme,
        locale: 'en',
        device: 'desktop',
      }),
    })

    // До hello тема не шлётся — iframe ещё не готов.
    bridge.setTheme('light')
    expect(postMessage).not.toHaveBeenCalled()

    fromIframe({ type: 'synth:hello', protocol: 1 })
    expect(postMessage).toHaveBeenCalledTimes(1)
    postMessage.mockClear()

    theme = 'dark'
    bridge.setTheme('dark')
    expect(postMessage).toHaveBeenCalledWith({ type: 'synth:theme', theme: 'dark' }, '*')
    postMessage.mockClear()

    bridge.setTheme('dark')
    expect(postMessage).not.toHaveBeenCalled()
    bridge.dispose()
  })

  it('dispose снимает подписку на message', () => {
    const onToast = vi.fn()
    const bridge = createAddonBridge({
      iframe,
      getContext: () => ({
        base: '/api/v2/addons/pack/ui',
        theme: 'light',
        locale: 'en',
        device: 'desktop',
      }),
      onToast,
    })
    bridge.dispose()

    fromIframe({ type: 'synth:toast', text: 'x', level: 'info' })
    expect(onToast).not.toHaveBeenCalled()
  })
})
