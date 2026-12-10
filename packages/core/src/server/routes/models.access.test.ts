/**
 * `GET /api/v2/models` × ACL моделей (`ModelConfig.access`).
 *
 * Список каталога — первое место, где пользователь узнаёт о существовании
 * модели: если сюда не применить ACL, UI покажет модель, а приём промпта ответит
 * `403 MODEL_FORBIDDEN` («вижу, выбрать могу, а ход не идёт»). Поэтому фильтр
 * стоит **до** пагинации: `total`/`next_offset` обязаны считать только видимые
 * записи, иначе страница №2 окажется пустой при непустом `total`.
 *
 * Принципал берётся на границе (`getPrincipal` — опция фабрики), а не в
 * обработчике: правило доступа к ресурсу живёт на границе (инвариант 16).
 * Не задана опция — фильтра нет (поведение прежних версий и сторонних
 * потребителей фабрики).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Context, Next } from 'hono';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelRoutes } from './models.js';
import { JsonStore } from '../../storage/json-store.js';
import type { AuthKit } from '../../auth/local.js';
import type { ModelConfig, ProviderConfig } from '@itphx/synth-shared';
import type { ModelAccessPrincipal } from '../../models/model-access.js';

function createMockAuth(): AuthKit {
  return {
    getCurrentUser: () => null,
    requireAuth: async (_c: Context, next: Next) => { await next(); },
  } as unknown as AuthKit;
}

interface ModelPageItem {
  id: string;
  name: string;
  provider: string;
  enabled: boolean;
  access?: Record<string, string[]>;
}

interface ModelPage {
  models: ModelPageItem[];
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
}

/** Обычный пользователь инстанса: модель `p1/locked` ему недоступна. */
const USER: ModelAccessPrincipal = { userId: 'u1', roles: ['USER'], groups: [] };
/** Администратор — bypass ACL. */
const ADMIN: ModelAccessPrincipal = { userId: 'a1', roles: ['ADMIN'], groups: [] };
/** Сквозной обзор — тот же bypass. */
const LEAD: ModelAccessPrincipal = { userId: 'l1', roles: ['LEAD'], groups: [] };

