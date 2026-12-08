import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { resolveDataDir, resolvePort, resolveDefaultWorkspace, resolveWorkspacesRoot, resolveWorkspaceOutsideRootPolicy, resolveSecretKey, resolveStorageBackend, resolvePostgresConfig, resolvePostgresPassword, resolveDegradedMode, resolveStorageRecovery, resolveStorageFallbackDir, resolveIgnoreRules, resolveHome, defaultConfigPath, findConfigPath, resolveProfilesPath, resolveCredentialsPath, resolveMaxUploadBytes, resolveMaxReadBytes, resolveMaxPreviewBytes, resolveCookieSecure, ensureFirstRun } from './resolve.js';
import { ENV_OVERRIDES, envOverrideName } from './env-overrides.js';
import { defaultConfig } from './defaults.js';
import type { SynthConfig } from './types.js';

const cfg: SynthConfig = { ...defaultConfig, storage: { ...defaultConfig.storage, dataDir: '/test/data' } };

describe('resolveDataDir', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('использует переданный env.SYNTH_DATA_DIR в первую очередь', () => {
    const env = { SYNTH_DATA_DIR: '/from/env' };
    expect(resolveDataDir(cfg, env)).toBe('/from/env');
  });

  it('НЕ читает реальный process.env, если передан env без SYNTH_DATA_DIR', () => {
    vi.stubEnv('SYNTH_DATA_DIR', '/should-not-be-used');
    const env = { HOME: '/fake' };
    const result = resolveDataDir(cfg, env);
    expect(result).toBe(cfg.storage.dataDir);
  });

  it('использует config.storage.dataDir если env не передан', () => {
    vi.stubEnv('SYNTH_DATA_DIR', '');
    expect(resolveDataDir(cfg)).toBe(cfg.storage.dataDir);
  });

  it('приоритет process.env.SYNTH_DATA_DIR если env не передан', () => {
    vi.stubEnv('SYNTH_DATA_DIR', '/from/process');
    expect(resolveDataDir(cfg)).toBe('/from/process');
  });

  it('регрессия (ADR-075): относительный env.SYNTH_DATA_DIR → абсолютный', () => {
    const env = { SYNTH_DATA_DIR: 'rel/data' };
    const result = resolveDataDir(cfg, env);
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/data'));
  });

  it('регрессия (ADR-075): относительный config.storage.dataDir → абсолютный', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, dataDir: 'rel/cfg-data' } };
    const result = resolveDataDir(c, {});
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/cfg-data'));
  });
});

describe('resolvePort', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('использует переданный env в первую очередь', () => {
    const env = { SYNTH_PORT: '9999' };
    expect(resolvePort(cfg, 'SYNTH_PORT', 5000, env)).toBe(9999);
  });

  it('игнорирует невалидное число в env и использует fallback', () => {
    const env = { SYNTH_PORT: 'abc' };
    expect(resolvePort(cfg, 'SYNTH_PORT', 5000, env)).toBe(5000);
  });

  it('НЕ читает реальный process.env, если передан env', () => {
    vi.stubEnv('SYNTH_PORT', '7777');
    const env = { SYNTH_PORT: '8888' };
    expect(resolvePort(cfg, 'SYNTH_PORT', 5000, env)).toBe(8888);
  });

  it('возвращает configFallback при отсутствии env var', () => {
    expect(resolvePort(cfg, 'SYNTH_PORT', 5000, {})).toBe(5000);
  });
});

