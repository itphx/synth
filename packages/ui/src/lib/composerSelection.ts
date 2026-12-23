// Единый источник значений композера (модель, провайдер, агент, уровень
// размышлений, режим) — ОДНО правило для показа и для отправки.
//
// Почему так. Композер показывает и отправляет пять значений, и раньше каждое
// бралось по-своему: `mode` и `reasoningLevel` — из настроек сессии (правильно),
// а `agentRole`/`provider`/`model` — из глобальных сторов. Глобальные значения
// одни на клиент и переключаются при открытии любой вкладки, поэтому после
// перехода из дочерней сессии в основную в поле ввода оставался агент и модель
// предыдущей сессии; отправка в этом окне уходила «не тому» агенту (ответ
// подписан `Фиксер`, части — атрибуцией `[лидер]`).
//
// Правило (одно на все пять значений):
//   1) **настройки сессии** — источник истины (там же значение сохраняется при
//      выборе: `PATCH /sessions/:id { settings }`);
//   2) глобальный выбор — фоллбек для сессии без настройки (новая, пустая,
//      ещё не загруженная в список);
//   3) агент по умолчанию — последний фоллбек для `agentRole`.
//
// Показ и отправка обязаны идти **через эту функцию** — иначе они разойдутся
// (что и случилось: показанное значение было глобальным, отправленное — тоже,
// но сессия ждала другое).

import { useMemo } from 'react'
import { useAgentsStore } from '@/stores/agentsStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import type { SessionMode } from '@itphx/synth-shared/types'

/** Значения композера, которые видны и уходят в запрос. */
export interface ComposerSelection {
  /** Агент, которому уйдёт сообщение. */
  agentRole?: string
  /** Провайдер пары (LLM-вызов). */
  provider?: string
  /** Модель пары. */
  model?: string
  /**
   * ADR-156: id выбранной модель-группы (балансира). Задана — в чате показывается
   * имя группы, а `provider`/`model` остаются **фактическим результатом** резолва
   * (их пишет движок на границе хода).
   *
   * Глобального фоллбека нет: «глобальный выбор» — это пара, а группа существует
   * только как настройка сессии (в композере новой сессии её ещё нет).
   */
  modelGroup?: string
  /** Уровень размышлений (`default`/`none`/…). */
  reasoningLevel: string
  /** Режим сессии (plan/act/yolo). */
  mode: SessionMode
  /** Применим ли переключатель режимов к агенту сессии. */
  modeApplicable: boolean
}

/** Настройки сессии, участвующие в выборе (снимок из стора). */
export interface ComposerSessionSettings {
  agentRole?: unknown
  /**
   * Разрешённая пара модели агента сессии (`agent_model` DTO): авторитетна —
   * движок перекрывает ею настройки сессии и глобальный выбор.
   */
  agentModel?: { provider?: unknown; model?: unknown } | null
  provider?: unknown
  model?: unknown
  modelGroup?: unknown
  reasoningLevel?: unknown
  mode?: unknown
  modeApplicable?: unknown
}

