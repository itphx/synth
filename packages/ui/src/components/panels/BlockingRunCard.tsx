// BlockingRunCard: компактная карточка **блокирующего** прогона (ADR-111 §detach).
//
// Отдельный компонент, а не `RunCard`: `RunCard` типизирован под запись
// реестра (`BackgroundRunRecord`), а у блокирующего прогона ни статуса, ни
// команды/exit code нет — он ещё идёт внутри хода. Показываем только то, что
// есть: вид, имя, время работы и три действия — открыть, остановить, в фон.
//
// Оболочка — китовый `PanelCard` (единый вид карточек правых панелей).

import { useI18n } from '@/lib/i18n'
import { formatDuration } from '@/lib/formatStats'
import { Icon } from '@/components/icon/Icon'
import { PanelCard, type PanelCardAction, type PanelCardField } from '@/components/ui/PanelCard'
import type { BlockingRun } from '@/lib/api/synthApi'

/** Время работы блокирующего прогона от старта до «сейчас» (мс). */
export function blockingUptimeMs(run: BlockingRun, now: number): number | undefined {
  const started = Date.parse(run.startedAt ?? '')
  if (!Number.isFinite(started)) return undefined
  return Math.max(0, now - started)
}

/** Человеческое имя прогона: заголовок (команда/описание) или id. */
function runTitle(run: BlockingRun): string {
  return run.title || run.id
}

export interface BlockingRunCardProps {
  run: BlockingRun
  /** Текущее время (тикер раз в секунду). */
  now: number
  /** Идёт ли операция над записью (кнопки заблокированы). */
  busy: boolean
  /** PROP-154: архивный контекст — остановка/перенос в фон недоступны. */
  readOnly?: boolean
  /** Имя сессии-владельца. */
  sessionName: string
  /** Открыть: дочернюю сессию (`subagent`) или live-лог (`process`). */
  onOpen: () => void
  /** Остановить блокирующий прогон. */
  onStop: () => void
  /** Перевести в фон. */
  onDetach: () => void
}

/**
 * Карточка блокирующего прогона.
 *
 * Правила доступа в UI не дублируются: остановку/чтение решает сервер
 * (`403`/`404`), ошибка показывается тостом в обработчике.
 */
export function BlockingRunCard({
  run,
  now,
  busy,
  readOnly = false,
  sessionName,
  onOpen,
  onStop,
  onDetach,
}: BlockingRunCardProps) {
  const { t } = useI18n()
  const uptimeMs = blockingUptimeMs(run, now)
  const canOpen = run.kind === 'process' || Boolean(run.childSessionId)

  const fields: PanelCardField[] = [
    { label: t('processes.row.session'), value: sessionName },
  ]
  if (uptimeMs !== undefined) {
    fields.push({
      label: t('processes.row.uptime'),
      value: formatDuration(uptimeMs),
      testId: `processes-blocking-uptime-${run.id}`,
    })
  }

  const actions: PanelCardAction[] = [
    {
      key: 'detach',
      icon: 'download',
      label: t('processes.action.detach'),
      onClick: onDetach,
      disabled: busy || readOnly,
      testId: `processes-blocking-detach-${run.id}`,
    },
    {
      key: 'stop',
      icon: 'stop',
      label: t('processes.action.stop'),
      onClick: onStop,
      disabled: busy || readOnly,
      testId: `processes-blocking-stop-${run.id}`,
    },
  ]
  if (canOpen) {
    actions.push({
      key: 'open',
      icon: run.kind === 'process' ? 'eye' : 'arrow-right-s',
      label: t('processes.action.open'),
      onClick: onOpen,
      testId: `processes-blocking-open-${run.id}`,
    })
  }

  return (
    <PanelCard
      testId={`processes-blocking-item-${run.id}`}
      dataAttributes={{ 'data-kind': run.kind }}
      icon={run.kind === 'subagent' ? 'robot-2' : 'terminal-box'}
      title={runTitle(run)}
      status={{
        label: t('processes.status.running'),
        tone: 'primary',
        testId: `processes-blocking-status-${run.id}`,
        icon: <Icon name="loader-2" className="mr-1 inline size-3 animate-spin" />,
      }}
      details={{ fields, testId: `processes-blocking-details-${run.id}` }}
      actions={actions}
    />
  )
}
