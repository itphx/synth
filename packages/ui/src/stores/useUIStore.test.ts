import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// persist (zustand) захватывает localStorage при импорте стора, а Node/vitest без
// --localstorage-file его не даёт — ставим заглушку до импорта useUIStore.
const storage = vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
  return ls
})

import { useUIStore, OTHER_PROJECTS_COLLAPSE_KEY, type CenterTab } from './useUIStore'
import { useFilesStore } from './filesStore'
import { CHAT_SCALE_DEFAULT, CHAT_SCALE_STORAGE_KEY, readChatScale } from '@/lib/uiScale'

const tab = (id: string, title = id): CenterTab => ({
  id,
  type: 'chat',
  title,
  data: { sessionId: id },
})

describe('useUIStore.openTab', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({
      centerTabs: [],
      activeCenterTabId: null,
      mobileLeftOpen: true,
      mobileRightOpen: true,
    })
  })

  it('новая вкладка: активирует её и сворачивает мобильную левую панель', () => {
    useUIStore.getState().openTab(tab('chat-1'))

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['chat-1'])
    expect(s.activeCenterTabId).toBe('chat-1')
    expect(s.mobileLeftOpen).toBe(false)
    // правая панель не затрагивается
    expect(s.mobileRightOpen).toBe(true)
  })

  it('существующая вкладка: обновляет title, активирует и сворачивает левую панель', () => {
    useUIStore.setState({ centerTabs: [tab('chat-1', 'Старое')] })
    useUIStore.getState().openTab(tab('chat-1', 'Новое'))

    const s = useUIStore.getState()
    expect(s.centerTabs).toHaveLength(1)
    expect(s.centerTabs[0].title).toBe('Новое')
    expect(s.activeCenterTabId).toBe('chat-1')
    expect(s.mobileLeftOpen).toBe(false)
    expect(s.mobileRightOpen).toBe(true)
  })

  it('существующая вкладка: данные сливаются (старые ключи сохраняются, новые перекрывают)', () => {
    useUIStore.setState({
      centerTabs: [
        {
          id: 'file-p1/a.ts',
          type: 'file-viewer',
          title: 'a.ts',
          data: { projectId: 'p1', filePath: 'a.ts', viewMode: 'source' },
        },
      ],
    })

    useUIStore.getState().openTab({
      id: 'file-p1/a.ts',
      type: 'file-viewer',
      title: 'a.ts',
      data: { projectId: 'p1', filePath: 'a.ts', viewMode: 'diff' },
    })

    const data = useUIStore.getState().centerTabs[0]!.data
    // Старый ключ не потерян, новый — перекрыл прежнее значение.
    expect(data.filePath).toBe('a.ts')
    expect(data.projectId).toBe('p1')
    expect(data.viewMode).toBe('diff')
  })

  it('существующая вкладка: частичные данные не стирают остальные ключи', () => {
    useUIStore.setState({
      centerTabs: [
        {
          id: 'chat-1',
          type: 'chat',
          title: 'S',
          data: { sessionId: 's1', terminalId: 't1' },
        },
      ],
    })

    useUIStore.getState().openTab({
      id: 'chat-1',
      type: 'chat',
      title: 'S',
      data: { sessionId: 's1' },
    })

    expect(useUIStore.getState().centerTabs[0]!.data.terminalId).toBe('t1')
  })
})

/**
 * Закрепление мобильной панели: runtime-состояние (не персистится), эксклюзивное,
 * и навигация по вкладкам закреплённую панель не закрывает.
 */