describe('resolveDefaultWorkspace', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('использует env.SYNTH_DEFAULT_WORKSPACE в первую очередь', () => {
    const env = { SYNTH_DEFAULT_WORKSPACE: '/from/env' };
    expect(resolveDefaultWorkspace(cfg, env)).toBe('/from/env');
  });

  it('использует config.storage.defaultWorkspace если env не задан', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, defaultWorkspace: '/cfg/ws' } };
    expect(resolveDefaultWorkspace(c, {})).toBe('/cfg/ws');
  });

  it('приоритет env > config > дефолт', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, defaultWorkspace: '/cfg/ws' } };
    const env = { SYNTH_DEFAULT_WORKSPACE: '/env/ws' };
    expect(resolveDefaultWorkspace(c, env)).toBe('/env/ws');
  });

  it('дефолт = join(dataDir, workspaces, default)', () => {
    expect(resolveDefaultWorkspace(cfg, {})).toBe('/test/data/workspaces/default');
  });

  it('дефолт резолвится от dataDir из env.SYNTH_DATA_DIR', () => {
    const env = { SYNTH_DATA_DIR: '/custom/data' };
    expect(resolveDefaultWorkspace(cfg, env)).toBe('/custom/data/workspaces/default');
  });

  it('НЕ читает реальный process.env, если передан env', () => {
    vi.stubEnv('SYNTH_DEFAULT_WORKSPACE', '/should-not-be-used');
    expect(resolveDefaultWorkspace(cfg, {})).toBe('/test/data/workspaces/default');
  });

  it('регрессия (ADR-075): относительный env.SYNTH_DEFAULT_WORKSPACE → абсолютный', () => {
    const result = resolveDefaultWorkspace(cfg, { SYNTH_DEFAULT_WORKSPACE: 'rel/def' });
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/def'));
  });

  it('регрессия (ADR-075): относительный config.storage.defaultWorkspace → абсолютный', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, defaultWorkspace: 'rel/cfg-def' } };
    const result = resolveDefaultWorkspace(c, {});
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/cfg-def'));
  });

  it('регрессия (ADR-075): относительный env.SYNTH_DATA_DIR → абсолютный default', () => {
    const result = resolveDefaultWorkspace(cfg, { SYNTH_DATA_DIR: 'rel/data' });
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/data/workspaces/default'));
  });
});

describe('resolveWorkspacesRoot (ADR-075: регрессия относительных путей)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('абсолютный env.SYNTH_WORKSPACES_ROOT → как есть', () => {
    expect(resolveWorkspacesRoot(cfg, { SYNTH_WORKSPACES_ROOT: '/abs/ws' })).toBe('/abs/ws');
  });

  it('относительный env.SYNTH_WORKSPACES_ROOT → абсолютный', () => {
    const result = resolveWorkspacesRoot(cfg, { SYNTH_WORKSPACES_ROOT: 'rel/ws' });
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/ws'));
  });

  it('относительный config.storage.workspacesRoot → абсолютный', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, workspacesRoot: 'rel/cfg-ws' } };
    const result = resolveWorkspacesRoot(c, {});
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/cfg-ws'));
  });

  it('относительный env.SYNTH_DATA_DIR → абсолютный fallback', () => {
    const result = resolveWorkspacesRoot(cfg, { SYNTH_DATA_DIR: 'rel/data' });
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/data/workspaces'));
  });

  it('относительный config.storage.dataDir → абсолютный fallback', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, dataDir: 'rel/cfg-data' } };
    const result = resolveWorkspacesRoot(c, {});
    expect(isAbsolute(result)).toBe(true);
    expect(result).toBe(resolvePath('rel/cfg-data/workspaces'));
  });
});

describe('resolveWorkspaceOutsideRootPolicy (ADR-075)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('env.SYNTH_WORKSPACE_OUTSIDE_ROOT приоритетнее config', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, workspaceOutsideRoot: 'deny' } };
    expect(resolveWorkspaceOutsideRootPolicy(c, { SYNTH_WORKSPACE_OUTSIDE_ROOT: 'confirm' })).toBe('confirm');
  });

  it('config.storage.workspaceOutsideRoot используется, если env не задан', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, workspaceOutsideRoot: 'deny' } };
    expect(resolveWorkspaceOutsideRootPolicy(c, {})).toBe('deny');
  });

  it('невалидное env-значение игнорируется → config', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, workspaceOutsideRoot: 'deny' } };
    expect(resolveWorkspaceOutsideRootPolicy(c, { SYNTH_WORKSPACE_OUTSIDE_ROOT: 'allow' })).toBe('deny');
  });

  it('дефолт — пустая строка', () => {
    expect(resolveWorkspaceOutsideRootPolicy(cfg, {})).toBe('');
  });

  it('не читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_WORKSPACE_OUTSIDE_ROOT', 'deny');
    expect(resolveWorkspaceOutsideRootPolicy(cfg, {})).toBe('');
  });
});