/** Глобальный выбор клиента (фоллбек). */
export interface ComposerGlobalDefaults {
  agentRole?: string | null
  defaultAgentId?: string | null
  provider?: string | null
  model?: string | null
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function isSessionMode(value: unknown): value is SessionMode {
  return value === 'plan' || value === 'act' || value === 'yolo'
}

/**
 * Чистое правило выбора (без React и без сторов) — единственное место, где
 * описан приоритет. Покрыто матричным тестом.
 */
export function resolveComposerSelection(
  session: ComposerSessionSettings | null | undefined,
  global: ComposerGlobalDefaults,
): ComposerSelection {
  const s = session ?? {}
  return {
    agentRole: str(s.agentRole) ?? str(global.agentRole) ?? str(global.defaultAgentId),
    // Пара агента авторитетна: движок перекрывает ею настройки сессии.
    provider: str(s.agentModel?.provider) ?? str(s.provider) ?? str(global.provider),
    model: str(s.agentModel?.model) ?? str(s.model) ?? str(global.model),
    // Группа — только из сессии (см. `ComposerSelection.modelGroup`).
    ...(str(s.modelGroup) ? { modelGroup: str(s.modelGroup) } : {}),
    // У глобального аналога нет: уровень размышлений — свойство сессии.
    reasoningLevel: str(s.reasoningLevel) ?? 'default',
    // Режим — тоже только сессия; `act` — серверный дефолт (`session.mode`).
    mode: isSessionMode(s.mode) ? s.mode : 'act',
    modeApplicable: s.modeApplicable !== false,
  }
}

/**
 * Снимок настроек сессии из стора.
 *
 * Возвращает `null`, если сессии нет в списке (свежая/удалённая): тогда
 * действуют глобальные значения — как для «нового чата».
 */
export function composerSessionSettings(sessionId: string): ComposerSessionSettings | null {
  const session = useSessionsStore.getState().sessions.find((s) => s.id === sessionId)
  if (!session) return null
  const settings = (session.settings ?? {}) as Record<string, unknown>
  return {
    agentRole: settings.agentRole,
    agentModel: session.agent_model,
    provider: settings.provider,
    model: settings.model,
    modelGroup: settings.modelGroup,
    reasoningLevel: settings.reasoningLevel,
    mode: session.mode,
    modeApplicable: session.mode_applicable,
  }
}

/** Глобальные значения-фоллбеки (для чистой функции). */
export function composerGlobalDefaults(): ComposerGlobalDefaults {
  const agents = useAgentsStore.getState()
  const providers = useProvidersStore.getState()
  return {
    agentRole: agents.activeAgentId,
    defaultAgentId: agents.defaultAgentId,
    provider: providers.selectedProviderName,
    model: providers.selectedModelName,
  }
}

/**
 * Значения композера для сессии (для **показа** — реактивно).
 *
 * Подписки идут на значимые поля, а не на объект настроек целиком: иначе
 * каждый `session.updated` перерисовывал бы композер.
 */
export function useComposerSelection(sessionId?: string): ComposerSelection {
  const sessionAgentRole = useSessionsStore(
    (s) => (sessionId ? (s.sessions.find((x) => x.id === sessionId)?.settings as Record<string, unknown> | undefined)?.agentRole : undefined),
  )
  const sessionAgentModelProvider = useSessionsStore(
    (s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.agent_model?.provider : undefined),
  )
  const sessionAgentModelModel = useSessionsStore(
    (s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.agent_model?.model : undefined),
  )
  const sessionProvider = useSessionsStore(
    (s) => (sessionId ? (s.sessions.find((x) => x.id === sessionId)?.settings as Record<string, unknown> | undefined)?.provider : undefined),
  )
  const sessionModel = useSessionsStore(
    (s) => (sessionId ? (s.sessions.find((x) => x.id === sessionId)?.settings as Record<string, unknown> | undefined)?.model : undefined),
  )
  // ADR-156: выбранный балансир (name-в-строке селектора). Отдельная подписка —
  // чтобы смена группы не перерисовывала композер через объект настроек.
  const sessionModelGroup = useSessionsStore(
    (s) => (sessionId ? (s.sessions.find((x) => x.id === sessionId)?.settings as Record<string, unknown> | undefined)?.modelGroup : undefined),
  )
  const sessionLevel = useSessionsStore(
    (s) => (sessionId ? (s.sessions.find((x) => x.id === sessionId)?.settings as Record<string, unknown> | undefined)?.reasoningLevel : undefined),
  )
  const sessionMode = useSessionsStore(
    (s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.mode : undefined),
  )
  const modeApplicable = useSessionsStore(
    (s) => (sessionId ? s.sessions.find((x) => x.id === sessionId)?.mode_applicable : undefined),
  )
  const activeAgentId = useAgentsStore((s) => s.activeAgentId)
  const defaultAgentId = useAgentsStore((s) => s.defaultAgentId)
  const selectedProviderName = useProvidersStore((s) => s.selectedProviderName)
  const selectedModelName = useProvidersStore((s) => s.selectedModelName)

  return useMemo(
    () => resolveComposerSelection(
      {
        agentRole: sessionAgentRole,
        agentModel: { provider: sessionAgentModelProvider, model: sessionAgentModelModel },
        provider: sessionProvider,
        model: sessionModel,
        modelGroup: sessionModelGroup,
        reasoningLevel: sessionLevel,
        mode: sessionMode,
        modeApplicable,
      },
      {
        agentRole: activeAgentId,
        defaultAgentId,
        provider: selectedProviderName,
        model: selectedModelName,
      },
    ),
    [
      sessionId,
      sessionAgentRole,
      sessionAgentModelProvider,
      sessionAgentModelModel,
      sessionProvider,
      sessionModel,
      sessionModelGroup,
      sessionLevel,
      sessionMode,
      modeApplicable,
      activeAgentId,
      defaultAgentId,
      selectedProviderName,
      selectedModelName,
    ],
  )
}