describe('useUIStore — закрепление мобильных панелей', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({
      centerTabs: [],
      activeCenterTabId: null,
      mobileLeftOpen: false,
      mobileRightOpen: false,
      mobileLeftPinned: false,
      mobileRightPinned: false,
    })
  })

  it('по умолчанию обе панели не закреплены', () => {
    const s = useUIStore.getState()
    expect(s.mobileLeftPinned).toBe(false)
    expect(s.mobileRightPinned).toBe(false)
  })

  it('закрепление эксклюзивно: левая снимает правую и наоборот', () => {
    useUIStore.getState().setMobileLeftPinned(true)
    expect(useUIStore.getState().mobileLeftPinned).toBe(true)
    expect(useUIStore.getState().mobileRightPinned).toBe(false)

    useUIStore.getState().setMobileRightPinned(true)
    expect(useUIStore.getState().mobileRightPinned).toBe(true)
    expect(useUIStore.getState().mobileLeftPinned).toBe(false)

    useUIStore.getState().setMobileRightPinned(false)
    expect(useUIStore.getState().mobileRightPinned).toBe(false)
  })

  it('openTab не закрывает закреплённую левую панель', () => {
    useUIStore.setState({ mobileLeftOpen: true, mobileLeftPinned: true })

    useUIStore.getState().openTab(tab('chat-1'))

    expect(useUIStore.getState().mobileLeftOpen).toBe(true)
  })

  it('openTab не закрывает закреплённую левую панель и для существующей вкладки', () => {
    useUIStore.setState({
      centerTabs: [tab('chat-1', 'Старое')],
      mobileLeftOpen: true,
      mobileLeftPinned: true,
    })

    useUIStore.getState().openTab(tab('chat-1', 'Новое'))

    expect(useUIStore.getState().mobileLeftOpen).toBe(true)
  })

  it('openTab закрывает незакреплённую левую панель', () => {
    useUIStore.setState({ mobileLeftOpen: true, mobileLeftPinned: false })

    useUIStore.getState().openTab(tab('chat-1'))

    expect(useUIStore.getState().mobileLeftOpen).toBe(false)
  })

  it('закрепление не попадает в persist', () => {
    useUIStore.getState().setMobileLeftPinned(true)

    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect('mobileLeftPinned' in persisted).toBe(false)
    expect('mobileRightPinned' in persisted).toBe(false)
    expect(storage.getItem('synth-ui-settings') ?? '').not.toContain('mobileLeftPinned')
  })
})

// Выделенный проект (runtime-навигация): снимается при переходе в сессию.
describe('useUIStore.selectedProjectId', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({
      centerTabs: [],
      activeCenterTabId: null,
      selectedProjectId: null,
    })
  })

  it('selectProject выделяет проект и снимает выделение', () => {
    useUIStore.getState().selectProject('p1')
    expect(useUIStore.getState().selectedProjectId).toBe('p1')

    useUIStore.getState().selectProject(null)
    expect(useUIStore.getState().selectedProjectId).toBe(null)
  })

  it('открытие chat-таба снимает выделение проекта', () => {
    useUIStore.getState().selectProject('p1')
    useUIStore.getState().openTab(tab('chat-1'))

    expect(useUIStore.getState().selectedProjectId).toBe(null)
  })

  it('открытие существующей chat-вкладки тоже снимает выделение', () => {
    useUIStore.setState({ centerTabs: [tab('chat-1')] })
    useUIStore.getState().selectProject('p1')
    useUIStore.getState().openTab(tab('chat-1'))

    expect(useUIStore.getState().selectedProjectId).toBe(null)
  })

  it('переключение на chat-таб снимает выделение проекта', () => {
    useUIStore.setState({ centerTabs: [tab('chat-1')] })
    useUIStore.getState().selectProject('p1')
    useUIStore.getState().setActiveCenterTab('chat-1')

    expect(useUIStore.getState().selectedProjectId).toBe(null)
  })

  it('не-chat вкладка выделение не снимает', () => {
    useUIStore.setState({
      centerTabs: [
        { id: 'f1', type: 'file-viewer', title: 'a', data: { projectId: 'p1', filePath: 'a.ts' } },
      ],
    })
    useUIStore.getState().selectProject('p1')
    useUIStore.getState().setActiveCenterTab('f1')

    expect(useUIStore.getState().selectedProjectId).toBe('p1')
  })

  it('выделение не персистится (runtime-навигация)', () => {
    useUIStore.getState().selectProject('p1')

    const raw = storage.getItem('synth-ui-settings') ?? ''
    expect(raw).not.toContain('selectedProjectId')
  })
})

describe('useUIStore.onlyActiveProject (variant C)', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ onlyActiveProject: false })
  })

  it('OTHER_PROJECTS_COLLAPSE_KEY экспортируется', () => {
    expect(OTHER_PROJECTS_COLLAPSE_KEY).toBe('__others__')
  })

  it('setOnlyActiveProject меняет значение', () => {
    useUIStore.getState().setOnlyActiveProject(true)
    expect(useUIStore.getState().onlyActiveProject).toBe(true)
    useUIStore.getState().setOnlyActiveProject(false)
    expect(useUIStore.getState().onlyActiveProject).toBe(false)
  })

  it('partialize включает onlyActiveProject', () => {
    useUIStore.setState({ onlyActiveProject: true })
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.onlyActiveProject).toBe(true)
  })

  it('persist: значение переживает rehydrate', async () => {
    useUIStore.setState({ onlyActiveProject: true })
    await useUIStore.persist.rehydrate()
    expect(useUIStore.getState().onlyActiveProject).toBe(true)
  })

  it('merge старого persisted без поля → false (аддитивность)', async () => {
    useUIStore.setState({ onlyActiveProject: false })
    storage.clear()
    storage.setItem('synth-ui-settings', JSON.stringify({ state: { leftPanelTab: 'files' }, version: 0 }))
    await useUIStore.persist.rehydrate()
    expect(useUIStore.getState().onlyActiveProject).toBe(false)
    expect(useUIStore.getState().leftPanelTab).toBe('files')
  })
})

