// Заполнение контекстного окна сессии — единый источник для шапки и статистики.
//
// Почему хук, а не расчёт в компоненте: шапка и «Последний ответ» правой панели
// показывали разные числа (шапка брала usage **последнего** assistant-сообщения
// и при пустом `usage` падала в 0%). Здесь одни и те же правила для обоих мест,
// плюс live-значение стримящегося сообщения, чтобы во время хода числа совпадали.
//
// ADR-102/ADR-118, паритет с opencode (`contextUsage`): заполнение контекста —
// **total последнего ответа провайдера** (одного вызова), а не сумма шагов хода
// и не накопительный расход сессии. `usage.input_tokens` в Synth уже включает
// cache read/write, reasoning входит в output — отдельно их не прибавляем.
//
// Реактивность: селекторы сторов возвращают **примитивы** (число токенов,
// размер окна, флаг оценки). Мемоизация по объекту `messagesBySession`
// приводила к залипанию: объект менялся по ссылке только вместе с сессией,
// а сообщение без `usage` оставляло прежний процент.

import { useEffect, useRef } from 'react'
import { DEFAULT_CONTEXT_WINDOW } from '@itphx/synth-shared/types'

import { useNotification } from '@/hooks/useNotification'
import { useI18n } from '@/lib/i18n'
import { useContextWindowPolicy } from '@/lib/api/contextWindowSettings'
import { useChatStore, type MessageData } from '@/stores/chatStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useEnsureModelsLoaded } from '@/hooks/useEnsureModelsLoaded'
import type { ModelInfo } from '@/lib/api/synthApi'

/**
 * Фолбэк окна модели, если у модели не задан `context_window` (оценка).
 *
 * Единый источник — `@itphx/synth-shared` (subpath `/types`: браузерный бандл
 * не должен тянуть `config/loader` с `node:fs`). То же значение использует
 * оптимизатор контекста в ядре, поэтому индикатор и авто-сжатие совпадают.
 */
export { DEFAULT_CONTEXT_WINDOW }

/** Порог тоста «контекст заполняется», %. */
export const CONTEXT_WARN_PERCENT = 80

/** Порог блокирующего предупреждения над композером, %. */
export const CONTEXT_BLOCK_PERCENT = 90

/**
 * Порог **подтверждения отправки**, %.
 *
 * С этого заполнения клик «Отправить» открывает диалог с выбором
 * «Отмена / Компактизация / Всё равно отправить» — провайдер на таком
 * контексте может ответить ошибкой переполнения (409 `CONTEXT_WINDOW_EXCEEDED`).
 * Решение владельца: плашка живёт с 90 %, спрашиваем — с 95 %.
 */
export const CONTEXT_CONFIRM_PERCENT = 95

/** Минимум полей заполнения, нужных условию подтверждения отправки. */
export interface ContextConfirmUsage {
  percent: number
  /** Окно — фолбэк-оценка (у модели не задан `context_window`). */
  isEstimated: boolean
}

/**
 * Нужно ли подтверждение отправки в почти переполненный контекст.
 *
 * Окно берётся **только из каталога моделей**: если оно оценено клиентом
 * (`isEstimated`, фолбэк `DEFAULT_CONTEXT_WINDOW`) — процентам верить нельзя,
 * лишнего диалога не показываем (в работе остаётся плашка ≥ 90 %).
 */
export function shouldConfirmContextSend(usage: ContextConfirmUsage): boolean {
  if (usage.isEstimated) return false
  return usage.percent >= CONTEXT_CONFIRM_PERCENT
}

/**
 * Уровень заполнения: цвет индикатора и допустимые предупреждения.
 * `ok` < 50 ≤ `notice` < 75 ≤ `warning` < 90 ≤ `critical`.
 */
export type ContextLevel = 'ok' | 'notice' | 'warning' | 'critical'

export function contextLevel(percent: number): ContextLevel {
  if (percent >= CONTEXT_BLOCK_PERCENT) return 'critical'
  if (percent >= 75) return 'warning'
  if (percent >= 50) return 'notice'
  return 'ok'
}

