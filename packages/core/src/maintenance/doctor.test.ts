// ADR-091, раздел «Проверка»: тесты `synth doctor` на временных каталогах.
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VAULT_AUTO_CAPTURE_CREATED_BY, generateId, makeTextPart, MessageRole, nowISO } from '@itphx/synth-shared';
import type { AgentDefinition, Message, ProviderConfig } from '@itphx/synth-shared';
import { SCHEMA_VERSION } from '../storage/instance-meta.js';
import { MemorySecurityAuditRepository } from '../storage/memory/security-audit.js';
import { MemorySSHKeyRepository } from '../storage/memory/content.js';
import { MemoryWebhookRepository } from '../storage/memory/webhooks.js';
import { SSHKeyStore } from '../storage/ssh-key-store.js';
import { clearMasterKeyCache } from '../security/crypto.js';
import { MemoryVaultSecretRepository } from '../storage/memory/vault-secrets.js';
import { MemoryDocumentRepository } from '../storage/memory/document-repository.js';
import { MemoryFactRepository as MemoryFactRepositoryImpl } from '../storage/memory/facts.js';
import type { McpRegistryRepository } from '../storage/ports/mcp-registry-repository.js';
import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import type { StorageHealth } from '../storage/storage-context.js';
import { VaultSecretStore } from '../storage/vault-secret-store.js';
import { renderDoctorResult, runDoctor, runDoctorCommand, type DoctorCheck } from './doctor.js';
import { createSessionRepositoryHistorySource, inspectToolPairs, type SessionHistorySource } from './tool-pairs.js';
import { FileStore } from '../storage/file-store.js';
import { SessionManager } from '../sessions/manager.js';

/** Валидный материал мастер-ключа (32 байта base64). */
const VALID_KEY = Buffer.alloc(32, 7).toString('base64');
/** Маркер материала ключа: он не должен появляться в отчётах doctor. */
const SECRET_MARKER = 'SSH-KEY-MATERIAL-DO-NOT-LEAK';
/**
 * Метка PEM-заголовка вынесена в переменную: литерал
 * `-----BEGIN … PRIVATE KEY-----` в исходнике попадает под правило `private-key`
 * secret-scan (заголовок настоящего ключа выглядит точно так же), поэтому
 * материал собирается в рантайме — как в фикстурах `engine/tools/git-ssh.test.ts`.
 */
const KEY_LABEL = 'OPENSSH PRIVATE KEY';
/** Материал SSH-ключа для проверки `ssh-keys-vault` (значение — не для отчёта). */
const PRIVATE_KEY = `-----BEGIN ${KEY_LABEL}-----\n${SECRET_MARKER}\n-----END ${KEY_LABEL}-----`;

describe('runDoctor', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  it('пустой каталог: data-dir ok, schema warn, master-key ok, data-integrity с нулями, providers warn', async () => {
    const result = await runDoctor({ dataDir: tmpDir });

    expect(byId(result.checks, 'data-dir')?.status).toBe('ok');
    expect(byId(result.checks, 'schema')?.status).toBe('warn');
    expect(byId(result.checks, 'schema')?.hint).toContain('migrate');
    expect(byId(result.checks, 'master-key')?.status).toBe('ok');
    expect(byId(result.checks, 'data-integrity')?.status).toBe('ok');
    expect(byId(result.checks, 'data-integrity')?.detail).toContain('сессий: 0');
    expect(byId(result.checks, 'providers')?.status).toBe('warn');

    // warn не делает ok=false — fail-проверок нет.
    expect(result.checks.some((c) => c.status === 'fail')).toBe(false);
    expect(result.ok).toBe(true);
    expect(result.dataDir).toBe(tmpDir);
    expect(result.version).toBeTruthy();
  });

  it('битый sessions/broken.json → data-integrity fail, ok=false', async () => {
    await mkdir(join(tmpDir, 'sessions'), { recursive: true });
    await writeFile(join(tmpDir, 'sessions', 'broken.json'), '{ not json', 'utf-8');

    const result = await runDoctor({ dataDir: tmpDir });

    const integrity = byId(result.checks, 'data-integrity');
    expect(integrity?.status).toBe('fail');
    expect(integrity?.detail).toContain('broken');
    expect(result.ok).toBe(false);
  });

  it('secrets/master.key с правами 0644 → secrets-permissions warn', async () => {
    await mkdir(join(tmpDir, 'secrets'), { recursive: true, mode: 0o700 });
    const keyPath = join(tmpDir, 'secrets', 'master.key');
    await writeFile(keyPath, VALID_KEY, { encoding: 'utf-8', mode: 0o644 });
    // Явно выставляем права: umask может вмешаться при создании.
    await chmod(keyPath, 0o644);

    const result = await runDoctor({ dataDir: tmpDir });

    const perms = byId(result.checks, 'secrets-permissions');
    expect(perms?.status).toBe('warn');
    expect(perms?.detail).toContain('master.key');
    expect(byId(result.checks, 'master-key')?.status).toBe('ok');
  });

  it('ssh-keys без мастер-ключа → master-key fail', async () => {
    await mkdir(join(tmpDir, 'secrets', 'ssh-keys'), { recursive: true });
    await writeFile(join(tmpDir, 'secrets', 'ssh-keys', 'x.json'), '{}', 'utf-8');

    const result = await runDoctor({ dataDir: tmpDir });

    expect(byId(result.checks, 'master-key')?.status).toBe('fail');
    expect(result.ok).toBe(false);
  });

  it('meta.json со schemaVersion = SCHEMA_VERSION + 5 → schema fail', async () => {
    await writeFile(
      join(tmpDir, 'meta.json'),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION + 5,
        instanceVersion: '999.0.0',
        migrations: [],
        updatedAt: new Date().toISOString(),
      }),
      'utf-8',
    );

    const result = await runDoctor({ dataDir: tmpDir });

    expect(byId(result.checks, 'schema')?.status).toBe('fail');
    expect(byId(result.checks, 'schema')?.hint).toContain('Synth');
    expect(result.ok).toBe(false);
  });

  it('пробный файл .doctor-probe не остаётся после прогона', async () => {
    await runDoctor({ dataDir: tmpDir });

    const entries = await readdir(tmpDir);
    expect(entries).not.toContain('.doctor-probe');
  });

  it('renderDoctorResult({json:true}) → валидный JSON с checks', async () => {
    const result = await runDoctor({ dataDir: tmpDir });
    const json = renderDoctorResult(result, { json: true });
    const parsed = JSON.parse(json) as { checks: DoctorCheck[]; ok: boolean };

    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(parsed.checks.length).toBe(result.checks.length);
    expect(typeof parsed.ok).toBe('boolean');
  });
});

