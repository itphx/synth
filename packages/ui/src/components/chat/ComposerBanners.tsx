import { ContextWarningPanel } from './ContextWarningPanel'
import { InstructionsWarningPanel } from './InstructionsWarningPanel'

/**
 * Баннеры над композером — одним слотом.
 *
 * У `SessionComposer` слот `banner` один, а предупреждений два: заполнение
 * контекстного окна и разросшиеся проектные инструкции. Композиция живёт здесь,
 * а не фрагментом в `ChatTab`: чат-вкладка и без того большой файл, и каждый
 * новый баннер не должен её удлинять. Каждый баннер сам решает, показываться ли
 * (оба возвращают `null`, когда показывать нечего).
 */
export function ComposerBanners({ sessionId }: { sessionId: string }) {
  return (
    <>
      <ContextWarningPanel sessionId={sessionId} />
      <InstructionsWarningPanel sessionId={sessionId} />
    </>
  )
}
