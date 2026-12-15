import { useEffect, useState } from 'react'
import { useI18n } from '@/lib/i18n'
import { useInstructionsStore } from '@/stores/instructionsStore'
import { formatTokens } from '@/lib/formatStats'
import { Icon } from '@/components/icon/Icon'
import { PanelCard, type PanelCardBadge, type PanelCardTone } from '@/components/ui/PanelCard'
import type { InstructionFileInfo, InstructionFileStatus } from '@/lib/api/synthApi'

/** Коды диагностик пустого снимка, для которых есть локализованный текст. */
const KNOWN_DIAGNOSTIC_CODES = new Set(['skipped-install-tree', 'excluded', 'fetch-error'])

const STATUS_TONE: Record<InstructionFileStatus, PanelCardTone> = {
  loaded: 'muted',
  truncated: 'warning',
  blocked: 'error',
  dedup: 'muted',
  skipped: 'muted',
  untrusted: 'error',
  'skipped-install-tree': 'muted',
  excluded: 'muted',
  'fetch-error': 'error',
}

/**
 * ADR-069 §9.3: компактный индикатор проектных инструкций.
 *
 * Показывает сводку (файлы + символы), пустое состояние с причиной
 * (`enabled:false` / сессия без проекта) и по разворачиванию — список файлов
 * с относительным путём, размером, статусом и результатом threat-scan.
 * Данные — из `instructionsStore` (обновляется WS-событием
 * `context.instructions_loaded`).
 */
export function ProjectInstructions({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  const info = useInstructionsStore((s) => s.infoBySession[sessionId]) ?? null
  const loading = useInstructionsStore((s) => s.loadingBySession[sessionId] ?? false)
  const error = useInstructionsStore((s) => s.errorBySession[sessionId] ?? null)
  const load = useInstructionsStore((s) => s.load)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    void load(sessionId)
  }, [load, sessionId])

  if (!info) {
    if (error) {
      return (
        <div className="flex items-center gap-2" data-testid="instructions-error">
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">
            {t('sessionTab.instructions.loadError')}
          </span>
          <button
            type="button"
            onClick={() => void load(sessionId)}
            className="shrink-0 rounded px-2 py-0.5 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-interactive-hover hover:text-foreground"
          >
            {t('sessionTab.instructions.retry')}
          </button>
        </div>
      )
    }
    if (loading) {
      return <div className="text-xs text-muted-foreground">{t('common.loading')}</div>
    }
    return null
  }

  if (!info.enabled) {
    return (
      <div className="text-xs text-muted-foreground" data-testid="instructions-disabled">
        {t('sessionTab.instructions.disabled')}
      </div>
    )
  }

  if (info.files.length === 0) {
    // Сессия без проекта — прежнее пустое состояние с причиной.
    if (info.diagnostics.some((d) => d.code === 'no-project')) {
      return (
        <div className="rounded-lg border border-border bg-surface-inset px-3 py-2" data-testid="instructions-empty">
          <div className="text-xs text-muted-foreground">
            {t('sessionTab.instructions.noProject')}
          </div>
        </div>
      )
    }

    // Project-trust (ADR-126/069): каталог вне доверенных — показываем причину,
    // каталог и где включить доверие, а не «файлы не найдены».
    const untrusted = info.diagnostics.find((d) => d.code === 'untrusted')
    if (untrusted) {
      return (
        <div
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2"
          data-testid="instructions-untrusted"
        >
          <div className="flex items-start gap-1.5">
            <Icon name="shield-keyhole" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
            <div className="min-w-0 space-y-1">
              <div className="text-xs font-medium text-foreground">
                {t('sessionTab.instructions.untrusted.title')}
              </div>
              <p className="text-[0.6875rem] text-muted-foreground break-words">
                {t('sessionTab.instructions.untrusted.reason')}
              </p>
              {info.workspace && (
                <div className="min-w-0">
                  <span className="text-[0.625rem] text-muted-foreground/70">
                    {t('sessionTab.instructions.untrusted.path')}:{' '}
                  </span>
                  <span className="font-mono text-[0.625rem] text-foreground break-all" dir="ltr">
                    {info.workspace}
                  </span>
                </div>
              )}
              <p
                className="text-[0.6875rem] text-muted-foreground break-words"
                data-testid="instructions-untrusted-hint"
              >
                {t('sessionTab.instructions.untrusted.hint')}
              </p>
            </div>
          </div>
        </div>
      )
    }

    // Прочие warning/error: локализуем по коду, fallback — сообщение сервера.
    const diagnostic = info.diagnostics.find(
      (d) => d.level === 'error' || d.level === 'warning' || KNOWN_DIAGNOSTIC_CODES.has(d.code),
    )
    if (!diagnostic) {
      return (
        <div className="rounded-lg border border-border bg-surface-inset px-3 py-2" data-testid="instructions-empty">
          <div className="text-xs text-muted-foreground">{t('sessionTab.instructions.empty')}</div>
        </div>
      )
    }
    return (
      <div className="rounded-lg border border-border bg-surface-inset px-3 py-2" data-testid="instructions-empty">
        <div className="text-xs text-muted-foreground">
          {KNOWN_DIAGNOSTIC_CODES.has(diagnostic.code)
            ? t(`sessionTab.instructions.diagnostic.${diagnostic.code}`)
            : diagnostic.message}
        </div>
        {diagnostic.path && (
          <div
            className="mt-0.5 font-mono text-[0.625rem] text-muted-foreground/60 break-all"
            dir="ltr"
          >
            {diagnostic.path}
          </div>
        )}
      </div>
    )
  }

  const totalChars = info.files.reduce((sum, file) => sum + file.chars, 0)
  const truncatedCount = info.files.filter((file) => file.truncated || file.status === 'truncated').length
  const blockedCount = info.files.filter((file) => file.status === 'blocked' || file.scan?.blocked).length

  return (
    <div className="min-w-0 space-y-2" data-testid="instructions-block">
      <button
        type="button"
        data-testid="instructions-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full min-w-0 items-start gap-1.5 text-left"
      >
        <Icon
          name={expanded ? 'arrow-down-s' : 'arrow-right-s'}
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 text-xs text-muted-foreground">
          {t('sessionTab.instructions.summary', {
            count: info.files.length,
            chars: formatTokens(totalChars),
          })}
          {truncatedCount > 0 && (
            <> · <span className="text-foreground">{t('sessionTab.instructions.truncatedCount', { count: truncatedCount })}</span></>
          )}
          {blockedCount > 0 && (
            <> · <span className="text-destructive">{t('sessionTab.instructions.blockedCount', { count: blockedCount })}</span></>
          )}
        </span>
      </button>

      {expanded && (
        <ul className="space-y-2" data-testid="instructions-files">
          {info.files.map((file, index) => (
            <InstructionFileRow key={`${file.kind}:${file.path}:${index}`} file={file} />
          ))}
        </ul>
      )}
    </div>
  )
}

