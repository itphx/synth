// ADR-091 (этап 2): тесты портативного экспорта/импорта проекта на tmp-каталогах.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageRole, ProjectRole, deriveProjectVisibility } from '@itphx/synth-shared';
import { defaultConfig } from '@itphx/synth-shared';
import type { AttachmentsConfig, Message, Part } from '@itphx/synth-shared';
import { SessionManager } from '../sessions/manager.js';
import { AttachmentService } from '../engine/attachments/service.js';
import { createFileStorage } from '../storage/storage-context.js';
import { MemoryMaintenanceAuditRepository } from '../storage/memory/index.js';
import type { MaintenanceAuditRepository } from '../storage/ports/maintenance-audit-repository.js';
import { readFileFromTarGz, readTarGz, writeTarGz, type ArchiveSource } from '../maintenance/archive.js';
import { buildBombArchive } from '../test-helpers/archive-bomb.js';
import {
  PROJECT_EXPORT_FORMAT_VERSION,
  ProjectPortableError,
  exportProject,
  importProject,
} from './portable.js';

/** Реальный секрет в карте обфускации сессии (плейсхолдер → значение). */
const REAL_SECRET = 'sk-live-DO-NOT-LEAK';
const PLACEHOLDER = '⟦SYNTH_SECRET_1⟧';


/** Сообщение для фикстуры. */
function _msg(id: string, content: string, refSessionId?: string): Message {
  const parts: Part[] = [{ id: `${id}-p`, type: 'text', data: content }];
  if (refSessionId) {
    parts.push({ id: `${id}-r`, type: 'session_reference', data: { sessionId: refSessionId, label: 'ref' } });
  }
  return {
    id,
    role: MessageRole.USER,
    seq: 1,
    origin: 'local',
    parts,
    content,
    createdAt: '2026-01-01T00:00:00.000Z',
    disabled: false,
    pinned: false,
    hidden: false,
  };
}

interface Fixture {
  projectId: string;
  sessionIds: string[];
}