describe('useUIStore.remapFileTabs', () => {
  const fileViewer = (projectId: string, filePath: string): CenterTab => ({
    id: `file-${projectId}/${filePath}`,
    type: 'file-viewer',
    title: filePath.split('/').pop() ?? filePath,
    data: { projectId, filePath },
  })

  const fileEditor = (projectId: string, filePath: string): CenterTab => ({
    id: `edit-${projectId}/${filePath}`,
    type: 'file-editor',
    title: filePath.split('/').pop() ?? filePath,
    data: { projectId, filePath },
    editingState: 'dirty',
  })

  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ centerTabs: [], activeCenterTabId: null })
  })

  it('viewer: переименование файла, ремап активной вкладки', () => {
    useUIStore.setState({
      centerTabs: [fileViewer('p1', 'a.txt')],
      activeCenterTabId: 'file-p1/a.txt',
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'b.txt')

    const s = useUIStore.getState()
    expect(s.centerTabs[0].id).toBe('file-p1/b.txt')
    expect(s.centerTabs[0].title).toBe('b.txt')
    expect(s.centerTabs[0].data.filePath).toBe('b.txt')
    expect(s.activeCenterTabId).toBe('file-p1/b.txt')
  })

  it('editor: смена проекта, префикс edit- и сохранение editingState', () => {
    useUIStore.setState({ centerTabs: [fileEditor('p1', 'a.txt')], activeCenterTabId: null })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p2', 'a.txt')

    const s = useUIStore.getState()
    expect(s.centerTabs[0].id).toBe('edit-p2/a.txt')
    expect(s.centerTabs[0].data.projectId).toBe('p2')
    expect(s.centerTabs[0].data.filePath).toBe('a.txt')
    expect(s.centerTabs[0].editingState).toBe('dirty')
  })

  it('каталог: перемап вкладок-потомков, посторонняя вкладка не тронута', () => {
    useUIStore.setState({
      centerTabs: [
        fileViewer('p1', 'src/a.ts'),
        fileEditor('p1', 'src/nested/b.ts'),
        fileViewer('p1', 'other/c.ts'),
      ],
      activeCenterTabId: 'file-p1/src/a.ts',
    })

    useUIStore.getState().remapFileTabs('p1', 'src', 'p1', 'lib')

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual([
      'file-p1/lib/a.ts',
      'edit-p1/lib/nested/b.ts',
      'file-p1/other/c.ts',
    ])
    expect(s.centerTabs[1].data.filePath).toBe('lib/nested/b.ts')
    expect(s.centerTabs[1].title).toBe('b.ts')
    expect(s.activeCenterTabId).toBe('file-p1/lib/a.ts')
  })

  it('нерелевантный путь не меняет состояние (та же ссылка)', () => {
    const tabs = [fileViewer('p1', 'a.txt'), tab('chat-x')]
    useUIStore.setState({ centerTabs: tabs, activeCenterTabId: 'chat-x' })

    useUIStore.getState().remapFileTabs('p1', 'missing.txt', 'p2', 'x.txt')

    expect(useUIStore.getState().centerTabs).toBe(tabs)
    expect(useUIStore.getState().activeCenterTabId).toBe('chat-x')
  })

  it('ремап неактивной вкладки не меняет activeCenterTabId', () => {
    useUIStore.setState({
      centerTabs: [fileViewer('p1', 'a.txt'), fileViewer('p1', 'b.txt')],
      activeCenterTabId: 'file-p1/b.txt',
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'c.txt')

    const s = useUIStore.getState()
    expect(s.activeCenterTabId).toBe('file-p1/b.txt')
    expect(s.centerTabs[0].id).toBe('file-p1/c.txt')
  })

  it('коллизия id: чужая вкладка удаляется, перемапленная остаётся с editingState', () => {
    useUIStore.setState({
      centerTabs: [fileEditor('p1', 'a.txt'), fileEditor('p1', 'b.txt')],
      activeCenterTabId: 'edit-p1/b.txt',
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'b.txt')

    const s = useUIStore.getState()
    expect(s.centerTabs).toHaveLength(1)
    expect(s.centerTabs[0].id).toBe('edit-p1/b.txt')
    expect(s.centerTabs[0].data.filePath).toBe('b.txt')
    expect(s.centerTabs[0].editingState).toBe('dirty')
    // Активной была удалённая чужая — ею стала перемапленная с тем же id.
    expect(s.activeCenterTabId).toBe('edit-p1/b.txt')
  })

  it('коллизия id: активная посторонняя вкладка сохраняется', () => {
    useUIStore.setState({
      centerTabs: [fileViewer('p1', 'a.txt'), fileViewer('p1', 'b.txt'), fileViewer('p1', 'c.txt')],
      activeCenterTabId: 'file-p1/c.txt',
    })

    useUIStore.getState().remapFileTabs('p1', 'a.txt', 'p1', 'b.txt')

    const s = useUIStore.getState()
    expect(s.centerTabs.map((t) => t.id)).toEqual(['file-p1/b.txt', 'file-p1/c.txt'])
    expect(s.activeCenterTabId).toBe('file-p1/c.txt')
  })
})

describe('useUIStore.closeTab — очистка черновика', () => {  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ centerTabs: [], activeCenterTabId: null })
    useFilesStore.setState({ draftContents: {} })
  })

  it('file-editor: закрытие очищает черновик', () => {
    const editor: CenterTab = {
      id: 'edit-p1/a.txt',
      type: 'file-editor',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'a.txt' },
      editingState: 'dirty',
    }
    useUIStore.setState({ centerTabs: [editor], activeCenterTabId: editor.id })
    useFilesStore.setState({ draftContents: { 'p1::a.txt': 'changed' } })

    useUIStore.getState().closeTab(editor.id)

    expect(useUIStore.getState().centerTabs).toHaveLength(0)
    expect(useFilesStore.getState().draftContents['p1::a.txt']).toBeUndefined()
  })

  it('file-viewer: закрытие тоже очищает черновик', () => {
    const viewer: CenterTab = {
      id: 'file-p1/a.txt',
      type: 'file-viewer',
      title: 'a.txt',
      data: { projectId: 'p1', filePath: 'a.txt' },
    }
    useUIStore.setState({ centerTabs: [viewer], activeCenterTabId: viewer.id })
    useFilesStore.setState({ draftContents: { 'p1::a.txt': 'changed' } })

    useUIStore.getState().closeTab(viewer.id)

    expect(useFilesStore.getState().draftContents['p1::a.txt']).toBeUndefined()
  })

  it('chat-вкладка: черновики не затрагиваются', () => {
    useUIStore.setState({ centerTabs: [tab('chat-1')], activeCenterTabId: 'chat-1' })
    useFilesStore.setState({ draftContents: { 'p1::a.txt': 'changed' } })

    useUIStore.getState().closeTab('chat-1')

    expect(useFilesStore.getState().draftContents['p1::a.txt']).toBe('changed')
  })
})

