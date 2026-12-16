import { z } from 'zod';

/**
 * ADR-029: Гранулярные permissions.
 * Модель OpenCode: allow/deny/ask для каждого тула + glob-паттерны для файлов.
 */

export const PERMISSION_ACTIONS = ['allow', 'deny', 'ask'] as const;

export const permissionActionSchema = z.enum(PERMISSION_ACTIONS);

export type PermissionAction = z.infer<typeof permissionActionSchema>;

/**
 * Значение правила:
 * - строка — действие для имени тула / группы / '*'
 * - объект — файловые glob-паттерны → действие (для read/edit/external_directory и
 *   для тул-специфичных файловых правил, например `write_file: {"*.env": "deny"}`)
 */
export const permissionRuleSchema = z.union([
  permissionActionSchema,
  z.record(z.string(), permissionActionSchema),
]);

export type PermissionRule = z.infer<typeof permissionRuleSchema>;

/**
 * Авторство и время выдачи сессионного allow-правила (ADR-029).
 *
 * Хранится рядом с правилами в настройках сессии (`SessionSettings.permissionRuleMeta`):
 * permission-аудит неполон для не-shell грантов, поэтому метаданные — часть
 * самой настройки. Поле аддитивное: у старых сессий записей нет (UI — «—»).
 */
export interface PermissionRuleMeta {
  tool: string;
  /** Паттерн/путь объектного правила; отсутствует — правило тула целиком. */
  pattern?: string;
  /** Кто выдал (userId/принципал). */
  by?: string;
  /** Когда выдано (ISO). */
  at: string;
}

/**
 * Найти метаданные сессионного allow-правила (автор/время выдачи).
 *
 * При заданном `pattern` — сначала точное совпадение `pattern`, затем
 * tool-wide (`pattern === undefined`, правило тула целиком). При
 * `pattern === undefined` — только tool-wide. Из нескольких подходящих
 * записей берётся самая свежая (максимальный `at`: ISO-строки сравнимы
 * лексикографически).
 */
export function findPermissionRuleMeta(
  meta: readonly PermissionRuleMeta[] | undefined,
  tool: string,
  pattern?: string,
): PermissionRuleMeta | undefined {
  if (!meta || meta.length === 0) return undefined;
  const pickLatest = (list: readonly PermissionRuleMeta[]): PermissionRuleMeta | undefined => {
    let latest: PermissionRuleMeta | undefined;
    for (const entry of list) {
      if (!latest || entry.at > latest.at) latest = entry;
    }
    return latest;
  };
  if (pattern !== undefined) {
    const exact = pickLatest(meta.filter((m) => m.tool === tool && m.pattern === pattern));
    if (exact) return exact;
  }
  return pickLatest(meta.filter((m) => m.tool === tool && m.pattern === undefined));
}

export const permissionConfigSchema = z.object({
  rules: z.record(z.string(), permissionRuleSchema).prefault({}),
  askTimeoutMs: z.number().int().min(0).default(30_000),
});

export type PermissionConfig = z.infer<typeof permissionConfigSchema>;

/** Результат проверки одного tool_call. */
export interface PermissionDecision {
  action: PermissionAction;
  /** Человекочитаемое пояснение (причина deny/ask или источник allow). */
  reason: string;
  /** Ключ правила, которое сработало (имя тула, группа, паттерн или '*'). */
  matchedRule?: string;
  /** Идентификатор локализованного сообщения (deny-protected-path и т.д.). */
  messageId?: string;
  /** Параметры подстановки в сообщение ({{path}}, {{dir}}, {{command}}). */
  params?: Record<string, string>;
  /**
   * Вид ask'а от shell-guard: dynamic/protected/mutation/cwd.
   *
   * Аддитивно: позволяет UI различать, ЧТО именно вызвало вопрос
   * (непроверяемая динамика, защищённый путь, мутация вне периметра,
   * неразрешённый cwd) — без разбора текста причины.
   */
  askKind?: 'dynamic' | 'protected' | 'mutation' | 'cwd' | 'external';
  /**
   * Аддитивно: абсолютные пути **фактических** совпадений glob'а/внешнего
   * доступа, из-за которых возник `ask`. По ним резолвится правило
   * `permission.rules.external_directory` и считается сессионный грант
   * каталогом (`<dir>/*`). Пусто/не задано — совпадения не определены.
   */
  askPaths?: string[];
  /**
   * ADR-070 §2.9.1: тул недоступен не по жёсткому запрету, а из-за текущего
   * режима (`mode`), роли агента (`role`), отсутствия внешней программы
   * окружения (`dependency`), не заданного рабочего каталога проекта
   * (`workspace`), недоступного хранилища (`storage`, ADR-098 W5 —
   * деградированный read-only режим) или политики инстанса (`policy` —
   * PROP-124 §0: адресные ssh-тулы недоступны в режиме `ssh.mode = 'agent'`).
   * Отличие от `deny`-политики: доступ
   * открывается переключением режима / делегированием / установкой программы /
   * заданием workspace / восстановлением хранилища, поэтому модель получает
   * соответствующую подсказку (messageId).
   */
  unavailable?: { reason: 'mode' | 'role' | 'dependency' | 'workspace' | 'storage' | 'policy' };
}

/**
 * Превью изменений в запросе подтверждения (ADR-029, аддитивно).
 *
 * Пользователь подтверждает запись — он должен видеть, ЧТО именно изменится,
 * а не только сырые аргументы вызова. Превью — unified diff по файлам, которые
 * тул собирается изменить.
 *
 * Поле **необязательное**: превью считается «по возможности» — бинарный или
 * слишком большой файл, сбой расчёта → превью просто отсутствует, а запрос
 * подтверждения работает как прежде.
 */
export interface PermissionPreviewFile {
  /** Путь файла (как его ввёл агент). */
  path: string;
  /** Unified diff: строки `+` (добавлено), `-` (удалено), пробел (контекст). */
  diff: string;
  /** Сколько строк добавлено. */
  additions: number;
  /** Сколько строк удалено. */
  deletions: number;
}

/** Превью изменений по всем файлам запроса подтверждения. */
export interface PermissionPreview {
  /** Изменяемые файлы (по одному на файл). */
  files: PermissionPreviewFile[];
}

/**
 * Доступность MCP-инструмента по режимам сессии (plan / act).
 * Используется в настройках сессии: mcpToolSettings[serverName].tools[toolName]
 * или .default для всех инструментов сервера.
 */
export interface McpToolAvailability {
  plan: boolean;
  act: boolean;
}

/** Настройки доступности инструментов одного MCP-сервера по режимам. */
export interface McpServerToolSettings {
  /** Дефолт для всех инструментов сервера. */
  default?: McpToolAvailability;
  /** Точечная настройка по имени инструмента (без префикса сервера). */
  tools?: Record<string, McpToolAvailability>;
}
