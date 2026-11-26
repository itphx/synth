/**
 * PROP-145 (фаза 5c): классификация раскладки `{dataDir}/secrets` — что покрыто
 * vault, что остаётся файлом осознанно и что должно переехать.
 *
 * Проверяется чистая функция: на вход идут только имена файлов и имена записей
 * vault, содержимое не читается вовсе (поэтому «утечки значения» тут неоткуда
 * взяться — и тест фиксирует, что в отчёт попадают только имена/коды).
 */
import { describe, expect, it } from 'vitest';
import {
  classifySecretsFile,
  classifySecretsInventory,
  type SecretsInventoryItem,
} from './secrets-inventory.js';

/** Короткий помощник: имена файлов группы. */
function names(items: SecretsInventoryItem[]): string[] {
  return items.map((item) => item.file);
}

describe('classifySecretsInventory — исключения', () => {
  it('мастер-ключ, api-key, пароль БД и токен исполнителя остаются файлами', () => {
    const result = classifySecretsInventory({
      files: ['master.key', 'api-key', 'postgres-password', 'executor-token'],
      vaultNames: [],
    });

    expect(names(result.exceptions)).toEqual([
      'api-key',
      'executor-token',
      'master.key',
      'postgres-password',
    ]);
    expect(result.exceptions.map((item) => item.code)).toEqual([
      'api-key',
      'executor-token',
      'master-key',
      'postgres-password',
    ]);
    // Исключение не попадает в legacy даже без записей vault.
    expect(result.legacy).toEqual([]);
    expect(result.covered).toEqual([]);
    // Причина — текст для человека, без содержимого.
    expect(result.exceptions.every((item) => item.reason.length > 0)).toBe(true);
  });

  it('tls/** и oauth/<provider>.client_secret — исключения (материал нужен до/вне vault)', () => {
    const result = classifySecretsInventory({
      files: ['tls/ca.pem', 'tls/client.crt', 'tls/client.key', 'oauth/google.client_secret'],
      vaultNames: [],
    });

    expect(names(result.exceptions)).toEqual([
      'oauth/google.client_secret',
      'tls/ca.pem',
      'tls/client.crt',
      'tls/client.key',
    ]);
    expect(result.exceptions.find((item) => item.file === 'tls/ca.pem')?.code).toBe('tls-material');
    expect(result.exceptions.find((item) => item.file === 'oauth/google.client_secret')?.code)
      .toBe('oauth-client-secret');
    expect(result.legacy).toEqual([]);
  });

  it('oauth: файл без суффикса .client_secret не классифицируется', () => {
    const result = classifySecretsInventory({
      files: ['oauth/credentials.json'],
      vaultNames: [],
    });

    expect(result.exceptions).toEqual([]);
    expect(result.legacy).toEqual([]);
    expect(result.covered).toEqual([]);
  });
});

describe('classifySecretsInventory — материализация vault', () => {
  it('файл + запись vault → covered (имя записи совпадает с именем файла)', () => {
    const result = classifySecretsInventory({
      files: ['metrics-token', 'plugin-token', 'proxy-password'],
      vaultNames: ['metrics-token', 'plugin-token', 'proxy-password'],
    });

    expect(names(result.covered)).toEqual(['metrics-token', 'plugin-token', 'proxy-password']);
    expect(result.covered.every((item) => item.code === 'vault-materialized')).toBe(true);
    expect(result.covered.find((item) => item.file === 'metrics-token')?.secretName)
      .toBe('metrics-token');
    expect(result.legacy).toEqual([]);
  });

  it('файл пароля профиля прокси → запись `proxy-<name>-password`', () => {
    const result = classifySecretsInventory({
      files: ['proxy/team.password', 'proxy/default.password'],
      vaultNames: ['proxy-team-password', 'proxy-password'],
    });

    expect(result.covered.map((item) => [item.file, item.secretName])).toEqual([
      // `default` в профилях прокси — историческое имя `proxy-password`.
      ['proxy/default.password', 'proxy-password'],
      ['proxy/team.password', 'proxy-team-password'],
    ]);
    expect(result.legacy).toEqual([]);
  });

  it('материализация без записи vault → legacy `vault-record-missing`', () => {
    const result = classifySecretsInventory({
      files: ['metrics-token', 'proxy/team.password'],
      vaultNames: [],
    });

    expect(names(result.legacy)).toEqual(['metrics-token', 'proxy/team.password']);
    expect(result.legacy.every((item) => item.code === 'vault-record-missing')).toBe(true);
    expect(result.legacy.map((item) => item.secretName)).toEqual([
      'metrics-token',
      'proxy-team-password',
    ]);
    expect(result.covered).toEqual([]);
  });

  it('имена записей проекта не считаются покрытием (только instance)', () => {
    const result = classifySecretsInventory({
      files: ['metrics-token'],
      // Вход — имена записей скоупа `instance`; чужое имя покрытием не является.
      vaultNames: ['project/metrics-token'],
    });

    expect(result.covered).toEqual([]);
    expect(names(result.legacy)).toEqual(['metrics-token']);
  });
});

