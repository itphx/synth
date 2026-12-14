/**
 * ADR-160 Ф7 (S13 п1): `facade.secrets` — обфускация/деобфускация секретов
 * сессии для плагинов.
 *
 * Зачем: `narrowToolContext` (ADR-090) не отдаёт плагинному тулу `ctx.extra`
 * (нет `sessionManager`/`secretValues`) — плагин не мог ни замаскировать
 * значение перед записью в память, ни подставить секрет для внешнего I/O.
 * Этот сервис — единственный шов плагина к карте обфускации сессии (ADR-036) и
 * резолверу vault (PROP-145/ADR-153):
 *
 * - `obfuscate(sessionId, text)` — маскирует известные секреты сессии
 *   (значения карты + разрешённые vault-ссылки + доступные сессии значения
 *   vault) плейсхолдерами; новые значения дописывает в карту/ссылки сессии
 *   (`ObfuscationMapStore.setWithRefs` — точечная мутация метаданных);
 * - `deobfuscate(sessionId, text)` — восстанавливает значения по
 *   плейсхолдерам сессии (`restoreForText`); неразрешённый v2-токен —
 *   fail-closed (`SecretUnresolvedError` / `SECRET_UNRESOLVED`), не глотается;
 * - `containsSecrets(text)` — есть ли паттерны секретов (без раскрытия).
 *
 * **Сессия обфускации.** У `sessionId` берётся её `obfuscationMap`/
 * `obfuscationRefs`; если оба пусты и у сессии есть `parentId` — берётся
 * родитель (сабагент пишет/читает карту родителя, как `obfuscationSessionId`
 * в `engine/tools/session-scope.ts`). Нет сессии — fail-closed (ошибка).
 *
 * **Аудит** (инвариант 34/13): при фактической подстановке/обнаружении
 * (`found.length > 0` в `obfuscate`, восстановлено > 0 в `deobfuscate`) пишется
 * запись security-аудита `scope: 'vault'`, `action: 'use'`, `source: 'runtime'`,
 * `actor: 'plugin:<имя>'` с `after: { consumer, op, count }` — **без значений и
 * текста**. Порт аудита не задан — запись пропускается; ошибка журнала не
 * отменяет обфускацию/подстановку (best-effort, как остальные записи слоя).
 */
import { generateId, nowISO, parseVaultSecretToken } from '@itphx/synth-shared';
import type { ObfuscationSecretRef, Project, Session } from '@itphx/synth-shared';

import type { SecurityAuditRepository } from '../../storage/ports/security-audit-repository.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { SecretUseAuthorityGate } from '../../security/can-use-secret.js';
import { ObfuscationMapStore } from '../gateway/obfuscation-map-store.js';
import { obfuscateSecrets, type ObfuscationValueRef } from '../gateway/obfuscator.js';
import { detectSecrets } from '../gateway/secret-detector.js';
import {
  SecretValuesCache,
  type SecretValueResolver,
  type SessionSecretValues,
} from '../gateway/secret-values-cache.js';
import type { PluginSecretsService } from './activation.js';

/**
 * Источник значений vault для сервиса секретов.
 *
 * `SecretValuesCache` подходит целиком (`reveal` + `resolveForSession` +
 * `resolveToken`); простой адаптер (`SecretValueResolver`) тоже годится — тогда
 * доступные сессии значения vault не подмешиваются (маскируется карта и
 * ссылки сессии).
 */
export interface PluginSecretValuesSource extends SecretValueResolver {
  /** Значения секретов, доступных сессии (и значения, и `refsByValue`). */
  resolveForSession?(session: Session): Promise<SessionSecretValues>;
}

/**
 * Конфигурация `facade.secrets` (опция `PluginHostOptions.secrets`).
 *
 * `vaultSecrets` не задан и `secretValues` не задан — сервис работает поверх
 * одной карты обфускации сессии (legacy-плейсхолдеры), vault-ссылки не
 * разрешаются (fail-closed для v2-токенов).
 */
