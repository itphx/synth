/**
 * Результат тула: `<pre>` с ANSI-раскраской и кликабельными путями файлов.
 *
 * Для файловых тулов (`fileLinks: true`) пути существующих файлов workspace
 * оборачиваются ссылками `a[data-file-path]` (та же пост-обработка, что у
 * markdown в чате, с `includePre: true`) — клик открывает preview-вкладку
 * справа от активной через контекст `ChatFileLinks`.
 */
import { useRef, type MouseEvent } from 'react'
import { AnsiText } from '@/components/ansi/AnsiText'
import { useFileLinksPass } from '@/hooks/useFileLinks'

interface ToolResultTextProps {
  text: string
  isError?: boolean
  /** Файловый тул: путь к существующему файлу в результате становится ссылкой. */
  fileLinks?: boolean
}

export function ToolResultText({ text, isError, fileLinks = false }: ToolResultTextProps) {
  const preRef = useRef<HTMLPreElement | null>(null)
  const links = useFileLinksPass(preRef, {
    contentKey: text,
    includePre: true,
    enabled: fileLinks,
  })

  const handleClick = (event: MouseEvent<HTMLPreElement>) => {
    if (!fileLinks || !links) return
    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest<HTMLAnchorElement>('a[data-file-path]')
    if (!anchor) return
    event.preventDefault()
    event.stopPropagation()
    const path = anchor.getAttribute('data-file-path')
    if (path) links.openPath(path)
  }

  return (
    <pre
      ref={preRef}
      onClick={handleClick}
      className={`text-xs whitespace-pre-wrap overflow-x-auto font-mono ${
        isError ? 'text-status-error' : 'text-muted-foreground'
      }`}
      data-testid="tool-call-result-text"
    >
      <AnsiText text={text} colors testId="tool-call-result-ansi" />
    </pre>
  )
}
