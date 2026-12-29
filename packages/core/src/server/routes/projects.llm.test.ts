/**
 * п.13: дефолтный агент/модель проекта и allowlist агентов/моделей —
 * `POST /projects` / `PUT /projects/:id` (секция `llm`).
 *
 * Проверяется контракт записи, а не реализация резолверов:
 *  - пара задаётся **целиком** (половина — 400);
 *  - неизвестный агент/пара → 400 (каталог задан опцией `llmCatalog`);
 *  - модель, недоступная запрашивающему по ACL, в дефолт не попадает → 400;
 *  - дефолт обязан входить в собственный allowlist проекта → иначе 400;
 *  - пустые списки = «ограничения нет», `null`/`''` сбрасывают значение;
 *  - секция сохраняется и отдаётся в DTO, `PUT` без `llm` её не трогает;
 *  - успешная запись публикует `project.updated` (инвариант 27).
 *
 * Каталог (`llmCatalog`) — граница фабрики, как у `executor`/`browserProfile`:
 * не задан — проверки существования/доступа пропускаются, структура тела
 * валидируется всегда (тесты и встраивания без каталога).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import type { LlmPairRef } from '@itphx/synth-shared';
import { createProjectRoutes } from './projects.js';
import type { ProjectRoutesOptions } from './projects.js';
import { ProjectStore } from '../../storage/project-store.js';
import type { AuthKit } from '../../auth/local.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

/** DTO проекта: проверяем только секцию `llm` (остальное — не наш контракт). */
interface ProjectLlmDto {
  defaultAgent?: string;
  defaultModel?: { provider: string; model: string };
  allowedAgents?: string[];
  allowedModels?: LlmPairRef[];
  defaultReasoningLevel?: string;
  defaultMode?: string;
}

interface ProjectDto {
  id: string;
  llm: ProjectLlmDto | null;
}

/** Каталог как в проде: два агента; `p1/smart` — недоступна по ACL. */
const AGENTS = ['keeper', 'fixer'];
const MODELS: LlmPairRef[] = [
  { provider: 'p1', model: 'fast' },
  { provider: 'p1', model: 'plain' },
  { provider: 'p1', model: 'smart' },
];
const ACL_FORBIDDEN = 'p1/smart';

