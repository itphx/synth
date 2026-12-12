/**
 * Шина событий, очередь сообщений и сервис вопросов — доменный сборщик седьмого
 * шага декомпозиции `app/deps.ts` (ADR-095, шаг B7).
 *
 * ## Зачем вынесено
 *
 * После шага B6 (`app/background-runs.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 2 844 строки. Седьмой шаг собирает
 * в отдельный модуль **транспорт хода**: шину событий инстанса (ADR-024),
 * менеджер процессоров очереди сообщений и сервис «вопрос пользователю»
 * (`ask_user`). Правило у этих сущностей общее: все три — то, чем ход **общается
 * с внешним миром** (события наружу, сообщения внутрь, вопрос → ответ), и все три
 * живут **один экземпляр на процесс**, поэтому собираются вместе и в одном
 * порядке: шина → процессоры (аналитика → допуск по бюджету) → вопросы →
 * retention вопросов. Образец — одноимённый модуль core
 * (`core/src/server/app/queue-services.ts`): тот же домен и та же
 * последовательность; отличаются входы (секции `config.synth.*`) и отсутствие
 * шва `setMaxAttemptsResolver` — в managed-контуре он не настраивался и не
 * появился (поведение не меняется).
 *
 * ## Что здесь
 *
 * - `eventBus` (`EventBus`) — шина событий инстанса (ADR-024/ADR-118): её
 *   получают оркестратор, процессоры очереди, boot-восстановление, тулы и
 *   трансляторы WS/SSE (`deps.ts` раздаёт тот же инстанс);
 * - `queueManager` (`QueueProcessorManager`) — менеджер процессоров очереди с
 *   двумя швами сборки:
 *   - `setAnalytics` (ADR-102): точка персиста пользовательского сообщения
 *     инкрементирует `activity.messages_user`;
 *   - `setAdmission` (ADR-157): второй слой принуждения бюджета — на **захвате**
 *     сообщения, то есть для путей, которые кладут в очередь мимо
 *     `enqueueUserMessage`;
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
 * Заполнения late-bound ссылки шины у хука удаления сессии:
 * `sessionDeleteEventBusRef.bus = eventBus` делает `deps.ts` сам — это **шов
 * между двумя** доменами (менеджер сессий собирается в
 * `app/session-lifecycle.ts`, шина — здесь), и он обязан сработать до первого
 * потребителя шины. Нет службы бюджета (ADR-157: оценщик, служба и шов
 * `budgetAdmission` остаются в `deps.ts` — им нужны `sessionManager`/профили/
 * роллапы) и boot-восстановления вопросов (`recoverOnStart` вызывается в
 * отложенном boot-восстановлении `deps.ts`: судьбу открытых вопросов решает
 * план ADR-155, а не старт), продолжения хода по ответу
 * (`createQuestionAnswerContinuation` собирается в `deps.ts`). Нет потребителей
 * шины и очереди (оркестратор, роуты, WS/SSE). Нет обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): порт вопросов приходит из
 * контекста хранения; нет сети и LLM-вызовов.
 *
 * ## Late-bound
 *
 * Допуск по бюджету (ADR-157) — **геттер**, а не снимок: шов `budgetAdmission`
 * объявляется в `deps.ts` **ниже** (после службы бюджета), поэтому замыкание
 * очереди читает его в момент захвата сообщения. До первого захвата сообщения
 * значение готово: между вызовом сборщика и объявлением `budgetAdmission` в
 * `deps.ts` нет ни одного `await`, то есть TDZ исключён ровно так же, как прежде
 * замкнутой ссылкой.
 *
 * Все проверки (`storageDegraded`), порядок инициализации и комментарии —
 * прежние: поведение не меняется (ADR-095). Хук допуска, retention вопросов и
 * `console`-сообщения перенесены дословно.
 */
import type { Message, SynthConfig } from '@itphx/synth-shared';
import type {
  AnalyticsRecorder,
  StorageContext,
} from '@itphx/synth-core';
import {
  EventBus,
  QuestionService,
  QueueProcessorManager,
  startQuestionPruner,
} from '@itphx/synth-core';

