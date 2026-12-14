/**
 * ADR-160 (Ф5): `provides.settings` — упрощённая JSON-Schema настроек плагина
 * (валидация схемы и значения `validateSettingsValue`).
 */
import { describe, it, expect } from 'vitest';
import {
  packSettingsProvideSchema,
  packSettingsFieldSchema,
  validateSettingsValue,
} from './settings-schema.js';
import { validatePackManifest, normalizePackProvides, packProvidesSchema } from './pack.js';

/** Валидная схема настроек с полями всех типов. */
const VALID_SCHEMA = {
  type: 'object',
  title: 'Настройки плагина',
  description: 'Демонстрационная схема',
  properties: {
    limit: { type: 'integer', title: 'Лимит', minimum: 1, maximum: 20, default: 6 },
    score: { type: 'number', minimum: 0, maximum: 1, default: 0.34 },
    enabled: { type: 'boolean', default: true },
    model: { type: 'string', default: '' },
    mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
    nested: {
      type: 'object',
      title: 'Вложенное',
      properties: {
        flag: { type: 'boolean', default: false },
        count: { type: 'integer', minimum: 0, default: 3 },
      },
    },
  },
};

describe('packSettingsProvideSchema — схема настроек плагина', () => {
  it('принимает валидную схему и сохраняет поля', () => {
    const parsed = packSettingsProvideSchema.parse(VALID_SCHEMA);
    expect(parsed.type).toBe('object');
    expect(parsed.title).toBe('Настройки плагина');
    expect(parsed.properties?.limit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 20,
      default: 6,
    });
    expect(parsed.properties?.nested?.properties?.count).toMatchObject({ type: 'integer' });
  });

  it('схема без properties допустима (пустая)', () => {
    expect(packSettingsProvideSchema.safeParse({ type: 'object' }).success).toBe(true);
  });

  it('отклоняет корень не-объект и неверный type', () => {
    expect(packSettingsProvideSchema.safeParse('settings').success).toBe(false);
    expect(packSettingsProvideSchema.safeParse({ type: 'array' }).success).toBe(false);
    expect(packSettingsProvideSchema.safeParse({}).success).toBe(false);
  });

  it('строгая схема отклоняет лишнее поле', () => {
    expect(
      packSettingsProvideSchema.safeParse({ type: 'object', properties: {}, extra: 1 }).success,
    ).toBe(false);
  });

  it('отклоняет неизвестный type поля', () => {
    const res = packSettingsProvideSchema.safeParse({
      type: 'object',
      properties: { x: { type: 'array' } },
    });
    expect(res.success).toBe(false);
  });

  it('отклоняет вложенное поле с ошибкой (рекурсивно)', () => {
    const res = packSettingsProvideSchema.safeParse({
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { bad: { type: 'nope' } },
        },
      },
    });
    expect(res.success).toBe(false);
  });

  it('enum: не массив / пустой массив / не тот тип — ошибка', () => {
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { x: { type: 'string', enum: 'a' } },
      }).success,
    ).toBe(false);

    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { x: { type: 'string', enum: [] } },
      }).success,
    ).toBe(false);

    // enum у boolean запрещён
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { x: { type: 'boolean', enum: ['a'] } },
      }).success,
    ).toBe(false);

    // значения не того типа
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { x: { type: 'string', enum: ['a', 1] } },
      }).success,
    ).toBe(false);
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { x: { type: 'number', enum: ['a'] } },
      }).success,
    ).toBe(false);
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { x: { type: 'integer', enum: [1.5] } },
      }).success,
    ).toBe(false);
  });

  it('enum: корректные значения того же типа принимаются', () => {
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: {
          s: { type: 'string', enum: ['a', 'b'] },
          n: { type: 'number', enum: [1, 2.5] },
          i: { type: 'integer', enum: [1, 2] },
        },
      }).success,
    ).toBe(true);
  });

  it('minimum/maximum допустимы только для number/integer и согласованы', () => {
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { s: { type: 'string', minimum: 1 } },
      }).success,
    ).toBe(false);
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { n: { type: 'number', minimum: 5, maximum: 1 } },
      }).success,
    ).toBe(false);
  });

  it('properties допустимо только для object', () => {
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { s: { type: 'string', properties: {} } },
      }).success,
    ).toBe(false);
  });

  it('default обязан соответствовать типу/диапазону/enum поля', () => {
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { i: { type: 'integer', default: 1.5 } },
      }).success,
    ).toBe(false);
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { n: { type: 'number', minimum: 10, default: 5 } },
      }).success,
    ).toBe(false);
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { s: { type: 'string', enum: ['a', 'b'], default: 'c' } },
      }).success,
    ).toBe(false);
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: { b: { type: 'boolean', default: 'true' } },
      }).success,
    ).toBe(false);
    // вложенный default проверяется рекурсивно
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: {
          o: {
            type: 'object',
            properties: { x: { type: 'integer' } },
            default: { x: 'not-number' },
          },
        },
      }).success,
    ).toBe(false);
    // корректный вложенный default
    expect(
      packSettingsProvideSchema.safeParse({
        type: 'object',
        properties: {
          o: {
            type: 'object',
            properties: { x: { type: 'integer' } },
            default: { x: 1 },
          },
        },
      }).success,
    ).toBe(true);
  });

  it('packSettingsFieldSchema отклоняет лишнее поле', () => {
    expect(packSettingsFieldSchema.safeParse({ type: 'string', foo: 1 }).success).toBe(false);
  });
});

