/**
 * `GET /api/v2/agents?project_id=…` × проектный allowlist агентов
 * (`project.llm.allowedAgents`, п.13).
 *
 * Зачем фильтр в списке: селект агента — первое место, где человек узнаёт о
 * роли. Если allowlist не применить, UI предложит агента, а создание сессии
 * ответит `403 AGENT_FORBIDDEN` («вижу, выбрать могу, а ход не идёт»).
 *
 * `GET /all` (админ-витрина реестра) намеренно **не** фильтруется: по ней
 * настраивают сам allowlist проекта — скрывать там агентов значило бы «нельзя
 * внести в список то, чего не видно».
 *
 * Без `project_id` (или без опции `getProjectLlm`) поведение прежнее.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, Next } from 'hono';
import { Hono } from 'hono';
import { createAgentRoutes } from './agents.js';
import { JsonStore } from '../../storage/json-store.js';
import { DEFAULT_AGENT_ID } from '../../engine/agents/index.js';
import type { AgentDefinition, ProjectLlmSettings } from '@itphx/synth-shared';
import type { AuthKit } from '../../auth/local.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface AgentListBody {
  agents: Array<{ id: string }>;
  default_agent?: string;
}

describe('routes/agents: GET / — проектный allowlist агентов', () => {
  let tmpDir: string;
  let store: JsonStore<AgentDefinition>;
  /** Секции `llm` по id проекта: `undefined` — проекта нет/секции нет. */
  let projects: Map<string, ProjectLlmSettings | null>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-agents-project-llm-'));
    store = new JsonStore<AgentDefinition>({ dataDir: tmpDir, subdir: 'agents' });
    projects = new Map();
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeApp(opts: { getProjectLlm?: (projectId: string) => ProjectLlmSettings | null | undefined } = {}) {
    const app = new Hono();
    app.route('/api/v2/agents', createAgentRoutes(
      createMockAuth(),
      store,
      undefined,
      () => DEFAULT_AGENT_ID,
      opts.getProjectLlm ? { getProjectLlm: opts.getProjectLlm } : undefined,
    ));
    return app;
  }

  const withProjects = () => makeApp({ getProjectLlm: (id) => projects.get(id) ?? null });

  async function primaryIds(app: Hono, query = ''): Promise<string[]> {
    const res = await app.request(`/api/v2/agents${query}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as AgentListBody).agents.map((a) => a.id);
  }

  it('без project_id список не меняется', async () => {
    const app = withProjects();
    const all = await primaryIds(app);
    expect(all.length).toBeGreaterThan(1);
    expect(all).toContain(DEFAULT_AGENT_ID);
  });

  it('allowlist проекта сужает список до разрешённых агентов', async () => {
    const app = withProjects();
    const all = await primaryIds(app);
    // Берём двух основных агентов и разрешаем только их.
    const allowed = all.slice(0, 2);
    projects.set('proj-1', { allowedAgents: allowed });

    const filtered = await primaryIds(app, '?project_id=proj-1');
    expect(filtered).toEqual(allowed);
  });

  it('пустой список = «ограничения нет» (весь реестр)', async () => {
    const app = withProjects();
    const all = await primaryIds(app);
    projects.set('proj-1', { allowedAgents: [] });
    expect(await primaryIds(app, '?project_id=proj-1')).toEqual(all);
  });

  it('проект без секции llm ограничений не вводит', async () => {
    const app = withProjects();
    const all = await primaryIds(app);
    projects.set('proj-1', null);
    expect(await primaryIds(app, '?project_id=proj-1')).toEqual(all);
  });

  it('ошибка резолвера проекта не ломает список (best-effort)', async () => {
    const app = makeApp({
      getProjectLlm: () => { throw new Error('storage down'); },
    });
    const res = await app.request('/api/v2/agents?project_id=proj-1');
    expect(res.status).toBe(200);
    expect(((await res.json()) as AgentListBody).agents.length).toBeGreaterThan(0);
  });

  it('без опции getProjectLlm параметр project_id игнорируется', async () => {
    const bare = makeApp();
    const all = await primaryIds(bare);
    expect(await primaryIds(bare, '?project_id=proj-1')).toEqual(all);
  });

  it('default_agent — дефолт проекта, если инстансный в allowlist не входит', async () => {
    const app = withProjects();
    const all = await primaryIds(app);
    // Роль по умолчанию инстанса исключаем из списка — UI не должен
    // предвыбирать агента, которого проект отклонит.
    const projectDefault = all.find((id) => id !== DEFAULT_AGENT_ID)!;
    projects.set('proj-1', { defaultAgent: projectDefault, allowedAgents: [projectDefault] });

    const res = await app.request('/api/v2/agents?project_id=proj-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as AgentListBody;
    expect(body.agents.map((a) => a.id)).toEqual([projectDefault]);
    expect(body.default_agent).toBe(projectDefault);
  });

  it('GET /all не фильтруется: allowlist настраивают по полному реестру', async () => {
    const app = withProjects();
    const all = (await (await app.request('/api/v2/agents/all')).json()) as AgentListBody;
    projects.set('proj-1', { allowedAgents: [DEFAULT_AGENT_ID] });

    const res = await app.request('/api/v2/agents/all?project_id=proj-1');
    expect(res.status).toBe(200);
    const body = (await res.json()) as AgentListBody;
    expect(body.agents.map((a) => a.id)).toEqual(all.agents.map((a) => a.id));
  });
});