describe('routes/models: GET / — список каталога с ACL', () => {
  let tmpDir: string;
  let modelStore: JsonStore<ModelConfig>;
  let providerStore: JsonStore<ProviderConfig>;
  /** Принципал текущего запроса: тест переключает «кто спрашивает». */
  let principal: ModelAccessPrincipal | null;
  let app: ReturnType<typeof createModelRoutes>;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'synth-core-models-acl-'));
    modelStore = new JsonStore<ModelConfig>({ dataDir: tmpDir, subdir: 'models' });
    providerStore = new JsonStore<ProviderConfig>({ dataDir: tmpDir, subdir: 'providers' });
    await providerStore.save('p1', { name: 'p1', type: 'openai', baseUrl: 'http://p1.local', enabled: true });
    await providerStore.save('p2', { name: 'p2', type: 'openai', baseUrl: 'http://p2.local', enabled: true });

    app = createModelRoutes(createMockAuth(), modelStore, providerStore, new Map<string, ModelConfig>(), {
      getPrincipal: () => principal,
    });
    principal = USER;

    // Три открытые модели + одна «только для ADMIN» у p1.
    for (const name of ['a1', 'a2', 'a3']) {
      await modelStore.save(`p1/${name}`, { id: `p1/${name}`, name, provider: 'p1', enabled: true });
    }
    await modelStore.save('p1/locked', {
      id: 'p1/locked',
      name: 'locked',
      provider: 'p1',
      enabled: true,
      access: { allowRoles: ['ADMIN'] },
    });
    // У p2 — одна открытая, одна «только для конкретного пользователя», одна выключенная.
    await modelStore.save('p2/b1', { id: 'p2/b1', name: 'b1', provider: 'p2', enabled: true });
    await modelStore.save('p2/locked2', {
      id: 'p2/locked2',
      name: 'locked2',
      provider: 'p2',
      enabled: true,
      access: { allowUsers: ['u9'] },
    });
    await modelStore.save('p2/off', { id: 'p2/off', name: 'off', provider: 'p2', enabled: false });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function page(query = ''): Promise<ModelPage> {
    const res = await app.request(`/${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as ModelPage;
  }

  it('ограниченная модель не видна обычному пользователю, видна ADMIN/LEAD', async () => {
    const asUser = await page();
    expect(asUser.models.map((m) => m.id)).toEqual(['p1/a1', 'p1/a2', 'p1/a3', 'p2/b1', 'p2/off']);
    expect(asUser.models.map((m) => m.id)).not.toContain('p1/locked');

    principal = ADMIN;
    const asAdmin = await page();
    expect(asAdmin.models.map((m) => m.id)).toContain('p1/locked');
    expect(asAdmin.models.map((m) => m.id)).toContain('p2/locked2');

    principal = LEAD;
    const asLead = await page();
    expect(asLead.models.map((m) => m.id)).toContain('p1/locked');
  });

  it('total и next_offset считаются ПОСЛЕ фильтра (нет «пустых» страниц)', async () => {
    const asUser = await page();
    expect(asUser.total).toBe(5); // 6 записей каталога − 2 недоступные
    const asAdmin = await (async () => {
      principal = ADMIN;
      return page();
    })();
    expect(asAdmin.total).toBe(7);

    principal = USER;
    const first = await page('?limit=2&offset=0');
    expect(first.total).toBe(5);
    expect(first.models).toHaveLength(2);
    expect(first.next_offset).toBe(2);

    const second = await page('?limit=2&offset=2');
    expect(second.models).toHaveLength(2);
    expect(second.next_offset).toBe(4);

    // Последняя страница — ровно одна запись, курсор закрыт (скрытые записи её не «съели»).
    const last = await page('?limit=2&offset=4');
    expect(last.models.map((m) => m.id)).toEqual(['p2/off']);
    expect(last.next_offset).toBeNull();
  });

  it('access отдаётся в DTO (админка видит ACL как есть, не только «видно/не видно»)', async () => {
    principal = ADMIN;
    const body = await page();
    const locked = body.models.find((m) => m.id === 'p1/locked');
    expect(locked?.access).toEqual({ allowRoles: ['ADMIN'] });
    // У моделей без ограничения поля нет (не `{}` и не `null`).
    const open = body.models.find((m) => m.id === 'p1/a1');
    expect(open).not.toHaveProperty('access');
  });

  it('прочие фильтры (provider/search/enabled) продолжают работать вместе с ACL', async () => {
    principal = USER;

    const byProvider = await page('?provider=p1');
    expect(byProvider.models.map((m) => m.id)).toEqual(['p1/a1', 'p1/a2', 'p1/a3']);
    expect(byProvider.total).toBe(3);

    // Поиск не «находит» скрытые модели: иначе они выдавали бы себя по имени
    // (у p1/locked — только ADMIN, у p2/locked2 — только пользователь u9).
    const bySearch = await page('?search=locked');
    expect(bySearch.models).toEqual([]);
    expect(bySearch.total).toBe(0);

    // Видимая модель ищется как обычно — фильтр не «глушит» выдачу целиком.
    const visibleSearch = await page('?search=a2');
    expect(visibleSearch.models.map((m) => m.id)).toEqual(['p1/a2']);

    const onlyDisabled = await page('?enabled=false');
    expect(onlyDisabled.models.map((m) => m.id)).toEqual(['p2/off']);

    const onlyEnabled = await page('?enabled=true');
    expect(onlyEnabled.total).toBe(4); // p1/a1..a3 + p2/b1 (выключенная отсечена)
    expect(onlyEnabled.models.every((m) => m.enabled)).toBe(true);

    // ADMIN с тем же фильтром видит больше — ACL фильтрует, а не подменяет фильтр.
    principal = ADMIN;
    const adminSearch = await page('?search=locked');
    expect(adminSearch.models.map((m) => m.id)).toEqual(['p1/locked', 'p2/locked2']);
    expect(adminSearch.total).toBe(2);
  });

  it('принципал не задан (сессия без владельца) → ограничения не применяются', async () => {
    principal = null;
    const body = await page();
    expect(body.total).toBe(7);
    expect(body.models.map((m) => m.id)).toContain('p1/locked');
  });

  it('принципал без ролей не получает allowRoles-модель (fail-closed)', async () => {
    principal = { userId: 'u1' };
    const body = await page();
    expect(body.total).toBe(5);
    expect(body.models.map((m) => m.id)).not.toContain('p1/locked');
  });

  it('getPrincipal не задан — фильтра нет (поведение прежних версий)', async () => {
    const plain = createModelRoutes(
      createMockAuth(),
      modelStore,
      providerStore,
      new Map<string, ModelConfig>(),
    );
    const res = await plain.request('/');
    expect(res.status).toBe(200);
    const body = (await res.json()) as ModelPage;
    expect(body.total).toBe(7);
    expect(body.models.map((m) => m.id)).toContain('p1/locked');
  });
});