describe('routes/projects: project.llm — дефолты и allowlist', () => {
  let tmpDir: string;
  let store: ProjectStore;
  let app: Hono;
  let changes: Array<{ projectId: string; kind: string }>;

  /** Каталог валидации: агенты/пары + ACL, где `p1/smart` запрещена. */
  const llmCatalog: NonNullable<ProjectRoutesOptions['llmCatalog']> = {
    agents: () => AGENTS,
    models: () => MODELS,
    canUseModel: (_c: Context, pair: LlmPairRef) => `${pair.provider}/${pair.model}` !== ACL_FORBIDDEN,
  };

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-project-llm-'));
    store = new ProjectStore({ dataDir: tmpDir });
    changes = [];
    app = new Hono();
    app.route('/api/v2/projects', createProjectRoutes(createMockAuth(), store, undefined, {
      llmCatalog,
      onProjectChanged: (projectId: string, kind: string) => { changes.push({ projectId, kind }); },
    }));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  const json = { 'Content-Type': 'application/json' };

  async function create(llm?: unknown): Promise<Response> {
    return app.request('/api/v2/projects', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'P', ...(llm !== undefined ? { llm } : {}) }),
    });
  }

  async function createOk(llm?: unknown): Promise<ProjectDto> {
    const res = await create(llm);
    expect(res.status).toBe(201);
    return (await res.json()) as ProjectDto;
  }

  async function update(id: string, llm: unknown): Promise<Response> {
    return app.request(`/api/v2/projects/${id}`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ llm }),
    });
  }

  it('создание с дефолтами и allowlist: сохраняется и отдаётся в DTO', async () => {
    const created = await createOk({
      defaultAgent: 'keeper',
      defaultModel: { provider: 'p1', model: 'fast' },
      allowedAgents: ['keeper', 'fixer'],
      allowedModels: [{ provider: 'p1', model: 'fast' }],
    });

    expect(created.llm).toEqual({
      defaultAgent: 'keeper',
      defaultModel: { provider: 'p1', model: 'fast' },
      allowedAgents: ['keeper', 'fixer'],
      allowedModels: [{ provider: 'p1', model: 'fast' }],
    });
    // Запись действительно в сторе (а не только в ответе).
    expect((await store.load(created.id))?.llm?.defaultAgent).toBe('keeper');
  });

  it('без секции llm проект создаётся как раньше (llm = null)', async () => {
    const created = await createOk();
    expect(created.llm).toBeNull();
  });

  it('пара модели задаётся целиком: половина → 400', async () => {
    const res = await create({ defaultModel: { provider: 'p1' } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    // Ничего не записано: проекта нет.
    expect(await store.list()).toHaveLength(0);
  });

  it('неизвестный агент в defaultAgent → 400', async () => {
    const res = await create({ defaultAgent: 'ghost' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message)
      .toContain('Неизвестный агент');
  });

  it('неизвестная пара в allowedModels → 400', async () => {
    const res = await create({ allowedModels: [{ provider: 'p9', model: 'nope' }] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message)
      .toContain('allowedModels');
  });

  it('defaultModel вне allowlist проекта → 400 (проект не противоречит себе)', async () => {
    const created = await createOk({ allowedModels: [{ provider: 'p1', model: 'fast' }] });
    // `p1/plain` есть в каталоге и доступна по ACL, но в список разрешённых
    // проекта не входит — дефолтом она стать не может.
    const res = await update(created.id, { defaultModel: { provider: 'p1', model: 'plain' } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message)
      .toContain('список разрешённых');
  });

  it('defaultAgent вне allowlist проекта → 400', async () => {
    const created = await createOk({ allowedAgents: ['fixer'] });
    const res = await update(created.id, { defaultAgent: 'keeper' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message)
      .toContain('список разрешённых');
  });

  it('модель, недоступная по ACL, в дефолт не сохраняется → 400', async () => {
    const created = await createOk({ defaultModel: { provider: 'p1', model: 'fast' } });
    const res = await update(created.id, { defaultModel: { provider: 'p1', model: 'smart' } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message)
      .toContain('недоступна');
    // Прежний дефолт не затёрт.
    expect((await store.load(created.id))?.llm?.defaultModel).toEqual({ provider: 'p1', model: 'fast' });
  });

  it('без llmCatalog проверки существования/ACL пропускаются (структура — нет)', async () => {
    const bare = new Hono();
    bare.route('/api/v2/projects', createProjectRoutes(createMockAuth(), store));
    const res = await bare.request('/api/v2/projects', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        name: 'Bare',
        llm: { defaultAgent: 'ghost', defaultModel: { provider: 'p9', model: 'nope' } },
      }),
    });
    expect(res.status).toBe(201);
    // А вот половина пары — невалидная структура тела при любом каталоге.
    const bad = await bare.request('/api/v2/projects', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'Bad', llm: { defaultModel: { provider: 'p1' } } }),
    });
    expect(bad.status).toBe(400);
  });

  it('пустые списки = «ограничения нет» (поле снимается)', async () => {
    const created = await createOk({
      allowedAgents: ['keeper'],
      allowedModels: [{ provider: 'p1', model: 'fast' }],
    });
    const res = await update(created.id, { allowedAgents: [], allowedModels: [] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectDto;
    expect(body.llm).toBeNull();
  });

  it('null и пустая строка сбрасывают дефолты', async () => {
    const created = await createOk({
      defaultAgent: 'keeper',
      defaultModel: { provider: 'p1', model: 'fast' },
    });
    const res = await update(created.id, { defaultAgent: '', defaultModel: null });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectDto;
    expect(body.llm).toBeNull();
  });

  it('PUT без llm секцию не трогает (не «сброс по умолчанию»)', async () => {
    const created = await createOk({ defaultAgent: 'keeper' });
    const res = await app.request(`/api/v2/projects/${created.id}`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ description: 'новое описание' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectDto & { description?: string };
    expect(body.description).toBe('новое описание');
    expect(body.llm?.defaultAgent).toBe('keeper');
  });

  it('merge поверх текущего: одна половина секции обновляется, другая сохраняется', async () => {
    const created = await createOk({
      defaultAgent: 'keeper',
      allowedModels: [{ provider: 'p1', model: 'fast' }],
    });
    const res = await update(created.id, { defaultAgent: 'fixer' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectDto;
    expect(body.llm?.defaultAgent).toBe('fixer');
    expect(body.llm?.allowedModels).toEqual([{ provider: 'p1', model: 'fast' }]);
  });

  it('успешная запись секции публикует project.updated (инвариант 27)', async () => {
    const created = await createOk({ defaultAgent: 'keeper' });
    changes.length = 0;
    const res = await update(created.id, { defaultAgent: 'fixer' });
    expect(res.status).toBe(200);
    expect(changes).toEqual([{ projectId: created.id, kind: 'updated' }]);
  });

  it('отказ валидации не публикует project.updated', async () => {
    const created = await createOk({ defaultAgent: 'keeper' });
    changes.length = 0;
    const res = await update(created.id, { defaultAgent: 'ghost' });
    expect(res.status).toBe(400);
    expect(changes).toHaveLength(0);
  });

  it('новые умолчания (defaultReasoningLevel/defaultMode): сохраняются и отдаются в DTO', async () => {
    const created = await createOk({ defaultReasoningLevel: 'high', defaultMode: 'yolo' });
    expect(created.llm?.defaultReasoningLevel).toBe('high');
    expect(created.llm?.defaultMode).toBe('yolo');
    expect((await store.load(created.id))?.llm?.defaultReasoningLevel).toBe('high');
    expect((await store.load(created.id))?.llm?.defaultMode).toBe('yolo');
  });

  it('новые умолчания: PUT сохраняет, null снимает', async () => {
    const created = await createOk({ defaultAgent: 'keeper' });
    const saved = await update(created.id, { defaultReasoningLevel: 'low', defaultMode: 'plan' });
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as ProjectDto;
    expect(body.llm?.defaultReasoningLevel).toBe('low');
    expect(body.llm?.defaultMode).toBe('plan');

    const reset = await update(created.id, { defaultReasoningLevel: null, defaultMode: null });
    expect(reset.status).toBe(200);
    const after = (await reset.json()) as ProjectDto;
    expect(after.llm?.defaultReasoningLevel).toBeUndefined();
    expect(after.llm?.defaultMode).toBeUndefined();
    // остальные поля секции сохранены (merge поверх текущего)
    expect(after.llm?.defaultAgent).toBe('keeper');
  });

  it('новые умолчания: мусорные значения → 400 (схема)', async () => {
    const created = await createOk();
    const badLevel = await update(created.id, { defaultReasoningLevel: 'ultra' });
    expect(badLevel.status).toBe(400);
    const badMode = await update(created.id, { defaultMode: 'turbo' });
    expect(badMode.status).toBe(400);
    expect((await store.load(created.id))?.llm).toBeUndefined();
  });
});
