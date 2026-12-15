/**
 * ADR-090: семвер-гейт совместимости плагина с хостом — **один** шов для
 * активации (`PluginHost`), установки и подтверждения (`PluginInstaller`).
 *
 * Проверяет два объявления манифеста (`checkExtensionCompatibility` в
 * `@itphx/synth-shared`): `contracts.extensionApi` (диапазон версии контракта,
 * который предоставляет хост) и `host` (диапазон версий Synth). Порядок — как
 * в пайплайне активации: сначала контракт, потом host; точные исключения
 * (`plugins.exactHostExceptions`) снимают отказ **только** по `host`.
 *
 * Один и тот же вердикт и один и тот же текст отказа на всех трёх путях —
 * иначе «установилось, но не активируется» объяснялось бы разными словами.
 */
import { checkExtensionCompatibility, DEFAULT_EXTENSION_CONTRACT } from '@itphx/synth-shared';
import type { PluginAuditReason } from '@itphx/synth-shared';

/** Итог семвер-гейта: совместим либо причина отказа (`plugin.*`) с текстом. */
export type HostCompatibilityResult =
  | { ok: true }
  | { ok: false; reason: PluginAuditReason; message: string };

/** Вход семвер-гейта: объявления манифеста + версии хоста. */
export interface HostCompatibilityInput {
  /** Объявленные контракты расширения (`contracts` манифеста). */
  contracts?: Record<string, string>;
  /** Диапазон версий Synth (`host` манифеста). */
  host?: string;
  /** Версия Synth (хоста). */
  hostVersion: string;
  /** Версия контракта Extension API, который предоставляет хост. */
  contractVersion: string;
  /** Точные исключения семвер-гейта (версии host в обход диапазона `host`). */
  exactHostExceptions?: readonly string[];
}

/**
 * Проверить совместимость манифеста с хостом (ADR-090).
 *
 * `contract_mismatch` → `plugin.contract_mismatch`, `host_mismatch` →
 * `plugin.host_mismatch`.
 */
export function checkManifestCompatibility(input: HostCompatibilityInput): HostCompatibilityResult {
  const verdict = checkExtensionCompatibility({
    ...(input.contracts ? { contracts: input.contracts } : {}),
    ...(input.host !== undefined ? { host: input.host } : {}),
    hostVersion: input.hostVersion,
    contractVersion: input.contractVersion,
    contractName: DEFAULT_EXTENSION_CONTRACT,
    ...(input.exactHostExceptions ? { exactHostExceptions: input.exactHostExceptions } : {}),
  });
  if (verdict.ok) return { ok: true };

  if (verdict.reason === 'contract_mismatch') {
    return {
      ok: false,
      reason: 'plugin.contract_mismatch',
      message:
        `Контракт расширения несовместим: требуется «${verdict.expected ?? '?'}», ` +
        `хост предоставляет «${verdict.actual ?? input.contractVersion}».`,
    };
  }
  return {
    ok: false,
    reason: 'plugin.host_mismatch',
    message:
      `Версия Synth несовместима с плагином: требуется «${verdict.expected ?? '?'}», ` +
      `установлено «${verdict.actual ?? input.hostVersion}».`,
  };
}
