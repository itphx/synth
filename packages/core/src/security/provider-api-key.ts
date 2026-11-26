/**
 * PROP-145 (шаг 3b): **единый** резолвер API-ключа LLM-провайдера.
 *
 * До шага ключ провайдера лежал plaintext в `{dataDir}/providers/<name>.json` и
 * читался из конфига в четырёх независимых местах (движок через
 * `providerLoader`/`toCoreProviderConfig`, `POST /providers/:name/test`,
 * `POST /models/fetch`, LLM-прокси managed-backend). Теперь источник истины —
 * порт секретов (`VaultSecretRepository`, PROP-145 шаг 1a), а чтение идёт
 * **одним** путём:
 *
 * | Приоритет | Источник | Когда |
 * |-----------|----------|-------|
 * | 1 | `env` | `SYNTH_<NAME>_API_KEY` (алиас прежнего env-синка — `SYNTH_PROVIDER_<NAME>_API_KEY`); пустое значение = «не задан» |
 * | 2 | `vault` | `provider.apiKeyRef` (вид `token`, скоуп **только** `instance`) |
 * | 3 | `legacy` | plaintext `provider.apiKey` (deprecated, обратная совместимость) + `warn` один раз на провайдера |
 * | 4 | `none` | ключа нет |
 *
 * Правила (PROP-145 «Резолвер и приоритеты» и «Значения не логируются»):
 * - **значение не попадает ни в лог, ни в ответ**: наружу отдаются только
 *   маска (`maskProviderApiKey`) и источник (`ProviderApiKeySource`);
 * - ошибка разрешения — типизированный машинный код (`ProviderApiKeyError`)
 *   либо код порта (`VaultSecretStoreError`), тексты без значения;
 * - ссылка на неразрешимый секрет — **fail-closed**: без ключа нельзя молча
 *   вызывать API провайдера («пустой ключ» дал бы невнятный 401).
 *
 * Синхронные потребители (движок: `providerLoader` → `toCoreProviderConfig`)
 * получают уже разрешённое значение через `ProviderApiKeyCache`: резолв —
 * асинхронный и выполняется **до** вызовами (`refresh`/`refreshAll`), как
 * требует контракт движка.
 */
import { maskExternalSecret } from '@itphx/synth-shared';

import type { VaultSecretRepository } from '../storage/ports/vault-secret-repository.js';
import { VaultSecretStoreError } from '../storage/ports/vault-secret-repository.js';
import { warning } from '../logger.js';

/** Источник действующего ключа провайдера (в ответах API — `apiKeySource`). */
export type ProviderApiKeySource = 'env' | 'vault' | 'legacy' | 'none';

/** Ссылка провайдера на секрет vault (структурно совпадает с shared `ProviderApiKeyRef`). */
export interface ProviderApiKeyRefLike {
  secretId: string;
  scope: string;
}

/** Минимум сведений о провайдере, нужный резолверу. */
export interface ProviderApiKeyTarget {
  name: string;
  apiKey?: string;
  apiKeyRef?: ProviderApiKeyRefLike;
}

/** Зависимости резолвера (порт секретов, окружение, логгер). */
export interface ProviderApiKeyDeps {
  /** Порт секретов vault (`StorageContext.secrets`); не задан — `apiKeyRef` не разрешается. */
  secrets?: VaultSecretRepository | null;
  /** Окружение (по умолчанию `process.env`); подменяется в тестах. */
  env?: NodeJS.ProcessEnv;
  /** Логгер группы (`warning` core-логгера по умолчанию). */
  log?: (group: string, message: string) => void;
}

/** Результат разрешения: значение (никогда не логируется/не отдаётся) и источник. */
export interface ProviderApiKeyResolution {
  value: string;
  source: ProviderApiKeySource;
  /**
   * Готовая маска записи vault (необратимая сводка **шифротекста**, ADR-151,
   * `VaultSecretMeta.mask`). Задана только для `source:'vault'` — это лучший
   * вариант маски: она не пересчитывается из значения и не зависит от длины
   * открытого ключа.
   */
  mask?: string;
}

