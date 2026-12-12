/**
 * Шаг 2/3 фазы «батч тулов»: **исполнение сегмента** (ADR-095, шаг K3b).
 *
 * Здесь живут approvals (ADR-106, PROP-127 T5 — все `ask` сегмента публикуются
 * разом, отказ по любому гасит остальные каскадом), таймауты инструментов
 * (ADR-143 — исполнитель отдаёт исход на слот, а не падение батча), параллельный
 * запуск вызовов (`runToolBatch`) и **барьер** гранта «Разрешить в сессии»:
 * вызов, поставивший правило, завершает сегмент, поэтому исполнение идёт
 * группами, а следующие вызовы готовятся уже после его фиксации.
 *
 * Фиксация (шаг 3) вызывается отсюда же по порядку вызовов модели — так
 * сохраняется прежняя последовательность «исполнить группу → записать её
 * результаты».
 *
 * Логика перенесена дословно из `phases/execute-tools.ts` (K2d): тела и
 * комментарии не менялись — снят отступ замыкания, добавлен вход `input`
 * (`commitSubagentToolCall` получает его первым аргументом).
 */
import { runToolBatch, type ToolBatchOutcome } from '../../../tool-batch.js';
import { buildDenyResult } from '../../../tool-execution.js';
import { errorText } from '../../../error-text.js';
import { t as sm, i18n as i18nMeta } from '../../../../system-messages.js';
import { commitSubagentToolCall } from './commit.js';
import type { SubagentToolExecution, SubagentToolPlan } from '../tool-plan.js';
import type { ExecuteToolsInput } from './input.js';

/**
 * PROP-127 (этап T3): один сегмент батча — исполнение (параллельно)
 * и фиксация (последовательно). Подготовка сегмента уже выполнена.
 */