/** Проект с планом, двумя сессиями (сообщения, todo, ссылка) и «грязным» статусом. */
async function makeProject(dataDir: string, name: string): Promise<Fixture> {
  const storage = createFileStorage({ dataDir });
  const project = storage.projects.create(name, 'local', {
    description: 'описание проекта',
    icon: 'code',
    color: 'a2',
  });
  project.currentTask = 'текущая задача';
  project.invariants = 'инварианты проекта';
  // Журнал проекта (PROP-054): в детали API его нет, но перенос проекта
  // (экспорт/импорт) переносит журнал целиком.
  project.log = [
    {
      id: 'log-1',
      text: 'запись журнала',
      createdAt: '2026-01-01T00:00:00.000Z',
      sessionId: 's1',
      author: 'local',
    },
  ];
  project.plan = {
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    columns: [{ id: 'todo', name: 'К выполнению', order: 0 }],
    items: [
      {
        id: 'pi1',
        title: 'Пункт плана',
        columnId: 'todo',
        priority: 'high',
        order: 0,
        dependsOn: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
  await storage.projects.save(project);

  const manager = new SessionManager(storage.sessions, { projectStore: storage.projects });
  const s1 = await manager.createSession({ title: 'Сессия 1', icon: 'chat', color: 'a1', projectId: project.id });
  s1.messages = [_msg('m1', 'привет')];
  // Карта обфускации LLM Gateway + раскрытые значения плейсхолдера в
  // metadata сообщения (ADR-036) — секреты, которые не должны уезжать в
  // портативный архив проекта по умолчанию (security-фикс 0.11.3).
  s1.obfuscationMap = { [PLACEHOLDER]: REAL_SECRET };
  s1.messages[0]!.metadata = { secrets: { [PLACEHOLDER]: REAL_SECRET } };
  // Чекпоинт — снимок истории с ТЕМ ЖЕ секретом в metadata сообщения
  // (регресс: раньше `stripSessionSecrets` чистил только `messages[]`, и карта
  // с реальными значениями плейсхолдеров уезжала из инстанса в архиве проекта
  // вместе с `checkpoints[].messages[]`).
  s1.checkpoints = [
    {
      id: 'cp1',
      sessionId: s1.id,
      messages: [
        {
          ..._msg('cm1', 'снимок истории'),
          metadata: { secrets: { [PLACEHOLDER]: REAL_SECRET } },
        },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  s1.todos = [{ id: 't1', content: 'сделать', status: 'pending', priority: 'high' }];
  s1.status = { blocked: 'processor-1', blockedAt: '2026-01-01T00:00:00.000Z', cancelRequested: true };
  await manager.saveSession(s1);

  const s2 = await manager.createSession({ title: 'Сессия 2', projectId: project.id });
  s2.messages = [_msg('m2', 'ссылка', s1.id)];
  s2.references = [
    {
      type: 'session_reference',
      sessionId: s1.id,
      label: 'ref',
      messageRange: [1, 1],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  await manager.saveSession(s2);

  return { projectId: project.id, sessionIds: [s1.id, s2.id] };
}

/** Собирает архив вручную (для проверки битых архивов). */
async function craftArchive(
  dir: string,
  files: Array<{ path: string; content: string }>,
  manifest: Buffer | null,
): Promise<string> {
  const stage = join(dir, `stage-${Math.random().toString(36).slice(2)}`);
  await mkdir(stage, { recursive: true });
  const sources: ArchiveSource[] = [];
  for (const file of files) {
    const abs = join(stage, file.path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.content, 'utf-8');
    sources.push({ path: file.path, type: 'file', absPath: abs, mode: 0o644 });
  }
  const out = join(dir, `crafted-${Math.random().toString(36).slice(2)}.synth-project.tar.gz`);
  await writeTarGz(out, sources, {
    ...(manifest ? { extraFile: { path: 'manifest.json', content: manifest } } : {}),
  });
  return out;
}

/** Манифест экспорта проекта для подделки. */
function craftManifest(
  entries: Array<{ path: string; size: number; sha256: string }>,
  overrides: Partial<{ withWorkspace: boolean; sessions: number }> = {},
): Buffer {
  return Buffer.from(
    JSON.stringify({
      tool: 'synth-project-export',
      formatVersion: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      instanceVersion: '0.0.0',
      project: { id: 'p-source', name: 'Источник' },
      sessions: 0,
      withWorkspace: false,
      entries,
      ...overrides,
    }),
    'utf-8',
  );
}

/** Читает все файлы архива (путь → содержимое). */
async function readArchiveFiles(archive: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  await readTarGz(archive, (entry) => {
    if (entry.type === 'file') files.set(entry.path, entry.content.toString('utf-8'));
  });
  return files;
}

/** Тексты payload'ов сессий из архива. */
function sessionPayloads(files: Map<string, string>): string[] {
  return [...files.entries()]
    .filter(([path]) => path.startsWith('sessions/') && path.endsWith('.json'))
    .map(([, content]) => content);
}

describe('portable export/import проекта (ADR-091)', () => {
  let tmpDir: string;
  let src: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-portable-'));
    src = join(tmpDir, 'src');
    await mkdir(src, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('round-trip: новый проект и новые id, сообщения/todos/план сохранены, статус сброшен', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const out = tmpDir;
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out });

    expect(exported.sessions).toBe(2);
    expect(exported.entries).toBeGreaterThanOrEqual(3); // project.json + 2 sessions
    expect(exported.path.endsWith('.synth-project.tar.gz')).toBe(true);

    // Архив читаем, содержит манифест и project.json.
    const manifestRaw = await readFileFromTarGz(exported.path, 'manifest.json');
    expect(manifestRaw).toBeTruthy();
    const manifest = JSON.parse(manifestRaw?.toString('utf-8') ?? '{}') as { tool: string; sessions: number };
    expect(manifest.tool).toBe('synth-project-export');
    expect(manifest.sessions).toBe(2);
    expect(await readFileFromTarGz(exported.path, 'project.json')).toBeTruthy();

    const dst = join(tmpDir, 'dst');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });

    expect(result.projectId).not.toBe(fixture.projectId);
    expect(result.sessionsImported).toBe(2);
    expect(result.messagesImported).toBe(2);
    expect(Object.keys(result.idMap)).toHaveLength(2);

    const dstStorage = createFileStorage({ dataDir: dst });
    const dstProject = await dstStorage.projects.load(result.projectId);
    expect(dstProject?.name).toBe('Проект A');
    expect(dstProject?.description).toBe('описание проекта');
    expect(dstProject?.icon).toBe('code');
    expect(dstProject?.color).toBe('a2');
    expect(dstProject?.plan?.items).toHaveLength(1);
    expect(dstProject?.plan?.items[0]?.title).toBe('Пункт плана');

    const sessions = await new SessionManager(dstStorage.sessions).listSessionsWithMessages({ projectId: result.projectId });
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map((s) => s.id)).size).toBe(2);
    for (const session of sessions) {
      expect(session.projectId).toBe(result.projectId);
      // Безопасный статус: без блокировки/отмены/активного стрима.
      expect(session.status.blocked).toBeUndefined();
      expect(session.status.cancelRequested).toBeFalsy();
      expect(session.currentStream).toBeUndefined();
    }

    const s1New = sessions.find((s) => s.title === 'Сессия 1');
    expect(s1New).toBeTruthy();
    expect(s1New?.messages).toHaveLength(1);
    expect(s1New?.messages[0]?.content).toBe('привет');
    expect(s1New?.todos?.[0]?.content).toBe('сделать');
    expect(result.idMap[fixture.sessionIds[0] as string]).toBe(s1New?.id);

    // Ссылка в сессии 2 переписана на новый id сессии 1.
    const s2New = sessions.find((s) => s.title === 'Сессия 2');
    expect(s2New?.references[0]?.sessionId).toBe(s1New?.id);
    const refPart = s2New?.messages[0]?.parts.find((p) => p.type === 'session_reference');
    expect((refPart?.data as Record<string, unknown>).sessionId).toBe(s1New?.id);
  });

  it('PROP-054: журнал проекта переносится экспортом/импортом (деталь API его не содержит)', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    // В архиве журнал есть (project.json — serializeProjectArchive).
    const projectJson = await readFileFromTarGz(exported.path, 'project.json');
    const archived = JSON.parse(projectJson?.toString('utf-8') ?? '{}') as {
      log?: Array<Record<string, unknown>>;
    };
    expect(archived.log).toHaveLength(1);
    expect(archived.log![0]!.text).toBe('запись журнала');

    const dst = join(tmpDir, 'dst-log');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });

    const dstStorage = createFileStorage({ dataDir: dst });
    const dstProject = await dstStorage.projects.load(result.projectId);
    expect(dstProject?.log).toHaveLength(1);
    // Поля записи восстановлены в доменной форме (camelCase), а не как в DTO.
    expect(dstProject?.log?.[0]?.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(dstProject?.log?.[0]?.sessionId).toBe('s1');
    expect(dstProject?.log?.[0]?.author).toBe('local');
  });

  it('инварианты: список переносится через invariants_list и синхронизирует производный текст', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const srcStorage = createFileStorage({ dataDir: src });
    await srcStorage.projects.mutate(fixture.projectId, (p) => {
      p.invariantsList = [
        { id: 'i1', text: 'Первое', createdBy: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'i2', text: 'Второе', updatedBy: 'bob', updatedAt: '2026-01-02T00:00:00.000Z' },
      ];
      p.invariants = 'Первое\n\nВторое';
    });
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const projectJson = await readFileFromTarGz(exported.path, 'project.json');
    const archived = JSON.parse(projectJson?.toString('utf-8') ?? '{}') as {
      invariants?: string;
      invariants_list?: Array<{ id: string; text: string }>;
    };
    expect(archived.invariants).toBe('Первое\n\nВторое');
    expect(archived.invariants_list?.map((i) => i.text)).toEqual(['Первое', 'Второе']);

    const dst = join(tmpDir, 'dst-invariants');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });
    const dstStorage = createFileStorage({ dataDir: dst });
    const dstProject = await dstStorage.projects.load(result.projectId);
    expect(dstProject?.invariants).toBe('Первое\n\nВторое');
    expect(dstProject?.invariantsList).toEqual([
      { id: 'i1', text: 'Первое', createdBy: 'alice', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'i2', text: 'Второе', updatedBy: 'bob', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]);
  });

  it('--merge-into: сессии попадают в существующий проект (project_id переписан)', async () => {    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const dst = join(tmpDir, 'merge-dst');
    await mkdir(dst, { recursive: true });
    const dstStorage = createFileStorage({ dataDir: dst });
    const target = dstStorage.projects.create('Цель', 'local');
    await dstStorage.projects.save(target);

    const result = await importProject({
      dataDir: dst,
      archive: exported.path,
      mergeInto: target.id,
      yes: true,
    });

    expect(result.projectId).toBe(target.id);
    const sessions = await new SessionManager(dstStorage.sessions).listSessionsWithMessages({ projectId: target.id });
    expect(sessions).toHaveLength(2);
    // Новый проект не создавался — только целевой.
    expect((await dstStorage.projects.list()).map((p) => p.name)).toEqual(['Цель']);
  });

  it('--dry-run: валидирует архив, печатает план и ничего не создаёт', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const dst = join(tmpDir, 'dry-dst');
    await mkdir(dst, { recursive: true });
    const logs: string[] = [];
    const result = await importProject({
      dataDir: dst,
      archive: exported.path,
      dryRun: true,
      log: (m) => logs.push(m),
    });

    expect(result.sessionsImported).toBe(2);
    expect(result.messagesImported).toBe(2);
    expect(logs.join('\n')).toContain('dry-run');

    const dstStorage = createFileStorage({ dataDir: dst });
    expect(await dstStorage.projects.list()).toHaveLength(0);
    expect(await dstStorage.sessions.list()).toHaveLength(0);
  });

  it('без --dry-run и без --yes: отказ, ничего не создано', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const dst = join(tmpDir, 'noyes');
    await mkdir(dst, { recursive: true });

    const error = await importProject({ dataDir: dst, archive: exported.path }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('confirmation-required');

    const dstStorage = createFileStorage({ dataDir: dst });
    expect(await dstStorage.projects.list()).toHaveLength(0);
    expect(await dstStorage.sessions.list()).toHaveLength(0);
  });

  it('битый архив: испорченный байт → invalid-archive/checksum-mismatch', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const buffer = await readFile(exported.path);
    const middle = Math.floor(buffer.length / 2);
    buffer[middle] = (buffer[middle] as number) ^ 0xff;
    const corrupted = join(tmpDir, 'corrupted.synth-project.tar.gz');
    await writeFile(corrupted, buffer);

    const dst = join(tmpDir, 'corrupt-dst');
    const error = await importProject({ dataDir: dst, archive: corrupted, yes: true }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect(['invalid-archive', 'checksum-mismatch']).toContain((error as ProjectPortableError).code);
  });

  it('archive-«бомба»: заявленный объём записи превышает лимит → invalid-archive, ничего не создано', async () => {
    // Заголовок записи обещает 1 ГиБ, а в архиве — 8 байт: разбор обязан
    // оборваться на заголовке, не распаковывая содержимое.
    const bomb = join(tmpDir, 'bomb.synth-project.tar.gz');
    await writeFile(bomb, buildBombArchive(1024 * 1024 * 1024));

    const dst = join(tmpDir, 'bomb-dst');
    const error = await importProject({ dataDir: dst, archive: bomb, yes: true }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('invalid-archive');
    expect((error as ProjectPortableError).message).toMatch(/лимиты импорта/);

    const dstStorage = createFileStorage({ dataDir: dst });
    expect(await dstStorage.projects.list()).toHaveLength(0);
    expect(await dstStorage.sessions.list()).toHaveLength(0);
  });

  it('лимиты импорта переопределяются через options (fail-closed по умолчанию)', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    // Суммарный объём меньше реального архива → отказ.
    const tooSmall = await importProject({
      dataDir: join(tmpDir, 'limit-dst'),
      archive: exported.path,
      yes: true,
      limits: { maxTotalBytes: 16 },
    }).catch((err: unknown) => err);
    expect(tooSmall).toBeInstanceOf(ProjectPortableError);
    expect((tooSmall as ProjectPortableError).code).toBe('invalid-archive');
    expect((tooSmall as ProjectPortableError).message).toMatch(/лимиты импорта/);

    // С теми же лимитами, но с запасом — импорт проходит (лимит не мешает).
    const ok = await importProject({
      dataDir: join(tmpDir, 'limit-ok-dst'),
      archive: exported.path,
      yes: true,
      limits: { maxTotalBytes: 64 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024 },
    });
    expect(ok.sessionsImported).toBeGreaterThan(0);
  });

  it('sha256 в манифесте не совпадает → checksum-mismatch', async () => {
    const archive = await craftArchive(
      tmpDir,
      [{ path: 'project.json', content: '{}' }],
      craftManifest([{ path: 'project.json', size: 2, sha256: 'deadbeef'.repeat(8) }]),
    );
    const error = await importProject({ dataDir: join(tmpDir, 'cs-dst'), archive, yes: true }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('checksum-mismatch');
  });

  it('manifest.json не JSON → invalid-archive', async () => {
    const archive = await craftArchive(
      tmpDir,
      [{ path: 'project.json', content: '{}' }],
      Buffer.from('{ это не json', 'utf-8'),
    );
    const error = await importProject({ dataDir: join(tmpDir, 'bad-manifest'), archive, yes: true }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('invalid-archive');
  });

  it('архив без manifest.json → invalid-archive', async () => {
    const archive = await craftArchive(tmpDir, [{ path: 'project.json', content: '{}' }], null);
    const error = await importProject({ dataDir: join(tmpDir, 'no-manifest'), archive, yes: true }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('invalid-archive');
  });

  it('секреты не попадают в архив', async () => {
    const fixture = await makeProject(src, 'Проект A');
    await mkdir(join(src, 'secrets'), { recursive: true, mode: 0o700 });
    await writeFile(join(src, 'secrets', 'master.key'), 'TOPSECRETVALUE', 'utf-8');

    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const files: Array<{ path: string; content: string }> = [];
    await readTarGz(exported.path, (entry) => {
      if (entry.type === 'file') files.push({ path: entry.path, content: entry.content.toString('utf-8') });
    });

    expect(files.some((f) => f.path === 'secrets' || f.path.startsWith('secrets/'))).toBe(false);
    expect(files.some((f) => f.path === 'master.key' || f.path.endsWith('/master.key'))).toBe(false);
    expect(files.some((f) => f.content.includes('TOPSECRETVALUE'))).toBe(false);
  });

  it('ADR-105 Ф4: внешние доступы (токены) не попадают в портативный архив проекта', async () => {
    const fixture = await makeProject(src, 'Проект A');
    // Файл доступов к коннекторам лежит в `secrets/oauth/` (ADR-105 Ф1) —
    // в перенос проекта он не входит ни при каких флагах.
    const oauthDir = join(src, 'secrets', 'oauth');
    await mkdir(oauthDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(oauthDir, 'credentials.json'),
      JSON.stringify({
        schemaVersion: 1,
        credentials: [
          {
            id: 'extc_1',
            provider: 'google',
            clientId: 'client-123',
            scopes: [],
            owner: { kind: 'local', id: 'local' },
            secretEnc: 'enc:v1:AAA',
            status: 'active',
            createdBy: 'local',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf-8',
    );

    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });
    const files = await readArchiveFiles(exported.path);

    // Ни файла доступов, ни каталога `secrets/` в архиве нет.
    expect([...files.keys()].some((path) => path.startsWith('secrets/'))).toBe(false);
    expect([...files.keys()].some((path) => path.includes('oauth'))).toBe(false);
    // В payload сессий нет ни токена, ни полей доступа.
    for (const payload of sessionPayloads(files)) {
      expect(payload).not.toContain('extc_1');
      expect(payload).not.toContain('secretEnc');
      expect(payload).not.toContain('secret_enc');
      expect(payload).not.toContain('enc:v1:');
    }
  });

  it('security-фикс 0.11.3: по умолчанию карта обфускации и metadata.secrets вырезаны из payload сессий', async () => {
    const fixture = await makeProject(src, 'Проект A');

    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });
    const files = await readArchiveFiles(exported.path);
    const payloads = sessionPayloads(files);

    expect(payloads.length).toBe(2);
    for (const payload of payloads) {
      // Ни camelCase (переносимый payload), ни snake_case (файловое хранилище).
      expect(payload).not.toContain('obfuscationMap');
      expect(payload).not.toContain('obfuscation_map');
      // Реальные значения плейсхолдеров в metadata сообщения.
      expect(payload).not.toContain(REAL_SECRET);
      expect(payload).not.toContain('"secrets"');
    }
  });

  it('регресс: карта обфускации и metadata.secrets вырезаны и из checkpoints[].messages[]', async () => {
    const fixture = await makeProject(src, 'Проект A');

    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });
    const files = await readArchiveFiles(exported.path);

    const sessionFile = [...files.entries()]
      .find(([path]) => path === `sessions/${fixture.sessionIds[0]}.json`);
    expect(sessionFile).toBeDefined();
    const payload = JSON.parse(sessionFile![1]) as {
      obfuscationMap?: unknown;
      checkpoints?: Array<{ messages?: Array<{ metadata?: Record<string, unknown> }> }>;
    };
    // Карта обфускации убрана из payload сессии.
    expect(payload.obfuscationMap).toBeUndefined();
    // Секрет в снимке истории (чекпоинте) убран — а сам чекпоинт сохранён.
    expect(payload.checkpoints).toHaveLength(1);
    expect(payload.checkpoints![0]!.messages).toHaveLength(1);
    expect(payload.checkpoints![0]!.messages![0]!.metadata?.secrets).toBeUndefined();
    expect(sessionFile![1]).not.toContain(REAL_SECRET);
  });

  it('security-фикс 0.11.3: --with-secrets возвращает карту обфускации; факт — в аудите export.created', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const audit = new MemoryMaintenanceAuditRepository();

    const exported = await exportProject({
      dataDir: src,
      projectId: fixture.projectId,
      out: tmpDir,
      withSecrets: true,
      audit,
      actor: 'cli',
    });

    const files = await readArchiveFiles(exported.path);
    const payloads = sessionPayloads(files);
    expect(payloads.some((p) => p.includes(REAL_SECRET))).toBe(true);
    expect(payloads.some((p) => p.includes('obfuscationMap'))).toBe(true);

    const created = (await audit.list()).find((e) => e.op === 'export.created');
    expect(created?.details?.withSecrets).toBe(true);
  });

  it('security-фикс 0.11.3: в аудите export.created без opt-in — withSecrets=false', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const audit = new MemoryMaintenanceAuditRepository();

    await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir, audit, actor: 'cli' });

    const created = (await audit.list()).find((e) => e.op === 'export.created');
    expect(created?.details?.withSecrets).toBe(false);
  });

  it('импорт архива с картой обфускации (привилегированный opt-in) — карта восстанавливается', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({
      dataDir: src,
      projectId: fixture.projectId,
      out: tmpDir,
      withSecrets: true,
    });

    const dst = join(tmpDir, 'secrets-dst');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });

    const sessions = await new SessionManager(createFileStorage({ dataDir: dst }).sessions)
      .listSessionsWithMessages({ projectId: result.projectId });
    const withMap = sessions.find((s) => s.obfuscationMap);
    expect(withMap?.obfuscationMap?.[PLACEHOLDER]).toBe(REAL_SECRET);
  });

  it('сессии с origin remote не экспортируются (счётчик/предупреждение)', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const storage = createFileStorage({ dataDir: src });
    const manager = new SessionManager(storage.sessions);
    const remote = await manager.createSession({ title: 'Remote', projectId: fixture.projectId });
    const originalId = remote.id;
    remote.id = 'remote:xyz';
    (remote as unknown as { origin?: string }).origin = 'remote';
    await storage.sessions.save(remote);
    await storage.sessions.delete(originalId);

    const logs: string[] = [];
    const exported = await exportProject({
      dataDir: src,
      projectId: fixture.projectId,
      out: tmpDir,
      log: (m) => logs.push(m),
    });

    expect(exported.sessions).toBe(2);
    expect(logs.join('\n')).toContain('удалённ');
  });

  it('--with-workspace: файл восстанавливается; без флага workspace не создаётся', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const srcStorage = createFileStorage({ dataDir: src });
    const project = await srcStorage.projects.load(fixture.projectId);
    project!.workspace = 'proj-a';
    await srcStorage.projects.save(project!);
    await mkdir(join(src, 'workspaces', 'proj-a'), { recursive: true });
    await writeFile(join(src, 'workspaces', 'proj-a', 'readme.txt'), 'hello', 'utf-8');

    const exported = await exportProject({
      dataDir: src,
      projectId: fixture.projectId,
      out: tmpDir,
      withWorkspace: true,
    });
    expect(exported.withWorkspace).toBe(true);

    const dst = join(tmpDir, 'ws-dst');
    await mkdir(dst, { recursive: true });
    const result = await importProject({
      dataDir: dst,
      archive: exported.path,
      withWorkspace: true,
      yes: true,
    });
    expect(result.workspaceRestored).toBe(true);

    const dstStorage = createFileStorage({ dataDir: dst });
    const dstProject = await dstStorage.projects.load(result.projectId);
    expect(dstProject?.workspace).toBeTruthy();
    const restored = await readFile(join(dst, 'workspaces', dstProject!.workspace as string, 'readme.txt'), 'utf-8');
    expect(restored).toBe('hello');

    // Без флага workspace не создаётся.
    const dst2 = join(tmpDir, 'ws-dst-2');
    await mkdir(dst2, { recursive: true });
    const result2 = await importProject({ dataDir: dst2, archive: exported.path, yes: true });
    expect(result2.workspaceRestored).toBe(false);
    const dst2Storage = createFileStorage({ dataDir: dst2 });
    const dst2Project = await dst2Storage.projects.load(result2.projectId);
    expect(dst2Project?.workspace).toBeUndefined();
    await expect(stat(join(dst2, 'workspaces'))).rejects.toThrow();
  });

  it('security-фикс 0.11.3 (R3): запись workspace через симлинк в каталоге отклоняется, файл вне workspace не создан', async () => {
    const dst = join(tmpDir, 'symlink-dir-dst');
    await mkdir(dst, { recursive: true });
    const dstStorage = createFileStorage({ dataDir: dst });
    const target = dstStorage.projects.create('Target', 'local');
    target.workspace = 'ws-target';
    await dstStorage.projects.save(target);

    // Каталог вне workspace + симлинк на него внутри workspace.
    const outsideDir = join(tmpDir, 'outside-dir');
    await mkdir(outsideDir, { recursive: true });
    const wsDir = join(dst, 'workspaces', 'ws-target');
    await mkdir(wsDir, { recursive: true });
    await symlink(outsideDir, join(wsDir, 'escape'));

    const payload = 'PWNED';
    const archive = await craftArchive(
      tmpDir,
      [
        { path: 'project.json', content: '{}' },
        { path: 'workspace/escape/pwned.txt', content: payload },
      ],
      craftManifest(
        [
          { path: 'project.json', size: 2, sha256: createHash('sha256').update('{}').digest('hex') },
          {
            path: 'workspace/escape/pwned.txt',
            size: payload.length,
            sha256: createHash('sha256').update(payload).digest('hex'),
          },
        ],
        { withWorkspace: true },
      ),
    );

    const error = await importProject({
      dataDir: dst,
      archive,
      mergeInto: target.id,
      withWorkspace: true,
      yes: true,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('invalid-archive');
    // Файл ВНЕ workspace не создан.
    await expect(stat(join(outsideDir, 'pwned.txt'))).rejects.toThrow();
  });

  it('security-фикс 0.11.3 (R3): симлинк в качестве финальной цели отклоняется', async () => {
    const dst = join(tmpDir, 'symlink-file-dst');
    await mkdir(dst, { recursive: true });
    const dstStorage = createFileStorage({ dataDir: dst });
    const target = dstStorage.projects.create('Target', 'local');
    target.workspace = 'ws-target';
    await dstStorage.projects.save(target);

    const outsideDir = join(tmpDir, 'outside-file');
    await mkdir(outsideDir, { recursive: true });
    const wsDir = join(dst, 'workspaces', 'ws-target');
    await mkdir(wsDir, { recursive: true });
    await symlink(join(outsideDir, 'target.txt'), join(wsDir, 'link.txt'));

    const payload = 'PWNED';
    const archive = await craftArchive(
      tmpDir,
      [
        { path: 'project.json', content: '{}' },
        { path: 'workspace/link.txt', content: payload },
      ],
      craftManifest(
        [
          { path: 'project.json', size: 2, sha256: createHash('sha256').update('{}').digest('hex') },
          {
            path: 'workspace/link.txt',
            size: payload.length,
            sha256: createHash('sha256').update(payload).digest('hex'),
          },
        ],
        { withWorkspace: true },
      ),
    );

    const error = await importProject({
      dataDir: dst,
      archive,
      mergeInto: target.id,
      withWorkspace: true,
      yes: true,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('invalid-archive');
    await expect(stat(join(outsideDir, 'target.txt'))).rejects.toThrow();
  });

  it('конфликт имён: авто-имя получает суффикс, явное --name → project-name-conflict', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exported = await exportProject({ dataDir: src, projectId: fixture.projectId, out: tmpDir });

    const dst = join(tmpDir, 'name-dst');
    await mkdir(dst, { recursive: true });
    const dstStorage = createFileStorage({ dataDir: dst });
    await dstStorage.projects.save(dstStorage.projects.create('Проект A', 'local'));

    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });
    const created = await dstStorage.projects.load(result.projectId);
    expect(created?.name).toBe('Проект A (2)');

    const error = await importProject({
      dataDir: dst,
      archive: exported.path,
      name: 'Проект A',
      yes: true,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ProjectPortableError);
    expect((error as ProjectPortableError).code).toBe('project-name-conflict');
  });

  it('аудит: export.created/import.applied пишутся; ошибка порта не ломает операцию', async () => {
    const fixture = await makeProject(src, 'Проект A');
    const exportAudit = new MemoryMaintenanceAuditRepository();
    const exported = await exportProject({
      dataDir: src,
      projectId: fixture.projectId,
      out: tmpDir,
      audit: exportAudit,
      actor: 'cli',
    });
    const exportedEntries = await exportAudit.list();
    const created = exportedEntries.find((e) => e.op === 'export.created');
    expect(created?.status).toBe('ok');
    expect(created?.actor).toBe('cli');
    expect(created?.details?.sessions).toBe(2);

    const dst = join(tmpDir, 'audit-dst');
    await mkdir(dst, { recursive: true });
    const importAudit = new MemoryMaintenanceAuditRepository();
    const result = await importProject({
      dataDir: dst,
      archive: exported.path,
      yes: true,
      audit: importAudit,
      actor: 'cli',
    });
    const applied = (await importAudit.list()).find((e) => e.op === 'import.applied');
    expect(applied?.status).toBe('ok');
    expect(applied?.details?.projectId).toBe(result.projectId);
    expect(applied?.details?.sessions).toBe(2);

    const broken: MaintenanceAuditRepository = {
      append: async () => {
        throw new Error('audit down');
      },
      list: async () => [],
      clear: async () => 0,
    };
    const robustDir = join(tmpDir, 'robust');
    await mkdir(robustDir, { recursive: true });
    const robust = await exportProject({
      dataDir: src,
      projectId: fixture.projectId,
      out: robustDir,
      audit: broken,
    });
    expect(robust.bytes).toBeGreaterThan(0);
    expect(createHash('sha256').update(await readFile(robust.path)).digest('hex')).toBeTruthy();
  });
});