// ADR-097: `storage.backend=postgres` — вместо файловых проверок идут проба
// соединения и версия схемы БД; файловые проверки помечаются `skipped`.
describe('runDoctor — backend=postgres (ADR-097)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-pg-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Проба БД с заданными полями (дефолт — соединение есть, схема актуальна). */
  function health(overrides: Partial<StorageHealth> = {}): () => Promise<StorageHealth> {
    return async () => ({
      ok: true,
      latencyMs: 3,
      schemaVersion: 5,
      expectedSchemaVersion: 5,
      ...overrides,
    });
  }

  /** Файловые проверки, неприменимые при backend=postgres. */
  const SKIPPED_IDS = ['schema', 'data-integrity', 'providers', 'locks', 'version'];

  it('схема актуальна: db-connection/db-schema ok, файловые проверки skipped', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health(),
    });

    const connection = byId(result.checks, 'db-connection');
    expect(connection?.status).toBe('ok');
    expect(connection?.detail).toContain('соединение установлено');
    expect(connection?.detail).toContain('3 мс');

    const dbSchema = byId(result.checks, 'db-schema');
    expect(dbSchema?.status).toBe('ok');
    expect(dbSchema?.detail).toContain('схема 5 (ожидается 5)');

    for (const id of SKIPPED_IDS) {
      const check = byId(result.checks, id);
      expect(check?.status, `проверка ${id}`).toBe('skipped');
      expect(check?.detail, `проверка ${id}`).toContain('backend=postgres');
    }

    // Файловые проверки, остающиеся применимыми: каталог данных, ключ и права.
    expect(byId(result.checks, 'data-dir')?.status).toBe('ok');
    expect(byId(result.checks, 'master-key')?.status).toBe('ok');
    expect(byId(result.checks, 'secrets-permissions')?.status).toBe('ok');

    expect(result.checks.some((c) => c.status === 'fail')).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('нет соединения: db-connection fail, db-schema skipped (не вводим в заблуждение)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health({ ok: false, error: 'connect ECONNREFUSED 127.0.0.1:5432' }),
    });

    const connection = byId(result.checks, 'db-connection');
    expect(connection?.status).toBe('fail');
    expect(connection?.detail).toContain('ECONNREFUSED');
    expect(connection?.hint).toContain('storage.postgres');

    const dbSchema = byId(result.checks, 'db-schema');
    expect(dbSchema?.status).toBe('skipped');
    expect(dbSchema?.detail).toContain('нет соединения');

    expect(result.ok).toBe(false);
  });

  it('исключение пробы БД → db-connection fail с текстом ошибки', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: async () => {
        throw new Error('pool timeout');
      },
    });

    const connection = byId(result.checks, 'db-connection');
    expect(connection?.status).toBe('fail');
    expect(connection?.detail).toContain('pool timeout');
    expect(result.ok).toBe(false);
  });

  it('без шва пробы (dbHealth) db-connection fail с понятной причиной', async () => {
    const result = await runDoctor({ dataDir: tmpDir, storageBackend: 'postgres' });

    const connection = byId(result.checks, 'db-connection');
    expect(connection?.status).toBe('fail');
    expect(connection?.detail).toContain('не сконфигурирована');
  });

  // PROP-145 (шаг 2c): файловый `master.key` рядом с сетевым хранилищем —
  // предупреждение, а не «в порядке»: в контейнере каталог данных эфемерен и
  // после рестарта pod создаст новый ключ (данные станут нерасшифровываемыми).
  it('мастер-ключ из файла + backend=postgres → master-key warn с подсказкой про env', async () => {
    await mkdir(join(tmpDir, 'secrets'), { recursive: true, mode: 0o700 });
    await writeFile(join(tmpDir, 'secrets', 'master.key'), VALID_KEY, {
      encoding: 'utf-8',
      mode: 0o600,
    });

    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health(),
      // Пустое окружение/конфиг: источник ключа — именно файл.
      env: {},
    });

    const check = byId(result.checks, 'master-key');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('master.key');
    expect(check?.hint).toContain('SYNTH_SECRET_KEY');
    expect(check?.hint).toContain('эфемерен');
    // warn не делает прогон «проваленным».
    expect(result.ok).toBe(true);
  });

  it('тот же файловый ключ при файловом backend → master-key ok (поведение не меняется)', async () => {
    await mkdir(join(tmpDir, 'secrets'), { recursive: true, mode: 0o700 });
    await writeFile(join(tmpDir, 'secrets', 'master.key'), VALID_KEY, {
      encoding: 'utf-8',
      mode: 0o600,
    });

    const result = await runDoctor({ dataDir: tmpDir, env: {} });

    const check = byId(result.checks, 'master-key');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('файл');
    expect(check?.hint).toBeUndefined();
  });

  it('ключ из env при backend=postgres → master-key ok (не файл)', async () => {
    await mkdir(join(tmpDir, 'secrets'), { recursive: true, mode: 0o700 });
    await writeFile(join(tmpDir, 'secrets', 'master.key'), VALID_KEY, {
      encoding: 'utf-8',
      mode: 0o600,
    });

    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health(),
      env: { SYNTH_SECRET_KEY: VALID_KEY },
    });

    const check = byId(result.checks, 'master-key');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('env SYNTH_SECRET_KEY');
  });

  it('схема БД новее драйвера → db-schema fail, ok=false', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health({ schemaVersion: 7, expectedSchemaVersion: 5 }),
    });

    const dbSchema = byId(result.checks, 'db-schema');
    expect(dbSchema?.status).toBe('fail');
    expect(dbSchema?.detail).toContain('схема 7 (ожидается 5)');
    expect(dbSchema?.hint).toContain('обновите Synth');
    expect(result.ok).toBe(false);
  });

  it('схема БД отстаёт → db-schema warn с подсказкой migrate (ok сохраняется)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health({ schemaVersion: 2, expectedSchemaVersion: 5 }),
    });

    const dbSchema = byId(result.checks, 'db-schema');
    expect(dbSchema?.status).toBe('warn');
    expect(dbSchema?.hint).toBe('synth migrate');
    expect(result.ok).toBe(true);
  });

  it('схема БД не инициализирована → db-schema warn', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health({ schemaVersion: null }),
    });

    const dbSchema = byId(result.checks, 'db-schema');
    expect(dbSchema?.status).toBe('warn');
    expect(dbSchema?.detail).toContain('не инициализирована');
    expect(dbSchema?.hint).toBe('synth migrate');
  });

  it('проба БД выполняется один раз на прогон (db-connection и db-schema — один probe)', async () => {
    let calls = 0;
    const dbHealth = async (): Promise<StorageHealth> => {
      calls += 1;
      return { ok: true, schemaVersion: 5, expectedSchemaVersion: 5 };
    };

    await runDoctor({ dataDir: tmpDir, storageBackend: 'postgres', dbHealth });

    expect(calls).toBe(1);
  });

  it('renderDoctorResult: skipped-проверки печатаются символом «−» и попадают в сводку', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: health(),
    });

    const text = renderDoctorResult(result);
    expect(text).toContain('− Схема данных');
    expect(text).toContain('неприменимо (backend=postgres)');
    // 5 файловых проверок + `vault-secrets` (нет порта секретов — PROP-145 шаг 1c-1)
    // + `ssh-keys-vault` (нет портов SSH-ключей/секретов — PROP-145 фаза 5a)
    // + `webhooks-vault` (нет портов подписок/секретов — PROP-145 фаза 5b)
    // + `secrets-inventory` (нет каталога secrets/порта секретов — PROP-145 фаза 5c)
    // + `vault-auto-capture` (нет портов vault/реестра MCP — PROP-145 фаза 4b)
    // + `mcp-plaintext-env` (реестр в БД — PROP-145 шаг 3a)
    // + `provider-plaintext-key` (документы в БД — PROP-145 шаг 3b)
    // + `tool-pairs` (нет источника истории сессий — ADR-155 п. 9)
    // + `agent-model-prefix` (нет портов агентов/провайдеров — этап
    //   «модель агента авторитетна»)
    // + `memory-secrets` (нет порта фактов памяти — ADR-160 Ф7, S13 п4).
    expect(text).toContain('skipped: 15');
  });
});

