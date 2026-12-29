import { useState, useEffect, type ReactNode } from 'react'
import { useI18n } from '@/lib/i18n'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { useChatStore } from '@/stores/chatStore'
import { applyHistoryPage } from '@/stores/transportStore'
import { useNotification } from '@/hooks/useNotification'
import { usePanelSettingSave } from '@/hooks/usePanelSettingSave'
import { synthApi, type ToolsMode, type ToolsPolicy } from '@/lib/api/synthApi'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { isArchived } from '@/lib/archive'
import { Toggle } from '../ui/Toggle'
import { confirm } from '@/lib/confirm'
import { PanelField, PanelInput, PanelSelect } from '../ui/PanelControls'
import { Icon } from '../icon/Icon'
import { ArchiveReadOnlyBanner } from '@/components/ui/ArchiveReadOnlyBanner'
import { PanelBlock } from './PanelSection'
import { PanelTab } from './PanelTab'

/** Ключ pending для всей секции оптимизации контекста (сохраняется одним запросом). */
const CONTEXT_SAVE_KEY = 'context.optimization'

/**
 * Значения, изменённые в текущем обработчике: `setState` асинхронна, поэтому без
 * явного переопределения в запрос уходит предыдущее значение (лаг на одно изменение).
 */
type ContextOverrides = Partial<{
  swMode: 'messages' | 'tokens'
  swMessageLimit: number
  swTokenThreshold: number
  sumMode: 'messages' | 'tokens'
  afterN: number
  tokenThreshold: number
  sumKeepTokens: number
  compKeepTokens: number
  compThreshold: number
}>

