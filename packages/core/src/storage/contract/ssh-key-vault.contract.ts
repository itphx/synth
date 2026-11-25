/**
 * Паспорт порта SSH-ключей **с портом секретов** (PROP-145, фаза 5a): материал
 * ключа живёт в vault, запись ключа несёт только ссылку `secretRef`.
 *
 * Зачем отдельный блок рядом с `describeSSHKeyRepository`: тот паспорт
 * (`secrets.ts`) описывает **доменный** контракт (`SSHKeyRepository`), который
 * не зависит от раскладки материала и одинаков для стора с портом секретов и без
 * него. Здесь проверяется вторая половина модели — та, что обязана совпадать у
 * файловой, in-memory и SQL-реализаций, иначе миграция фазы создаст записи vault,
 * которые прочитает не каждый backend:
 *
 * - `create` с портом секретов кладёт материал **только** в vault: в сырой записи
 *   (`listRaw` — админский путь хранилища) нет ни `privateKey`, ни `passphrase`,
 *   зато есть `secretRef`, а в vault лежит запись `ssh-<id>` вида `keypair`
 *   (приватный ключ — значение, passphrase — второй секрет `revealRefresh`);
 * - `reveal` возвращает материал (единственный путь его получить), и после
 *   `update` материала читается **новое** значение — ссылка при этом не меняется;
 * - `delete` убирает и запись vault (если на неё больше никто не ссылается);
 * - публичный DTO (`list`/`get`/`listForAgent`) не содержит ни `secretRef`, ни
 *   материала: ссылка — деталь раскладки хранилища, а не доменное поле.
 *
 * Значения в отчётах не участвуют: проверки сравнивают материал только между
 * собой (значение из vault против ожидаемого), в диагностику попадают id/имена.
 */
import { describe, expect, it } from 'vitest';
import type { VaultSecretScopeRef } from '@itphx/synth-shared';
import type {
  SSHKeyRepository,
  SshKeySecretRefWriter,
  VaultSecretRepository,
} from '../ports/index.js';
import { sshKeySecretName } from '../../security/ssh-key-vault.js';

/** Instance-скоуп vault — единственный, в котором живут SSH-ключи (ADR-076). */
const INSTANCE: VaultSecretScopeRef = { scope: 'instance', projectId: null };

/** Тестовый материал ключа: его не должно быть видно ни в DTO, ни в сырой записи. */
const PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'ssh-key-material-do-not-leak',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');
/** Новый материал для `update` (значение обязано дойти до vault). */
const NEW_PRIVATE_KEY = [
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'ssh-key-material-rotated-do-not-leak',
  '-----END OPENSSH PRIVATE KEY-----',
].join('\n');
/** Passphrase — второй секрет записи vault (`refreshEnc`). */
const PASSPHRASE = 'ssh-key-passphrase-do-not-leak';

/** Порт SSH-ключей, умеющий ставить ссылку на vault-секрет (миграция/реализации). */
export type SshKeyVaultRepository = SSHKeyRepository & SshKeySecretRefWriter;

/**
 * Паспорт связки «порт SSH-ключей + порт секретов» (PROP-145, фаза 5a).
 *
 * `make()` возвращает оба порта: реализация обязана использовать **тот же**
 * экземпляр vault, что отдан здесь, — иначе проверки «материал в vault» ничего
 * не доказывают.
 */
