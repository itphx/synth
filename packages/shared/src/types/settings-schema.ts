/**
 * ADR-160 (Ф5, открытый вопрос 5): `provides.settings` — **упрощённая**
 * JSON-Schema-совместимая схема настроек плагина.
 *
 * Зачем упрощение: UI-форма генерируется без полноценного JSON-Schema-рендерера
 * (`packages/ui/src/components/settings/PluginSettingsSection.tsx`), поэтому
 * поддержан минимальный набор:
 *
 * - корень — объект (`type: 'object'`) с `properties`;
 * - поле — `type: 'string'|'number'|'integer'|'boolean'|'object'`,
 *   `title`/`description`, `default`, `enum` (только `string`/`number`/`integer`,
 *   непустой массив значений того же типа), `minimum`/`maximum` (только
 *   `number`/`integer`), `properties` (только `object`, рекурсивно);
 * - обязательных полей нет: отсутствующее необязательное поле допустимо;
 * - неизвестные ключи объекта (корня и вложенного `object`-поля) при заданной
 *   схеме — ошибка валидации значения (`validateSettingsValue`).
 *
 * Схемы **строгие** (`.strict()`): неизвестное поле схемы — ошибка разбора
 * манифеста, а не молчаливое игнорирование (как `provides.memory`).
 */
import { z } from 'zod';

/** Допустимые типы поля настроек. */
export const PACK_SETTINGS_FIELD_TYPES = [
  'string',
  'number',
  'integer',
  'boolean',
  'object',
] as const;
export type PackSettingsFieldType = (typeof PACK_SETTINGS_FIELD_TYPES)[number];
export const packSettingsFieldTypeSchema = z.enum(PACK_SETTINGS_FIELD_TYPES);

/** Описание одного поля настроек (упрощённая JSON-Schema). */
export interface PackSettingsField {
  type: PackSettingsFieldType;
  title?: string;
  description?: string;
  default?: unknown;
  /** Допустимые значения — только для `string`/`number`/`integer`. */
  enum?: Array<string | number>;
  /** Нижняя граница — только для `number`/`integer`. */
  minimum?: number;
  /** Верхняя граница — только для `number`/`integer`. */
  maximum?: number;
  /** Вложенные поля — только для `object`. */
  properties?: Record<string, PackSettingsField>;
}

/** Схема настроек плагина (`provides.settings`). */
export interface PackSettingsSchema {
  type: 'object';
  title?: string;
  description?: string;
  properties?: Record<string, PackSettingsField>;
}

/** Объект-литерал (не массив, не null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Проверка значения против одного поля схемы (рекурсивно для `object`).
 *
 * Возвращает список проблем строками (`[]` — значение корректно).
 */
function checkFieldValue(
  field: PackSettingsField,
  value: unknown,
  path: string,
): string[] {
  switch (field.type) {
    case 'string':
      if (typeof value !== 'string') return [`${path}: ожидается строка`];
      break;
    case 'boolean':
      if (typeof value !== 'boolean') return [`${path}: ожидается boolean`];
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return [`${path}: ожидается конечное число`];
      }
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
        return [`${path}: ожидается целое число`];
      }
      break;
    case 'object': {
      if (!isPlainObject(value)) return [`${path}: ожидается объект`];
      const problems: string[] = [];
      if (field.properties) {
        for (const [key, fieldValue] of Object.entries(value)) {
          const subField = field.properties[key];
          if (!subField) {
            problems.push(`${path}.${key}: неизвестное поле`);
            continue;
          }
          problems.push(...checkFieldValue(subField, fieldValue, `${path}.${key}`));
        }
      }
      return problems;
    }
  }

  const problems: string[] = [];
  if (field.enum && field.enum.length > 0 && !field.enum.some((allowed) => allowed === value)) {
    problems.push(`${path}: значение должно быть одним из: ${field.enum.join(', ')}`);
  }
  if (typeof value === 'number') {
    if (field.minimum !== undefined && value < field.minimum) {
      problems.push(`${path}: значение меньше минимума (${field.minimum})`);
    }
    if (field.maximum !== undefined && value > field.maximum) {
      problems.push(`${path}: значение больше максимума (${field.maximum})`);
    }
  }
  return problems;
}