export function ContextTab() {
  const { t } = useI18n()
  const { notify } = useNotification()
  const stickyNotesBySession = useChatStore(s => s.stickyNotesBySession)
  const setStickyNotes = useChatStore(s => s.setStickyNotes)

  const activeTabId = useUIStore((s) => s.activeCenterTabId)
  const centerTabs = useUIStore((s) => s.centerTabs)
  const activeTab = centerTabs.find((t) => t.id === activeTabId)
  const sessionId = activeTab?.data?.sessionId
  const sessions = useSessionsStore((s) => s.sessions)
  const session = sessions.find((s) => s.id === sessionId)
  const stickyNotes = sessionId ? stickyNotesBySession[sessionId] || [] : []
  const { run, isPending } = usePanelSettingSave({ sessionId })

  // ADR-071 §2.3: per-session override политик инструментов и режима их
  // предъявления ('' = следовать глобальной настройке).
  const [toolsPolicy, setToolsPolicy] = useState<ToolsPolicy | ''>('')
  const [mcpPolicy, setMcpPolicy] = useState<ToolsPolicy | ''>('')
  const [toolsMode, setToolsMode] = useState<ToolsMode | ''>('')
  // Актуальные глобальные значения — для метки наследования «Глобальная (<значение>)».
  const [globalToolsPolicy, setGlobalToolsPolicy] = useState<ToolsPolicy | null>(null)
  const [globalMcpPolicy, setGlobalMcpPolicy] = useState<ToolsPolicy | null>(null)
  const [globalToolsMode, setGlobalToolsMode] = useState<ToolsMode | null>(null)

  const [windowEnabled, setWindowEnabled] = useState(false)
  const [sumEnabled, setSumEnabled] = useState(false)
  const [compEnabled, setCompEnabled] = useState(false)
  // Ручные действия панели: одновременно выполняется только одно.
  const [pendingAction, setPendingAction] = useState<'summarization' | 'compaction' | 'clear' | null>(null)
  // PROP-154: архивная сессия — read-only (общий шов `lib/archive`); дочерняя
  // сессия саб-агента — тоже (её историей управляет родитель). Записи в сторе
  // ещё нет — считаем активной (признак архива не подтверждён).
  const archived = isArchived(session)
  const isReadOnly = session?.session_origin === 'subagent' || archived
  const [swMode, setSwMode] = useState<'messages' | 'tokens'>('messages')
  const [swMessageLimit, setSwMessageLimit] = useState(10)
  const [swTokenThreshold, setSwTokenThreshold] = useState(80)
  const [sumMode, setSumMode] = useState<'messages' | 'tokens'>('messages')
  const [afterN, setAfterN] = useState(10)
  const [tokenThreshold, setTokenThreshold] = useState(50)
  const [sumKeepTokens, setSumKeepTokens] = useState(5000)
  const [compKeepTokens, setCompKeepTokens] = useState(15000)
  const [compThreshold, setCompThreshold] = useState(85)

  useEffect(() => {
    if (!sessionId) return
    synthApi.getOptimization(sessionId)
      .then((data) => {
        // Legacy-сессия: `summarization_enabled: true` при `context_optimization:
        // 'none'` — сжатие фактически включено суммаризацией. Показываем
        // суммаризацию, иначе панель рисует «всё выключено», а движок сжимает.
        const legacySum = data.context_optimization === 'none' && data.summarization_enabled === true
        const mode = legacySum ? 'summarization' : data.context_optimization
        setWindowEnabled(mode === 'sliding_window')
        setSumEnabled(mode === 'summarization')
        setCompEnabled(mode === 'compaction')
        setSwMode((data.sliding_window_mode as 'messages' | 'tokens') || 'messages')
        setSwMessageLimit(data.sliding_window_message_limit)
        setSwTokenThreshold(data.sliding_window_token_threshold)
        setSumMode((data.summarization_trigger_mode as 'messages' | 'tokens') || 'messages')
        setAfterN(data.summarize_after_n)
        setTokenThreshold(data.summarize_token_threshold)
        setSumKeepTokens(data.summarization_keep_tokens ?? 5000)
        setCompKeepTokens(data.compaction_keep_tokens ?? 15000)
        setCompThreshold(data.compaction_token_threshold ?? 85)
      })
      .catch(() => {})
  }, [sessionId])

  // Гидратация per-session политик/режима из настроек сессии.
  useEffect(() => {
    const settings = (session?.settings ?? {}) as Record<string, unknown>
    setToolsPolicy((settings.toolsPolicy as ToolsPolicy | undefined) ?? '')
    setMcpPolicy((settings.mcpPolicy as ToolsPolicy | undefined) ?? '')
    setToolsMode((settings.toolsMode as ToolsMode | undefined) ?? '')
  }, [sessionId, session?.settings])

  // Актуальные глобальные значения — только для метки наследования.
  // Ошибка запроса не блокирует рендер: остаёмся на фоллбеке «Глобальная».
  useEffect(() => {
    synthApi.getToolsPolicyInfo().then((r) => setGlobalToolsPolicy(r.policy)).catch(() => {})
    synthApi.getMcpPolicyInfo().then((r) => setGlobalMcpPolicy(r.policy)).catch(() => {})
    synthApi.getToolsModeInfo().then((r) => setGlobalToolsMode(r.toolsMode)).catch(() => {})
  }, [])

  /** Сохранить per-session настройку инструментов (`''` — сброс override). */
  const saveToolSetting = async (
    key: 'toolsPolicy' | 'mcpPolicy' | 'toolsMode',
    value: string,
    rollback: () => void,
  ) => {
    if (!sessionId || isReadOnly) return
    await run({
      key: `tools:${key}`,
      run: () => synthApi.updateSession(sessionId, { settings: { [key]: value } }),
      onSuccess: (updated) => {
        if (updated && typeof updated === 'object') {
          useSessionsStore.getState().upsertSession(updated)
        }
      },
      onError: () => rollback(),
    })
  }

  const inheritPolicyLabel = (prefix: 'toolsPolicy' | 'mcpPolicy', value: ToolsPolicy | null) =>
    value
      ? t(`${prefix}.inherit`, { policy: t(`policy.short.${value}`) })
      : t(`${prefix}.inheritUnknown`)

  const inheritModeLabel = (value: ToolsMode | null) =>
    value
      ? t('toolsMode.inherit', { mode: t(`toolsMode.short.${value}`) })
      : t('toolsMode.inheritUnknown')

  const mode = compEnabled
    ? 'compaction'
    : sumEnabled
      ? 'summarization'
      : windowEnabled
        ? 'sliding_window'
        : 'none'

  const handleSave = async (newMode: string, overrides: ContextOverrides = {}, rollback?: () => void) => {
    if (!sessionId || isReadOnly) return
    await run({
      key: CONTEXT_SAVE_KEY,
      run: () => synthApi.updateOptimization(sessionId, {
        context_optimization: newMode,
        sliding_window_mode: overrides.swMode ?? swMode,
        sliding_window_message_limit: overrides.swMessageLimit ?? swMessageLimit,
        sliding_window_token_threshold: overrides.swTokenThreshold ?? swTokenThreshold,
        // Legacy-флаг: любое сжатие (окно/суммаризация/компактизация) держит его
        // включённым; выключается только при полном отключении оптимизации —
        // иначе правка числа в legacy-сессии гасила сжатие.
        summarization_enabled: newMode !== 'none',
        summarization_trigger_mode: overrides.sumMode ?? sumMode,
        summarize_after_n: overrides.afterN ?? afterN,
        summarize_token_threshold: overrides.tokenThreshold ?? tokenThreshold,
        summarization_keep_tokens: overrides.sumKeepTokens ?? sumKeepTokens,
        compaction_keep_tokens: overrides.compKeepTokens ?? compKeepTokens,
        compaction_token_threshold: overrides.compThreshold ?? compThreshold,
      }),
      onSuccess: (result) => {
        useSessionsStore.setState((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId ? { ...sess, ...result } : sess,
          ),
        }))
      },
      onError: () => rollback?.(),
    })
  }

  const toggleMode = async (target: 'window' | 'sum' | 'comp') => {
    if (!sessionId || isReadOnly) return
    const prev = { window: windowEnabled, sum: sumEnabled, comp: compEnabled }
    const next = {
      window: target === 'window' ? !windowEnabled : false,
      sum: target === 'sum' ? !sumEnabled : false,
      comp: target === 'comp' ? !compEnabled : false,
    }
    setWindowEnabled(next.window)
    setSumEnabled(next.sum)
    setCompEnabled(next.comp)
    const newMode = next.comp
      ? 'compaction'
      : next.sum
        ? 'summarization'
        : next.window
          ? 'sliding_window'
          : 'none'
    await handleSave(newMode, {}, () => {
      setWindowEnabled(prev.window)
      setSumEnabled(prev.sum)
      setCompEnabled(prev.comp)
    })
  }

  /**
   * Ручной запуск сжатия — аналог команд `/summary` и `/compact` (ADR-119).
   * Сервер выбирает профиль по явному `mode`, независимо от авто-стратегии
   * сессии, поэтому кнопка не гейтится по `can_summarize`.
   */
  const handleSummarizeNow = async (runMode: 'summarization' | 'compaction') => {
    if (!sessionId || pendingAction || isReadOnly) return
    setPendingAction(runMode)
    try {
      await synthApi.summarizeSession(sessionId, runMode)
      notify({
        text: t(runMode === 'compaction'
          ? 'rightPanel.context.compactEnqueued'
          : 'rightPanel.context.summarizeEnqueued'),
        type: 'info',
        category: 'queue',
        sessionId,
      })
    } catch (e) {
      const status = (e as { status?: number }).status
      if (status === 400) {
        // Сервер отвечает `400 INVALID_REQUEST`, когда сжимать нечего.
        notify({
          text: t(runMode === 'compaction'
            ? 'rightPanel.context.nothingToCompact'
            : 'rightPanel.context.nothingToSummarize'),
          type: 'info',
          category: 'queue',
          sessionId,
        })
      } else {
        notify({
          text: t(runMode === 'compaction'
            ? 'rightPanel.context.compactError'
            : 'rightPanel.context.summarizeError'),
          type: 'error',
          category: 'error',
          sessionId,
        })
      }
    } finally {
      setPendingAction(null)
    }
  }

  /** Очистка истории сессии (перенесено из шапки). */
  const handleClearSession = async () => {
    if (!sessionId || pendingAction || isReadOnly) return
    const ok = await confirm({ title: t('leftPanel.confirmClearSession'), variant: 'warning' })
    if (!ok) return
    setPendingAction('clear')
    try {
      await synthApi.clearSession(sessionId)
      useChatStore.getState().clearSession(sessionId)
      const result = await synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT })
      // История очищена — снимок авторитетен, пагинация сбрасывается.
      applyHistoryPage(sessionId, result)
      notify({ text: t('chat.session.cleared'), type: 'success', category: 'queue', sessionId })
    } catch {
      notify({ text: t('chat.error.clearSession'), type: 'error', category: 'error', sessionId })
    } finally {
      setPendingAction(null)
    }
  }

  const handleNoteDelete = async (noteId: string) => {
    if (!sessionId || isReadOnly) return
    const ok = await confirm({
      title: t('chat.notes.deleteTitle'),
      message: t('chat.notes.deleteConfirm'),
      variant: 'danger',
    })
    if (!ok) return
    try {
      const result = await synthApi.deleteStickyNote(sessionId, noteId)
      setStickyNotes(sessionId, result.notes)
    } catch {
      notify({ text: t('common.saveError'), type: 'error', category: 'error', sessionId })
    }
  }

  const handleNoteToggle = async (noteId: string, disabled: boolean) => {
    if (!sessionId || isReadOnly) return
    try {
      const result = await synthApi.updateStickyNote(sessionId, noteId, { disabled })
      setStickyNotes(sessionId, result.notes)
    } catch {
      // ignore
    }
  }

  if (!sessionId) {
    return (
      <PanelTab>
        <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
          {t('rightPanel.context.notLoaded')}
        </div>
      </PanelTab>
    )
  }

  return (
    <PanelTab>
      {/* PROP-154: архивная сессия — read-only (общая плашка правой панели). */}
      {archived && <ArchiveReadOnlyBanner kind="session" />}

      {/* Заметки — alwaysOpen */}
      <Block title={t('rightPanel.context.stickyNotes')}>
        {stickyNotes.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('rightPanel.context.noStickyNotes')}</p>
        ) : (
          stickyNotes.map((note) => (
            <div key={note.id} className="flex items-center gap-2 rounded bg-interactive py-1">
              <span className={`flex-1 text-xs truncate ${note.disabled ? 'text-muted-foreground line-through' : 'text-foreground'}`} title={note.content}>
                {note.content}
              </span>
              <button
                type="button"
                onClick={() => handleNoteToggle(note.id, !note.disabled)}
                disabled={isReadOnly}
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground disabled:opacity-40"
                title={
                  note.disabled
                    ? t('rightPanel.context.stickyNotes.enable')
                    : t('rightPanel.context.stickyNotes.disable')
                }
                aria-label={
                  note.disabled
                    ? t('rightPanel.context.stickyNotes.enable')
                    : t('rightPanel.context.stickyNotes.disable')
                }
              >
                <Icon name={note.disabled ? 'eye-off' : 'eye'} className="size-3" />
              </button>
              <button
                type="button"
                onClick={() => handleNoteDelete(note.id)}
                disabled={isReadOnly}
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive disabled:opacity-40"
                title={t('common.delete')}
                aria-label={t('common.delete')}
              >
                <Icon name="close" className="size-3" />
              </button>
            </div>
          ))
        )}
        <p className="text-xs text-muted-foreground leading-relaxed">
          {t('rightPanel.context.hint.stickyNotes')}
        </p>
      </Block>

      {/* Политики инструментов и режим их предъявления (per-session override). */}
      <Block title={t('rightPanel.context.toolsPolicies')}>
        <PanelField label={t('toolsPolicy.title')}>
          <PanelSelect
            value={toolsPolicy}
            onChange={(event) => {
              const next = event.target.value as ToolsPolicy | ''
              const prev = toolsPolicy
              setToolsPolicy(next)
              void saveToolSetting('toolsPolicy', next, () => setToolsPolicy(prev))
            }}
            disabled={isReadOnly}
            aria-label={t('toolsPolicy.label')}
          >
            <option value="">{inheritPolicyLabel('toolsPolicy', globalToolsPolicy)}</option>
            <option value="consistency">{t('policy.short.consistency')}</option>
            <option value="available">{t('policy.short.available')}</option>
            <option value="auto">{t('policy.short.auto')}</option>
          </PanelSelect>
        </PanelField>

        <PanelField label={t('mcpPolicy.title')}>
          <PanelSelect
            value={mcpPolicy}
            onChange={(event) => {
              const next = event.target.value as ToolsPolicy | ''
              const prev = mcpPolicy
              setMcpPolicy(next)
              void saveToolSetting('mcpPolicy', next, () => setMcpPolicy(prev))
            }}
            disabled={isReadOnly}
            aria-label={t('mcpPolicy.label')}
          >
            <option value="">{inheritPolicyLabel('mcpPolicy', globalMcpPolicy)}</option>
            <option value="consistency">{t('policy.short.consistency')}</option>
            <option value="available">{t('policy.short.available')}</option>
            <option value="auto">{t('policy.short.auto')}</option>
          </PanelSelect>
        </PanelField>

        <PanelField label={t('toolsMode.title')}>
          <PanelSelect
            value={toolsMode}
            onChange={(event) => {
              const next = event.target.value as ToolsMode | ''
              const prev = toolsMode
              setToolsMode(next)
              void saveToolSetting('toolsMode', next, () => setToolsMode(prev))
            }}
            disabled={isReadOnly}
            aria-label={t('toolsMode.label')}
          >
            <option value="">{inheritModeLabel(globalToolsMode)}</option>
            <option value="direct">{t('toolsMode.short.direct')}</option>
            <option value="search">{t('toolsMode.short.search')}</option>
            <option value="auto">{t('toolsMode.short.auto')}</option>
          </PanelSelect>
        </PanelField>
      </Block>

      {/* Скользящее окно */}
      <Block
        title={t('rightPanel.context.optimization.sliding_window')}
        enabled={windowEnabled}
        disabled={isReadOnly}
        onToggle={() => void toggleMode('window')}
        pending={isPending(CONTEXT_SAVE_KEY)}
      >
        <SectionHeader label={t('rightPanel.context.sectionWindowSize')} />
        <RadioSetting
          label={t('rightPanel.context.windowMessages')}
          disabled={isReadOnly}
          value={swMessageLimit}
          onChange={(v) => {
            const prev = swMessageLimit
            setSwMessageLimit(v)
            handleSave(mode, { swMessageLimit: v }, () => setSwMessageLimit(prev))
          }}
          min={1}
          max={200}
          selected={swMode === 'messages'}
          onSelect={() => {
            const prev = swMode
            setSwMode('messages')
            handleSave(mode, { swMode: 'messages' }, () => setSwMode(prev))
          }}
        />
        <RadioSetting
          label={t('rightPanel.context.windowTokens')}
          disabled={isReadOnly}
          value={swTokenThreshold}
          onChange={(v) => {
            const prev = swTokenThreshold
            setSwTokenThreshold(v)
            handleSave(mode, { swTokenThreshold: v }, () => setSwTokenThreshold(prev))
          }}
          min={10}
          max={100}
          suffix="%"
          selected={swMode === 'tokens'}
          onSelect={() => {
            const prev = swMode
            setSwMode('tokens')
            handleSave(mode, { swMode: 'tokens' }, () => setSwMode(prev))
          }}
        />
        <p className="text-xs text-muted-foreground leading-relaxed">
          {t('rightPanel.context.hint.slidingWindow')}
        </p>
      </Block>

      {/* Суммаризация */}
      <Block
        title={t('rightPanel.context.optimization.summarization')}
        enabled={sumEnabled}
        disabled={isReadOnly}
        onToggle={() => void toggleMode('sum')}
        pending={isPending(CONTEXT_SAVE_KEY)}
        footer={!isReadOnly ? (
          <ActionButton
            label={t('rightPanel.context.summarizeNow')}
            testId="context-summarize-now"
            disabled={pendingAction !== null}
            onClick={() => void handleSummarizeNow('summarization')}
          />
        ) : undefined}
      >
        <SectionHeader label={t('rightPanel.context.triggersGroup')} />
        <RadioSetting
          label={t('rightPanel.context.afterN')}
          disabled={isReadOnly}
          value={afterN}
          onChange={(v) => {
            const prev = afterN
            setAfterN(v)
            handleSave(mode, { afterN: v }, () => setAfterN(prev))
          }}
          min={1}
          max={200}
          selected={sumMode === 'messages'}
          onSelect={() => {
            const prev = sumMode
            setSumMode('messages')
            handleSave(mode, { sumMode: 'messages' }, () => setSumMode(prev))
          }}
        />
        <RadioSetting
          label={t('rightPanel.context.tokenThreshold')}
          disabled={isReadOnly}
          value={tokenThreshold}
          onChange={(v) => {
            const prev = tokenThreshold
            setTokenThreshold(v)
            handleSave(mode, { tokenThreshold: v }, () => setTokenThreshold(prev))
          }}
          min={10}
          max={100}
          suffix="%"
          selected={sumMode === 'tokens'}
          onSelect={() => {
            const prev = sumMode
            setSumMode('tokens')
            handleSave(mode, { sumMode: 'tokens' }, () => setSumMode(prev))
          }}
        />
        <SectionHeader label={t('rightPanel.context.compressionGroup')} />
        <NumberSetting
          label={t('rightPanel.context.summarizationKeepTokens')}
          disabled={isReadOnly}
          value={sumKeepTokens}
          onChange={(v) => {
            const prev = sumKeepTokens
            setSumKeepTokens(v)
            handleSave(mode, { sumKeepTokens: v }, () => setSumKeepTokens(prev))
          }}
          min={0}
          max={50000}
        />
        <p className="text-xs text-muted-foreground leading-relaxed">
          {t('rightPanel.context.hint.summarization')}
        </p>
      </Block>

      {/* Компактизация */}
      <Block
        title={t('rightPanel.context.optimization.compaction')}
        enabled={compEnabled}
        disabled={isReadOnly}
        onToggle={() => void toggleMode('comp')}
        pending={isPending(CONTEXT_SAVE_KEY)}
        footer={!isReadOnly ? (
          <ActionButton
            label={t('rightPanel.context.compactNow')}
            testId="context-compact-now"
            disabled={pendingAction !== null}
            onClick={() => void handleSummarizeNow('compaction')}
          />
        ) : undefined}
      >
        <SectionHeader label={t('rightPanel.context.triggersGroup')} />
        <NumberSetting
          label={t('rightPanel.context.compactionThreshold')}
          disabled={isReadOnly}
          value={compThreshold}
          onChange={(v) => {
            const prev = compThreshold
            setCompThreshold(v)
            handleSave(mode, { compThreshold: v }, () => setCompThreshold(prev))
          }}
          min={1}
          max={100}
          suffix="%"
        />
        <SectionHeader label={t('rightPanel.context.compressionGroup')} />
        <NumberSetting
          label={t('rightPanel.context.compactionKeepTokens')}
          disabled={isReadOnly}
          value={compKeepTokens}
          onChange={(v) => {
            const prev = compKeepTokens
            setCompKeepTokens(v)
            handleSave(mode, { compKeepTokens: v }, () => setCompKeepTokens(prev))
          }}
          min={0}
          max={100000}
        />
        <p className="text-xs text-muted-foreground leading-relaxed">
          {t('rightPanel.context.hint.compaction')}
        </p>
      </Block>

      {/* Очистка истории сессии */}
      {!isReadOnly && (
        <PanelBlock title={t('rightPanel.context.clearGroup')}>
          <button
            type="button"
            onClick={() => void handleClearSession()}
            disabled={pendingAction !== null}
            data-testid="context-clear-session"
            className="flex w-full items-center justify-center gap-1.5 rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
          >
            <Icon name="trash-2" className="size-3.5" />
            <span>{t('rightPanel.context.clearSession')}</span>
          </button>
        </PanelBlock>
      )}
    </PanelTab>
  )
}