/** Машинные коды ошибок разрешения (без значений ключа в текстах). */
export type ProviderApiKeyErrorCode =
  /** Порт секретов не подключён — ссылку разрешить нечем. */
  | 'secrets_unavailable'
  /** Секрет, на который ссылается провайдер, не найден (удалён/чужой скоуп). */
  | 'secret_not_found'
  /** Секрет другого вида (`oauth2`/`pem`/`hash`/…) — ключом провайдера быть не может. */
  | 'secret_kind_unsupported'
  /**
   * Секрет создан без значения (`pending`, ADR-151): материала нет — ключ нужно
   * вписать. Ошибка своего домена: провайдер не может работать без ключа.
   */
  | 'secret_not_initialized'
  /** Секрет отозван (`revokedAt`, ADR-151): использовать его нельзя до `restore`. */
  | 'secret_revoked'
  /** Ссылка не `instance`-скоупа: провайдер инстансный, проектный секрет ему недоступен. */
  | 'secret_scope_mismatch'
  /** Секрет раскрылся в пустое значение — использовать его как ключ нельзя. */
  | 'secret_empty';

/** Типизированная ошибка разрешения (текст не содержит значения ключа/секрета). */
export class ProviderApiKeyError extends Error {
  constructor(
    readonly code: ProviderApiKeyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderApiKeyError';
  }
}

/** Группа логирования (совпадает с группой роутов провайдеров). */
const LOG_GROUP = 'PROVIDERS';

/** Имя записи vault с ключом провайдера (`<provider>-api-key`, PROP-145 шаг 3b). */
export function providerApiKeySecretName(providerName: string): string {
  return `${providerName}-api-key`;
}

/** Описание записи vault — видно оператору в разделе «Секреты». */
export function providerApiKeySecretDescription(providerName: string): string {
  return `API-ключ провайдера ${providerName}`;
}

/**
 * Имена env-переменных ключа провайдера в порядке приоритета.
 *
 * `SYNTH_<NAME>_API_KEY` — контракт PROP-145 (имя провайдера в верхнем регистре,
 * `-` → `_`). `SYNTH_PROVIDER_<NAME>_API_KEY` — **совместимость** с прежним
 * env-синком (ADR-038, `providers/sync-from-env.ts`): переменная уже
 * используется в установках, и её молчаливое игнорирование сломало бы их.
 */
export function providerApiKeyEnvNames(providerName: string): string[] {
  const normalized = providerName.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (normalized === '') return [];
  return [`SYNTH_${normalized}_API_KEY`, `SYNTH_PROVIDER_${normalized}_API_KEY`];
}

/**
 * Маска ключа для ответов API — **необратимая сводка** значения.
 *
 * Security-аудит ADR-151 (F-6): прежняя маска (`sk-...cdef`) показывала
 * префикс и суффикс **открытого** значения — этого достаточно, чтобы
 * подтвердить догадку о ключе (вендоры выдают ключи с узнаваемым префиксом) и
 * чтобы увести часть значения в логи/скриншоты. Теперь наружу идёт только
 * отпечаток той же природы, что у прочих секретов (`maskExternalSecret`,
 * FNV-1a): `mask:<16 hex>`. Из него нельзя восстановить ни значение, ни его
 * длину, ни префикс/суффикс, но можно отличить один записанный ключ от другого
 * и заметить ротацию (стабильность + различие).
 *
 * Для `source:'vault'` вызывающий предпочитает маску **шифротекста** из
 * метаданных записи (`ProviderApiKeyResolution.mask`) — она и вовсе не зависит
 * от значения. Эта функция — для `env`/`legacy`-ключей, где метаданных нет.
 */
export function maskProviderApiKey(value: string | null | undefined): string {
  const raw = (value ?? '').trim();
  if (raw === '') return '';
  return maskExternalSecret(raw);
}

/** Признак «ключа нет» (пустая строка/пробелы — отсутствие, PROP-145). */
function isBlank(value: string | undefined | null): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

/**
 * Уже предупреждённые провайдеры: `warn` про plaintext-ключ — **один раз** на
 * провайдера за жизнь процесса (иначе резолв на каждом ходе залил бы лог).
 */
const legacyWarned = new Set<string>();

/** Сброс предупреждений (тесты; в рантайме не вызывается). */
export function resetProviderApiKeyLegacyWarnings(): void {
  legacyWarned.clear();
}