describe('resolveMaxUploadBytes (лимит загрузки файла)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('дефолт — 100 МиБ, если ни env, ни config не заданы', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxUploadBytes: undefined } };
    expect(resolveMaxUploadBytes(c, {})).toBe(100 * 1024 * 1024);
  });

  it('config.storage.maxUploadBytes применяется, если env не задан', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxUploadBytes: 5 * 1024 * 1024 } };
    expect(resolveMaxUploadBytes(c, {})).toBe(5 * 1024 * 1024);
  });

  it('env SYNTH_MAX_UPLOAD_BYTES приоритетнее config (CLI > env > config.yaml > defaults)', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxUploadBytes: 5 * 1024 * 1024 } };
    expect(resolveMaxUploadBytes(c, { SYNTH_MAX_UPLOAD_BYTES: String(1024) })).toBe(1024);
  });

  it('невалидное env (не число / вне границ) → warn + фолбэк на config', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxUploadBytes: 7 * 1024 * 1024 } };

    expect(resolveMaxUploadBytes(c, { SYNTH_MAX_UPLOAD_BYTES: 'nope' })).toBe(7 * 1024 * 1024);
    // Ниже минимума (нельзя «залимитировать всё») — игнор, фолбэк на config.
    expect(resolveMaxUploadBytes(c, { SYNTH_MAX_UPLOAD_BYTES: '1' })).toBe(7 * 1024 * 1024);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('пустое env-значение → тихий игнор (фолбэк на config), без warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxUploadBytes: 3 * 1024 * 1024 } };
    expect(resolveMaxUploadBytes(c, { SYNTH_MAX_UPLOAD_BYTES: '' })).toBe(3 * 1024 * 1024);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('не читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_MAX_UPLOAD_BYTES', '1024');
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxUploadBytes: 9 * 1024 * 1024 } };
    expect(resolveMaxUploadBytes(c, {})).toBe(9 * 1024 * 1024);
  });
});

describe('resolveMaxReadBytes (лимит чтения файла)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('дефолт — 5 МиБ, если ни env, ни config не заданы', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxReadBytes: undefined } };
    expect(resolveMaxReadBytes(c, {})).toBe(5 * 1024 * 1024);
  });

  it('config.storage.maxReadBytes применяется, если env не задан', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxReadBytes: 1024 * 1024 } };
    expect(resolveMaxReadBytes(c, {})).toBe(1024 * 1024);
  });

  it('env SYNTH_MAX_READ_BYTES приоритетнее config (CLI > env > config.yaml > defaults)', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxReadBytes: 2 * 1024 * 1024 } };
    expect(resolveMaxReadBytes(c, { SYNTH_MAX_READ_BYTES: '4096' })).toBe(4096);
  });

  it('невалидное env (не число / вне границ) → warn + фолбэк на config', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxReadBytes: 3 * 1024 * 1024 } };

    expect(resolveMaxReadBytes(c, { SYNTH_MAX_READ_BYTES: 'nope' })).toBe(3 * 1024 * 1024);
    // Ниже минимума — игнор, фолбэк на config.
    expect(resolveMaxReadBytes(c, { SYNTH_MAX_READ_BYTES: '1' })).toBe(3 * 1024 * 1024);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('пустое env-значение → тихий игнор (фолбэк на config), без warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxReadBytes: 4 * 1024 * 1024 } };
    expect(resolveMaxReadBytes(c, { SYNTH_MAX_READ_BYTES: '' })).toBe(4 * 1024 * 1024);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('resolveMaxPreviewBytes (лимит предпросмотра файла)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('дефолт — 100 МиБ, если ни env, ни config не заданы', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxPreviewBytes: undefined } };
    expect(resolveMaxPreviewBytes(c, {})).toBe(100 * 1024 * 1024);
  });

  it('config.storage.maxPreviewBytes применяется, если env не задан', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxPreviewBytes: 1024 * 1024 } };
    expect(resolveMaxPreviewBytes(c, {})).toBe(1024 * 1024);
  });

  it('env SYNTH_MAX_PREVIEW_BYTES приоритетнее config (CLI > env > config.yaml > defaults)', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxPreviewBytes: 1024 * 1024 } };
    expect(resolveMaxPreviewBytes(c, { SYNTH_MAX_PREVIEW_BYTES: '4096' })).toBe(4096);
  });

  it('невалидное env (не число / вне границ) → warn + фолбэк на config', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxPreviewBytes: 7 * 1024 * 1024 } };

    expect(resolveMaxPreviewBytes(c, { SYNTH_MAX_PREVIEW_BYTES: 'nope' })).toBe(7 * 1024 * 1024);
    // Ниже минимума (нельзя «залимитировать всё») — игнор, фолбэк на config.
    expect(resolveMaxPreviewBytes(c, { SYNTH_MAX_PREVIEW_BYTES: '1' })).toBe(7 * 1024 * 1024);
    // Выше максимума — тоже игнор.
    expect(resolveMaxPreviewBytes(c, { SYNTH_MAX_PREVIEW_BYTES: String(1024 ** 4) }))
      .toBe(7 * 1024 * 1024);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it('пустое env-значение → тихий игнор (фолбэк на config), без warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxPreviewBytes: 3 * 1024 * 1024 } };
    expect(resolveMaxPreviewBytes(c, { SYNTH_MAX_PREVIEW_BYTES: '' })).toBe(3 * 1024 * 1024);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('не читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_MAX_PREVIEW_BYTES', '1024');
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, maxPreviewBytes: 9 * 1024 * 1024 } };
    expect(resolveMaxPreviewBytes(c, {})).toBe(9 * 1024 * 1024);
  });
});

