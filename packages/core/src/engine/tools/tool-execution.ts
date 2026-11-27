/**
 * Общие хелперы исполнения tool-вызовов и формирования deny-результатов.
 *
 * Вынесены из оркестратора и саб-агента (`task.ts`), чтобы одинаковые блоки
 * `safeParse → execute → catch` и deny-`toolResult` не дублировались и вели
 * себя единообразно.
 */

import type { ToolContext, ToolDefinition, ToolResult } from '@itphx/synth-shared';
import { stripNullBytes, stripNullBytesDeep, ToolCapability } from '@itphx/synth-shared';
import { DEFAULT_TOOL_OUTPUT_MAX_BYTES, DEFAULT_TOOL_OUTPUT_MAX_LINES } from '@itphx/synth-shared/config';
import { createPluginRuntime } from '../../execution/plugin-runtime.js';
import { isExecutionPort } from '../../execution/ports/index.js';
import { EXECUTION_PORT_KEY } from '../../execution/tool-port.js';
import { i18n as i18nMeta, t as sm } from '../system-messages.js';
import { SECRET_UNRESOLVED_CODE, isSecretUnresolvedError } from '../gateway/secret-unresolved.js';
import { argErrorResult } from './arg-error.js';
import { errorText } from './error-text.js';
import { boundToolOutput, type ToolOutputLimits } from './output-bound.js';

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
 * и блок `permission` в metadata. Единая точка для оркестратора и task.ts.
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

/**
 * Capability, требующие runtime (PROP-138 Ф1, слайс 138c).
 *
 * Runtime — узкий доступ к **контуру исполнителя сессии** (ADR-077): он нужен
 * ровно тем capability, которые работают с файлами/командами/git. Для остальных
 * (`web`, `memory`, `user`, …) контур исполнителя не нужен — работа идёт в
 * control plane, и runtime там только лишняя поверхность (fail-closed: контур
 * не нужен → runtime не выдаётся).
 *
 * Набор совпадает с «файловыми» capability (`WORKSPACE_CAPABILITIES` в
 * `engine/permission/availability.ts`), но суть другая: там — привязка к
 * рабочему каталогу, здесь — потребность в контуре исполнителя. Общего
 * источника истины между ними нет: наборы могут разойтись осознанно.
 */
export const RUNTIME_CAPABILITIES: ReadonlySet<string> = new Set([
  ToolCapability.FILE_READ,
  ToolCapability.FILE_WRITE,
  ToolCapability.SHELL,
  ToolCapability.SEARCH,
  ToolCapability.GIT_READ,
  ToolCapability.GIT_WRITE,
]);

/**
 * Нужен ли тулу runtime (контур исполнителя сессии).
 *
 * @param capabilities — capability тула (как в `ToolDefinition`).
 * @returns `true`, если хотя бы одна capability входит в `RUNTIME_CAPABILITIES`.
 */
export function toolNeedsRuntime(capabilities?: readonly string[]): boolean {
  if (!capabilities || capabilities.length === 0) return false;
  return capabilities.some((capability) => RUNTIME_CAPABILITIES.has(capability));
}

/**
 * ADR-090: сужение контекста тула для инструментов плагинов.
 *
 * `inline`-плагин исполняется **в процессе ядра**, поэтому контекст тула нельзя
 * отдавать ему целиком: `ctx.extra` — внутреннее состояние ядра (`sessionManager`,
 * `projectStore`, `eventBus`, сторы, порт исполнения, конфиг безопасности…),
 * `ctx.dataDir` — корень данных инстанса. По проводу (`out-of-process`) плагин
 * получает только сериализуемый DTO (`sessionId`/`messageId`/`workingDir`),
 * поэтому inline-режим должен видеть тот же минимум — иначе плагин де-факто
 * читает всё, что читает ядро, в обход разрешений и API.
 *
 * Правило живёт в **одном chokepoint'е** — `executeToolDef`: через него идут
 * все вызовы тулов (оркестратор, саб-агент `task`, шаги пайплайна). Встроенные
 * (`builtin`) и MCP-тулы получают контекст **без изменений**.
 *
 * PROP-138 (Ф1): плагинному тулу добавляется **узкий runtime** (`ctx.runtime`) —
 * команды и файловые операции **через порт исполнения сессии**
 * (`ctx.extra.executionPort`). Это не «разжалование» сужения: `extra`/`dataDir`
 * по-прежнему не передаются, а runtime — единственная точка, через которую
 * capability-зависимый тул (`file_read`/`file_write`/`shell`/`search`/
 * `git_read`/`git_write`) работает в контуре исполнителя, а не в control plane.
 * Порта нет — runtime не добавляется (тул остаётся без доступа к ФС/командам).
 *
 * **Capability-гейт (слайс 138c).** Runtime выдаётся **только** тулам с
 * «файловой» capability (`RUNTIME_CAPABILITIES`). Тул с capability `memory`/
 * `web`/`user` runtime **не получает**: контур исполнителя ему не нужен, а
 * лишний доступ к ФС/командам — лишняя поверхность. Гейт один и тот же для
 * обоих транспортов (inline и out-of-process): в out-of-process случае
 * отсутствие runtime означает и отсутствие `invocationId` у вызова — прокси
 * runtime'а отвечает `404` (`unknown_invocation`).
 *
 * @param toolDef — определение тула (источник — `ToolDefinition.source`).
 * @param context — полный контекст вызова (как у встроенных тулов).
 * @returns суженный контекст для плагинного тула; исходный — для остальных.
 */
