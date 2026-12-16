import { useState } from 'react'

import type { McpRegistryEntry, McpRemoteMode } from '@itphx/synth-shared'
import type { McpServerConfig } from '@/lib/api/synthApi'
import { confirm } from '@/lib/confirm'
import { useI18n } from '@/lib/i18n'

export const EMPTY_MCP_CONFIG: McpServerConfig = { type: 'http' }

/** PROP-125: режим доставки по умолчанию — `auto` (relay для http/sse, tools для stdio). */
export const DEFAULT_MCP_REMOTE_MODE: McpRemoteMode = 'auto'

export interface McpRegistryEditorInput {
  name: string
  config: McpServerConfig
  /** Системный мастер-флаг (hard-gate). */
  enabled?: boolean
  /** Включён по умолчанию для новых проектов (сид). */
  enabledByDefault?: boolean
  /** PROP-125: режим доставки сервера в локальные сессии гибрида. */
  remoteMode?: McpRemoteMode
}

export interface UseMcpRegistryEditorOptions {
  addEntry: (input: McpRegistryEditorInput) => Promise<unknown>
  updateEntry: (id: string, input: McpRegistryEditorInput) => Promise<unknown>
  deleteEntry: (id: string) => Promise<unknown>
  /**
   * Ошибка сохранения/удаления; текст уже локализован. Второй аргумент —
   * исходная ошибка: вызывающему бывает нужен её машинный код (PROP-146:
   * `MCP_PROJECT_STDIO_FORBIDDEN` показывается понятным текстом).
   */
  onError?: (message: string, error?: unknown) => void
  /** Вызывается при открытии формы (сброс внешнего состояния, напр. результата теста). */
  onOpen?: () => void
  /** Вызывается при закрытии формы. */
  onClose?: () => void
}

/**
 * Общая логика редактирования реестра MCP (ADR-071): состояние формы
 * (`__new__`/id), add/edit/save/delete и цель подтверждения удаления.
 * Используется панелями реестра (PROP-146: instance-записи — `McpSettings`,
 * проектные — `ProjectMcpBlock`), чтобы не дублировать каркас.
 */
export function useMcpRegistryEditor({
  addEntry,
  updateEntry,
  deleteEntry,
  onError,
  onOpen,
  onClose,
}: UseMcpRegistryEditorOptions) {
  const { t } = useI18n()
  const [editing, setEditing] = useState<string | null>(null)
  const [formName, setFormName] = useState('')
  const [formConfig, setFormConfig] = useState<McpServerConfig>(EMPTY_MCP_CONFIG)
  const [formEnabled, setFormEnabled] = useState(true)
  const [formDefault, setFormDefault] = useState(false)
  /** PROP-125: режим доставки сервера в локальные сессии гибрида. */
  const [formRemoteMode, setFormRemoteMode] = useState<McpRemoteMode>(DEFAULT_MCP_REMOTE_MODE)
  const [savingForm, setSavingForm] = useState(false)

  const updateConfig = (patch: Partial<McpServerConfig>) => {
    setFormConfig((prev) => ({ ...prev, ...patch }))
  }

  const openAdd = () => {
    setEditing('__new__')
    setFormName('')
    setFormConfig(EMPTY_MCP_CONFIG)
    setFormEnabled(true)
    setFormDefault(false)
    setFormRemoteMode(DEFAULT_MCP_REMOTE_MODE)
    onOpen?.()
  }

  const openEdit = (entry: McpRegistryEntry) => {
    setEditing(entry.id)
    setFormName(entry.name)
    setFormConfig({ ...entry.config })
    setFormEnabled(entry.enabled !== false)
    setFormDefault(entry.enabledByDefault)
    // PROP-125: у записей, созданных до PROP-125, поля нет — дефолт `auto`.
    setFormRemoteMode(entry.remoteMode ?? DEFAULT_MCP_REMOTE_MODE)
    onOpen?.()
  }

  const closeForm = () => {
    setEditing(null)
    onClose?.()
  }

  const handleSave = async () => {
    if (!formName.trim()) return
    setSavingForm(true)
    try {
      const input: McpRegistryEditorInput = {
        name: formName.trim(),
        config: formConfig,
        enabled: formEnabled,
        enabledByDefault: formDefault,
        remoteMode: formRemoteMode,
      }
      if (editing === '__new__') {
        await addEntry(input)
      } else if (editing) {
        await updateEntry(editing, input)
      }
      closeForm()
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'unknown', err)
    } finally {
      setSavingForm(false)
    }
  }

  /** Удаление записи реестра — через единый глобальный `confirm()`. */
  const requestDelete = async (entry: McpRegistryEntry): Promise<void> => {
    const ok = await confirm({
      title: t('mcp.deleteConfirm'),
      message: t('mcp.deleteConfirmMessage', { name: entry.name }),
      confirmLabel: t('common.delete'),
      variant: 'danger',
      icon: 'delete-bin',
    })
    if (!ok) return
    try {
      await deleteEntry(entry.id)
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'unknown', err)
    }
  }

  return {
    editing,
    formName,
    setFormName,
    formConfig,
    setFormConfig,
    formEnabled,
    setFormEnabled,
    formDefault,
    setFormDefault,
    formRemoteMode,
    setFormRemoteMode,
    savingForm,
    updateConfig,
    openAdd,
    openEdit,
    closeForm,
    handleSave,
    requestDelete,
  }
}
