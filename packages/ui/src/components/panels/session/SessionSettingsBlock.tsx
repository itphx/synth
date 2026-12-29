import type { Dispatch, SetStateAction } from 'react'
import type { ModelInfo, ProjectData, ProviderInfo, SessionData } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { ModelSelector } from '@/components/chat/ModelSelector'
import { ModelPairSelect, SliderField } from '@/components/ui/settings'
import { PanelField, PanelInput, PanelSelect } from '@/components/ui/PanelControls'
import { Toggle } from '@/components/ui/Toggle'
import { PanelBlock } from '@/components/panels/PanelSection'
import { SettingGroup } from '@/components/panels/session/SettingGroup'
import { SessionExecutorProfileField } from '@/components/panels/session/SessionExecutorProfileField'
import { SessionBrowserProfileField } from '@/components/panels/session/SessionBrowserProfileField'
import { MAX_TOKENS_LIMIT, parseMaxTokens, type SessionFormValues } from '@/components/panels/session/settingsForm'

/** Сеттер React-состояния формы вкладки «Сессия». */
type Setter<T> = Dispatch<SetStateAction<T>>

/**
 * Единый блок настроек сессии (`PanelBlock testId="session-settings"`): подразделы
 * в согласованном порядке, пояснения — в тултипах. Значения формы и их сеттеры
 * живут в `SessionSettingsTab` (там же гидратация и автосохранение) и передаются
 * сюда пропсами — разметка, порядок и `data-testid` не меняются.
 */
export interface SessionSettingsBlockProps {
  /** Сессия активной вкладки (для `ModelSelector`). */
  sessionId: string | undefined
  /** Сессия — источник текущих профилей исполнения/браузера. */
  session: SessionData
  /** Проект сессии (подписи наследования профилей). */
  project: ProjectData | null
  /** Архивная сессия — read-only: все контролы недоступны. */
  readOnly?: boolean
  /** Pending конкретного поля формы (проп `Toggle.pending`). */
  isFieldPending: (field: string) => boolean
  /** Глобальный дефолт таймаута подтверждения (подстановка при включении). */
  defaultAskTimeoutMs: number
  /** Провайдеры для селектов «провайдер — модель». */
  providers: ProviderInfo[]
  /** Полный каталог моделей для селектов «провайдер — модель». */
  models: ModelInfo[]
  askTimeoutEnabled: boolean
  setAskTimeoutEnabled: Setter<boolean>
  askTimeoutSec: string
  setAskTimeoutSec: Setter<string>
  maxTokens: string
  setMaxTokens: Setter<string>
  microFirst: boolean
  setMicroFirst: Setter<boolean>
  microConfidenceThreshold: number
  setMicroConfidenceThreshold: Setter<number>
  embeddingEnabled: boolean
  setEmbeddingEnabled: Setter<boolean>
  embedProvider: string
  setEmbedProvider: Setter<string>
  embedModel: string
  setEmbedModel: Setter<string>
  decisionFirst: boolean
  setDecisionFirst: Setter<boolean>
  routingEnabled: boolean
  setRoutingEnabled: Setter<boolean>
  routingStrategy: SessionFormValues['routingStrategy']
  setRoutingStrategy: Setter<SessionFormValues['routingStrategy']>
  routingContentCodingProvider: string
  setRoutingContentCodingProvider: Setter<string>
  routingContentCodingModel: string
  setRoutingContentCodingModel: Setter<string>
  routingContentChatProvider: string
  setRoutingContentChatProvider: Setter<string>
  routingContentChatModel: string
  setRoutingContentChatModel: Setter<string>
  routingContentResearchProvider: string
  setRoutingContentResearchProvider: Setter<string>
  routingContentResearchModel: string
  setRoutingContentResearchModel: Setter<string>
  routingEscalationEnabled: boolean
  setRoutingEscalationEnabled: Setter<boolean>
  routingEscalationFallbackProvider: string
  setRoutingEscalationFallbackProvider: Setter<string>
  routingEscalationFallbackModel: string
  setRoutingEscalationFallbackModel: Setter<string>
  routingEscalationMinLength: number
  setRoutingEscalationMinLength: Setter<number>
  routingCostEnabled: boolean
  setRoutingCostEnabled: Setter<boolean>
  routingCostCheapProvider: string
  setRoutingCostCheapProvider: Setter<string>
  routingCostCheapModel: string
  setRoutingCostCheapModel: Setter<string>
  routingCostMaxTokens: number
  setRoutingCostMaxTokens: Setter<number>
  routingSubagentEnabled: boolean
  setRoutingSubagentEnabled: Setter<boolean>
  routingSubagentModel: string
  setRoutingSubagentModel: Setter<string>
  routingSubagentProvider: string
  setRoutingSubagentProvider: Setter<string>
  debugEnabled: boolean
  setDebugEnabled: Setter<boolean>
}

