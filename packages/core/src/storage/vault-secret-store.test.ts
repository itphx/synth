/**
 * PROP-145 (шаг 1a): юнит-тесты файловой реализации vault — шардинг по скоупу,
 * права файлов/каталогов, отсутствие значения в метаданных и легаси-устойчивость
 * к отсутствующему каталогу (ADR-005 — атомарная запись, ADR-096 — порты).
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { createTmpDir } from './contract/helpers.js';
import { VaultSecretStore } from './vault-secret-store.js';
import { VAULT_SECRET_VALUE_MAX } from '@itphx/synth-shared';

/** Мастер-ключ для шифрующего стора (base64, 32 байта) — файл master.key не создаётся. */
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
/**
 * Значение секрета: не должно появляться ни в метаданных, ни на диске.
 * Собирается **в рантайме** (как `synth_svc_deadbeef` в тестах шины): литерал
 * `ghp_…` в дереве ловит secret-scan — он не отличает dummy от реального ключа.
 */
const TOKEN = ['ghp', 'unit-test-token-do-not-leak'].join('_');

const disposers: Array<() => Promise<void>> = [];
afterAll(async () => {
  await Promise.all(disposers.map((d) => d()));
});

async function tmp(): Promise<string> {
  const { dir, dispose } = await createTmpDir();
  disposers.push(dispose);
  return dir;
}

function store(dataDir: string): VaultSecretStore {
  return new VaultSecretStore({ dataDir, secretKey: MASTER_KEY });
}

describe('VaultSecretStore: раскладка и шардинг по скоупу (PROP-145)', () => {
  it('до первой записи каталога vault/ нет — list пуст, ошибки нет', async () => {
    const dir = await tmp();
    const repo = store(dir);

    expect(await repo.list({ scope: 'instance', projectId: null })).toEqual([]);
    expect(await repo.list({ scope: 'project', projectId: 'prj_1' })).toEqual([]);
    expect(await repo.listRaw({ scope: 'project', projectId: 'prj_1' })).toEqual([]);
    // Легаси-устойчивость: чтение не создаёт каталог.
    await expect(stat(join(dir, 'vault'))).rejects.toThrow();
  });

  it('instance-секрет лежит в vault/instance.json, проектный — в vault/project/<id>.json', async () => {
    const dir = await tmp();
    const repo = store(dir);

    await repo.create({
      name: 'instance-token',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: 'user-1',
    });
    await repo.create({
      name: 'project-token',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: 'project-secret-value',
      createdBy: 'user-1',
    });

    const instanceRaw = await readFile(join(dir, 'vault', 'instance.json'), 'utf-8');
    const parsed = JSON.parse(instanceRaw) as { schemaVersion: number; secrets: unknown[] };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.secrets).toHaveLength(1);
    // В instance-шарде нет проектной записи (и наоборот).
    expect(instanceRaw).toContain('instance-token');
    expect(instanceRaw).not.toContain('project-token');

    const projectDir = join(dir, 'vault', 'project');
    const shards = await readdir(projectDir);
    expect(shards).toHaveLength(1);
    const projectRaw = await readFile(join(projectDir, shards[0]!), 'utf-8');
    expect(projectRaw).toContain('project-token');
    expect(projectRaw).not.toContain('instance-token');
  });

  it('имя файла проектного шарда — безопасный сегмент (traversal невозможен)', async () => {
    const dir = await tmp();
    const repo = store(dir);

    // `projectId` приходит извне: `..` не должен «съесть» instance.json.
    const created = await repo.create({
      name: 'evil',
      scope: 'project',
      projectId: '../instance',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });
    expect(created.projectId).toBe('../instance');

    const shards = await readdir(join(dir, 'vault', 'project'));
    expect(shards).toHaveLength(1);
    // `.`, `.` и `/` схлопываются в `_`, к имени добавлен короткий sha256 id.
    expect(shards[0]).toMatch(/^___instance-[0-9a-f]{8}\.json$/);
    // Instance-шард не создан (и не подменён).
    await expect(stat(join(dir, 'vault', 'instance.json'))).rejects.toThrow();

    // Путь файла детерминирован и совпадает с тем, что отдаёт метод.
    expect(repo.projectFilePath('../instance')).toBe(join(dir, 'vault', 'project', shards[0]!));
  });
});