function SectionHeader({ label }: { label: string }) {
  return (
    <div>
      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
    </div>
  )
}

function ActionButton({
  label,
  testId,
  disabled,
  onClick,
}: {
  label: string
  testId: string
  disabled: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className="w-full rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-interactive-hover disabled:opacity-50"
    >
      {label}
    </button>
  )
}

function Block({
  title,
  children,
  enabled,
  onToggle,
  pending = false,
  footer,
  disabled = false,
}: {
  title: string
  children: React.ReactNode
  enabled?: boolean
  onToggle?: () => void
  /** Идёт сохранение (тумблеры сохраняют сразу) — индикация на Toggle. */
  pending?: boolean
  /** Действие вне disabled-обёртки: доступно и при выключенном режиме. */
  footer?: ReactNode
  /** PROP-154: архивная сессия — режим не переключается и поля заблокированы. */
  disabled?: boolean
}) {
  return (
    <PanelBlock
      title={title}
      actions={
        onToggle && enabled !== undefined ? (
          <Toggle enabled={enabled} onToggle={onToggle} pending={pending} disabled={disabled} />
        ) : undefined
      }
    >
      {/* Выключенный режим — неактивен весь набор контролов (и выглядит так).
          Невыбранный пункт включённого режима «серым» быть не должен: радио
          лишь показывает, какой триггер активен, а значения обоих редактируемы. */}
      <div
        className={
          enabled === false || disabled
            ? 'space-y-2 pointer-events-none opacity-50'
            : 'space-y-2'
        }
        data-disabled={enabled === false ? 'true' : undefined}
      >
        {children}
      </div>
      {footer}
    </PanelBlock>
  )
}

