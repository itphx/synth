/**
 * Шина событий, очередь сообщений и сервис вопросов — доменный сборщик
 * восьмого шага декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После седьмого шага (`app/session-lifecycle.ts`) контейнер зависимостей
 * остался god-объектом: `createStandaloneDeps` — 2 828 строк. Восьмой шаг
 * собирает в отдельный модуль **транспорт хода**: шину событий инстанса
 * (ADR-024), менеджер процессоров очереди сообщений и сервис «вопрос
 * пользователю» (`ask_user`). Правило у этих сущностей общее: все три — то, чем
 * ход **общается с внешним миром** (события наружу, сообщения внутрь, вопрос →
 * ответ), и все три живут **один экземпляр на процесс**, поэтому собираются
 * вместе и в одном порядке: шина → процессоры (аналитика → допуск по бюджету →
 * резолвер попыток) → вопросы → retention вопросов.
 *
 * ## Что здесь
 *
 * - `eventBus` (`EventBus`) — шина событий инстанса (ADR-024/ADR-118): её
 *   получают оркестратор, процессоры очереди, boot-восстановление, тулы и
 *   трансляторы WS/SSE (`deps.ts` раздаёт тот же инстанс);
 * - `queueManager` (`QueueProcessorManager`) — менеджер процессоров очереди с
 *   тремя швами сборки:
 *   - `setAnalytics` (ADR-102): точка персиста пользовательского сообщения
 *     инкрементирует `activity.messages_user`;
 *   - `setAdmission` (ADR-157): второй слой принуждения бюджета — на **захвате**
 *     сообщения, то есть для путей, которые кладут в очередь мимо
 *     `enqueueUserMessage`;
 *   - `setMaxAttemptsResolver`: эффективное число попыток хода — запись
 *     провайдера сессии (`retry.maxAttempts`) → глобальный `llm.maxRetries` →
 *     `LLM_MAX_ATTEMPTS` (0 — без ретраев); каталог читается на каждый ход,
 *     поэтому правка записи применяется со следующего хода без рестарта;
 * - `questionService` (`QuestionService`) — сервис «вопрос пользователю»
 *   (`ask_user`): один инстанс на процесс, его получают и оркестратор (тул
 *   `question`), и HTTP-роуты сессий (`GET /:id/questions`,
 *   `POST .../answer|cancel`); порт записи — из контекста хранения (ADR-096),
 *   срок ожидания — `questions.timeoutMs` (`0` — без таймаута). В деградации
 *   хранилища (ADR-098) не собирается;
 * - `stopQuestionPruner` (этап 1 roadmap 0.13) — retention терминальных записей
 *   вопросов (сразу + каждые 6 ч, `questions.retentionDays`); в деградации —
 *   пустая остановка.
 *
 * ## Чего здесь нет
 *
 * Заполнения late-bound ссылки шины у хука удаления сессии: `deps.ts` делает
 * `sessionDeleteEventBusRef.bus = eventBus` сам — это **шов между двумя**
 * доменами (менеджер сессий собирается в `app/session-lifecycle.ts`, шина —
 * здесь), и он обязан сработать до первого потребителя шины. Нет boot-
 * восстановления вопросов (`recoverOnStart` вызывается в `runBootRecovery`:
 * судьбу открытых вопросов решает план ADR-155, а не старт) и продолжения хода
 * по ответу (`createQuestionAnswerContinuation` собирается в `deps.ts`). Нет
 * потребителей шины и очереди (оркестратор, роуты, WS/SSE), нет сборки службы
 * бюджета (ADR-157 — она создаётся ниже: ей нужны `sessionManager`/профили).
 * Нет обращений к `$SYNTH_DATA_DIR` в обход портов (ADR-096): каталог
 * провайдеров и порт вопросов приходят из контекста хранения; нет сети и
 * LLM-вызовов.
 *
 * ## Late-bound
 *
 * Допуск по бюджету (ADR-157) — **ссылка**, а не снимок: служба бюджета
 * создаётся ниже по `deps.ts` (`budgetAdmissionRef`, заполняется на прежнем
 * месте), поэтому замыкание очереди читает её через геттер `getAdmission` в
 * момент захвата сообщения. До заполнения — `async () => null`, то есть
 * «ограничений нет»: ровно прежнее поведение (`let budgetAdmissionRef =
 * async () => null` в `deps.ts`).
 *
 * Все проверки (`storageDegraded`), порядок инициализации и комментарии —
 * прежние: поведение не меняется (ADR-095). Резолвер попыток (приоритет
 * `provider.retry.maxAttempts` → `llm.maxRetries` → env, `0` — без ретраев),
 * хук допуска и retention вопросов перенесены дословно.
 */
import type { Message } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { AnalyticsRecorder } from '../../analytics/recorder.js';
import type { StandaloneConfig } from '../app.js';
import { EventBus } from '../../events/bus.js';
import { QueueProcessorManager } from '../../queue/processor.js';
import { QuestionService } from '../../engine/question/service.js';
import { startQuestionPruner } from '../../engine/question/prune.js';