export interface PluginSecretsConfig {
  /** Менеджер сессий — источник `obfuscationMap`/`obfuscationRefs`. */
  sessionManager: SessionManager;
  /** Порт секретов (vault) — из него собирается кэш значений (если не передан готовый). */
  vaultSecrets?: VaultSecretRepository | null;
  /**
   * Готовый кэш/резолвер значений vault (общий с Gateway/оркестратором).
   * Приоритетнее сборки поверх `vaultSecrets`.
   */
  secretValues?: PluginSecretValuesSource | null;
  /** Загрузчик проекта — для `canEditProject` проектных секретов. */
  loadProject?: (projectId: string) => Promise<Project | null>;
  /** Режим инстанса (standalone → локальный владелец ADMIN, инвариант 19). */
  instanceMode?: 'standalone' | 'managed' | 'hybrid';
  /** Сужающий слой Authority для `canUseSecret` (PROP-145 фаза 5d). */
  authority?: SecretUseAuthorityGate;
  /** Журнал security-аудита (`scope: 'vault'`, `action: 'use'`). */
  audit?: SecurityAuditRepository | null;
  /** Часы — инъекция для детерминированных тестов. */
  now?: () => string;
}

/** Предел подъёма по `parentId` (страховка от циклов/длинных цепочек). */
const MAX_PARENT_DEPTH = 16;

/**
 * Любой токен секрета в тексте (legacy-номер либо v2-адрес) — та же форма,
 * что у `obfuscator.ts` (`ANY_SECRET_TOKEN_REGEX` там не экспортируется).
 */
const SECRET_TOKEN_COUNT_REGEX = /⟦SYNTH_SECRET(?::[^⟧]*|_\d+)⟧/g;

/** Число токенов секрета в тексте (для счётчика восстановленных значений). */
function countSecretTokens(text: string): number {
  const matches = text.match(SECRET_TOKEN_COUNT_REGEX);
  return matches ? matches.length : 0;
}

interface ResolvedSession {
  meta: Session;
  map: Record<string, string>;
  refs: Record<string, ObfuscationSecretRef>;
  effectiveId: string;
}

/**
 * Собрать сервис секретов фасада для плагина (ADR-160 Ф7).
 *
 * @param pluginName — имя плагина (актор/consumer аудита `plugin:<имя>`).
 * @param config — зависимости сервиса (sessionManager + vault-резолвер + аудит).
 */
