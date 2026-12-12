/**
 * Владелец-резолвер, контекст-билдер и бюджеты — доменный сборщик одиннадцатого
 * шага декомпозиции `app/deps.ts` (ADR-095).
 *
 * ## Зачем вынесено
 *
 * После десятого шага (`app/automation-services.ts`) контейнер зависимостей
 * остался god-объектом: `createStandaloneDeps` — 2 535 строк. Одиннадцатый шаг
 * собирает в отдельный модуль **субъекта и его ограничения**: кто владелец
 * (ADR-089/инвариант 19), как собирается системный контекст сессии и сколько
 * этому субъекту разрешено потратить (ADR-157). Правило, по которому эти
 * сущности стоят рядом, одно: все они отвечают на вопрос «от чьего имени и в
 * каких рамках исполняется ход», и все три читают **одни и те же** порты
 * (профили, настройки, роллапы аналитики).
 *
 * ## Что здесь
 *
 * - `localOwnerResolver` (`createLocalOwnerResolver`) — единая нормализация
 *   legacy-владельца `local` **на чтение** (ADR-089): id профиля `local` (UUID,
 *   созданный до фикса резолвера внешней идентичности) трактуется как `local` —
 *   списки, доступ по id, WS-подписка. Профиль не создаётся
 *   (`getProfileByUsername`), файлы сессий не перезаписываются. Резолвер читают
 *   ниже по `deps.ts` каталог провайдеров (ACL моделей), WS-подписка и
 *   возвращаемый объект зависимостей, поэтому он отдаётся наружу;
 * - `contextBuilder` (`ContextBuilder`) — сборка системного контекста сессии
 *   (ADR-070): файлы контекста — порт слоя хранения (ADR-096), профили для
 *   интервью, каталог проектов `{dataDir}/projects`, язык по умолчанию `ru`;
 * - `admissionMetrics` (`createAdmissionMetrics`) — метрика отказов приёма
 *   `synth_admission_rejected_total{reason}` (ADR-094/ADR-157); при
 *   `metrics.enabled=false` (`metrics === undefined`) её нет — ровно прежнее
 *   `metrics ? … : undefined`;
 * - `budgetEvaluator` (`BudgetEvaluator`) и `budgetService` (`BudgetService`) —
 *   ADR-157: **один** оценщик и **одна** служба на процесс. Причина одна: кеш
 *   расхода (30 с) и дельта-учёт текущих ходов должны быть общими для
 *   HTTP-приёма, WS, cron/таймеров и движка — иначе каждый путь считал бы расход
 *   по-своему и лимит обходился бы сменой транспорта. Источник истины —
 *   роллапы аналитики (`analyticsRollups`, ADR-102); в деградированном
 *   хранилище порт недоступен → лимит действует **fail-closed** (ADR-157 §2):
 *   «нет данных» не означает «нет ограничения». Субъект правила — владелец
 *   сессии и её проект (ход исполняется от имени владельца, ADR-029/ADR-156);
 *   роли владельца читаются из профиля инстанса, локальный владелец (`local`)
 *   считается `ADMIN` (инвариант 19);
 * - `budgetAdmission` — шов принуждения hard-бюджета (ADR-157 §3): вызывается
 *   **до** постановки сообщения в очередь (HTTP, WS, cron/таймеры и фоновые
 *   уведомления идут сюда), поэтому своё правило-обход в каждом транспорте не
 *   заводится. Bypass — восстановление и ремонт (`metadata.resumed`,
 *   recovery/retry, `resume-subagent`, boot-доигрывание, turn-repair): это не
 *   новый запрос человека, а доигрывание уже принятого (ADR-155).
 *
 * ## Чего здесь нет
 *
 * Заполнения late-bound ссылки `budgetAdmissionRef` и объявления самой ссылки:
 * её читает очередь (сборщик шага 8 `app/queue-services.ts` получает геттер
 * `getAdmission`), а объявляется она выше — в `deps.ts`; заполнение
 * (`budgetAdmissionRef = budgetAdmission`) остаётся там же, сразу после вызова
 * этого сборщика, то есть на прежнем месте. Нет потребителей шва (очередь,
 * роуты `/settings/budgets*`, движок на границе шага), нет `ContextOptimizer`
 * (он собирается ниже `deps.ts` — ему нужен каталог провайдеров) и нет
 * HTTP-роутов бюджета. Нет LLM-вызовов, сети и прямых обращений к
 * `$SYNTH_DATA_DIR` в обход портов (ADR-096): файлы контекста, профили,
 * настройки и роллапы приходят из контекста хранения.
 *
 * ## Late-bound
 *
 * Ничего: возвращаемая функция `budgetAdmission` наружу — обычное значение, а
 * ссылка очереди (`budgetAdmissionRef`) заполняется в `deps.ts` после вызова.
 *
 * Порядок инициализации, дефолты (`metrics ? … : undefined`, язык `ru`,
 * `{dataDir}/projects`), проверки (bypass `metadata.resumed`, ошибка шва не
 * запрещает ввод) и комментарии — прежние: поведение не меняется (ADR-095).
 */
