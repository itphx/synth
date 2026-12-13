/**
 * ADR-095 (шаг O9f): обфускация секретов и аудит исполнений команд — карта
 * обфускации сессии, маскировка user-сообщения при записи в историю, общая
 * часть журнала исполнений (PROP-136a) и вход зеркального чекера команд
 * (PROP-136b).
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Публичный член фасада (`obfuscateUserMessageForHistory`) остался тонким
 * делегатом с той же сигнатурой — публичная поверхность класса не меняется.
 *
 * Здесь:
 *  - `getObfuscationMap` — карта обфускации сессии (плейсхолдер → значение);
 *  - `obfuscateUserMessageForHistory` — маскировка реплики человека при записи
 *    в историю: паттерн-детект + значения vault, ссылки вместо значений
 *    (PROP-145), аудит обфускации, сохранение медиа-частей (ADR-115);
 *  - `buildCommandAuditBase` — обезличенная запись журнала исполнений
 *    (команда + хеш + cwd + решение), `resolveCommandCwd` — общий резолвер
 *    рабочего каталога команды, `buildCommandPolicyInput` — вход внешнего
 *    чекера команд.
 *
 * Инварианты: ADR-036 (обфускация и аудит секретов), ADR-151 (значение vault
 * не попадает ни в историю, ни в метаданные — только ссылка), ADR-144
 * (одна точечная мутация метаданных сессии), ADR-115 (части-вложения не
 * теряются при обфускации), PROP-136 (журнал исполнений и зеркальный чекер).
 */
import type {
  CommandAuditEntry,
  CommandAuditTool,
  Message,
  PermissionDecision,
  Session,
} from '@itphx/synth-shared';
import { makeTextPart, nowISO } from '@itphx/synth-shared';
import { randomUUID } from 'node:crypto';
import { warning } from '../../logger.js';
import { ObfuscationMapStore, maskSecret, obfuscateSecrets } from '../gateway/index.js';
import type { SessionSecretValues } from '../gateway/index.js';
import {
  commandFromToolArgs,
  isCommandAuditTool,
  prepareCommandForAudit,
} from '../security/command-audit.js';
import type { CommandPolicyInput } from '../security/command-policy.js';
import { resolvePath } from '../tools/path-utils.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';

/** Карта обфускации сессии (ADR-036): плейсхолдер → реальное значение. */
export async function getObfuscationMap(
  source: OrchestratorDepsSource,
  sessionId: string,
): Promise<Record<string, string>> {
  try {
    const store = source.obfMapStore ?? new ObfuscationMapStore(source.sessionManager, source.secretValues);
    return await store.get(sessionId);
  } catch {
    return {};
  }
}

/**
 * PROP-136 (слайс 136a): общая часть записи журнала исполнений команды.
 *
 * Команда **обезличивается** (карта обфускации сессии + редакция значений
 * секретов) и обрезается до 4 КиБ; `commandHash` — от полной обезличенной
 * строки. `cwd` — абсолютный (из аргументов, иначе рабочий каталог сессии).
 *
 * Возвращает `null`, если аудит выключен, тул не из журналируемых или
 * команды в аргументах нет (нечего писать).
 */
export async function buildCommandAuditBase(
  source: OrchestratorDepsSource,
  params: {
  toolName: string;
  toolArgs: Record<string, unknown>;
  session: Session;
  workingDir: string;
  agentRole?: string | undefined;
  profile?: string | undefined;
  decision: PermissionDecision;
}): Promise<Omit<CommandAuditEntry, 'ts' | 'phase'> | null> {
  const log = source.commandAudit;
  if (!log || !log.enabled || !isCommandAuditTool(params.toolName)) return null;
  const command = commandFromToolArgs(params.toolName, params.toolArgs);
  if (!command) return null;
  const secretsMap = await getObfuscationMap(source, params.session.id);
  const prepared = prepareCommandForAudit(command, { secretsMap });
  const cwd = resolveCommandCwd(source, params.toolArgs, params.workingDir);
  const actor = params.session.ownerId ?? params.session.userId;
  return {
    id: randomUUID(),
    sessionId: params.session.id,
    ...(params.session.projectId ? { projectId: params.session.projectId } : {}),
    ...(actor ? { actor } : {}),
    ...(params.agentRole ? { agentRole: params.agentRole } : {}),
    ...(params.profile ? { profile: params.profile } : {}),
    tool: params.toolName as CommandAuditTool,
    command: prepared.command,
    commandHash: prepared.commandHash,
    cwd,
    background: params.toolArgs.background === true,
    decision: params.decision.action,
    decidedBy: 'permission',
    ...(params.decision.matchedRule ? { matchedRule: params.decision.matchedRule } : {}),
  };
}

/**
 * Рабочий каталог команды из аргументов тула: `cwd` (если задан и
 * резолвится) либо рабочий каталог сессии. Общий шов журнала исполнений
 * (PROP-136a) и зеркального чекера команд (PROP-136b) — вход у них один.
 */
export function resolveCommandCwd(
  source: OrchestratorDepsSource,
  toolArgs: Record<string, unknown>, workingDir: string,
): string {
  const rawCwd = typeof toolArgs.cwd === 'string' ? toolArgs.cwd.trim() : '';
  if (rawCwd === '') return workingDir;
  try {
    return resolvePath(rawCwd, workingDir);
  } catch {
    return workingDir;
  }
}

