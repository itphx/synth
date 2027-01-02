import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { synthApi } from '@/lib/api/synthApi'
import { confirm } from '@/lib/confirm'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { isArchived } from '@/lib/archive'
import { applyHistoryPage } from '@/stores/transportStore'
import { useUIStore } from '@/stores/useUIStore'
import { useSessionsStore } from '@/stores/sessionsStore'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { Icon } from '@/components/icon/Icon'
import { PanelCard, type PanelCardAction, type PanelCardField } from '@/components/ui/PanelCard'
import { ArchiveReadOnlyBanner } from '@/components/ui/ArchiveReadOnlyBanner'
import { PanelTab } from './PanelTab'
import { PanelSection, PanelSectionEmpty } from './PanelSection'
import { PanelListFooter } from './PanelListFooter'
import { ReferencesFilesSection } from './ReferencesFilesSection'

interface Reference {
  sessionId: string
  label: string
  messageRange: [number, number]
  autoSummary?: string
  createdAt: string
}

interface ReferencesTabProps {
  sessionId: string
}

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
  } catch {
    return iso
  }
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

export function ReferencesTab({ sessionId }: ReferencesTabProps) {
  const { t } = useI18n()
  const [refs, setRefs] = useState<Reference[]>([])
  const [sessionNames, setSessionNames] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const openTab = useUIStore((s) => s.openTab)
  const pagination = usePanelPagination({ total: refs.length, loaded: refs.length })
  // PROP-154: архивная сессия и дочерняя сессия саб-агента — read-only;
  // слияние и удаление ссылок для них недоступно (общий шов `lib/archive`).
  const session = useSessionsStore((s) => s.sessions.find((sess) => sess.id === sessionId))
  const archived = isArchived(session)
  const isReadOnly = session?.session_origin === 'subagent' || archived
  // Проект сессии — адрес workspace для открытия файла из раздела «Файлы».
  const projectId = session?.project_id ?? null

  const load = async () => {
    setLoading(true)
    try {
      const result = await synthApi.getSessionReferences(sessionId)
      const references = result.references || []
      setRefs(references)

      // Fetch names for all referenced sessions in parallel
      const names: Record<string, string> = {}
      await Promise.all(
        references.map(async (ref) => {
          try {
            const session = await synthApi.getSession(ref.sessionId)
            names[ref.sessionId] = session.name || ref.sessionId
          } catch {
            names[ref.sessionId] = ref.sessionId
          }
        }),
      )
      setSessionNames(names)
    } catch {
      setRefs([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [sessionId])

  const handleOpen = (refSessionId: string) => {
    openTab({
      id: `chat-${refSessionId}`,
      type: 'chat',
      title: sessionNames[refSessionId] || refSessionId,
      data: { sessionId: refSessionId },
      preview: true,
    })
  }

  const handleRemove = async (refSessionId: string, name: string) => {
    if (isReadOnly) return
    const ok = await confirm({
      title: t('reference.deleteConfirmTitle'),
      message: t('reference.deleteConfirmMessage', { name }),
      variant: 'danger',
    })
    if (!ok) return
    await synthApi.removeSessionReference(sessionId, refSessionId)
    setRefs((prev) => prev.filter((r) => r.sessionId !== refSessionId))
    const msgResult = await synthApi.getSessionMessages(sessionId, { limit: MESSAGES_PAGE_LIMIT })
    // Снимок — страница истории: мерж с живым состоянием (не `setMessages`),
    // иначе догруженные старые страницы ленты терялись бы.
    applyHistoryPage(sessionId, msgResult)
  }

  /**
   * Слияние — перенос сообщений источника в целевую сессию (выбор цели в
   * левом дереве, подтверждение — `forwardConfirmAction` в `ChatTab`).
   * Перенесено из шапки.
   */
  const handleMerge = () => {
    useUIStore.getState().enterForwardMode(sessionId, [], 'merge')
  }

  // Кнопка слияния — вверху вкладки в любом состоянии (и при пустом списке),
  // кроме read-only сессий.
  const mergeButton = !isReadOnly ? (
    <div className="flex justify-end">
      <button
        type="button"
        onClick={handleMerge}
        data-testid="references-merge"
        title={t('reference.merge')}
        className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-interactive-hover disabled:opacity-50"
      >
        <Icon name="link" className="size-3.5" />
        <span>{t('reference.merge')}</span>
      </button>
    </div>
  ) : null

  // PROP-154: архивная сессия — общая плашка правой панели.
  const banner = archived ? <ArchiveReadOnlyBanner kind="session" /> : null

  // Раздел «Файлы»: упомянутые и затронутые файлы сессии + live-хвост мутаций.
  const filesSection = (
    <ReferencesFilesSection sessionId={sessionId} projectId={projectId} archived={archived} />
  )

  if (loading) {
    return (
      <PanelTab loading>
        {banner}
        {mergeButton}
        {filesSection}
      </PanelTab>
    )
  }

  if (refs.length === 0) {
    return (
      <PanelTab>
        {banner}
        {mergeButton}
        <PanelSectionEmpty
          icon="link"
          title={t('reference.empty')}
          testId="reference-empty"
        />
        {filesSection}
      </PanelTab>
    )
  }

  return (
    <PanelTab>
      {banner}
      {mergeButton}
      <PanelSection
        title={t('reference.section')}
        count={String(refs.length)}
        testId="references-section"
      >
        <ul className="space-y-2">
          {refs.slice(0, pagination.shown).map((ref) => {
            const name =
              ref.label || sessionNames[ref.sessionId] || shortId(ref.sessionId)
            const fields: PanelCardField[] = [
              {
                label: t('reference.range'),
                value: `${ref.messageRange?.[0]}–${ref.messageRange?.[1]}`,
              },
              { label: t('reference.attached'), value: formatDate(ref.createdAt) },
            ]
            const actions: PanelCardAction[] = [
              {
                key: 'open',
                icon: 'external-link',
                label: t('reference.open'),
                onClick: () => handleOpen(ref.sessionId),
                testId: `reference-open-${ref.sessionId}`,
              },
              {
                key: 'remove',
                icon: 'trash-2',
                label: t('reference.remove'),
                onClick: () => void handleRemove(ref.sessionId, name),
                disabled: isReadOnly,
                destructive: true,
                testId: `reference-remove-${ref.sessionId}`,
              },
            ]
            return (
              <PanelCard
                key={ref.sessionId}
                testId={`reference-${ref.sessionId}`}
                icon="link"
                title={name}
                body={
                  ref.autoSummary ? (
                    <p className="text-xs italic text-muted-foreground">«{ref.autoSummary}»</p>
                  ) : undefined
                }
                details={{ fields, testId: `reference-details-${ref.sessionId}` }}
                actions={actions}
              />
            )
          })}
        </ul>
        <PanelListFooter pagination={pagination} testId="references" />
      </PanelSection>
      {filesSection}
    </PanelTab>
  )
}