/**
 * CSS-классы уровня (только токены темы, без литералов): полоса-индикатор и
 * текст процента. Один реестр для шапки и правой панели.
 */
export const CONTEXT_LEVEL_CLASSES: Record<ContextLevel, { bar: string; text: string }> = {
  ok: { bar: 'bg-status-success', text: 'text-status-success' },
  notice: { bar: 'bg-status-notice', text: 'text-status-notice' },
  warning: { bar: 'bg-status-caution', text: 'text-status-caution' },
  critical: { bar: 'bg-destructive', text: 'text-destructive' },
}

export interface ContextWindowUsage {
  /**
   * Заполнение контекста: **total** последнего ответа провайдера
   * (`usage.total_tokens`, иначе `input + output`) — как в opencode
   * (`contextUsage`). `input_tokens` в Synth уже включает cache read/write,
   * а reasoning входит в output, поэтому отдельно их НЕ прибавляем.
   */
  inputTokens: number
  /** Окно модели сессии (или фолбэк-оценка). */
  windowTokens: number
  /** Заполнение, % (0..100). */
  percent: number
  /** Окно — фолбэк-оценка: у модели не задан `context_window`. */
  isEstimated: boolean
  level: ContextLevel
  /**
   * Данные сессии реально загружены: `percent` — не стартовый 0 до прихода
   * истории (`messagesBySession[sessionId] !== undefined`) и/или серверной
   * оценки (`contextUsageBySession`). До загрузки любое значение процента —
   * «ещё не наблюдение»: тост на 80% не должен считать стартовый 0 переходом.
   */
  ready: boolean
}

/** Модель сессии: явная настройка сессии, иначе выбранная модель инстанса. */
function findModelId(
  sessions: ReadonlyArray<{ id: string; settings?: unknown }>,
  sessionId: string | undefined,
  selectedModelName: string | null,
): string | undefined {
  if (!sessionId) return selectedModelName ?? undefined
  const session = sessions.find((s) => s.id === sessionId)
  const model = (session?.settings as Record<string, unknown> | undefined)?.model
  if (typeof model === 'string' && model !== '') return model
  return selectedModelName ?? undefined
}

/**
 * Пара «модель/провайдер» **модели агента** сессии (`agent_model` DTO).
 *
 * Пара агента авторитетна: движок перекрывает ею настройки сессии, поэтому
 * эффективная модель и фильтр применимости замера — по ней.
 */
function findAgentModelPair(
  sessions: ReadonlyArray<{ id: string; agent_model?: unknown }>,
  sessionId: string | undefined,
): { model?: string; provider?: string } {
  if (!sessionId) return {}
  const raw = sessions.find((s) => s.id === sessionId)?.agent_model as
    | { provider?: unknown; model?: unknown }
    | null
    | undefined
  const model = typeof raw?.model === 'string' && raw.model.trim() !== '' ? raw.model.trim() : undefined
  const provider = typeof raw?.provider === 'string' && raw.provider.trim() !== ''
    ? raw.provider.trim()
    : undefined
  return { model, provider }
}

/**
 * Пара «модель/провайдер» **из настроек сессии** (без глобального выбора).
 *
 * Нужна проверке применимости клиентского замера: `usage` сообщения снят на
 * конкретной модели, и у другой модели окно другое.
 */
function findSessionModelPair(
  sessions: ReadonlyArray<{ id: string; settings?: unknown }>,
  sessionId: string | undefined,
): { model?: string; provider?: string } {
  if (!sessionId) return {}
  const settings = sessions.find((s) => s.id === sessionId)?.settings as
    | Record<string, unknown>
    | undefined
  const model = typeof settings?.model === 'string' && settings.model !== '' ? settings.model : undefined
  const provider = typeof settings?.provider === 'string' && settings.provider !== ''
    ? settings.provider
    : undefined
  return { model, provider }
}

