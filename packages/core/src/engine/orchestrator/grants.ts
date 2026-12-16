/**
 * ADR-095 (шаг O9c): права и гранты — выдача сессионного allow, форма правил,
 * принципал хода, превью подтверждения и фиксация пары модели хода.
 *
 * Вынесено из `engine/orchestrator.ts` без изменения поведения: тела методов
 * перенесены дословно, `this._X` заменён на `source.X` (снимок полей фасада,
 * `OrchestratorDepsSource`), сигнатуры методов — на функции `fn(source, …)`.
 * Методы фасада удалены: вызовы идут напрямую в модуль (`bindSource` в
 * `_depsSource()` для швов фаз).
 *
 * Здесь:
 *  - принципал хода для тулов проектов/сессий (`resolveToolPrincipal`, ADR-140
 *    Ф2: группы — из снимка хода, роли — из профиля);
 *  - превью изменений в запросе подтверждения (`buildPermissionPreviewForTool`,
 *    ADR-029) — секреты в диффе маскируются картой обфускации сессии (ADR-036);
 *  - форма правил гранта (`applyShellAllow`/`applyToolAllow`/
 *    `applyDirectoryAllow`) и сама выдача (`grantSessionToolAllow`, ADR-029);
 *  - «Разрешить в сессии» для восстановленного ожидания
 *    (`grantRestoredSessionAllow`, ADR-155 аддендум B2);
 *  - фиксация фактической пары модели хода (`applySessionModelPair`, ADR-156).
 *
 * Инвариант 34 (журнал решений `scope:'permission'`) здесь **не** дублируется:
 * запись делает permission-слой (`onDecision` менеджера ожиданий), модуль пишет
 * только правила сессии и событие `session.updated`. Маскирование команд —
 * `engine/permission/audit-redact.ts`; порядок «проекция → RBAC → порт» не
 * затронут (грант идёт через `mutateMeta`, ADR-144).
 */
import type {
  AuthorityPrincipal,
  PermissionConfig,
  PermissionPreview,
  PermissionRule,
  Session,
} from '@itphx/synth-shared';
import { nowISO } from '@itphx/synth-shared';
import { normalize } from 'node:path';
import { warning } from '../../logger.js';
import type { PendingApprovalRecord } from '../../storage/ports/pending-approval-repository.js';
import { extractPaths } from '../permission/evaluator.js';
import { buildPermissionPreview } from '../permission/preview.js';
import { reconcileGrantRuleMeta } from '../permission/rule-meta.js';
import { shellGrantPlan } from '../security/shell-guard.js';
import { resolvePath } from '../tools/path-utils.js';
import type { OrchestratorDepsSource } from './deps-wiring.js';
import type { PermissionGrantTrigger } from './types.js';

/**
 * Принципал хода для тулов проектов/сессий (`list_projects`, `get_project`,
 * `list_sessions`, …): id пользователя, роли профиля и группы.
 *
 * Владелец сессии — человек: `ownerId` → `userId` → `local` (standalone).
 * Роли читаются из профиля (`loadProfile`); нет стора/профиля/ошибка чтения —
 * пустой набор (fail-closed: elevated-права не выдаются «по умолчанию»).
 *
 * ADR-140 Ф2: **группы** берутся из принципала хода (`turnPrincipal`) —
 * это снимок, зафиксированный при приёме ввода (ADR-106 Ф4); из профиля
 * они не читаются (в core источника групп нет).
 */
export async function resolveToolPrincipal(
  source: OrchestratorDepsSource,
  session: Session,
  turnPrincipal?: AuthorityPrincipal,
): Promise<{ userId: string; roles: string[]; groups: string[] }> {
  const userId = session.ownerId || session.userId || 'local';
  const groups = [...(turnPrincipal?.groups ?? [])];
  if (!source.profilesStore) return { userId, roles: [], groups };
  try {
    const profile = await source.profilesStore.loadProfile(userId);
    return { userId, roles: profile?.roles ?? [], groups };
  } catch {
    return { userId, roles: [], groups };
  }
}