// PROP-145 (шаг 1c-1): проверка `vault-secrets` — формат материала
// (`enc:v1:`/`hash:sha256:`) и расшифровка текущим мастер-ключом. Порт секретов
// не задан (нет `StorageContext.secrets`) → `skipped`, а не `fail`.
describe('runDoctor — секреты vault (PROP-145)', () => {
  // Значения фикстур собираются **в рантайме**: литералы `ghp_…`/`synth_svc_…`
  // в дереве ловит secret-scan (он не отличает dummy от реального ключа), а
  // ослаблять правила скана ради тестовой строки нельзя.
  const TOKEN = ['ghp', 'doctor-vault-token-do-not-leak'].join('_');
  const HASH_PLAINTEXT = ['synth', 'svc', 'doctor-vault-secret-do-not-leak'].join('_');

  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-vault-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Порт секретов поверх файлового шардинга с явным мастер-ключом. */
  function secretsPort(): VaultSecretStore {
    return new VaultSecretStore({ dataDir: tmpDir, secretKey: VALID_KEY, env: {} });
  }

  it('шифротекст и hash — ok, значения в отчёт не попадают', async () => {
    const secrets = secretsPort();
    await secrets.create({
      name: 'gitverse-pat',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: 'local',
    });
    await secrets.create({
      name: 'svc-key',
      scope: 'instance',
      kind: 'hash',
      value: HASH_PLAINTEXT,
      createdBy: null,
    });

    const result = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets });

    const check = byId(result.checks, 'vault-secrets');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('записей: 2');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(HASH_PLAINTEXT);
    expect(result.ok).toBe(true);
  });

  it('пустой vault — ok «записей нет»', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets: secretsPort(),
    });

    const check = byId(result.checks, 'vault-secrets');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toBe('записей нет');
  });

  it('plaintext-материал → fail с именем и скоупом, hint — synth secrets rotate', async () => {
    const secrets = secretsPort();
    // Back-compat ADR-076: готовый незашифрованный материал порт принять может
    // (перенос данных), но doctor такой vault считает дефектным.
    await secrets.create({
      name: 'legacy-token',
      scope: 'instance',
      kind: 'token',
      material: 'plain-token-value-do-not-leak',
      createdBy: null,
    });

    const result = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets });

    const check = byId(result.checks, 'vault-secrets');
    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain('материал не зашифрован');
    expect(check?.detail).toContain('instance/legacy-token');
    expect(check?.detail).not.toContain('plain-token-value-do-not-leak');
    expect(check?.hint).toBe('synth secrets rotate');
    expect(result.ok).toBe(false);
  });

  it('материал не расшифровывается текущим ключом → fail с кодом причины', async () => {
    // Запись зашифрована «чужим» ключом (например, master.key подменили).
    const foreignKey = Buffer.alloc(32, 9).toString('base64');
    const foreign = new VaultSecretStore({ dataDir: tmpDir, secretKey: foreignKey, env: {} });
    await foreign.create({
      name: 'other-key',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });

    const result = await runDoctor({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets: secretsPort(),
    });

    const check = byId(result.checks, 'vault-secrets');
    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain('не расшифровывается текущим мастер-ключом');
    expect(check?.detail).toContain('project/prj_1/other-key');
    expect(check?.detail).toContain('decrypt_failed');
    expect(check?.hint).toBe('synth secrets rotate');
    expect(result.ok).toBe(false);
    // Нечитаемая запись не должна ломать остальные проверки.
    expect(byId(result.checks, 'data-dir')?.status).toBe('ok');
  });

  it('без порта секретов → skipped (не fail)', async () => {
    const result = await runDoctor({ dataDir: tmpDir });

    const check = byId(result.checks, 'vault-secrets');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('порт секретов недоступен');
    expect(result.ok).toBe(true);
  });

  it('порт есть, но данные не читаются → skipped (неприменимо, а не «секреты битые»)', async () => {
    const broken: VaultSecretRepository = {
      listRawAll: async () => {
        throw new Error('нет соединения с БД');
      },
    } as unknown as VaultSecretRepository;

    const result = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets: broken });

    const check = byId(result.checks, 'vault-secrets');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('нет соединения с БД');
  });

  it('в режиме backend=postgres проверка тоже присутствует (без порта — skipped)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: async () => ({ ok: true, schemaVersion: 5, expectedSchemaVersion: 5 }),
    });

    expect(byId(result.checks, 'vault-secrets')?.status).toBe('skipped');
  });
});

/**
 * PROP-145 (шаг 3a): проверка `mcp-plaintext-env` — plaintext-секреты в
 * `config.env` файлового реестра MCP.
 *
 * Это `warn` (секреты работают, но лежат открытым текстом в документе реестра и
 * в бэкапе), лечение — перенос в vault (`POST /api/v2/mcp/registry/migrate-env`).
 * При `storage.backend=postgres` реестр живёт в БД — проверка `skipped`.
 * Наружу уходят только `server/KEY`, значения — никогда.
 */
describe('runDoctor — mcp-plaintext-env (PROP-145 шаг 3a)', () => {
  let tmpDir: string;

  /** Фиктивное значение plaintext-«секрета» (длинное и «плотное»). */
  const PLAINTEXT_VALUE = 'ghp_0123456789abcdefghijABCDEFGHIJ';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-mcp-env-'));
    await mkdir(join(tmpDir, 'mcp'), { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Записать файловый реестр MCP с одной stdio-записью и её `env`. */
  async function writeRegistry(env: Record<string, string>, name = 'gitea'): Promise<void> {
    await writeFile(
      join(tmpDir, 'mcp', 'registry.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: `mcp_${name}`,
            name,
            config: { type: 'stdio', command: 'npx', args: ['-y', 'server'], env },
            origin: 'instance',
            trust: 'builtin',
            enabled: true,
            enabledByDefault: false,
          },
        ],
      }),
      'utf-8',
    );
  }

  it('plaintext-секрет в env → warn с именем сервера и ключа (без значения)', async () => {
    await writeRegistry({ GITEA_TOKEN: PLAINTEXT_VALUE, GITEA_URL: 'https://gitea.example' });

    const result = await runDoctor({ dataDir: tmpDir });
    const check = byId(result.checks, 'mcp-plaintext-env');

    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('gitea/GITEA_TOKEN');
    // Не-секретный ключ в находки не попадает.
    expect(check?.detail).not.toContain('GITEA_URL');
    expect(check?.hint).toContain('migrate-env');
    // Значения в отчёт не попадают.
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT_VALUE);
    // warn не делает ok=false.
    expect(result.ok).toBe(true);
  });

  it('секретов в env нет → ok', async () => {
    await writeRegistry({ NODE_ENV: 'production', GITEA_URL: 'https://gitea.example' });

    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'mcp-plaintext-env');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('plaintext-секретов');
  });

  it('файла реестра нет → ok (проверять нечего)', async () => {
    await rm(join(tmpDir, 'mcp'), { recursive: true, force: true });

    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'mcp-plaintext-env');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('реестра нет');
  });

  it('битый JSON реестра → skipped (дефект целостности, а не секретов)', async () => {
    await writeFile(join(tmpDir, 'mcp', 'registry.json'), '{ not json', 'utf-8');

    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'mcp-plaintext-env');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('не разобран');
  });

  it('backend=postgres → skipped (реестр в БД, значения через порт не читаются)', async () => {
    await writeRegistry({ GITEA_TOKEN: PLAINTEXT_VALUE });

    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: async () => ({ ok: true, schemaVersion: 5, expectedSchemaVersion: 5 }),
    });

    const check = byId(result.checks, 'mcp-plaintext-env');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('postgres');
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT_VALUE);
  });
});