function RadioSetting({
  label,
  value,
  onChange,
  min,
  max,
  suffix = '',
  selected,
  onSelect,
  disabled = false,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  min: number
  max: number
  suffix?: string
  selected: boolean
  onSelect: () => void
  disabled?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <button
          onClick={onSelect}
          disabled={disabled}
          data-compact
          aria-pressed={selected}
          className={`flex items-center justify-center size-4 rounded-full border-2 transition-colors shrink-0 ${
            selected ? 'border-primary bg-primary' : 'border-border bg-transparent'
          }`}
        >
          {selected && <span className="size-1.5 rounded-full bg-primary-foreground" />}
        </button>
        <span className="text-xs text-muted-foreground">{label}</span>
      </div>
      <div className="relative w-20 shrink-0">
        <PanelInput
          type="number"
          value={value}
          onChange={(e) => onChange(Math.min(max, Math.max(min, parseInt(e.target.value) || 0)))}
          disabled={disabled}
          aria-label={label}
          className={`w-full text-right${suffix ? ' pr-7' : ''}`}
          min={min}
          max={max}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
            {suffix}
          </span>
        )}
      </div>
    </div>
  )
}

function NumberSetting({
  label,
  value,
  onChange,
  min,
  max,
  suffix = '',
  disabled = false,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  min: number
  max: number
  suffix?: string
  disabled?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="relative w-20 shrink-0">
        <PanelInput
          type="number"
          value={value}
          onChange={(e) => onChange(Math.min(max, Math.max(min, parseInt(e.target.value) || 0)))}
          disabled={disabled}
          aria-label={label}
          className={`w-full text-right${suffix ? ' pr-7' : ''}`}
          min={min}
          max={max}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">
            {suffix}
          </span>
        )}
      </div>
    </div>
  )
}