describe('resolveCookieSecure (флаг Secure cookie-сессии core)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ни env, ни config → undefined (автоопределение по схеме запроса)', () => {
    const c: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: undefined } };
    expect(resolveCookieSecure(c, {})).toBeUndefined();
  });

  it('config.yaml auth.cookieSecure применяется, если env не задан', () => {
    const on: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: true } };
    const off: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: false } };
    expect(resolveCookieSecure(on, {})).toBe(true);
    expect(resolveCookieSecure(off, {})).toBe(false);
  });

  it('env SYNTH_COOKIE_SECURE приоритетнее config (true и false)', () => {
    const bare: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: undefined } };
    const off: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: false } };
    const on: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: true } };

    expect(resolveCookieSecure(bare, { SYNTH_COOKIE_SECURE: 'true' })).toBe(true);
    expect(resolveCookieSecure(off, { SYNTH_COOKIE_SECURE: 'true' })).toBe(true);
    // Явный opt-out при конфиге true.
    expect(resolveCookieSecure(on, { SYNTH_COOKIE_SECURE: 'false' })).toBe(false);
    // Числовые формы (как у остальных boolean-env).
    expect(resolveCookieSecure(bare, { SYNTH_COOKIE_SECURE: '1' })).toBe(true);
    expect(resolveCookieSecure(bare, { SYNTH_COOKIE_SECURE: '0' })).toBe(false);
  });

  it('невалидное/пустое env → warn + ignore (остаётся config/авто)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const on: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: true } };

    expect(resolveCookieSecure(on, { SYNTH_COOKIE_SECURE: 'yes' })).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    // Пустое значение — тихий игнор, без warn.
    warn.mockClear();
    expect(resolveCookieSecure(on, { SYNTH_COOKIE_SECURE: '  ' })).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('не читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_COOKIE_SECURE', 'false');
    const bare: SynthConfig = { ...cfg, auth: { ...cfg.auth, cookieSecure: undefined } };
    expect(resolveCookieSecure(bare, {})).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

// Функциональные тесты для ensureDataDir и createDefaultConfig
// require доступа к реальной ФС, поэтому используют настоящие mkdir/writeFile
// или оставлены интеграционными (ручной запуск с tmp).
describe('ensureFirstRun (ADR-075: нормализация относительного --data-dir)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('относительный dataDirOverride → абсолютный dataDir (запись в tmp)', async () => {
    vi.stubEnv('SYNTH_DEPLOY_MODE', 'dev');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    dir = await mkdtemp(join(tmpdir(), 'synth-firstrun-'));
    // Относительный путь, лексически указывающий на временный каталог,
    // чтобы ensureDataDir не создавал подкаталоги в рабочем/домашнем каталоге.
    const dataDirOverride = relative(process.cwd(), dir);
    const configPathOverride = join(dir, 'config.yaml');

    const result = await ensureFirstRun(dataDirOverride, configPathOverride);

    expect(isAbsolute(dataDirOverride)).toBe(false);
    expect(isAbsolute(result.dataDir)).toBe(true);
    expect(result.dataDir).toBe(resolvePath(dataDirOverride));
    expect(result.dataDir).toBe(dir);
    // ensureDataDir отработал по абсолютизированному пути — подкаталоги в tmp.
    expect(existsSync(join(dir, 'sessions'))).toBe(true);
  });
});