/**
 * Total токенов usage сообщения: `total_tokens`, иначе `input + output`.
 *
 * ADR-102/ADR-118 + opencode `contextUsage`: контекст показывает **total
 * последнего ответа провайдера** (одного вызова), а не сумму хода. В Synth
 * `input_tokens` уже нормализован и включает cache read/write
 * (`providers/anthropic.ts`/`providers/openai.ts`), reasoning входит в
 * output — поэтому cache/reasoning отдельно НЕ прибавляются (двойной счёт).
 */
function usageTotalTokens(usage: MessageData['usage']): number {
  if (!usage) return 0
  const total = usage.total_tokens
  if (typeof total === 'number' && total > 0) return total
  return (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
}

/**
 * ADR-119: сообщение резюме/сжатия — **не** источник контекстного usage.
 *
 * Признаки: роль `summary`, агентская роль `summary` (шаг сжатия) или
 * `metadata.type === 'auto_summary'` (сохранённое резюме). Их `usage` —
 * расход **вызова сжатия** (весь транскрипт на входе), а не занятость
 * окна: такой шаг не должен раздувать индикатор.
 */
function isSummaryMessage(message: MessageData): boolean {
  if (message.role === 'summary') return true
  if (message.agent_role === 'summary') return true
  return message.metadata?.type === 'auto_summary'
}

/**
 * Индекс последнего резюме в ленте (паритет с core, ADR-119 M2).
 *
 * Замеры assistant-сообщений **до** последнего резюме неактуальны (они
 * покрыты резюме) — поэтому в оценке контекста их usage не используется.
 */
function lastSummaryIndex(messages: MessageData[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isSummaryMessage(messages[i]!)) return i
  }
  return -1
}

/**
 * Total токенов последнего assistant-сообщения **с usage**.
 * Сообщения без `usage` (фоллбек ошибки, служебные) и отключённые/скрытые
 * пропускаются — иначе индикатор обнулялся в конце такого хода.
 *
 * `sessionModel`/`sessionProvider` — текущие настройки сессии: замер
 * сообщения, снятого **другой** моделью/провайдером, неприменим (окно у новой
 * модели другое — после смены модели на 1M замер старой модели показывал бы
 * «контекст переполнен»). Такой замер пропускается: источником занятости
 * становится серверная оценка `context_usage` (ADR-119). Параметр не задан
 * (или не задан у сообщения) — поведение прежнее.
 *
 * Считается **по последнему ответу**, а не по сумме загруженных сообщений:
 * при постраничной истории (пагинация `GET /sessions/:id/messages`) лента может
 * быть неполной, а контекстное окно определяется последним вызовом провайдера —
 * число остаётся верным независимо от того, сколько страниц загружено.
 */
export function lastAssistantContextTokens(
  messages: MessageData[] | undefined,
  sessionModel?: string,
  sessionProvider?: string,
): number {
  if (!messages) return 0
  const summaryIdx = lastSummaryIndex(messages)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'assistant' || message.disabled || message.hidden) continue
    // Шаг сжатия: его usage — расход вызова сжатия, не занятость окна.
    if (isSummaryMessage(message)) continue
    // M2: измерение до последнего резюме неактуально (сообщение покрыто
    // резюме) — оценку даёт сервер, а не этот замер.
    if (summaryIdx >= 0 && i <= summaryIdx) continue
    // Замер чужой модели неприменим: окно другой модели — другое значение.
    if (sessionModel && message.model && message.model !== sessionModel) continue
    if (sessionProvider && message.provider && message.provider !== sessionProvider) continue
    const tokens = usageTotalTokens(message.usage)
    if (tokens > 0) return tokens
  }
  return 0
}

/** Total токенов usage стримящегося сообщения (live-значение текущего хода). */
export function streamingContextTokens(messages: MessageData[] | undefined): number {
  if (!messages) return 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.status !== 'streaming') continue
    // Служебный шаг сжатия — не источник контекстного usage.
    if (isSummaryMessage(message)) continue
    const tokens = usageTotalTokens(message.usage)
    return tokens > 0 ? tokens : 0
  }
  return 0
}

