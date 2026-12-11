/**
 * Аудит раунда 4 §7: `auth.oidc.allowedAzp` — allowlist клиентов IdP (`azp`),
 * которым разрешено аутентифицировать в API.
 *
 * Схема обязана сохранять дефолт «пусто = проверки нет» (поведение существующих
 * инсталляций не меняется) и не пропускать пустые имена клиентов.
 *
 * Отдельный файл — файл `types.test.ts` закреплён в бюджете размера
 * (`scripts/size-budget.json`, ADR-095) ровно по потолку.
 */
import { describe, it, expect } from 'vitest';
import { authConfigSchema } from './types.js';

describe('authConfigSchema — auth.oidc.allowedAzp (аудит раунда 4 §7)', () => {
  it('oidc без allowedAzp → пустой список (проверки нет)', () => {
    const parsed = authConfigSchema.parse({ oidc: { enabled: true } });
    expect(parsed.oidc?.allowedAzp).toEqual([]);
  });

  it('без oidc секции — секции нет (старый конфиг валиден)', () => {
    expect(authConfigSchema.parse({}).oidc).toBeUndefined();
  });

  it('явный список сохраняется', () => {
    const parsed = authConfigSchema.parse({
      oidc: { enabled: true, allowedAzp: ['synth-ui', 'synth-cli'] },
    });
    expect(parsed.oidc?.allowedAzp).toEqual(['synth-ui', 'synth-cli']);
  });

  it('пустая строка в списке — ошибка (опечатка не должна давать «принять всё»)', () => {
    expect(authConfigSchema.safeParse({ oidc: { allowedAzp: [''] } }).success).toBe(false);
  });
});
