/**
 * Контекст сессии и бюджеты — доменный сборщик десятого шага декомпозиции
 * `app/deps.ts` (ADR-095, шаг B10).
 *
 * ## Зачем вынесено
 *
 * После шага B9 (`app/automation-services.ts`) managed-контейнер зависимостей
 * остался god-объектом: `createBackendDeps` — 2 550 строк. Десятый шаг собирает
 * в отдельный модуль **субъекта и его рамки**: как собирается системный контекст
 * сессии (ADR-070) и сколько этому субъекту разрешено потратить (ADR-157).
 * Правило, по которому эти сущности стоят рядом, одно: обе отвечают на вопрос
 * «от чьего имени и в каких рамках исполняется ход» и читают **одни и те же**
 * порты (файлы контекста, профили, настройки, роллапы аналитики). Образец —
 * одноимённый модуль core (`core/src/server/app/budget-services.ts`): та же
 * последовательность; отличие входов в том, что **резолвера локального
 * владельца в managed-контуре нет** — см. «Чего здесь нет».
 *
 * ## Что здесь
 *
 * - `contextBuilder` (`ContextBuilder`) — сборка системного контекста сессии
 *   (ADR-070): файлы контекста — порт слоя хранения (ADR-096), профили для
 *   интервью, каталог проектов `{dataDir}/projects`, язык по умолчанию `ru`;
 * - `admissionMetrics` (`createAdmissionMetrics`) — метрика отказов приёма
 *   `synth_admission_rejected_total{reason}` (ADR-094/ADR-157); при
 *   `metrics.enabled=false` (`metrics === undefined`) её нет — ровно прежнее
 *   `metrics ? … : undefined`;
 * - `budgetEvaluator` (`BudgetEvaluator`) и `budgetService` (`BudgetService`) —
 *   ADR-157: **один** оценщик и **одна** служба на процесс. Причина одна: кеш
 *   расхода (30 с) и дельта-учёт текущих ходов должны быть общими для HTTP-приёма,
 *   WS, cron/таймеров и движка — иначе каждый путь считал бы расход по-своему и
 *   лимит обходился бы сменой транспорта. Источник истины — роллапы аналитики
 *   (`analyticsRollups`, ADR-102); в деградированном хранилище порт недоступен →
 *   лимит действует **fail-closed** (ADR-157 §2): «нет данных» не означает «нет
 *   ограничения». Субъект правила — владелец сессии и её проект (ход исполняется
 *   от имени владельца, ADR-029/ADR-156); роли владельца читаются из профиля
 *   инстанса, а разграничение прав в managed-режиме делает backend (ADMIN/LEAD на
 *   чтение, ADMIN на запись) — решение о лимите остаётся общим ядром;
 * - `budgetAdmission` — шов принуждения hard-бюджета (ADR-157 §3): вызывается
 *   **до** постановки сообщения в очередь (HTTP, WS, cron/таймеры и фоновые
 *   уведомления идут сюда), поэтому своё правило-обход в каждом транспорте не
 *   заводится. Bypass — восстановление и ремонт (`metadata.resumed`,
 *   recovery/retry, `resume-subagent`, boot-доигрывание, turn-repair): это не
 *   новый запрос человека, а доигрывание уже принятого (ADR-155).
 *
 * ## Чего здесь нет
 *
 * Резолвера локального владельца (`localOwnerResolver`, ADR-089/инвариант 19): он
 * нужен **standalone**-контуру, где владелец сессии — человек (`local`), а id
 * legacy-профиля мог оказаться UUID. В managed-контуре владелец приходит из OIDC и
 * нормализация «локальный = `local`» не применяется — `isLocalOwner` здесь
 * тождественно `() => false` (так его и получает ACL каталога провайдеров, шаг
 * B4). Поэтому `budgetService` собирается **без** переопределения ролей
 * локального владельца — ровно как в прежнем блоке `deps.ts`; копировать
 * core-резолвер слепо значило бы выдать `ADMIN` несуществующему пользователю.
 * Нет объявления late-bound ссылки `budgetAdmissionRef` и её заполнения: объявление
 * живёт выше по `deps.ts`, заполнение остаётся там же сразу после вызова этого
 * сборщика (на прежнем месте). Нет потребителей шва (очередь получает геттер из
 * сборщика шага B7, роуты `/settings/budgets*` и граница шага движка — свои
 * места), нет `ContextOptimizer` (собирается ниже `deps.ts` — ему нужен каталог
 * провайдеров) и нет HTTP-роутов бюджета. Нет LLM-вызовов, сети и прямых
 * обращений к `$SYNTH_DATA_DIR` в обход портов (ADR-096): файлы контекста,
 * профили, настройки и роллапы приходят из контекста хранения.
 *
 * ## Late-bound
 *
 * Ничего: возвращаемая функция `budgetAdmission` наружу — обычное значение, а
 * ссылка очереди (`budgetAdmissionRef`) заполняется в `deps.ts` после вызова.
 * Потребители внутри модуля собраны по порядку: контекст → метрика → оценщик →
 * служба → шов.
 *
 * Дефолты (`metrics ? … : undefined`, язык `ru`, `{dataDir}/projects`), проверки
 * (bypass `metadata.resumed`, ошибка шва не запрещает ввод) и комментарии —
 * прежние: поведение не меняется (ADR-095). Дословность переноса проверена
 * построчным `diff` вырезанных диапазонов `deps.ts`; единственные отличия —
 * подстановки портов вместо замыканий (`storageContext.*` → локальные имена) и
 * то, что `ContextBuilder` теперь собирается в этом же сборщике (на ~330 строк
 * раньше по файлу): конструктор — чистый (сохраняет ссылки на порты и опции),
 * побочных эффектов и зависимостей от порядка нет.
 */
