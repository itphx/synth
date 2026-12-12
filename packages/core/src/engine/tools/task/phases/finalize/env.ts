/**
 * Ресурсы прогона для фазы финализации хода (ADR-095, шаг K3a).
 *
 * `FinalizeEnv` собирается в цикле **один раз** и приходит значением во все
 * исходы фазы: ни один из них не замыкается на тело цикла. Здесь же — типы
 * записей в историю дочерней сессии, которыми исходы пользуются.
 *
 * Вынесен из `finalize-turn.ts` (K2e) отдельным модулем: env читают **все**
 * исходы, поэтому жить он должен на нейтральном месте, а не в модуле одного из
 * них (`stop-record.ts`) и не в барреле: баррель — поверхность, а не
 * объявления.
 */
import type { Message, TokenUsage, TurnStatus } from '@itphx/synth-shared';
import type { AssistantMessageStatus } from '../../../../orchestrator/persistence.js';
import type { StopRecordInput } from '../../../../stop-reason.js';
import type { SubagentCycleState } from '../../cycle-state.js';
import type { ContextMode, TaskExtra } from '../../types.js';

/** Дозапись сообщения в историю дочерней сессии (`child-session.ts`). */
type AddChildMessage = (message: Message) => Promise<unknown>;

/** Метаданные assistant-сообщения ребёнка (`child-session.ts`). */
type BuildChildAssistantMetadata = (
  status: AssistantMessageStatus,
  extra: Record<string, unknown>,
  usage?: TokenUsage,
) => Record<string, unknown>;

/** Сохранить финальный ответ/диагностику шага в историю дочерней сессии. */
type PersistChildAssistantMessage = (
  content: string,
  extraMeta?: Record<string, unknown>,
  messageId?: string,
  status?: AssistantMessageStatus,
  usage?: TokenUsage,
  stepIndex?: number,
  stepReasoning?: string,
) => Promise<void>;

/**
 * Ресурсы прогона для фазы финализации — собираются в цикле **один раз**.
 *
 * Всё, что здесь лежит, живёт столько же, сколько прогон, и не меняется между
 * ответами исходов; изменяемые величины шага (`iteration`, флаги) приходят
 * полями конкретного входа. Модель прогона (`subagentModel`) читается лениво:
 * её пишет фаза вызова провайдера на каждом чанке.
 */
export interface FinalizeEnv {
  /** Мутабельные накопления прогона/шага (`task/cycle-state.ts`). */
  st: SubagentCycleState;
  extra: TaskExtra;
  /** Дочерняя сессия: история, события, расход. */
  childSessionId?: string | undefined;
  /** Роль саб-агента (метаданные, записи). */
  subagentType: string;
  /** Описание задачи (в `<summary>` результата). */
  description: string;
  /** Режим контекста прогона (метаданные результата). */
  contextMode: ContextMode;
  /** Момент старта прогона (`duration_ms` сообщений). */
  subagentStartedAt: number;
  /** Предел повторов прогона (метаданные ошибки провайдера). */
  retryMaxAttempts: number;
  /** Модель прогона — лениво: фаза вызова провайдера её пишет. */
  subagentModel: () => string | undefined;
  /** Накопить usage (aux-вызовы QA/эскалации — ADR-102). */
  accumulateUsage: (usage: TokenUsage | undefined) => void;
  addChildMessage: AddChildMessage;
  commitChildUsage: () => Promise<void>;
  finalizeChildSession: (status?: TurnStatus) => Promise<void>;
  dropChildSteerInjections: (reason?: 'turn_ended' | 'aborted') => Promise<void>;
  buildChildAssistantMetadata: BuildChildAssistantMetadata;
  /** Запись сообщения-отчёта/диагностики в историю ребёнка. */
  persistChildAssistantMessage: PersistChildAssistantMessage;
  writeStopRecord: (input: StopRecordInput) => Promise<void>;
}