describe('resolveSecretKey (ADR-076)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('env SYNTH_SECRET_KEY имеет приоритет над config', () => {
    const c: SynthConfig = { ...cfg, security: { ...cfg.security, secretKey: 'from-config' } };
    expect(resolveSecretKey(c, { SYNTH_SECRET_KEY: 'from-env' })).toBe('from-env');
  });

  it('config.security.secretKey используется, если env не задан', () => {
    const c: SynthConfig = { ...cfg, security: { ...cfg.security, secretKey: 'from-config' } };
    expect(resolveSecretKey(c, {})).toBe('from-config');
  });

  it('дефолт — пустая строка', () => {
    expect(resolveSecretKey(cfg, {})).toBe('');
  });

  it('НЕ читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_SECRET_KEY', 'should-not-be-used');
    expect(resolveSecretKey(cfg, {})).toBe('');
  });
});

describe('resolveStorageBackend (ADR-096)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('env SYNTH_STORAGE_BACKEND имеет приоритет над config', () => {
    expect(resolveStorageBackend(cfg, { SYNTH_STORAGE_BACKEND: 'memory' })).toBe('memory');
    expect(resolveStorageBackend(cfg, { SYNTH_STORAGE_BACKEND: 'file' })).toBe('file');
  });

  it('postgres — валидное значение backend (env и config)', () => {
    expect(resolveStorageBackend(cfg, { SYNTH_STORAGE_BACKEND: 'postgres' })).toBe('postgres');
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, backend: 'postgres' } };
    expect(resolveStorageBackend(c, {})).toBe('postgres');
    // env приоритетнее config: postgres в config перебивается memory из env.
    expect(resolveStorageBackend(c, { SYNTH_STORAGE_BACKEND: 'memory' })).toBe('memory');
  });

  it('config.storage.backend используется, если env не задан', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, backend: 'memory' } };
    expect(resolveStorageBackend(c, {})).toBe('memory');
  });

  it('дефолт — file (при пустом env и дефолтном config)', () => {
    expect(resolveStorageBackend(cfg, {})).toBe('file');
  });

  it('fail-closed: невалидное env-значение → ошибка (не тихий фоллбэк)', () => {
    expect(() => resolveStorageBackend(cfg, { SYNTH_STORAGE_BACKEND: 'redis' })).toThrow(
      /SYNTH_STORAGE_BACKEND="redis"/,
    );
  });

  it('fail-closed: невалидный config.storage.backend → ошибка', () => {
    const c = { ...cfg, storage: { ...cfg.storage, backend: 'sqlite' as never } };
    expect(() => resolveStorageBackend(c, {})).toThrow(/storage\.backend="sqlite"/);
  });

  it('пустое env-значение → тихий фоллбэк на config/дефолт', () => {
    expect(resolveStorageBackend(cfg, { SYNTH_STORAGE_BACKEND: '' })).toBe('file');
  });

  it('НЕ читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_STORAGE_BACKEND', 'memory');
    expect(resolveStorageBackend(cfg, {})).toBe('file');
  });
});