export const runSubagentToolSegment = async (
  input: ExecuteToolsInput,
  segment: SubagentToolPlan[],
): Promise<void> => {
  const {
    childSessionId, extra, derivedPermission, childEvaluator, childApprovalManager,
  } = input;
  // Фаза 2a — подтверждения (PROP-127 T5): все `ask` сегмента
  // публикуются **разом** — несколько подтверждений висят одновременно,
  // а отказ по любому гасит остальные (каскад). Решения обрабатываются
  // по порядку вызовов модели.
  const askPlans = segment.filter(
    (plan): plan is Extract<SubagentToolPlan, { kind: 'ask' }> => plan.kind === 'ask',
  );
  childApprovalManager.publishWaiters(askPlans.map((plan) => plan.waiter));

  const resolved: SubagentToolPlan[] = [];
  let grantIndex = -1;
  for (const plan of segment) {
    if (plan.kind !== 'ask') {
      resolved.push(plan);
      continue;
    }
    const approval = await plan.waiter.decision;
    if (approval.approved) {
      let grantsSession = false;
      if (approval.once === false) {
        // «Разрешить в сессии» — allow-правило в permissions дочерней
        // сессии. Правило меняется **до** исполнения вызова, и следующие
        // вызовы батча обязаны его видеть — поэтому такой вызов
        // заканчивает сегмент (барьер).
        derivedPermission.rules[plan.name] = 'allow';
        grantsSession = true;
        if (childSessionId && extra.sessionManager) {
          try {
            // Грант «в сессии» — точечно: полная запись снимка затирала
            // параллельные точечные записи истории. `updatedAt` двигается
            // (паритет с прежним `updateSession`); правило ставится по
            // свежему документу внутри мутатора.
            await extra.sessionManager.mutateMeta(childSessionId, (meta) => {
              meta.settings = {
                ...meta.settings,
                permission: { ...derivedPermission },
              };
            });
          } catch {
            // не фатально
          }
        }
        if (grantIndex < 0) grantIndex = resolved.length;
        // Переоценка ожидающих подтверждений (паритет с opencode, ветка
        // `always`): новое правило может разрешить соседний запрос — он
        // одобряется без нового вопроса пользователю.
        for (const other of askPlans) {
          if (other.waiter.settled) continue;
          // Переоценка идёт с ТЕМ ЖЕ входом, что и исходная проверка в
          // фазе подготовки. Для цикла саб-агента это не меняет ничего:
          // слой Authority к проверке прав ребёнка не подключён вовсе
          // (`childEvaluator` — без `authorityGate`), контекста хода в
          // проверке нет. Правило едино для обоих циклов: переоценка не
          // должна видеть прав БОЛЬШЕ, чем видела исходная проверка.
          const recheck = childEvaluator.check({ ...other.checkInput });
          if (recheck.action === 'allow') {
            other.waiter.resolve({ approved: true, action: 'allow' });
            // Событие — UI убирает карточку подтверждения (пользователь
            // её не отвечал: решение принято грантом по соседнему
            // запросу).
            extra.eventBus?.publish(extra.sessionId!, 'permission.replied', {
              approval_id: other.approval.approvalId,
              session_id: extra.sessionId!,
              approved: true,
              action: 'allow',
              auto_approved: true,
            });
          }
        }
      }
      resolved.push({
        kind: 'execute',
        tcId: plan.tcId,
        name: plan.name,
        args: plan.args,
        events: plan.events,
        startedAt: plan.startedAt,
        run: plan.run,
        grantsSession,
      });
      continue;
    }
    const why = approval.timeout
      ? sm('permission.ask_timeout')
      : approval.cancelled
        ? sm('permission.ask_cancelled')
        : approval.noSubscribers
          ? sm('permission.ask_no_subscribers')
          : sm('permission.ask_denied');
    resolved.push({
      kind: 'resolved',
      tcId: plan.tcId,
      name: plan.name,
      args: plan.args,
      events: plan.events,
      startedAt: plan.startedAt,
      result: buildDenyResult({
        reason: plan.permissionDecision.reason,
        matchedRule: plan.permissionDecision.matchedRule,
        messageId: plan.permissionDecision.messageId,
        params: plan.permissionDecision.params as Record<string, string> | undefined,
        contextConfig: extra.contextConfig,
        contentSuffix: ` (${why})`,
        defaultI18n: false,
      }),
      // Отказ пользователя (не таймаут и не «нет подписчиков»).
      userDenied: !approval.timeout && !approval.noSubscribers && !approval.cancelled,
      grantsSession: false,
    });
  }

  // Фаза 2b — исполнение (параллельно): вызовы сегмента стартуют до
  // завершения первого; ошибка одного вызова не роняет остальные.
  // Грант «Разрешить в сессии» — барьер: вызовы после него исполняются
  // отдельным батчем (как в последовательном цикле, где грант завершал
  // сегмент).
  const execEntries: Array<{
    plan: Extract<SubagentToolPlan, { kind: 'execute' }>;
    index: number;
  }> = [];
  resolved.forEach((plan, index) => {
    if (plan.kind === 'execute') execEntries.push({ plan, index });
  });
  const groups: Array<typeof execEntries> = [];
  let group: typeof execEntries = [];
  for (const entry of execEntries) {
    group.push(entry);
    if (grantIndex >= 0 && entry.index === grantIndex) {
      groups.push(group);
      group = [];
    }
  }
  if (group.length > 0) groups.push(group);

  const outcomes = new Map<string, ToolBatchOutcome<SubagentToolExecution>>();
  for (const batchGroup of groups) {
    const batch = await runToolBatch(
      batchGroup.map((entry) => ({ id: entry.plan.tcId, run: entry.plan.run })),
    );
    batch.outcomes.forEach((outcome, index) => {
      const entry = batchGroup[index];
      if (entry) outcomes.set(entry.plan.tcId, outcome);
    });
  }

  // Фаза 3 — фиксация (последовательно, порядок вызовов модели).
  for (const plan of resolved) {
    if (plan.kind !== 'execute') {
      await commitSubagentToolCall(input, plan);
      continue;
    }
    const outcome = outcomes.get(plan.tcId);
    if (outcome?.ok) {
      await commitSubagentToolCall(input, plan, outcome.value);
      continue;
    }
    // Батч не падает целиком: упавший вызов — его слот. Результат —
    // обычный error-результат тула, прогон продолжается, а пара
    // assistant(tool_calls) → tool не рвётся.
    const errText = outcome && !outcome.ok ? errorText(outcome.error) : 'unknown error';
    await commitSubagentToolCall(input, plan, {
      result: {
        content: sm('tool.exec_error', { tool: plan.name, error: errText }),
        isError: true,
        metadata: { i18n: i18nMeta('tool.exec_error', { tool: plan.name, error: errText }) },
      },
      // Обёртка не отработала — IPI-слой применит фаза фиксации.
      finalized: false,
    });
  }
};