/**
 * ADR-029 (аддитивно): превью изменений для запроса подтверждения —
 * unified diff по файлам, которые тул собирается изменить
 * (`write_file`/`edit_file`/`patch`).
 *
 * Считается «по возможности»: бинарный/огромный файл, неоднозначная правка
 * или сбой расчёта → превью просто отсутствует, запрос подтверждения от
 * этого не ломается. Секреты в диффе маскируются плейсхолдерами карты
 * обфускации сессии (ADR-036).
 */
export async function buildPermissionPreviewForTool(
  source: OrchestratorDepsSource,
  toolName: string,
  args: Record<string, unknown>,
  workingDir: string,
  sessionId: string,
): Promise<PermissionPreview | undefined> {
  try {
    const secretsMap = await source.getObfuscationMap(sessionId);
    return await buildPermissionPreview({ toolName, args, workingDir, secretsMap });
  } catch {
    return undefined;
  }
}

/**
 * ADR-155 (аддендум B2): «Разрешить в сессии» для **восстановленного**
 * ожидания — по durable-записи, а не по снимку в памяти.
 *
 * Вызывается резолвером начала хода **после** исполнения подтверждённого
 * вызова (порядок «исполнение → грант → снятие записи»): человек ответил
 * `once: false`, и его намерение выдать правило доводится до правил сессии тем
 * же швом, что живой путь (`grantSessionToolAllow`) — иначе перевзведённое
 * ожидание исполняло инструмент, но правило не писало, и следующий такой же
 * вызов спрашивал заново.
 *
 * `trigger` — структурный «виновник» из снимка ожидания (`record.trigger`):
 * только `params`/`askKind`, ровно как у legacy-ветки HTTP-ответа. `paths`
 * (внешние пути проверки) не durable; для `external` шов берёт путь из
 * `params.path`, поэтому грант остаётся тем же, что показали человеку. Для
 * `execute_shell` без trigger'а грант **не выдаётся** — fail-closed внутри шва
 * (паттерн «на всю команду» шире одобренного, ADR-029).
 */
export async function grantRestoredSessionAllow(
  source: OrchestratorDepsSource,
  session: Session,
  record: PendingApprovalRecord,
): Promise<void> {
  const trigger: PermissionGrantTrigger | undefined = record.trigger?.askKind
    || record.trigger?.params
    ? {
      ...(record.trigger.params ? { params: record.trigger.params } : {}),
      ...(record.trigger.askKind ? { askKind: record.trigger.askKind } : {}),
    }
    : undefined;
  // Автор правила (ADR-029): решивший человек (`decidedBy`), иначе владелец/
  // принципал сессии — живой путь автора решения не знает и берёт владельца.
  const actor = record.decidedBy?.trim()
    || session.ownerId
    || session.userId
    || 'local';
  await source.grantSessionAllowResolved(
    session,
    record.toolName,
    record.arguments ?? {},
    trigger,
    actor,
  );
}

/**
 * ADR-156: зафиксировать **фактическую** пару хода в настройках сессии.
 *
 * Группа (балансир) выбирает вариант на границе хода; в историю, счётчики и
 * события обязана попасть именно эта пара, а `settings.modelGroup` остаётся
 * id группы. Запись — точечная (`mutateMeta`, ADR-144; `touchUpdatedAt:false` —
 * служебная смена, время сессии не двигается) и только при реальном
 * изменении. Кэш занятости контекста сбрасывается: он посчитан для окна
 * прежней модели (ADR-148).
 */
export async function applySessionModelPair(
  source: OrchestratorDepsSource,
  args: {
    session: Session;
    groupId: string;
    provider: string;
    model: string;
  },
): Promise<void> {
  const { session, provider, model } = args;
  const changed = session.settings.provider !== provider || session.settings.model !== model;
  // Живой объект сессии обновляется всегда: остаток хода читает настройки
  // отсюда (иначе собрали бы запрос «старой» парой).
  session.settings.provider = provider;
  session.settings.model = model;
  if (!changed) return;
  try {
    await source.sessionManager.mutateMeta(session.id, (meta) => {
      meta.settings.provider = provider;
      meta.settings.model = model;
      delete meta.contextTokens;
      delete meta.contextWindow;
      return true;
    }, { touchUpdatedAt: false, shouldWrite: () => true });
  } catch (e) {
    // Правка не удалась — ход продолжается фактической парой (она уже в
    // живом объекте сессии); отказ здесь был бы хуже ответа.
    warning('ORCHESTRATOR', `не удалось сохранить пару группы ${args.groupId}: ${e}`);
  }
}