describe('classifySecretsInventory — SSH-ключи', () => {
  it('запись ключа с материалом в vault → covered `ssh-key-vault`', () => {
    const result = classifySecretsInventory({
      files: ['ssh-keys/deploy.json'],
      vaultNames: ['ssh-deploy'],
    });

    expect(result.covered).toHaveLength(1);
    expect(result.covered[0]?.file).toBe('ssh-keys/deploy.json');
    expect(result.covered[0]?.code).toBe('ssh-key-vault');
    expect(result.covered[0]?.secretName).toBe('ssh-deploy');
    expect(result.legacy).toEqual([]);
  });

  it('запись ключа без записи vault → legacy `ssh-key-no-secret-ref`', () => {
    const result = classifySecretsInventory({
      files: ['ssh-keys/deploy.json', 'ssh-keys/nested/other.json'],
      vaultNames: [],
    });

    // Вложенный путь не является записью ключа (id — один сегмент).
    expect(names(result.legacy)).toEqual(['ssh-keys/deploy.json']);
    expect(result.legacy[0]?.code).toBe('ssh-key-no-secret-ref');
    expect(result.legacy[0]?.secretName).toBe('ssh-deploy');
  });

  it('не-.json файлы внутри ssh-keys не классифицируются', () => {
    const result = classifySecretsInventory({
      files: ['ssh-keys/README.md'],
      vaultNames: [],
    });

    expect(result.legacy).toEqual([]);
    expect(result.covered).toEqual([]);
    expect(result.exceptions).toEqual([]);
  });
});

describe('classifySecretsInventory — legacy-факты вне каталога secrets', () => {
  it('подписки webhooks без secretRef → legacy с путём относительно dataDir', () => {
    const result = classifySecretsInventory({
      files: ['metrics-token'],
      vaultNames: ['metrics-token'],
      legacy: [{ file: 'webhooks/subscriptions.json', code: 'webhook-no-secret-ref' }],
    });

    expect(names(result.legacy)).toEqual(['webhooks/subscriptions.json']);
    expect(result.legacy[0]?.code).toBe('webhook-no-secret-ref');
    expect(result.legacy[0]?.reason).toContain('secretRef');
  });

  it('пустой путь и повтор факта отбрасываются/схлопываются', () => {
    const result = classifySecretsInventory({
      files: [],
      vaultNames: [],
      legacy: [
        { file: 'webhooks/subscriptions.json', code: 'webhook-no-secret-ref' },
        { file: 'webhooks/subscriptions.json', code: 'webhook-no-secret-ref' },
        { file: '   ', code: 'webhook-no-secret-ref' },
      ],
    });

    expect(names(result.legacy)).toEqual(['webhooks/subscriptions.json']);
  });
});

describe('classifySecretsInventory — границы', () => {
  it('пустой каталог → все группы пустые', () => {
    const result = classifySecretsInventory({ files: [], vaultNames: [] });

    expect(result).toEqual({ covered: [], exceptions: [], legacy: [] });
  });

  it('неизвестные имена и хвосты атомарной записи не попадают в отчёт', () => {
    const result = classifySecretsInventory({
      files: ['notes.txt', '.metrics-token.1b2c3.tmp', 'proxy/team.password.bak'],
      vaultNames: [],
    });

    expect(result).toEqual({ covered: [], exceptions: [], legacy: [] });
  });

  it('дубли имён и разные формы пути схлопываются', () => {
    const result = classifySecretsInventory({
      files: ['metrics-token', './metrics-token', '/metrics-token'],
      vaultNames: ['metrics-token'],
    });

    expect(names(result.covered)).toEqual(['metrics-token']);
  });

  it('порядок отчёта детерминирован (по имени файла, не по порядку входа)', () => {
    const result = classifySecretsInventory({
      files: ['proxy/team.password', 'metrics-token', 'plugin-token'],
      vaultNames: [],
    });

    expect(names(result.legacy)).toEqual(['metrics-token', 'plugin-token', 'proxy/team.password']);
  });
});

describe('classifySecretsFile', () => {
  it('вход-выход одного файла совпадает с общим классификатором', () => {
    expect(classifySecretsFile('master.key')).toEqual({ group: 'exceptions', code: 'master-key' });
    expect(classifySecretsFile('metrics-token')).toEqual({
      group: 'materialized',
      code: 'vault-materialized',
      secretName: 'metrics-token',
    });
    expect(classifySecretsFile('ssh-keys/deploy.json')).toEqual({
      group: 'ssh-key',
      code: 'ssh-key-vault',
      secretName: 'ssh-deploy',
    });
    expect(classifySecretsFile('unknown.bin')).toBeNull();
    expect(classifySecretsFile('')).toBeNull();
  });
});