describe('useUIStore.scheduleDraft — deep-link в «Шедулер»', () => {
  const draft = {
    name: 'Memory: reindex project',
    projectId: 'p1',
    pipelineId: 'pl_1',
    payload: { sessionId: 's1' },
    cron: '0 3 * * *',
  }

  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ scheduleDraft: null })
  })

  it('setScheduleDraft меняет значение и очищает', () => {
    useUIStore.getState().setScheduleDraft(draft)
    expect(useUIStore.getState().scheduleDraft).toEqual(draft)

    useUIStore.getState().setScheduleDraft(null)
    expect(useUIStore.getState().scheduleDraft).toBeNull()
  })

  it('runtime-поле не попадает в partialize', () => {
    useUIStore.getState().setScheduleDraft(draft)
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect('scheduleDraft' in persisted).toBe(false)
  })

  it('черновик не пишется в localStorage', () => {
    useUIStore.getState().setScheduleDraft(draft)
    expect(storage.getItem('synth-ui-settings') ?? '').not.toContain('scheduleDraft')
  })
})

/**
 * Плотность ленты чата (первая ось режимов отображения): пользовательская
 * настройка, персистится; неизвестное значение при восстановлении — `normal`.
 */
describe('useUIStore.chatDensity', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ chatDensity: 'normal' })
  })

  async function rehydrateWith(chatDensity: unknown): Promise<void> {
    storage.setItem('synth-ui-settings', JSON.stringify({ state: { chatDensity }, version: 0 }))
    await useUIStore.persist.rehydrate()
  }

  it('попадает в partialize (персистится)', () => {
    useUIStore.setState({ chatDensity: 'compact' })
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.chatDensity).toBe('compact')
  })

  it('восстанавливает сохранённое значение compact', async () => {
    await rehydrateWith('compact')
    expect(useUIStore.getState().chatDensity).toBe('compact')
  })

  it('неизвестное значение сбрасывается в normal', async () => {
    await rehydrateWith('ultra')
    expect(useUIStore.getState().chatDensity).toBe('normal')
  })

  it('отсутствующее значение — normal', async () => {
    await rehydrateWith(undefined)
    expect(useUIStore.getState().chatDensity).toBe('normal')
  })

  it('normal восстанавливается как есть', async () => {
    await rehydrateWith('normal')
    expect(useUIStore.getState().chatDensity).toBe('normal')
  })
})