describe('VaultSecretStore: права доступа (PROP-145, ADR-005)', () => {
  it('каталог vault/ — 0700, каталог project/ — 0700, файлы — 0600', async () => {
    const dir = await tmp();
    const repo = store(dir);

    await repo.create({
      name: 'a',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });
    await repo.create({
      name: 'b',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });

    expect((await stat(join(dir, 'vault'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'vault', 'project'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'vault', 'instance.json'))).mode & 0o777).toBe(0o600);
    for (const shard of await readdir(join(dir, 'vault', 'project'))) {
      expect((await stat(join(dir, 'vault', 'project', shard))).mode & 0o777).toBe(0o600);
    }
  });

  it('на диске только enc:v1:… — plaintext не появляется', async () => {
    const dir = await tmp();
    const repo = store(dir);

    await repo.create({
      name: 'token',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      refreshValue: 'refresh-do-not-leak',
      createdBy: null,
    });

    const raw = await readFile(join(dir, 'vault', 'instance.json'), 'utf-8');
    expect(raw).toContain('enc:v1:');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain('refresh-do-not-leak');
  });
});

describe('VaultSecretStore: метаданные и материал (PROP-145)', () => {
  it('метаданные не содержат значения, но содержат маску и признак refresh', async () => {
    const dir = await tmp();
    const repo = store(dir);

    const created = await repo.create({
      name: 'token',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      refreshValue: 'refresh-value',
      kindSpec: { header: 'X-Api-Key', prefix: '' },
      createdBy: 'user-1',
    });

    expect(JSON.stringify(created)).not.toContain(TOKEN);
    expect(created.mask.startsWith('mask:')).toBe(true);
    expect(created.hasRefresh).toBe(true);
    expect(created.revealable).toBe(true);
    expect(created.kindSpec).toEqual({ header: 'X-Api-Key', prefix: '' });

    // listRaw — материал шифротекстом (для rotate/бэкапа).
    const raw = await repo.listRaw({ scope: 'instance', projectId: null });
    expect(raw[0]!.material!.startsWith('enc:v1:')).toBe(true);
    expect(JSON.stringify(raw)).not.toContain(TOKEN);
  });

  it('hash-материал хранится как hash:sha256:… и не раскрывается', async () => {
    const dir = await tmp();
    const repo = store(dir);

    const created = await repo.create({
      name: 'svc-key',
      scope: 'instance',
      kind: 'hash',
      value: 'synth_svc_secret',
      createdBy: null,
    });

    const raw = await repo.listRaw({ scope: 'instance', projectId: null });
    expect(raw[0]!.material).toMatch(/^hash:sha256:[0-9a-f]{64}$/);
    expect(created.revealable).toBe(false);
    expect(
      await repo.verify({ scope: 'instance', projectId: null }, created.id, 'synth_svc_secret'),
    ).toBe(true);
    await expect(
      repo.reveal({ scope: 'instance', projectId: null }, created.id),
    ).rejects.toMatchObject({ code: 'hash_not_revealable' });
  });

  it('hash-материал несовместим с обратимым видом (и наоборот) — invalid', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const ref = { scope: 'instance' as const, projectId: null };

    await expect(
      repo.create({
        name: 'bad',
        scope: 'instance',
        kind: 'token',
        material: 'hash:sha256:' + 'a'.repeat(64),
        createdBy: null,
      }),
    ).rejects.toMatchObject({ code: 'invalid' });

    const hashRecord = await repo.create({
      name: 'hash-record',
      scope: 'instance',
      kind: 'hash',
      value: 'x',
      createdBy: null,
    });
    await expect(
      repo.update(ref, hashRecord.id, { material: 'enc:v1:a:b:c' }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('создание без значения — `pending` (ADR-151), пустое значение — invalid', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const scopeRef = { scope: 'instance' as const, projectId: null };
    // Отсутствие значения — легальное состояние: запись ждёт значения от человека.
    const pending = await repo.create({
      name: 'empty',
      scope: 'instance',
      kind: 'token',
      createdBy: null,
    });
    expect(pending.state).toBe('pending');
    expect(pending.initialized).toBe(false);
    expect(pending.mask).toBe('');
    await expect(repo.reveal(scopeRef, pending.id)).rejects.toMatchObject({
      code: 'not_initialized',
    });
    expect(await repo.verify(scopeRef, pending.id, 'x')).toBe(false);

    // Пустая строка — ошибка формы (значение вписали пустым), а не `pending`.
    await expect(
      repo.create({ name: 'blank', scope: 'instance', kind: 'token', value: '', createdBy: null }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      repo.create({ name: '  ', scope: 'instance', kind: 'token', value: 'x', createdBy: null }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });
});

/**
 * ADR-151 (обновление 2026-11-26): виды `text` и `kv` — валидация значения по
 * виду в слое хранения (общая для файловой, in-memory и SQL-реализаций).
 *
 * Главное проверяемое свойство — **анти-утечка**: текст ошибки содержит только код
 * причины и лимиты. Сообщение `JSON.parse` цитирует фрагмент входа (то есть
 * значение секрета), поэтому в ошибку оно попасть не должно.
 */
describe('VaultSecretStore: валидация значения text/kv (ADR-151)', () => {
  const REF = { scope: 'instance' as const, projectId: null };

  it('text: многострочное значение сохраняется целиком и не попадает на диск', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const value = '---\nkey: значение\nlist:\n  - один\n  - два\n';
    const created = await repo.create({
      name: 'note',
      scope: 'instance',
      kind: 'text',
      value,
      createdBy: null,
    });

    expect(created.kind).toBe('text');
    expect(created.state).toBe('active');
    expect(await repo.reveal(REF, created.id)).toBe(value);
    // На диске только шифротекст (значение не появляется даже частично).
    const raw = await readFile(join(dir, 'vault', 'instance.json'), 'utf-8');
    expect(raw).toContain('enc:v1:');
    expect(raw).not.toContain('list:');
  });

  it('text: пустое значение и значение длиннее лимита — invalid', async () => {
    const dir = await tmp();
    const repo = store(dir);

    await expect(
      repo.create({ name: 'blank', scope: 'instance', kind: 'text', value: '', createdBy: null }),
    ).rejects.toMatchObject({ code: 'invalid' });

    // Лимит — из shared, в тексте ошибки только число (без значения).
    const tooBig = {
      name: 'huge',
      scope: 'instance' as const,
      kind: 'text' as const,
      value: 'x'.repeat(VAULT_SECRET_VALUE_MAX + 1),
      createdBy: null,
    };
    await expect(repo.create(tooBig)).rejects.toMatchObject({ code: 'invalid' });
    await expect(repo.create({ ...tooBig, name: 'huge-2' })).rejects.toThrow(
      String(VAULT_SECRET_VALUE_MAX),
    );
  });

  it('kv: валидный JSON-объект принимается, ключи видны в kindSpec', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const value = JSON.stringify({ API_URL: 'https://api.example.com', NOTE: 'a\nb' });
    const created = await repo.create({
      name: 'bundle',
      scope: 'instance',
      kind: 'kv',
      value,
      kindSpec: { keys: ['API_URL', 'NOTE'] },
      createdBy: null,
    });

    expect(created.kind).toBe('kv');
    expect(created.kindSpec?.keys).toEqual(['API_URL', 'NOTE']);
    expect(await repo.reveal(REF, created.id)).toBe(value);
  });

  it('kv: невалидные значения → invalid по каждому коду причины', async () => {
    const dir = await tmp();
    const repo = store(dir);

    const cases: Array<[string, RegExp]> = [
      // Не JSON (ключ без кавычек).
      ['{TOKEN: "x"}', /JSON/],
      // Массив — не объект.
      ['["x"]', /JSON-объектом/],
      // Имя ключа вне шаблона.
      [JSON.stringify({ 'bad-key': 'x' }), /шаблону/],
      // Значение ключа — не строка.
      [JSON.stringify({ A: 1 }), /строкой/],
    ];
    for (const [index, [value, pattern]] of cases.entries()) {
      const error = await repo
        .create({ name: `kv-${index}`, scope: 'instance', kind: 'kv', value, createdBy: null })
        .catch((err: unknown) => err);
      expect(error, value).toMatchObject({ code: 'invalid' });
      expect(String((error as Error).message), value).toMatch(pattern);
    }
    // Ни одна запись не создана (валидация до записи).
    expect(await repo.list(REF)).toEqual([]);
  });

  it('kv: значение длиннее лимита — invalid с текстом только о лимите', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const tooBig = JSON.stringify({ A: 'x'.repeat(VAULT_SECRET_VALUE_MAX) });

    const error = await repo
      .create({ name: 'big-kv', scope: 'instance', kind: 'kv', value: tooBig, createdBy: null })
      .catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'invalid' });
    expect(String((error as Error).message)).toContain(String(VAULT_SECRET_VALUE_MAX));
    expect(String((error as Error).message)).not.toContain('xxxx');
  });

  it('kv: текст ошибки не содержит значения и фрагмента входа (анти-утечка)', async () => {
    const dir = await tmp();
    const repo = store(dir);
    // Уникальный маркер внутри невалидного значения: ни он, ни соседний текст
    // не должны попасть ни в `message`, ни в `String(err)` — их источник —
    // `JSON.parse`, чьё сообщение цитирует вход.
    const marker = 'marker-do-not-leak-7f3e1a9b';
    const value = `{"TOKEN": ${marker}}`;

    const error = await repo
      .create({ name: 'leaky', scope: 'instance', kind: 'kv', value, createdBy: null })
      .catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'invalid' });
    const message = (error as Error).message;
    expect(message).not.toContain(marker);
    expect(String(error)).not.toContain(marker);
    // Причина при этом названа (оператор понимает, что чинить).
    expect(message).toContain('JSON');
    expect(JSON.stringify((error as { stack?: string }).stack ?? '')).not.toContain(marker);
  });

  it('kv: ротация невалидного значения отклоняется, старое значение остаётся', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const valid = JSON.stringify({ A: 'one' });
    const created = await repo.create({
      name: 'rot-kv',
      scope: 'instance',
      kind: 'kv',
      value: valid,
      createdBy: null,
    });

    await expect(repo.update(REF, created.id, { value: '{"A": 1}' })).rejects.toMatchObject({
      code: 'invalid',
    });
    expect(await repo.reveal(REF, created.id)).toBe(valid);
  });
});

