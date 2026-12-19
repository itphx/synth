import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { SessionStats } from '@itphx/synth-shared'
import { userColor } from '@/lib/utils'
import { useChatStore, selectLiveSubagentUsage } from '@/stores/chatStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useAgentsStore } from '@/stores/agentsStore'
import { useSkillsStore } from '@/stores/skillsStore'
import { useMcpStore } from '@/stores/mcpStore'
import { useProvidersStore } from '@/stores/providersStore'
import { useEnsureModelsLoaded } from '@/hooks/useEnsureModelsLoaded'
import { modelVisibleName } from '@/lib/modelLabel'
import { useUIStore } from '@/stores/useUIStore'
import { useI18n } from '@/lib/i18n'
import { useMemoryStore } from '@/stores/memoryStore'
import { synthApi } from '@/lib/api/synthApi'
import { Icon } from '@/components/icon/Icon'
import { cacheHitPct, formatCostMap, formatTokens } from '@/lib/formatStats'
import { buildUsageSegments } from '@/lib/statsSegments'
import { readMessageSubagents } from '@/lib/subagentStats'
import {
  CONTEXT_BLOCK_PERCENT,
  CONTEXT_LEVEL_CLASSES,
  useContextWindowUsage,
} from '@/hooks/useContextWindowUsage'
import type { ProjectStats, PromptInfoResponse, SessionMcpEffectiveResponse, SessionSkillsResponse, SessionMemoryResponse } from '@/lib/api/synthApi'
import { PanelBlock } from './PanelSection'
import { PanelTab } from './PanelTab'
import { MemoryProviderStatsSection } from './memory/MemoryProviderStats'
import { StatCell } from './stats/StatsBits'
import { METRIC_COLORS, addCost, addCostMap, costMapOrFallback, dash, pct, sumDefined } from './stats/statsUtils'
import { LastAnswerSection } from './stats/LastAnswerSection'
import { SessionStatsSection } from './stats/SessionStatsSection'
import { PromptCompositionSection } from './stats/PromptCompositionSection'
import { InstructionsSection } from './stats/InstructionsSection'
import { BuiltinToolsSection } from './stats/BuiltinToolsSection'
import { McpServersSection } from './stats/McpServersSection'
import { SkillsSection } from './stats/SkillsSection'
import { CommandsSection } from './stats/CommandsSection'
import { HistorySection } from './stats/HistorySection'
import { AgentsStatsSection } from './stats/AgentsStatsSection'