export function createPluginSecretsService(
  pluginName: string,
  config: PluginSecretsConfig,
): PluginSecretsService {
  const { sessionManager } = config;
  const resolver: PluginSecretValuesSource | null =
    config.secretValues ??
    (config.vaultSecrets
      ? new SecretValuesCache({
          secrets: config.vaultSecrets,
          ...(config.loadProject ? { loadProject: config.loadProject } : {}),
          ...(config.instanceMode ? { instanceMode: config.instanceMode } : {}),
          ...(config.authority ? { authority: config.authority } : {}),
        })
      : null);
  const store = new ObfuscationMapStore(sessionManager, resolver);
  const actor = `plugin:${pluginName}`;
  const now = config.now ?? nowISO;

  /** Запись журнала `scope:'vault'`/`action:'use'` — без значений и текста. */
  const recordAudit = async (op: 'obfuscate' | 'deobfuscate', count: number): Promise<void> => {
    const audit = config.audit;
    if (!audit || count <= 0) return;
    try {
      await audit.append({
        id: `sa_${generateId()}`,
        ts: now(),
        actor,
        scope: 'vault',
        action: 'use',
        source: 'runtime',
        before: null,
        after: { consumer: actor, op, count },
        version: 1,
      });
    } catch {
      // Аудит best-effort: ошибка журнала не отменяет обфускацию/подстановку.
    }
  };

  /**
   * Эффективная сессия обфускации: сама сессия, а если её карта и ссылки пусты
   * и есть `parentId` — родитель (как `obfuscationSessionId` саб-агента).
   * Нет стартовой сессии — fail-closed (ошибка).
   */
  const resolveSession = async (sessionId: string): Promise<ResolvedSession> => {
    const start = (sessionId ?? '').trim();
    if (start === '') throw new Error('plugin.secrets: не указан sessionId');
    let meta = await sessionManager.getSessionMeta(start);
    if (!meta) throw new Error(`plugin.secrets: сессия ${start} не найдена`);
    let effectiveId = start;
    const seen = new Set<string>([start]);

    for (let depth = 0; depth < MAX_PARENT_DEPTH; depth++) {
      const map = meta.obfuscationMap ?? {};
      const refs = meta.obfuscationRefs ?? {};
      const empty = Object.keys(map).length === 0 && Object.keys(refs).length === 0;
      const parentId =
        typeof meta.parentId === 'string' && meta.parentId.trim() !== '' ? meta.parentId : null;
      if (!empty || !parentId || seen.has(parentId)) {
        return { meta, map, refs, effectiveId };
      }
      const parent = await sessionManager.getSessionMeta(parentId);
      // Родителя нет — остаёмся на текущей сессии (карта пуста, писать некуда
      // кроме неё же — «не найдено» у существующей сессии не бывает).
      if (!parent) return { meta, map, refs, effectiveId };
      seen.add(parentId);
      meta = parent;
      effectiveId = parentId;
    }
    return { meta, map: meta.obfuscationMap ?? {}, refs: meta.obfuscationRefs ?? {}, effectiveId };
  };

  return {
    async obfuscate(sessionId: string, text: string): Promise<string> {
      const resolved = await resolveSession(sessionId);
      const known = new Set<string>(Object.values(resolved.map));
      const refsByValue = new Map<string, ObfuscationValueRef>();

      if (resolver) {
        // Значения vault, доступные сессии (те же, что маскирует Gateway).
        if (typeof resolver.resolveForSession === 'function') {
          const sessionValues = await resolver.resolveForSession(resolved.meta);
          for (const value of sessionValues.values) {
            if (typeof value === 'string' && value !== '') known.add(value);
          }
          for (const [value, ref] of sessionValues.refsByValue) {
            refsByValue.set(value, ref);
          }
        }
        // Значения по ссылкам сессии — авторитетно (как `ObfuscationMapStore._resolve`).
        for (const [key, ref] of Object.entries(resolved.refs)) {
          const value = await resolver.reveal(ref);
          if (typeof value !== 'string' || value === '') continue;
          known.add(value);
          if (!refsByValue.has(value)) {
            // Адрес v2-токена — имя берём из ключа-токена (legacy-номер ключа
            // имени не несёт: плейсхолдер переиспользуется по ссылке).
            const address = parseVaultSecretToken(key);
            refsByValue.set(value, {
              scope: ref.scope,
              projectId: ref.projectId ?? null,
              secretId: ref.secretId,
              ...(address ? { name: address.name } : {}),
            });
          }
        }
      }

      const result = obfuscateSecrets(text, resolved.map, {
        refs: resolved.refs,
        refsByValue,
        knownSecrets: [...known],
      });
      if (result.found.length > 0) {
        await store.setWithRefs(resolved.effectiveId, result.map, result.refs);
        await recordAudit('obfuscate', result.found.length);
      }
      return result.text;
    },

    async deobfuscate(sessionId: string, text: string): Promise<string> {
      const resolved = await resolveSession(sessionId);
      const before = countSecretTokens(text);
      // Неразрешённый v2-токен бросает `SecretUnresolvedError` — не глотаем.
      const restored = await store.restoreForText(resolved.effectiveId, text);
      const after = countSecretTokens(restored);
      const count = Math.max(0, before - after);
      if (count > 0) await recordAudit('deobfuscate', count);
      return restored;
    },

    containsSecrets(text: string): boolean {
      if (typeof text !== 'string' || text === '') return false;
      return detectSecrets(text).length > 0;
    },
  };
}