/**
 * PROP-145 (шаг 3b): разрешает действующий API-ключ провайдера.
 *
 * Порядок: `env` → `vault` (`apiKeyRef`) → `legacy` (`apiKey`) → `none`.
 * Значение возвращается вызывающему (транспорт/проверка соединения) и
 * **никогда** не логируется; в лог попадают только имя провайдера и код.
 *
 * @throws ProviderApiKeyError — ссылка не разрешается (`secret_not_found`,
 * `secret_kind_unsupported`, `secret_scope_mismatch`, `secrets_unavailable`,
 * `secret_empty`);
 * @throws VaultSecretStoreError — порт не смог раскрыть материал
 * (`decrypt_failed`, `encryption_unavailable`).
 */
export async function resolveProviderApiKey(
  provider: ProviderApiKeyTarget,
  deps: ProviderApiKeyDeps = {},
): Promise<ProviderApiKeyResolution> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? warning;

  // 1. env — «locked» источник (PROP-145: env приоритетнее vault).
  for (const envName of providerApiKeyEnvNames(provider.name)) {
    const fromEnv = env[envName];
    if (!isBlank(fromEnv)) return { value: (fromEnv as string).trim(), source: 'env' };
  }

  // 2. vault — ссылка `apiKeyRef` (единственный способ записи через API).
  const ref = provider.apiKeyRef;
  if (ref && !isBlank(ref.secretId)) {
    if (!deps.secrets) {
      throw new ProviderApiKeyError(
        'secrets_unavailable',
        `Провайдер «${provider.name}»: ключ в vault, но слой секретов не подключён (PROP-145)`,
      );
    }
    if (ref.scope !== 'instance') {
      // Провайдер — сущность инстанса: проектный секрет ему недоступен (fail-closed).
      throw new ProviderApiKeyError(
        'secret_scope_mismatch',
        `Провайдер «${provider.name}»: ссылка на секрет скоупа «${ref.scope}» — `
          + 'провайдер может ссылаться только на instance-секрет (PROP-145)',
      );
    }
    const scopeRef = { scope: 'instance' as const, projectId: null };
    const meta = await deps.secrets.get(scopeRef, ref.secretId);
    if (!meta) {
      throw new ProviderApiKeyError(
        'secret_not_found',
        `Провайдер «${provider.name}»: секрет ${ref.secretId} не найден `
          + '(ссылка apiKeyRef битая — перенесите ключ заново, PROP-145)',
      );
    }
    if (meta.kind !== 'token') {
      throw new ProviderApiKeyError(
        'secret_kind_unsupported',
        `Провайдер «${provider.name}»: секрет ${ref.secretId} вида «${meta.kind}» — `
          + 'ключом провайдера может быть только secret вида token (PROP-145)',
      );
    }
    // ADR-151: запись без значения или отозванная — для провайдера материала нет
    // (ошибка своего домена, а не "пустой ключ").
    if (!meta.initialized) {
      throw new ProviderApiKeyError(
        'secret_not_initialized',
        `Провайдер «${provider.name}»: у секрета ${ref.secretId} нет значения — `
          + 'впишите ключ (POST /api/v2/secrets/:id/rotate, ADR-151)',
      );
    }
    if (meta.state === 'revoked') {
      throw new ProviderApiKeyError(
        'secret_revoked',
        `Провайдер «${provider.name}»: секрет ${ref.secretId} отозван — `
          + 'верните его в строй (POST /api/v2/secrets/:id/restore, ADR-151)',
      );
    }
    const revealed = await deps.secrets.reveal(scopeRef, ref.secretId);
    if (isBlank(revealed)) {
      throw new ProviderApiKeyError(
        'secret_empty',
        `Провайдер «${provider.name}»: секрет ${ref.secretId} пуст — ключ не задан (PROP-145)`,
      );
    }
    // Маска — из метаданных записи (сводка шифротекста), а не из значения.
    return { value: revealed.trim(), source: 'vault', ...(meta.mask ? { mask: meta.mask } : {}) };
  }

  // 3. legacy — plaintext в `providers/<name>.json` (deprecated, читается).
  if (!isBlank(provider.apiKey)) {
    if (!legacyWarned.has(provider.name)) {
      legacyWarned.add(provider.name);
      log(
        LOG_GROUP,
        `Провайдер «${provider.name}»: API-ключ лежит plaintext в providers/${provider.name}.json — `
          + 'перенесите в vault (POST /api/v2/providers/migrate-keys, PROP-145)',
      );
    }
    return { value: (provider.apiKey as string).trim(), source: 'legacy' };
  }

  // 4. none — ключа нет (локальные провайдеры вроде Ollama живут и так).
  return { value: '', source: 'none' };
}

