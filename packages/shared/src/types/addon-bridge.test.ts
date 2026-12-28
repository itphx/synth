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

  it('synth:context — родитель → iframe (тема/локаль/устройство/контекст)', () => {
    const parsed = addonBridgeInboundSchema.safeParse({
      type: 'synth:context',
      theme: 'dark',
      locale: 'ru',
      device: 'desktop',
      projectId: 'p1',
      sessionId: 's1',
    });
    expect(parsed.success).toBe(true);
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