describe('resolvePostgresConfig / resolvePostgresPassword (ADR-097)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('env имеет приоритет над config', () => {
    const c: SynthConfig = {
      ...cfg,
      storage: {
        ...cfg.storage,
        postgres: { host: 'cfg-host', port: 5432, database: 'cfg-db', user: 'cfg-user' },
      },
    };
    const env = {
      SYNTH_POSTGRES_HOST: 'env-host',
      SYNTH_POSTGRES_PORT: '6432',
      SYNTH_POSTGRES_DATABASE: 'env-db',
      SYNTH_POSTGRES_USER: 'env-user',
    };
    expect(resolvePostgresConfig(c, env)).toEqual({
      host: 'env-host',
      port: 6432,
      database: 'env-db',
      user: 'env-user',
      // A1 «Старт без БД»: бюджет ожидания БД резолвится всегда (дефолт 60 с).
      startupWaitMs: 60_000,
    });
  });

  it('config используется, если env не задан', () => {
    const c: SynthConfig = {
      ...cfg,
      storage: {
        ...cfg.storage,
        postgres: { dsn: 'postgres://x', host: 'h', port: 5432, ssl: true, poolMax: 10, schema: 'synth' },
      },
    };
    expect(resolvePostgresConfig(c, {})).toEqual({
      dsn: 'postgres://x',
      host: 'h',
      port: 5432,
      ssl: true,
      poolMax: 10,
      schema: 'synth',
      startupWaitMs: 60_000,
    });
  });

  it('невалидное env (порт/ssl) → warn + фолбэк на config', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = {
      ...cfg,
      storage: { ...cfg.storage, postgres: { port: 5432, ssl: true } },
    };
    expect(resolvePostgresConfig(c, { SYNTH_POSTGRES_PORT: 'nope', SYNTH_POSTGRES_SSL: 'maybe' })).toEqual({
      port: 5432,
      ssl: true,
      startupWaitMs: 60_000,
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('sslmode из config прокидывается; verify-ca нормализуется в verify-full (warn)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c: SynthConfig = {
        ...cfg,
        storage: { ...cfg.storage, postgres: { host: 'h', sslmode: 'verify-full' } },
      };
      expect(resolvePostgresConfig(c, {})).toEqual({
        host: 'h',
        sslmode: 'verify-full',
        startupWaitMs: 60_000,
      });

      const c2: SynthConfig = {
        ...cfg,
        storage: { ...cfg.storage, postgres: { host: 'h', sslmode: 'verify-ca' } },
      };
      expect(resolvePostgresConfig(c2, {})).toEqual({
        host: 'h',
        sslmode: 'verify-full',
        startupWaitMs: 60_000,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('verify-ca'));
    } finally {
      warn.mockRestore();
    }
  });

  it('sslmode: env приоритетнее config; невалидное env → warn + игнор', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c: SynthConfig = {
        ...cfg,
        storage: { ...cfg.storage, postgres: { host: 'h', sslmode: 'disable' } },
      };
      expect(resolvePostgresConfig(c, { SYNTH_POSTGRES_SSLMODE: 'require' })).toEqual({
        host: 'h',
        sslmode: 'require',
        startupWaitMs: 60_000,
      });
      expect(resolvePostgresConfig(c, { SYNTH_POSTGRES_SSLMODE: 'bogus' })).toEqual({
        host: 'h',
        sslmode: 'disable',
        startupWaitMs: 60_000,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('SYNTH_POSTGRES_SSLMODE'));
    } finally {
      warn.mockRestore();
    }
  });

  it('пароль НЕ включается в объект (инвариант 13)', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, postgres: { host: 'h' } } };
    const result = resolvePostgresConfig(c, { SYNTH_POSTGRES_PASSWORD: 'secret' }) as Record<string, unknown>;
    expect(result).not.toHaveProperty('password');
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('пароль из env имеет приоритет над файлом', async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-pg-'));
    const secrets = join(dir, 'secrets');
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, 'postgres-password'), 'file-pass\n', 'utf-8');
    expect(resolvePostgresPassword({ dataDir: dir }, { SYNTH_POSTGRES_PASSWORD: 'env-pass' })).toBe('env-pass');
  });

  it('пароль из файла {dataDir}/secrets/postgres-password (trim)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-pg-'));
    const secrets = join(dir, 'secrets');
    await mkdir(secrets, { recursive: true });
    await writeFile(join(secrets, 'postgres-password'), '  file-pass \n', 'utf-8');
    expect(resolvePostgresPassword({ dataDir: dir }, {})).toBe('file-pass');
  });

  it('пароля нет (ни env, ни файла) → undefined', async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-pg-'));
    expect(resolvePostgresPassword({ dataDir: dir }, {})).toBeUndefined();
  });
});

describe('resolvePostgresConfig: startupWaitMs (A1 «Старт без БД»)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('дефолт — 60 000 мс, когда ключ/env не заданы', () => {
    expect(resolvePostgresConfig(cfg, {}).startupWaitMs).toBe(60_000);
  });

  it('config.storage.postgres.startupWaitMs применяется (`0` — не ждать)', () => {
    const c: SynthConfig = {
      ...cfg,
      storage: { ...cfg.storage, postgres: { startupWaitMs: 5_000 } },
    };
    expect(resolvePostgresConfig(c, {}).startupWaitMs).toBe(5_000);

    const zero: SynthConfig = {
      ...cfg,
      storage: { ...cfg.storage, postgres: { startupWaitMs: 0 } },
    };
    expect(resolvePostgresConfig(zero, {}).startupWaitMs).toBe(0);
  });

  it('env SYNTH_STORAGE_STARTUP_WAIT_MS приоритетнее config', () => {
    const c: SynthConfig = {
      ...cfg,
      storage: { ...cfg.storage, postgres: { startupWaitMs: 5_000 } },
    };
    expect(
      resolvePostgresConfig(c, { SYNTH_STORAGE_STARTUP_WAIT_MS: '15000' }).startupWaitMs,
    ).toBe(15_000);
  });

  it('каноническое имя SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS — из реестра ENV_OVERRIDES', () => {
    // Реестр применяется в `loadConfig` (после схемы), поэтому здесь проверяем
    // имя и тип определения, а значение — уже в конфиге.
    const def = ENV_OVERRIDES.find(
      (item) => item.section === 'storage' && item.key === 'postgres.startupWaitMs',
    );
    expect(def).toBeDefined();
    expect(envOverrideName(def!)).toBe('SYNTH_STORAGE_POSTGRES_STARTUP_WAIT_MS');
    expect(def!.type).toBe('number');
  });

  it('невалидное env-значение — warn и фолбэк на config', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c: SynthConfig = {
      ...cfg,
      storage: { ...cfg.storage, postgres: { startupWaitMs: 7_000 } },
    };
    expect(
      resolvePostgresConfig(c, { SYNTH_STORAGE_STARTUP_WAIT_MS: '-1' }).startupWaitMs,
    ).toBe(7_000);
    expect(warn).toHaveBeenCalled();
  });
});

