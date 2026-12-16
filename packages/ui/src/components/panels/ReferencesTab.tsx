import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { synthApi } from '@/lib/api/synthApi'
import { confirm } from '@/lib/confirm'
import { MESSAGES_PAGE_LIMIT } from '@/lib/api/messages'
import { applyHistoryPage } from '@/stores/transportStore'
import { useUIStore } from '@/stores/useUIStore'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { PanelCard, type PanelCardAction, type PanelCardField } from '@/components/ui/PanelCard'
import { PanelTab } from './PanelTab'
import { PanelSection, PanelSectionEmpty } from './PanelSection'
import { PanelListFooter } from './PanelListFooter'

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
    })
  }

  const handleRemove = async (refSessionId: string, name: string) => {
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

  if (loading) {
    return <PanelTab loading />
  }

  if (refs.length === 0) {
    return (
      <PanelTab>
        <PanelSectionEmpty
          icon="link"
          title={t('reference.empty')}
          testId="reference-empty"
        />
      </PanelTab>
    )
  }

  return (
    <PanelTab>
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
    </PanelTab>
  )
}