describe('VaultSecretStore: легаси-устойчивость и повреждённые данные', () => {
  it('пустой файл шарда читается как пустой скоуп', async () => {
    const dir = await tmp();
    await mkdir(join(dir, 'vault'), { recursive: true });
    await writeFile(join(dir, 'vault', 'instance.json'), '   \n', 'utf-8');

    const repo = store(dir);
    expect(await repo.list({ scope: 'instance', projectId: null })).toEqual([]);
  });

  it('повреждённый JSON — явная ошибка, а не тихий пустой список', async () => {
    const dir = await tmp();
    await mkdir(join(dir, 'vault'), { recursive: true });
    await writeFile(join(dir, 'vault', 'instance.json'), '{ это не json', 'utf-8');

    const repo = store(dir);
    // Тихий пустой список означал бы «первая запись вымыла все секреты».
    await expect(repo.list({ scope: 'instance', projectId: null })).rejects.toThrow(
      /Повреждён файл секретов/,
    );
  });

  it('отсутствующий каталог project/ не мешает создать первый проектный секрет', async () => {
    const dir = await tmp();
    await rm(join(dir, 'vault'), { recursive: true, force: true });
    const repo = store(dir);

    const created = await repo.create({
      name: 'proj',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });
    expect(created.projectId).toBe('prj_1');
    expect(await repo.reveal({ scope: 'project', projectId: 'prj_1' }, created.id)).toBe(TOKEN);
  });

  it('записи другого проекта не видны (шард на проект)', async () => {
    const dir = await tmp();
    const repo = store(dir);

    await repo.create({
      name: 'a',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: 'a-value',
      createdBy: null,
    });

    expect(await repo.list({ scope: 'project', projectId: 'prj_2' })).toEqual([]);
    // Испорченный шард другого проекта не влияет на чтение своего.
    await writeFile(join(dir, 'vault', 'project', 'prj_2-0000.json'), '{ битый', 'utf-8');
    expect(await repo.list({ scope: 'project', projectId: 'prj_1' })).toHaveLength(1);
  });
});

