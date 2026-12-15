import { cn } from '@/lib/utils'

import { Icon } from '../icon/Icon'
import { ChatFloatingButton } from './ChatFloating'

interface ScrollToBottomButtonProps {
  visible: boolean
  onClick: () => void
  /** Позиция по горизонтали (left). Если не задана — кнопка в правом углу (right-6). */
  left?: number
}

export function ScrollToBottomButton({ visible, onClick, left }: ScrollToBottomButtonProps) {
  if (!visible) return null

  return (
    <ChatFloatingButton
      onClick={onClick}
      data-testid="scroll-to-bottom"
      className={cn('absolute bottom-4 z-10', left == null ? 'right-6' : '')}
      style={left != null ? { left } : undefined}
    >
      <Icon name="arrow-down" className="size-4" />
    </ChatFloatingButton>
  )
}