/**
 * Порты хранения, нужные шине/очереди/вопросам (остальные не трогаем):
 * каталог провайдеров (резолвер попыток хода) и порт вопросов.
 */
type QueueServicePorts = Pick<StorageContext, 'providers' | 'questions'>;

/** Зависимости сборки шины, очереди и вопросов (`deps.ts` — композиционный корень). */
export interface CreateQueueServicesInput {
  /** Разрешённый конфиг standalone-инстанса (`llm.maxRetries`, секция `questions`). */
  config: StandaloneConfig;
  /** ADR-098: хранилище деградировано — сервис вопросов и pruner не собираются. */
  storageDegraded: boolean;
  /**
   * Порты слоя хранения (ADR-096): каталог провайдеров (резолвер числа попыток
   * хода) и порт вопросов (запись `pending` → `answered`/`cancelled`, retention).
   */
  storage: QueueServicePorts;
  /** ADR-102: сборщик аналитики; `undefined` — запись `activity` выключена. */
  analytics: AnalyticsRecorder | undefined;
  /**
   * ADR-157: проверка бюджета на захвате сообщения — **late-bound**: служба
   * бюджета создаётся ниже по `deps.ts`, геттер читается в момент вызова.
   */
  getAdmission: (sessionId: string, message?: Message) => Promise<Error | null>;
}

/**
 * Собрать транспорт хода: шину событий, менеджер процессоров очереди (аналитика →
 * допуск по бюджету → резолвер попыток) и сервис вопросов с его retention.
 *
 * Порядок — как в прежнем блоке `deps.ts`: шина → процессоры → вопросы →
 * pruner. `eventBus` возвращается наружу: его же получают все потребители
 * `deps.ts`, а ссылка хука удаления сессии (`sessionDeleteEventBusRef.bus`)
 * заполняется там же — до первого потребителя шины.
 */
export function createQueueServices(input: CreateQueueServicesInput) {
  const { config, storageDegraded, storage, analytics, getAdmission } = input;
  const { providers: providerStore, questions: questionRepository } = storage;

  const eventBus = new EventBus();
  const queueManager = new QueueProcessorManager();
  // ADR-102: процессор очереди персистит пользовательские сообщения — его
  // точка записи инкрементирует `activity.messages_user`.
  queueManager.setAnalytics(analytics);
  // ADR-157: второй слой принуждения — на захвате сообщения (пути, которые
  // кладут в очередь мимо `enqueueUserMessage`). Late-bound: служба бюджета
  // создаётся ниже (ей нужны `sessionManager`/профили).
  queueManager.setAdmission((sessionId, message) => getAdmission(sessionId, message));
  // Пакет «индивидуальные параметры провайдера»: эффективное число попыток
  // хода — запись провайдера сессии (`retry.maxAttempts`) → глобальный
  // `llm.maxRetries` → `LLM_MAX_ATTEMPTS` (0 — без ретраев). Каталог читается
  // на каждый ход (правка записи применяется со следующего хода без рестарта).
  queueManager.setMaxAttemptsResolver(
    async (providerName) => {
      if (!providerName) return undefined;
      try {
        const record = await providerStore.load(providerName);
        return record?.retry?.maxAttempts;
      } catch {
        return undefined;
      }
    },
    config.llmMaxRetries,
  );

  // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
  //
  // Один инстанс на процесс: его получают и оркестратор (тул `question`), и
  // HTTP-роуты сессий (`GET /:id/questions`, `POST .../answer|cancel`).
  // Порт записи — из контекста хранения (ADR-096); срок ожидания ответа — из
  // конфигурации `questions.timeoutMs` (`0` — без таймаута).
  const questionService = storageDegraded
    ? undefined
    : new QuestionService({
        repository: questionRepository,
        eventBus,
        timeoutMs: config.questionsConfig?.timeoutMs ?? 0,
      });
  // Старт: открытые вопросы прошлого процесса не пережили рестарт (ожидание
  // в памяти) — их судьбу решает **boot-восстановление** (ADR-155, аддендум B1):
  // вопросы возобновляемых сессий снять нельзя, иначе агент продолжит работу
  // без ответа человека. Поэтому `recoverOnStart` вызывается не здесь, а в
  // `runBootRecovery` — после `planBootRecovery`, с `keepSessionIds` (см. ниже).
  // Retention-очистка терминальных записей вопросов (сразу + каждые 6 ч).
  const stopQuestionPruner = storageDegraded
    ? () => {}
    : startQuestionPruner(questionRepository, {
        getRetentionDays: () => config.questionsConfig?.retentionDays ?? 14,
      });

  return {
    // ADR-024/ADR-118: шина событий инстанса — один экземпляр на процесс.
    eventBus,
    // Очередь сообщений: аналитика, допуск по бюджету и резолвер попыток заданы.
    queueManager,
    // Этап 1 roadmap 0.13 (блок 3): «вопрос пользователю»; в деградации — `undefined`.
    questionService,
    // Retention терминальных записей вопросов — остановка на graceful shutdown.
    stopQuestionPruner,
  };
}