/**
 * PROP-145 (шаг 3b): проверка `provider-plaintext-key` — plaintext-ключ
 * провайдера в документе каталога. Это `warn` (ключ работает, но лежит открытым
 * текстом), лечение — идемпотентная миграция `POST /api/v2/providers/migrate-keys`.
 */
describe('runDoctor — provider-plaintext-key (PROP-145 шаг 3b)', () => {
  let tmpDir: string;

  /** Значение legacy-ключа: не должно появляться в отчёте. */
  const PLAINTEXT_KEY = 'sk-legacy-plaintext-0123456789';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-provider-key-'));
    await mkdir(join(tmpDir, 'providers'), { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Записать документ провайдера (`{dataDir}/providers/<name>.json`). */
  async function writeProvider(name: string, doc: Record<string, unknown>): Promise<void> {
    await writeFile(
      join(tmpDir, 'providers', `${name}.json`),
      JSON.stringify({ name, type: 'openai', baseUrl: 'https://api.example.com/v1', ...doc }),
      'utf-8',
    );
  }

  it('plaintext-ключ без ссылки на vault → warn с именем провайдера (без значения)', async () => {
    await writeProvider('legacy-p', { apiKey: PLAINTEXT_KEY });

    const result = await runDoctor({ dataDir: tmpDir });
    const check = byId(result.checks, 'provider-plaintext-key');

    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('legacy-p');
    expect(check?.hint).toContain('migrate-keys');
    // Значение ключа в отчёт не попадает.
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT_KEY);
    // warn не делает ok=false.
    expect(result.ok).toBe(true);
  });

  it('ключ со ссылкой на vault → ok (значение в файле историческое, не дефект)', async () => {
    await writeProvider('vault-p', {
      apiKey: PLAINTEXT_KEY,
      apiKeyRef: { secretId: 'sec_0123456789', scope: 'instance' },
    });

    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'provider-plaintext-key');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('plaintext-ключей провайдеров нет');
    expect(JSON.stringify(check)).not.toContain(PLAINTEXT_KEY);
  });

  it('провайдер без ключа → ok', async () => {
    await writeProvider('ollama', { type: 'ollama', baseUrl: 'http://localhost:11434' });

    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'provider-plaintext-key');
    expect(check?.status).toBe('ok');
  });

  it('каталога провайдеров нет → ok (проверять нечего)', async () => {
    await rm(join(tmpDir, 'providers'), { recursive: true, force: true });

    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'provider-plaintext-key');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('каталога провайдеров нет');
  });

  it('backend=postgres → skipped (документы в БД, файловых ключей нет)', async () => {
    await writeProvider('legacy-p', { apiKey: PLAINTEXT_KEY });

    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: async () => ({ ok: true, schemaVersion: 5, expectedSchemaVersion: 5 }),
    });

    const check = byId(result.checks, 'provider-plaintext-key');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('postgres');
    expect(JSON.stringify(result)).not.toContain(PLAINTEXT_KEY);
  });
});

/**
 * PROP-145 (фаза 4b): проверка `vault-auto-capture` — авто-секреты обфускации и
 * их TTL-чистка.
 *
 * Без `dryRun` проверка **сама выполняет** чистку (это обслуживание, `synth
 * doctor` — его штатная точка входа) и отчитывается счётчиком `removed`; с
 * `dryRun` — только «будет удалено» (`warn`, чтобы отличать от выполненной
 * чистки). Наружу уходят только счётчики: имён записей и значений в отчёте нет.
 * Нет порта секретов или реестра MCP — `skipped`: доказать, что запись не
 * используется, нечем.
 */
describe('runDoctor — vault-auto-capture (PROP-145 фаза 4b)', () => {
  let tmpDir: string;

  /** Значение авто-секрета: не должно попадать ни в отчёт, ни в журнал. */
  const AUTO_VALUE = 'ghp_autocapture-do-not-leak-0123456789';

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-auto-capture-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Стаб реестра MCP: проверке нужен только `list()` (ссылки — в `config`). */
  function registry(entries: readonly unknown[] = []): McpRegistryRepository {
    return { list: async () => entries } as unknown as McpRegistryRepository;
  }

  /**
   * Порт секретов с просроченной (`old`) и свежей (`fresh`) авто-записями.
   * Возраст задаётся поддельными таймерами при создании, «сейчас» фиксируется
   * там же: TTL-чистка считает возраст от `lastUsedAt ?? createdAt`, поэтому
   * тест не зависит от даты прогона.
   */
  async function seedAutoSecrets(): Promise<{
    secrets: MemoryVaultSecretRepository;
    oldId: string;
    freshId: string;
  }> {
    const secrets = new MemoryVaultSecretRepository();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const old = await secrets.create({
      name: 'auto-old',
      scope: 'instance',
      kind: 'token',
      value: AUTO_VALUE,
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    const fresh = await secrets.create({
      name: 'auto-fresh',
      scope: 'instance',
      kind: 'token',
      value: AUTO_VALUE,
      createdBy: VAULT_AUTO_CAPTURE_CREATED_BY,
    });
    // «Сейчас» — 2026-03-05: старая запись старше 30 суток, свежая — нет.
    vi.setSystemTime(new Date('2026-03-05T00:00:00.000Z'));
    return { secrets, oldId: old.id, freshId: fresh.id };
  }

  it('без портов vault/реестра MCP → skipped (не fail)', async () => {
    const result = await runDoctor({ dataDir: tmpDir });

    const check = byId(result.checks, 'vault-auto-capture');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('порты vault/реестра MCP недоступны');
    expect(result.ok).toBe(true);
  });

  it('порт секретов есть, реестра MCP нет → skipped (ссылки доказать нечем)', async () => {
    const { secrets } = await seedAutoSecrets();

    const check = byId((await runDoctor({ dataDir: tmpDir, secrets })).checks, 'vault-auto-capture');
    expect(check?.status).toBe('skipped');
  });

  it('авто-записей нет → ok', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
      mcpRegistry: registry(),
    });

    const check = byId(result.checks, 'vault-auto-capture');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toBe('авто-записей нет');
  });

  it('TTL 0 (чистка выключена) → ok, записи остаются', async () => {
    const { secrets, oldId } = await seedAutoSecrets();

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets,
      mcpRegistry: registry(),
      obfuscationConfig: { autoCaptureTtlDays: 0 },
    });

    const check = byId(result.checks, 'vault-auto-capture');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('TTL отключён');
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
  });

  it('dryRun + просроченные → warn «будет удалено», записи остаются', async () => {
    const { secrets, oldId } = await seedAutoSecrets();

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets,
      mcpRegistry: registry(),
      obfuscationConfig: { autoCaptureTtlDays: 30 },
      dryRun: true,
    });

    const check = byId(result.checks, 'vault-auto-capture');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('авто-записей: 2');
    expect(check?.detail).toContain('будет удалено: 1');
    expect(check?.hint).toContain('--dry-run');
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
    // warn не делает ok=false и не раскрывает ни имён, ни значений.
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain(AUTO_VALUE);
    expect(JSON.stringify(result)).not.toContain('auto-old');
  });

  it('без dryRun → ok «удалено просроченных: 1», запись удалена и журнал записан', async () => {
    const { secrets, oldId, freshId } = await seedAutoSecrets();
    const audit = new MemorySecurityAuditRepository();

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets,
      mcpRegistry: registry(),
      securityAudit: audit,
      obfuscationConfig: { autoCaptureTtlDays: 30 },
    });

    const check = byId(result.checks, 'vault-auto-capture');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('удалено просроченных: 1');
    const left = (await secrets.listRawAll()).map((secret) => secret.id);
    expect(left).not.toContain(oldId);
    expect(left).toContain(freshId);

    const journal = await audit.list({ scope: 'vault' });
    expect(journal.some((entry) => entry.action === 'remove' && entry.actor === 'system:gc')).toBe(true);
    expect(JSON.stringify(result)).not.toContain(AUTO_VALUE);
    expect(JSON.stringify(journal)).not.toContain(AUTO_VALUE);
  });

  it('запись под ссылкой реестра MCP не удаляется → ok «просроченных нет»', async () => {
    const { secrets, oldId } = await seedAutoSecrets();

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets,
      mcpRegistry: registry([
        { name: 'gitea', config: { type: 'stdio', envSecrets: { TOKEN: { secretId: oldId } } } },
      ]),
      obfuscationConfig: { autoCaptureTtlDays: 30 },
    });

    const check = byId(result.checks, 'vault-auto-capture');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('просроченных нет');
    expect((await secrets.listRawAll()).map((secret) => secret.id)).toContain(oldId);
  });

  it('нечитаемое хранилище → fail (не ложный ok), текст без значений', async () => {
    const broken: VaultSecretRepository = {
      listRawAll: async () => {
        throw new Error('нет соединения с БД');
      },
    } as unknown as VaultSecretRepository;

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: broken,
      mcpRegistry: registry(),
      obfuscationConfig: { autoCaptureTtlDays: 30 },
    });

    expect(byId(result.checks, 'vault-auto-capture')?.status).toBe('fail');
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(AUTO_VALUE);
  });

  it('backend=postgres без портов → skipped (проверка присутствует)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      storageBackend: 'postgres',
      dbHealth: async () => ({ ok: true, schemaVersion: 5, expectedSchemaVersion: 5 }),
    });

    expect(byId(result.checks, 'vault-auto-capture')?.status).toBe('skipped');
  });
});