/**
 * Проверка значения настроек по схеме `provides.settings`.
 *
 * Пустой массив — значение корректно. Отсутствующее необязательное поле — ок
 * (обязательных полей в упрощённой схеме нет). Неизвестный ключ объекта при
 * заданной схеме (`properties` объявлены) — ошибка.
 *
 * Если схемы нет — функцию не вызывают (принимается произвольный объект).
 */
export function validateSettingsValue(
  schema: PackSettingsSchema,
  value: unknown,
): string[] {
  if (!isPlainObject(value)) return ['settings: ожидается объект'];
  if (!schema.properties) return [];
  const problems: string[] = [];
  for (const [key, fieldValue] of Object.entries(value)) {
    const field = schema.properties[key];
    if (!field) {
      problems.push(`${key}: неизвестное поле настроек`);
      continue;
    }
    problems.push(...checkFieldValue(field, fieldValue, key));
  }
  return problems;
}

/** Рекурсивная zod-схема поля настроек. */
export const packSettingsFieldSchema: z.ZodType<PackSettingsField> = z.lazy(() =>
  z
    .object({
      type: packSettingsFieldTypeSchema,
      title: z.string().optional(),
      description: z.string().optional(),
      default: z.unknown().optional(),
      enum: z.array(z.union([z.string(), z.number()])).optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      properties: z.record(z.string(), packSettingsFieldSchema).optional(),
    })
    .strict()
    .superRefine((field, ctx) => {
      const add = (message: string): void => {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      };
      const isNumeric = field.type === 'number' || field.type === 'integer';

      // enum: только string/number/integer, непустой, значения того же типа.
      if (field.enum !== undefined) {
        if (field.type !== 'string' && !isNumeric) {
          add(`enum: допустим только для string/number/integer (тип поля — «${field.type}»)`);
        } else if (field.enum.length === 0) {
          add('enum: не должен быть пустым');
        } else if (field.type === 'string') {
          if (field.enum.some((item) => typeof item !== 'string')) {
            add('enum: значения должны быть строками (тип поля — string)');
          }
        } else if (field.type === 'number') {
          if (field.enum.some((item) => typeof item !== 'number' || !Number.isFinite(item))) {
            add('enum: значения должны быть конечными числами (тип поля — number)');
          }
        } else if (field.type === 'integer') {
          if (field.enum.some((item) => typeof item !== 'number' || !Number.isInteger(item))) {
            add('enum: значения должны быть целыми числами (тип поля — integer)');
          }
        }
      }

      // minimum/maximum: только number/integer; границы согласованы.
      if (field.minimum !== undefined || field.maximum !== undefined) {
        if (!isNumeric) {
          add(`minimum/maximum: допустимы только для number/integer (тип поля — «${field.type}»)`);
        } else if (
          field.minimum !== undefined &&
          field.maximum !== undefined &&
          field.minimum > field.maximum
        ) {
          add('minimum/maximum: минимум больше максимума');
        }
      }

      // properties: только object.
      if (field.properties !== undefined && field.type !== 'object') {
        add(`properties: допустимо только для object (тип поля — «${field.type}»)`);
      }

      // default: значение обязано соответствовать объявленному полю.
      if (field.default !== undefined) {
        const problems = checkFieldValue(field as PackSettingsField, field.default, 'default');
        for (const problem of problems) add(problem);
      }
    }),
);

/** Схема `provides.settings` (корень — объект с `properties`). */
export const packSettingsProvideSchema: z.ZodType<PackSettingsSchema> = z
  .object({
    type: z.literal('object'),
    title: z.string().optional(),
    description: z.string().optional(),
    properties: z.record(z.string(), packSettingsFieldSchema).optional(),
  })
  .strict();
