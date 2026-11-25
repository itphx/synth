import type {
  SshKeySecretRef,
  SSHKey,
  SSHKeyCreateRequest,
  SSHKeyMeta,
  SSHKeyUpdateRequest,
} from '@itphx/synth-shared';
import type { RotateMasterKeyOptions, RotateMasterKeyResult } from '../ssh-key-store.js';

/**
 * Порт хранилища SSH-ключей агентов (ADR-076 §T2, реализация — `SSHKeyStore`).
 *
 * Инвариант: публичные методы не отдают секреты — расшифровка только через
 * `reveal()` (подстановка в git). Секреты зашифрованы at-rest AES-256-GCM.
 */
export interface SSHKeyRepository {
  list(): Promise<SSHKeyMeta[]>;
  /**
   * Сырые записи, ВКЛЮЧАЯ зашифрованные секреты — только для админских операций
   * хранилища (ротация мастер-ключа), не для HTTP/обычных путей чтения.
   */
  listRaw(): Promise<SSHKey[]>;
  /** Ротация мастер-ключа (one-shot); preflight + dry-run. */
  rotateMasterKey(
    oldKey: Buffer,
    newKey: Buffer,
    opts?: RotateMasterKeyOptions,
  ): Promise<RotateMasterKeyResult>;
  listForAgent(agentId: string): Promise<SSHKeyMeta[]>;
  get(id: string): Promise<SSHKeyMeta | null>;
  create(input: SSHKeyCreateRequest): Promise<SSHKeyMeta>;
  update(id: string, patch: SSHKeyUpdateRequest): Promise<SSHKeyMeta | null>;
  delete(id: string): Promise<boolean>;
  linkAgent(id: string, agentId: string): Promise<SSHKeyMeta | null>;
  unlinkAgent(id: string, agentId: string): Promise<SSHKeyMeta | null>;
  /** Расшифрованные секреты — ТОЛЬКО для подстановки в git. */
  reveal(id: string): Promise<{ privateKey: string; passphrase?: string } | null>;
}

/**
 * PROP-145 (фаза 5a): **внутренняя операция хранилища** — поставить (или снять)
 * ссылку записи SSH-ключа на vault-секрет с материалом.
 *
 * Почему отдельный интерфейс, а не метод доменного порта: ссылка — деталь
 * раскладки хранилища (как зашифрованный `privateKey` в файле и `private_enc` в
 * БД). Домен (`SSHKeyRepository`) её не видит и не создаёт: ключи создаются через
 * `create`, а ссылку ставит миграция (`migrateSshKeysToVault`) и сами реализации
 * при создании/обновлении материала. Расширять `SSHKeyRepository` методами
 * обслуживания значило бы менять контракт порта, которым пользуются git-операции.
 */
export interface SshKeySecretRefWriter {
  /**
   * Записывает ссылку на vault-секрет; `purgeMaterial` — удалить legacy-поля
   * (`privateKey`/`passphrase`) из записи (после сверки материала).
   *
   * @returns `false`, если ключа нет (удалён параллельно).
   */
  assignSecretRef(
    id: string,
    ref: SshKeySecretRef,
    opts?: { purgeMaterial?: boolean },
  ): Promise<boolean>;
}