/**
 * PROP-145 (фаза 5a): проверка `ssh-keys-vault` — материал SSH-ключей в едином
 * слое секретов. `warn` — есть legacy-записи (материал в самом документе ключа),
 * `ok` — все с `secretRef`, `skipped` — портов нет (нет слоя хранения/деградация).
 */
describe('runDoctor — ssh-keys-vault (PROP-145 фаза 5a)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-ssh-'));
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  it('нет портов (слой хранения недоступен) → skipped, а не fail', async () => {
    const result = await runDoctor({ dataDir: tmpDir });

    const check = byId(result.checks, 'ssh-keys-vault');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('недоступны');
    expect(result.ok).toBe(true);
  });

  it('только порт ключей без порта секретов → skipped (проверять нечем)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      sshKeys: new MemorySSHKeyRepository(),
    });

    expect(byId(result.checks, 'ssh-keys-vault')?.status).toBe('skipped');
  });

  it('все ключи с secretRef → ok, в detail только счётчики', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const sshKeys = new MemorySSHKeyRepository(secrets);
    await sshKeys.create({ name: 'deploy-key', privateKey: 'PRIVATE-MATERIAL' });

    const result = await runDoctor({ dataDir: tmpDir, secrets, sshKeys });

    const check = byId(result.checks, 'ssh-keys-vault');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('ключей: 1');
    expect(check?.detail).toContain('все с secretRef');
    expect(check?.detail).not.toContain('deploy-key');
  });

  it('legacy-ключ (материал не в vault) → warn с hint --fix, без имён и значений', async () => {
    const sshKeys = new MemorySSHKeyRepository();
    await sshKeys.create({ name: 'legacy-key', privateKey: 'PRIVATE-MATERIAL' });

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
      sshKeys,
    });

    const check = byId(result.checks, 'ssh-keys-vault');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('материал не в vault: 1');
    expect(check?.hint).toContain('--fix');
    // Наружу — только счётчики: ни имени ключа, ни материала.
    expect(JSON.stringify(check)).not.toContain('legacy-key');
    expect(JSON.stringify(check)).not.toContain('PRIVATE-MATERIAL');
    // warn не делает ok=false.
    expect(result.ok).toBe(true);
  });

  it('пустой список ключей → ok «ключей нет»', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
      sshKeys: new MemorySSHKeyRepository(),
    });

    const check = byId(result.checks, 'ssh-keys-vault');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('ключей нет');
  });

  it('порт ключей не читается (деградированное хранилище) → skipped', async () => {
    const broken = {
      listRaw: async () => {
        throw new Error('нет соединения с БД');
      },
    } as unknown as import('../storage/ports/ssh-key-repository.js').SSHKeyRepository;

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
      sshKeys: broken,
    });

    const check = byId(result.checks, 'ssh-keys-vault');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('не удалось прочитать');
  });

  it('synth doctor --fix: переносит материал и делает проверку ok; --dry-run — ничего не пишет', async () => {
    const legacy = new SSHKeyStore({ dataDir: tmpDir, secretKey: VALID_KEY });
    const created = await legacy.create({ name: 'deploy-key', privateKey: PRIVATE_KEY });
    const secrets = new VaultSecretStore({ dataDir: tmpDir, secretKey: VALID_KEY });

    // Без флага — только предупреждение.
    const before = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets, sshKeys: legacy });
    expect(byId(before.checks, 'ssh-keys-vault')?.status).toBe('warn');

    // --dry-run --fix: отчёт «будет перенесено», записи нет.
    const dryLines: string[] = [];
    await runDoctorCommand({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets,
      sshKeys: legacy,
      fix: true,
      dryRun: true,
      log: (line) => dryLines.push(line),
    });
    expect(dryLines.join('\n')).toContain('будет перенесено 1');
    expect(dryLines.join('\n')).not.toContain('PRIVATE KEY');
    const stillLegacy = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets, sshKeys: legacy });
    expect(byId(stillLegacy.checks, 'ssh-keys-vault')?.status).toBe('warn');

    // --fix: перенос выполняется, проверка становится ok.
    const lines: string[] = [];
    const code = await runDoctorCommand({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets,
      sshKeys: legacy,
      fix: true,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const log = lines.join('\n');
    expect(log).toContain('SSH-ключи: перенесено 1 из 1 legacy');
    expect(log).not.toContain(SECRET_MARKER);

    const after = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets, sshKeys: legacy });
    expect(byId(after.checks, 'ssh-keys-vault')?.status).toBe('ok');
    // Ссылка на vault появилась; legacy-материал остался резервом (без --purge-legacy).
    const raw = await readFile(join(tmpDir, 'secrets', 'ssh-keys', `${created.id}.json`), 'utf-8');
    expect(JSON.parse(raw)).toMatchObject({ secretRef: { scope: 'instance' } });
    expect(raw).toContain('enc:v1:');
  });
});

/**
 * PROP-145 (фаза 5b): проверка `webhooks-vault` — signing-секрет подписки в
 * едином слое секретов. `warn` — подписки без `secretRef`, `ok` — все переехали,
 * `skipped` — портов нет/раскладка не читается. Лечение — `synth doctor --fix`.
 */