/** Код ошибки разрешения (свой или порта) — машинный код для HTTP/событий. */
export function providerApiKeyErrorCode(err: unknown): string {
  if (err instanceof ProviderApiKeyError) return err.code;
  if (err instanceof VaultSecretStoreError) return err.code;
  return 'api_key_unresolved';
}

// ---------------------------------------------------------------------------
// Запись ключа в vault (create/patch провайдера и миграция legacy)
// ---------------------------------------------------------------------------

/** Результат сохранения ключа провайдера в vault. */
export interface LinkProviderApiKeyInput {
  providerName: string;
  /** Новое plaintext-значение ключа (шифруется внутри слоя хранения). */
  value: string;
  /** Кто выполняет операцию (`createdBy` записи vault). */
  actor: string | null;
  /** Прежняя ссылка провайдера: переиспользуется, чтобы не плодить записи. */
  existingRef?: ProviderApiKeyRefLike | undefined;
}

/** Скоуп провайдерских секретов — всегда `instance` (PROP-145). */
const INSTANCE_SCOPE = { scope: 'instance' as const, projectId: null };

/**
 * Создаёт/обновляет vault-секрет с ключом провайдера и возвращает ссылку.
 *
 * Имя записи — `<provider>-api-key` (PROP-145 шаг 3b). Сначала пробуем прежнюю
 * ссылку провайдера, затем поиск по имени (оператор мог создать секрет руками),
 * иначе — создание. Значение наружу не возвращается, только `secretId`.
 */
export async function linkProviderApiKey(
  secrets: VaultSecretRepository,
  input: LinkProviderApiKeyInput,
): Promise<{ secretId: string; scope: 'instance'; action: 'create' | 'update' }> {
  const { providerName, value } = input;
  const name = providerApiKeySecretName(providerName);
  const description = providerApiKeySecretDescription(providerName);

  // 1. Прежняя ссылка: обновляем значение на месте (id/скоуп неизменяемы).
  const existingId = input.existingRef?.secretId?.trim();
  if (existingId && input.existingRef?.scope === 'instance') {
    const updated = await secrets.update(INSTANCE_SCOPE, existingId, { value });
    if (updated) return { secretId: updated.id, scope: 'instance', action: 'update' };
  }

  // 2. Секрет с ожидаемым именем уже есть в скоупе — переиспользуем.
  const byName = await secrets.findByName(INSTANCE_SCOPE, name);
  if (byName) {
    if (byName.kind !== 'token') {
      throw new ProviderApiKeyError(
        'secret_kind_unsupported',
        `Секрет ${name} вида «${byName.kind}» — ключом провайдера может быть только token (PROP-145)`,
      );
    }
    const updated = await secrets.update(INSTANCE_SCOPE, byName.id, { value });
    if (updated) return { secretId: updated.id, scope: 'instance', action: 'update' };
  }

  // 3. Новый секрет: вид `token`, скоуп `instance`, автор — актор запроса.
  const created = await secrets.create({
    name,
    description,
    scope: 'instance',
    projectId: null,
    kind: 'token',
    value,
    createdBy: input.actor,
  });
  return { secretId: created.id, scope: 'instance', action: 'create' };
}

/**
 * Снимает ссылку провайдера с секрета.
 *
 * Решение (PROP-145 шаг 3b): секрет **удаляется**, если на него больше никто не
 * ссылается (проверку делает вызывающий — `removeProviderApiKey`). Иначе (секрет
 * переиспользуют вручную/другим провайдером) остаётся жить: удалять чужие
 * ссылки из-за снятия одной — потеря данных.
 */
export async function removeProviderApiKey(
  secrets: VaultSecretRepository,
  ref: ProviderApiKeyRefLike | undefined,
  opts: { stillReferenced?: (secretId: string) => Promise<boolean> } = {},
): Promise<'removed' | 'kept' | 'absent'> {
  const id = ref?.secretId?.trim();
  if (!id || ref?.scope !== 'instance') return 'absent';
  if (opts.stillReferenced && (await opts.stillReferenced(id))) return 'kept';
  const removed = await secrets.remove(INSTANCE_SCOPE, id);
  return removed ? 'removed' : 'absent';
}