/**
 * Вид ленты чата (вторая ось режимов отображения): пользовательская настройка,
 * персистится; `feed` восстанавливается только по явному значению, иначе
 * подробный вид.
 */
describe('useUIStore.chatViewMode', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ chatViewMode: 'detailed' })
  })

  async function rehydrateWith(chatViewMode: unknown): Promise<void> {
    storage.setItem('synth-ui-settings', JSON.stringify({ state: { chatViewMode }, version: 0 }))
    await useUIStore.persist.rehydrate()
  }

  it('попадает в partialize (персистится)', () => {
    useUIStore.setState({ chatViewMode: 'feed' })
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.chatViewMode).toBe('feed')
  })

  it('восстанавливает сохранённое значение feed', async () => {
    await rehydrateWith('feed')
    expect(useUIStore.getState().chatViewMode).toBe('feed')
  })

  it('неизвестное значение сбрасывается в detailed', async () => {
    await rehydrateWith('bubbles')
    expect(useUIStore.getState().chatViewMode).toBe('detailed')
  })

  it('отсутствующее значение — detailed', async () => {
    await rehydrateWith(undefined)
    expect(useUIStore.getState().chatViewMode).toBe('detailed')
  })

  it('detailed восстанавливается как есть', async () => {
    await rehydrateWith('detailed')
    expect(useUIStore.getState().chatViewMode).toBe('detailed')
  })
})

/**
 * Рендер сообщений пользователя: пользовательская настройка, персистится;
 * по умолчанию — markdown-разметка, неизвестное значение при восстановлении —
 * тоже `markdown`.
 */
describe('useUIStore.userMessageMarkdown', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ userMessageMarkdown: 'markdown' })
  })

  async function rehydrateWith(userMessageMarkdown: unknown): Promise<void> {
    storage.setItem(
      'synth-ui-settings',
      JSON.stringify({ state: { userMessageMarkdown }, version: 0 }),
    )
    await useUIStore.persist.rehydrate()
  }

  it('значение по умолчанию — markdown', () => {
    expect(useUIStore.getState().userMessageMarkdown).toBe('markdown')
  })

  it('экшен переключает режим', () => {
    useUIStore.getState().setUserMessageMarkdown('plain')
    expect(useUIStore.getState().userMessageMarkdown).toBe('plain')
  })

  it('попадает в partialize (персистится)', () => {
    useUIStore.setState({ userMessageMarkdown: 'plain' })
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.userMessageMarkdown).toBe('plain')
  })

  it('восстанавливает сохранённое значение plain', async () => {
    await rehydrateWith('plain')
    expect(useUIStore.getState().userMessageMarkdown).toBe('plain')
  })

  it('неизвестное значение сбрасывается в markdown', async () => {
    await rehydrateWith('rich-text')
    expect(useUIStore.getState().userMessageMarkdown).toBe('markdown')
  })

  it('отсутствующее значение — markdown', async () => {
    await rehydrateWith(undefined)
    expect(useUIStore.getState().userMessageMarkdown).toBe('markdown')
  })

  it('markdown восстанавливается как есть', async () => {
    await rehydrateWith('markdown')
    expect(useUIStore.getState().userMessageMarkdown).toBe('markdown')
  })
})

/**
 * Режим рендера диаграмм Mermaid: пользовательская настройка, персистится;
 * `svg`/`ascii`/`off` восстанавливаются только по явному значению, иначе SVG
 * (значение по умолчанию).
 */