export function describeSshKeyVaultRepository(
  name: string,
  make: () => Promise<{
    repo: SshKeyVaultRepository;
    secrets: VaultSecretRepository;
    dispose?: () => Promise<void>;
  }>,
): void {
  describe(name, () => {
    it('create: материал только в vault, в записи — secretRef; публичный DTO без ссылки', async () => {
      const { repo, secrets } = await make();
      const created = await repo.create({
        name: 'deploy',
        privateKey: PRIVATE_KEY,
        passphrase: PASSPHRASE,
      });

      // Публичный DTO: ни материала, ни ссылки на vault.
      const dto = created as unknown as Record<string, unknown>;
      expect(dto.privateKey).toBeUndefined();
      expect(dto.passphrase).toBeUndefined();
      expect(dto.secretRef).toBeUndefined();
      const serialized = JSON.stringify(await repo.list());
      expect(serialized).not.toContain(PRIVATE_KEY);
      expect(serialized).not.toContain('secretRef');

      // Сырая запись (админский путь `listRaw`): ссылка есть, материала нет.
      const raw = (await repo.listRaw()).find((record) => record.id === created.id);
      expect(raw).toBeDefined();
      expect(raw?.privateKey).toBeUndefined();
      expect(raw?.passphrase).toBeUndefined();
      expect(raw?.secretRef?.scope).toBe('instance');
      expect(raw?.secretRef?.secretId).toBeTruthy();

      // Материал лежит в vault под детерминированным именем `ssh-<id>`.
      const secret = await secrets.findByName(INSTANCE, sshKeySecretName(created.id));
      expect(secret).not.toBeNull();
      expect(secret?.kind).toBe('keypair');
      expect(secret?.id).toBe(raw?.secretRef?.secretId);
      expect(secret?.revealable).toBe(true);
      expect(secret?.hasRefresh).toBe(true);
      expect(await secrets.reveal(INSTANCE, secret!.id)).toBe(PRIVATE_KEY);
      expect(await secrets.revealRefresh(INSTANCE, secret!.id)).toBe(PASSPHRASE);

      // `reveal` порта ключей — единственный путь получить материал.
      expect(await repo.reveal(created.id)).toEqual({
        privateKey: PRIVATE_KEY,
        passphrase: PASSPHRASE,
      });
    });

    it('update материала: значение в vault заменяется, ссылка не меняется', async () => {
      const { repo, secrets } = await make();
      const created = await repo.create({
        name: 'deploy-update',
        privateKey: PRIVATE_KEY,
        passphrase: PASSPHRASE,
      });
      const before = (await repo.listRaw())[0]?.secretRef;
      expect(before).toBeDefined();

      const updated = await repo.update(created.id, { privateKey: NEW_PRIVATE_KEY });
      expect((updated as unknown as Record<string, unknown>).privateKey).toBeUndefined();

      // Ссылка та же (запись vault не пересоздаётся), материал — новый.
      const after = (await repo.listRaw())[0]?.secretRef;
      expect(after?.secretId).toBe(before?.secretId);
      expect(await secrets.reveal(INSTANCE, after!.secretId)).toBe(NEW_PRIVATE_KEY);
      expect(await repo.reveal(created.id)).toEqual({
        privateKey: NEW_PRIVATE_KEY,
        passphrase: PASSPHRASE,
      });

      // Пустая passphrase — «второго секрета нет»: `reveal` его больше не отдаёт.
      await repo.update(created.id, { passphrase: '' });
      expect(await repo.reveal(created.id)).toEqual({ privateKey: NEW_PRIVATE_KEY });
      expect(await secrets.revealRefresh(INSTANCE, after!.secretId)).toBeNull();

      // Метаданные после смены материала по-прежнему без ссылки.
      const meta = await repo.get(created.id);
      expect(meta?.name).toBe('deploy-update');
      expect((meta as unknown as Record<string, unknown>).secretRef).toBeUndefined();
    });

    it('delete: запись vault удаляется вместе с ключом', async () => {
      const { repo, secrets } = await make();
      const created = await repo.create({ name: 'deploy-delete', privateKey: PRIVATE_KEY });
      const ref = (await repo.listRaw())[0]?.secretRef;
      expect(ref).toBeDefined();

      expect(await repo.delete(created.id)).toBe(true);
      expect(await repo.get(created.id)).toBeNull();
      expect(await secrets.get(INSTANCE, ref!.secretId)).toBeNull();
    });

    it('get/list/listForAgent и политика ключа — без изменений (ссылка наружу не течёт)', async () => {
      const { repo } = await make();
      const created = await repo.create({
        name: 'agent-key',
        privateKey: PRIVATE_KEY,
        usages: ['git', 'ssh'],
        allowHosts: ['git.example.com'],
        allowPorts: [22],
      });
      await repo.linkAgent(created.id, 'agent-1');

      const fetched = await repo.get(created.id);
      expect(fetched?.name).toBe('agent-key');
      expect(fetched?.usages).toEqual(['git', 'ssh']);
      expect(fetched?.allowHosts).toEqual(['git.example.com']);
      expect(fetched?.allowPorts).toEqual([22]);
      expect(fetched?.agentIds).toEqual(['agent-1']);

      const forAgent = await repo.listForAgent('agent-1');
      expect(forAgent.map((key) => key.id)).toEqual([created.id]);
      expect((forAgent[0] as unknown as Record<string, unknown>).secretRef).toBeUndefined();
      expect(await repo.listForAgent('agent-2')).toEqual([]);

      const list = await repo.list();
      expect(list.map((key) => key.id)).toEqual([created.id]);
    });
  });
}