import type { Message } from '@itphx/synth-shared';
import type { StorageContext } from '../../storage/storage-context.js';
import type { MetricsRegistry } from '../../metrics/registry.js';
import type { SessionManager } from '../../sessions/manager.js';
import type { StandaloneConfig } from '../app.js';
import { ContextBuilder } from '../../engine/context/builder.js';
import { createLocalOwnerResolver, LOCAL_USER_ID } from '../local-owner.js';
import { BudgetEvaluator } from '../../budgets/evaluator.js';
import { BudgetService } from '../../budgets/service.js';
import { createAdmissionMetrics } from '../../metrics/collectors/admission.js';
import { warning } from '../../logger.js';

/**
 * Порты хранения, нужные владельцу, контексту и бюджетам (остальные не трогаем):
 * файлы контекста, профили (роли владельца и локальный профиль), настройки
 * (правила лимитов) и роллапы аналитики (источник расхода, ADR-102).
 */
type BudgetServicePorts = Pick<
  StorageContext,
  'contextFiles' | 'profiles' | 'settings' | 'analyticsRollups'
>;

/** Зависимости сборки владельца, контекста и бюджетов (`deps.ts` — композиционный корень). */
export interface CreateBudgetServicesInput {
  /** Разрешённый конфиг standalone-инстанса (каталог данных для контекста проектов). */
  config: StandaloneConfig;
  /** Порты слоя хранения (ADR-096): контекст, профили, настройки, роллапы. */
  storage: BudgetServicePorts;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /** Менеджер сессий: метаданные сессии — субъект правила бюджета. */
  sessionManager: SessionManager;
}

/**
 * Собрать владельца, контекст и бюджеты: резолвер локального владельца (ADR-089),
 * `ContextBuilder`, метрику отказов приёма, один оценщик и одну службу бюджета на
 * процесс (ADR-157) и шов принуждения hard-лимита.
 *
 * Порядок — как в прежнем блоке `deps.ts`: резолвер → контекст → метрика →
 * оценщик → служба → шов. `localOwnerResolver` возвращается наружу: его же
 * получают каталог провайдеров, WS-подписка и объект зависимостей `deps.ts`.
 * `contextBuilder`, `budgetService` и `budgetAdmission` отдаются потребителям
 * (`deps.ts`), `budgetEvaluator` и `admissionMetrics` — для полноты домена.
 */
