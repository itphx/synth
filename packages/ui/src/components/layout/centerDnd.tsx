// Общий DndContext для двух колонок центра (PROP-165, этап 1).
//
// `CenterWorkspace` создаёт один `DndContext` на рабочую область и раздаёт
// обработчики через контекст: `CenterTabs` внутри него рендерит только
// `SortableContext` своей колонки, а без контекста (standalone/тесты) —
// собственный `DndContext`.

import { createContext, useContext } from 'react'
import type { DragEndEvent, DragStartEvent, useSensors } from '@dnd-kit/core'
import type { CenterTab } from '@/stores/useUIStore'

export interface CenterDndHandlers {
  sensors: ReturnType<typeof useSensors>
  onDragStart: (event: DragStartEvent) => void
  onDragEnd: (event: DragEndEvent) => void
  activeDragTab: CenterTab | null
}

export const CenterDndContext = createContext<CenterDndHandlers | null>(null)

export function useCenterDnd(): CenterDndHandlers | null {
  return useContext(CenterDndContext)
}