/**
 * ADR-115: переносимость вложений сообщений в портативном архиве проекта.
 *
 * Архив формата 2 несёт байты вложений (`attachments/<sha2>/<sha256>`), адрес
 * content-addressed — части сообщений при импорте не переписываются; на объект
 * создаётся ссылка `blob_refs` (иначе GC счёл бы его сиротой). Архив версии 1
 * (без вложений) импортируется как раньше: медиа-части дают предупреждение.
 */
describe('portable: вложения сообщений (ADR-115)', () => {
  let tmpDir: string;
  let src: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-portable-attachments-'));
    src = join(tmpDir, 'src');
    await mkdir(src, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Конфиг вложений для тестов переноса. */
  function attachmentsConfig(): AttachmentsConfig {
    return {
      enabled: true,
      modalities: { image: true, pdf: true, audio: true, video: true },
      maxBytesPerFile: 1024 * 1024,
      maxFilesPerMessage: 10,
      maxBytesPerSession: 10 * 1024 * 1024,
      allowedMimePrefixes: ['image/', 'audio/', 'video/', 'application/pdf', 'text/'],
      workspaceFallback: true,
      gcDays: 30,
      // ADR-115: сжатие/миниатюры/chunked-загрузка — дефолты схемы.
      compression: defaultConfig.attachments.compression,
      thumbnail: defaultConfig.attachments.thumbnail,
      maxChunkBytes: defaultConfig.attachments.maxChunkBytes,
      maxActiveUploadsPerSession: defaultConfig.attachments.maxActiveUploadsPerSession,
      maxActiveUploads: defaultConfig.attachments.maxActiveUploads,
      maxStagingBytesPerOwner: defaultConfig.attachments.maxStagingBytesPerOwner,
      maxStagingObjectsPerOwner: defaultConfig.attachments.maxStagingObjectsPerOwner,
    };
  }

  /** Минимальный PNG (сигнатура + IHDR + IEND, CRC-заглушки). */
  function pngBytes(): Buffer {
    const chunk = (type: string, data: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
    };
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', Buffer.alloc(13, 1)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  }

  /** Проект с сессией, у сообщения — медиа-часть и объект в blob-хранилище. */
  async function makeProjectWithAttachment(name = 'С вложением') {
    const storage = createFileStorage({ dataDir: src });
    const service = new AttachmentService({ blobs: storage.blobs, config: attachmentsConfig() });
    const uploaded = await service.upload({ sessionId: 'tmp', bytes: pngBytes(), name: 'photo.png' });

    const project = storage.projects.create(name, 'local');
    await storage.projects.save(project);
    const manager = new SessionManager(storage.sessions, { projectStore: storage.projects });
    const session = await manager.createSession({ title: 'С фото', projectId: project.id });
    session.messages = [
      {
        id: 'm1',
        role: MessageRole.USER,
        seq: 1,
        origin: 'local',
        parts: [
          { id: 'text-1', type: 'text', data: 'смотри' },
          {
            id: 'part-1',
            type: 'image',
            data: {
              blobPath: uploaded.blobPath,
              sha256: uploaded.sha256,
              mime: uploaded.mime,
              size: uploaded.size,
              name: 'photo.png',
            },
          },
        ],
        content: 'смотри [image: photo.png]',
        createdAt: '2026-01-01T00:00:00.000Z',
        disabled: false,
        pinned: false,
        hidden: false,
      } as Message,
    ];
    await manager.saveSession(session);
    await storage.blobRefs.add({ blobPath: uploaded.blobPath, ownerKind: 'message', ownerId: 'm1' });

    const bytes = await storage.blobs.read(uploaded.blobPath);
    return { projectId: project.id, uploaded, bytes: bytes as Buffer };
  }

  it('экспорт кладёт байты вложений и объявляет формат 2', async () => {
    const { projectId, uploaded, bytes } = await makeProjectWithAttachment();
    const exported = await exportProject({ dataDir: src, projectId, out: tmpDir });

    expect(exported.attachments).toBe(1);
    const manifestRaw = await readFileFromTarGz(exported.path, 'manifest.json');
    const manifest = JSON.parse(manifestRaw?.toString('utf-8') ?? '{}') as {
      formatVersion: number;
      withAttachments: boolean;
      attachments: number;
    };
    expect(manifest.formatVersion).toBe(PROJECT_EXPORT_FORMAT_VERSION);
    expect(manifest.withAttachments).toBe(true);
    expect(manifest.attachments).toBe(1);

    const inArchive = await readFileFromTarGz(exported.path, uploaded.blobPath);
    expect(inArchive?.equals(bytes)).toBe(true);
  });

  it('импорт восстанавливает байты (sha256 совпадает), sidecar и blob_refs', async () => {
    const { projectId, uploaded, bytes } = await makeProjectWithAttachment();
    const exported = await exportProject({ dataDir: src, projectId, out: tmpDir });

    const dst = join(tmpDir, 'dst');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });

    expect(result.attachmentsImported).toBe(1);
    expect(result.attachmentsSkipped).toBe(0);
    expect(result.warnings).toEqual([]);

    const dstStorage = createFileStorage({ dataDir: dst });
    const restored = await dstStorage.blobs.read(uploaded.blobPath);
    expect(restored?.equals(bytes)).toBe(true);
    expect(createHash('sha256').update(restored as Buffer).digest('hex')).toBe(uploaded.sha256);
    // Sidecar пересоздан из данных части (имя файла переживает перенос).
    const sidecar = await dstStorage.blobs.read(`${uploaded.blobPath}.json`);
    expect(sidecar).toBeTruthy();
    expect(JSON.parse((sidecar as Buffer).toString('utf-8'))).toMatchObject({
      mime: 'image/png',
      name: 'photo.png',
      sha256: uploaded.sha256,
    });

    // Часть сообщения сохранена с тем же content-addressed путём.
    const sessions = await new SessionManager(dstStorage.sessions).listSessionsWithMessages({
      projectId: result.projectId,
    });
    expect(sessions).toHaveLength(1);
    const part = sessions[0]?.messages[0]?.parts.find((p) => p.type === 'image');
    expect((part?.data as Record<string, unknown>).blobPath).toBe(uploaded.blobPath);

    // Ссылка владельца объекта (GC не тронет живое вложение).
    expect(await dstStorage.blobRefs.listByOwner('message', 'm1')).toEqual([uploaded.blobPath]);
    expect(await dstStorage.blobRefs.countRefs(uploaded.blobPath)).toBe(1);
  });

  it('withAttachments: false — байты не переносятся, импорт сообщает о dangling', async () => {
    const { projectId, uploaded } = await makeProjectWithAttachment();
    const exported = await exportProject({
      dataDir: src,
      projectId,
      out: tmpDir,
      withAttachments: false,
    });
    expect(exported.attachments).toBe(0);
    expect(await readFileFromTarGz(exported.path, uploaded.blobPath)).toBeNull();

    const dst = join(tmpDir, 'dst-noattachments');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });

    expect(result.attachmentsImported).toBe(0);
    expect(result.attachmentsSkipped).toBe(1);
    expect(result.warnings.join('\n')).toContain('dangling');
    const dstStorage = createFileStorage({ dataDir: dst });
    expect(await dstStorage.blobs.exists(uploaded.blobPath)).toBe(false);
    // Сообщение и часть импортированы (импорт не падает).
    const sessions = await new SessionManager(dstStorage.sessions).listSessionsWithMessages({
      projectId: result.projectId,
    });
    expect(sessions[0]?.messages).toHaveLength(1);
  });

  it('архив формата 1 (без вложений) импортируется обратно совместимо', async () => {
    const sha = 'a'.repeat(64);
    const sessionPayload = {
      title: 'Старая сессия',
      messages: [
        {
          id: 'm-old',
          role: 'user',
          seq: 1,
          origin: 'local',
          parts: [
            {
              id: 'part-old',
              type: 'image',
              data: {
                blobPath: `attachments/${sha.slice(0, 2)}/${sha}`,
                sha256: sha,
                mime: 'image/png',
                size: 3,
                name: 'old.png',
              },
            },
          ],
          content: 'старое сообщение',
          createdAt: '2026-01-01T00:00:00.000Z',
          disabled: false,
          pinned: false,
          hidden: false,
        },
      ],
    };

    const staging = join(tmpDir, 'legacy');
    await mkdir(staging, { recursive: true });
    const projectPath = join(staging, 'project.json');
    const sessionPath = join(staging, 'session.json');
    await writeFile(projectPath, JSON.stringify({ name: 'Старый проект' }));
    await writeFile(sessionPath, JSON.stringify(sessionPayload));
    const files: Array<{ path: string; absPath: string }> = [
      { path: 'project.json', absPath: projectPath },
      { path: 'sessions/old.json', absPath: sessionPath },
    ];
    const entries = [];
    for (const file of files) {
      const content = await readFile(file.absPath);
      entries.push({
        path: file.path,
        size: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
    }
    const sources: ArchiveSource[] = files.map((file) => ({
      path: file.path,
      type: 'file',
      absPath: file.absPath,
      mode: 0o644,
    }));
    const archivePath = join(tmpDir, 'legacy-v1.synth-project.tar.gz');
    await writeTarGz(archivePath, sources, {
      extraFile: {
        path: 'manifest.json',
        content: Buffer.from(
          JSON.stringify({
            tool: 'synth-project-export',
            formatVersion: 1,
            exportedAt: '2026-01-01T00:00:00.000Z',
            instanceVersion: '0.12.0',
            project: { id: 'old-project', name: 'Старый проект' },
            sessions: 1,
            withWorkspace: false,
            entries,
          }),
        ),
      },
    });

    const dst = join(tmpDir, 'legacy-dst');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: archivePath, yes: true });

    expect(result.sessionsImported).toBe(1);
    expect(result.messagesImported).toBe(1);
    expect(result.attachmentsImported).toBe(0);
    expect(result.attachmentsSkipped).toBe(1);
    expect(result.warnings.join('\n')).toContain('dangling');

    const dstStorage = createFileStorage({ dataDir: dst });
    const sessions = await new SessionManager(dstStorage.sessions).listSessionsWithMessages({
      projectId: result.projectId,
    });
    const media = sessions[0]?.messages[0]?.parts.find((p) => p.type === 'image');
    expect((media?.data as Record<string, unknown>).blobPath).toBe(
      `attachments/${sha.slice(0, 2)}/${sha}`,
    );
  });
});

