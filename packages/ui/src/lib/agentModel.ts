/**
 * Модель, заданная **агентом** сессии, — показ в композере.
 *
 * Пара `AgentDefinition.provider`/`model` авторитетна: движок перекрывает ею
 * настройки сессии, роутер и балансир (`phases/process-setup.ts`,
 * `routeProvider` — группа работает только когда ход идёт «моделью сессии»).
 * Поэтому композер обязан показывать именно её, а селектор модели — отключать:
 * иначе человек видит «модель сессии», которой ход не пойдёт.
 *
 * Правило достройки половины пары живёт **на сервере** (`agent_model` в DTO
 * сессии, резолвер — движковый `resolveAgentModelPair`); здесь только показ:
 * видимое имя из каталога и строки подсказки с причиной.
 */
import type { SessionData } from '@/lib/api/sessions'
import type { ModelInfo } from '@/lib/api/models'
import { modelHasDistinctDisplayName, modelTechnicalName, modelVisibleName } from '@/lib/modelLabel'
import type { ComposerTooltipLine } from '@/lib/composerTooltips'

/** Поле DTO сессии `agent_model` (см. `lib/api/sessions.ts`). */
export type AgentModel = NonNullable<SessionData['agent_model']>

/** Что показать в триггере композера, когда модель задана агентом. */
export interface AgentModelView {
  /** Подпись триггера: видимое имя модели агента (или объявленная половина). */
  label: string
  /**
   * Строки подсказки: причина фиксации, агент, предупреждение об отказе пары и
   * тот же состав, что у обычной модели (провайдер, имя, техническое имя,
   * окно контекста).
   */
  lines: ComposerTooltipLine[]
  /** Тот же набор строк одной строкой — для `title`. */
  text: string
  /** Запись каталога (окно контекста); нет — `null`. */
  model: ModelInfo | null
  /** Провайдер пары (для иконки триггера); нет — `null`. */
  provider: string | null
}

/** Тексты подсказки (i18n-функция вызывающего). */
export interface AgentModelTexts {
  /** «Модель задана в параметрах агента». */
  fixed: string
  /** «Агент: {name}». */
  agent: (name: string) => string
  /** «Техническое имя». */
  technical: string
  /** Подпись строки окна («Контекстное окно»). */
  contextLabel: string
  /** Предупреждение по коду отказа пары. */
  failure: (code: NonNullable<AgentModel['failure']>) => string
}

/**
 * Найти модель агента в каталоге: сначала по паре `provider`+`name`, затем (если
 * провайдер не разрешён) по имени — единственное совпадение.
 *
 * Каталог в композере грузится лениво (при первом открытии списка), поэтому до
 * первой загрузки записи может не быть — тогда подпись берётся из самой пары
 * (`model`, иначе `provider`), а не выдумывается.
 */
export function findAgentModel(
  agentModel: AgentModel,
  catalogModels: ReadonlyArray<ModelInfo>,
): ModelInfo | null {
  const model = (agentModel.model ?? '').trim()
  if (!model) return null
  const provider = (agentModel.provider ?? '').trim()
  if (provider) {
    return catalogModels.find((m) => m.provider === provider && m.name === model) ?? null
  }
  const candidates = catalogModels.filter((m) => m.name === model)
  return candidates.length === 1 ? candidates[0] : null
}

/**
 * Собрать показ модели агента: подпись и строки подсказки.
 *
 * Подсказка отвечает на вопрос «почему нельзя выбрать модель»: причина
 * (пара задана агентом), имя агента (где менять) и предупреждение, если пара
 * не разрешается (ход завершится ошибкой). Дальше — **тот же состав**, что у
 * обычного (незаблокированного) триггера (`modelTooltipLines`): провайдер,
 * видимое имя модели, техническое имя (если отличается) и размер контекстного
 * окна (если задан) — иначе у заблокированной кнопки не было бы ничего о самой
 * модели.
 */
export function buildAgentModelView(
  agentModel: AgentModel,
  agentName: string | null | undefined,
  catalogModels: ReadonlyArray<ModelInfo>,
  texts: AgentModelTexts,
): AgentModelView {
  const model = findAgentModel(agentModel, catalogModels)
  const declaredModel = (agentModel.model ?? '').trim()
  const declaredProvider = (agentModel.provider ?? '').trim()
  const providerName = model?.provider ?? declaredProvider
  const label = model
    ? modelVisibleName(model)
    : declaredModel || declaredProvider || '—'

  const lines: ComposerTooltipLine[] = [{ text: texts.fixed }]
  const name = (agentName ?? '').trim()
  if (name) lines.push({ text: texts.agent(name), muted: true })
  if (agentModel.failure) lines.push({ text: texts.failure(agentModel.failure) })

  // Сведения о модели — как у обычного триггера.
  if (providerName) lines.push({ text: providerName, muted: true })
  if (label && label !== '—') lines.push({ text: label })
  if (model && modelHasDistinctDisplayName(model)) {
    lines.push({ text: `${texts.technical}: ${modelTechnicalName(model)}`, muted: true })
  }
  const window = model?.context_window
  if (typeof window === 'number' && Number.isFinite(window) && window > 0) {
    lines.push({ text: `${texts.contextLabel}: ${window.toLocaleString()}`, muted: true })
  }

  return {
    label,
    lines,
    text: lines.map((line) => line.text).join('\n'),
    model,
    provider: providerName || null,
  }
}