export function createBudgetServices(input: CreateBudgetServicesInput) {
  const { config, storage, metrics, sessionManager } = input;
  const {
    contextFiles: contextConfig,
    profiles: profilesStore,
    settings: settingsStore,
    analyticsRollups,
  } = storage;
  const dataDir = config.dataDir;

  // ADR-089 (standalone): единая нормализация legacy-владельца при чтении — id
  // профиля `local` (UUID, созданный до фикса резолвера внешней идентичности)
  // трактуется как `local` (списки/доступ по id/WS-подписка). Read-only:
  // профиль не создаётся (`getProfileByUsername`), файлы сессий не перезаписываются.
  const localOwnerResolver = createLocalOwnerResolver({
    localUserId: LOCAL_USER_ID,
    resolveLocalProfileId: async () =>
      (await profilesStore.getProfileByUsername('local'))?.id ?? null,
  });
  const contextBuilder = new ContextBuilder(contextConfig, {
    profilesStore,
    projectDataDir: `${dataDir}/projects`,
    defaultLanguage: 'ru',
  });

  // ADR-157: бюджеты (лимиты по стоимости/токенам) — **один** оценщик и **одна**
  // служба на процесс. Причина одна: кеш расхода (30 с) и дельта-учёт текущих
  // ходов должны быть общими для HTTP-приёма, WS, cron/таймеров и движка —
  // иначе каждый путь считал бы расход по-своему и лимит обходился бы сменой
  // транспорта.
  //
  // Источник истины — роллапы аналитики (`analyticsRollups`, ADR-102); в
  // деградированном хранилище порт недоступен → лимит действует **fail-closed**
  // (ADR-157 §2): «нет данных» не означает «нет ограничения».
  const admissionMetrics = metrics ? createAdmissionMetrics(metrics) : undefined;
  const budgetEvaluator = new BudgetEvaluator({
    repo: analyticsRollups,
    log: (message) => warning('BUDGETS', message),
  });
  const budgetService = new BudgetService({
    evaluator: budgetEvaluator,
    settings: settingsStore,
    sessionMeta: async (sessionId) => {
      try {
        const meta = await sessionManager.getSessionMeta(sessionId);
        if (!meta) return null;
        return {
          ...(meta.ownerId ? { ownerId: meta.ownerId } : {}),
          ...(meta.userId ? { userId: meta.userId } : {}),
          ...(meta.projectId ? { projectId: meta.projectId } : {}),
        };
      } catch {
        return null;
      }
    },
    ownerRoles: async (ownerId) => (await profilesStore.loadProfile(ownerId))?.roles,
    isLocalOwner: (ownerId) => localOwnerResolver.isLocalOwner(ownerId),
    ...(admissionMetrics ? { onRejected: admissionMetrics } : {}),
  });
  /**
   * Шов принуждения hard-бюджета (ADR-157 §3). Вызывается **до** постановки
   * сообщения в очередь — HTTP, WS, cron/таймеры и фоновые уведомления идут
   * сюда, поэтому свой правило-обход в каждом транспорте не заводится.
   *
   * Bypass — восстановление и ремонт (`metadata.resumed`, recovery/retry,
   * `resume-subagent`, boot-доигрывание, turn-repair): это не новый запрос
   * человека, а доигрывание уже принятого. Иначе hard-лимит оставил бы
   * незакрытые `tool_call_id` и следующий ход получил бы 400 от провайдера
   * (ADR-155).
   */
  const budgetAdmission = async (sessionId: string, message?: Message): Promise<Error | null> => {
    try {
      if (message?.metadata?.resumed === true) return null;
      return await budgetService.admit({ sessionId });
    } catch (err) {
      // Ошибка самого шва (а не отказ) не должна запрещать ввод: лимит —
      // ограничитель, а не точка отказа инстанса.
      warning(
        'BUDGETS',
        `проверка бюджета не удалась (${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  return {
    // ADR-089: резолвер локального владельца — читают ACL каталога провайдеров,
    // WS-подписка и объект зависимостей `deps.ts`.
    localOwnerResolver,
    // ADR-070: сборка системного контекста сессии (файлы контекста — порт).
    contextBuilder,
    // ADR-094: метрика отказов приёма; `undefined` при выключенных метриках.
    admissionMetrics,
    // ADR-157: один оценщик расхода (роллапы аналитики + кеш) на процесс.
    budgetEvaluator,
    // ADR-157: служба бюджета — правила, субъект, отказ/уведомление.
    budgetService,
    // ADR-157 §3: шов принуждения hard-лимита (потребители — очередь и роуты).
    budgetAdmission,
  };
}
