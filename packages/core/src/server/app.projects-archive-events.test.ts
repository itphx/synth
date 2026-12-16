/**
 * Инвариант 27 на путях архивации проекта (standalone, смонтированное
 * приложение): `project.updated`/`project.deleted` обязаны доходить до канала
 * **каждой** сессии проекта, включая уже архивные.
 *
 * Дефект (найден браузерной проверкой): публикатор проекта собирал каналы
 * через `sessionManager.listSessions({ projectId })` — фильтр **по умолчанию**
 * скрывает архивные сессии. При `POST /projects/:id/archive` каскад
 * (`sessions/project-archive.ts`) гасит сессии раньше публикации, поэтому
 * список оказывался пустым и событие не уходило **ни в один** канал: строка
 * проекта в UI уезжала в «Архив» (это делает ответ обработчика), а строки его
 * сессий оставались «живыми» (без бейджа «архив», с действиями «Избранное»/
 * «Завершить») до перезагрузки страницы.
 *
 * Тот же корень у `unarchive` и `deleted`: сессия, заархивированная вручную
 * (не каскадом), не получала событие вовсе.
 *
 * Стенд — реальное standalone-приложение (`createStandaloneApp`) с настоящими
 * `SessionManager`/`EventBus`: проверяется проводка `mount-routes.ts`, а не
 * отдельная фабрика.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectEventChannel } from '@itphx/synth-shared';
import type { BusEvent } from '@itphx/synth-shared';
import { createStandaloneApp } from './app.js';
import { closeTestServer } from '../test-helpers/close-server.js';

const API_KEY = ['projects-archive-events', 'key'].join('-');
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };

type StandaloneHandle = Awaited<ReturnType<typeof createStandaloneApp>>;

/** Событие шины вместе с каналом, в который оно ушло. */
interface ChannelEvent {
  channel: string;
  event: BusEvent;
}

describe('standalone: project.updated/deleted доходят до архивных сессий проекта', () => {
  let dir: string;
  let handle: StandaloneHandle;
  /** События по каналам: подписка заводится до мутации. */
  let received: ChannelEvent[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'synth-project-archive-events-'));
    handle = await createStandaloneApp({ port: 0, dataDir: dir, apiKey: API_KEY });
    received = [];
  });

  afterEach(async () => {
    handle.stopScheduler?.();
    handle.stopEphemeralSweeper?.();
    handle.stopEventJournalPruner?.();
    await closeTestServer(handle.server);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function req(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    return await handle.app.request(path, {
      method: init.method ?? 'GET',
      headers: init.body === undefined ? { ...AUTH } : JSON_HEADERS,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  }

  async function makeProject(name: string): Promise<string> {
    const res = await req('/api/v2/projects', { method: 'POST', body: { name } });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function makeSession(projectId: string, title: string): Promise<string> {
    const res = await req('/api/v2/sessions', { method: 'POST', body: { title, project_id: projectId } });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  /** Архив сессии вручную (проект при этом активен) — маркера каскада нет. */
  async function archiveSessionManually(sessionId: string): Promise<void> {
    const res = await req(`/api/v2/sessions/${sessionId}/archive`, { method: 'POST', body: { force: true } });
    expect(res.status).toBe(200);
  }

  /** Архивность сессии по DTO (`GET /sessions/:id`) — метаданные без истории. */
  async function archivedAt(sessionId: string): Promise<string | null> {
    const res = await req(`/api/v2/sessions/${sessionId}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { archived_at?: string | null }).archived_at ?? null;
  }

  /** ADR-162: проектные события идут в канал проекта. */
  function subscribeProject(projectId: string): void {
    const channel = projectEventChannel(projectId);
    handle.eventBus.subscribe(channel, (event) => {
      received.push({ channel, event });
    });
  }

  /** Каналы, получившие событие указанного типа с ожидаемым payload. */
  function channelsWith(type: string, projectId: string, kind: string): string[] {
    return received
      .filter((e) => e.event.type === type
        && e.event.data.project_id === projectId
        && e.event.data.kind === kind)
      .map((e) => e.channel)
      .sort();
  }

  it('archive: событие получают и активная, и уже архивная сессия проекта', async () => {
    const projectId = await makeProject('Архив');
    const active = await makeSession(projectId, 'активная');
    const manual = await makeSession(projectId, 'ручной архив');
    // Ручной архив — до каскада: каскад её не тронет (маркер не его), но канал
    // обязан получить `project.updated` — правило не зависит от того, кто погасил.
    await archiveSessionManually(manual);
    subscribeProject(projectId);

    const res = await req(`/api/v2/projects/${projectId}/archive`, { method: 'POST', body: { force: true } });
    expect(res.status).toBe(200);

    // Каскад погасил активную сессию — обе архивные, обе получили событие.
    expect(await archivedAt(active)).toBeTruthy();
    expect(channelsWith('project.updated', projectId, 'archive')).toEqual([projectEventChannel(projectId)]);
  });

  it('unarchive: сессия, оставшаяся в ручном архиве, тоже получает событие', async () => {
    const projectId = await makeProject('Разархив');
    const cascaded = await makeSession(projectId, 'каскадная');
    const manual = await makeSession(projectId, 'ручной архив');
    await archiveSessionManually(manual);
    expect((await req(`/api/v2/projects/${projectId}/archive`, { method: 'POST', body: { force: true } })).status)
      .toBe(200);
    subscribeProject(projectId);

    const res = await req(`/api/v2/projects/${projectId}/unarchive`, { method: 'POST' });
    expect(res.status).toBe(200);

    // Каскадная поднялась, ручной архив остался архивным — событие нужно обеим.
    expect(await archivedAt(cascaded)).toBeNull();
    expect(await archivedAt(manual)).toBeTruthy();
    expect(channelsWith('project.updated', projectId, 'unarchive')).toEqual([projectEventChannel(projectId)]);
  });

  it('deleted: архивная сессия проекта тоже получает project.deleted', async () => {
    const projectId = await makeProject('Удаляемый');
    await makeSession(projectId, 'активная');
    const manual = await makeSession(projectId, 'ручной архив');
    await archiveSessionManually(manual);
    subscribeProject(projectId);

    const res = await req(`/api/v2/projects/${projectId}`, { method: 'DELETE' });
    expect(res.status).toBe(204);

    expect(channelsWith('project.deleted', projectId, 'deleted')).toEqual([projectEventChannel(projectId)]);
  });
});
