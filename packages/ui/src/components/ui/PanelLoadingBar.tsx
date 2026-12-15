/**
 * Тонкая бегущая полоса-индикатор загрузки у верхней кромки панели.
 *
 * Абсолютно позиционирована (`absolute`) и не принимает события мыши —
 * находится вне потока и ничего не сдвигает. Родитель должен иметь
 * `position: relative` (это делает `PanelTab`).
 */
export function PanelLoadingBar() {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
      data-testid="panel-loading-bar"
      aria-hidden="true"
    >
      <div className="h-full w-1/3 min-w-8 rounded-full bg-primary animate-panel-progress" />
    </div>
  )
}