export const StatsTab: React.FC = () => {
  const { t, locale } = useI18n()
  const fmt = (v: number): string => v.toLocaleString(locale)
  const [projectStats, setProjectStats] = useState<ProjectStats | null>(null)
  const [promptInfo, setPromptInfo] = useState<PromptInfoResponse | null>(null)
  const [mcpEffective, setMcpEffective] = useState<SessionMcpEffectiveResponse | null>(null)
  const [skillsEffective, setSkillsEffective] = useState<SessionSkillsResponse | null>(null)
  const [sessionStats, setSessionStats] = useState<SessionStats | null>(null)
  const [memoryInfo, setMemoryInfo] = useState<SessionMemoryResponse | null>(null)

  // ADR-126 §12: счётчики вызовов из событий skill.invoked / command.invoked.
  const skillInvocationCounts = useSkillsStore((s) => s.skillInvocationCounts)
  const commandInvocationCounts = useSkillsStore((s) => s.commandInvocationCounts)
  const lastSkillInvocation = useSkillsStore((s) => s.lastSkillInvocation)
  const lastCommandInvocation = useSkillsStore((s) => s.lastCommandInvocation)

  const toolsDisabledTick = useUIStore((s) => s.toolsDisabledTick)
  // ADR-107: событие шины `memory.updated` (инвариант 27) — перечитать срез памяти.
  const memoryRevision = useMemoryStore((s) => s.revision)
  // Ревизии реестров (события шины `mcp.updated`/`skills.updated`/`agents.updated`):
  // меняют состав промпта (MCP-серверы, скиллы, доступность тулов по capabilities).
  const mcpRevision = useMcpStore((s) => s.revision)
  const skillsRevision = useSkillsStore((s) => s.revision)
  const agentsRevision = useAgentsStore((s) => s.revision)

  const activeTabId = useUIStore((s) => s.activeCenterTabId)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeTab = centerTabs.find((tab) => tab.id === activeTabId)
  const activeSessionId = activeTab?.data?.sessionId
  const messagesBySession = useChatStore((s) => s.messagesBySession)
  // Сигнал завершения хода (успех/отмена/ошибка): `turn.finished` часто
  // обновляет существующее assistant-сообщение без смены id, поэтому
  // `lastAssistantMsg?.id` не гарантирует перезапрос статистики.
  const streamFinishTick = useChatStore((s) =>
    activeSessionId ? s.streamFinishTickBySession[activeSessionId] ?? 0 : 0,
  )
  const sessions = useSessionsStore((s) => s.sessions)
  const agents = useAgentsStore((s) => s.agents)

  const activeSession = activeSessionId ? sessions.find((s) => s.id === activeSessionId) : undefined

  /**
   * Сигнатура prompt-релевантных настроек активной сессии: смена любого из
   * этих полей (`PATCH /sessions/:id` → `session.updated`) меняет состав
   * промпта и должна перечитать манифест. Несвязанные поля (например, `name`)
   * сигнатуру не меняют — лишних запросов нет.
   */
  const promptSettingsKey = useMemo(() => {
    const settings = (activeSession?.settings ?? {}) as Record<string, unknown>
    return JSON.stringify({
      toolsPolicy: settings.toolsPolicy,
      mcpPolicy: settings.mcpPolicy,
      toolsMode: settings.toolsMode,
      mcpToolSettings: settings.mcpToolSettings,
      agentRole: settings.agentRole,
      mode: activeSession?.mode,
      planMode: settings.planMode,
      planApproved: activeSession?.plan_approved,
      model: settings.model,
      provider: settings.provider,
      language: settings.language,
      systemPrompt: settings.systemPrompt,
      skills: settings.skills,
      skillsDisabled: settings.skillsDisabled,
      mcpServers: settings.mcpServers,
      mcpDisabledServers: settings.mcpDisabledServers,
      projectId: activeSession?.project_id,
    })
  }, [activeSession])

  const sessionMessages = activeSessionId ? messagesBySession[activeSessionId] || [] : []

  const lastAssistantMsg = useMemo(() => {
    for (let i = sessionMessages.length - 1; i >= 0; i--) {
      const m = sessionMessages[i]!
      if (m.role === 'assistant' && !m.disabled && !m.hidden) return m
    }
    return null
  }, [sessionMessages])

  /**
   * Последнее assistant-сообщение **с usage**: финальное сообщение хода может
   * не нести `usage` (фоллбек ошибки) — тогда разбивка «Последнего ответа»
   * берётся из предыдущего ответа, а не пропадает целиком. Тем же правилом
   * живёт индикатор в шапке (`useContextWindowUsage`).
   */
  const lastUsageMsg = useMemo(() => {
    for (let i = sessionMessages.length - 1; i >= 0; i--) {
      const m = sessionMessages[i]!
      if (m.role !== 'assistant' || m.disabled || m.hidden) continue
      if ((m.usage?.input_tokens ?? 0) > 0) return m
    }
    return null
  }, [sessionMessages])

  // ADR-118 §1/§5 (live): источник live-значений «Последнего ответа» и дельты
  // секции «Сессия» — активный ход (`turnBySession`) и «живое» сообщение хода
  // (`status: 'streaming'`). Отдельного стрима больше нет: usage/cost/model
  // кладутся в само сообщение (`stream.usage`/`step.finished`), поэтому после
  // завершения хода live-значения снимаются автоматически.
  const activeTurn = useChatStore((s) => (activeSessionId ? s.turnBySession[activeSessionId] : undefined))
  const isTurnActive = activeTurn?.status === 'streaming'
  const streamingMessage = useMemo(() => {
    for (let i = sessionMessages.length - 1; i >= 0; i--) {
      const m = sessionMessages[i]!
      if (m.status === 'streaming') return m
    }
    return null
  }, [sessionMessages])
  const hasStreamingMessage = !!streamingMessage
  const liveStreamUsage = streamingMessage?.usage ?? undefined
  const liveStreamCostUsd = typeof streamingMessage?.metadata?.cost_usd === 'number'
    ? streamingMessage.metadata.cost_usd
    : undefined
  const liveStreamCostCurrency = typeof streamingMessage?.metadata?.cost_currency === 'string'
    ? streamingMessage.metadata.cost_currency
    : undefined
  const liveStreamUsageEstimated = streamingMessage?.metadata?.usage_estimated === true
  const liveStreamModel = streamingMessage?.model ?? activeTurn?.model
  const liveStreamAgentRole = activeTurn?.agentRole ?? streamingMessage?.agent_role ?? null
  const liveSubagentRaw = useChatStore(selectLiveSubagentUsage(activeSessionId ?? ''))
  // Live-вклад — только идущие сейчас вызовы саб-агентов: запись снимается по
  // `tool_call.result` вызова и на финише хода (серверная статистика уже
  // включает эти токены — иначе задвоение и «залипшая» строка).
  const liveSubagent = isTurnActive ? liveSubagentRaw : undefined

  // Контекстное окно — из общего хука: те же числа, что в шапке (включая live
  // usage стримящегося сообщения и фолбэк-окно модели).
  const contextUsage = useContextWindowUsage(activeSessionId)
  const contextLevelClasses = CONTEXT_LEVEL_CLASSES[contextUsage.level]

  const sessionProjectId = activeSession?.project_id

  // ADR-070 §2.6 / ADR-102: «Последний ответ» — все поля блока (токены,
  // длительность/скорость, стоимость, модель, префикс оценки) берём из ОДНОГО
  // сообщения: `displayMsg`. Пока у стримящегося шага есть live usage — это он;
  // иначе — последнее assistant-сообщение с usage (финальное сообщение хода без
  // usage не должно обнулять разбивку — берём предыдущий ответ). Иначе токены и
  // метаданные показывались бы из разных сообщений («Скорость — / Длитель-
  // ность — / Стоимость —» при заполненных токенах).
  const hasLiveUsage = !!liveStreamUsage && Object.keys(liveStreamUsage).length > 0
  const fallbackUsageMsg = lastAssistantMsg?.usage ? lastAssistantMsg : lastUsageMsg
  const displayMsg = hasLiveUsage ? streamingMessage : fallbackUsageMsg
  const displayUsage = displayMsg?.usage
  // C2b: валюта стоимости последнего ответа (metadata.cost_currency; C2a).
  const displayCostUsd = typeof displayMsg?.metadata?.cost_usd === 'number'
    ? displayMsg.metadata.cost_usd
    : undefined
  const displayCostCurrency = typeof displayMsg?.metadata?.cost_currency === 'string'
    ? displayMsg.metadata.cost_currency
    : undefined
  // Оценка (`usage_estimated`) помечается `~`; точный usage оценкой не подменяется.
  const displayTokenPrefix = displayMsg?.metadata?.usage_estimated === true ? '~' : ''
  const displayModel = hasLiveUsage
    ? (liveStreamModel ?? streamingMessage?.model)
    : displayMsg?.model
  // Для TPS берём длительность **своего** вызова (`step_duration_ms`), иначе — хода.
  const displayStepDurationMs = typeof displayMsg?.metadata?.step_duration_ms === 'number'
    ? displayMsg.metadata.step_duration_ms
    : undefined
  const displaySourceDurationMs = displayStepDurationMs
    ?? (typeof displayMsg?.metadata?.duration_ms === 'number'
      ? displayMsg.metadata.duration_ms
      : undefined)
  const displayOutputTokens = displayUsage?.output_tokens
  const displayTpsRaw = displaySourceDurationMs && displaySourceDurationMs > 0 && typeof displayOutputTokens === 'number'
    ? displayOutputTokens / (displaySourceDurationMs / 1000)
    : undefined
  // Скорость показываем всегда (без «мигания»), но только того же сообщения:
  // кэш привязан к `id` сообщения — чужое значение не подсовываем.
  const lastKnownTpsRef = useRef<{ id: string; tps: number } | undefined>(undefined)
  const displayMsgId = displayMsg?.id
  if (displayMsgId && displayTpsRaw !== undefined) {
    lastKnownTpsRef.current = { id: displayMsgId, tps: displayTpsRaw }
  }
  const displayTps = displayTpsRaw
    ?? (displayMsgId && lastKnownTpsRef.current?.id === displayMsgId ? lastKnownTpsRef.current.tps : undefined)
  /**
   * Видимое имя модели ответа (`displayName`, иначе `name`).
   *
   * В сообщении хранится только техническое имя модели (без провайдера),
   * поэтому ищем по имени в каталоге; не нашли — показываем как есть (врать
   * «красивым» именем чужой модели нельзя). Точечная догрузка — один запрос на
   * модель, а не полный каталог ради подписи.
   */
  const catalogModels = useProvidersStore((s) => s.catalogModels)
  const pageModels = useProvidersStore((s) => s.models)
  useEnsureModelsLoaded([displayModel ?? null])
  const displayModelInfo = useMemo(() => {
    if (!displayModel) return null
    return catalogModels.find((m) => m.name === displayModel)
      ?? pageModels.find((m) => m.name === displayModel)
      ?? null
  }, [catalogModels, pageModels, displayModel])
  const displayModelLabel = displayModelInfo ? modelVisibleName(displayModelInfo) : displayModel
  // Пока стрим активен, длительность ответа ещё не финализирована (стримящийся
  // шаг без финализированной длительности → «—»).
  const displayDurationMs = hasLiveUsage ? undefined : displaySourceDurationMs

  // Предупреждение согласовано с блоком над композером: порог 90%.
  const isContextNearLimit = contextUsage.percent >= CONTEXT_BLOCK_PERCENT

  // ADR-070 §2.6 (live): компактная live-строка хода — тот же билдер сегментов,
  // что у live-строки ответа и у `MessageStats`.
  const liveSegments = (isTurnActive || streamingMessage)
    ? buildUsageSegments(
        {
          usage: liveStreamUsage,
          costUsd: liveStreamCostUsd,
          costCurrency: liveStreamCostCurrency,
          tokenPrefix: liveStreamUsageEstimated ? '~' : '',
        },
        t,
      )
    : []

  useEffect(() => {
    if (sessionProjectId) {
      synthApi.getProjectStats(sessionProjectId).then(setProjectStats).catch(() => {})
    } else {
      setProjectStats(null)
    }
  }, [sessionProjectId, streamFinishTick])

  // ADR-070 §2.5: состав системного промпта (read-only). Обновляем при смене
  // сессии и после каждого нового ответа (меняется promptMeta).
  useEffect(() => {
    if (!activeSessionId) {
      setPromptInfo(null)
      return
    }
    let cancelled = false
    synthApi.getSessionPrompt(activeSessionId)
      .then((info) => { if (!cancelled) setPromptInfo(info) })
      .catch(() => { if (!cancelled) setPromptInfo(null) })
    return () => { cancelled = true }
  }, [
    activeSessionId,
    lastAssistantMsg?.id,
    streamFinishTick,
    toolsDisabledTick,
    mcpRevision,
    skillsRevision,
    agentsRevision,
    promptSettingsKey,
  ])

  // ADR-071 §2.4/§2.6: эффективный MCP-скоуп сессии (включая отключённые с
  // причиной) — для таблицы «MCP» рядом с «Составом промпта». Тот же триггер.
  useEffect(() => {
    if (!activeSessionId) {
      setMcpEffective(null)
      return
    }
    let cancelled = false
    synthApi.getSessionMcpEffective(activeSessionId)
      .then((info) => { if (!cancelled) setMcpEffective(info) })
      .catch(() => { if (!cancelled) setMcpEffective(null) })
    return () => { cancelled = true }
  }, [
    activeSessionId,
    lastAssistantMsg?.id,
    streamFinishTick,
    toolsDisabledTick,
    mcpRevision,
    promptSettingsKey,
  ])

  // ADR-126 §11/§9.3: эффективный per-session скоуп скиллов для таблицы «Скиллы».
  useEffect(() => {
    if (!activeSessionId) {
      setSkillsEffective(null)
      return
    }
    let cancelled = false
    Promise.resolve()
      .then(() => synthApi.getSessionSkills(activeSessionId))
      .then((info) => { if (!cancelled) setSkillsEffective(info) })
      .catch(() => { if (!cancelled) setSkillsEffective(null) })
    return () => { cancelled = true }
  }, [
    activeSessionId,
    lastAssistantMsg?.id,
    streamFinishTick,
    toolsDisabledTick,
    skillsRevision,
    promptSettingsKey,
  ])

  // ADR-070 §2.6: статистика по агентам/авторам. Тот же триггер, что и у промпта.
  // Смена сессии — старую статистику сбрасываем сразу: до ответа запроса новой
  // сессии чужие `subagents` временно прибавлялись бы к её итогам.
  useEffect(() => {
    setSessionStats(null)
  }, [activeSessionId])

  useEffect(() => {
    if (!activeSessionId) {
      setSessionStats(null)
      return
    }
    let cancelled = false
    synthApi.getSessionStats(activeSessionId)
      .then((stats) => { if (!cancelled) setSessionStats(stats) })
      .catch(() => { if (!cancelled) setSessionStats(null) })
    return () => { cancelled = true }
  }, [activeSessionId, lastAssistantMsg?.id, streamFinishTick])

  // ADR-107 / ADR-160: срез памяти сессии (последний ход + провайдер) — для
  // компактной строки «Память в промпте» и «Статистики памяти». Ошибки тихо:
  // нет среза — блоки памяти просто не рисуются.
  useEffect(() => {
    if (!activeSessionId) {
      setMemoryInfo(null)
      return
    }
    let cancelled = false
    synthApi.getSessionMemory(activeSessionId)
      .then((info) => { if (!cancelled) setMemoryInfo(info) })
      .catch(() => { if (!cancelled) setMemoryInfo(null) })
    return () => { cancelled = true }
  }, [activeSessionId, lastAssistantMsg?.id, streamFinishTick, memoryRevision])

  // Сброс «последней известной скорости» при смене сессии (иначе из другой
  // сессии протаскивается чужое значение).
  useEffect(() => {
    lastKnownTpsRef.current = undefined
  }, [activeSessionId])

  const hasLastMsgUsage = !!displayUsage && Object.keys(displayUsage).length > 0
  const memoryLastContext = memoryInfo?.lastContext ?? null
  const hasMemoryPrompt = !!memoryLastContext?.facts || !!memoryLastContext?.recall
  const memoryProjectId = memoryInfo?.scope?.projectId ?? sessionProjectId ?? undefined
  const isRemoteMemory = (memoryProjectId ?? '').startsWith('remote:')
  // ADR-070 §2.6: блок сабагентов в «Последнем ответе» — из статистики самого
  // последнего сообщения (metadata.subagents), а не сессионной сводки: иначе он
  // висит и после ответов без сабагентов.
  const lastSubagents = readMessageSubagents(lastAssistantMsg?.metadata)
  const hasLastSubagents = !!lastSubagents && lastSubagents.sessions > 0

  // ADR-070 §2.6 (live): live-вклад саб-агентов родителя (subagent.progress).
  const liveSubUsage = liveSubagent?.usage
  const hasLiveSubagents = !!liveSubUsage
    && (liveSubUsage.input_tokens > 0 || liveSubUsage.output_tokens > 0)
  const hasLiveStream = (isTurnActive || !!streamingMessage) && (!!liveStreamUsage || !!liveStreamAgentRole)

  // ADR-070 §2.6: суммы секции «Сессия» включают сабагентов (sessionStats.subagents)
  // и live-дельту активного стрима/сабагентов. Live-значения ещё не в хранилище,
  // поэтому сложение не даёт задвоения; после завершения стрима live сбрасывается.
  const sessionSub = sessionStats?.subagents
  const liveInput = (liveStreamUsage?.input_tokens || 0) + (liveSubUsage?.input_tokens || 0)
  const liveOutput = (liveStreamUsage?.output_tokens || 0) + (liveSubUsage?.output_tokens || 0)
  const liveCacheRead = sumDefined(liveStreamUsage?.cache_read_tokens, liveSubUsage?.cache_read_tokens)
  const liveCacheWrite = sumDefined(liveStreamUsage?.cache_write_tokens, liveSubUsage?.cache_write_tokens)
  const liveReasoning = sumDefined(liveStreamUsage?.reasoning_tokens, liveSubUsage?.reasoning_tokens)

  const sessionInput = (activeSession?.input_tokens || 0) + (sessionSub?.input_tokens || 0) + liveInput
  const sessionOutput = (activeSession?.output_tokens || 0) + (sessionSub?.output_tokens || 0) + liveOutput
  const sessionCacheRead = sumDefined(
    sumDefined(activeSession?.cache_read_tokens, sessionSub?.cache_read_tokens),
    liveCacheRead,
  )
  const sessionCacheWrite = sumDefined(
    sumDefined(activeSession?.cache_write_tokens, sessionSub?.cache_write_tokens),
    liveCacheWrite,
  )
  const sessionReasoning = sumDefined(
    sumDefined(activeSession?.reasoning_tokens, sessionSub?.reasoning_tokens),
    liveReasoning,
  )
  const sessionHitPct = cacheHitPct(sessionCacheRead, sessionInput)
  const hasSessionSubagents = !!sessionSub && sessionSub.sessions > 0

  // ADR-070 §2.6 / C2b: стоимость сессии — раздельные суммы по валютам (не
  // арифметика разных валют). Серверные агенты уже включают сабагентов; live-
  // дельта текущего стрима/сабагентов добавляется в свою валюту.
  const serverSessionCostMap = useMemo(() => {
    if (!sessionStats || sessionStats.agents.length === 0) return undefined
    const map: Record<string, number> = {}
    for (const agent of sessionStats.agents) {
      const src = costMapOrFallback(agent.cost_by_currency, agent.cost_usd)
      if (!src) continue
      for (const [currency, value] of Object.entries(src)) addCost(map, value, currency)
    }
    return map
  }, [sessionStats])
  const sessionCostMap: Record<string, number> = { ...(serverSessionCostMap ?? {}) }
  addCost(sessionCostMap, liveStreamCostUsd, liveStreamCostCurrency)
  // C2b: live-сабагенты — разбивка по валютам; при её отсутствии (старые
  // данные) — одиночный costUsd/costCurrency.
  if (liveSubagent?.costByCurrency) addCostMap(sessionCostMap, liveSubagent.costByCurrency)
  else addCost(sessionCostMap, liveSubagent?.costUsd, liveSubagent?.costCurrency)

  return (
    <PanelTab>
      {(hasLastMsgUsage || hasMemoryPrompt) && (
        <LastAnswerSection
          hasLastMsgUsage={hasLastMsgUsage}
          hasMemoryPrompt={hasMemoryPrompt}
          isTurnActive={isTurnActive}
          hasStreamingMessage={hasStreamingMessage}
          liveSegments={liveSegments}
          displayModel={displayModel}
          displayModelInfo={displayModelInfo}
          displayModelLabel={displayModelLabel}
          contextUsage={contextUsage}
          contextLevelClasses={contextLevelClasses}
          isContextNearLimit={isContextNearLimit}
          displayTokenPrefix={displayTokenPrefix}
          displayUsage={displayUsage}
          displayTps={displayTps}
          displayDurationMs={displayDurationMs}
          displayCostUsd={displayCostUsd}
          displayCostCurrency={displayCostCurrency}
          memoryLastContext={memoryLastContext}
          lastSubagents={lastSubagents}
          hasLastSubagents={hasLastSubagents}
        />
      )}

      {!hasLastMsgUsage && !hasMemoryPrompt && (
        <div className="text-sm text-muted-foreground text-center py-2">
          {t('rightPanel.stats.noData')}
        </div>
      )}

      <SessionStatsSection
        sessionInput={sessionInput}
        sessionOutput={sessionOutput}
        sessionCacheRead={sessionCacheRead}
        sessionCacheWrite={sessionCacheWrite}
        sessionReasoning={sessionReasoning}
        sessionHitPct={sessionHitPct}
        sessionCostMap={sessionCostMap}
        hasSessionSubagents={hasSessionSubagents}
        sessionSub={sessionSub}
        hasLiveSubagents={hasLiveSubagents}
        liveSubUsage={liveSubUsage}
        liveSubagent={liveSubagent}
      />

      <PromptCompositionSection
        promptInfo={promptInfo}
        windowTokens={contextUsage.windowTokens}
        sessionId={activeSessionId}
      />

      {/* ADR-069 §9.3: фактически использованные файлы инструкций (из события
          `context.instructions_loaded`, а не из скана каталога). */}
      <InstructionsSection sessionId={activeSessionId} />

      {/* ADR-160: «Статистика памяти» — после «Состава промпта»; без активного
          провайдера (неактивен/отсутствует) и у remote-проекта (нет проектного
          скоупа на сервере) блока нет вовсе. */}
      {memoryInfo?.provider?.name &&
      memoryInfo.provider.active !== false &&
      !memoryInfo.provider.missing &&
      !isRemoteMemory ? (
        <MemoryProviderStatsSection
          providerName={memoryInfo.provider.name}
          projectId={memoryProjectId}
          reloadKey={streamFinishTick + memoryRevision}
        />
      ) : null}

      <BuiltinToolsSection promptInfo={promptInfo} />

      <McpServersSection mcpEffective={mcpEffective} />

      <SkillsSection skillsEffective={skillsEffective} promptInfo={promptInfo} />

      <CommandsSection
        skillInvocationCounts={skillInvocationCounts}
        commandInvocationCounts={commandInvocationCounts}
        lastSkillInvocation={lastSkillInvocation}
        lastCommandInvocation={lastCommandInvocation}
      />

      {promptInfo && <HistorySection promptInfo={promptInfo} />}

      {(hasLiveStream || hasLiveSubagents || (sessionStats && sessionStats.agents.length > 0)) && (
        <AgentsStatsSection
          sessionStats={sessionStats}
          agents={agents}
          hasLiveStream={hasLiveStream}
          hasLiveSubagents={hasLiveSubagents}
          hasLiveUsage={hasLiveUsage}
          liveStreamAgentRole={liveStreamAgentRole}
          liveStreamUsage={liveStreamUsage}
          liveSubUsage={liveSubUsage}
        />
      )}

      {sessionStats && sessionStats.users.length > 0 && (
        <PanelBlock title={t('rightPanel.stats.usersStats')}>
          <div className="overflow-x-auto">
            <table className="w-full text-[0.6875rem]">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="px-2 py-0.5 text-left font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.user')}</th>
                  <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.messages')}</th>
                  <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.inputTokens')}</th>
                  <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.outputTokens')}</th>
                  <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.colCache')}</th>
                  <th className="px-2 py-0.5 text-center font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.colCacheHit')}</th>
                  <th className="px-2 py-0.5 text-right font-medium first:pl-0 last:pr-0">{t('rightPanel.stats.cost')}</th>
                </tr>
              </thead>
              <tbody>
                {sessionStats.users.map((u) => {
                  const userName = u.display_name || u.author
                  return (
                    <tr key={u.author} className="border-t border-border/30">
                      <td className="px-2 py-0.5 text-left max-w-[8rem] first:pl-0 last:pr-0">
                        <span className="inline-flex items-center gap-1" style={{ color: userColor(userName) }}>
                          <Icon name="user-3" className="size-3 shrink-0" />
                          <span className="truncate">{userName}</span>
                        </span>
                      </td>
                      <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{u.messages}</td>
                      <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{formatTokens(u.input_tokens)}</td>
                      <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{formatTokens(u.output_tokens)}</td>
                      <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{formatTokens(u.cache_read_tokens)}</td>
                      <td className="px-2 py-0.5 text-center tabular-nums first:pl-0 last:pr-0">{pct(u.cache_hit_rate)}</td>
                      <td className="px-2 py-0.5 text-right tabular-nums first:pl-0 last:pr-0">{formatCostMap(u.cost_by_currency, u.cost_usd)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </PanelBlock>
      )}

      <PanelBlock title={t('rightPanel.stats.project')}>
        {projectStats ? (
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <StatCell icon="arrow-down" color={METRIC_COLORS.input} label={t('rightPanel.stats.inputTokens')} value={fmt(projectStats.total_input_tokens)} />
            <StatCell icon="arrow-up" color={METRIC_COLORS.output} label={t('rightPanel.stats.outputTokens')} value={fmt(projectStats.total_output_tokens)} />
            <StatCell icon="database-2" color={METRIC_COLORS.cacheRead} label={t('rightPanel.stats.cacheReadTokens')} value={dash(projectStats.total_cache_read_tokens, fmt)} />
            <StatCell icon="server" color={METRIC_COLORS.cacheWrite} label={t('rightPanel.stats.cacheWriteTokens')} value={dash(projectStats.total_cache_write_tokens, fmt)} />
            <div className="col-span-2">
              <StatCell icon="brain" color={METRIC_COLORS.reasoning} label={t('rightPanel.stats.reasoningTokens')} value={dash(projectStats.total_reasoning_tokens, fmt)} />
            </div>
          </div>
        ) : (
          <div className="text-xs text-muted-foreground italic">
            {t('rightPanel.stats.noProject')}
          </div>
        )}
      </PanelBlock>
    </PanelTab>
  )
}
