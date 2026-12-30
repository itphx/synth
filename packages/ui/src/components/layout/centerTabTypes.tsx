// Реестр типов вкладок центра (PROP-165, этап 1).
//
// Внутренний (не публичный API): вместо `switch` в `CenterPanel` и `TAB_ICONS`
// в `CenterTabs`. Новый тип вкладки (например, `addon-panel` этапа 3)
// добавляется одной записью здесь, без правки рендера панели и стрипа.

import type { ReactNode } from 'react'
import type { CenterTab, CenterTabType } from '@/stores/useUIStore'
import { ChatTab } from '../chat/ChatTab'
import { FileViewerTab } from '../chat/FileViewerTab'
import { FileEditorTab } from '../chat/FileEditorTab'
import { CommitDetailTab } from '../chat/CommitDetailTab'
import { GitDiffTab } from '../chat/GitDiffTab'
import { PipelineTab } from '../pipelines/PipelineTab'
import { PipelineRunTab } from '../pipelines/PipelineRunTab'
import { TerminalView } from '../terminal/TerminalView'
import { TerminalSessionView } from '../terminal/TerminalSessionView'
import { ProcessLogTab } from '../processes/ProcessLogTab'
import { BlockingLogTab } from '../processes/BlockingLogTab'
import { AddonPanelTab } from '../addon/AddonPanelTab'

export interface CenterTabTypeDef {
  /** Имя иконки из реестра `components/icon/Icon`. */
  icon: string
  /** Содержимое вкладки. */
  render: (tab: CenterTab) => ReactNode
  /**
   * Keep-alive: неактивные вкладки этого типа в секции остаются смонтированными
   * (скрыты `hidden`), чтобы не терять своё состояние при переключении вкладок.
   * Нужно вкладкам с iframe (`addon-panel`): иначе панель аддона перезагружалась
   * бы на каждом переключении. Не указано — вкладка монтируется только активной.
   */
  keepAlive?: boolean
}

export const CENTER_TAB_TYPES: Record<CenterTabType, CenterTabTypeDef> = {
  chat: {
    icon: 'chat-new',
    // `key` — по вкладке: без него при переключении сессий тот же инстанс
    // `ChatTab` сохранял бы `useState` предыдущей сессии (например
    // `sessionOrigin='subagent'` → композер оставался бы заблокированным).
    render: (tab) => <ChatTab key={tab.id} tab={tab} />,
  },
  'file-viewer': {
    icon: 'file-3',
    render: (tab) => <FileViewerTab tab={tab} />,
  },
  'file-editor': {
    icon: 'edit-2',
    render: (tab) => <FileEditorTab tab={tab} />,
  },
  'commit-detail': {
    icon: 'git-commit',
    render: (tab) => <CommitDetailTab tab={tab} />,
  },
  // ADR-076 (этап 1): diff рабочего дерева.
  'git-diff': {
    icon: 'arrow-left-right',
    render: (tab) => <GitDiffTab tab={tab} />,
  },
  // ADR-101 (Э7): страницы пайплайна и прогона.
  pipeline: {
    icon: 'links-line',
    render: (tab) => <PipelineTab tab={tab} />,
  },
  'pipeline-run': {
    icon: 'time',
    render: (tab) => <PipelineRunTab tab={tab} />,
  },
  // PROP-132: вкладка терминала. Вкладка сессии — с переключателем
  // терминалов; одиночная — просто терминал.
  terminal: {
    icon: 'terminal-box',
    render: (tab) =>
      tab.data.sessionId ? <TerminalSessionView tab={tab} /> : <TerminalView tab={tab} />,
  },
  // Экран «Вывод процесса» (per-run: лог фонового прогона).
  'process-log': {
    icon: 'terminal-box',
    // ADR-111 §detach: у блокирующего прогона своя вкладка live-лога —
    // read-only поток, который читается до завершения прогона.
    render: (tab) =>
      tab.data.blockingRunId ? <BlockingLogTab tab={tab} /> : <ProcessLogTab tab={tab} />,
  },
  // PROP-165 §3: UI-панель аддона. Иконка по умолчанию — `rocket`; реальную
  // (если она есть в реестре иконок Synth) таб-стрип берёт из манифеста пака.
  // keep-alive: вкладка несёт iframe — держим смонтированной в секции, чтобы не
  // перезагружать панель аддона при переключении вкладок (`CenterPanel`).
  'addon-panel': {
    icon: 'rocket',
    keepAlive: true,
    render: (tab) => <AddonPanelTab key={tab.id} tab={tab} />,
  },
}
