import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPacksRoutes } from './packs.js';
import { FilePackStore } from '../../storage/file-pack-store.js';
import { FilePipelineStore } from '../../storage/file-pipeline-store.js';
import { McpRegistryStore } from '../../storage/mcp-registry-store.js';
import { RouteRuleStore } from '../../storage/route-rule-store.js';
import { JsonStore } from '../../storage/json-store.js';
import { SkillService } from '../../engine/skills/service.js';
import { ContextConfig } from '../../engine/context/config.js';
import type { PackInstallation } from '../../storage/ports/pack-repository.js';
import type { ContextFileRepository } from '../../storage/ports/context-file-repository.js';
import type { EventRouteRepository } from '../../storage/ports/event-route-repository.js';
import type { McpRegistryRepository } from '../../storage/ports/mcp-registry-repository.js';
import type { PipelineRepository } from '../../storage/ports/pipeline-repository.js';
import type { AgentDefinition } from '@itphx/synth-shared';
import type { PacksChangedHook } from '../../events/packs-events.js';

/**
 * PROP-165 §3: UI-панели аддона в реестре установок — `provides.ui` в DTO и
 * поле `uiBaseUrl` записи пака (адрес стенда UI; не в манифесте).
 */
type PackDetailBody = PackInstallation & {
  authority?: unknown;
  ui?: {
    basePath: string;
    singleTab: boolean;
    panels: Array<{ id: string; title: string; icon?: string; path: string; scope: string }>;
  };
};
interface PackListBody {
  packs: PackDetailBody[];
}
interface PackErrorBody {
  error: { code: string; message?: string; problems: string[] };
}

/** Манифест с пайплайном (требует одобрения) — для проверки `pending_approval`. */
const MANIFEST = {
  name: 'synth-media',
  version: '1.0.0',
  kind: 'pack',
  packType: 'automation',
  description: 'Медиа-пак',
  provides: {
    skills: [{ name: 'media-draft', path: 'skills/media-draft' }],
    mcp: [],
    agents: [],
    pipelines: [{ id: 'publication', path: 'pipelines/publication.yaml' }],
  },
};
const FILES: Record<string, string> = {
  'skills/media-draft/SKILL.md':
    '---\nname: media-draft\ndescription: Черновик медиа-поста\n---\n\nТело скилла\n',
  'skills/media-draft/reference.md': 'Справочный материал скилла\n',
  'pipelines/publication.yaml':
    'id: publication\nname: Публикация\nsteps:\n' +
    '  - id: draft\n    agent: publisher\n    waitsFor:\n' +
    '      source: synth-media\n      type: draft_approved\n',
};
function installBody(manifest: unknown = MANIFEST, files: Record<string, string> = FILES) {
  return { manifest, files };
}

/**
 * Мок auth: как standalone `requireAuth` — локальный владелец с ролью ADMIN
 * (`createLocalAuth` кладёт `{id:'local', username:'local', roles:['ADMIN']}`).
 */
function createMockAuth(
  user: { id: string; username?: string; roles: string[] } = {
    id: 'local',
    username: 'local',
    roles: ['ADMIN'],
  },
) {
  return {
    getCurrentUser: () => user,
    requireAuth: async (c: Context, next: Next) => {
      c.set('user', user);
      await next();
    },
  };
}

