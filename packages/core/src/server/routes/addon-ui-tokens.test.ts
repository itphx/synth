import { describe, it, expect } from 'vitest';
import {
  ADDON_UI_COOKIE_NAME,
  ADDON_UI_TOKEN_MAX_ENTRIES,
  ADDON_UI_TOKEN_PREFIX,
  ADDON_UI_TOKEN_TTL_SECONDS,
  addonUiTokenUser,
  buildAddonUiCookiePath,
  createAddonUiTokenStore,
  hasAddonUiPanelToken,
  parseAddonUiCookie,
  resolveAddonUiTokenTtlSeconds,
  serializeAddonUiCookie,
} from './addon-ui-tokens.js';

/**
 * PROP-165 §3: in-memory хранилище панельных токенов (`synth_uipt_…`) для
 * sandboxed-iframe панели аддона — выдача, привязка к паку, TTL и предел размера.
 */
describe('createAddonUiTokenStore — панельные токены UI-панели аддона', () => {
  it('константы контракта: префикс, TTL 3600 с, предел 5000 записей', () => {
    expect(ADDON_UI_TOKEN_PREFIX).toBe('synth_uipt_');
    expect(ADDON_UI_TOKEN_TTL_SECONDS).toBe(3600);
    expect(ADDON_UI_TOKEN_MAX_ENTRIES).toBe(5000);
  });

  it('issue → токен с префиксом, expiresAt = now + TTL; resolve возвращает запись пака', () => {
    const nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = createAddonUiTokenStore({ now: () => nowMs });
    const issued = store.issue({
      packName: 'synth-media',
      userId: 'u1',
      username: 'developer',
      roles: ['USER', 'LEAD'],
    });
    expect(issued.token.startsWith('synth_uipt_')).toBe(true);
    // 32 случайных байта base64url (без padding) — не короче 43 символов.
    expect(issued.token.length).toBeGreaterThanOrEqual(ADDON_UI_TOKEN_PREFIX.length + 43);
    expect(issued.expiresAt).toBe('2026-01-01T01:00:00.000Z');

    const record = store.resolve(issued.token, 'synth-media');
    expect(record).toMatchObject({
      packName: 'synth-media',
      userId: 'u1',
      username: 'developer',
      roles: ['USER', 'LEAD'],
      expiresAt: issued.expiresAt,
    });
    expect(store.size()).toBe(1);
  });

  it('resolve: чужой пак, неизвестный токен и не-панельный префикс → null', () => {
    const store = createAddonUiTokenStore();
    const issued = store.issue({ packName: 'synth-media', userId: 'u1' });
    expect(store.resolve(issued.token, 'synth-slides')).toBeNull();
    expect(store.resolve('synth_uipt_unknown', 'synth-media')).toBeNull();
    expect(store.resolve(`Bearer ${issued.token}`, 'synth-media')).toBeNull();
    expect(store.resolve('synth_svc_abc', 'synth-media')).toBeNull();
  });

  it('истёкший токен → null и вычищается из хранилища (на проверке и создании)', () => {
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const store = createAddonUiTokenStore({ now: () => nowMs, ttlSeconds: 60 });
    const first = store.issue({ packName: 'synth-media', userId: 'u1' });
    expect(store.resolve(first.token, 'synth-media')).not.toBeNull();
    // Ровно на границе TTL — уже истёк.
    nowMs += 60_000;
    expect(store.resolve(first.token, 'synth-media')).toBeNull();
    expect(store.size()).toBe(0);

    const second = store.issue({ packName: 'synth-media', userId: 'u1' });
    nowMs += 60_000;
    // Чистка истёкших при создании нового токена.
    const third = store.issue({ packName: 'synth-media', userId: 'u1' });
    expect(store.size()).toBe(1);
    expect(store.resolve(second.token, 'synth-media')).toBeNull();
    expect(store.resolve(third.token, 'synth-media')).not.toBeNull();
  });

  it('предел записей: самые старые вытесняются', () => {
    const store = createAddonUiTokenStore({ maxEntries: 2 });
    const a = store.issue({ packName: 'p', userId: 'u1' });
    const b = store.issue({ packName: 'p', userId: 'u1' });
    const c = store.issue({ packName: 'p', userId: 'u1' });
    expect(store.size()).toBe(2);
    expect(store.resolve(a.token, 'p')).toBeNull();
    expect(store.resolve(b.token, 'p')).not.toBeNull();
    expect(store.resolve(c.token, 'p')).not.toBeNull();
  });

  it('hasAddonUiPanelToken: только Bearer с префиксом synth_uipt_', () => {
    expect(hasAddonUiPanelToken(`Bearer ${ADDON_UI_TOKEN_PREFIX}abc`)).toBe(true);
    expect(hasAddonUiPanelToken(`bearer ${ADDON_UI_TOKEN_PREFIX}abc`)).toBe(true);
    expect(hasAddonUiPanelToken('Bearer synth_svc_abc')).toBe(false);
    expect(hasAddonUiPanelToken(`Bearer  ${ADDON_UI_TOKEN_PREFIX}abc extra`)).toBe(false);
    expect(hasAddonUiPanelToken(undefined)).toBe(false);
    expect(hasAddonUiPanelToken('')).toBe(false);
  });

  it('панельная cookie: имя, Path пака, Set-Cookie с HttpOnly/SameSite=None/Secure/Partitioned и Max-Age', () => {
    expect(ADDON_UI_COOKIE_NAME).toBe('synth_addon_ui');
    expect(buildAddonUiCookiePath('synth-media')).toBe('/api/v2/addons/synth-media/ui');
    expect(buildAddonUiCookiePath('a/b c')).toBe('/api/v2/addons/a%2Fb%20c/ui');
    const cookie = serializeAddonUiCookie('synth-media', `${ADDON_UI_TOKEN_PREFIX}abc`, 3600);
    expect(cookie).toBe(
      `synth_addon_ui=${ADDON_UI_TOKEN_PREFIX}abc; Path=/api/v2/addons/synth-media/ui; ` +
        'Max-Age=3600; HttpOnly; SameSite=None; Secure; Partitioned',
    );
    // CHIPS (Partitioned) — рядом с SameSite=None; Secure: иначе кука уходила бы
    // в кросс-сайтовых запросах с чужих страниц (blind CSRF).
    expect(cookie).toContain('; Partitioned');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=None');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('Max-Age=3600');
    expect(cookie).toContain('Path=/api/v2/addons/synth-media/ui');
  });

  it('parseAddonUiCookie: только значение synth_addon_ui с префиксом, первое совпадение', () => {
    expect(
      parseAddonUiCookie(
        `user_session=ok; synth_addon_ui=${ADDON_UI_TOKEN_PREFIX}abc; other=1`,
      ),
    ).toBe(`${ADDON_UI_TOKEN_PREFIX}abc`);
    expect(
      parseAddonUiCookie(
        `synth_addon_ui=${ADDON_UI_TOKEN_PREFIX}first; synth_addon_ui=${ADDON_UI_TOKEN_PREFIX}second`,
      ),
    ).toBe(`${ADDON_UI_TOKEN_PREFIX}first`);
    expect(parseAddonUiCookie('synth_addon_ui=plain-token')).toBeNull();
    expect(parseAddonUiCookie('synth_addon_ui=')).toBeNull();
    expect(parseAddonUiCookie('other=1')).toBeNull();
    expect(parseAddonUiCookie(undefined)).toBeNull();
    expect(parseAddonUiCookie('')).toBeNull();
  });

  it('addonUiTokenUser и resolveAddonUiTokenTtlSeconds: контекст пользователя и дефолт TTL', () => {
    expect(
      addonUiTokenUser({
        packName: 'p',
        userId: 'u1',
        roles: ['USER'],
        expiresAt: '2026-01-01T01:00:00.000Z',
      }),
    ).toEqual({
      id: 'u1',
      roles: ['USER'],
    });
    expect(
      addonUiTokenUser({
        packName: 'p',
        userId: 'u1',
        username: 'developer',
        roles: ['USER', 'LEAD'],
        expiresAt: '2026-01-01T01:00:00.000Z',
      }),
    ).toEqual({ id: 'u1', username: 'developer', roles: ['USER', 'LEAD'] });
    expect(resolveAddonUiTokenTtlSeconds(undefined)).toBe(ADDON_UI_TOKEN_TTL_SECONDS);
    expect(resolveAddonUiTokenTtlSeconds(0)).toBe(ADDON_UI_TOKEN_TTL_SECONDS);
    expect(resolveAddonUiTokenTtlSeconds(120)).toBe(120);
  });
});