/** Строит permission-конфиг с добавленным грантом для заданной базы правил. */
/**
 * Shell-грант паттернами (`execute_shell: { "git status *": "allow" }`).
 * Строка `allow` (весь инструмент) не понижается; строка `deny` — грант
 * не выдаётся вовсе (запрет одобрением не перебивается).
 */
export function applyShellAllow(
  source: OrchestratorDepsSource,
  cfg: PermissionConfig | undefined,
  patterns: string[],
): PermissionConfig {
  const base = cfg ?? {
    rules: { ...source.permissionConfig.rules },
    askTimeoutMs: source.permissionConfig.askTimeoutMs,
  };
  const rules = { ...base.rules };
  const current = rules.execute_shell;
  if (current !== 'allow' && current !== 'deny') {
    const existing = (typeof current === 'object' && current)
      ? { ...(current as Record<string, string>) }
      : {};
    // Строковое `ask` при конвертации в объект теряло catch-all: неодобренные
    // команды проваливались в дефолт `allow` — это шире одобренного.
    // Поэтому переносим `ask` в `'*': 'ask'`: одобренные паттерны
    // разрешены, остальные спрашиваются дальше.
    if (current === 'ask') existing['*'] = 'ask';
    for (const pattern of patterns) existing[pattern] = 'allow';
    rules.execute_shell = existing as PermissionRule;
  }
  return { ...base, rules };
}

export function applyToolAllow(
  source: OrchestratorDepsSource,
  cfg: PermissionConfig | undefined,
  toolName: string,
  paths: string[],
): PermissionConfig {
  const base = cfg ?? {
    rules: { ...source.permissionConfig.rules },
    askTimeoutMs: source.permissionConfig.askTimeoutMs,
  };
  const rules = { ...base.rules };
  if (paths.length > 0) {
    if (rules[toolName] !== 'allow') {
      const existing = (typeof rules[toolName] === 'object' && rules[toolName])
        ? { ...(rules[toolName] as Record<string, string>) }
        : {};
      for (const p of paths) existing[p] = 'allow';
      rules[toolName] = existing as PermissionRule;
    }
  } else {
    rules[toolName] = 'allow';
  }
  return { ...base, rules };
}

/**
 * Грант каталогом (`permission.rules.external_directory`): `'<dir>/*' → allow'`
 * и `'<dir>' → allow` (сам каталог).
 *
 * Строковый `allow` уже разрешает всё — не понижаем; строковый `deny` грантом
 * не перебивается. Существующие ключи объекта сохраняются, строковый `ask`
 * переносится в catch-all `'*': 'ask'` (как у shell-гранта), чтобы
 * неодобренные внешние пути продолжали спрашиваться.
 *
 * Точный паттерн каталога обязателен: `*` не пересекает `/`, поэтому `<dir>/*`
 * покрывает только **содержимое** каталога. Когда виновник ask'а — сам каталог
 * (`ls <dir>`, `cd <dir>`, совпадение глоба-каталог), одного `<dir>/*` не
 * хватало: человек нажимал «Разрешить в сессии», а вопрос возвращался (цикл
 * одобрений). Гранулярность гранта при этом не расширяется — разрешается
 * ровно тот каталог, который был одобрен, и его непосредственное содержимое.
 */
export function applyDirectoryAllow(
  source: OrchestratorDepsSource,
  cfg: PermissionConfig | undefined,
  directories: readonly string[],
): PermissionConfig {
  const base = cfg ?? {
    rules: { ...source.permissionConfig.rules },
    askTimeoutMs: source.permissionConfig.askTimeoutMs,
  };
  const rules = { ...base.rules };
  const current = rules.external_directory;
  if (directories.length > 0 && current !== 'allow' && current !== 'deny') {
    const existing = (typeof current === 'object' && current)
      ? { ...(current as Record<string, string>) }
      : {};
    if (current === 'ask') existing['*'] = 'ask';
    for (const dir of directories) {
      const normalized = normalize(dir);
      existing[normalized] = 'allow';
      const pattern = normalized.endsWith('/') ? `${normalized}*` : `${normalized}/*`;
      existing[pattern] = 'allow';
    }
    rules.external_directory = existing as PermissionRule;
  }
  return { ...base, rules };
}

