// TerminalFloatingButton: плавающая кнопка «Терминал» в чате (PROP-132, Ф4б).
//
// Показывается, если у активной сессии есть **хотя бы один** терминал
// (реестр терминалов + live-события `terminal.*`; завершённые тоже считаются —
// вкладку можно восстановить). Клик открывает вкладку терминалов сессии.

import React from 'react'

import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'
import { Icon } from '@/components/icon/Icon'
import { useTerminalLauncher } from '@/hooks/useTerminalLauncher'
import { ChatFloatingButton } from './ChatFloating'

export interface TerminalFloatingButtonProps {
  /** Сессия активного чата. */
  sessionId: string | undefined
  /** Проект сессии (нужен, если терминал придётся создавать). */
  projectId: string | undefined
  /** Позиция по горизонтали, как у кнопки промотки (left). */
  left?: number
}

export const TerminalFloatingButton: React.FC<TerminalFloatingButtonProps> = ({
  sessionId,
  projectId,
  left,
}) => {
  const { t } = useI18n()
  const { hasTerminal, open } = useTerminalLauncher(sessionId, projectId)

  if (!hasTerminal) return null

  return (
    <ChatFloatingButton
      data-testid="terminal-fab"
      className={cn('absolute bottom-[3.625rem] z-20', left == null ? 'right-6' : '')}
      style={left != null ? { left } : undefined}
      onClick={() => void open()}
      title={t('terminal.open')}
      aria-label={t('terminal.open')}
    >
      <Icon name="terminal-box" className="size-4" />
    </ChatFloatingButton>
  )
}
