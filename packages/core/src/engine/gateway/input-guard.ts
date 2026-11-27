/**
 * Input Guard (ADR-036): обфускация или блокировка секретов во входящем запросе
 * (messages + systemPrompt + tools) перед отправкой в LLM.
 *
 * PROP-145 (шаг 4a): кроме паттерн-детекта guard маскирует значения доступных
 * сессии секретов vault (`knownSecrets`) — даже если паттерн их не ловит — и
 * пишет для них ссылку (`refs`), а не значение в карту.
 */

import { nowISO, type LLMGatewayConfig, type ObfuscationSecretRef } from '@itphx/synth-shared';

import { resolveSystemPromptText, type LLMMessage, type SystemPromptInput } from '../../providers/base.js';
import { detectSecrets, maskSecret } from './secret-detector.js';
import { t as sm } from '../system-messages.js';
import { obfuscateSecrets, type ObfuscateResult, type ObfuscationValueRef } from './obfuscator.js';
import type { AuditLogger } from './audit-logger.js';
import type { SecretPattern } from './secret-pattern-store.js';

export interface InputGuardResult {
  /** true — можно отправлять в LLM. */
  ok: boolean;
  /** Обфусцированные сообщения. */
  messages: LLMMessage[];
  systemPrompt?: SystemPromptInput;
  tools?: Record<string, unknown>[];
  /** Обновлённая карта обфускации (legacy: плейсхолдер → значение). */
  map: Record<string, string>;
  /** PROP-145 шаг 4a: плейсхолдер → ссылка на запись vault (значения нет). */
  refs: Record<string, ObfuscationSecretRef>;
  secretsFound: string[];
  /** Заполняется в режиме block при найденных секретах. */
  blocked?: { reason: string; message: string };
}

export interface InputGuardMeta {
  sessionId: string;
  userId: string;
  provider: string;
  model: string;
}

/**
 * PROP-145 (шаг 4a): секреты vault, доступные сессии.
 *
 * `knownSecrets` — значения для точного сравнения (маскируются всегда);
 * `refsByValue` — значение → ссылка на запись vault (по ней guard решает, что
 * писать: ссылку или реальное значение legacy-карты); `refs` — уже известные
 * ссылки сессии (нумерация плейсхолдеров продолжается, повторное значение
 * переиспользует плейсхолдер).
 */
export interface InputGuardSecrets {
  refs?: Readonly<Record<string, ObfuscationSecretRef>>;
  knownSecrets?: readonly string[];
  refsByValue?: ReadonlyMap<string, ObfuscationValueRef>;
}

/**
 * Прогоняет секреты по content всех сообщений, systemPrompt и JSON-сериализованным tools.
 * - Режим obfuscate: секреты заменяются на плейсхолдеры, карта обновляется.
 * - Режим block: ok=false, секреты в LLM не уходят; reason — замаскированный префикс.
 * В аудит секреты пишутся только в замаскированном виде.
 */
export async function runInputGuard(
  config: LLMGatewayConfig,
  messages: LLMMessage[],
  systemPrompt: SystemPromptInput | undefined,
  tools: Record<string, unknown>[] | undefined,
  map: Record<string, string>,
  audit: AuditLogger,
  meta: InputGuardMeta,
  patterns?: SecretPattern[],
  secrets?: InputGuardSecrets,
): Promise<InputGuardResult> {
  const originalRefs = secrets?.refs ?? {};
  if (!config.enabled) {
    return { ok: true, messages, systemPrompt, tools, map, refs: { ...originalRefs }, secretsFound: [] };
  }

  const knownSecrets = secrets?.knownSecrets ?? [];
  const allFound: string[] = [];
  const collect = (text: string): void => {
    for (const secret of detectSecrets(text, patterns)) {
      if (!allFound.includes(secret)) allFound.push(secret);
    }
    // PROP-145 шаг 4a: значение из vault секрет независимо от паттерна.
    for (const value of knownSecrets) {
      if (value && text.includes(value) && !allFound.includes(value)) allFound.push(value);
    }
  };

  for (const message of messages) collect(message.content);
  const systemText = resolveSystemPromptText(systemPrompt);
  if (systemText) collect(systemText);
  if (tools?.length) collect(JSON.stringify(tools));

  if (allFound.length === 0) {
    return { ok: true, messages, systemPrompt, tools, map, refs: { ...originalRefs }, secretsFound: [] };
  }

  if (config.inputMode === 'block') {
    const reason = maskSecret(allFound[0]!);
    await audit.append({
      ts: nowISO(),
      type: 'blocked',
      sessionId: meta.sessionId,
      userId: meta.userId,
      provider: meta.provider,
      model: meta.model,
      secretsFound: allFound.map(maskSecret),
      reason,
    });
    return {
      ok: false,
      messages,
      systemPrompt,
      tools,
      map,
      refs: { ...originalRefs },
      secretsFound: allFound,
      blocked: {
        reason,
        message: sm('gateway.input_blocked', { reason }),
      },
    };
  }

  let currentMap = map;
  let currentRefs: Record<string, ObfuscationSecretRef> = { ...originalRefs };
  const newPlaceholders: string[] = [];

  /** Применить результат обфускации к накопителям карты/ссылок и аудиту. */
  const absorb = (result: ObfuscateResult): void => {
    currentMap = result.map;
    currentRefs = result.refs;
    for (const key of [...Object.keys(currentMap), ...Object.keys(currentRefs)]) {
      if (!(key in map) && !(key in originalRefs) && !newPlaceholders.includes(key)) {
        newPlaceholders.push(key);
      }
    }
  };

  /** Обфускация фрагмента с текущими картой/ссылками и vault-значениями сессии. */
  const obfuscate = (text: string): ObfuscateResult => {
    const result = obfuscateSecrets(text, currentMap, {
      ...(patterns ? { patterns } : {}),
      knownSecrets,
      ...(secrets?.refsByValue ? { refsByValue: secrets.refsByValue } : {}),
      refs: currentRefs,
    });
    absorb(result);
    return result;
  };

  const obfuscatedMessages = messages.map((message) => {
    const result = obfuscate(message.content);
    return result.text === message.content ? message : { ...message, content: result.text };
  });

  let obfuscatedSystem = systemPrompt;
  if (typeof systemPrompt === 'string') {
    obfuscatedSystem = obfuscate(systemPrompt).text;
  } else if (systemPrompt) {
    // ADR-070 §2.2: payload — обфусцируем и text, и stablePrefix одной картой,
    // чтобы граница stable-префикса не поехала (обфускация детерминирована).
    const textResult = obfuscate(systemPrompt.text);
    let stablePrefix = systemPrompt.stablePrefix;
    if (stablePrefix) stablePrefix = obfuscate(stablePrefix).text;
    obfuscatedSystem = { ...systemPrompt, text: textResult.text, stablePrefix };
  }

  let obfuscatedTools = tools;
  if (tools?.length) {
    obfuscatedTools = JSON.parse(obfuscate(JSON.stringify(tools)).text) as Record<string, unknown>[];
  }

  await audit.append({
    ts: nowISO(),
    type: 'obfuscated',
    sessionId: meta.sessionId,
    userId: meta.userId,
    provider: meta.provider,
    model: meta.model,
    secretsFound: allFound.map(maskSecret),
    placeholders: newPlaceholders,
  });

  return {
    ok: true,
    messages: obfuscatedMessages,
    systemPrompt: obfuscatedSystem,
    tools: obfuscatedTools,
    map: currentMap,
    refs: currentRefs,
    secretsFound: allFound,
  };
}