/**
 * Окно модели из каталога: `id` или `name` модели (окно — одно и то же поле).
 *
 * Ищем в **полном** каталоге (`catalogModels`) первым: `models` — это страница
 * каталога (`applyModelGroups`), и модели сессии на ней может не быть — тогда
 * окно выглядело бы неизвестным (фолбэк 200 000) при известном каталогу
 * значении. `models` остаётся фолбэком: часть экранов грузит только страницу.
 *
 * @returns `0` — окно неизвестно (у модели нет `context_window`).
 */
function catalogWindowTokens(
  catalogModels: ReadonlyArray<ModelInfo>,
  models: ReadonlyArray<ModelInfo>,
  modelId: string | undefined,
): number {
  if (!modelId) return 0
  const pick = (list: ReadonlyArray<ModelInfo>) =>
    list.find((m) => m.id === modelId || m.name === modelId)
  const window = (pick(catalogModels) ?? pick(models))?.context_window
  return typeof window === 'number' && window > 0 ? window : 0
}

export function useContextWindowUsage(sessionId?: string): ContextWindowUsage {
  const sessions = useSessionsStore((s) => s.sessions)
  const selectedModelName = useProvidersStore((s) => s.selectedModelName)
  // Модель агента сессии (`agent_model` DTO) — авторитетная пара.
  const agentModel = useSessionsStore((s) => findAgentModelPair(s.sessions, sessionId).model)
  const agentProvider = useSessionsStore((s) => findAgentModelPair(s.sessions, sessionId).provider)
  const modelId = agentModel ?? findModelId(sessions, sessionId, selectedModelName)
  // Настройки модели/провайдера самой сессии — фильтр применимости замера.
  const sessionModel = useSessionsStore((s) => findSessionModelPair(s.sessions, sessionId).model)
  const sessionProvider = useSessionsStore((s) => findSessionModelPair(s.sessions, sessionId).provider)
  // Эффективная пара: модель агента перекрывает настройки сессии.
  const effectiveModel = agentModel ?? sessionModel
  const effectiveProvider = agentProvider ?? sessionProvider

  // Каталог моделей постраничный: модель сессии может быть не на загруженной
  // странице — догружаем её, иначе окно контекста неизвестно (оценка).
  useEnsureModelsLoaded([modelId])

  const catalogWindow = useProvidersStore((s) =>
    catalogWindowTokens(s.catalogModels ?? [], s.models, modelId),
  )
  const catalogLoaded = useProvidersStore((s) => s.catalogLoaded)
  const loadCatalogModels = useProvidersStore((s) => s.loadCatalogModels)

  // Два примитивных селектора: изменение числа перерисовывает компонент,
  // изменение не относящихся к делу сообщений — нет.
  const lastTokens = useChatStore((s) =>
    lastAssistantContextTokens(sessionId ? s.messagesBySession[sessionId] : undefined, effectiveModel, effectiveProvider),
  )
  /**
   * Прежнее поведение — замер без учёта модели.
   *
   * Нужно только как фолбэк: серверной оценки (`context_usage`) может не быть
   * (деталь сессии не перечитывалась) — тогда не ломаем индикатор и
   * показываем то же, что и раньше.
   */
  const lastTokensAny = useChatStore((s) =>
    lastAssistantContextTokens(sessionId ? s.messagesBySession[sessionId] : undefined),
  )
  const liveTokens = useChatStore((s) =>
    streamingContextTokens(sessionId ? s.messagesBySession[sessionId] : undefined),
  )
  /**
   * ADR-119: **серверная** оценка занятости контекста (деталь-DTO сессии
   * `context_usage` + событие `context.summarization_applied`) — источник
   * истины, когда свежего клиентского замера нет.
   */
  const serverUsage = useChatStore((s) =>
    sessionId ? s.contextUsageBySession[sessionId] : undefined,
  )
  /**
   * История сессии загружена (пустой массив `[]` — это тоже «загружено»:
   * `applyHistoryPage` кладёт ключ; до ответа `GET /sessions/:id/messages`
   * ключа нет). Примитивный селектор — не перерисовывает на каждую правку
   * сообщений.
   */
  const messagesLoaded = useChatStore((s) =>
    sessionId ? s.messagesBySession[sessionId] !== undefined : false,
  )
  /**
   * Readiness для потребителей процента (в частности тоста на 80%): до загрузки
   * истории/серверной оценки `percent` — стартовый 0, а не наблюдение.
   */
  const ready = !!sessionId && (messagesLoaded || !!serverUsage)

  const serverTokens = serverUsage?.tokens ?? 0
  /**
   * Выбор источника занятости:
   * - `lastTokens > 0` — свежий клиентский замер (последний assistant **после**
   *   последнего резюме, снятый **текущей** моделью): он растёт по ходам, поэтому
   *   важнее серверного;
   * - `lastTokens === 0` — применимого замера нет (сразу после сжатия, при
   *   открытии сессии, либо все замеры сняты другой моделью — после смены
   *   модели) → берём серверную оценку (она уже посчитана с учётом
   *   компактизации и текущей модели).
   */
  const useServerUsage = !!serverUsage && lastTokens === 0
  /**
   * Клиентский замер для показа: применимый к текущей модели, иначе (серверной
   * оценки нет) — прежнее поведение без фильтра по модели.
   */
  const clientTokens = lastTokens > 0 ? lastTokens : lastTokensAny

  const inputTokens = useServerUsage
    ? Math.max(serverTokens, liveTokens)
    : Math.max(clientTokens, liveTokens)
  /**
   * Окно контекста. Приоритет:
   * 1. сервер говорит «окно известно» (`!estimated`) — берём его: оно посчитано
   *    тем же `getContextWindow`, что и счётчик токенов;
   * 2. сервер отдал оценку (или `context_usage` ещё нет), а каталог окно знает —
   *    берём **каталог**: кэш записи сессии мог сохранить «оценку» (`contextWindow: 0`)
   *    в тот момент, когда модель была неизвестна/не на загруженной странице, и
   *    сам не восстанавливается — иначе индикатор навсегда показывал бы 200 000
   *    при реальном 1 000 000 (лечил только повторный выбор модели);
   * 3. окно неизвестно и там и там — прежний фолбэк `DEFAULT_CONTEXT_WINDOW`.
   */
  const serverWindowEstimated = serverUsage?.estimated === true
  const serverWindowKnown = !!serverUsage && !serverWindowEstimated
  /**
   * Модель задана агентом: серверный `context_usage` мог быть посчитан по
   * старой модели сессии (окно другое) — окно каталога модели агента главнее.
   */
  const agentWindowKnown = !!agentModel && catalogWindow > 0
  const windowTokens = agentWindowKnown
    ? catalogWindow
    : serverWindowKnown
      ? serverUsage.limit
      : catalogWindow > 0
        ? catalogWindow
        : (serverUsage?.limit ?? DEFAULT_CONTEXT_WINDOW)
  const isEstimated = agentWindowKnown ? false : serverWindowKnown ? false : catalogWindow <= 0
  const percent = windowTokens > 0
    ? Math.min(100, Math.max(0, Math.round((inputTokens / windowTokens) * 100)))
    : 0

  /**
   * Оценённое сервером окно — признак того, что кэш записи сессии писался, когда
   * каталог окна ещё не знал. Догружаем **полный** каталог один раз
   * (`loadCatalogModels` идемпотентен): иначе окно после перезагрузки страницы
   * бралось бы из урезанной страницы и снова оказалось бы 200 000.
   */
  useEffect(() => {
    if (!serverWindowEstimated || catalogLoaded) return
    void loadCatalogModels()
  }, [serverWindowEstimated, catalogLoaded, loadCatalogModels])

  return {
    inputTokens,
    windowTokens,
    percent,
    isEstimated,
    level: contextLevel(percent),
    ready,
  }
}

