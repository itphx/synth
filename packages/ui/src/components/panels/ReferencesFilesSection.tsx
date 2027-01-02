// ReferencesFilesSection: раздел «Файлы» вкладки «Ссылки» правой панели.
//
// Список файлов сессии: упомянутые в репликах (`@file`, пути из текста) и
// затронутые инструментами (`read_file`/`write_file`/`edit_file`/`delete_file`/
// `patch`). Источник истины — серверный агрегат `GET /sessions/:id/files`;
// live-хвост мутаций (`fs.changed`, `scope:'file'`) живёт в `sessionFilesStore`
// и сливается с серверным снимком при рендере (`mergeSessionFiles`).
//
// Клик по пути (или действие «Открыть») открывает файл preview-вкладкой сразу
// справа от активной (`openFilePreviewTab`); в архивной сессии просмотр файла
// тоже доступен — он ничего не меняет.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { SessionFileEntry, SessionFileOp } from '@itphx/synth-shared/types'
import { useI18n } from '@/lib/i18n'
import { synthApi } from '@/lib/api/synthApi'
import { fileIconName } from '@/lib/fileIcon'
import { formatDateTime } from '@/lib/formatDate'
import { openFilePreviewTab } from '@/lib/fileTabs'
import { useScopeSessionId } from '@/lib/sessionWorktree'
import { useChatStore } from '@/stores/chatStore'
import { useSessionFilesStore, mergeSessionFiles } from '@/stores/sessionFilesStore'
import { useUIStore } from '@/stores/useUIStore'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import {
  PanelCard,
  type PanelCardBadge,
  type PanelCardField,
  type PanelCardTone,
} from '@/components/ui/PanelCard'
import { usePanelTabLoading } from './PanelTab'
import { usePanelTabActive } from './panelTabActive'
import { PanelSection, PanelSectionEmpty } from './PanelSection'
import { PanelListFooter } from './PanelListFooter'

/** Окно коалесинга перечитываний при движении истории сессии, мс. */
const FILES_REFRESH_DEBOUNCE_MS = 800

/** Тон бейджа операции над файлом. */
const OP_TONE: Record<SessionFileOp, PanelCardTone> = {
  mentioned: 'muted',
  read: 'primary',
  created: 'success',
  changed: 'warning',
  deleted: 'error',
}

/** i18n-ключ подписи операции. */
const OP_LABEL_KEY: Record<SessionFileOp, string> = {
  mentioned: 'reference.files.op.mentioned',
  read: 'reference.files.op.read',
  created: 'reference.files.op.created',
  changed: 'reference.files.op.changed',
  deleted: 'reference.files.op.deleted',
}

/** i18n-ключ подписи, кто был последним (пользователь — упоминание, агент — тул). */
const ACTOR_LABEL_KEY: Record<'user' | 'agent', string> = {
  user: 'reference.files.actor.user',
  agent: 'reference.files.actor.agent',
}

export interface ReferencesFilesSectionProps {
  sessionId: string
  /** Проект сессии: без него файл открыть некуда — «Открыть» выключено. */
  projectId: string | null
  /** PROP-154: архивная сессия read-only; просмотр файлов остаётся доступен. */
  archived?: boolean
}