export function SessionSettingsBlock({
  sessionId,
  session,
  project,
  readOnly = false,
  isFieldPending,
  defaultAskTimeoutMs,
  providers,
  models,
  askTimeoutEnabled,
  setAskTimeoutEnabled,
  askTimeoutSec,
  setAskTimeoutSec,
  maxTokens,
  setMaxTokens,
  microFirst,
  setMicroFirst,
  microConfidenceThreshold,
  setMicroConfidenceThreshold,
  embeddingEnabled,
  setEmbeddingEnabled,
  embedProvider,
  setEmbedProvider,
  embedModel,
  setEmbedModel,
  decisionFirst,
  setDecisionFirst,
  routingEnabled,
  setRoutingEnabled,
  routingStrategy,
  setRoutingStrategy,
  routingContentCodingProvider,
  setRoutingContentCodingProvider,
  routingContentCodingModel,
  setRoutingContentCodingModel,
  routingContentChatProvider,
  setRoutingContentChatProvider,
  routingContentChatModel,
  setRoutingContentChatModel,
  routingContentResearchProvider,
  setRoutingContentResearchProvider,
  routingContentResearchModel,
  setRoutingContentResearchModel,
  routingEscalationEnabled,
  setRoutingEscalationEnabled,
  routingEscalationFallbackProvider,
  setRoutingEscalationFallbackProvider,
  routingEscalationFallbackModel,
  setRoutingEscalationFallbackModel,
  routingEscalationMinLength,
  setRoutingEscalationMinLength,
  routingCostEnabled,
  setRoutingCostEnabled,
  routingCostCheapProvider,
  setRoutingCostCheapProvider,
  routingCostCheapModel,
  setRoutingCostCheapModel,
  routingCostMaxTokens,
  setRoutingCostMaxTokens,
  routingSubagentEnabled,
  setRoutingSubagentEnabled,
  routingSubagentModel,
  setRoutingSubagentModel,
  routingSubagentProvider,
  setRoutingSubagentProvider,
  debugEnabled,
  setDebugEnabled,
}: SessionSettingsBlockProps) {
  const { t } = useI18n()

  // Невалидный ввод лимита ответа не сохраняется и помечается для доступности.
  const maxTokensInvalid = parseMaxTokens(maxTokens) === null

  /** Пара для `ModelSelector`: пустая половина пары — «не задано» (`null`). */
  const pairValue = (provider: string, model: string) =>
    provider || model ? { provider, model } : null

  return (
    <PanelBlock testId="session-settings">
      <div className="space-y-2">
        <SettingGroup title={t('sessionSettings.providerModel')} testId="session-settings-group-provider-model">
          <ModelSelector sessionId={sessionId} alwaysShowLabel disabled={readOnly} />
        </SettingGroup>

        {/* PROP-135 Ф6b: профиль исполнения сессии (пусто — наследовать). */}
        <SettingGroup title={t('sessionSettings.executor.title')} testId="session-settings-group-execution">
          <SessionExecutorProfileField session={session} project={project} readOnly={readOnly} />
          {/* PROP-135 (браузерный контур): второй блок «Браузер». */}
          <SessionBrowserProfileField session={session} project={project} readOnly={readOnly} />
        </SettingGroup>

        {/* Таймаут подтверждения (ask) */}
        <SettingGroup title={t('sessionSettings.askTimeout')} testId="session-settings-group-ask-timeout">
          <label className="flex items-center gap-3 cursor-pointer">
            <Toggle
              enabled={askTimeoutEnabled}
              onToggle={() => {
                if (!askTimeoutEnabled && (Number(askTimeoutSec) || 0) <= 0) {
                  // 0 = «без таймаута»: при включении подставляем глобальный дефолт,
                  // иначе «включено с 0 секунд» эквивалентно выключенному состоянию.
                  setAskTimeoutSec(String(Math.round(defaultAskTimeoutMs / 1000) || 30))
                }
                setAskTimeoutEnabled(!askTimeoutEnabled)
              }}
              pending={isFieldPending('askTimeoutEnabled')}
              disabled={readOnly}
            />
            <span className="text-xs text-foreground">
              {askTimeoutEnabled ? t('sessionSettings.askTimeoutEnabled') : t('sessionSettings.askTimeoutDisabled')}
            </span>
          </label>
          {askTimeoutEnabled && (
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-foreground">{t('sessionSettings.askTimeoutSeconds')}</span>
              <PanelInput
                type="number"
                min={0}
                disabled={readOnly}
                value={askTimeoutSec}
                onChange={(e) => setAskTimeoutSec(e.target.value)}
                aria-label={t('sessionSettings.askTimeoutSeconds')}
                className="w-24 shrink-0 text-right"
              />
            </div>
          )}
        </SettingGroup>

        {/* Лимит ответа (`max_tokens`): 0 = авто (каталог модели → llm.maxTokens) */}
        <SettingGroup
          title={t('sessionSettings.maxTokens')}
          tooltip={t('sessionSettings.maxTokensHint')}
          testId="session-settings-group-max-tokens"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs text-foreground">{t('sessionSettings.maxTokensLabel')}</span>
            <PanelInput
              data-testid="session-max-tokens"
              type="number"
              min={0}
              max={MAX_TOKENS_LIMIT}
              step={1}
              placeholder="0"
              disabled={readOnly}
              value={maxTokens}
              onChange={(e) => setMaxTokens(e.target.value)}
              aria-label={t('sessionSettings.maxTokens')}
              aria-invalid={maxTokensInvalid || undefined}
              className={`w-24 shrink-0 text-right ${maxTokensInvalid ? 'border-destructive' : ''}`}
            />
          </div>
        </SettingGroup>

        {/* Быстрые ответы */}
        <SettingGroup
          title={t('sessionSettings.micro.title')}
          tooltip={t('sessionSettings.micro.tooltip')}
          testId="session-settings-group-micro"
        >
          <label className="flex items-center gap-3 cursor-pointer">
            <Toggle enabled={microFirst} onToggle={() => setMicroFirst(!microFirst)} pending={isFieldPending('microFirst')} disabled={readOnly} />
            <span className="text-xs text-foreground">
              {microFirst ? t('common.enabled') : t('common.disabled')}
            </span>
          </label>
          {microFirst && (
            <SliderField
              label={t('sessionSettings.micro.confidence')}
              min={0.5}
              max={1}
              step={0.05}
              value={microConfidenceThreshold}
              disabled={readOnly}
              onValueChange={setMicroConfidenceThreshold}
              formatValue={(value) => value.toFixed(2)}
            />
          )}

          {/* Embedding */}
          {microFirst && (
            <SettingGroup
              title={t('sessionSettings.micro.embedding')}
              tooltip={t('sessionSettings.micro.embeddingHint')}
              testId="session-settings-group-embedding"
              nested
            >
              <label className="flex items-center gap-3 cursor-pointer">
                <Toggle enabled={embeddingEnabled} onToggle={() => setEmbeddingEnabled(!embeddingEnabled)} pending={isFieldPending('embeddingEnabled')} disabled={readOnly} />
                <span className="text-xs text-foreground">
                  {embeddingEnabled ? t('common.enabled') : t('common.disabled')}
                </span>
              </label>
              {embeddingEnabled && (
                <div>
                  <ModelPairSelect
                    variant="compact"
                    filterOptions
                    label={t('sessionSettings.micro.embeddingModel')}
                    provider={embedProvider}
                    model={embedModel}
                    providers={providers}
                    models={models}
                    providerLabel={t('settings.microFirst.provider')}
                    modelLabel={t('settings.microFirst.model')}
                    disabled={readOnly}
                    onProviderChange={setEmbedProvider}
                    onModelChange={setEmbedModel}
                  />
                </div>
              )}
            </SettingGroup>
          )}

          {/* Decision-уровень (ADR-084) */}
          {microFirst && (
            <SettingGroup
              title={t('sessionSettings.micro.decision')}
              tooltip={t('sessionSettings.micro.decisionHint')}
              testId="session-settings-group-decision"
              nested
            >
              <label
                data-testid="session-decision-first"
                className="flex items-center gap-3 cursor-pointer"
              >
                <Toggle
                  enabled={decisionFirst}
                  onToggle={() => setDecisionFirst(!decisionFirst)}
                  pending={isFieldPending('decisionFirst')}
                  disabled={readOnly}
                />
                <span className="text-xs text-foreground">
                  {decisionFirst ? t('common.enabled') : t('common.disabled')}
                </span>
              </label>
            </SettingGroup>
          )}
        </SettingGroup>

        {/* Маршрутизация */}
        <SettingGroup
          title={t('routing.title')}
          tooltip={t('sessionSettings.routing.tooltip')}
          testId="session-settings-group-routing"
        >
          <div className="space-y-3">
            {/* Вкл/Выкл */}
            <label className="flex items-center gap-3 cursor-pointer">
              <Toggle enabled={routingEnabled} onToggle={() => setRoutingEnabled(!routingEnabled)} pending={isFieldPending('routingEnabled')} disabled={readOnly} />
              <span className="text-xs text-foreground">
                {routingEnabled ? t('common.enabled') : t('common.disabled')}
              </span>
            </label>

            {routingEnabled && (
              <>
                {/* Стратегия */}
                <PanelField label={t('routing.strategy')}>
                  <PanelSelect
                    value={routingStrategy}
                    disabled={readOnly}
                    onChange={(value) => setRoutingStrategy(value.target.value as typeof routingStrategy)}
                    aria-label={t('routing.strategy')}
                  >
                    <option value="auto">{t('routing.strategy.auto')}</option>
                    <option value="content">{t('routing.strategy.content')}</option>
                    <option value="cost">{t('routing.strategy.cost')}</option>
                    <option value="content+cost">{t('routing.strategy.contentCost')}</option>
                  </PanelSelect>
                </PanelField>

                {/* Контентная */}
                <div className="space-y-2 pl-2 border-l-2 border-border/30">
                  <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                    {t('routing.content')}
                  </span>
                  <PanelField label={t('routing.content.coding')}>
                    <ModelSelector
                      value={pairValue(routingContentCodingProvider, routingContentCodingModel)}
                      onChange={(next) => {
                        setRoutingContentCodingProvider(next?.provider ?? '')
                        setRoutingContentCodingModel(next?.model ?? '')
                      }}
                      projectId={project?.id}
                      allowClear
                      disabled={readOnly}
                      placeholder={t('routing.modelNotSet')}
                      ariaLabel={t('routing.content.coding')}
                      testId="routing-model-coding"
                    />
                  </PanelField>
                  <PanelField label={t('routing.content.chat')}>
                    <ModelSelector
                      value={pairValue(routingContentChatProvider, routingContentChatModel)}
                      onChange={(next) => {
                        setRoutingContentChatProvider(next?.provider ?? '')
                        setRoutingContentChatModel(next?.model ?? '')
                      }}
                      projectId={project?.id}
                      allowClear
                      disabled={readOnly}
                      placeholder={t('routing.modelNotSet')}
                      ariaLabel={t('routing.content.chat')}
                      testId="routing-model-chat"
                    />
                  </PanelField>
                  <PanelField label={t('routing.content.research')}>
                    <ModelSelector
                      value={pairValue(routingContentResearchProvider, routingContentResearchModel)}
                      onChange={(next) => {
                        setRoutingContentResearchProvider(next?.provider ?? '')
                        setRoutingContentResearchModel(next?.model ?? '')
                      }}
                      projectId={project?.id}
                      allowClear
                      disabled={readOnly}
                      placeholder={t('routing.modelNotSet')}
                      ariaLabel={t('routing.content.research')}
                      testId="routing-model-research"
                    />
                  </PanelField>
                </div>

                {/* Эскалация */}
                <div className="space-y-2 pl-2 border-l-2 border-border/30">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                      {t('routing.escalation')}
                    </span>
                    <Toggle enabled={routingEscalationEnabled} onToggle={() => setRoutingEscalationEnabled(!routingEscalationEnabled)} pending={isFieldPending('routingEscalationEnabled')} disabled={readOnly} />
                  </div>
                  {routingEscalationEnabled && (
                    <>
                      <PanelField label={t('routing.escalation.fallback')}>
                        <ModelSelector
                          value={pairValue(routingEscalationFallbackProvider, routingEscalationFallbackModel)}
                          onChange={(next) => {
                            setRoutingEscalationFallbackProvider(next?.provider ?? '')
                            setRoutingEscalationFallbackModel(next?.model ?? '')
                          }}
                          projectId={project?.id}
                          allowClear
                          disabled={readOnly}
                          placeholder={t('routing.modelNotSet')}
                          ariaLabel={t('routing.escalation.fallback')}
                          testId="routing-model-escalation-fallback"
                        />
                      </PanelField>
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">{t('routing.escalation.minLength')}</span>
                        <PanelInput
                          type="number"
                          min={1}
                          disabled={readOnly}
                          value={routingEscalationMinLength}
                          onChange={(e) => setRoutingEscalationMinLength(Number(e.target.value) || 1)}
                          aria-label={t('routing.escalation.minLength')}
                          className="w-16 shrink-0 text-right"
                        />
                      </div>
                    </>
                  )}
                </div>

                {/* Стоимость */}
                <div className="space-y-2 pl-2 border-l-2 border-border/30">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                      {t('routing.cost')}
                    </span>
                    <Toggle enabled={routingCostEnabled} onToggle={() => setRoutingCostEnabled(!routingCostEnabled)} pending={isFieldPending('routingCostEnabled')} disabled={readOnly} />
                  </div>
                  {routingCostEnabled && (
                    <>
                      <PanelField label={t('routing.cost.cheap')}>
                        <ModelSelector
                          value={pairValue(routingCostCheapProvider, routingCostCheapModel)}
                          onChange={(next) => {
                            setRoutingCostCheapProvider(next?.provider ?? '')
                            setRoutingCostCheapModel(next?.model ?? '')
                          }}
                          projectId={project?.id}
                          allowClear
                          disabled={readOnly}
                          placeholder={t('routing.modelNotSet')}
                          ariaLabel={t('routing.cost.cheap')}
                          testId="routing-model-cost-cheap"
                        />
                      </PanelField>
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">{t('routing.cost.threshold')}</span>
                        <PanelInput
                          type="number"
                          min={1}
                          disabled={readOnly}
                          value={routingCostMaxTokens}
                          onChange={(e) => setRoutingCostMaxTokens(Number(e.target.value) || 1)}
                          aria-label={t('routing.cost.threshold')}
                          className="w-20 shrink-0 text-right"
                        />
                      </div>
                    </>
                  )}
                </div>

                {/* Саб-агенты */}
                <div className="space-y-2 pl-2 border-l-2 border-border/30">
                  <div className="flex items-center gap-2">
                    <span className="text-[0.625rem] text-muted-foreground/60 uppercase tracking-wide">
                      {t('routing.subagent')}
                    </span>
                    <Toggle enabled={routingSubagentEnabled} onToggle={() => setRoutingSubagentEnabled(!routingSubagentEnabled)} pending={isFieldPending('routingSubagentEnabled')} disabled={readOnly} />
                  </div>
                  {routingSubagentEnabled && (
                    <PanelField label={t('routing.subagent.model')}>
                      <ModelSelector
                        value={
                          routingSubagentProvider && routingSubagentModel
                            ? { provider: routingSubagentProvider, model: routingSubagentModel }
                            : null
                        }
                        onChange={(next) => {
                          setRoutingSubagentProvider(next?.provider ?? '')
                          setRoutingSubagentModel(next?.model ?? '')
                        }}
                        projectId={project?.id}
                        allowClear
                        disabled={readOnly}
                        placeholder={t('routing.subagent.modelAuto')}
                        ariaLabel={t('routing.subagent.model')}
                        testId="routing-model-subagent"
                      />
                    </PanelField>
                  )}
                </div>
              </>
            )}
          </div>
        </SettingGroup>

        <SettingGroup title={t('sessionSettings.debug')} testId="session-settings-group-debug">
          <label className="flex items-center gap-3 cursor-pointer">
            <Toggle enabled={debugEnabled} onToggle={() => setDebugEnabled(!debugEnabled)} pending={isFieldPending('debugEnabled')} disabled={readOnly} />
            <span className="text-xs text-foreground">{debugEnabled ? t('sessionSettings.debugOn') : t('sessionSettings.debugOff')}</span>
          </label>
        </SettingGroup>
      </div>
    </PanelBlock>
  )
}