/**
 * ADR-029: «Разрешить в сессии» (once:false). Если у вызова есть файловые
 * параметры — одобряет КОНКРЕТНЫЕ абсолютные пути (правило-объект
 * `rules[tool] = { path: 'allow' }`), иначе (shell/task/mcp) — весь тул.
 * Если тул уже разрешён полностью ('allow') — не понижает до пути.
 *
 * Для shell-гранта `trigger` (вид ask'а + параметры виновника) задаётся
 * вызывающим, у которого есть решение permission-слоя:
 *  - `dynamic` — грант **каталогом** (`external_directory`, `<dir>/*`);
 *  - `protected`/`mutation`/`cwd` — жёсткий слой выше правил (ADR-029),
 *    грант не выдаётся вообще (`save: []`, без каталогов).
 *
 * **Без `trigger` грант для `execute_shell` не выдаётся** (fail-closed):
 * виновник неизвестен, а паттерн «на всю команду» (legacy `shellSavePatterns`)
 * шире одобренного — для `rm -rf /srv/data` это вечный `rm *`. Такой случай
 * — восстановленное после рестарта ожидание, у которого снимок trigger'а
 * отсутствует (запись старше её появления): одобрение снимает вопрос, но
 * правило в сессию не пишется. Для не-shell тулов поведение прежнее (грант
 * по путям).
 *
 * Инвариант ADR-029: грант **не** снимает `deny`, `approvalPaths`,
 * `protected`/`mutation`/`cwd` (жёсткий слой выше правил) и не расширяет
 * периметр: динамика покрывается каталогом виновника, а не всей командой.
 */