/**
 * Порты хранения, нужные шине/очереди/вопросам (остальные не трогаем): порт
 * вопросов (запись `pending` → `answered`/`cancelled`, retention).
 */
type QueueServicePorts = Pick<StorageContext, 'questions'>;

/** Зависимости сборки шины, очереди и вопросов (`deps.ts` — композиционный корень). */
export interface CreateQueueServicesInput {
  /** Разрешённый конфиг инстанса (секция `questions`). */
  config: SynthConfig;
  /** ADR-098: хранилище деградировано — сервис вопросов и pruner не собираются. */
  storageDegraded: boolean;
  /** Порты слоя хранения (ADR-096): порт вопросов. */
  storage: QueueServicePorts;
  /** ADR-102: сборщик аналитики; `undefined` — запись `activity` выключена. */
  analytics: AnalyticsRecorder | undefined;
  /**
   * ADR-157: проверка бюджета на захвате сообщения — **late-bound**: шов
   * объявляется ниже по `deps.ts`, геттер читается в момент вызова.
   */
  getAdmission: (sessionId: string, message?: Message) => Promise<Error | null>;
}

/**
 * Собрать транспорт хода: шину событий, менеджер процессоров очереди (аналитика →
 * допуск по бюджету) и сервис вопросов с его retention.
 *
 * Порядок — как в прежнем блоке `deps.ts`: шина → процессоры → вопросы →
 * pruner. `eventBus` возвращается наружу: его же получают все потребители
 * `deps.ts`, а ссылка хука удаления сессии (`sessionDeleteEventBusRef.bus`)
 * заполняется там же — до первого потребителя шины.
 */
export function createQueueServices(input: CreateQueueServicesInput) {
  const { config, storageDegraded, storage, analytics, getAdmission } = input;
  const { questions: questionRepository } = storage;

  const eventBus = new EventBus();
  const queueManager = new QueueProcessorManager();
  // ADR-102: пользовательские сообщения персистит процессор — мера `messages_user`.
  queueManager.setAnalytics(analytics);
  // ADR-157: второй слой принуждения — на захвате сообщения (пути, которые
  // кладут в очередь мимо `enqueueUserMessage`). Late-bound: служба бюджета
  // создаётся в `deps.ts` ниже, геттер читается в момент захвата.
  queueManager.setAdmission((sessionId, message) => getAdmission(sessionId, message));

  // Этап 1 roadmap 0.13 (блок 3): сервис «вопрос пользователю» (`ask_user`).
  //
  // Паритет с standalone-core: тот же порт записи (ADR-096), тот же срок
  // ожидания ответа из конфигурации `questions.timeoutMs` (`0` — без
  // таймаута). Один инстанс на процесс: его получают и оркестратор (тул
  // `question`), и HTTP-роуты сессий.
  const questionService = storageDegraded
    ? undefined
    : new QuestionService({
        repository: questionRepository,
        eventBus,
        timeoutMs: config.questions.timeoutMs,
      });
  // Старт: открытые вопросы прошлого процесса не пережили рестарт (ожидание
  // в памяти) — их судьбу решает **boot-восстановление** (ADR-155, аддендум B1):
  // вопросы возобновляемых сессий снимать нельзя — иначе агент продолжит работу
  // без ответа человека. Поэтому `recoverOnStart` вызывается не здесь, а вместе
  // с boot-планом (ниже), с `keepSessionIds`.
  // Retention-очистка терминальных записей вопросов (сразу + каждые 6 ч).
  const stopQuestionPruner = storageDegraded
    ? () => {}
    : startQuestionPruner(questionRepository, {
        getRetentionDays: () => config.questions.retentionDays,
      });

  return {
    // ADR-024/ADR-118: шина событий инстанса — один экземпляр на процесс.
    eventBus,
    // Очередь сообщений: аналитика и допуск по бюджету заданы.
    queueManager,
    // Этап 1 roadmap 0.13 (блок 3): «вопрос пользователю»; в деградации — `undefined`.
    questionService,
    // Retention терминальных записей вопросов — остановка на graceful shutdown.
    stopQuestionPruner,
  };
}