describe('PROP-165 §3: UI-панели аддона — ui / uiBaseUrl', () => {
  let tmpDir: string;
  let packStore: FilePackStore;
  let pipelineStore: FilePipelineStore;
  let mcpRegistry: McpRegistryStore;
  let routeRules: RouteRuleStore;
  let agentStore: JsonStore<AgentDefinition>;
  let skillService: SkillService;
  let contextConfig: ContextConfig;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-packs-ui-test-'));
    packStore = new FilePackStore({ dataDir: tmpDir });
    pipelineStore = new FilePipelineStore({ dataDir: tmpDir });
    mcpRegistry = new McpRegistryStore({ dataDir: tmpDir });
    routeRules = new RouteRuleStore({ dataDir: tmpDir });
    agentStore = new JsonStore<AgentDefinition>({ dataDir: tmpDir, subdir: 'agents' });
    skillService = new SkillService({ dataDir: tmpDir });
    contextConfig = new ContextConfig({ userDataDir: join(tmpDir, 'context') });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function createTestApp(
    over: {
      onPacksChanged?: PacksChangedHook;
      auth?: ReturnType<typeof createMockAuth>;
      isAdminCaller?: (c: Context) => boolean;
    } = {},
  ) {
    const { onPacksChanged, auth, isAdminCaller } = over;
    const app = new Hono();
    app.route(
      '/api/v2/packs',
      createPacksRoutes(
        auth ?? createMockAuth(),
        {
          packs: packStore,
          pipelines: pipelineStore as unknown as PipelineRepository,
          skills: skillService,
          mcpRegistry: mcpRegistry as unknown as McpRegistryRepository,
          agents: agentStore,
          roleFiles: contextConfig as unknown as ContextFileRepository,
          routes: routeRules as unknown as EventRouteRepository,
        },
        {
          ...(onPacksChanged ? { onPacksChanged } : {}),
          ...(isAdminCaller ? { isAdminCaller } : {}),
        },
      ),
    );
    return app;
  }

  /** Манифест аддона с UI-панелью (без capability-грантов — ставится сразу). */
  const UI_MANIFEST = {
    name: 'synth-media',
    version: '1.0.0',
    kind: 'addon',
    description: 'Медиа-надстройка с UI',
    provides: {
      ui: {
        basePath: '/ui',
        panels: [
          { id: 'drafts', title: 'Черновики', icon: 'newspaper', path: '/#/drafts', scope: 'project' },
          { id: 'presenter', title: 'Показ', path: '/present', scope: 'global' },
        ],
      },
    },
  };
  const UI_FILES = {};
  const UI_BASE_URL = 'https://addon.example.test';

  it('GET / и GET /:name отдают ui и uiBaseUrl; нормализация завершающего «/»', async () => {
    const app = createTestApp();
    const res = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: UI_MANIFEST,
        files: UI_FILES,
        uiBaseUrl: `${UI_BASE_URL}/`,
      }),
    });
    expect(res.status).toBe(201);

    const list = await app.request('/api/v2/packs');
    const listBody = (await list.json()) as PackListBody;
    expect(listBody.packs[0]!.ui).toEqual({
      basePath: '/ui',
      singleTab: false,
      panels: [
        { id: 'drafts', title: 'Черновики', icon: 'newspaper', path: '/#/drafts', scope: 'project' },
        { id: 'presenter', title: 'Показ', path: '/present', scope: 'global' },
      ],
    });
    expect(listBody.packs[0]!.uiBaseUrl).toBe(UI_BASE_URL);

    const one = await app.request('/api/v2/packs/synth-media');
    const oneBody = (await one.json()) as PackDetailBody;
    expect(oneBody.ui!.basePath).toBe('/ui');
    expect(oneBody.ui!.singleTab).toBe(false);
    expect(oneBody.ui!.panels.map((panel) => panel.id)).toEqual(['drafts', 'presenter']);
    expect(oneBody.uiBaseUrl).toBe(UI_BASE_URL);

    // Запись реестра хранит нормализованный адрес.
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBe(UI_BASE_URL);
  });

  it('provides.ui.singleTab: true попадает в DTO пака (GET / и GET /:name)', async () => {
    const app = createTestApp();
    const manifest = {
      ...UI_MANIFEST,
      provides: {
        ui: { ...UI_MANIFEST.provides.ui, singleTab: true },
      },
    };
    const res = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest, files: UI_FILES }),
    });
    expect(res.status).toBe(201);

    const list = await app.request('/api/v2/packs');
    const listBody = (await list.json()) as PackListBody;
    expect(listBody.packs[0]!.ui!.singleTab).toBe(true);

    const one = await app.request('/api/v2/packs/synth-media');
    const oneBody = (await one.json()) as PackDetailBody;
    expect(oneBody.ui!.singleTab).toBe(true);
  });

  it('без панелей (`panels: []`) поле ui в DTO не появляется', async () => {
    const app = createTestApp();
    const manifest = {
      ...UI_MANIFEST,
      provides: {
        ui: { basePath: '/ui', panels: [] },
        skills: [{ name: 'media-draft', path: 'skills/media-draft' }],
      },
    };
    const res = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest,
        files: {
          'skills/media-draft/SKILL.md':
            '---\nname: media-draft\ndescription: Черновик\n---\n\nТело\n',
        },
      }),
    });
    expect(res.status).toBe(201);
    const list = await app.request('/api/v2/packs');
    const listBody = (await list.json()) as PackListBody;
    expect(listBody.packs[0]!.ui).toBeUndefined();
    expect(listBody.packs[0]!.uiBaseUrl).toBeUndefined();
  });

  it('uiBaseUrl в теле установки: pending_approval хранит адрес, approve его не теряет', async () => {
    const app = createTestApp();
    const res = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...installBody(), uiBaseUrl: UI_BASE_URL }),
    });
    expect(res.status).toBe(202);
    const pending = await packStore.get('synth-media');
    expect(pending?.status).toBe('pending_approval');
    expect(pending?.uiBaseUrl).toBe(UI_BASE_URL);

    const approve = await app.request('/api/v2/packs/synth-media/approve', { method: 'POST' });
    expect(approve.status).toBe(200);
    const approved = await packStore.get('synth-media');
    expect(approved?.status).toBe('active');
    expect(approved?.uiBaseUrl).toBe(UI_BASE_URL);
  });

  it('повторная установка без uiBaseUrl сохраняет прежний адрес; null очищает', async () => {
    const app = createTestApp();
    await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES, uiBaseUrl: UI_BASE_URL }),
    });
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBe(UI_BASE_URL);

    // Переустановка без поля — адрес сохраняется.
    const again = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES }),
    });
    expect(again.status).toBe(201);
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBe(UI_BASE_URL);

    // Явный null — поле снимается.
    const cleared = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES, uiBaseUrl: null }),
    });
    expect(cleared.status).toBe(201);
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBeUndefined();
  });

  it('невалидный uiBaseUrl в теле установки → 400 VALIDATION_ERROR со списком problems', async () => {
    const app = createTestApp();
    for (const uiBaseUrl of [
      'not a url',
      'ftp://addon.example.test',
      'https://user:pass@x.test',
      'https://user@x.test',
      `https://a.test/${'x'.repeat(600)}`,
    ]) {
      const res = await app.request('/api/v2/packs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES, uiBaseUrl }),
      });
      expect(res.status, uiBaseUrl).toBe(400);
      const body = (await res.json()) as PackErrorBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
      expect(body.error.problems.length).toBeGreaterThan(0);
    }
  });

  it('PUT /:name/ui-base-url: 200 (DTO как GET /:name), событие packs.updated action update', async () => {
    const events: Array<{ packName?: string; action: string }> = [];
    const app = createTestApp({ onPacksChanged: (info) => events.push(info) });
    await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES }),
    });
    events.length = 0;

    const res = await app.request('/api/v2/packs/synth-media/ui-base-url', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uiBaseUrl: 'https://addon.example.test/base/' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PackDetailBody;
    expect(body.uiBaseUrl).toBe('https://addon.example.test/base');
    expect(body.ui!.panels).toHaveLength(2);
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBe('https://addon.example.test/base');
    expect(events).toEqual([{ packName: 'synth-media', action: 'update' }]);

    // Снятие через null.
    const removed = await app.request('/api/v2/packs/synth-media/ui-base-url', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uiBaseUrl: null }),
    });
    expect(removed.status).toBe(200);
    const removedBody = (await removed.json()) as PackDetailBody;
    expect(removedBody.uiBaseUrl).toBeUndefined();
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBeUndefined();
    expect(events).toHaveLength(2);
  });

  it('uiBaseUrl в теле установки — только ADMIN: не-ADMIN (scoped-кредит) с полем → 403 FORBIDDEN, без поля — можно', async () => {
    // Не-ADMIN (как service-key со scope automation:install: roles:['USER']).
    const nonAdmin = createMockAuth({ id: 'service:svc1', username: 'installer', roles: ['USER'] });
    const app = createTestApp({ auth: nonAdmin });
    for (const uiBaseUrl of [UI_BASE_URL, null, '']) {
      const res = await app.request('/api/v2/packs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES, uiBaseUrl }),
      });
      expect(res.status, String(uiBaseUrl)).toBe(403);
      const body = (await res.json()) as PackErrorBody;
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.message).toBeTruthy();
    }
    expect(await packStore.get('synth-media')).toBeNull();

    // Без поля uiBaseUrl — установка как раньше.
    const ok = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES }),
    });
    expect(ok.status).toBe(201);
  });

  it('uiBaseUrl в теле установки: явный isAdminCaller-опт и standalone createLocalAuth (владелец ADMIN)', async () => {
    const nonAdmin = createMockAuth({ id: 'u1', username: 'user', roles: ['USER'] });
    const overridden = createTestApp({ auth: nonAdmin, isAdminCaller: () => true });
    const over = await overridden.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES, uiBaseUrl: UI_BASE_URL }),
    });
    expect(over.status).toBe(201);
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBe(UI_BASE_URL);

    // Настоящий standalone requireAuth: Bearer-ключ → local с ролями ['ADMIN'].
    const { createLocalAuth } = await import('../../auth/local.js');
    const auth = createLocalAuth({ apiKey: 'local-key' });
    const app = createTestApp({ auth: auth as unknown as ReturnType<typeof createMockAuth> });
    const res = await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-key' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES, uiBaseUrl: UI_BASE_URL }),
    });
    expect(res.status).toBe(201);
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBe(UI_BASE_URL);
  });

  it('PUT /:name/ui-base-url: 400 невалидный URL, 404 нет пака', async () => {
    const events: Array<{ packName?: string; action: string }> = [];
    const app = createTestApp({ onPacksChanged: (info) => events.push(info) });

    const missing = await app.request('/api/v2/packs/absent/ui-base-url', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uiBaseUrl: UI_BASE_URL }),
    });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as PackErrorBody).error.code).toBe('NOT_FOUND');

    await app.request('/api/v2/packs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest: UI_MANIFEST, files: UI_FILES }),
    });
    events.length = 0;

    for (const uiBaseUrl of [
      'javascript:alert(1)',
      'https://x.test/a b',
      'ftp://x.test',
      'https://x.test/?q=1',
      'https://user:pass@x.test',
    ]) {
      const res = await app.request('/api/v2/packs/synth-media/ui-base-url', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uiBaseUrl }),
      });
      expect(res.status, uiBaseUrl).toBe(400);
      const body = (await res.json()) as PackErrorBody;
      expect(body.error.code).toBe('VALIDATION_ERROR');
    }
    // Невалидная правка записи не меняет и событий не публикует.
    expect((await packStore.get('synth-media'))?.uiBaseUrl).toBeUndefined();
    expect(events).toEqual([]);
  });
});
