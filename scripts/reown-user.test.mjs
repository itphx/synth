/**
 * Тест разовой миграции владельца файловых данных (`scripts/reown-user.mjs`).
 *
 * Проверяет: белый список полей (ownerId/owner_id/members/…), что `origin` и
 * `author` не трогаются, слияние/переименование user-settings, dry-run ничего
 * не пишет, применение делает бэкап и идемпотентно.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrateJson, migrateAnalytics, mergeUserSettings, reownUser } from './reown-user.mjs';

const FROM = 'local';
const TO = 'd414fefa-f0ee-470b-9b9f-c50017557d3e';

test('migrateJson: значения, карты и списки по белому списку; origin/author не трогает', () => {
  const node = {
    id: 'p1',
    ownerId: FROM,
    members: { [FROM]: 'owner', other: 'viewer' },
    log: [{ author: FROM }],
    origin: FROM,
    nested: { createdBy: FROM, userId: TO, updatedBy: FROM },
    allowUsers: [FROM, 'other'],
  };
  const changes = migrateJson(node, FROM, TO);
  assert.equal(node.ownerId, TO);
  assert.deepEqual(node.members, { [TO]: 'owner', other: 'viewer' });
  assert.equal(node.log[0].author, FROM, 'author — отображаемое имя, не трогаем');
  assert.equal(node.origin, FROM, 'origin — мир (local/remote), не трогаем');
  assert.equal(node.nested.createdBy, TO);
  assert.equal(node.nested.updatedBy, TO);
  assert.equal(node.nested.userId, TO);
  assert.deepEqual(node.allowUsers, [TO, 'other']);
  assert.ok(changes.length >= 5);
});

test('migrateJson: конфликт ключей members — остаётся старшая роль', () => {
  const node = { members: { [FROM]: 'owner', [TO]: 'viewer' } };
  migrateJson(node, FROM, TO);
  assert.deepEqual(node.members, { [TO]: 'owner' });

  const node2 = { members: { [FROM]: 'viewer', [TO]: 'owner' } };
  migrateJson(node2, FROM, TO);
  assert.deepEqual(node2.members, { [TO]: 'owner' });
});

test('migrateAnalytics: dimensions.user меняется, прочие измерения не трогаются', () => {
  const data = {
    buckets: [
      { dimensions: { user: FROM, project: 'p1' }, measures: { messages_user: 2 } },
      { dimensions: { user: 'other', project: 'p1' } },
    ],
  };
  const changes = migrateAnalytics(data, FROM, TO);
  assert.equal(data.buckets[0].dimensions.user, TO);
  assert.equal(data.buckets[0].dimensions.project, 'p1');
  assert.equal(data.buckets[1].dimensions.user, 'other');
  assert.equal(changes.length, 1);
});

test('mergeUserSettings: списки объединяются, режим сортировки — из цели', () => {
  const target = {
    user_id: TO,
    settings: { pinnedSessions: ['s1'], favoriteProjects: ['p1'], treeSortMode: 'alpha' },
  };
  const source = {
    user_id: FROM,
    settings: { pinnedSessions: ['s2', 's1'], favoriteProjects: ['p2'], treeSortMode: 'updated' },
  };
  const merged = mergeUserSettings(target, source);
  assert.deepEqual(merged.settings.pinnedSessions, ['s1', 's2']);
  assert.deepEqual(merged.settings.favoriteProjects, ['p1', 'p2']);
  assert.equal(merged.settings.treeSortMode, 'alpha');
});

async function makeFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'synth-reown-'));
  await mkdir(join(dir, 'projects'), { recursive: true });
  await mkdir(join(dir, 'sessions'), { recursive: true });
  await mkdir(join(dir, 'user-settings'), { recursive: true });
  await writeFile(join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 8 }), 'utf-8');
  await writeFile(
    join(dir, 'projects', 'p1.json'),
    JSON.stringify({
      id: 'p1',
      name: 'Old local project',
      ownerId: FROM,
      members: { [FROM]: 'owner' },
    }),
    'utf-8',
  );
  await writeFile(
    join(dir, 'sessions', 's1.json'),
    JSON.stringify({
      id: 's1',
      owner_id: FROM,
      user_id: FROM,
      participants: [{ user_id: FROM, role: 'owner' }],
      messages: [{ id: 'm1', origin: 'local', author: 'local' }],
    }),
    'utf-8',
  );
  await writeFile(
    join(dir, 'user-settings', `${FROM}.json`),
    JSON.stringify({ user_id: FROM, settings: { pinnedSessions: ['s1'] }, updated_at: 'x' }),
    'utf-8',
  );
  return dir;
}

test('reownUser: dry-run ничего не пишет', async () => {
  const dir = await makeFixture();
  try {
    const res = await reownUser({ dataDir: dir, from: FROM, to: TO, dryRun: true });
    assert.equal(res.applied, false);
    assert.equal(res.changed, 3);
    assert.equal(res.backupDir, null);
    const project = JSON.parse(await readFile(join(dir, 'projects', 'p1.json'), 'utf-8'));
    assert.equal(project.ownerId, FROM);
    await assert.rejects(readdir(join(dir, 'backups')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('reownUser: применяет перепривязку, делает бэкап, идемпотентна', async () => {
  const dir = await makeFixture();
  try {
    const res = await reownUser({ dataDir: dir, from: FROM, to: TO, dryRun: false });
    assert.equal(res.applied, true);
    assert.equal(res.changed, 3);
    assert.ok(res.backupDir);

    const project = JSON.parse(await readFile(join(dir, 'projects', 'p1.json'), 'utf-8'));
    assert.equal(project.ownerId, TO);
    assert.deepEqual(project.members, { [TO]: 'owner' });

    const session = JSON.parse(await readFile(join(dir, 'sessions', 's1.json'), 'utf-8'));
    assert.equal(session.owner_id, TO);
    assert.equal(session.user_id, TO);
    assert.equal(session.participants[0].user_id, TO);
    assert.equal(session.messages[0].origin, 'local', 'origin не тронут');
    assert.equal(session.messages[0].author, 'local', 'author не тронут');

    const settingsFiles = await readdir(join(dir, 'user-settings'));
    assert.deepEqual(settingsFiles, [`${TO}.json`]);
    const settings = JSON.parse(await readFile(join(dir, 'user-settings', `${TO}.json`), 'utf-8'));
    assert.equal(settings.user_id, TO);
    assert.deepEqual(settings.settings.pinnedSessions, ['s1']);

    // Бэкап исходников на месте.
    const backupProject = JSON.parse(await readFile(join(res.backupDir, 'projects', 'p1.json'), 'utf-8'));
    assert.equal(backupProject.ownerId, FROM);

    // Повторный запуск — менять нечего.
    const again = await reownUser({ dataDir: dir, from: FROM, to: TO, dryRun: false });
    assert.equal(again.changed, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