describe('validateSettingsValue — валидация значения настроек', () => {
  const schema = packSettingsProvideSchema.parse(VALID_SCHEMA);

  it('корректное значение — пустой список проблем', () => {
    expect(
      validateSettingsValue(schema, {
        limit: 10,
        score: 0.5,
        enabled: false,
        model: 'm',
        mode: 'b',
        nested: { flag: true, count: 0 },
      }),
    ).toEqual([]);
  });

  it('отсутствующие необязательные поля — ок', () => {
    expect(validateSettingsValue(schema, {})).toEqual([]);
    expect(validateSettingsValue(schema, { nested: {} })).toEqual([]);
  });

  it('не объект на корне — ошибка', () => {
    expect(validateSettingsValue(schema, null).length).toBeGreaterThan(0);
    expect(validateSettingsValue(schema, []).length).toBeGreaterThan(0);
    expect(validateSettingsValue(schema, 'x').length).toBeGreaterThan(0);
  });

  it('неизвестный ключ объекта — ошибка (корень и вложенный)', () => {
    expect(validateSettingsValue(schema, { unknown: 1 })).toEqual([
      'unknown: неизвестное поле настроек',
    ]);
    expect(validateSettingsValue(schema, { nested: { other: 1 } })).toEqual([
      'nested.other: неизвестное поле',
    ]);
  });

  it('integer — не целое / не число; number — не конечное', () => {
    expect(validateSettingsValue(schema, { limit: 1.5 })[0]).toContain('целое число');
    expect(validateSettingsValue(schema, { limit: '1' })[0]).toContain('целое число');
    expect(validateSettingsValue(schema, { score: Number.POSITIVE_INFINITY })[0]).toContain(
      'конечное число',
    );
    expect(validateSettingsValue(schema, { score: '0.5' })[0]).toContain('конечное число');
  });

  it('string/boolean — проверка типа', () => {
    expect(validateSettingsValue(schema, { model: 1 })).toEqual(['model: ожидается строка']);
    expect(validateSettingsValue(schema, { enabled: 'true' })).toEqual([
      'enabled: ожидается boolean',
    ]);
  });

  it('enum — значение вне списка', () => {
    expect(validateSettingsValue(schema, { mode: 'c' })[0]).toContain('одним из');
    expect(validateSettingsValue(schema, { mode: 'a' })).toEqual([]);
  });

  it('minimum/maximum', () => {
    expect(validateSettingsValue(schema, { limit: 0 })[0]).toContain('минимума');
    expect(validateSettingsValue(schema, { limit: 21 })[0]).toContain('максимума');
    expect(validateSettingsValue(schema, { limit: 1 })).toEqual([]);
    expect(validateSettingsValue(schema, { limit: 20 })).toEqual([]);
    expect(validateSettingsValue(schema, { score: -0.1 })[0]).toContain('минимума');
  });

  it('object — не объект / рекурсивная проверка', () => {
    expect(validateSettingsValue(schema, { nested: 'x' })).toEqual([
      'nested: ожидается объект',
    ]);
    expect(validateSettingsValue(schema, { nested: { count: 1.5 } })[0]).toContain('целое число');
  });

  it('схема без properties принимает произвольный объект', () => {
    const openSchema = packSettingsProvideSchema.parse({ type: 'object' });
    expect(validateSettingsValue(openSchema, { any: 'thing' })).toEqual([]);
  });

  it('object-поле без properties принимает произвольные ключи', () => {
    const openNested = packSettingsProvideSchema.parse({
      type: 'object',
      properties: { nested: { type: 'object' } },
    });
    expect(validateSettingsValue(openNested, { nested: { any: 1 } })).toEqual([]);
  });

  it('все ветки ошибок перечисляются списком', () => {
    const problems = validateSettingsValue(schema, {
      limit: 100,
      enabled: 'no',
      mode: 'z',
      nested: { count: -1, unknown: true },
    });
    expect(problems.length).toBeGreaterThanOrEqual(5);
  });
});

describe('provides.settings — интеграция с манифестом', () => {
  const baseManifest = {
    name: 'demo-plugin',
    version: '1.0.0',
    kind: 'plugin',
    description: 'демо',
    provides: {
      tools: ['search'],
      settings: VALID_SCHEMA,
    },
  };

  it('packProvidesSchema принимает settings', () => {
    const parsed = packProvidesSchema.parse({ tools: ['search'], settings: VALID_SCHEMA });
    expect(parsed.settings?.type).toBe('object');
  });

  it('normalizePackProvides сохраняет settings как есть и не подставляет отсутствующее', () => {
    const withSettings = normalizePackProvides({ tools: ['a'], settings: VALID_SCHEMA });
    expect(withSettings.settings).toEqual(VALID_SCHEMA);
    const without = normalizePackProvides({ tools: ['a'] });
    expect('settings' in without).toBe(false);
  });

  it('validatePackManifest: валидный settings — без проблем', () => {
    expect(validatePackManifest(baseManifest)).toEqual([]);
  });

  it('validatePackManifest: settings не объект / type != object / плохое поле — проблема', () => {
    const notObject = validatePackManifest({
      ...baseManifest,
      provides: { tools: ['search'], settings: 'settings' },
    });
    expect(notObject.some((p) => p.includes('provides.settings'))).toBe(true);

    const badType = validatePackManifest({
      ...baseManifest,
      provides: { tools: ['search'], settings: { type: 'array' } },
    });
    expect(badType.some((p) => p.includes('provides.settings'))).toBe(true);

    const badField = validatePackManifest({
      ...baseManifest,
      provides: {
        tools: ['search'],
        settings: { type: 'object', properties: { x: { type: 'nope' } } },
      },
    });
    expect(badField.some((p) => p.includes('provides.settings'))).toBe(true);
  });
});