describe('runDoctor — webhooks-vault (PROP-145 фаза 5b)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-webhooks-'));
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Подписка с legacy-раскладкой: секрет живёт в самой записи (без порта vault). */
  async function legacySubscription(label = 'deploy-hook'): Promise<string> {
    const webhooks = new MemoryWebhookRepository();
    const created = await webhooks.create(
      { label, url: 'https://example.com/hooks' },
      'local',
    );
    return created.secret;
  }

  it('нет портов (слой хранения недоступен) → skipped, а не fail', async () => {
    const result = await runDoctor({ dataDir: tmpDir });

    const check = byId(result.checks, 'webhooks-vault');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('недоступны');
    expect(result.ok).toBe(true);
  });

  it('только порт подписок без порта секретов → skipped (проверять нечем)', async () => {
    const result = await runDoctor({ dataDir: tmpDir, webhooks: new MemoryWebhookRepository() });

    expect(byId(result.checks, 'webhooks-vault')?.status).toBe('skipped');
  });

  it('подписок нет → ok «подписок нет»', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
      webhooks: new MemoryWebhookRepository(),
    });

    const check = byId(result.checks, 'webhooks-vault');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('подписок нет');
  });

  it('все подписки с secretRef → ok, в detail только счётчики', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const webhooks = new MemoryWebhookRepository(secrets);
    const created = await webhooks.create(
      { label: 'deploy-hook', url: 'https://example.com/hooks' },
      'local',
    );

    const result = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets, webhooks });

    const check = byId(result.checks, 'webhooks-vault');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('подписок: 1');
    expect(check?.detail).toContain('все с secretRef');
    // Метка и значение подписи в отчёт не попадают.
    expect(JSON.stringify(check)).not.toContain('deploy-hook');
    expect(JSON.stringify(check)).not.toContain(created.secret);
  });

  it('legacy-подписка (секрет не в vault) → warn с hint --fix, без меток и значений', async () => {
    const secret = await legacySubscription();
    const legacyStore = new MemoryWebhookRepository();
    await legacyStore.create({ label: 'deploy-hook', url: 'https://example.com/hooks' }, 'local');

    const result = await runDoctor({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets: new MemoryVaultSecretRepository(),
      webhooks: legacyStore,
    });

    const check = byId(result.checks, 'webhooks-vault');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('signing-секрет не в vault: 1');
    expect(check?.hint).toContain('--fix');
    expect(JSON.stringify(check)).not.toContain('deploy-hook');
    expect(JSON.stringify(check)).not.toContain(secret);
    // warn не делает ok=false.
    expect(result.ok).toBe(true);
  });

  it('порт подписок не читается (деградированное хранилище) → skipped', async () => {
    const broken = {
      listSecretPlacements: async () => {
        throw new Error('нет соединения с БД');
      },
      assignSecretRef: async () => false,
    } as unknown as import('../storage/ports/webhook-repository.js').WebhookRepository;

    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
      webhooks: broken,
    });

    const check = byId(result.checks, 'webhooks-vault');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('не удалось прочитать');
  });

  it('synth doctor --fix: переносит signing-секреты и делает проверку ok; --dry-run — не пишет', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const webhooks = new MemoryWebhookRepository();
    const before = await webhooks.create(
      { label: 'deploy-hook', url: 'https://example.com/hooks' },
      'local',
    );

    const legacy = await runDoctor({ dataDir: tmpDir, secrets, webhooks });
    expect(byId(legacy.checks, 'webhooks-vault')?.status).toBe('warn');
    // до лечения ссылки нет и legacy-значение на месте
    expect((await webhooks.listSecretPlacements())[0]).toMatchObject({
      hasSecretRef: false,
      hasLegacySecret: true,
    });

    const dryLines: string[] = [];
    await runDoctorCommand({
      dataDir: tmpDir,
      secrets,
      webhooks,
      fix: true,
      dryRun: true,
      log: (line) => dryLines.push(line),
    });
    expect(dryLines.join('\n')).toContain('Webhooks: будет перенесено 1 из 1 legacy');
    expect(dryLines.join('\n')).not.toContain(before.secret);
    expect((await webhooks.listSecretPlacements())[0]).toMatchObject({ hasSecretRef: false });

    const lines: string[] = [];
    const code = await runDoctorCommand({
      dataDir: tmpDir,
      secrets,
      webhooks,
      fix: true,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const log = lines.join('\n');
    expect(log).toContain('Webhooks: перенесено 1 из 1 legacy');
    // Значение и метка в лог не попадают.
    expect(log).not.toContain(before.secret);

    const after = await runDoctor({ dataDir: tmpDir, secrets, webhooks });
    expect(byId(after.checks, 'webhooks-vault')?.status).toBe('ok');
    // Ссылка появилась; legacy-секрет остался резервом (без --purge-legacy).
    expect((await webhooks.listSecretPlacements())[0]).toMatchObject({
      hasSecretRef: true,
      hasLegacySecret: true,
    });
  });

  it('--fix --purge-legacy: legacy-секрет удаляется из записи после сверки', async () => {
    const secrets = new MemoryVaultSecretRepository();
    const webhooks = new MemoryWebhookRepository();
    await webhooks.create({ label: 'deploy-hook', url: 'https://example.com/hooks' }, 'local');

    await runDoctorCommand({
      dataDir: tmpDir,
      secrets,
      webhooks,
      fix: true,
      purgeLegacy: true,
      log: () => {},
    });

    expect((await webhooks.listSecretPlacements())[0]).toMatchObject({
      hasSecretRef: true,
      hasLegacySecret: false,
    });
  });
});

/**
 * PROP-145 (фаза 5c): проверка `secrets-inventory` — раскладка каталога
 * `{dataDir}/secrets`: покрыто vault / осознанное исключение / должно переехать.
 * В отчёт попадают только имена файлов и групп.
 */