/**
 * PROP-136b (слайс 136b-2a): вход зеркального чекера команд.
 *
 * `null` — тул не из shell-класса (проверяется только `execute_shell`/
 * `sandbox_exec`: у прочих тулов команды нет) или команда пуста. `cwd` —
 * тот же, что попадает в журнал; таймаут — подсказка политике (`timeout`
 * у `execute_shell` и `sandbox_exec`).
 */
export function buildCommandPolicyInput(
  source: OrchestratorDepsSource,
  params: {
  toolName: string;
  toolArgs: Record<string, unknown>;
  workingDir: string;
}): CommandPolicyInput | null {
  if (!isCommandAuditTool(params.toolName)) return null;
  const command = commandFromToolArgs(params.toolName, params.toolArgs);
  if (!command) return null;
  // Параметр `timeout` у обоих тулов — в **секундах**; чекер команд ждёт
  // миллисекунды (перевод на границе).
  const rawTimeout = params.toolArgs.timeout;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout * 1000
      : undefined;
  return {
    command,
    cwd: resolveCommandCwd(source, params.toolArgs, params.workingDir),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(params.toolArgs.background === true ? { background: true } : {}),
  };
}

/**
 * ADR-036: обфусцирует user-сообщение при сохранении в историю (до отправки в LLM).
 *
 * PROP-145 (закрытие долга): маскировка идёт **тем же путём**, что у input
 * guard — не только паттерн-детектом, но и по значениям секретов vault,
 * доступных сессии (`knownSecrets`). Иначе значение из vault без узнаваемого
 * префикса уезжало в историю открытым текстом.
 *
 * Носители (`ObfuscationMapStore`):
 * - значение **из vault** → ссылка в `obfuscationRefs` (`setWithRefs`), самого
 *   значения в документе сессии нет;
 * - паттерн-детект без vault-совпадения → прежняя legacy-карта
 *   `obfuscationMap` (значение, как и раньше).
 *
 * `message.metadata.secrets` (раскрытие в UI кликом) заполняется **только**
 * legacy-значениями: значения vault в историю/метаданные не пишутся.
 * Gateway выключен, порта секретов нет или секретов не найдено — сообщение
 * возвращается без изменений (обратная совместимость).
 */
export async function obfuscateUserMessageForHistory(
  source: OrchestratorDepsSource,
  sessionId: string, message: Message,
): Promise<Message> {
  if (!source.gatewayConfig || !source.obfMapStore) return message;
  try {
    const map = await source.obfMapStore.get(sessionId);
    const refs = await source.obfMapStore.getRefs(sessionId);
    // PROP-145: значения доступных сессии секретов vault (маскируются даже без
    // паттерна) + ссылка на запись по значению. `resolveForSession` читает
    // только владельца и проект сессии — историю не тянем (ADR-148).
    let vaultValues: SessionSecretValues | null = null;
    if (source.secretValues) {
      const meta = await source.sessionManager.getSessionMeta(sessionId);
      if (meta) vaultValues = await source.secretValues.resolveForSession(meta);
    }
    const { text, map: newMap, refs: newRefs, found } = obfuscateSecrets(message.content, map, {
      ...(vaultValues ? { knownSecrets: vaultValues.values, refsByValue: vaultValues.refsByValue } : {}),
      refs,
    });
    if (found.length === 0) return message;
    // Одна точечная мутация метаданных (инвариант 2): карта + ссылки.
    await source.obfMapStore.setWithRefs(sessionId, newMap, newRefs);
    // ADR-036: аудит обфускации user-сообщения (секреты — только маской,
    // плейсхолдеры — без значений). Не должен ронять обфускацию.
    try {
      await source.gatewayAudit?.append({
        ts: nowISO(),
        type: 'obfuscated',
        sessionId,
        userId: message.author || undefined,
        provider: message.provider,
        model: message.model,
        secretsFound: found.map((s) => maskSecret(s)),
        placeholders: [
          ...Object.keys(newMap).filter((key) => !(key in map)),
          ...Object.keys(newRefs).filter((key) => !(key in refs)),
        ],
      });
    } catch (e) {
      warning('ORCHESTRATOR', `Ошибка аудита обфускации: ${e instanceof Error ? e.message : String(e)}`);
    }
    const metadata = { ...(message.metadata || {}) };
    const secrets: Record<string, string> = { ...(metadata.secrets as Record<string, string> | undefined) };
    for (const ph of Object.keys(newMap)) {
      // Значение vault в метаданные не попадает: у ссылки значения нет.
      if (ph in newRefs) continue;
      if (text.includes(ph)) secrets[ph] = newMap[ph]!;
    }
    if (Object.keys(secrets).length > 0) metadata.secrets = secrets;
    // ADR-115: обфускация не должна терять **части-вложения**.
    //
    // Раньше `parts` заменялся единственной текстовой частью, и картинка/файл,
    // приложенные к реплике, исчезали из истории — в ленте их было видно только
    // до материализации (из staging-состояния композера), а в сохранённом
    // сообщении оставался голый текст с маркером `[image: …]`. Порядок частей —
    // как в ADR-115: сначала текст, затем вложения.
    const mediaParts = message.parts.filter((part) => part.type !== 'text');
    return { ...message, content: text, parts: [makeTextPart(text), ...mediaParts], metadata };
  } catch (e) {
    warning('ORCHESTRATOR', `Ошибка обфускации user-сообщения: ${e instanceof Error ? e.message : String(e)}`);
    return message;
  }
}