export function narrowToolContext(
  toolDef: ToolDefinition,
  context: ToolContext,
): ToolContext {
  if ((toolDef.source ?? 'builtin') !== 'plugin') return context;
  // Порт сессии берётся из того же шва, что и у встроенных тулов; значение
  // проверяется структурно (`isExecutionPort`) — «чужой» объект в `extra`
  // портом не считается (fail-closed: runtime не добавляется).
  const port = context.extra?.[EXECUTION_PORT_KEY];
  const runtime =
    toolNeedsRuntime(toolDef.capabilities) && isExecutionPort(port)
      ? createPluginRuntime(port)
      : undefined;
  return {
    sessionId: context.sessionId,
    messageId: context.messageId,
    workingDir: context.workingDir,
    ...(context.agentRole !== undefined ? { agentRole: context.agentRole } : {}),
    // ADR-107: проект сессии — метаданные хода, а не internals ядра: плагинному
    // тулу нужны, чтобы ограничить поиск данными своего проекта.
    ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
    ...(context.abortSignal !== undefined ? { abortSignal: context.abortSignal } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
  };
}

/**
 * Пределы вывода тула из контекста вызова (`ctx.extra.toolOutputLimits` —
 * конфиг инстанса `tools.outputMaxLines`/`tools.outputMaxBytes`).
 *
 * Не заданы/некорректны — дефолты секции `tools` (2000 строк / 51200 байт).
 */
function resolveOutputLimits(context: ToolContext): ToolOutputLimits {
  const extra = context.extra?.toolOutputLimits as Partial<ToolOutputLimits> | undefined;
  const maxLines = extra?.maxLines;
  const maxBytes = extra?.maxBytes;
  return {
    maxLines:
      typeof maxLines === 'number' && Number.isFinite(maxLines) && maxLines > 0
        ? Math.floor(maxLines)
        : DEFAULT_TOOL_OUTPUT_MAX_LINES,
    maxBytes:
      typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
        ? Math.floor(maxBytes)
        : DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  };
}

/**
 * Маркеры, которые тул положил в конец своего вывода
 * (`metadata.truncationNote`, `metadata.excludedNote`).
 *
 * Тул, усекший результат по своему лимиту, кладёт свой маркер в конец вывода
 * и дублирует его текст в `metadata.truncationNote`. Общий бунд режет вывод по
 * голове — без этой подсказки маркер тула потерялся бы, и модель не увидела бы
 * объяснение самого тула (например «показано 40 из 46 совпадений»).
 *
 * Маркеры берутся **явно** из метаданных, а не угадываются по последней строке:
 * иначе последняя строка обычного вывода (а не маркер) продублировалась бы в
 * конце усечённого результата.
 *
 * Их может быть несколько (усечение + «скрыто совпадений в исключённых
 * путях») — до модели должны дойти оба.
 */
function toolTailNotes(result: ToolResult): string[] {
  const notes: string[] = [];
  for (const note of [result.metadata?.truncationNote, result.metadata?.excludedNote]) {
    if (typeof note === 'string' && note !== '') notes.push(note);
  }
  return notes;
}

/**
 * Общий предел вывода тула: результат длиннее лимита усекается, в конец
 * добавляется пояснение (`tool.output_bounded`), а в metadata — признак
 * усечения и счётчики (`truncated`/`outputBounded`).
 *
 * Не трогаем:
 * - результаты с ошибкой (`isError`) — текст ошибки несёт диагностику, а не вывод;
 * - нестроковый `content` (усекать нечего).
 *
 * `metadata.truncated` («тул усек результат по своему лимиту»: пагинация
 * `read_file`/`list_directory`, число совпадений `grep_files`) общий бунд
 * **не отменяет**. Раньше этот флаг полностью отключал предел вывода, и тул
 * мог выключить его сам — инцидент 2026-11-08: `grep_files` с одной строкой
 * в 236 КБ (минифицированный source map) пометил результат как усечённый и
 * унёс в контекст модели 243 КБ.
 *
 * Тот же контракт и для `metadata.outputBounded` («тул сам уложил вывод в
 * общий бюджет»): маркер ставит **сам тул**, и правдивость его не проверяется —
 * раньше он целиком отключал предел (аудит 0.13.8: тул подставил маркер и
 * унёс 600 001 байт в контекст модели, `truncated=false`). Поэтому маркер
 * **не отменяет** предел: решение принимает фактический размер вывода.
 * - вывод в бюджете — результат возвращается как есть (собственный маркер и
 *   счётчики тула сохраняются, второй маркер не ставится);
 * - вывод больше бюджета — применяется усечение, а `truncated`/`outputBounded`
 *   перезаписываются **фактическими** значениями (поддельные счётчики тула
 *   в метаданных не остаются).
 */
function applyOutputLimit(result: ToolResult, context: ToolContext): ToolResult {
  if (result.isError) return result;
  if (typeof result.content !== 'string') return result;

  const bounded = boundToolOutput(result.content, resolveOutputLimits(context), {
    tailNote: toolTailNotes(result),
  });
  if (!bounded.truncated) return result;

  return {
    ...result,
    content: bounded.content,
    metadata: {
      ...(result.metadata ?? {}),
      truncated: true,
      outputBounded: { shownLines: bounded.shownLines, totalLines: bounded.totalLines },
    },
  };
}

/**
 * ADR-153 §4: результат отказа «ссылка на секрет не разрешилась».
 *
 * Текст — `SECRET_UNRESOLVED: секрет <имя/id> недоступен: <код причины>`: модели
 * нужен и машинный код (её же просит промпт `GATEWAY`), и адрес записи, чтобы
 * понять, чего не хватает. Значения секрета здесь нет и быть не может —
 * конструктор ошибки принимает только имя/код (anti-leak ADR-151/ADR-153).
 */
function secretUnresolvedResult(err: { secret: string; reason: string }): ToolResult {
  const text = `${SECRET_UNRESOLVED_CODE}: секрет ${err.secret} недоступен: ${err.reason}`;
  return {
    content: text,
    isError: true,
    metadata: {
      code: SECRET_UNRESOLVED_CODE,
      secret: err.secret,
      reason: err.reason,
    },
  };
}

/**
 * Единое исполнение тула: `safeParse` → `execute` → `catch`.
 * Ошибки валидации/исполнения оформляются как `isError`-результаты с i18n-ключом
 * (как в оркестраторе). Не бросает.
 *
 * ADR-090: плагинному тулу (`source: 'plugin'`) уходит **суженный** контекст
 * (см. `narrowToolContext`) — internals ядра наружу не отдаются.
 */
export async function executeToolDef(
  toolDef: ToolDefinition,
  toolArgs: Record<string, unknown>,
  context: ToolContext,
  toolName: string,
): Promise<ToolResult> {
  // Терпимость к типовым обёрткам слабых моделей (`{todos: {item: …}}`):
  // нормализация идёт до валидации, иначе модель получает бесполезное
  // `Invalid input` и повторяет тот же вызов.
  const args = toolDef.normalizeArgs ? toolDef.normalizeArgs(toolArgs) : toolArgs;
  const parsed = toolDef.parameters.safeParse(args);
  if (!parsed.success) {
    // Один контракт content+metadata: текст и `metadata.i18n` строит хелпер,
    // иначе UI подставлял бы в шаблон пустое место вместо `{issues}` (ADR-041).
    return argErrorResult(toolName, parsed.error.issues);
  }

  try {
    const result = await toolDef.execute(parsed.data, narrowToolContext(toolDef, context));
    // Единая точка санитизации вывода тулов (web_fetch/shell/read_file/…):
    // U+0000 из внешнего мира не должен попадать в историю/`jsonb`.
    const sanitized: ToolResult = {
      ...result,
      content: typeof result.content === 'string' ? stripNullBytes(result.content) : result.content,
      ...(result.metadata ? { metadata: stripNullBytesDeep(result.metadata) } : {}),
    };
    // Общий предел вывода (`tools.outputMaxLines`/`tools.outputMaxBytes`).
    return applyOutputLimit(sanitized, context);
  } catch (execError) {
    // ADR-153 §4: неразрешённая ссылка на секрет — отдельный контракт отказа
    // (`SECRET_UNRESOLVED`): инструмент не исполнялся, в тексте только имя/id
    // записи и код причины. Маппинг живёт здесь — в единственном пути
    // исполнения тулов (оркестратор, саб-агент, шаги пайплайна), а не в каждом
    // туле: `deobfuscateText/Args` бросают, точка сборки ответа одна.
    if (isSecretUnresolvedError(execError)) return secretUnresolvedResult(execError);
    // git-слой и MCP бросают plain-объекты `{ error, code }`: `String()` дал бы
    // `[object Object]` (см. `error-text.ts`).
    const error = errorText(execError);
    return {
      content: sm('tool.exec_error', { tool: toolName, error }),
      isError: true,
      metadata: { i18n: i18nMeta('tool.exec_error', { tool: toolName, error }) },
    };
  }
}