describe('runDoctor — secrets-inventory (PROP-145 фаза 5c)', () => {
  /** Маркер материала: он не должен появляться в отчётах (содержимое не читается). */
  const FILE_MARKER = 'INVENTORY-SECRET-DO-NOT-LEAK';
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-inventory-'));
  });

  afterEach(async () => {
    clearMasterKeyCache();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Файл-материализация с маркером внутри (доказательство «не читаем»). */
  async function writeSecretFile(relative: string): Promise<void> {
    const path = join(tmpDir, 'secrets', relative);
    await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
    await writeFile(path, `${FILE_MARKER}\n`, { encoding: 'utf-8', mode: 0o600 });
  }

  it('каталога secrets нет → skipped', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      secrets: new MemoryVaultSecretRepository(),
    });

    const check = byId(result.checks, 'secrets-inventory');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('каталога secrets нет');
    expect(result.ok).toBe(true);
  });

  it('порт секретов недоступен → skipped (покрытие vault доказать нечем)', async () => {
    await writeSecretFile('metrics-token');

    const result = await runDoctor({ dataDir: tmpDir });

    const check = byId(result.checks, 'secrets-inventory');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('порт секретов недоступен');
  });

  it('покрытые файлы и исключения → ok, значения не читаются', async () => {
    const secrets = new MemoryVaultSecretRepository();
    await secrets.create({
      name: 'metrics-token',
      scope: 'instance',
      kind: 'token',
      value: 'metrics-value-do-not-leak',
      createdBy: 'local',
    });
    await writeSecretFile('metrics-token');
    await writeSecretFile('master.key');
    await writeSecretFile('tls/ca.pem');
    await writeSecretFile('oauth/google.client_secret');

    const result = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets });

    const check = byId(result.checks, 'secrets-inventory');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('в vault: 1');
    expect(check?.detail).toContain('исключений: 3');
    expect(check?.detail).toContain('legacy нет');
    expect(JSON.stringify(result)).not.toContain(FILE_MARKER);
  });

  it('материализация без записи vault → warn с именем файла и hint', async () => {
    await writeSecretFile('metrics-token');
    await writeSecretFile('proxy/team.password');

    const result = await runDoctor({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets: new MemoryVaultSecretRepository(),
    });

    const check = byId(result.checks, 'secrets-inventory');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('должны переехать (2)');
    expect(check?.detail).toContain('metrics-token');
    expect(check?.detail).toContain('proxy/team.password');
    expect(check?.hint).toContain('--fix');
    // warn не делает ok=false; содержимое файлов в отчёт не попадает.
    expect(result.ok).toBe(true);
    expect(JSON.stringify(check)).not.toContain(FILE_MARKER);
  });

  it('legacy-подписки webhooks попадают в перечень «должны переехать»', async () => {
    const secrets = new MemoryVaultSecretRepository();
    await secrets.create({
      name: 'metrics-token',
      scope: 'instance',
      kind: 'token',
      value: 'metrics-value-do-not-leak',
      createdBy: 'local',
    });
    await writeSecretFile('metrics-token');
    const webhooks = new MemoryWebhookRepository();
    await webhooks.create({ label: 'deploy-hook', url: 'https://example.com/hooks' }, 'local');

    const result = await runDoctor({
      dataDir: tmpDir,
      secretKey: VALID_KEY,
      secrets,
      webhooks,
    });

    const check = byId(result.checks, 'secrets-inventory');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('webhooks/subscriptions.json');
    expect(JSON.stringify(check)).not.toContain('deploy-hook');

    // Лечение вебхуков снимает legacy-факт: инвентарь становится ok.
    await runDoctorCommand({ dataDir: tmpDir, secrets, webhooks, fix: true, log: () => {} });
    const after = await runDoctor({ dataDir: tmpDir, secretKey: VALID_KEY, secrets, webhooks });
    expect(byId(after.checks, 'secrets-inventory')?.status).toBe('ok');
  });

  it('vault не читается → skipped (не «все файлы legacy»)', async () => {
    await writeSecretFile('metrics-token');
    const broken = {
      list: async () => {
        throw new Error('нет соединения с БД');
      },
    } as unknown as VaultSecretRepository;

    const result = await runDoctor({ dataDir: tmpDir, secrets: broken });

    const check = byId(result.checks, 'secrets-inventory');
    expect(check?.status).toBe('skipped');
    expect(check?.detail).toContain('не удалось прочитать vault');
  });
});

// ADR-155 п. 9: проверка `tool-pairs` — непарные tool-пары в истории.
// Категории разные по смыслу: хвостовой разрыв лечится `turn-repair`, разрыв
// посреди истории — только `repairToolPairing` на отправке.
describe('runDoctor — пары tool-вызовов (ADR-155 п. 9)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-tool-pairs-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** `assistant`-сообщение с вызовами инструментов. */
  function assistantWithCalls(...ids: string[]): Message {
    return {
      id: generateId(),
      role: MessageRole.ASSISTANT,
      seq: 0,
      origin: 'local',
      parts: [],
      content: '',
      toolCalls: ids.map((id) => ({ id, type: 'function', function: { name: 'task', arguments: '{}' } })),
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  /** `tool`-результат вызова. */
  function toolResult(callId: string): Message {
    return {
      id: generateId(),
      role: MessageRole.TOOL,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart('ok')],
      content: 'ok',
      toolCallId: callId,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  /** `user`-сообщение (посторонняя запись в истории). */
  function userText(text: string): Message {
    return {
      id: generateId(),
      role: MessageRole.USER,
      seq: 0,
      origin: 'local',
      parts: [makeTextPart(text)],
      content: text,
      createdAt: nowISO(),
      disabled: false,
      pinned: false,
      hidden: false,
    };
  }

  /** Источник истории на фейковых историях сессий. */
  function historySource(sessions: Record<string, Message[]>): SessionHistorySource {
    return {
      listSessionIds: async () => Object.keys(sessions),
      loadMessages: async (sessionId: string) => sessions[sessionId] ?? [],
    };
  }

  it('чистая история → ok', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      sessionHistory: historySource({
        s1: [userText('привет'), assistantWithCalls('c1'), toolResult('c1')],
        s2: [userText('без вызовов')],
      }),
    });

    const check = byId(result.checks, 'tool-pairs');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('сессий: 2');
  });

  it('хвостовой разрыв (нет результата) → warn: вылечится автоматически', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      sessionHistory: historySource({
        s1: [userText('go'), assistantWithCalls('c1', 'c2'), toolResult('c1')],
      }),
    });

    const check = byId(result.checks, 'tool-pairs');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('незакрытых вызовов в хвосте: 1');
    expect(check?.hint).toContain('turn-repair');
    // warn не ломает общий итог: fail нет.
    expect(result.ok).toBe(true);
  });

  it('разрыв посреди истории (результат не сразу за вызовом) → fail', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      sessionHistory: historySource({
        s1: [userText('go'), assistantWithCalls('c1'), userText('вклинившееся'), toolResult('c1'), userText('дальше')],
      }),
    });

    const check = byId(result.checks, 'tool-pairs');
    expect(check?.status).toBe('fail');
    expect(check?.detail).toContain('разрыв пары посреди истории: сессий 1');
    expect(check?.detail).toContain('s1');
    expect(check?.hint).toContain('repairToolPairing');
    expect(result.ok).toBe(false);
  });

  it('осиротевший tool-результат → fail', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      sessionHistory: historySource({ s1: [userText('go'), toolResult('чужой')] }),
    });

    const check = byId(result.checks, 'tool-pairs');
    expect(check?.status).toBe('fail');
  });

  it('бюджет: проверено N из M сессий, статус не fail из-за бюджета', async () => {
    const source = historySource({
      s1: [userText('a')],
      s2: [userText('b')],
      s3: [userText('c')],
    });
    const check = await inspectToolPairs(source, { maxSessions: 2 });

    expect(check.status).toBe('ok');
    expect(check.detail).toContain('проверено 2 из 3 сессий');
  });

  it('ошибка чтения одной сессии → не fail, факт в detail', async () => {
    const source: SessionHistorySource = {
      listSessionIds: async () => ['bad', 'good'],
      loadMessages: async (sessionId: string) => {
        if (sessionId === 'bad') throw new Error('повреждённый документ');
        return [userText('ok')];
      },
    };
    const check = await inspectToolPairs(source);

    expect(check.status).toBe('ok');
    expect(check.detail).toContain('не прочитано: 1');
  });

  it('без источника истории → skipped (не fail)', async () => {
    const result = await runDoctor({ dataDir: tmpDir });
    const check = byId(result.checks, 'tool-pairs');
    expect(check?.status).toBe('skipped');
  });

  // ADR-155 п. 9: лечение разрывов — `synth doctor --fix` (порядок и `ord` не меняются).
  it('--fix лечит «серединный» разрыв и печатает счётчики; --dry-run только отчёт', async () => {
    const store = new FileStore({ dataDir: tmpDir });
    const manager = new SessionManager(store);
    const session = await manager.createSession({ title: 'инцидент' });
    await manager.addMessage(session.id, userText('go'));
    await manager.addMessage(session.id, assistantWithCalls('call_00'));
    // Служебная запись вклинилась в открытый батч (форма инцидента `mx5wxqhp`).
    await manager.addMessage(session.id, {
      ...userText('<task_result>…</task_result>'),
      metadata: { type: 'subagent_resumed_result' },
    });
    await manager.addMessage(session.id, toolResult('call_00'));
    const history = createSessionRepositoryHistorySource(store);

    // До лечения проверка — fail (разрыв посреди истории).
    const before = await runDoctor({ dataDir: tmpDir, sessionHistory: history });
    expect(byId(before.checks, 'tool-pairs')?.status).toBe('fail');

    const dryLines: string[] = [];
    await runDoctorCommand({
      dataDir: tmpDir,
      sessionHistory: history,
      sessionManager: manager,
      fix: true,
      dryRun: true,
      log: (line) => dryLines.push(line),
    });
    expect(dryLines.join('\n')).toContain('Пары tool-вызовов: сессий к починке 1 из 1');
    expect(dryLines.join('\n')).toContain('запись не выполнялась (--dry-run)');
    // dry-run ничего не записал: разрыв на месте.
    const stillBroken = (await manager.getSession(session.id))!;
    expect(stillBroken.messages[2]!.role).toBe(MessageRole.USER);

    const lines: string[] = [];
    const code = await runDoctorCommand({
      dataDir: tmpDir,
      sessionHistory: history,
      sessionManager: manager,
      fix: true,
      log: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines.join('\n')).toContain('Пары tool-вызовов: сессий починено 1 из 1');

    const repaired = (await manager.getSession(session.id))!;
    expect(repaired.messages[2]!.role).toBe(MessageRole.INFO);
    expect(repaired.messages[2]!.metadata?.repair).toBe('interleaved');
    // После лечения проверка зелёная.
    const after = await runDoctor({ dataDir: tmpDir, sessionHistory: history });
    expect(byId(after.checks, 'tool-pairs')?.status).toBe('ok');
  });
});

