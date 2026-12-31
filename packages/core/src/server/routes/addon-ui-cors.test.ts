/**
 * PROP-165 §3: отложенная аутентификация глобального fail-closed гейта —
 * только на путях прокси UI-панелей аддонов (`isAddonUiDeferredAuthRequest`).
 */
import { describe, expect, it } from 'vitest';
import { isAddonUiDeferredAuthRequest, isAddonUiProxyPath } from './addon-ui-cors.js';

const PROXY = '/api/v2/addons/synth-slides/ui/app/index.html';

describe('isAddonUiProxyPath', () => {
  it('распознаёт прокси и не трогает соседние пути', () => {
    expect(isAddonUiProxyPath(PROXY)).toBe(true);
    expect(isAddonUiProxyPath('/api/v2/addons/synth-slides/ui')).toBe(true);
    expect(isAddonUiProxyPath('/api/v2/addons/synth-slides/ui-session')).toBe(false);
    expect(isAddonUiProxyPath('/api/v2/addons/ui-catalog')).toBe(false);
    expect(isAddonUiProxyPath('/api/v2/sessions/abc')).toBe(false);
  });
});

describe('isAddonUiDeferredAuthRequest — глобальный гейт не ослабляется', () => {
  it('OPTIONS вне прокси-пути — НЕ откладывается (даже с Origin: null)', () => {
    expect(isAddonUiDeferredAuthRequest('OPTIONS', '/api/v2/sessions/abc', undefined, 'null')).toBe(
      false,
    );
    expect(isAddonUiDeferredAuthRequest('OPTIONS', '/api/v2/packs', undefined, 'null')).toBe(false);
    expect(isAddonUiDeferredAuthRequest('OPTIONS', '/api/v2/addons/ui-catalog', undefined, undefined)).toBe(
      false,
    );
  });

  it('OPTIONS на прокси-пути — только от sandboxed-iframe (Origin: null)', () => {
    expect(isAddonUiDeferredAuthRequest('OPTIONS', PROXY, undefined, 'null')).toBe(true);
    expect(isAddonUiDeferredAuthRequest('OPTIONS', PROXY, undefined, 'https://evil.example')).toBe(
      false,
    );
    expect(isAddonUiDeferredAuthRequest('OPTIONS', PROXY, undefined, undefined)).toBe(false);
  });

  it('прокси-путь: Origin: null или панельный токен — откладывается', () => {
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, 'null')).toBe(true);
    expect(
      isAddonUiDeferredAuthRequest('POST', PROXY, 'Bearer synth_uipt_abc123', undefined),
    ).toBe(true);
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, undefined)).toBe(false);
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, 'Bearer обычный-ключ', undefined)).toBe(
      false,
    );
  });

  it('панельный токен вне прокси-пути не открывает глобальный гейт', () => {
    expect(
      isAddonUiDeferredAuthRequest('GET', '/api/v2/sessions', 'Bearer synth_uipt_abc123', undefined),
    ).toBe(false);
    expect(isAddonUiDeferredAuthRequest('GET', '/api/v2/secrets', undefined, 'null')).toBe(false);
  });

  it('панельная cookie — только GET/HEAD на прокси-пути', () => {
    const cookie = 'user_session=ok; synth_addon_ui=synth_uipt_abc123';
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, undefined, cookie)).toBe(true);
    expect(isAddonUiDeferredAuthRequest('HEAD', PROXY, undefined, undefined, cookie)).toBe(true);
    expect(isAddonUiDeferredAuthRequest('get', PROXY, undefined, undefined, cookie)).toBe(true);
    // Мутации cookie не открывают отложенный гейт.
    expect(isAddonUiDeferredAuthRequest('POST', PROXY, undefined, undefined, cookie)).toBe(false);
    expect(isAddonUiDeferredAuthRequest('PUT', PROXY, undefined, undefined, cookie)).toBe(false);
    expect(isAddonUiDeferredAuthRequest('PATCH', PROXY, undefined, undefined, cookie)).toBe(false);
    expect(isAddonUiDeferredAuthRequest('DELETE', PROXY, undefined, undefined, cookie)).toBe(
      false,
    );
    // Без cookie — как раньше.
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, undefined)).toBe(false);
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, undefined, '')).toBe(false);
    expect(
      isAddonUiDeferredAuthRequest('GET', PROXY, undefined, undefined, 'other=1'),
    ).toBe(false);
  });

  it('панельная cookie + явный чужой Origin — гейт НЕ откладывается (CSRF): только без Origin или Origin: null', () => {
    const cookie = 'user_session=ok; synth_addon_ui=synth_uipt_abc123';
    expect(
      isAddonUiDeferredAuthRequest('GET', PROXY, undefined, 'https://evil.example', cookie),
    ).toBe(false);
    expect(
      isAddonUiDeferredAuthRequest('HEAD', PROXY, undefined, 'https://evil.example', cookie),
    ).toBe(false);
    // Без Origin / пустой / null — откладывается (навигации и подзапросы iframe).
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, undefined, cookie)).toBe(true);
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, '', cookie)).toBe(true);
    expect(isAddonUiDeferredAuthRequest('GET', PROXY, undefined, 'null', cookie)).toBe(true);
    // Bearer панельного токена от Origin не зависит (не cookie — CSRF не применим).
    expect(
      isAddonUiDeferredAuthRequest('GET', PROXY, 'Bearer synth_uipt_abc123', 'https://evil.example'),
    ).toBe(true);
  });

  it('панельная cookie вне прокси-пути глобальный гейт не открывает', () => {
    const cookie = 'synth_addon_ui=synth_uipt_abc123';
    expect(isAddonUiDeferredAuthRequest('GET', '/api/v2/sessions', undefined, undefined, cookie)).toBe(
      false,
    );
    expect(
      isAddonUiDeferredAuthRequest('GET', '/api/v2/addons/ui-catalog', undefined, undefined, cookie),
    ).toBe(false);
    expect(
      isAddonUiDeferredAuthRequest(
        'GET',
        '/api/v2/addons/synth-slides/ui-session',
        undefined,
        undefined,
        cookie,
      ),
    ).toBe(false);
    // OPTIONS по-прежнему только Origin: null (cookie не влияет).
    expect(isAddonUiDeferredAuthRequest('OPTIONS', PROXY, undefined, 'https://evil', cookie)).toBe(
      false,
    );
    expect(isAddonUiDeferredAuthRequest('OPTIONS', PROXY, undefined, 'null', cookie)).toBe(true);
  });
});