describe('resolveStorageRecovery (A1 «Старт без БД»)', () => {
  it('по умолчанию выключен', () => {
    expect(resolveStorageRecovery({})).toBe(false);
  });

  it('env SYNTH_STORAGE_RECOVERY: 1/true включают, 0/false выключают', () => {
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: '1' })).toBe(true);
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: 'true' })).toBe(true);
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: 'TRUE' })).toBe(true);
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: '0' })).toBe(false);
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: 'false' })).toBe(false);
  });

  it('явный аргумент (CLI-флаг --recovery) приоритетнее env', () => {
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: '0' }, true)).toBe(true);
    expect(resolveStorageRecovery({}, false)).toBe(false);
  });

  it('невалидное значение — warn и false', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(resolveStorageRecovery({ SYNTH_STORAGE_RECOVERY: 'yes' })).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('resolveDegradedMode / resolveStorageFallbackDir (ADR-098, задел W5)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('дефолт degradedMode — fallback-file', () => {
    expect(resolveDegradedMode(cfg)).toBe('fallback-file');
  });

  it('config.storage.degradedMode применяется', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, degradedMode: 'halt' } };
    expect(resolveDegradedMode(c)).toBe('halt');
  });

  it('дефолт fallbackDir — {dataDir}/fallback', () => {
    expect(resolveStorageFallbackDir(cfg, {})).toBe('/test/data/fallback');
  });

  it('явный config.storage.fallbackDir приоритетнее', () => {
    const c: SynthConfig = { ...cfg, storage: { ...cfg.storage, fallbackDir: '/custom/fallback' } };
    expect(resolveStorageFallbackDir(c, {})).toBe('/custom/fallback');
  });
});

describe('resolveIgnoreRules (ADR-069 §9.2)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('явный флаг (--ignore-rules/--safe-mode) приоритетнее env', () => {
    expect(resolveIgnoreRules(true, { SYNTH_IGNORE_RULES: '0' })).toBe(true);
  });

  it('env SYNTH_IGNORE_RULES=1|true включает нейтральный режим', () => {
    expect(resolveIgnoreRules(false, { SYNTH_IGNORE_RULES: '1' })).toBe(true);
    expect(resolveIgnoreRules(undefined, { SYNTH_IGNORE_RULES: 'true' })).toBe(true);
    expect(resolveIgnoreRules(undefined, { SYNTH_IGNORE_RULES: 'TRUE' })).toBe(true);
  });

  it('прочие значения env и отсутствие флага — выключено', () => {
    expect(resolveIgnoreRules(false, { SYNTH_IGNORE_RULES: '0' })).toBe(false);
    expect(resolveIgnoreRules(false, { SYNTH_IGNORE_RULES: '' })).toBe(false);
    expect(resolveIgnoreRules(false, {})).toBe(false);
    expect(resolveIgnoreRules(undefined, undefined)).toBe(false);
  });

  it('НЕ читает реальный process.env, если передан env без переменной', () => {
    vi.stubEnv('SYNTH_IGNORE_RULES', '1');
    expect(resolveIgnoreRules(undefined, {})).toBe(false);
  });
});