/**
 * Этап «модель агента авторитетна»: проверка `agent-model-prefix`.
 *
 * Записи агентов и имена провайдеров читаются через порты документов
 * (`DocumentRepository`, ADR-096) — файлы в обход порта не читаются. Doctor
 * только диагностирует: значения не мигрируются (выбор провайдера — за
 * человеком).
 */
describe('runDoctor — agent-model-prefix (модель агента авторитетна)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-agent-model-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  /** Агент-запись (поля, которые читает проверка, + id). */
  function agent(id: string, extra: Partial<AgentDefinition> = {}): AgentDefinition {
    return {
      id,
      displayName: id,
      description: '',
      capabilities: [],
      enabled: true,
      isOverridden: true,
      ...extra,
    };
  }

  /** Провайдер каталога (проверке нужно только имя). */
  function provider(name: string): ProviderConfig {
    return { name, type: 'generic', enabled: true };
  }

  /** Стор агентов/провайдеров в памяти — паритет с портами хранилища. */
  async function ports(agents: AgentDefinition[], providers: ProviderConfig[]) {
    const agentStore = new MemoryDocumentRepository<AgentDefinition>();
    for (const record of agents) await agentStore.save(record.id, record);
    const providerStore = new MemoryDocumentRepository<ProviderConfig>();
    for (const record of providers) await providerStore.save(record.name, record);
    return { agents: agentStore, providers: providerStore };
  }

  it('агент с id каталога в модели и пустым провайдером → warn с id агента', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      ...(await ports(
        [agent('legacy-fixer', { model: 'openai/gpt-4o-mini' }), agent('ok-agent', { model: 'gpt-4o' })],
        [provider('openai')],
      )),
    });

    const check = byId(result.checks, 'agent-model-prefix');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('legacy-fixer');
    expect(check?.detail).not.toContain('ok-agent');
    expect(check?.hint).toContain('уточните провайдера или пересохраните агента');
    // warn не делает ok=false (диагностика, не поломка инстанса).
    expect(result.ok).toBe(true);
  });

  it('префикс совпадает с провайдером агента → ok (normalize снимет его при чтении)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      ...(await ports(
        [agent('saved', { provider: 'openai', model: 'openai/gpt-4o-mini' })],
        [provider('openai')],
      )),
    });

    const check = byId(result.checks, 'agent-model-prefix');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('id каталога в модели нет');
  });

  it('префикс не имя провайдера каталога → ok (это часть имени модели)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      ...(await ports(
        [agent('org-model', { model: 'meta-llama/Llama-3-70b' })],
        [provider('openai')],
      )),
    });

    expect(byId(result.checks, 'agent-model-prefix')?.status).toBe('ok');
  });

  it('провайдер записан, префикс — другой провайдер каталога → warn', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      ...(await ports(
        [agent('mixed', { provider: 'p-a', model: 'openai/gpt-4o-mini' })],
        [provider('p-a'), provider('openai')],
      )),
    });

    const check = byId(result.checks, 'agent-model-prefix');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('mixed');
  });

  it('без портов агентов/провайдеров → skipped (диагностировать нечем)', async () => {
    const check = byId((await runDoctor({ dataDir: tmpDir })).checks, 'agent-model-prefix');
    expect(check?.status).toBe('skipped');
  });

  it('провайдеров нет → ok (префикс нечем опознать)', async () => {
    const result = await runDoctor({
      dataDir: tmpDir,
      ...(await ports([agent('a', { model: 'openai/gpt-4o-mini' })], [])),
    });

    expect(byId(result.checks, 'agent-model-prefix')?.status).toBe('ok');
  });
});

describe('runDoctor — memory-secrets (ADR-160 Ф7)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-doctor-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function byId(checks: DoctorCheck[], id: string): DoctorCheck | undefined {
    return checks.find((c) => c.id === id);
  }

  function fact(id: string, text: string) {
    return {
      id,
      namespace: 'plugin:synth-memory',
      version: 1,
      text,
      kind: 'observation',
      provenance: { sourceKind: 'agent', sourceId: 's1', capturedAt: '2026-01-01T00:00:00.000Z' },
      confidence: 0.7,
      status: 'active' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  it('факт с токеном-паттерном → warn, в detail только счётчик (без значения)', async () => {
    const memoryFacts = new MemoryFactRepositoryImpl();
    const token = ['sk-', 'abcdefghijklmnopqrst'].join('');
    await memoryFacts.save(fact('f-1', 'обычный факт'));
    await memoryFacts.save(fact('f-2', `ключ доступа: ${token}`));

    const result = await runDoctor({ dataDir: tmpDir, memoryFacts });

    const check = byId(result.checks, 'memory-secrets');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('1');
    expect(check?.detail).toContain('2');
    expect(check?.detail).not.toContain(token);
    expect(check?.hint).toBeTruthy();
    // warn не делает ok=false (диагностика, не поломка).
    expect(result.ok).toBe(true);
  });

  it('факты без секретов → ok', async () => {
    const memoryFacts = new MemoryFactRepositoryImpl();
    await memoryFacts.save(fact('f-1', 'деплой идёт через Fleet'));

    const check = byId((await runDoctor({ dataDir: tmpDir, memoryFacts })).checks, 'memory-secrets');
    expect(check?.status).toBe('ok');
    expect(check?.detail).toContain('секретов не обнаружено');
  });

  it('без порта memoryFacts → skipped (остальные проверки живы)', async () => {
    const result = await runDoctor({ dataDir: tmpDir });
    expect(byId(result.checks, 'memory-secrets')?.status).toBe('skipped');
    expect(byId(result.checks, 'data-dir')?.status).toBe('ok');
  });
});
