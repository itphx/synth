import React, { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { useInstructionsStore, type UsedInstructionFile } from '@/stores/instructionsStore'
import { fetchUsedInstructions } from '@/lib/api/instructions'
import { PanelBlock } from '@/components/panels/PanelSection'
import { ExpandToggle } from '@/components/panels/stats/StatsBits'

export interface InstructionsSectionProps {
  /** Активная сессия; без неё таблица пуста. */
  sessionId?: string
}

/** Статус файла в таблице: обрезан/заблокирован/в порядке. */
type InstructionRowStatus = 'ok' | 'truncated' | 'blocked'

/**
 * Подпись источника: `initial` — файл из цепочки AGENTS.md (`chain`), `lazy` —
 * подгруженный в результате тула. Ключи i18n — по этим двум видам.
 */
function sourceKeyOf(file: UsedInstructionFile): 'chain' | 'lazy' {
  return file.source === 'lazy' ? 'lazy' : 'chain'
}

function statusOf(file: UsedInstructionFile): InstructionRowStatus {
  if (file.blocked) return 'blocked'
  if (file.truncated) return 'truncated'
  return 'ok'
}

/** Цвет статуса: обрезан — предупреждение, заблокирован — ошибка. */
const STATUS_CLASS: Record<InstructionRowStatus, string> = {
  ok: 'text-muted-foreground',
  truncated: 'text-status-warning',
  blocked: 'text-destructive',
}

/**
 * ADR-069 §9.3: «Проектные инструкции» в «Статистике» — **фактически
 * использованные** файлы, а не скан каталога.
 *
 * Источник — событие шины `context.instructions_loaded` (стор
 * `instructionsStore.usedBySession`): движок сообщает, что реально попало в
 * контекст, сколько символов и что обрезано лимитом. Скан
 * (`GET /context/instructions`) показывает только корневой `AGENTS.md` и потому
 * отвечал не на тот вопрос.
 *
 * Свёрнуто по умолчанию — как «Встроенные инструменты»: таблица нужна точечно.
 */
export const InstructionsSection: React.FC<InstructionsSectionProps> = ({ sessionId }) => {
  const { t, locale } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const files = useInstructionsStore((s) => (sessionId ? s.usedBySession[sessionId] : undefined))
  const rows = files ?? []

  // После перезагрузки страницы события прошлого хода не воспроизводятся —
  // берём последний снимок из реестра движка (`GET /context/instructions/used`).
  // Дальше стор живёт на событиях `context.instructions_loaded`.
  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    void fetchUsedInstructions(sessionId)
      .then((snapshot) => {
        if (cancelled || !snapshot) return
        useInstructionsStore.getState().applyLoaded(sessionId, {
          source: 'initial',
          files: snapshot.files,
          total_chars: snapshot.total_chars,
          total_limited: snapshot.total_limited,
        })
      })
      .catch(() => {
        // Нет снимка (сессия ещё не ходила / рестарт) — таблица покажет пусто.
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  return (
    <PanelBlock title={t('rightPanel.stats.instructions')}>
      {rows.length === 0 ? (
        <div className="text-xs text-muted-foreground italic">{t('rightPanel.stats.noData')}</div>
      ) : (
        <>
          <ExpandToggle expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
          {expanded && (
            <div className="overflow-x-auto" data-testid="stats-instructions">
              <table className="w-full text-[0.6875rem]">
                <thead>
                  <tr className="text-muted-foreground">
                    <th className="px-2 py-0.5 text-left font-medium first:pl-0">
                      {t('rightPanel.stats.instructionsColFile')}
                    </th>
                    <th className="px-2 py-0.5 text-left font-medium">
                      {t('rightPanel.stats.instructionsColSource')}
                    </th>
                    <th className="px-2 py-0.5 text-center font-medium">
                      {t('rightPanel.stats.instructionsColChars')}
                    </th>
                    <th className="px-2 py-0.5 text-center font-medium last:pr-0">
                      {t('rightPanel.stats.instructionsColStatus')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((file) => {
                    const status = statusOf(file)
                    return (
                      <tr
                        key={file.path}
                        data-testid={`stats-instruction-${file.path}`}
                        data-status={status}
                        className={cn(
                          'border-t border-border/30',
                          status === 'blocked' && 'text-muted-foreground/60',
                        )}
                      >
                        <td
                          className="px-2 py-0.5 text-left max-w-[10rem] truncate font-mono first:pl-0"
                          title={file.path}
                          dir="ltr"
                        >
                          {file.path}
                        </td>
                        <td className="px-2 py-0.5 text-left">
                          {t(`rightPanel.stats.instructionsSource.${sourceKeyOf(file)}`)}
                        </td>
                        <td className="px-2 py-0.5 text-center tabular-nums">
                          {file.chars.toLocaleString(locale)}
                        </td>
                        <td
                          className={cn('px-2 py-0.5 text-center last:pr-0', STATUS_CLASS[status])}
                          data-testid={`stats-instruction-status-${status}`}
                        >
                          {t(`rightPanel.stats.instructionsStatus.${status}`)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </PanelBlock>
  )
}
