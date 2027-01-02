/**
 * Пост-обработка DOM ссылками на файлы: общий шов для `MarkdownContent`
 * (ответы/реплики чата) и результата файлового тула (`ToolResultText`).
 *
 * Порядок прохода: снять прежние сгенерированные ссылки → собрать кандидатов
 * из DOM → проверить существование (`ensureFileExistence`, кэш с инвалидацией
 * по ревизии filesStore) → обернуть существующие пути ссылками и разметить
 * относительные markdown-ссылки.
 *
 * Возвращает значение контекста `ChatFileLinks` (для обработчика клика).
 */
import { useEffect, type RefObject } from 'react'
import { useChatFileLinks, type ChatFileLinks } from '@/components/chat/fileLinksContext'
import {
  ensureFileExistence,
  useFileExistenceRevision,
} from '@/lib/chat/fileExistence'
import {
  collectFilePathCandidates,
  linkifyFilePaths,
  relativizeFileAnchors,
  unwrapFileLinks,
} from '@/lib/markdown/fileLinks'

export interface FileLinksPassOptions {
  /**
   * Ключ содержимого: смена пересобирает разметку (HTML markdown / текст
   * результата тула).
   */
  contentKey: unknown
  /** Обходить `pre` (результат тула); по умолчанию блоки кода не трогаем. */
  includePre?: boolean
  /** Выключить проход (например, для не-файловых тулов). */
  enabled?: boolean
}

export function useFileLinksPass(
  containerRef: RefObject<HTMLElement | null>,
  { contentKey, includePre = false, enabled = true }: FileLinksPassOptions,
): ChatFileLinks | null {
  const links = useChatFileLinks()
  const projectId = links?.projectId ?? null
  const sessionId = links?.sessionId
  const revision = useFileExistenceRevision(projectId, sessionId)

  useEffect(() => {
    const container = containerRef.current
    if (!enabled || !projectId || !container) return
    let cancelled = false
    // Прежние ссылки снимаем: иначе пересборка не увидит уже обёрнутый текст,
    // а удалённый файл остался бы ссылкой.
    unwrapFileLinks(container)
    const candidates = collectFilePathCandidates(container, { includePre })
    if (candidates.length === 0) return
    void ensureFileExistence(projectId, candidates, sessionId)
      .then((existing) => {
        if (cancelled) return
        linkifyFilePaths(container, { existing, includePre })
        relativizeFileAnchors(container, existing)
      })
      .catch(() => {
        // Сеть/сервер недоступны — ссылок нет, разметка не ломается.
      })
    return () => {
      cancelled = true
    }
  }, [containerRef, enabled, projectId, sessionId, contentKey, includePre, revision])

  return links
}
