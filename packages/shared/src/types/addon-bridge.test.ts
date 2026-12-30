import { describe, it, expect } from 'vitest';
import {
  ADDON_BRIDGE_PROTOCOL,
  addonBridgeMessageSchema,
  addonBridgeOutboundSchema,
  addonBridgeInboundSchema,
  addonBridgeOpenExternalMessageSchema,
  isHttpUrl,
} from './addon-bridge.js';

describe('PROP-165 §4: протокол моста postMessage Synth ↔ iframe аддона', () => {
  it('synth:hello — protocol', () => {
    const parsed = addonBridgeOutboundSchema.safeParse({ type: 'synth:hello', protocol: 1 });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.type).toBe('synth:hello');
    expect(ADDON_BRIDGE_PROTOCOL).toBe(1);
  });

  it('synth:context — родитель → iframe (хост/встроенность/base/тема/локаль/устройство/контекст)', () => {
    const parsed = addonBridgeInboundSchema.safeParse({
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
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'synth:context') {
      expect(parsed.data.host).toBe('synth');
      expect(parsed.data.embedded).toBe(true);
      expect(parsed.data.base).toBe('/api/v2/addons/synth-media/ui');
      expect(parsed.data.hostVersion).toBe('0.14.12');
    }
  });

  it('synth:context — hostVersion опционален; без host/embedded/base невалиден', () => {
    const minimal = {
      type: 'synth:context',
      host: 'synth',
      embedded: true,
      base: '/api/v2/addons/pack/ui',
      theme: 'light',
      locale: 'en',
      device: 'desktop',
    };
    expect(addonBridgeMessageSchema.safeParse(minimal).success).toBe(true);
    expect(addonBridgeInboundSchema.safeParse(minimal).success).toBe(true);
    for (const field of ['host', 'embedded', 'base'] as const) {
      const { [field]: _omitted, ...rest } = minimal;
      expect(addonBridgeInboundSchema.safeParse(rest).success).toBe(false);
      expect(addonBridgeMessageSchema.safeParse(rest).success).toBe(false);
    }
    // Неверные значения констант — невалидно.
    expect(addonBridgeInboundSchema.safeParse({ ...minimal, host: 'other' }).success).toBe(false);
    expect(addonBridgeInboundSchema.safeParse({ ...minimal, embedded: false }).success).toBe(false);
  });

  it('synth:context — base с хвостовым `/` или без ведущего `/` невалиден', () => {
    const base = {
      type: 'synth:context',
      host: 'synth',
      embedded: true,
      base: '/api/v2/addons/pack/ui',
      theme: 'light',
      locale: 'en',
      device: 'desktop',
    };
    for (const bad of ['/api/v2/addons/pack/ui/', 'api/v2/addons/pack/ui', '/', '', 'x']) {
      expect(addonBridgeInboundSchema.safeParse({ ...base, base: bad }).success).toBe(false);
      expect(addonBridgeMessageSchema.safeParse({ ...base, base: bad }).success).toBe(false);
    }
  });

  it('synth:context — token (capability-токен панели) опционален и ограничен по длине', () => {
    const base = {
      type: 'synth:context',
      host: 'synth',
      embedded: true,
      base: '/api/v2/addons/pack/ui',
      theme: 'light',
      locale: 'en',
      device: 'desktop',
    };
    const token = `synth_uipt_${'a'.repeat(32)}`;
    const ok = addonBridgeInboundSchema.safeParse({ ...base, token });
    expect(ok.success).toBe(true);
    if (ok.success && ok.data.type === 'synth:context') expect(ok.data.token).toBe(token);
    expect(addonBridgeMessageSchema.safeParse({ ...base, token }).success).toBe(true);
    // Без токена — валидно (протокол 1 обратно совместим).
    expect(addonBridgeInboundSchema.safeParse(base).success).toBe(true);
    for (const bad of ['short', 'a'.repeat(15), 'a'.repeat(257), 123, null]) {
      expect(addonBridgeInboundSchema.safeParse({ ...base, token: bad }).success).toBe(false);
    }
  });

  it('synth:theme — смена темы вживую', () => {
    expect(addonBridgeInboundSchema.safeParse({ type: 'synth:theme', theme: 'light' }).success).toBe(
      true,
    );
    expect(addonBridgeInboundSchema.safeParse({ type: 'synth:theme', theme: 'neon' }).success).toBe(
      false,
    );
  });

  it('synth:navigate — вид и параметры', () => {
    expect(
      addonBridgeOutboundSchema.safeParse({ type: 'synth:navigate', kind: 'session', id: 's1' })
        .success,
    ).toBe(true);
    expect(
      addonBridgeOutboundSchema.safeParse({ type: 'synth:navigate', kind: 'file', path: 'a.ts' })
        .success,
    ).toBe(true);
    expect(
      addonBridgeOutboundSchema.safeParse({ type: 'synth:navigate', kind: 'unknown' }).success,
    ).toBe(false);
  });

  it('synth:toast — текст + уровень по умолчанию info', () => {
    const parsed = addonBridgeOutboundSchema.safeParse({ type: 'synth:toast', text: 'Готово' });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'synth:toast') {
      expect(parsed.data.level).toBe('info');
    }
    expect(
      addonBridgeOutboundSchema.safeParse({ type: 'synth:toast', text: '' }).success,
    ).toBe(false);
  });

  it('synth:resize — неотрицательная высота', () => {
    expect(addonBridgeOutboundSchema.safeParse({ type: 'synth:resize', height: 400 }).success).toBe(
      true,
    );
    expect(
      addonBridgeOutboundSchema.safeParse({ type: 'synth:resize', height: -1 }).success,
    ).toBe(false);
  });

  it('synth:openExternal — только http(s)', () => {
    expect(
      addonBridgeOpenExternalMessageSchema.safeParse({
        type: 'synth:openExternal',
        url: 'https://docs.synth.itphx.ru/',
      }).success,
    ).toBe(true);
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<b>', '']) {
      expect(
        addonBridgeOpenExternalMessageSchema.safeParse({ type: 'synth:openExternal', url }).success,
      ).toBe(false);
      expect(isHttpUrl(url)).toBe(false);
    }
  });

  it('неизвестный тип и лишние поля отбрасываются', () => {
    expect(addonBridgeMessageSchema.safeParse({ type: 'synth:unknown' }).success).toBe(false);
    expect(
      addonBridgeOutboundSchema.safeParse({
        type: 'synth:hello',
        protocol: 1,
        extra: 'nope',
      }).success,
    ).toBe(false);
  });
});
