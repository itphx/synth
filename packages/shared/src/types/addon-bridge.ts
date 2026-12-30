/**
 * PROP-165 §4: мост `postMessage` между окном Synth и iframe UI-панели аддона
 * (`addon-panel`) — протокол версии 1.
 *
 * Здесь только **контракт** (типы + zod-схемы); сам мост — в UI
 * (`packages/ui/src/lib/addonBridge.ts`). Модуль browser-safe (zod, без node:*).
 *
 * Формат сообщения — плоский объект с дискриминатором `type`:
 *
 * | Сообщение            | Направление    | Поля                                         |
 * |----------------------|----------------|----------------------------------------------|
 * | `synth:hello`        | iframe → parent| `{ protocol }` — готов                       |
 * | `synth:context`      | parent → iframe| `{ host, embedded, base, hostVersion?, theme, locale, device, projectId?, sessionId?, token? }` |
 * | `synth:theme`        | parent → iframe| `{ theme }` — смена темы вживую             |
 * | `synth:navigate`     | iframe → parent| `{ kind, id?, path? }` — навигация Synth     |
 * | `synth:toast`        | iframe → parent| `{ text, level }`                            |
 * | `synth:resize`       | iframe → parent| `{ height }`                                 |
 * | `synth:openExternal` | iframe → parent| `{ url }` — только http(s)                  |
 *
 * Проверка на стороне Synth: `event.source === iframe.contentWindow`,
 * `event.origin === window.location.origin` (при прокси origin совпадает с
 * Synth — проверка `source` обязательна), версия протокола и zod-схема.
 *
 * `token?` — capability-токен панели (`synth_uipt_…`, выдаёт
 * `POST /api/v2/addons/:name/ui-session`): нужен sandboxed-iframe
 * (`Origin: null`, без cookie) для запросов к прокси UI-панели. Протокол — 1.
 */
import { z } from 'zod';

/** Версия протокола моста (поле `protocol` сообщения `synth:hello`). */
export const ADDON_BRIDGE_PROTOCOL = 1;

/** Тема, которую Synth сообщает панели (разрешённый вариант темы). */
export const ADDON_BRIDGE_THEMES = ['light', 'dark'] as const;
export type AddonBridgeTheme = (typeof ADDON_BRIDGE_THEMES)[number];
export const addonBridgeThemeSchema = z.enum(ADDON_BRIDGE_THEMES);

/** Тип устройства (совпадает с `DeviceType` UI: `phone`/`tablet`/`desktop`). */
export const ADDON_BRIDGE_DEVICES = ['phone', 'tablet', 'desktop'] as const;
export type AddonBridgeDevice = (typeof ADDON_BRIDGE_DEVICES)[number];
export const addonBridgeDeviceSchema = z.enum(ADDON_BRIDGE_DEVICES);

/** Тип тоста (`synth:toast`). */
export const ADDON_BRIDGE_TOAST_TYPES = ['info', 'success', 'warning', 'error'] as const;
export type AddonBridgeToastType = (typeof ADDON_BRIDGE_TOAST_TYPES)[number];
export const addonBridgeToastTypeSchema = z.enum(ADDON_BRIDGE_TOAST_TYPES);

/** Вид навигации (`synth:navigate.kind`). */
export const ADDON_BRIDGE_NAVIGATE_KINDS = ['session', 'file', 'tab', 'project'] as const;
export type AddonBridgeNavigateKind = (typeof ADDON_BRIDGE_NAVIGATE_KINDS)[number];
export const addonBridgeNavigateKindSchema = z.enum(ADDON_BRIDGE_NAVIGATE_KINDS);

/** URL только http(s) — `synth:openExternal` не уводит в `javascript:`/`file:`. */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export const addonBridgeHelloMessageSchema = z
  .object({
    type: z.literal('synth:hello'),
    protocol: z.number().int().positive(),
  })
  .strict();
export type AddonBridgeHelloMessage = z.infer<typeof addonBridgeHelloMessageSchema>;