describe('VaultSecretStore: ротация мастер-ключа (PROP-145 шаг 1a)', () => {
  it('перешифровывает материал во всех шардах, hash — skipped', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const oldKey = MASTER_KEY;
    const newKey = Buffer.alloc(32, 11).toString('base64');

    const instanceToken = await repo.create({
      name: 'instance-token',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });
    const hashRecord = await repo.create({
      name: 'svc',
      scope: 'instance',
      kind: 'hash',
      value: 'hash-value',
      createdBy: null,
    });
    const projectToken = await repo.create({
      name: 'project-token',
      scope: 'project',
      projectId: 'prj_1',
      kind: 'token',
      value: 'project-value',
      createdBy: null,
    });

    const hashBefore = (await repo.listRaw({ scope: 'instance', projectId: null })).find(
      (s) => s.id === hashRecord.id,
    )!.material;

    const result = await repo.rotateMasterKey(oldKey, newKey);
    expect(result.rotated).toBe(2);
    expect(result.skipped).toBe(1);

    // hash-материал не тронут (перевыпуск, а не ротация).
    expect(
      (await repo.listRaw({ scope: 'instance', projectId: null })).find(
        (s) => s.id === hashRecord.id,
      )!.material,
    ).toBe(hashBefore);

    // Значения читаются новым ключом экземпляра.
    expect(await repo.reveal({ scope: 'instance', projectId: null }, instanceToken.id)).toBe(TOKEN);
    expect(await repo.reveal({ scope: 'project', projectId: 'prj_1' }, projectToken.id)).toBe(
      'project-value',
    );

    // Новый экземпляр, созданный с новым ключом, тоже читает данные.
    const rotatedStore = new VaultSecretStore({ dataDir: dir, secretKey: newKey });
    expect(
      await rotatedStore.reveal({ scope: 'instance', projectId: null }, instanceToken.id),
    ).toBe(TOKEN);
    // А со старым ключом — уже нет (decrypt_failed, без утечки значения).
    const staleStore = new VaultSecretStore({ dataDir: dir, secretKey: oldKey });
    await expect(
      staleStore.reveal({ scope: 'instance', projectId: null }, instanceToken.id),
    ).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('нерасшифровываемый материал — decrypt_failed, файлы не перезаписываются', async () => {
    const dir = await tmp();
    const repo = store(dir);
    const created = await repo.create({
      name: 'token',
      scope: 'instance',
      kind: 'token',
      value: TOKEN,
      createdBy: null,
    });
    const before = await readFile(join(dir, 'vault', 'instance.json'), 'utf-8');

    await expect(
      repo.rotateMasterKey(
        Buffer.alloc(32, 21).toString('base64'),
        Buffer.alloc(32, 22).toString('base64'),
      ),
    ).rejects.toMatchObject({ code: 'decrypt_failed' });
    expect(await readFile(join(dir, 'vault', 'instance.json'), 'utf-8')).toBe(before);
    expect(await repo.reveal({ scope: 'instance', projectId: null }, created.id)).toBe(TOKEN);
  });

  it('некорректный материал ключа — encryption_unavailable', async () => {
    const dir = await tmp();
    const repo = store(dir);
    await expect(repo.rotateMasterKey('short', MASTER_KEY)).rejects.toMatchObject({
      code: 'encryption_unavailable',
    });
  });

  it('пустой vault — ротация без ошибок и без изменений', async () => {
    const dir = await tmp();
    const repo = store(dir);
    expect(await repo.rotateMasterKey(MASTER_KEY, Buffer.alloc(32, 13).toString('base64'))).toEqual(
      { rotated: 0, skipped: 0 },
    );
  });
});
