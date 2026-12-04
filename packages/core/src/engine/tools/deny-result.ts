/**
 * Сборка deny-результата тула — **листовой** модуль без тяжёлых зависимостей.
 *
 * Зачем отдельный модуль, а не `tools/tool-execution.ts`: deny-результат нужен
 * и там, где полный путь исполнения тулов недостижим по графу импортов. Шов
 * восстановления хода (`engine/orchestrator/turn-repair-resolvers.ts`) достижим
 * из графа тулов (`task/tool` → `run-cycle` → `stop-record` → `turn-repair`), и
 * импорт `tool-execution.js` (порт исполнения, plugin-runtime, конфиг) замкнул бы
 * цикл. Поэтому тело сборки живёт здесь, а `tool-execution.ts` его
 * реэкспортирует — реализация одна, поведение deny одинаково для цикла шага и
 * для доигрывания подтверждённого вызова (ADR-025/ADR-029).
 *
 * Форма — часть контракта с UI: текст `Permission denied: <причина>` (или
 * локализованное security-сообщение), `isError: true` и блок
 * `metadata.permission` (`action`/`reason`/`matched_rule`), по которому клиент
 * рисует причину отказа.
 */
import type { ToolResult } from '@itphx/synth-shared';
import { i18n as i18nMeta } from '../system-messages.js';

/** Структурный источник локализованных security-сообщений (ContextConfig). */
export interface SecurityMessageSource {
  getSecurityMessage(
    messageId: string,
    language?: string,
    params?: Record<string, string>,
  ): string | null;
}

export interface BuildDenyResultParams {
  /** Причина отказа (для `metadata.permission.reason`). */
  reason: string;
  /** Сработавшее permission-правило. */
  matchedRule?: string;
  /** id security-сообщения (для локализации и i18n-ключа). */
  messageId?: string;
  /** Параметры подстановки security-сообщения. */
  params?: Record<string, string>;
  /** Явный текст результата; если не задан — security-сообщение/`Permission denied: <reason>`. */
  content?: string;
  /** Источник локализованных security-сообщений (ContextConfig). */
  contextConfig?: SecurityMessageSource | null;
  /** Язык security-сообщения (по умолчанию `en` — как было в task.ts). */
  language?: string;
  /** Суффикс к тексту (например, причина отказа ask: ` (${why})`). */
  contentSuffix?: string;
  /** Эмитить i18n `tool.permission_denied_default`, если `messageId` нет (по умолчанию true). */
  defaultI18n?: boolean;
}

/**
 * Формирует deny-`toolResult`: текст (явный/локализованный/fallback), i18n-ключ
 * и блок `permission` в metadata. Единая точка для оркестратора, саб-агента
 * (`task.ts`), шага пайплайна и шва восстановления хода.
 */
export function buildDenyResult(p: BuildDenyResultParams): ToolResult {
  let content = p.content;
  if (content == null) {
    const localized = p.messageId && p.contextConfig
      ? p.contextConfig.getSecurityMessage(p.messageId, p.language ?? 'en', p.params)
      : null;
    content = localized ?? `Permission denied: ${p.reason}`;
  }
  if (p.contentSuffix) content = `${content}${p.contentSuffix}`;

  const i18n = p.messageId
    ? i18nMeta(`security.${p.messageId.replaceAll('-', '_')}`, p.params)
    : (p.defaultI18n ?? true
      ? i18nMeta('tool.permission_denied_default')
      : undefined);

  return {
    content,
    isError: true,
    metadata: {
      ...(i18n ? { i18n } : {}),
      permission: {
        action: 'deny',
        reason: p.reason,
        matched_rule: p.matchedRule,
      },
    },
  };
}
