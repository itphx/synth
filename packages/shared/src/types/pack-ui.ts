/**
 * PROP-165 §3: `provides.ui` — контракт UI-панелей аддона (вкладки
 * `addon-panel`). Вынесено из `pack.ts` (бюджет размера, ADR-095); реэкспорт —
 * из `pack.ts` и barrel'ов `@itphx/synth-shared`.
 */
import { z } from 'zod';

/**
 * PROP-165 §3: `provides.ui` — UI-панели аддона, которые Synth показывает
 * вкладками `addon-panel` в рабочей области. UI аддона раздаётся через origin
 * Synth проксированием `/api/v2/addons/:name/ui/*` (`uiBaseUrl` — поле записи
 * пака, не манифеста).
 *
 * - `basePath` — путь, по которому UI аддона смонтирован на его хосте
 *   (`uiBaseUrl`): прокси форвардит `/<rest>` → `uiBaseUrl` + `basePath` + `/<rest>`;
 * - `panels[].path` — путь внутри UI аддона (относительно base path, например
 *   `/#/drafts`); в браузере это `…/ui/<path>` под прокси-префиксом;
 * - `panels[].scope` — какие параметры контекста передавать панели.
 */
export const PACK_UI_PANEL_ID_REGEX = /^[a-z0-9][a-z0-9-]*$/;
export const PACK_UI_PANEL_SCOPES = ['global', 'project', 'session'] as const;
export type PackUiPanelScope = (typeof PACK_UI_PANEL_SCOPES)[number];
export const packUiPanelScopeSchema = z.enum(PACK_UI_PANEL_SCOPES);

/**
 * Безопасный путь внутри UI аддона: от `/`, без схемы/хоста (`//`), без `..`,
 * обратных слэшей и пробелов. Тот же правила проверки — у `basePath`.
 */
export function isSafePackUiPath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (/\s/.test(value)) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  return true;
}

const packUiPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(isSafePackUiPath, 'путь: от «/» без «..», «//», пробелов и обратных слэшей');

export const packUiPanelSchema = z
  .object({
    /** id панели: kebab-case, уникален в паке. */
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(PACK_UI_PANEL_ID_REGEX, 'id панели: kebab-case (a-z, 0-9, дефис)'),
    /** Подпись вкладки. */
    title: z.string().min(1).max(120),
    /** Имя иконки из реестра Synth либо SVG-путь внутри пака. */
    icon: z.string().min(1).max(200).optional(),
    /** Путь внутри UI аддона (например `/#/drafts`). */
    path: packUiPathSchema.default('/'),
    /** Какие параметры контекста передавать панели. */
    scope: packUiPanelScopeSchema.default('global'),
  })
  .strict();
export type PackUiPanel = z.infer<typeof packUiPanelSchema>;

export const packUiProvidesSchema = z
  .object({
    /** Путь монтирования UI аддона на его хосте (по умолчанию `/`). */
    basePath: packUiPathSchema.default('/'),
    /**
     * Одна кнопка на рейке и одна вкладка `addon-<pack>` (решение владельца
     * 2026-12-29); панели — точки входа/маршруты внутри неё. Opt-in.
     */
    singleTab: z.boolean().default(false),
    /** Панели аддона (id уникальны в паке). */
    panels: z.array(packUiPanelSchema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.panels.forEach((panel, index) => {
      if (seen.has(panel.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `дубликат id панели «${panel.id}»`,
          path: ['panels', index, 'id'],
        });
      }
      seen.add(panel.id);
    });
  });
export type PackUiProvides = z.infer<typeof packUiProvidesSchema>;


/** Проверка `provides.ui` (строгая схема) → список проблем строками. */
export function validatePackUiProvides(raw: unknown): string[] {
  if (raw === undefined) return [];
  const parsed = packUiProvidesSchema.safeParse(raw);
  if (parsed.success) return [];
  return [
    `provides.ui: ${parsed.error.issues
      .map((issue) => {
        const path = issue.path.join('.');
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join('; ')}`,
  ];
}

/** Нормализация формы `provides.ui` (basePath `/`, singleTab `false`, panels — массив). */
export function normalizePackUi(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const source = raw as Record<string, unknown>;
  const panels = Array.isArray(source.panels) ? source.panels : [];
  const basePath =
    typeof source.basePath === 'string' && source.basePath.length > 0 ? source.basePath : '/';
  // Отсутствие → `false` (opt-in); не-булево значение сохраняется как есть,
  // чтобы строгая схема отвергла его на валидации.
  const singleTab = source.singleTab === undefined ? false : source.singleTab;
  return { ...source, basePath, singleTab, panels };
}