describe('resolveHome (ADR-079)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('явный флаг приоритетнее env.SYNTH_HOME', () => {
    expect(resolveHome('/flag/home', { SYNTH_HOME: '/env/home' })).toBe(resolvePath('/flag/home'));
  });

  it('env.SYNTH_HOME используется, если флаг не задан', () => {
    expect(resolveHome(null, { SYNTH_HOME: '/env/home' })).toBe(resolvePath('/env/home'));
  });

  it('пусто (нет флага и env) → null', () => {
    expect(resolveHome(null, {})).toBeNull();
    expect(resolveHome('', {})).toBeNull();
  });

  it('относительный флаг → абсолютный', () => {
    const result = resolveHome('rel/home', {});
    expect(isAbsolute(result!)).toBe(true);
    expect(result).toBe(resolvePath('rel/home'));
  });

  it('НЕ читает реальный process.env, если передан env без SYNTH_HOME', () => {
    vi.stubEnv('SYNTH_HOME', '/should-not-be-used');
    expect(resolveHome(null, {})).toBeNull();
  });
});

describe('resolveDataDir с home (ADR-079)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('home и нет SYNTH_DATA_DIR/config → <home>/data', () => {
    expect(resolveDataDir(defaultConfig, {}, '/h')).toBe(join('/h', 'data'));
  });

  it('home через env.SYNTH_HOME → <home>/data', () => {
    expect(resolveDataDir(defaultConfig, { SYNTH_HOME: '/env/home' }, null)).toBe(
      join('/env/home', 'data'),
    );
  });

  it('SYNTH_DATA_DIR приоритетнее home', () => {
    expect(resolveDataDir(defaultConfig, { SYNTH_DATA_DIR: '/env/data' }, '/h')).toBe('/env/data');
  });

  it('config.storage.dataDir приоритетнее home', () => {
    expect(resolveDataDir(cfg, {}, '/h')).toBe('/test/data');
  });
});

describe('defaultConfigPath (ADR-079)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('с home → <home>/config.yaml (независимо от mode)', () => {
    expect(defaultConfigPath('user', '/h')).toBe(join('/h', 'config.yaml'));
    expect(defaultConfigPath('dev', '/h')).toBe(join('/h', 'config.yaml'));
  });
});

describe('findConfigPath (ADR-079)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('с home: существующий <home>/config.yaml → возвращает путь', async () => {
    vi.stubEnv('SYNTH_CONFIG', '');
    dir = await mkdtemp(join(tmpdir(), 'synth-findcfg-'));
    const configPath = join(dir, 'config.yaml');
    await writeFile(configPath, 'core: {}\n', 'utf-8');
    expect(findConfigPath(dir)).toBe(configPath);
  });

  it('с home: отсутствует <home>/config.yaml → null (без отката к cwd/XDG)', async () => {
    vi.stubEnv('SYNTH_CONFIG', '');
    dir = await mkdtemp(join(tmpdir(), 'synth-findcfg-'));
    expect(findConfigPath(dir)).toBeNull();
  });
});

describe('resolveProfilesPath / resolveCredentialsPath (ADR-079)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('с home → <home>/profiles.json и <home>/credentials.json', () => {
    expect(resolveProfilesPath('/h')).toBe(join('/h', 'profiles.json'));
    expect(resolveCredentialsPath('/h')).toBe(join('/h', 'credentials.json'));
  });

  it('без home → XDG-дефолт ~/.config/synth/...', () => {
    vi.stubEnv('SYNTH_HOME', '');
    vi.stubEnv('HOME', '/home/user');
    expect(resolveProfilesPath(null)).toBe(join('/home/user', '.config', 'synth', 'profiles.json'));
    expect(resolveCredentialsPath(null)).toBe(join('/home/user', '.config', 'synth', 'credentials.json'));
  });
});

describe('ensureFirstRun с home (ADR-079)', () => {
  let dir: string | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('dataDir = <home>/data, config = <home>/config.yaml создан', async () => {
    vi.stubEnv('SYNTH_DEPLOY_MODE', 'dev');
    vi.stubEnv('SYNTH_DATA_DIR', '');
    vi.stubEnv('SYNTH_CONFIG', '');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    dir = await mkdtemp(join(tmpdir(), 'synth-home-firstrun-'));

    const result = await ensureFirstRun(undefined, undefined, dir);

    expect(result.dataDir).toBe(join(dir, 'data'));
    expect(result.configPath).toBe(join(dir, 'config.yaml'));
    expect(existsSync(join(dir, 'config.yaml'))).toBe(true);
    expect(existsSync(join(dir, 'data', 'sessions'))).toBe(true);
  });
});