describe('useUIStore.mermaidRenderingMode', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ mermaidRenderingMode: 'svg' })
  })

  async function rehydrateWith(mermaidRenderingMode: unknown): Promise<void> {
    storage.setItem(
      'synth-ui-settings',
      JSON.stringify({ state: { mermaidRenderingMode }, version: 0 }),
    )
    await useUIStore.persist.rehydrate()
  }

  it('значение по умолчанию — svg', () => {
    expect(useUIStore.getState().mermaidRenderingMode).toBe('svg')
  })

  it('экшен переключает режим', () => {
    useUIStore.getState().setMermaidRenderingMode('ascii')
    expect(useUIStore.getState().mermaidRenderingMode).toBe('ascii')
    useUIStore.getState().setMermaidRenderingMode('off')
    expect(useUIStore.getState().mermaidRenderingMode).toBe('off')
  })

  it('попадает в partialize (персистится)', () => {
    useUIStore.setState({ mermaidRenderingMode: 'ascii' })
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.mermaidRenderingMode).toBe('ascii')
  })

  it('восстанавливает сохранённое значение ascii', async () => {
    await rehydrateWith('ascii')
    expect(useUIStore.getState().mermaidRenderingMode).toBe('ascii')
  })

  it('восстанавливает сохранённое значение off', async () => {
    await rehydrateWith('off')
    expect(useUIStore.getState().mermaidRenderingMode).toBe('off')
  })

  it('неизвестное значение сбрасывается в svg', async () => {
    await rehydrateWith('rich-text')
    expect(useUIStore.getState().mermaidRenderingMode).toBe('svg')
  })

  it('отсутствующее значение — svg', async () => {
    await rehydrateWith(undefined)
    expect(useUIStore.getState().mermaidRenderingMode).toBe('svg')
  })

  it('svg восстанавливается как есть', async () => {
    await rehydrateWith('svg')
    expect(useUIStore.getState().mermaidRenderingMode).toBe('svg')
  })
})

/**
 * Ширина чтения markdown в просмотрщике файла: пользовательская настройка,
 * персистится; `full` восстанавливается только по явному значению, иначе
 * колонка (значение по умолчанию).
 */
describe('useUIStore.fileViewerWidth', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ fileViewerWidth: 'column' })
  })

  async function rehydrateWith(fileViewerWidth: unknown): Promise<void> {
    storage.setItem('synth-ui-settings', JSON.stringify({ state: { fileViewerWidth }, version: 0 }))
    await useUIStore.persist.rehydrate()
  }

  it('попадает в partialize (персистится)', () => {
    useUIStore.setState({ fileViewerWidth: 'full' })
    const partialize = useUIStore.persist.getOptions().partialize
    expect(partialize).toBeTypeOf('function')
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.fileViewerWidth).toBe('full')
  })

  it('setFileViewerWidth меняет значение', () => {
    useUIStore.getState().setFileViewerWidth('full')
    expect(useUIStore.getState().fileViewerWidth).toBe('full')

    useUIStore.getState().setFileViewerWidth('column')
    expect(useUIStore.getState().fileViewerWidth).toBe('column')
  })

  it('восстанавливает сохранённое значение full', async () => {
    await rehydrateWith('full')
    expect(useUIStore.getState().fileViewerWidth).toBe('full')
  })

  it('неизвестное значение сбрасывается в column', async () => {
    await rehydrateWith('wide')
    expect(useUIStore.getState().fileViewerWidth).toBe('column')
  })

  it('отсутствующее значение — column', async () => {
    await rehydrateWith(undefined)
    expect(useUIStore.getState().fileViewerWidth).toBe('column')
  })

  it('column восстанавливается как есть', async () => {
    await rehydrateWith('column')
    expect(useUIStore.getState().fileViewerWidth).toBe('column')
  })
})

describe('useUIStore.chatScale', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ chatScale: CHAT_SCALE_DEFAULT })
    document.documentElement.style.removeProperty('--chat-scale')
    document.documentElement.style.removeProperty('--ui-scale')
  })

  afterEach(() => {
    vi.useRealTimers()
    document.documentElement.style.removeProperty('--chat-scale')
    document.documentElement.style.removeProperty('--ui-scale')
  })

  it('инициализируется сохранённым значением при создании стора', async () => {
    storage.setItem(CHAT_SCALE_STORAGE_KEY, '1.25')
    expect(readChatScale()).toBe(1.25)

    vi.resetModules()
    const fresh = await import('./useUIStore')

    expect(fresh.useUIStore.getState().chatScale).toBe(1.25)
  })

  it('сеттер применяет и персистит значение (debounce)', () => {
    vi.useFakeTimers()

    useUIStore.getState().setChatScale(1.2)

    expect(useUIStore.getState().chatScale).toBe(1.2)
    expect(document.documentElement.style.getPropertyValue('--chat-scale')).toBe('1.2')
    expect(storage.getItem(CHAT_SCALE_STORAGE_KEY)).toBeNull()

    vi.advanceTimersByTime(300)
    expect(storage.getItem(CHAT_SCALE_STORAGE_KEY)).toBe('1.2')
  })

  it('не входит в partialize (живёт в localStorage, как uiScale)', () => {
    const partialize = useUIStore.persist.getOptions().partialize
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>
    expect(persisted.chatScale).toBeUndefined()
    expect(persisted.uiScale).toBeUndefined()
  })

  it('независим от общего масштаба UI', () => {
    useUIStore.getState().setChatScale(1.3)
    expect(useUIStore.getState().uiScale).not.toBe(1.3)
    expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('')

    useUIStore.getState().setUiScale(0.9)
    expect(useUIStore.getState().chatScale).toBe(1.3)
    expect(document.documentElement.style.getPropertyValue('--chat-scale')).toBe('1.3')
  })
})

