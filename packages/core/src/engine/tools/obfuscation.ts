/**
 * Деобфускация в точках потребления (ADR-036).
 * Тулы вызывают deobfuscateText/deobfuscateArgs перед внешним I/O
 * (shell, файл, веб, git, grep, MCP).
 * Безопасно: если сессия/карта обфускации недоступна — данные не меняются.
 *
 * PROP-145 (шаг 4a): плейсхолдер может адресовать **ссылку на запись vault**
 * (`Session.obfuscationRefs`) — тогда значение разрешается не из карты, а через
 * резолвер (`SecretValueResolver`). Резолвер берётся из `extra.secretValues`
 * (кэш значений оркестратора); если кэша нет (тул вне хода) — собирается
 * адаптер над портом `extra.vaultSecrets` (без кэширования). Единая точка —
 * {@link obfuscationStoreFor}, чтобы тулы и MCP-менеджер не собирали store
 * по-своему (иначе часть путей теряла бы восстановление по ссылке).
 */

import type { ToolContext } from '@itphx/synth-shared';
import type { SessionManager } from '../../sessions/manager.js';
import type { VaultSecretRepository } from '../../storage/ports/vault-secret-repository.js';
import { ObfuscationMapStore } from '../gateway/obfuscation-map-store.js';
import {
  createVaultSecretValueResolver,
  type SecretValueResolver,
} from '../gateway/secret-values-cache.js';
import { obfuscationSessionId } from './session-scope.js';

/**
 * Карта обфускации берётся у **сессии LLM-вызова** (`extra.sessionId`), а не у
 * сессии-владельца прогона (`ctx.sessionId`): плейсхолдеры `⟦SYNTH_SECRET_N⟧`
 * ставит GatewayProvider, привязанный к сессии хода, и карта живёт в ней. У
 * саб-агента `ctx.sessionId` — его собственная сессия (реестр прогонов/логи/
 * audit), а карта — родительская: без этого правила плейсхолдер уходил бы в
 * shell/файл нерасшифрованным (секрет — наружу вместо подстановки).
 */

/** Поля `extra`, нужные восстановлению значений (PROP-145 шаг 4a). */
interface ObfuscationExtra {
  sessionManager?: SessionManager;
  /** Кэш значений vault (оркестратор); приоритетнее адаптера над портом. */
  secretValues?: SecretValueResolver | null;
  /** Порт секретов vault — источник адаптера-резолвера, если кэша нет. */
  vaultSecrets?: VaultSecretRepository;
}

/**
 * Резолвер значения по ссылке vault: кэш оркестратора, иначе адаптер над
 * портом. Нет ни того, ни другого — `null` (deobfuscation остаётся только по
 * legacy-карте: плейсхолдер-ссылка не расшифровывается, но и не падает).
 */
function resolveSecretValues(extra: ObfuscationExtra): SecretValueResolver | null {
  if (extra.secretValues) return extra.secretValues;
  if (extra.vaultSecrets) return createVaultSecretValueResolver(extra.vaultSecrets);
  return null;
}

/**
 * Единый хелпер получения `ObfuscationMapStore` для тула: `null` — сессии нет
 * (`extra.sessionManager` не передан, тул вне хода) — вызывающий оставляет
 * данные как есть.
 */
export function obfuscationStoreFor(ctx: ToolContext): ObfuscationMapStore | null {
  const extra = (ctx.extra ?? {}) as ObfuscationExtra;
  const sessionManager = extra.sessionManager;
  if (!sessionManager) return null;
  return new ObfuscationMapStore(sessionManager, resolveSecretValues(extra));
}

/** Деобфусцирует строку через карту обфускации сессии (если сессия доступна). */
export async function deobfuscateText(ctx: ToolContext, text: string): Promise<string> {
  const store = obfuscationStoreFor(ctx);
  if (!store) return text;
  return store.restoreForText(obfuscationSessionId(ctx), text);
}

/** Рекурсивно деобфусцирует аргументы через карту обфускации сессии (если сессия доступна). */
export async function deobfuscateArgs(ctx: ToolContext, args: unknown): Promise<unknown> {
  const store = obfuscationStoreFor(ctx);
  if (!store) return args;
  return store.restoreForArgs(obfuscationSessionId(ctx), args);
}