function InstructionFileRow({ file }: { file: InstructionFileInfo }) {
  const { t } = useI18n()
  const displayPath = file.kind === 'url' ? (file.label ?? file.url ?? file.path) : file.path
  const title = file.kind === 'url' ? (file.url ?? file.path) : file.path

  const badges: PanelCardBadge[] = [
    {
      label: t(`sessionTab.instructions.status.${file.status}`),
      tone: STATUS_TONE[file.status] ?? 'muted',
      testId: 'instructions-status',
    },
  ]
  if (file.truncated) {
    badges.push({
      label: t('sessionTab.instructions.truncated'),
      tone: 'warning',
      testId: 'instructions-truncated',
    })
  }
  if (file.scan?.suspicious) {
    badges.push({
      label: `${t('sessionTab.instructions.suspicious')}${file.scan.matches.length > 0 ? ` (${file.scan.matches.length})` : ''}`,
      tone: 'error',
      testId: 'instructions-suspicious',
      title: file.scan.matches.join(' | ') || undefined,
    })
  }

  return (
    <PanelCard
      testId="instructions-file"
      icon={file.kind === 'url' ? 'link' : 'file-text'}
      title={
        <span className="block truncate font-mono text-xs text-foreground" title={title} dir="ltr">
          {displayPath}
        </span>
      }
      badges={badges}
      aside={
        <span
          className="shrink-0 text-[0.625rem] text-muted-foreground tabular-nums"
          title={t('sessionTab.instructions.chars')}
        >
          {formatTokens(file.chars)}
        </span>
      }
    />
  )
}