/**
 * ADR-140 Ф3 (переносы): состояние доступа проекта **не переносится** между
 * инстансами.
 *
 * Ось доступа (`members` кроме владельца, `groupMembers`, `everyoneRole`)
 * описывает права **людей и групп конкретного инстанса**: на другой инстанс
 * эти id не переносятся (у другого инстанса и людей/групп может не быть).
 * Поэтому импорт портативного архива создаёт проект в состоянии «только
 * автор» (`deriveProjectVisibility` → `author`), а `--merge-into` не меняет
 * состояние доступа целевого проекта.
 */
describe('portable: состояние доступа не переносится (ADR-140 Ф3)', () => {
  let tmpDir: string;
  let src: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-portable-access-'));
    src = join(tmpDir, 'src');
    await mkdir(src, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  /** Проект-источник с непустым состоянием доступа (участники, группа, публикация). */
  async function makeSharedProject(name = 'Общий проект'): Promise<string> {
    const storage = createFileStorage({ dataDir: src });
    const project = storage.projects.create(name, 'local', {
      description: 'описание проекта',
      members: { 'user-2': ProjectRole.EDITOR, 'user-3': ProjectRole.VIEWER },
      groupMembers: { 'team-a': ProjectRole.VIEWER },
      everyoneRole: ProjectRole.VIEWER,
    });
    await storage.projects.save(project);
    return project.id;
  }

  it('импорт в новый проект: у проекта только автор (visibility=author)', async () => {
    const projectId = await makeSharedProject();
    const exported = await exportProject({ dataDir: src, projectId, out: tmpDir });

    const dst = join(tmpDir, 'dst');
    await mkdir(dst, { recursive: true });
    const result = await importProject({
      dataDir: dst,
      archive: exported.path,
      yes: true,
      ownerId: 'importer',
    });

    const dstStorage = createFileStorage({ dataDir: dst });
    const imported = await dstStorage.projects.load(result.projectId);
    expect(imported).toBeTruthy();
    // Владелец нового проекта — импортирующий, а не автор исходного.
    expect(imported!.ownerId).toBe('importer');
    // Участники — только владелец: чужие гранты не перенесены.
    expect(imported!.members).toEqual({ importer: ProjectRole.OWNER });
    expect(Object.keys(imported!.members)).toEqual(['importer']);
    // Грантов группам и публикации «всем пользователям» нет.
    expect(imported!.groupMembers).toBeUndefined();
    expect(imported!.everyoneRole).toBeUndefined();
    // Производная видимость — «только автор».
    expect(deriveProjectVisibility(imported!)).toBe('author');
  });

  it('импорт без явного ownerId: владелец — локальный пользователь, грантов нет', async () => {
    const projectId = await makeSharedProject();
    const exported = await exportProject({ dataDir: src, projectId, out: tmpDir });

    const dst = join(tmpDir, 'dst-default-owner');
    await mkdir(dst, { recursive: true });
    const result = await importProject({ dataDir: dst, archive: exported.path, yes: true });

    const dstStorage = createFileStorage({ dataDir: dst });
    const imported = await dstStorage.projects.load(result.projectId);
    expect(imported!.ownerId).toBe('local');
    expect(imported!.members).toEqual({ local: ProjectRole.OWNER });
    expect(imported!.groupMembers).toBeUndefined();
    expect(imported!.everyoneRole).toBeUndefined();
    expect(deriveProjectVisibility(imported!)).toBe('author');
  });

  it('--merge-into: состояние доступа целевого проекта не меняется', async () => {
    const projectId = await makeSharedProject();
    const exported = await exportProject({ dataDir: src, projectId, out: tmpDir });

    const dst = join(tmpDir, 'merge-dst');
    await mkdir(dst, { recursive: true });
    const dstStorage = createFileStorage({ dataDir: dst });
    const target = dstStorage.projects.create('Цель', 'target-owner', {
      members: { 'target-member': ProjectRole.VIEWER },
      groupMembers: { 'team-b': ProjectRole.EDITOR },
    });
    await dstStorage.projects.save(target);

    const result = await importProject({
      dataDir: dst,
      archive: exported.path,
      mergeInto: target.id,
      yes: true,
    });

    expect(result.projectId).toBe(target.id);
    const after = await dstStorage.projects.load(target.id);
    // Владелец и состояние доступа цели — прежние.
    expect(after!.ownerId).toBe('target-owner');
    expect(after!.members).toEqual({
      'target-owner': ProjectRole.OWNER,
      'target-member': ProjectRole.VIEWER,
    });
    expect(after!.groupMembers).toEqual({ 'team-b': ProjectRole.EDITOR });
    expect(after!.everyoneRole).toBeUndefined();
    // Гранты источника не просочились в цель.
    expect(after!.members).not.toHaveProperty('user-2');
    expect(after!.members).not.toHaveProperty('user-3');
    expect(after!.groupMembers).not.toHaveProperty('team-a');
    // Видимость цели — от её собственного состояния доступа.
    expect(deriveProjectVisibility(after!)).toBe('selected');
  });

  /**
   * ADR-140 Ф3: состояние доступа в портативный архив **не попадает** —
   * импорт его и так игнорирует, а id пользователей/групп чужого инстанса в
   * переносимом архиве бессмысленны. Решение принято (ADR-140 Ф3): в
   * `project.json` нет `members`/`group_members`/`everyone_role`.
   */
  it('экспорт: в архиве нет состояния доступа (ADR-140 Ф3)', async () => {
    const projectId = await makeSharedProject();
    const exported = await exportProject({ dataDir: src, projectId, out: tmpDir });

    const projectJson = await readFileFromTarGz(exported.path, 'project.json');
    const dto = JSON.parse(projectJson?.toString('utf-8') ?? '{}') as Record<string, unknown>;
    expect(dto).not.toHaveProperty('members');
    expect(dto).not.toHaveProperty('group_members');
    expect(dto).not.toHaveProperty('everyone_role');
    expect(dto).not.toHaveProperty('visibility');
    // Содержимое проекта в архиве остаётся.
    expect(dto.name).toBe('Общий проект');
    expect(dto.description).toBe('описание проекта');
  });
});