/** Ключи, по которым тост уже показан (страховка, если sessionStorage недоступен). */
const warnedKeys = new Set<string>()

/** Ключ дедупликации переживает перезагрузку вкладки (sessionStorage). */
function warningKey(sessionId: string, percent: number): string {
  return `ctx-warn:${sessionId}:${percent}`
}

function readWarningFlag(key: string): boolean {
  try {
    return window.sessionStorage.getItem(key) !== null
  } catch {
    return false
  }
}

function writeWarningFlag(key: string): void {
  try {
    window.sessionStorage.setItem(key, '1')
  } catch {
    // storage недоступен (приватный режим/политика) — держит `warnedKeys`.
  }
}

/**
 * Тост «контекст заполняется» при достижении порога 80%.
 *
 * Readiness-гейт (`ready`): до загрузки данных сессии (`percent` — стартовый 0
 * до прихода истории/серверной оценки) эффект ничего не делает — не фиксирует
 * `prev` и не трогает ключ дедупликации. Иначе монтаж вкладки (`percent = 0`) →
 * загрузка истории (`percent = 93`) выглядел бы «переходом <80 → ≥80» на каждом
 * открытии/переключении сессии, а снятый на нуле ключ давал бы тост заново при
 * каждом входе, хотя контекст не рос.
 *
 * После загрузки реального значения:
 * - первое наблюдение ≥80 — триггер: при открытии сессии с полным контекстом
 *   тост показывается (решение владельца);
 * - переход <80 → ≥80 при росте в открытой активной вкладке — тост;
 * - падение ниже порога (компактизация) — разоружаем и снимаем ключ: следующий
 *   реальный рост предупреждает снова;
 * - неактивная вкладка (`active: false`) не тостит: у неактивной сессии свой
 *   баннер в шапке/вкладке, глобальный тост без названия сессии сбивает с толку;
 * - дедупликация: один тост на сессию в пределах эпизода ≥80% (ключ в
 *   sessionStorage + модульный набор; пишется при тосте и НЕ сбрасывается
 *   не-загруженным нулём);
 * - тост несёт `sessionId`: `ToastContent` показывает id сессии, поэтому
 *   предупреждение атрибутировано, а не безымянно-глобально;
 * - политика `off` выключает предупреждение целиком; порог `enforce` не меняет
 *   текста (сервер ужесточает ход сам).
 */