/**
 * Серверные умолчания вида/плотности ленты: применяются только при отсутствии
 * личного выбора (localStorage persist, явный выбор, значение профиля).
 */
describe('useUIStore — серверные умолчания отображения ленты', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ chatViewMode: 'detailed', chatDensity: 'normal' })
  })

  it('без личного выбора применяет оба серверных значения', () => {
    useUIStore.getState().setServerChatDisplayDefaults({ viewMode: 'feed', density: 'compact' })

    expect(useUIStore.getState().chatViewMode).toBe('feed')
    expect(useUIStore.getState().chatDensity).toBe('compact')
  })

  it('null и неизвестные значения не меняют стор', () => {
    useUIStore.getState().setServerChatDisplayDefaults({ viewMode: null, density: null })
    expect(useUIStore.getState().chatViewMode).toBe('detailed')
    expect(useUIStore.getState().chatDensity).toBe('normal')

    useUIStore.getState().setServerChatDisplayDefaults({
      viewMode: 'bubbles' as never,
      density: 'ultra' as never,
    })
    expect(useUIStore.getState().chatViewMode).toBe('detailed')
    expect(useUIStore.getState().chatDensity).toBe('normal')
  })

  it('явный выбор пользователя важнее серверных умолчаний', () => {
    useUIStore.getState().setChatViewMode('detailed')
    useUIStore.getState().setServerChatDisplayDefaults({ viewMode: 'feed' })

    expect(useUIStore.getState().chatViewMode).toBe('detailed')
  })

  it('значение из профиля применяется и блокирует серверное умолчание', () => {
    useUIStore.getState().applyPersonalChatDisplay({ density: 'compact' })
    expect(useUIStore.getState().chatDensity).toBe('compact')

    useUIStore.getState().setServerChatDisplayDefaults({ density: 'normal' })
    expect(useUIStore.getState().chatDensity).toBe('compact')
  })

  it('сохранённый в persist личный выбор важнее серверного (свежий стор)', async () => {
    storage.setItem(
      'synth-ui-settings',
      JSON.stringify({ state: { chatViewMode: 'detailed' }, version: 0 }),
    )
    vi.resetModules()
    const fresh = await import('./useUIStore')

    fresh.useUIStore.getState().setServerChatDisplayDefaults({ viewMode: 'feed' })

    expect(fresh.useUIStore.getState().chatViewMode).toBe('detailed')
  })
})

/**
 * Персист раскрытых сводок и развёрнутой панели: состояние ленты переживает
 * перезагрузку, но не разрастается (`pruneChatViewState` + предел 200 ключей).
 */