export function ReferencesFilesSection({
  sessionId,
  projectId,
  archived = false,
}: ReferencesFilesSectionProps) {
  const { t, locale } = useI18n()
  // Проп приходит всегда; session-scoped вкладка — только при worktree-привязке.
  const scopedSessionId = useScopeSessionId(sessionId)
  const tabActive = usePanelTabActive()
  const [serverFiles, setServerFiles] = useState<SessionFileEntry[]>([])
  const [loading, setLoading] = useState(true)

  // Live-хвост сессии: мутации ФС после последнего серверного перечитывания.
  const live = useSessionFilesStore((s) => s.liveBySession[sessionId])

  // Полоса загрузки каркаса вкладки (своей строки «Загрузка…» не добавляем).
  usePanelTabLoading(loading)

  /**
   * Ревизия истории сессии: длина ленты + состояние последнего сообщения.
   * Новый шаг/тул-результат меняет её → агрегат перечитывается (окно debounce
   * гасит пачку событий одного шага).
   */
  const messageRevision = useChatStore((s) => {
    const list = s.messagesBySession[sessionId]
    if (!list || list.length === 0) return '0'
    const last = list[list.length - 1]
    return `${list.length}:${last?.id ?? last?.index ?? ''}:${last?.status ?? ''}`
  })

  /** Снимок файлов сессии; `null` — запрос не удался (прежний снимок не трогаем). */
  const fetchFiles = useCallback(async (): Promise<SessionFileEntry[] | null> => {
    try {
      const result = await synthApi.getSessionFiles(sessionId)
      return result?.files ?? []
    } catch {
      return null
    }
  }, [sessionId])

  // Первичный снимок: при монтировании и при смене сессии.
  useEffect(() => {
    let cancelled = false
    setServerFiles([])
    setLoading(true)
    void fetchFiles().then((files) => {
      if (cancelled) return
      if (files) setServerFiles(files)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [fetchFiles])

  /**
   * Перечитывание: вкладка видима и история сессии сдвинулась. Первый монтаж и
   * смена сессии пропускаются — первичный снимок уже грузит эффект выше.
   */
  const lastRefreshRef = useRef<{ sessionId: string; sig: string } | null>(null)
  useEffect(() => {
    const sig = `${tabActive ? 'a' : 'h'}|${messageRevision}`
    const prev = lastRefreshRef.current
    lastRefreshRef.current = { sessionId, sig }
    if (prev === null) return
    if (prev.sessionId !== sessionId) return
    // Архивная сессия read-only: новых сообщений не будет — перечитывать нечего.
    if (archived || !tabActive) return
    const timer = setTimeout(() => {
      void fetchFiles().then((files) => {
        if (files) setServerFiles(files)
      })
    }, FILES_REFRESH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [archived, fetchFiles, messageRevision, sessionId, tabActive])

  const items = useMemo(() => mergeSessionFiles(serverFiles, live), [live, serverFiles])
  const pagination = usePanelPagination({
    total: items.length,
    loaded: items.length,
    resetKey: sessionId,
  })

  const openFile = useCallback(
    (filePath: string) => {
      if (!projectId) return
      openFilePreviewTab(useUIStore.getState().openTab, {
        projectId,
        filePath,
        ...(scopedSessionId ? { sessionId: scopedSessionId } : {}),
      })
    },
    [projectId, scopedSessionId],
  )

  return (
    <PanelSection
      title={t('reference.files.section')}
      count={String(items.length)}
      testId="reference-files-section"
    >
      {loading && items.length === 0 ? null : items.length === 0 ? (
        <PanelSectionEmpty
          icon="file-text"
          title={t('reference.files.empty')}
          hint={t('reference.files.emptyHint')}
          testId="reference-files-empty"
        />
      ) : (
        <ul className="space-y-2 min-w-0" data-testid="reference-files-list">
          {items.slice(0, pagination.shown).map((entry) => {
            const cardTestId = `reference-file-${entry.path}`
            const badges: PanelCardBadge[] = entry.ops.map((op) => ({
              label: t(OP_LABEL_KEY[op]),
              tone: OP_TONE[op],
              testId: `${cardTestId}-op-${op}`,
            }))
            const fields: PanelCardField[] = [
              {
                label: t('reference.files.events'),
                value: String(entry.count),
                testId: `${cardTestId}-count`,
              },
              {
                label: t('reference.files.updated'),
                value: formatDateTime(entry.lastAt, locale),
                testId: `${cardTestId}-updated`,
              },
            ]
            if (entry.actor) {
              fields.push({
                label: t('reference.files.actor'),
                value: t(ACTOR_LABEL_KEY[entry.actor]),
                testId: `${cardTestId}-actor`,
              })
            }
            const openAction = (): void => openFile(entry.path)
            return (
              <PanelCard
                key={entry.path}
                testId={cardTestId}
                icon={fileIconName(entry.path)}
                title={
                  <button
                    type="button"
                    onClick={openAction}
                    disabled={!projectId}
                    title={entry.path}
                    data-testid={`${cardTestId}-title`}
                    className="block w-full min-w-0 cursor-pointer truncate text-left hover:underline disabled:cursor-default disabled:no-underline"
                  >
                    {entry.path}
                  </button>
                }
                badges={badges}
                details={{ fields, testId: `${cardTestId}-details` }}
                actions={[
                  {
                    key: 'open',
                    icon: 'external-link',
                    label: t('reference.files.open'),
                    onClick: openAction,
                    disabled: !projectId,
                    testId: `${cardTestId}-open`,
                  },
                ]}
              />
            )
          })}
        </ul>
      )}
      <PanelListFooter pagination={pagination} testId="reference-files" />
    </PanelSection>
  )
}