export const addonBridgeContextMessageSchema = z
  .object({
    type: z.literal('synth:context'),
    // Аддон «встроен» ровно тогда, когда получен этот контекст (не по query `embed=1`).
    host: z.literal('synth'),
    embedded: z.literal(true),
    // Публичный префикс прокси UI панели (например `/api/v2/addons/synth-media/ui`),
    // без хвостового `/` — от него аддон строит собственные ссылки/запросы.
    base: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (v) => v.startsWith('/') && !v.endsWith('/'),
        'base должен начинаться с / и не заканчиваться /',
      ),
    hostVersion: z.string().min(1).max(64).optional(),
    theme: addonBridgeThemeSchema,
    locale: z.string().min(2).max(16),
    device: addonBridgeDeviceSchema,
    projectId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(128).optional(),
    // Capability-токен панели (`ui-session`): sandboxed-iframe шлёт его в прокси.
    token: z.string().min(16).max(256).optional(),
  })
  .strict();
export type AddonBridgeContextMessage = z.infer<typeof addonBridgeContextMessageSchema>;

export const addonBridgeThemeMessageSchema = z
  .object({
    type: z.literal('synth:theme'),
    theme: addonBridgeThemeSchema,
  })
  .strict();
export type AddonBridgeThemeMessage = z.infer<typeof addonBridgeThemeMessageSchema>;

export const addonBridgeNavigateMessageSchema = z
  .object({
    type: z.literal('synth:navigate'),
    kind: addonBridgeNavigateKindSchema,
    id: z.string().min(1).max(256).optional(),
    path: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type AddonBridgeNavigateMessage = z.infer<typeof addonBridgeNavigateMessageSchema>;

export const addonBridgeToastMessageSchema = z
  .object({
    type: z.literal('synth:toast'),
    text: z.string().min(1).max(2000),
    // Поле уровня тоста — `level` (ключ `type` занят дискриминатором сообщения).
    level: addonBridgeToastTypeSchema.default('info'),
  })
  .strict();
export type AddonBridgeToastMessage = z.infer<typeof addonBridgeToastMessageSchema>;

export const addonBridgeResizeMessageSchema = z
  .object({
    type: z.literal('synth:resize'),
    height: z.number().finite().nonnegative().max(100000),
  })
  .strict();
export type AddonBridgeResizeMessage = z.infer<typeof addonBridgeResizeMessageSchema>;

export const addonBridgeOpenExternalMessageSchema = z
  .object({
    type: z.literal('synth:openExternal'),
    url: z
      .string()
      .min(1)
      .max(2048)
      .refine(isHttpUrl, 'разрешены только http(s)-ссылки'),
  })
  .strict();
export type AddonBridgeOpenExternalMessage = z.infer<typeof addonBridgeOpenExternalMessageSchema>;

/** Любое сообщение протокола (дискриминатор — `type`). */
export const addonBridgeMessageSchema = z.discriminatedUnion('type', [
  addonBridgeHelloMessageSchema,
  addonBridgeContextMessageSchema,
  addonBridgeThemeMessageSchema,
  addonBridgeNavigateMessageSchema,
  addonBridgeToastMessageSchema,
  addonBridgeResizeMessageSchema,
  addonBridgeOpenExternalMessageSchema,
]);
export type AddonBridgeMessage = z.infer<typeof addonBridgeMessageSchema>;

/** Сообщения, которые шлёт iframe (их принимает Synth). */
export const addonBridgeOutboundSchema = z.discriminatedUnion('type', [
  addonBridgeHelloMessageSchema,
  addonBridgeNavigateMessageSchema,
  addonBridgeToastMessageSchema,
  addonBridgeResizeMessageSchema,
  addonBridgeOpenExternalMessageSchema,
]);
export type AddonBridgeOutboundMessage = z.infer<typeof addonBridgeOutboundSchema>;

/** Сообщения, которые Synth шлёт в iframe. */
export const addonBridgeInboundSchema = z.discriminatedUnion('type', [
  addonBridgeContextMessageSchema,
  addonBridgeThemeMessageSchema,
]);
export type AddonBridgeInboundMessage = z.infer<typeof addonBridgeInboundSchema>;