describe('useUIStore — персист раскрытых сводок и развёрнутой панели', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({ expandedChatGroup: null, revealedServiceGroups: [] })
  })

  it('toggleChatExpanded: null → ключ, тот же ключ → null, другой → новый', () => {
    const store = useUIStore.getState()
    store.toggleChatExpanded('turn:t1')
    expect(useUIStore.getState().expandedChatGroup).toBe('turn:t1')

    store.toggleChatExpanded('turn:t1')
    expect(useUIStore.getState().expandedChatGroup).toBeNull()

    store.toggleChatExpanded('turn:t1')
    store.toggleChatExpanded('turn:t2')
    expect(useUIStore.getState().expandedChatGroup).toBe('turn:t2')
  })

  it('toggleServiceRevealed: добавляет и снимает ключ', () => {
    useUIStore.getState().toggleServiceRevealed('turn:t1')
    expect(useUIStore.getState().revealedServiceGroups).toEqual(['turn:t1'])

    useUIStore.getState().toggleServiceRevealed('turn:t1')
    expect(useUIStore.getState().revealedServiceGroups).toEqual([])
  })

  it('pruneChatViewState убирает ключи, которых больше нет в ленте', () => {
    useUIStore.setState({
      expandedChatGroup: 'turn:old',
      revealedServiceGroups: ['turn:old', 'turn:keep'],
    })

    useUIStore.getState().pruneChatViewState(['turn:keep', 'turn:new'])

    const s = useUIStore.getState()
    expect(s.expandedChatGroup).toBeNull()
    expect(s.revealedServiceGroups).toEqual(['turn:keep'])
  })

  it('pruneChatViewState сохраняет существующий разворот и не будит подписчиков зря', () => {
    useUIStore.setState({ expandedChatGroup: 'turn:keep', revealedServiceGroups: [] })
    const before = useUIStore.getState()

    useUIStore.getState().pruneChatViewState(['turn:keep'])

    const after = useUIStore.getState()
    expect(after.expandedChatGroup).toBe('turn:keep')
    expect(after.revealedServiceGroups).toBe(before.revealedServiceGroups)
  })

  it('раскрытые сводки ограничены 200 последними ключами', () => {
    for (let i = 0; i < 205; i += 1) {
      useUIStore.getState().toggleServiceRevealed(`turn:${i}`)
    }

    const revealed = useUIStore.getState().revealedServiceGroups
    expect(revealed).toHaveLength(200)
    expect(revealed[0]).toBe('turn:5')
    expect(revealed[revealed.length - 1]).toBe('turn:204')
  })

  it('оба поля входят в partialize', () => {
    useUIStore.setState({
      expandedChatGroup: 'turn:t1',
      revealedServiceGroups: ['turn:t2'],
    })
    const partialize = useUIStore.persist.getOptions().partialize
    const persisted = partialize!(useUIStore.getState()) as Record<string, unknown>

    expect(persisted.expandedChatGroup).toBe('turn:t1')
    expect(persisted.revealedServiceGroups).toEqual(['turn:t2'])
  })

  it('persist: значения переживают rehydrate', async () => {
    useUIStore.setState({
      expandedChatGroup: 'turn:t1',
      revealedServiceGroups: ['turn:t2', 'turn:t3'],
    })

    await useUIStore.persist.rehydrate()

    const s = useUIStore.getState()
    expect(s.expandedChatGroup).toBe('turn:t1')
    expect(s.revealedServiceGroups).toEqual(['turn:t2', 'turn:t3'])
  })

  it('merge: мусор при восстановлении отбрасывается', async () => {
    storage.setItem(
      'synth-ui-settings',
      JSON.stringify({
        state: {
          expandedChatGroup: 42,
          revealedServiceGroups: ['turn:ok', 7, null, '', { key: 'x' }],
        },
        version: 0,
      }),
    )

    await useUIStore.persist.rehydrate()

    const s = useUIStore.getState()
    expect(s.expandedChatGroup).toBeNull()
    expect(s.revealedServiceGroups).toEqual(['turn:ok'])
  })

  it('merge: сохранённый массив обрезается до 200 ключей', async () => {
    const saved = Array.from({ length: 250 }, (_, i) => `turn:${i}`)
    storage.setItem(
      'synth-ui-settings',
      JSON.stringify({ state: { revealedServiceGroups: saved }, version: 0 }),
    )

    await useUIStore.persist.rehydrate()

    const revealed = useUIStore.getState().revealedServiceGroups
    expect(revealed).toHaveLength(200)
    expect(revealed[0]).toBe('turn:50')
  })
})

describe('useUIStore.openChatSearch', () => {
  beforeEach(() => {
    storage.clear()
    useUIStore.setState({
      chatSearchOpen: false,
      chatSearchFocusRequest: 0,
      mobileLeftOpen: true,
      mobileLeftPinned: false,
    })
  })

  it('открывает поиск и закрывает мобильный дровер левой панели (оверлей поверх чата)', () => {
    useUIStore.getState().openChatSearch()

    const s = useUIStore.getState()
    expect(s.chatSearchOpen).toBe(true)
    expect(s.chatSearchFocusRequest).toBe(1)
    expect(s.mobileLeftOpen).toBe(false)
  })

  it('закреплённый док левой панели не закрывает (он часть раскладки)', () => {
    useUIStore.setState({ mobileLeftPinned: true, mobileLeftOpen: true })

    useUIStore.getState().openChatSearch()

    const s = useUIStore.getState()
    expect(s.chatSearchOpen).toBe(true)
    expect(s.mobileLeftOpen).toBe(true)
  })
})