import type { Message } from '@itphx/synth-shared';
import type { MetricsRegistry, SessionManager, StorageContext } from '@itphx/synth-core';
import { BudgetEvaluator, BudgetService, ContextBuilder, createAdmissionMetrics } from '@itphx/synth-core';

/**
 * Порты хранения, нужные контексту и бюджетам (остальные не трогаем): файлы
 * контекста, профили (роли владельца), настройки (правила лимитов) и роллапы
 * аналитики (источник расхода, ADR-102).
 */
type BudgetServicePorts = Pick<StorageContext, 'contextFiles' | 'profiles' | 'settings' | 'analyticsRollups'>;

/** Зависимости сборки контекста и бюджетов (`deps.ts` — композиционный корень). */
export interface CreateBudgetServicesInput {
  /** Каталог данных инстанса: каталог проектов для сборки контекста. */
  dataDir: string;
  /** Порты слоя хранения (ADR-096): контекст, профили, настройки, роллапы. */
  storage: BudgetServicePorts;
  /** Реестр метрик (ADR-094): `undefined` при `metrics.enabled=false`. */
  metrics: MetricsRegistry | undefined;
  /** Менеджер сессий: метаданные сессии — субъект правила бюджета. */
  sessionManager: SessionManager;
}

/**
 * Результат сборки контекста и бюджетов. Тип объявлен явно (а не выведен):
 * выведенный тянет за собой тип метрик из `dist`-пути core, который TS не может
 * назвать в декларации пакета (TS2742). `admissionMetrics` — ровно тип сборщика
 * core, повторно он здесь не объявляется.
 */
export interface BudgetServices {
  /** ADR-070: сборка системного контекста сессии. */
  contextBuilder: ContextBuilder;
  /** ADR-094: метрика отказов приёма; `undefined` при выключенных метриках. */
  admissionMetrics: ReturnType<typeof createAdmissionMetrics> | undefined;
  /** ADR-157: один оценщик расхода на процесс. */
  budgetEvaluator: BudgetEvaluator;
  /** ADR-157: служба бюджета — правила, субъект, отказ/уведомление. */
  budgetService: BudgetService;
  /** ADR-157 §3: шов принуждения hard-лимита; `null` — ввод разрешён. */
  budgetAdmission: (sessionId: string, message?: Message) => Promise<Error | null>;
}

/**
 * Собрать контекст сессии и бюджеты: `ContextBuilder`, метрику отказов приёма,
 * один оценщик и одну службу бюджета на процесс (ADR-157) и шов принуждения
 * hard-лимита.
 *
 * `contextBuilder`, `budgetService` и `budgetAdmission` отдаются потребителям
 * (`deps.ts`), `budgetEvaluator` и `admissionMetrics` — для полноты домена.
 */
export function createBudgetServices(input: CreateBudgetServicesInput): BudgetServices {
  const { dataDir, storage, metrics, sessionManager } = input;
  const {
    contextFiles: contextConfig,
    profiles: profilesStore,
    settings: settingsStore,
    analyticsRollups,
  } = storage;

  // Context builder
  const contextBuilder = new ContextBuilder(contextConfig, {
    profilesStore,
    projectDataDir: `${dataDir}/projects`,
    defaultLanguage: 'ru',
  });

  // ADR-157: бюджеты (лимиты по стоимости/токенам) — один оценщик и одна служба
  // на процесс (кеш расхода 30 с + дельта текущих ходов общие для HTTP, WS,
  // cron/таймеров и движка). В managed-режиме права разграничивает backend
  // (ADMIN/LEAD на чтение, ADMIN на запись), а решение о лимите — общее ядро.
  const admissionMetrics = metrics ? createAdmissionMetrics(metrics) : undefined;
  const budgetEvaluator = new BudgetEvaluator({
    repo: analyticsRollups,
    log: (message) => console.warn(message),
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
    ...(admissionMetrics ? { onRejected: admissionMetrics } : {}),
  });
  /**
   * ADR-157: шов hard-бюджета — до постановки в очередь (HTTP, WS, cron,
   * таймеры, фоновые уведомления). Bypass — восстановление/ремонт
   * (`metadata.resumed`): это не новый запрос человека, а доигрывание
   * принятого хода, иначе остались бы незакрытые `tool_call_id` (ADR-155).
   */
  const budgetAdmission = async (sessionId: string, message?: Message): Promise<Error | null> => {
    try {
      if (message?.metadata?.resumed === true) return null;
      return await budgetService.admit({ sessionId });
    } catch (err) {
      console.warn(
        `[budgets] проверка не удалась (${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  return {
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
