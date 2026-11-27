import { readFile, readdir, stat } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import type {
  CreateVaultSecretInput,
  UpdateVaultSecretInput,
  VaultSecretRepository,
} from '../ports/index.js';
import type { VaultSecretScopeRef } from '@itphx/synth-shared';
import { VAULT_SECRET_VALUE_MAX } from '@itphx/synth-shared';

/**
 * Очевидный тестовый секрет: его не должно быть видно ни в выдаче, ни на диске.
 * Значения с узнаваемыми префиксами собираются **в рантайме**: литерал
 * `ghp_…`/`synth_svc_…` в дереве ловит secret-scan — он не отличает dummy от
 * реального ключа, — а ослаблять правила скана ради тестовой строки нельзя.
 */
const TOKEN = ['ghp', 'vault-test-token-do-not-leak'].join('_');
const REFRESH = 'vault-refresh-token-do-not-leak';
const HASH_PLAINTEXT = ['synth', 'svc', 'vault-test-secret-do-not-leak'].join('_');

/** Instance-скоуп (сессия без проекта работает только с ним, PROP-145). */
const INSTANCE: VaultSecretScopeRef = { scope: 'instance', projectId: null };
/** Проектный скоуп. */
const PROJECT: VaultSecretScopeRef = { scope: 'project', projectId: 'prj_1' };
/** Второй проект — проверка изоляции шардов. */
const PROJECT_2: VaultSecretScopeRef = { scope: 'project', projectId: 'prj_2' };

/** Вход создания секрета с правками по умолчанию (instance-скоуп, токен). */
function input(over: Partial<CreateVaultSecretInput> = {}): CreateVaultSecretInput {
  return {
    name: 'gitverse-pat',
    scope: 'instance',
    projectId: null,
    kind: 'token',
    value: TOKEN,
    createdBy: 'user-1',
    ...over,
  };
}

/** Код типизированной ошибки слоя секретов (`VaultSecretStoreError.code`). */
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

/**
 * Паспорт порта `VaultSecretRepository` (PROP-145 шаг 1a, ADR-096).
 *
 * Проверки, обязательные для ЛЮБОЙ реализации:
 * - **значения в выдаче нет** — ни `list`/`get`/`findByName`, ни сериализация
 *   метаданных его не содержат (только маска `mask:…`);
 * - **скоуп входит в ключ** — instance-записи не видны проектному скоупу и
 *   наоборот (fail-closed: инстансный потребитель проектные секреты не видит);
 * - **имя уникально в скоупе** — дубль → `duplicate_name`, но одинаковое имя в
 *   разных скоупах допустимо;
 * - **`hash` необратим** — `reveal` → `hash_not_revealable`, проверка только
 *   через `verify` (true/false);
 * - **`kind`/скоуп неизменяемы** — смена через `update` → `invalid`, а значение
 *   меняется (после `update` `reveal` отдаёт новое);
 * - **`touch`** отмечает `lastUsedAt` и не падает на неизвестном id;
 * - **ротация** перешифровывает материал (`rotated`), `hash` — `skipped`;
 *   значение после ротации по-прежнему раскрывается;
 * - **`listRawAll`** (междоменная операция хранилища — preflight ротации и
 *   `synth doctor`, PROP-145 шаг 1c-1) видит записи **всех** скоупов: реализация
 *   сама знает свои шарды; значения секрета при этом всё равно не выдаются.
 *
 * Кейсы с `instanceFilePath`/`vaultDir` — файл-специфичные (шардинг по
 * каталогам, права `0600`/`0700`, только `enc:v1:` на диске); для in-memory и
 * БД-реализации они не задаются и пропускаются. Кейс ротации требует
 * `rotateKeys` (материалы ключей реализации) — без них пропускается.
 *
 * ADR-151: состояние записи — часть контракта порта:
 * - create без `value` → `pending` (`initialized:false`, `mask:''`),
 *   `reveal` → `not_initialized`, `verify` → `false`;
 * - `update({value})` заполняет `pending` → `active` (и ставит `rotatedAt`);
 * - `revoke` → `revoked` + `reveal` отказ, материал сохраняется;
 * - `restore` → снова `active` (значение читается);
 * - `expiresAt` в прошлом → `expired` (материал есть).
 *
 * ADR-151 (обновление 2026-11-26): виды `text`/`kv` — часть контракта:
 * - `text` — многострочное значение переживает round-trip (`reveal`);
 * - `kv` — JSON-объект со строковыми значениями, `kindSpec.keys` (имена без
 *   значений) сохраняются;
 * - значение длиннее `VAULT_SECRET_VALUE_MAX` → `invalid` с текстом без значения.
 *
 * Деградация хранилища (ADR-098) — **общий HTTP-механизм**
 * (`server/storage-degraded.ts`), порт проверок не дублирует.
 */
