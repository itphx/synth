import type {
  CreateWebhookSubscriptionInput,
  UpdateWebhookSubscriptionPatch,
  WebhookSecretRef,
  WebhookSubscription,
  WebhookSubscriptionCreated,
} from '@itphx/synth-shared';

/**
 * Порт реестра подписок на исходящие webhooks (ADR-052 этап II, реализация — `WebhookStore`).
 *
 * PROP-145 (фаза 5b): signing-секрет живёт в едином слое секретов (vault,
 * `VaultSecretRepository`, `kind: 'token'`), а запись подписки несёт ссылку
 * `secretRef` + `secretPrefix` (префикс для UI). Наружу plaintext отдаётся только
 * в `create`/`regenerateSecret`, а для доставки — через `getSecret`. Метка `label`
 * уникальна глобально (регистронезависимо).
 *
 * Legacy-раскладка (секрет зашифрован в самой записи: `secret` в файле,
 * `secret_enc` в БД) сохраняется для непереехавших подписок и для реализации,
 * собранной без порта секретов: чтение идёт прежним путём с предупреждением
 * «legacy, перенесите».
 */
export interface WebhookRepository {
  list(): Promise<WebhookSubscription[]>;
  get(id: string): Promise<WebhookSubscription | null>;
  create(input: CreateWebhookSubscriptionInput, createdBy: string): Promise<WebhookSubscriptionCreated>;
  update(id: string, patch: UpdateWebhookSubscriptionPatch): Promise<WebhookSubscription | null>;
  /** Мягкое включение/отключение (`disabledAt`). */
  setEnabled(id: string, enabled: boolean): Promise<WebhookSubscription | null>;
  remove(id: string): Promise<boolean>;
  regenerateSecret(id: string): Promise<WebhookSubscriptionCreated | null>;
  /** Расшифрованный signing-секрет (только для доставки). */
  getSecret(id: string): Promise<string | null>;
  touchDelivery(id: string, status: 'ok' | 'failed'): Promise<void>;
}

/**
 * PROP-145 (фаза 5b): факт раскладки секрета подписки — **без значения**.
 *
 * Единственное, что нужно миграции и `synth doctor`: переехала ли подписка в
 * vault и остался ли у неё legacy-секрет (резерв до проверки человеком).
 */
export interface WebhookSecretPlacement {
  id: string;
  label: string;
  /** Ссылка на запись vault уже стоит (материал в vault). */
  hasSecretRef: boolean;
  /**
   * id записи vault (`sec_…`), если ссылка стоит — метаданные для обратного
   * индекса ссылок (`GET /api/v2/secrets/:id/refs`) и диагностики. Значения
   * здесь нет и быть не может: ссылка его не содержит.
   */
  secretId?: string;
  /** В записи ещё лежит legacy-секрет (зашифрованный `secret`/`secret_enc`). */
  hasLegacySecret: boolean;
}

/**
 * PROP-145 (фаза 5b): **внутренняя операция хранилища** — поставить (или снять)
 * ссылку записи подписки на vault-секрет со signing-значением.
 *
 * Почему отдельный интерфейс, а не метод доменного порта: ссылка — деталь
 * раскладки хранилища (как зашифрованный `secret` в файле и `secret_enc` в БД).
 * Домен (`WebhookRepository`) её не видит и не создаёт: подписки создаются через
 * `create`, а ссылку ставит миграция (`migrateWebhookSecretsToVault`) и сами
 * реализации при создании/ротации секрета. Расширять `WebhookRepository`
 * методами обслуживания значило бы менять контракт порта, которым пользуются
 * доставка и роуты.
 */
export interface WebhookSecretRefWriter {
  /**
   * Раскладка секретов всех подписок (без значений) — вход миграции и проверки
   * `webhooks-vault` в `synth doctor`. Сырые значения не нужны: legacy-секрет
   * читается доменным `getSecret`, точка раскрытия остаётся одна.
   */
  listSecretPlacements(): Promise<WebhookSecretPlacement[]>;
  /**
   * Записывает ссылку на vault-секрет; `purgeLegacy` — удалить legacy-секрет из
   * записи (после сверки материала).
   *
   * @returns `false`, если подписки нет (удалена параллельно).
   */
  assignSecretRef(
    id: string,
    ref: WebhookSecretRef,
    opts?: { purgeLegacy?: boolean },
  ): Promise<boolean>;
}