// ---------------------------------------------------------------------------
// Кэш для синхронных потребителей движка
// ---------------------------------------------------------------------------

/** Состояние кэша: разрешённое значение либо ошибка разрешения. */
type CacheState =
  | { kind: 'value'; value: string; source: ProviderApiKeySource }
  | { kind: 'error'; error: Error };

/** Опции кэша (всё, что нужно, чтобы подменить окружение и загрузчик в тестах). */
export interface ProviderApiKeyCacheOptions {
  /** Чтение конфига провайдера (обычно `providerCache.get`). */
  load: (name: string) => ProviderApiKeyTarget | null | undefined;
  /** Имена всех известных провайдеров для `refreshAll`. */
  names?: () => string[] | Promise<string[]>;
  secrets?: VaultSecretRepository | null;
  env?: NodeJS.ProcessEnv;
  log?: (group: string, message: string) => void;
}

/**
 * PROP-145 (шаг 3b): кэш разрешённых ключей для **синхронного** пути движка.
 *
 * Движок получает провайдера из `providerLoader` синхронно
 * (`toCoreProviderConfig` → `ProviderFactory.create`), поэтому резолв
 * выполняется заранее (`refresh`/`refreshAll` — на старте и после мутаций
 * каталога), а `apply` лишь подставляет готовое значение.
 *
 * Ошибка разрешения **бросается** из `apply` (fail-closed): провайдер с битой
 * ссылкой не должен вызываться без ключа — иначе пользователь увидит 401 от
 * вендора вместо машинного кода причины.
 */
export class ProviderApiKeyCache {
  private readonly _states = new Map<string, CacheState>();
  private readonly _opts: ProviderApiKeyCacheOptions;

  constructor(options: ProviderApiKeyCacheOptions) {
    this._opts = options;
  }

  /** Разрешает ключ одного провайдера и запоминает результат (ошибки — тоже). */
  async refresh(name: string): Promise<void> {
    const provider = this._opts.load(name);
    if (!provider) {
      this._states.delete(name);
      return;
    }
    try {
      const resolution = await resolveProviderApiKey(provider, {
        ...(this._opts.secrets !== undefined ? { secrets: this._opts.secrets } : {}),
        ...(this._opts.env !== undefined ? { env: this._opts.env } : {}),
        ...(this._opts.log !== undefined ? { log: this._opts.log } : {}),
      });
      this._states.set(name, { kind: 'value', value: resolution.value, source: resolution.source });
    } catch (err) {
      // Ошибку не пробрасываем: `refreshAll` на старте не должен падать из-за
      // одного битого провайдера — она всплывёт при первой попытке его вызвать.
      this._states.set(name, {
        kind: 'error',
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }

  /** Разрешает ключи всех известных провайдеров. */
  async refreshAll(): Promise<void> {
    const names = this._opts.names ? await this._opts.names() : [];
    await Promise.all(names.map((name) => this.refresh(name)));
  }

  /** Пересобирает состояние явного набора провайдеров (мутация каталога). */
  async refreshNames(names: readonly string[]): Promise<void> {
    for (const name of names) {
      if (this._opts.load(name)) await this.refresh(name);
      else this.forget(name);
    }
  }

  /** Забывает состояние (провайдер удалён/пересоздан). */
  forget(name: string): void {
    this._states.delete(name);
  }

  /** Источник действующего ключа (`none` — ключа нет; `error` — не разрешился). */
  sourceOf(name: string): ProviderApiKeySource | 'error' {
    const state = this._states.get(name);
    if (!state) return 'none';
    return state.kind === 'error' ? 'error' : state.source;
  }

  /**
   * Подставляет разрешённый ключ в конфиг провайдера (синхронно).
   *
   * @throws ProviderApiKeyError | VaultSecretStoreError — ссылка не разрешилась.
   */
  apply<T extends { name: string }>(provider: T): T & { apiKey?: string } {
    const state = this._states.get(provider.name);
    // Провайдер не в кэше (локальный, без секрета) — конфиг без изменений.
    if (!state) return { ...provider, apiKey: undefined };
    if (state.kind === 'error') throw state.error;
    // Ключа нет (`none`) — оставляем конфиг как есть (локальные провайдеры).
    if (state.value === '') return { ...provider, apiKey: undefined };
    return { ...provider, apiKey: state.value };
  }
}