export async function grantSessionToolAllow(
  source: OrchestratorDepsSource,
  session: Session,
  toolName: string,
  toolArgs: Record<string, unknown>,
  workingDir: string,
  trigger?: PermissionGrantTrigger,
  actor?: string,
): Promise<PermissionConfig> {
  const paths = extractPaths(toolName, toolArgs, workingDir);
  const isShellTool = toolName === 'execute_shell';
  const shellCommand = isShellTool && typeof toolArgs.command === 'string'
    ? toolArgs.command
    : null;
  // `execute_shell` без команды — грант не выдаём (fail-closed): правило
  // «по путям» (`applyToolAllow` пишет ключ-путь, напр. `cwd`) permission-слой
  // для shell читает как разрешение **всех** команд в этом каталоге — это
  // шире одобренного. Штатно у shell-вызова команда есть всегда.
  if (isShellTool && shellCommand === null) {
    return session.settings.permission ?? source.permissionConfig;
  }
  // База для каталогов гранта — то же, что `shellCwd` shell-policy: `cwd`
  // тула (относительно рабочего каталога) или рабочий каталог сессии.
  const grantCwd = typeof toolArgs.cwd === 'string' && toolArgs.cwd.trim() !== ''
    ? resolvePath(toolArgs.cwd, workingDir)
    : workingDir;
  // План гранта по сегменту-виновнику (ADR-029): без trigger'а (или при
  // askKind ≠ 'dynamic') план пуст — грант не выдаётся.
  const grantPlan = shellCommand !== null
    ? shellGrantPlan(shellCommand, trigger, { cwd: grantCwd })
    : null;
  const shellPatterns = grantPlan !== null && grantPlan.patterns.length > 0
    ? grantPlan.patterns
    : null;
  const shellDirectories = grantPlan?.directories ?? [];
  // Shell-грант выдаётся ТОЛЬКО паттернами/каталогами: если команда
  // нерезолвима (`null`) или ни паттернов, ни каталогов нет,
  // `execute_shell: 'allow'` выдавать нельзя — это шире одобренного. Текущий
  // вызов уже одобрен один раз, будущие спросят снова; конфиг не меняем и
  // зря не сохраняем/паблишим.
  if (shellCommand !== null
    && (shellPatterns === null || shellPatterns.length === 0)
    && shellDirectories.length === 0) {
    return session.settings.permission ?? source.permissionConfig;
  }
  const apply = (cfg: PermissionConfig | undefined): PermissionConfig => {
    if (shellCommand === null) return applyToolAllow(source, cfg, toolName, paths);
    let next = cfg;
    if (shellPatterns !== null && shellPatterns.length > 0) {
      next = applyShellAllow(source, next, shellPatterns);
    }
    if (shellDirectories.length > 0) next = applyDirectoryAllow(source, next, shellDirectories);
    return next ?? source.permissionConfig;
  };
  // База правила читается **внутри мутатора** (`meta` — свежий документ из
  // хранилища), а не из `session`: у живого хода и у HTTP-ответа на
  // восстановленное ожидание это снимок на момент вызова. Грант от снимка
  // затирал более свежие правила — при нескольких одобрениях подряд в
  // «Сессионных одобрениях» оставался только последний пункт.
  // `touchUpdatedAt:false` — выдача разрешения не «оживляет» сессию в списках
  // (паритет с прежним `saveSession`).
  let next: PermissionConfig = session.settings.permission ?? source.permissionConfig;
  // Автор/время метаданных allow-правил (ADR-029): живой путь автора решения
  // не знает — владелец/принципал сессии; восстановленное ожидание передаёт
  // `decidedBy` через `actor`.
  const grantedBy = actor?.trim() || session.ownerId || session.userId || 'local';
  const grantedAt = nowISO();

  const granted = await source.sessionManager.mutateMeta(session.id, (meta) => {
    const before = meta.settings.permission ?? source.permissionConfig;
    const applied = apply(meta.settings.permission);
    const nextMeta = reconcileGrantRuleMeta(
      meta.settings.permissionRuleMeta,
      before,
      applied,
      grantedBy,
      grantedAt,
    );
    meta.settings = { ...meta.settings, permission: applied };
    if (nextMeta.length > 0) meta.settings.permissionRuleMeta = nextMeta;
    else delete meta.settings.permissionRuleMeta;
    // Настройки возвращаем из мутатора — событие несёт свежий документ.
    return { next: applied, settings: meta.settings };
  }, { touchUpdatedAt: false });
  // Паритет с прежним `withLock`+`saveSession`: отсутствие сессии — ошибка,
  // а не молчаливый пропуск гранта (вызывающий считает правило записанным).
  if (!granted.found) throw new Error(`Session ${session.id} not found`);
  next = granted.value.next;
  source.eventBus.publish(session.id, 'session.updated', {
    session_id: session.id,
    settings: granted.value.settings,
  });

  // Аудит выдачи shell-гранта больше не пишется отдельным событием
  // `action:'grant'`: решение «Разрешить в сессии» попадает в журнал решений
  // (`scope:'permission'`) одним из двух путей — по ответу пользователя
  // (`onDecision` менеджера ожиданий, `after.granted` из плана гранта),
  // либо, если ожидание разрешено переоценкой по новому правилу, — по решению
  // по правилу. Дубля `grant`+`allow` нет.

  // ADR-029: «Разрешить в сессии» для сабагентской (дочерней) сессии
  // распространяется и на родителя (parentId): путь в правиле — абсолютный
  // канонический, поэтому грант совпадёт при чтении того же файла и родителем,
  // и ребёнком. Родительский грант обновляет и effectivePermissionConfig, и
  // PermissionEvaluator при следующей обработке (сессия сохраняется в store).
  if (session.parentId) {
    const parentId = session.parentId;
    const parentGranted = await source.sessionManager.mutateMeta(parentId, (meta) => {
      const before = meta.settings.permission ?? source.permissionConfig;
      const applied = apply(meta.settings.permission);
      const nextMeta = reconcileGrantRuleMeta(
        meta.settings.permissionRuleMeta,
        before,
        applied,
        grantedBy,
        grantedAt,
      );
      meta.settings = { ...meta.settings, permission: applied };
      if (nextMeta.length > 0) meta.settings.permissionRuleMeta = nextMeta;
      else delete meta.settings.permissionRuleMeta;
      return { settings: meta.settings };
    }, { touchUpdatedAt: false });
    // Паритет с прежним `withLock`: нет родителя — ошибка (грант ребёнка уже
    // записан, но молча «половина» правила хуже явного сбоя).
    if (!parentGranted.found) throw new Error(`Session ${parentId} not found`);
    source.eventBus.publish(parentId, 'session.updated', {
      session_id: parentId,
      settings: parentGranted.value.settings,
    });
  }

  return next;
}