export function describeVaultSecretRepository(
  name: string,
  make: () => Promise<{
    repo: VaultSecretRepository;
    dispose?: () => Promise<void>;
    /** Материалы ключей для проверки ротации (base64 32 Б / hex 64). */
    rotateKeys?: { oldKey: string; newKey: string };
    /** Путь к файлу instance-скоупа — только для файловой реализации. */
    instanceFilePath?: string;
    /** Каталог `vault/` — только для файловой реализации. */
    vaultDir?: string;
  }>,
): void {
  describe(name, () => {
    it('пустой скоуп — []; create → запись видна в get/list/findByName', async () => {
      const { repo } = await make();
      expect(await repo.list(INSTANCE)).toEqual([]);

      const created = await repo.create(
        input({
          kindSpec: { header: 'Authorization', prefix: 'Bearer ' },
          expiresAt: '2027-01-01',
        }),
      );
      expect(created.name).toBe('gitverse-pat');
      expect(created.scope).toBe('instance');
      expect(created.projectId).toBeNull();
      expect(created.kind).toBe('token');
      expect(created.revealable).toBe(true);
      expect(created.hasRefresh).toBe(false);
      expect(created.expiresAt).toBe('2027-01-01');
      expect(created.kindSpec).toEqual({ header: 'Authorization', prefix: 'Bearer ' });

      expect((await repo.get(INSTANCE, created.id))?.id).toBe(created.id);
      expect((await repo.findByName(INSTANCE, 'gitverse-pat'))?.id).toBe(created.id);
      expect(await repo.findByName(INSTANCE, 'нет-такого')).toBeNull();

      const list = await repo.list(INSTANCE);
      expect(list).toHaveLength(1);
      expect(list[0]!.id).toBe(created.id);
    });

    it('в метаданных нет значения — только маска', async () => {
      const { repo } = await make();
      const created = await repo.create({ ...input(), refreshValue: REFRESH });

      const list = await repo.list(INSTANCE);
      const serialized = JSON.stringify(list);
      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain(REFRESH);
      // Полей с материалом в метаданных нет вовсе.
      expect(Object.keys(list[0]!)).not.toContain('material');
      expect(Object.keys(list[0]!)).not.toContain('refreshEnc');
      expect(list[0]!.mask.startsWith('mask:')).toBe(true);
      expect(list[0]!.mask).not.toContain(TOKEN);
      expect(list[0]!.hasRefresh).toBe(true);

      // Маска стабильна между чтениями одной записи.
      expect((await repo.get(INSTANCE, created.id))!.mask).toBe(list[0]!.mask);
    });

    it('имя уникально в скоупе: дубль → duplicate_name; в разных скоупах — можно', async () => {
      const { repo } = await make();
      await repo.create(input());

      await expectCode(repo.create(input()), 'duplicate_name');
      // То же имя в другом скоупе — отдельное пространство имён.
      const other = await repo.create(input({ scope: 'project', projectId: 'prj_1' }));
      expect(other.projectId).toBe('prj_1');
      expect(await repo.list(INSTANCE)).toHaveLength(1);
      expect(await repo.list(PROJECT)).toHaveLength(1);
    });

    it('изоляция скоупов: instance-запись не видна проектному и наоборот', async () => {
      const { repo } = await make();
      const instance = await repo.create(input({ name: 'instance-secret' }));
      const project = await repo.create(
        input({ name: 'project-secret', scope: 'project', projectId: 'prj_1' }),
      );

      expect((await repo.list(INSTANCE)).map((s) => s.id)).toEqual([instance.id]);
      expect((await repo.list(PROJECT)).map((s) => s.id)).toEqual([project.id]);

      // Чужой скоуп — fail-closed: `null`/`false`, без исключения.
      expect(await repo.get(PROJECT, instance.id)).toBeNull();
      expect(await repo.get(INSTANCE, project.id)).toBeNull();
      expect(await repo.findByName(PROJECT, 'instance-secret')).toBeNull();
      expect(await repo.verify(PROJECT, instance.id, TOKEN)).toBe(false);
      // Удаление в чужом скоупе — no-op.
      expect(await repo.remove(PROJECT, instance.id)).toBe(false);
      expect(await repo.get(INSTANCE, instance.id)).not.toBeNull();

      // Изоляция проектов между собой.
      expect(await repo.get(PROJECT_2, project.id)).toBeNull();
      expect(await repo.list(PROJECT_2)).toEqual([]);

      expect(await repo.listRaw(PROJECT)).toHaveLength(1);
      expect(await repo.listRaw(PROJECT_2)).toEqual([]);
    });

    it('фильтры list: вид и имя', async () => {
      const { repo } = await make();
      const token = await repo.create(input({ name: 'pat' }));
      await repo.create(input({ name: 'pem-secret', kind: 'pem', value: 'PEM' }));

      expect((await repo.list(INSTANCE, { kind: 'token' })).map((s) => s.id)).toEqual([token.id]);
      expect((await repo.list(INSTANCE, { kind: 'pem' })).map((s) => s.name)).toEqual([
        'pem-secret',
      ]);
      expect((await repo.list(INSTANCE, { name: 'pat' })).map((s) => s.id)).toEqual([token.id]);
      expect(await repo.list(INSTANCE, { name: 'нет' })).toEqual([]);
      expect(await repo.list(INSTANCE, { kind: 'hash' })).toEqual([]);
    });

    it('reveal/revealRefresh отдают исходные значения; неизвестный id — not_found', async () => {
      const { repo } = await make();
      const created = await repo.create({ ...input(), refreshValue: REFRESH });

      expect(await repo.reveal(INSTANCE, created.id)).toBe(TOKEN);
      expect(await repo.revealRefresh(INSTANCE, created.id)).toBe(REFRESH);
      // Без refresh-токена — null (не ошибка).
      const plain = await repo.create(input({ name: 'no-refresh' }));
      expect(await repo.revealRefresh(INSTANCE, plain.id)).toBeNull();

      await expectCode(repo.reveal(INSTANCE, 'sec_missing'), 'not_found');
      await expectCode(repo.revealRefresh(INSTANCE, 'sec_missing'), 'not_found');
    });

    it('hash: не revealable, verify даёт истину/ложь, значение не на диске', async () => {
      const { repo } = await make();
      const created = await repo.create(
        input({ name: 'svc-key', kind: 'hash', value: HASH_PLAINTEXT }),
      );

      expect(created.revealable).toBe(false);
      expect(JSON.stringify(await repo.list(INSTANCE))).not.toContain(HASH_PLAINTEXT);

      const raw = await repo.listRaw(INSTANCE);
      expect(raw).toHaveLength(1);
      expect(raw[0]!.material!.startsWith('hash:sha256:')).toBe(true);
      expect(raw[0]!.material).not.toContain(HASH_PLAINTEXT);

      await expectCode(repo.reveal(INSTANCE, created.id), 'hash_not_revealable');
      expect(await repo.verify(INSTANCE, created.id, HASH_PLAINTEXT)).toBe(true);
      expect(await repo.verify(INSTANCE, created.id, 'не-то')).toBe(false);
      expect(await repo.verify(INSTANCE, created.id, '')).toBe(false);
    });

    it('verify для не-hash секрета работает без раскрытия значения', async () => {
      const { repo } = await make();
      const created = await repo.create(input());
      expect(await repo.verify(INSTANCE, created.id, TOKEN)).toBe(true);
      expect(await repo.verify(INSTANCE, created.id, `${TOKEN}x`)).toBe(false);
    });

    it('описание: создаётся и нормализуется; правится; пустая строка — удаляет; лимит 500', async () => {
      const { repo } = await make();

      // Края обрезаются: описание — человекочитаемый текст, а не «значимые» пробелы.
      const created = await repo.create(input({ description: '  PAT для GitVerse  ' }));
      expect(created.description).toBe('PAT для GitVerse');
      expect((await repo.get(INSTANCE, created.id))?.description).toBe('PAT для GitVerse');
      expect((await repo.list(INSTANCE))[0]!.description).toBe('PAT для GitVerse');

      // Правка метаданных (значение при этом не меняется).
      const updated = await repo.update(INSTANCE, created.id, { description: 'для CI' });
      expect(updated?.description).toBe('для CI');
      expect(await repo.reveal(INSTANCE, created.id)).toBe(TOKEN);

      // Пустая строка — «описания нет»: поля не остаётся вовсе.
      const cleared = await repo.update(INSTANCE, created.id, { description: '' });
      expect('description' in (cleared ?? {})).toBe(false);

      // Не задано при создании — поля нет (паритет всех реализаций).
      const plain = await repo.create(input({ name: 'no-description' }));
      expect('description' in plain).toBe(false);

      // Лимит длины — 500 символов включительно (PROP-145).
      const edge = await repo.create(input({ name: 'edge', description: 'x'.repeat(500) }));
      expect(edge.description).toHaveLength(500);
      await expectCode(
        repo.create(input({ name: 'too-long', description: 'x'.repeat(501) })),
        'invalid',
      );
      await expectCode(repo.update(INSTANCE, plain.id, { description: 'x'.repeat(501) }), 'invalid');
      // Текст ошибки не содержит значения секрета.
      await expect(
        repo.update(INSTANCE, plain.id, { description: 'x'.repeat(501) }),
      ).rejects.not.toThrow(TOKEN);
    });

    it('update меняет значение и имя; смена kind запрещена', async () => {
      const { repo } = await make();
      const created = await repo.create(input());

      const updated = await repo.update(INSTANCE, created.id, {
        value: 'ghp_rotated-token',
        name: 'gitverse-pat-2',
        expiresAt: '2028-01-01',
        kindSpec: { header: 'X-Api-Key', prefix: '' },
      });
      expect(updated?.name).toBe('gitverse-pat-2');
      expect(updated?.expiresAt).toBe('2028-01-01');
      expect(updated?.rotatedAt).toBeTruthy();
      expect(updated?.createdAt).toBe(created.createdAt);
      expect(await repo.reveal(INSTANCE, created.id)).toBe('ghp_rotated-token');
      // Маска отражает ротацию (материал изменился).
      expect(updated?.mask).not.toBe(created.mask);

      await expectCode(
        repo.update(INSTANCE, created.id, { kind: 'pem' } as unknown as UpdateVaultSecretInput),
        'invalid',
      );
      await expectCode(
        repo.update(INSTANCE, created.id, {
          scope: 'project',
        } as unknown as UpdateVaultSecretInput),
        'scope_mismatch',
      );
      // Неизвестный id — null (без исключения).
      expect(await repo.update(INSTANCE, 'sec_missing', { name: 'x' })).toBeNull();
    });

    it('update hash-записи пересчитывает хеш (старое значение больше не проходит verify)', async () => {
      const { repo } = await make();
      const created = await repo.create(
        input({ name: 'svc-key', kind: 'hash', value: HASH_PLAINTEXT }),
      );

      await repo.update(INSTANCE, created.id, { value: 'новый-секрет' });
      expect(await repo.verify(INSTANCE, created.id, 'новый-секрет')).toBe(true);
      expect(await repo.verify(INSTANCE, created.id, HASH_PLAINTEXT)).toBe(false);
      await expectCode(repo.reveal(INSTANCE, created.id), 'hash_not_revealable');
    });

    it('remove удаляет запись; повторное удаление — false', async () => {
      const { repo } = await make();
      const created = await repo.create(input());

      expect(await repo.remove(INSTANCE, created.id)).toBe(true);
      expect(await repo.get(INSTANCE, created.id)).toBeNull();
      expect(await repo.list(INSTANCE)).toEqual([]);
      expect(await repo.remove(INSTANCE, created.id)).toBe(false);
    });

    it('touch отмечает использование (lastUsedAt)', async () => {
      const { repo } = await make();
      const created = await repo.create(input());
      expect((await repo.get(INSTANCE, created.id))?.lastUsedAt).toBeUndefined();

      await repo.touch(INSTANCE, created.id);
      expect((await repo.get(INSTANCE, created.id))?.lastUsedAt).toBeTruthy();
      // Неизвестный id — no-op, без ошибки.
      await expect(repo.touch(INSTANCE, 'sec_missing')).resolves.toBeUndefined();
    });

    it('listRaw отдаёт материал, но не plaintext', async () => {
      const { repo } = await make();
      await repo.create({ ...input(), refreshValue: REFRESH });

      const raw = await repo.listRaw(INSTANCE);
      expect(raw).toHaveLength(1);
      expect(raw[0]!.material!.startsWith('enc:v1:')).toBe(true);
      expect(raw[0]!.refreshEnc?.startsWith('enc:v1:')).toBe(true);
      expect(JSON.stringify(raw)).not.toContain(TOKEN);
      expect(JSON.stringify(raw)).not.toContain(REFRESH);
      // Наружу не отдаём ссылки на внутреннее состояние.
      raw[0]!.name = 'mutated';
      expect((await repo.list(INSTANCE))[0]!.name).toBe('gitverse-pat');
    });

    it('listRawAll отдаёт записи всех скоупов (preflight ротации и doctor)', async () => {
      const { repo } = await make();
      const instance = await repo.create(input({ name: 'instance-token' }));
      const hash = await repo.create(
        input({ name: 'svc-key', kind: 'hash', value: HASH_PLAINTEXT }),
      );
      const project = await repo.create(
        input({ name: 'project-token', scope: 'project', projectId: 'prj_1' }),
      );
      // Второй проектный шард: список скоупов реализации не знает, но обход
      // всех шардов его видит — именно это нужно ротации и `synth doctor`.
      const other = await repo.create(
        input({ name: 'other-project-token', scope: 'project', projectId: 'prj_2' }),
      );

      const all = await repo.listRawAll();
      expect(new Set(all.map((secret) => secret.id))).toEqual(
        new Set([instance.id, hash.id, project.id, other.id]),
      );
      // Порядок детерминированный: instance-скоуп раньше проектных.
      expect(all.findIndex((secret) => secret.scope === 'project')).toBeGreaterThan(
        all.findIndex((secret) => secret.scope === 'instance'),
      );
      // Материал есть (это операция хранилища), значения секрета — нет.
      expect(all.find((secret) => secret.id === instance.id)!.material!.startsWith('enc:v1:')).toBe(
        true,
      );
      expect(all.find((secret) => secret.id === hash.id)!.material!.startsWith('hash:sha256:')).toBe(
        true,
      );
      expect(JSON.stringify(all)).not.toContain(TOKEN);
      expect(JSON.stringify(all)).not.toContain(HASH_PLAINTEXT);
      // Копии: правка выдачи не меняет хранилище.
      all[0]!.name = 'mutated';
      expect(await repo.findByName(INSTANCE, 'mutated')).toBeNull();
      expect(await repo.findByName(INSTANCE, 'instance-token')).not.toBeNull();
    });

    // --- ADR-151: состояние записи (pending/active/revoked/expired) ---

    it('create без значения → pending: reveal отказывает not_initialized, verify — false', async () => {
      const { repo } = await make();
      const pending = await repo.create({
        name: 'no-value-yet',
        scope: 'instance',
        projectId: null,
        kind: 'token',
        createdBy: 'agent',
      });

      expect(pending.state).toBe('pending');
      expect(pending.initialized).toBe(false);
      // Скрывать нечего — маски нет (а не `mask:` от пустой строки).
      expect(pending.mask).toBe('');
      expect(pending.revealable).toBe(true);

      // Метаданные значения не содержат, запись видна в списке.
      const list = await repo.list(INSTANCE);
      expect(list.map((item) => item.id)).toEqual([pending.id]);
      expect(list[0]!.state).toBe('pending');

      // Материала нет: раскрытие — машинный код, проверка — false (fail-closed).
      await expectCode(repo.reveal(INSTANCE, pending.id), 'not_initialized');
      expect(await repo.verify(INSTANCE, pending.id, TOKEN)).toBe(false);
      // Текст ошибки не содержит значения (его и нет).
      await expect(repo.reveal(INSTANCE, pending.id)).rejects.not.toThrow(TOKEN);
    });

    it('rotate заполняет pending → active (материал появляется, reveal отдаёт значение)', async () => {
      const { repo } = await make();
      const pending = await repo.create({
        name: 'filled-later',
        scope: 'instance',
        projectId: null,
        kind: 'token',
        createdBy: 'agent',
      });

      const filled = await repo.update(INSTANCE, pending.id, { value: TOKEN });
      expect(filled?.state).toBe('active');
      expect(filled?.initialized).toBe(true);
      expect(filled?.mask.startsWith('mask:')).toBe(true);
      expect(filled?.rotatedAt).toBeTruthy();
      expect(await repo.reveal(INSTANCE, pending.id)).toBe(TOKEN);
      expect(await repo.verify(INSTANCE, pending.id, TOKEN)).toBe(true);
    });

    it('revoke → revoked (reveal отказывает, материал сохранён); restore → active', async () => {
      const { repo } = await make();
      const created = await repo.create(input());

      const revoked = await repo.revoke(INSTANCE, created.id);
      expect(revoked?.state).toBe('revoked');
      expect(revoked?.revokedAt).toBeTruthy();
      // Материал при отзыве не стирается — `restore` вернёт запись без перевыпуска.
      expect(revoked?.initialized).toBe(true);
      await expectCode(repo.reveal(INSTANCE, created.id), 'revoked');

      // Повторный отзыв идемпотентен: момент отзыва не сдвигается.
      const again = await repo.revoke(INSTANCE, created.id);
      expect(again?.revokedAt).toBe(revoked?.revokedAt);

      const restored = await repo.restore(INSTANCE, created.id);
      expect(restored?.state).toBe('active');
      expect('revokedAt' in (restored ?? {})).toBe(false);
      expect(await repo.reveal(INSTANCE, created.id)).toBe(TOKEN);

      // Неизвестный id — null, без исключения (как `update`).
      expect(await repo.revoke(INSTANCE, 'sec_missing')).toBeNull();
      expect(await repo.restore(INSTANCE, 'sec_missing')).toBeNull();
    });

    it('expiresAt в прошлом → expired (материал есть, но невалиден)', async () => {
      const { repo } = await make();
      const created = await repo.create(input({ name: 'old-token', expiresAt: '2000-01-01' }));
      expect(created.state).toBe('expired');
      expect(created.initialized).toBe(true);
      // expired — про срок, а не про отсутствие материала: значение читается
      // (решение «нельзя использовать» принимает canUseSecret, а не порт).
      expect(await repo.reveal(INSTANCE, created.id)).toBe(TOKEN);
    });

    // --- ADR-151 (обновление 2026-11-26): виды `text` и `kv` ---

    it("kind:'text': многострочное значение переживает round-trip", async () => {
      const { repo } = await make();
      const text = 'первая строка\nвторая строка\n\n---\nключ = значение 🚀';
      const created = await repo.create(input({ name: 'note', kind: 'text', value: text }));

      expect(created.kind).toBe('text');
      expect(created.revealable).toBe(true);
      expect(created.state).toBe('active');
      expect(await repo.reveal(INSTANCE, created.id)).toBe(text);
      // В метаданных значения нет (только маска).
      expect(JSON.stringify(await repo.list(INSTANCE))).not.toContain('вторая строка');

      // Ротация текста — тоже многострочная и читается целиком.
      const rotated = 'другой\nмногострочный\nдокумент';
      await repo.update(INSTANCE, created.id, { value: rotated });
      expect(await repo.reveal(INSTANCE, created.id)).toBe(rotated);
    });

    it("kind:'kv': значение — JSON-объект, kindSpec.keys сохраняется", async () => {
      const { repo } = await make();
      const value = JSON.stringify({ API_URL: 'https://api.example.com', PRIVATE_NOTE: 'a\nb' });
      const created = await repo.create(
        input({
          name: 'env-bundle',
          kind: 'kv',
          value,
          kindSpec: { keys: ['API_URL', 'PRIVATE_NOTE'] },
        }),
      );

      expect(created.kind).toBe('kv');
      expect(created.kindSpec?.keys).toEqual(['API_URL', 'PRIVATE_NOTE']);
      expect(await repo.reveal(INSTANCE, created.id)).toBe(value);

      // Наружу — имена ключей, но не значения.
      const list = JSON.stringify(await repo.list(INSTANCE));
      expect(list).toContain('API_URL');
      expect(list).not.toContain('api.example.com');
      expect(list).not.toContain('PRIVATE_NOTE\u0000');
    });

    it("kind:'kv': невалидное значение → invalid, текст без значения", async () => {
      const { repo } = await make();
      const marker = 'marker-do-not-leak-kv-contract';
      // Невалидный JSON: имя ключа без кавычек + фрагмент значения.
      const broken = `{TOKEN: ${marker}}`;
      const error = await repo
        .create(input({ name: 'bad-kv', kind: 'kv', value: broken }))
        .catch((err: unknown) => err);
      expect(error).toMatchObject({ code: 'invalid' });
      expect(String((error as Error).message)).not.toContain(marker);
      // Запись не создана.
      expect(await repo.list(INSTANCE)).toEqual([]);
    });

    it("kind:'text': значение длиннее лимита → invalid", async () => {
      const { repo } = await make();
      await expectCode(
        repo.create(input({ name: 'too-big', kind: 'text', value: 'x'.repeat(VAULT_SECRET_VALUE_MAX + 1) })),
        'invalid',
      );
      // Граница включительна: ровно лимит символов — валидное значение.
      const edge = await repo.create(
        input({ name: 'edge', kind: 'text', value: 'x'.repeat(VAULT_SECRET_VALUE_MAX) }),
      );
      expect(edge.state).toBe('active');
      // И на ротации тот же предел.
      await expectCode(
        repo.update(INSTANCE, edge.id, { value: 'y'.repeat(VAULT_SECRET_VALUE_MAX + 1) }),
        'invalid',
      );
    });

    it('project-скоуп без projectId — project_required', async () => {      const { repo } = await make();
      await expectCode(
        repo.create(input({ scope: 'project', projectId: null })),
        'project_required',
      );
      await expectCode(repo.list({ scope: 'project', projectId: null }), 'project_required');
    });

    it('instance-скоуп с projectId — scope_mismatch', async () => {
      const { repo } = await make();
      await expectCode(
        repo.create(input({ scope: 'instance', projectId: 'prj_1' })),
        'scope_mismatch',
      );
    });

    it('ротация мастер-ключа: материал перешифрован, hash — skipped, значение читается', async () => {
      const { repo, rotateKeys } = await make();
      // Без материалов ключей кейс неприменим (PG-заглушка шага 1a).
      if (!rotateKeys) return;

      const token = await repo.create(input({ name: 'pat' }));
      const hash = await repo.create(
        input({ name: 'svc-key', kind: 'hash', value: HASH_PLAINTEXT }),
      );
      const before = (await repo.listRaw(INSTANCE)).find((s) => s.id === token.id)!.material;
      const result = await repo.rotateMasterKey(rotateKeys.oldKey, rotateKeys.newKey);
      expect(result.rotated).toBe(1);
      // hash не ротируется (нужен перевыпуск), его материал не менялся.
      expect(result.skipped).toBeGreaterThanOrEqual(1);

      const after = (await repo.listRaw(INSTANCE)).find((s) => s.id === token.id)!.material!;
      expect(after.startsWith('enc:v1:')).toBe(true);
      expect(after).not.toBe(before);
      // Значение после ротации расшифровывается новым ключом экземпляра.
      expect(await repo.reveal(INSTANCE, token.id)).toBe(TOKEN);
      // hash-запись продолжает проверяться и не раскрывается.
      expect(await repo.reveal(INSTANCE, hash.id).catch((err: { code?: string }) => err.code)).toBe(
        'hash_not_revealable',
      );
      expect(await repo.verify(INSTANCE, hash.id, HASH_PLAINTEXT)).toBe(true);

      // Повторная ротация тех же ключей: перешифровывать нечего.
      const again = await repo.rotateMasterKey(rotateKeys.newKey, rotateKeys.newKey);
      expect(again.rotated).toBe(0);
    });

    it('файловая реализация: шардинг по скоупу — instance.json и project/<id>.json', async () => {
      const { repo, instanceFilePath, vaultDir } = await make();
      if (!instanceFilePath || !vaultDir) return;

      await repo.create(input());
      const instanceRaw = await readFile(instanceFilePath, 'utf-8');
      expect(instanceRaw).not.toContain(TOKEN);
      expect(instanceRaw).toContain('enc:v1:');
      expect(instanceRaw).toContain('"schemaVersion": 1');
      // В instance-файле нет проектных записей.
      await repo.create(input({ name: 'proj', scope: 'project', projectId: 'prj_1' }));
      expect(await readFile(instanceFilePath, 'utf-8')).not.toContain('"proj"');
      // Проектных шардов — по одному на проект.
      const shards = await readdir(`${vaultDir}/project`);
      expect(shards).toHaveLength(1);
      expect(shards[0]).toMatch(/^prj_1-.*\.json$/);
    });

    it('файловая реализация: каталог 0700, файлы 0600', async () => {
      const { repo, instanceFilePath, vaultDir } = await make();
      if (!instanceFilePath || !vaultDir) return;

      await repo.create(input());
      await repo.create(input({ name: 'proj', scope: 'project', projectId: 'prj_1' }));

      const vaultInfo = await stat(vaultDir);
      expect(vaultInfo.isDirectory()).toBe(true);
      expect(vaultInfo.mode & 0o777).toBe(0o700);
      const projectDirInfo = await stat(`${vaultDir}/project`);
      expect(projectDirInfo.mode & 0o777).toBe(0o700);

      const instanceInfo = await stat(instanceFilePath);
      expect(instanceInfo.mode & 0o777).toBe(0o600);
      for (const shard of await readdir(`${vaultDir}/project`)) {
        const info = await stat(`${vaultDir}/project/${shard}`);
        expect(info.mode & 0o777).toBe(0o600);
      }
    });
  });
}