export function useContextWindowWarning(
  sessionId: string | undefined,
  percent: number,
  active?: boolean,
  ready = true,
): void {
  const { notify } = useNotification()
  const { t } = useI18n()
  const policy = useContextWindowPolicy()
  const prevPercentRef = useRef<number | null>(null)

  useEffect(() => {
    if (!sessionId || policy === 'off') return
    // Данные сессии ещё не загружены: `percent` — стартовый 0, а не наблюдение.
    // Ничего не пишем (prev не меняется, ключ дедупликации не трогаем).
    if (!ready) return
    const key = warningKey(sessionId, CONTEXT_WARN_PERCENT)
    // Ниже порога — разоружаем: после компактизации повторный рост снова
    // предупреждает (ключ в sessionStorage тоже снимаем). Наблюдение
    // сохраняем (prev = процент ниже порога), чтобы следующий рендер ≥80
    // был настоящим переходом.
    if (percent < CONTEXT_WARN_PERCENT) {
      prevPercentRef.current = percent
      try {
        window.sessionStorage.removeItem(key)
      } catch {
        // storage недоступен — модульный набор переживёт.
      }
      warnedKeys.delete(key)
      return
    }
    // Первое реальное наблюдение ≥80 (prev === null) — триггер: сессия уже
    // полная при открытии, тост показываем.
    const prev = prevPercentRef.current
    prevPercentRef.current = percent
    const crossed = prev === null || prev < CONTEXT_WARN_PERCENT
    if (!crossed) return
    // Неактивная вкладка: тост только для сессии, в которой пользователь
    // сейчас работает (иначе любая фоновая вкладка с полным контекстом
    // выстреливает глобальный тост при любом пересчёте).
    if (active === false) return
    if (warnedKeys.has(key) || readWarningFlag(key)) return
    warnedKeys.add(key)
    writeWarningFlag(key)
    notify({
      text: t('chat.context.warning80', { percent }),
      type: 'warning',
      category: 'queue',
      sessionId: sessionId!,
    })
  }, [sessionId, percent, policy, active, ready, notify, t])
}

/** Сброс дедупликации тостов — только для тестов. */
export function resetContextWindowWarningState(): void {
  warnedKeys.clear()
}
